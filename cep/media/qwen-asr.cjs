"use strict";

const { failure } = require("./ffmpeg.cjs");
const sampleRate = 16000;

function alignmentError() {
  return failure("invalid_alignment", "Qwen3 字幕对齐数据无效。请检查原声或更换识别语言。", 422);
}

function spoken(text) {
  return text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "").replace(/ς/g, "σ");
}

function alignedCues(rawTranscript, wordJson, duration) {
  const transcript = rawTranscript.replace(/\r\n?/g, "\n").trim();
  let words;
  try {
    words = JSON.parse(wordJson.replace(/^\uFEFF/, ""));
  } catch {
    throw alignmentError();
  }
  if (!Array.isArray(words) || !Number.isFinite(duration) || duration <= 0) throw alignmentError();
  if (!words.length && !transcript) return [];

  // 归一化可能拆开重音、连字和韩文音节。按 UTF-16 位置映射回原文，保留标点和空格。
  const letters = spoken(transcript);
  const offsets = new Uint32Array(letters.length);
  let position = 0, glyph = 0;
  for (const ch of transcript) {
    const length = /[A-Za-z0-9\p{Unified_Ideograph}]/u.test(ch) ? ch.length : spoken(ch).length;
    for (let i = 0; i < length; i++) offsets[glyph++] = position;
    position += ch.length;
  }
  const limit = Math.round(duration * sampleRate);
  const cues = [];
  let cursor = 0, priorStart = 0, from = 0, start = 0, end = 0;
  for (const row of words) {
    const { word, start_sample: a, end_sample: b } = row || {};
    if (typeof word !== "string" || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) ||
        a < priorStart || b < a || b > limit + 1) throw alignmentError();
    const part = spoken(word);
    if (!part || !letters.startsWith(part, cursor)) throw alignmentError();

    const next = Math.min(duration, a / sampleRate);
    if (!cursor) start = next;
    // 重叠词和同一个原文字符拆出的词共享一条字幕，不能在中间切开。
    else if (next >= end && offsets[cursor] !== offsets[cursor - 1] && Math.round(end * 1000) > Math.round(start * 1000)) {
      let until = offsets[cursor];
      while (until > from && /[“‘「『（【(\[]/u.test(transcript[until - 1])) until--;
      const text = transcript.slice(from, until).trim();
      if (next - end >= 0.55 || end - start >= 5 || text.length >= 52 || /[。！？.!?…][”’」』）】)\]]*$/u.test(text)) {
        cues.push({ start, end, text });
        from = until;
        start = next;
      }
    }
    end = Math.max(end, Math.min(duration, b / sampleRate));
    priorStart = a;
    cursor += part.length;
  }
  if (cursor !== letters.length || Math.round(end * 1000) <= Math.round(start * 1000)) throw alignmentError();
  cues.push({ start, end, text: transcript.slice(from).trim() });
  return cues;
}

module.exports = { alignedCues, sampleRate };
