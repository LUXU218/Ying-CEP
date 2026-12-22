"use strict";

const fs = require("fs");
const path = require("path");
const { artifact, common, failure, inputOptions, inspect } = require("./ffmpeg.cjs");
const { extractAudio } = require("./processors.cjs");
const { subtitleTargets } = require("./options.cjs");
const shortClipSeconds = 3;

const timecode = "(\\d{2,}):([0-5]\\d):([0-5]\\d)[,.](\\d{3})";
const cueHeader = new RegExp("^(?:\\d+[ \\t]*\\n[ \\t]*)?" + timecode + "[ \\t]*-->[ \\t]*" + timecode + "(?:[ \\t].*)?(?:\\n|$)");

function parseSrt(content, duration) {
  const rows = content.replace(/\r\n?/g, "\n").trim();
  if (!rows) return [];
  const cues = [];
  const seconds = (m, i) => m[i] * 3600 + m[i + 1] * 60 + Number(m[i + 2]) + m[i + 3] / 1000;
  for (const block of rows.split(/\n(?:[ \t]*\n)+/)) {
    const row = block.trim();
    const match = cueHeader.exec(row);
    if (!match) throw failure("invalid_srt", "语音识别返回了无效的 SRT 时间码。", 422);
    const start = seconds(match, 1), stop = seconds(match, 5);
    if (stop < start) throw failure("invalid_srt", "字幕结束时间早于开始时间。", 422);
    const end = Math.min(duration, stop);
    const text = row.slice(match[0].length).trim();
    if (end > start && text) cues.push({ start, end, text });
  }
  return cues.sort((left, right) => left.start - right.start);
}

const pad = (value, digits = 2) => String(Math.floor(value)).padStart(digits, "0");
function timestamp(ms) {
  return pad(ms / 3600000) + ":" + pad(ms % 3600000 / 60000) + ":" + pad(ms % 60000 / 1000) + "," + pad(ms % 1000, 3);
}

function writeSrt(directory, language, cues, label = language === "source" ? "原文字幕" : language.toUpperCase() + " 字幕") {
  const output = path.join(directory, "captions." + language + ".srt");
  const blocks = cues.map(({ start, end, text }, index) => {
    const from = Math.round(start * 1000), until = Math.max(from + 1, Math.round(end * 1000));
    const lines = text.replace(/\r\n?/g, "\n").trim().replace(/\n(?:[ \t]*\n)+/g, "\n");
    return (index + 1) + "\n" + timestamp(from) + " --> " + timestamp(until) + "\n" + lines;
  });
  fs.writeFileSync(output, "\uFEFF" + (blocks.length ? blocks.join("\n\n") + "\n" : ""), "utf8");
  return artifact(output, "srt", label, { language });
}

function noSpeechIssue(duration, language) {
  const short = Number.isFinite(duration) && duration < shortClipSeconds;
  return { code: "no_speech", message: "未识别出字幕。请在 AE 中检查所选区间有清楚的语音" +
    (short ? "，或扩大区间以保留完整的一句话" : "") +
    (language === "auto" ? "，并试试指定原文语言。" : "，并确认原文语言。") };
}

async function transcribe({ run, ffmpeg, ffprobe, job, layer, directory, progress, stage, models, signal }) {
  stage("extracting");
  const input = await inspect(run, ffprobe, layer, "audio", { padAudio: true });
  const sourceLanguage = job.options.language;
  const [asrModel, backend] = (job.options.asrModel || "auto").split(":");
  const wave = path.join(directory, "speech.wav");
  const duration = asrModel === "whisper" ? Math.max(shortClipSeconds, input.duration) : input.duration;
  await extractAudio(run, ffmpeg, input, wave, fraction => progress(fraction * 0.2), true, duration);
  stage("recognizing");
  let result = asrModel === "whisper" ? undefined :
    await models.transcribeAligned(run, wave, path.join(directory, "qwen-asr"), sourceLanguage, input.duration, progress, signal, backend);
  if (!result) {
    let modelInput = wave;
    if (duration < shortClipSeconds) {
      // Trailing silence gives Whisper time to close segments. Cues retain the selected duration.
      modelInput = path.join(directory, "speech-padded.wav");
      await run(ffmpeg, [...common, ...inputOptions, "-i", wave, "-af", "apad=whole_dur=" + shortClipSeconds,
        "-c:a", "pcm_s16le", modelInput]);
    }
    const output = await models.transcribe(run, modelInput, path.join(directory, "whisper"), sourceLanguage, progress);
    const srt = await fs.promises.readFile(output, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      throw failure("subtitle_output_missing", "语音识别未返回 SRT 文件。", 422);
    });
    result = { captions: parseSrt(srt, input.duration), recognitionModel: models.features.whisper };
  }
  const { captions } = result;
  const language = sourceLanguage === "auto" ? "source" : sourceLanguage;
  return { ...result,
    ...(captions.length ? { artifacts: [writeSrt(directory, language, captions)] }
      : { issue: noSpeechIssue(input.duration, sourceLanguage) }) };
}

// 以 GB2312 全部 6,763 个一二级常用简体汉字作为简体字基集；不在此集合的汉字（繁体/异体/日文新字体如 鄉、発、駅 等）视为非简体。
const GB2312_HAN = (() => {
  const bytes = [];
  for (let high = 0xb0; high <= 0xf7; high++) {
    const end = high === 0xd7 ? 0xf9 : 0xfe;
    for (let low = 0xa1; low <= end; low++) bytes.push(high, low);
  }
  return new Set(new TextDecoder("gbk", { fatal: true }).decode(Uint8Array.from(bytes)));
})();

const ZH_COMMON_FUNCTION_CHAR = /[的了是在我你他她它不有这那和吗呢吧呀啊把被给从到和与着过]/u;

function isTargetLanguage(text, language, sourceLanguage) {
  if (!text || !/\p{L}/u.test(text)) return true;
  // 拉丁字母不能单独证明原文是英语。日语的纯汉字片段也可能被误判为简体中文。
  if (language === "en") return sourceLanguage === "en" && /[A-Za-z]/.test(text) &&
    !/[^\p{Script=Latin}\p{M}\p{N}\p{P}\p{S}\s]/u.test(text);
  if (language === "zh" && sourceLanguage && sourceLanguage !== "zh" && sourceLanguage !== "auto") return false;
  if (/\p{Script=Cyrillic}/u.test(text) || /[A-Za-z]{2,}\s+[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(text)) return false;
  const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
  const hangul = /\p{Script=Hangul}/u.test(text);
  if (language === "ja") return kana && !hangul;
  if (language === "ko") return hangul && !kana;
  if (language !== "zh" || kana || hangul) return false;
  const hanChars = text.match(/\p{Script=Han}/gu);
  if (!hanChars || hanChars.some(ch => !GB2312_HAN.has(ch))) return false;
  // 未明确指定中文源语言时，2–4 字且不含常见中文虚词或中文分号/冒号的纯汉字词组易与日语熟语（如大丈夫/手紙/明日天気）混淆，交由翻译模型判断。
  if (sourceLanguage !== "zh" && hanChars.length >= 2 && hanChars.length <= 4 &&
      !ZH_COMMON_FUNCTION_CHAR.test(text) && !/[；：]/.test(text)) return false;
  return true;
}

function inferBatchSourceLanguage(original, source) {
  if (source && source !== "auto") return source;
  let hasKana = false, hasHangul = false;
  for (const cue of original || []) {
    if (!cue?.text) continue;
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(cue.text)) hasKana = true;
    if (/\p{Script=Hangul}/u.test(cue.text)) hasHangul = true;
  }
  if (hasKana && !hasHangul) return "ja";
  if (hasHangul && !hasKana) return "ko";
  return source;
}

function translationPlan(original, language, source) {
  const effectiveSource = inferBatchSourceLanguage(original, source);
  const captions = original.map(cue => ({ ...cue }));
  const chunks = [];
  let current;
  let size = 0;
  for (const cue of captions) {
    if (!isTargetLanguage(cue.text, language, effectiveSource)) {
      if (!current || current.length === 20 || size + cue.text.length > 2400) {
        current = [];
        chunks.push(current);
        size = 0;
      }
      current.push(cue);
      size += cue.text.length;
    }
    // 即使分号所在条目无需翻译，也要隔开前后指令，避免把否定词带入下一句。
    if (/[;；]\s*$/u.test(cue.text)) current = undefined;
  }
  return { language, captions, chunks };
}

async function subtitleTranslation({ job, layer, directory, progress, stage, models, signal, sourceLanguage }) {
  stage("translating");
  const { languages: targets, captionsByLayer } = job.options;
  const original = captionsByLayer[layer.id];
  const detectedSource = sourceLanguage || job.options.sourceLanguage;
  const plans = targets.map(language => translationPlan(original, language, detectedSource));
  const totalSteps = plans.reduce((sum, plan) => sum + Math.max(1, plan.chunks.length), 0);
  const versions = [];
  const artifacts = [];
  let complete = 0;
  for (const { language, captions, chunks } of plans) {
    if (!chunks.length) progress(++complete / totalSteps);
    for (const chunk of chunks) {
      const lines = await models.translate(subtitleTargets.get(language), chunk.map(cue => cue.text), signal);
      for (let i = 0; i < chunk.length; i++) chunk[i].text = lines[i];
      progress(++complete / totalSteps);
    }
    versions.push({ language, captions });
    artifacts.push(writeSrt(directory, language, captions, language === "zh" ? "简体中文字幕" : undefined));
  }
  return { captions: original, versions, artifacts };
}

function subtitleExport({ job, layer, directory, stage }) {
  stage("exporting");
  const { captionsByLayer, language } = job.options;
  const captions = captionsByLayer[layer.id];
  return { captions, artifacts: [writeSrt(directory, language, captions, language === "zh" ? "简体中文字幕" : undefined)] };
}

module.exports = { transcribe, subtitleTranslation, subtitleExport, noSpeechIssue, parseSrt, writeSrt, isTargetLanguage };
