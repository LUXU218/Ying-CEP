"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { makePreview } = require("./scene.cjs");
const { analyzeFrames } = require("./frame-analysis.cjs");
const { retouchSequence } = require("./matte-retouch.cjs");
const { paintFrame } = require("./matte-paint.cjs");
const { linkOrCopyFile } = require("./models.cjs");
const { artifact, audioCodec, common, evenDimensions, failure, inspect, probe, readInput, videoCodec, withH264, withProgress } = require("./ffmpeg.cjs");

const pngPattern = "frame-%08d.png";
const pngThreads = Math.max(1, Math.min(4, Math.floor((os.availableParallelism?.() || os.cpus().length) / 2)));
const sequencePng = ["-c:v", "png", "-threads:v", String(pngThreads), "-compression_level", "1"];
const pngName = index => "frame-" + String(index + 1).padStart(8, "0") + ".png";
const pngFiles = async directory => (await fs.promises.readdir(directory)).filter(name => /^frame-\d{8}\.png$/i.test(name)).sort();
const limitPreview = input => ({ ...input, duration: Math.min(5, input.duration) });

/**
 * 异步校验输出帧序列：核对总数、按数字序号严格连续无跳号（兼容 0-based 与 1-based 编号）以及单帧非空。
 */
async function validateSequentialPngs(directory, expectedCount, errorCode, message, signal, expectedFirst) {
  const names = await pngFiles(directory);
  if (names.length !== expectedCount) {
    throw failure(errorCode, message, 422);
  }
  if (!names.length) return names;
  const firstNum = Number(names[0].slice(6, 14));
  if (expectedFirst === undefined ? firstNum !== 0 && firstNum !== 1 : firstNum !== expectedFirst) {
    throw failure(errorCode, message + "（帧序号起点异常）。", 422);
  }
  for (let start = 0; start < names.length; start += 8) {
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    const batch = names.slice(start, start + 8);
    if (batch.some((name, i) => Number(name.slice(6, 14)) !== firstNum + start + i)) {
      throw failure(errorCode, message + "（帧序列存在跳号缺帧）。", 422);
    }
    const stats = await Promise.all(batch.map(name => fs.promises.stat(path.join(directory, name))));
    if (stats.some(stat => !stat.isFile() || stat.size <= 0)) {
      throw failure(errorCode, message + "（存在空帧文件）。", 422);
    }
  }
  return names;
}

function frameDirectory(directory, name) {
  const result = path.join(directory, name);
  fs.mkdirSync(result);
  return result;
}

async function safeRemoveDirAsync(dir) {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn("AeLocalizer 异步清理媒体临时目录失败", dir, error.message);
    }
  }
}

async function safeRemoveFileAsync(filePath) {
  try {
    await fs.promises.rm(filePath, { force: true });
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn("AeLocalizer 清理媒体临时文件失败", filePath, error.message);
    }
  }
}

/**
 * 构建平衡二叉树加法表达式，使 K 个离散条件在 FFmpeg 表达式解析器中的递归深度从 O(K) 降至 O(log2 K)，
 * 避免线性 join("+") 在超过 100 项时触发 libavutil/eval 解析递归上限。
 */
function balancedOrExpr(terms) {
  if (!terms.length) return "0";
  if (terms.length === 1) return terms[0];
  const mid = terms.length >> 1;
  return "(" + balancedOrExpr(terms.slice(0, mid)) + "+" + balancedOrExpr(terms.slice(mid)) + ")";
}

function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function toRational(value) {
  const presets = [
    [24000, 1001], [30000, 1001], [60000, 1001], [48000, 1001], [120000, 1001]
  ];
  for (const [n, d] of presets) {
    if (Math.abs(value - n / d) < 1e-4) return [n, d];
  }
  const rounded = Math.round(value);
  if (Math.abs(value - rounded) < 1e-6 && rounded > 0) return [rounded, 1];
  const scale = 10000;
  const num = Math.max(1, Math.round(value * scale));
  const g = gcd(num, scale);
  return [num / g, scale / g];
}

function frameTimebaseExpr(rate) {
  const [rn, rd] = toRational(rate);
  return rd + "/" + rn;
}

function rationalRatio(rate, targetRate) {
  const [rn, rd] = toRational(rate);
  const [tn, td] = toRational(targetRate);
  const num = rn * td;
  const den = rd * tn;
  const g = gcd(num, den);
  return { stepNum: num / g, stepDen: den / g };
}

async function countVideoFrames(run, ffprobe, file) {
  let out = "";
  await run(ffprobe, [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=nb_frames,nb_read_frames",
    "-of", "json", file
  ], (line, stream) => {
    if (stream === "stdout") out += line;
  });
  let parsed;
  try {
    parsed = JSON.parse(out || "{}");
  } catch (error) {
    console.warn("AeLocalizer: countVideoFrames JSON parse failed:", error.message || error);
    parsed = {};
  }
  const info = parsed.streams?.[0];
  let count = Number(info?.nb_frames);
  if (!Number.isSafeInteger(count) || count <= 0) {
    out = "";
    await run(ffprobe, [
      "-v", "error", "-select_streams", "v:0", "-count_frames",
      "-show_entries", "stream=nb_read_frames",
      "-of", "json", file
    ], (line, stream) => {
      if (stream === "stdout") out += line;
    });
    try {
      parsed = JSON.parse(out || "{}");
    } catch (error) {
      console.warn("AeLocalizer: countVideoFrames fallback JSON parse failed:", error.message || error);
      parsed = {};
    }
    count = Number(parsed.streams?.[0]?.nb_read_frames);
  }
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/**
 * 计算源视频流相对当前处理区间起点的前导延迟秒数（例如音频从 0s 起而视频流从 0.5s 起）。
 */
function leadingVideoDelayOf(input) {
  if (!input || input.isImage) return 0;
  const vOff = Number(input.videoStartOffset);
  if (!Number.isFinite(vOff) || vOff <= 0) return 0;
  const start = Number(input.start || 0);
  return Math.max(0, vOff - start);
}

/**
 * 将音频输入区间对齐到视频流首帧起点，避免视频流起始 PTS 晚于音频引发音画错位。
 */
function audioInputForVideo(input, leadingDelay) {
  if (!input || !(leadingDelay > 0.001)) return input;
  return {
    ...input,
    start: (input.start || 0) + leadingDelay,
    duration: Math.max(0.01, (input.duration || 0) - leadingDelay)
  };
}

/**
 * 构建树状 split/asplit 滤镜图，确保单节点分支不超过 fanout（32），避免长视频触碰 FFmpeg 节点上限。
 */
function treeSplit(inputLabel, count, filterName, leafPrefix, fanout = 32) {
  if (count <= 1) {
    return { graph: "", labels: [inputLabel] };
  }
  const parts = [];
  let stageId = 0;
  function expand(src, n, offset) {
    if (n <= fanout) {
      const leaves = [];
      for (let i = 0; i < n; i++) leaves.push("[" + leafPrefix + (offset + i) + "]");
      parts.push(src + filterName + "=" + n + leaves.join("") + ";");
      return leaves;
    }
    const groups = Math.min(fanout, Math.ceil(n / fanout));
    const baseSize = Math.floor(n / groups);
    const extra = n % groups;
    const mids = [];
    const sizes = [];
    for (let g = 0; g < groups; g++) {
      mids.push("[" + leafPrefix + "_s" + (stageId++) + "]");
      sizes.push(baseSize + (g < extra ? 1 : 0));
    }
    parts.push(src + filterName + "=" + groups + mids.join("") + ";");
    const leaves = [];
    let cur = offset;
    for (let g = 0; g < groups; g++) {
      if (sizes[g] === 1) {
        leaves.push(mids[g]);
      } else {
        leaves.push(...expand(mids[g], sizes[g], cur));
      }
      cur += sizes[g];
    }
    return leaves;
  }
  const labels = expand(inputLabel, count, 0);
  return { graph: parts.join(""), labels };
}

/**
 * 构建树状 concat 滤镜图，单节点输入不超过 fanout（32）。
 */
function treeConcat(labels, isAudio, prefix, outLabel, fanout = 32) {
  if (labels.length === 1) {
    return labels[0] + (isAudio ? "acopy" : "copy") + outLabel + ";";
  }
  const parts = [];
  let current = labels.slice();
  let round = 0;
  while (current.length > fanout) {
    const next = [];
    for (let i = 0; i < current.length; i += fanout) {
      const batch = current.slice(i, i + fanout);
      if (batch.length === 1) {
        next.push(batch[0]);
      } else {
        const mid = "[" + prefix + "_c" + round + "_" + i + "]";
        parts.push(batch.join("") + "concat=n=" + batch.length + ":v=" + (isAudio ? 0 : 1) + ":a=" + (isAudio ? 1 : 0) + mid + ";");
        next.push(mid);
      }
    }
    current = next;
    round++;
  }
  parts.push(current.join("") + "concat=n=" + current.length + ":v=" + (isAudio ? 0 : 1) + ":a=" + (isAudio ? 1 : 0) + outLabel + ";");
  return parts.join("");
}

async function frameMap(run, ffmpeg, input, frameRate, progress, options = {}) {
  return analyzeFrames(run, ffmpeg, input, frameRate, options, progress);
}

function keptFrameRanges(frameCount, choices) {
  const removed = new Set();
  for (const run of choices) {
    for (let index = run.from; index < run.to; index++) removed.add(index);
  }
  const ranges = [];
  let start = -1;
  let keptCount = 0;
  for (let index = 0; index < frameCount; index++) {
    if (!removed.has(index)) {
      keptCount++;
      if (start < 0) start = index;
    } else if (start >= 0) {
      ranges.push([start, index - 1]);
      start = -1;
    }
  }
  if (start >= 0) ranges.push([start, frameCount - 1]);
  return { ranges, keptCount, removed };
}

/**
 * 将去重前检测到的硬切（cuts）与禁止补帧边（noInterpolate）精确映射到去重后的新帧索引，
 * 避免对去重产物二次扫描导致原镜头切点丢失，同时省去重复解码开销。
 */
function remapFrameMapAfterRemoval(map, choices) {
  const total = map?.frames?.length || 0;
  const { removed } = keptFrameRanges(total, choices);
  const oldCuts = map?.cuts || new Set();
  const oldBlocked = map?.noInterpolate || oldCuts;
  const keptOld = [];
  for (let index = 0; index < total; index++) {
    if (!removed.has(index)) keptOld.push(index);
  }
  const frames = Array.from({ length: keptOld.length }, (_, i) => i);
  const kept = new Set(frames);
  const cuts = new Set();
  const noInterpolate = new Set();
  for (let i = 1; i < keptOld.length; i++) {
    const prevOld = keptOld[i - 1];
    const curOld = keptOld[i];
    let hasCut = false;
    let hasBlocked = false;
    for (let e = prevOld + 1; e <= curOld; e++) {
      if (oldCuts.has(e)) { hasCut = true; hasBlocked = true; break; }
      if (oldBlocked.has(e)) hasBlocked = true;
    }
    if (hasCut) cuts.add(i);
    if (hasBlocked) noInterpolate.add(i);
  }
  return {
    frames,
    kept,
    cuts,
    noInterpolate,
    transitions: [],
    duplicateReasons: new Map(),
    activeBox: map?.activeBox || null
  };
}

function duplicateRuns(map, input, rate) {
  const blocked = map.noInterpolate || map.cuts;
  const leadingDelay = leadingVideoDelayOf(input);
  const shift = leadingDelay > 0.001 ? leadingDelay : 0;
  const ranges = [];
  let from;
  for (const index of map.frames) {
    if (map.kept.has(index) || map.cuts.has(index) || blocked?.has(index)) {
      if (from !== undefined) {
        ranges.push({
          from,
          to: index,
          start: Math.min(input.duration, shift + from / rate),
          end: Math.min(input.duration, shift + index / rate)
        });
      }
      from = undefined;
    } else if (from === undefined) {
      from = index;
    }
  }
  if (from !== undefined) {
    const lastEnd = shift > 0
      ? Math.min(input.duration, shift + (map.frames[map.frames.length - 1] + 1) / rate)
      : input.duration;
    ranges.push({
      from,
      to: map.frames[map.frames.length - 1] + 1,
      start: Math.min(input.duration, shift + from / rate),
      end: lastEnd
    });
  }
  return ranges.filter(range => range.end > range.start);
}

function selectedRuns(runs, layer, explicit, frameRate) {
  if (!Array.isArray(explicit) || !explicit.length) return runs;
  const sorted = explicit.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return runs;
  const tol = 0.5 / frameRate;
  return runs.filter(run => {
    const target = layer.rangeStart + run.start;
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo < sorted.length && Math.abs(sorted[lo] - target) < tol) return false;
    if (lo > 0 && Math.abs(sorted[lo - 1] - target) < tol) return false;
    return true;
  });
}

async function probeAudioParams(run, ffprobe, file) {
  let out = "";
  let probeError = null;
  try {
    await run(ffprobe, [
      "-v", "error", "-select_streams", "a:0",
      "-show_entries", "stream=sample_rate,channels",
      "-of", "json", file
    ], (line, stream) => {
      if (stream === "stdout") out += line;
    });
  } catch (error) {
    if (error.code === "canceled") throw error;
    probeError = error;
    console.warn("AeLocalizer: probeAudioParams ffprobe failed, falling back to 48000Hz/2ch:", error.message || error);
    return { sampleRate: 48000, channels: 2, fallback: true };
  }
  let parsed;
  try {
    parsed = JSON.parse(out || "{}");
  } catch (parseError) {
    console.warn("AeLocalizer: probeAudioParams JSON parse failed, falling back to 48000Hz/2ch:", parseError.message || parseError);
    return { sampleRate: 48000, channels: 2, fallback: true };
  }
  const info = parsed.streams?.[0];
  if (!info) {
    console.warn("AeLocalizer: probeAudioParams found no audio stream metadata, falling back to 48000Hz/2ch.");
    return { sampleRate: 48000, channels: 2, fallback: true };
  }
  const sr = Number(info.sample_rate);
  const ch = Number(info.channels);
  const validSr = Number.isSafeInteger(sr) && sr >= 8000 && sr <= 192000;
  const validCh = Number.isSafeInteger(ch) && ch >= 1 && ch <= 8;
  const sampleRate = validSr ? sr : 48000;
  const channels = validCh ? ch : 2;
  if (!validSr || !validCh) {
    console.warn(
      `AeLocalizer: probeAudioParams incompatible audio format (sample_rate=${info.sample_rate}, channels=${info.channels}), falling back to ${sampleRate}Hz/${channels}ch.`
    );
  }
  return { sampleRate, channels, fallback: !validSr || !validCh || Boolean(probeError) };
}

/**
 * 单次顺序 PCM 流式音频去重：
 * - 仅启动 1 次 FFmpeg 解码源音频流为 s16le，复杂度严格 O(N)，消除超长片多批重解前缀的 O(N^2) 开销；
 * - 按有理数精确帧率累计目标采样数（BigInt 整数半入），44.1 kHz / 48 kHz 与 23.976 / 24 / 29.97 fps
 *   总采样偏差严格为 0、单区间偏差 <= 0.5 采样，并输出原始 s16le 文件（无 WAV 4GB 长度上限）。
 */
async function exportRetainedAudioPcm(ffmpeg, ffprobe, run, spawnChild, input, ranges, rate, outPcmPath, signal) {
  const { sampleRate, channels } = await probeAudioParams(run, ffprobe, input.file);
  const [rn, rd] = toRational(rate);
  const bSr = BigInt(sampleRate);
  const bRn = BigInt(rn);
  const bRd = BigInt(rd);
  const segments = [];
  let cumKeptFrames = 0n;
  let writtenTargetSamples = 0n;
  for (const [a, b] of ranges) {
    const srcStart = Number((BigInt(a) * bSr * bRd * 2n + bRn) / (bRn * 2n));
    cumKeptFrames += BigInt(b - a + 1);
    const targetEndCum = (cumKeptFrames * bSr * bRd * 2n + bRn) / (bRn * 2n);
    const need = Number(targetEndCum - writtenTargetSamples);
    writtenTargetSamples = targetEndCum;
    if (need > 0) segments.push({ srcStart, need });
  }
  const totalTargetSamples = Number(writtenTargetSamples);
  const bytesPerSample = channels * 2;

  const args = [
    ...common, ...readInput(input), "-map", "0:a:0", "-vn", "-sn", "-dn",
    "-af", "aresample=async=1:first_pts=0",
    "-ac", String(channels), "-ar", String(sampleRate), "-f", "s16le", "pipe:1"
  ];
  const spawner = typeof spawnChild === "function" ? spawnChild : spawn;
  const zeroChunk = Buffer.alloc(Math.min(65536, Math.max(bytesPerSample, 4096 * bytesPerSample)));

  await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(failure("canceled", "任务已取消。"));
      return;
    }
    const outStream = fs.createWriteStream(outPcmPath);
    const child = spawner(ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stderr = "";
    let carry = Buffer.alloc(0);
    let curSrcSample = 0;
    let segIdx = 0;
    let segCopied = 0;
    let totalWritten = 0;
    let settled = false;
    let failing = false;
    let pendingErr = null;
    let childClosed = false;
    let streamClosed = false;
    let streamErrored = false;
    let killTimer = null;
    let closeFallbackTimer = null;

    const clearTimers = () => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (closeFallbackTimer) { clearTimeout(closeFallbackTimer); closeFallbackTimer = null; }
    };
    const cleanup = () => {
      clearTimers();
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const finishReject = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(pendingErr);
    };
    const checkFailedClosed = () => {
      if (failing && childClosed && streamClosed) finishReject();
    };
    const safeKillChild = sig => {
      if (childClosed) return;
      try {
        child.kill(sig);
      } catch (killErr) {
        if (killErr && killErr.code !== "ESRCH") {
          console.error("AeLocalizer: failed to terminate ffmpeg audio process:", killErr.message || killErr);
        }
      }
    };
    const failWith = err => {
      if (settled) return;
      if (!pendingErr) pendingErr = err;
      if (failing) {
        checkFailedClosed();
        return;
      }
      failing = true;
      safeKillChild("SIGTERM");
      if (!childClosed && !killTimer) {
        killTimer = setTimeout(() => safeKillChild("SIGKILL"), 400);
        killTimer.unref?.();
      }
      if (!streamClosed) {
        try {
          outStream.destroy();
        } catch (destroyErr) {
          console.error("AeLocalizer: failed to destroy audio output stream:", destroyErr.message || destroyErr);
          streamClosed = true;
        }
      }
      checkFailedClosed();
      if (!settled && !closeFallbackTimer) {
        closeFallbackTimer = setTimeout(() => {
          console.warn("AeLocalizer: timed out waiting for ffmpeg audio process and output stream to close.");
          finishReject();
        }, 1500);
        closeFallbackTimer.unref?.();
      }
    };
    const onAbort = () => failWith(failure("canceled", "任务已取消。"));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    outStream.once("close", () => {
      streamClosed = true;
      checkFailedClosed();
    });

    const writeBuf = slice => {
      if (!slice.length || streamErrored || failing) return;
      if (!outStream.write(slice) && child.stdout && !child.stdout.isPaused()) {
        child.stdout.pause();
      }
    };
    const writeZeros = sampleCount => {
      let remBytes = sampleCount * bytesPerSample;
      while (remBytes > 0 && !streamErrored && !failing) {
        const n = Math.min(remBytes, zeroChunk.length);
        writeBuf(n === zeroChunk.length ? zeroChunk : zeroChunk.subarray(0, n));
        remBytes -= n;
      }
    };
    const writeZerosAsync = async sampleCount => {
      let remBytes = sampleCount * bytesPerSample;
      while (remBytes > 0) {
        if (streamErrored || failing || signal?.aborted) return false;
        const n = Math.min(remBytes, zeroChunk.length);
        const ok = outStream.write(n === zeroChunk.length ? zeroChunk : zeroChunk.subarray(0, n));
        remBytes -= n;
        if (!ok && remBytes > 0) {
          await new Promise(done => {
            const onResume = () => {
              outStream.off("drain", onResume);
              outStream.off("error", onResume);
              outStream.off("close", onResume);
              done();
            };
            outStream.once("drain", onResume);
            outStream.once("error", onResume);
            outStream.once("close", onResume);
          });
        }
      }
      return !streamErrored && !failing && !signal?.aborted;
    };

    outStream.on("drain", () => {
      if (!settled && !failing && child.stdout && child.stdout.isPaused()) child.stdout.resume();
    });
    outStream.on("error", err => {
      streamErrored = true;
      failWith(failure("audio_export_failed", "写入去重临时音频失败：" + err.message, 500));
    });

    child.stderr.on("data", chunk => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });

    child.stdout.on("data", chunk => {
      if (settled || failing || !chunk.length) return;
      if (segIdx >= segments.length) return;
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const alignedLen = buf.length - (buf.length % bytesPerSample);
      carry = alignedLen < buf.length ? Buffer.from(buf.subarray(alignedLen)) : Buffer.alloc(0);
      const chunkSamples = alignedLen / bytesPerSample;
      if (!chunkSamples) return;

      let posInChunk = 0;
      while (segIdx < segments.length && posInChunk < chunkSamples) {
        const seg = segments[segIdx];
        const wantStart = seg.srcStart + segCopied;
        const wantEnd = seg.srcStart + seg.need;
        const chunkStart = curSrcSample + posInChunk;
        const chunkEnd = curSrcSample + chunkSamples;
        if (wantStart >= chunkEnd) {
          posInChunk = chunkSamples;
          break;
        }
        if (wantEnd <= chunkStart) {
          const rem = seg.need - segCopied;
          if (rem > 0) {
            writeZeros(rem);
            totalWritten += rem;
          }
          segIdx++;
          segCopied = 0;
          continue;
        }
        if (wantStart < chunkStart) {
          const pad = Math.min(chunkStart - wantStart, seg.need - segCopied);
          if (pad > 0) {
            writeZeros(pad);
            segCopied += pad;
            totalWritten += pad;
          }
          if (segCopied >= seg.need) {
            segIdx++;
            segCopied = 0;
            continue;
          }
        }
        const realStart = seg.srcStart + segCopied;
        const skip = Math.max(0, realStart - (curSrcSample + posInChunk));
        posInChunk += skip;
        const avail = chunkSamples - posInChunk;
        const take = Math.min(avail, seg.need - segCopied);
        if (take > 0) {
          writeBuf(buf.subarray(posInChunk * bytesPerSample, (posInChunk + take) * bytesPerSample));
          posInChunk += take;
          segCopied += take;
          totalWritten += take;
        }
        if (segCopied >= seg.need) {
          segIdx++;
          segCopied = 0;
        }
      }
      curSrcSample += chunkSamples;
    });

    child.on("error", err => {
      childClosed = true;
      failWith(failure("ffmpeg_failed", "启动音频去重解码失败：" + err.message, 500));
    });
    child.on("close", code => {
      childClosed = true;
      if (failing) {
        checkFailedClosed();
        return;
      }
      if (settled) return;
      if (signal?.aborted) {
        failWith(failure("canceled", "任务已取消。"));
        return;
      }
      if (code !== 0) {
        failWith(failure("ffmpeg_failed", "顺序解码去重音轨失败：" + (stderr.trim() || "退出码 " + code), 500));
        return;
      }
      const finishStream = () => {
        if (settled || failing) return;
        outStream.end(() => {
          if (settled || failing) return;
          settled = true;
          cleanup();
          resolve();
        });
      };
      if (totalWritten < totalTargetSamples) {
        writeZerosAsync(totalTargetSamples - totalWritten).then(ok => {
          if (!ok || settled || failing) return;
          totalWritten = totalTargetSamples;
          finishStream();
        });
      } else {
        finishStream();
      }
    });
  });

  return { sampleRate, channels, totalSamples: totalTargetSamples, bytesPerSample };
}

function parseFractionRate(value) {
  if (!value || typeof value !== "string") return 0;
  const parts = value.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return Number.isFinite(num) && Number.isFinite(den) && den > 0 ? num / den : 0;
  }
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * 核验源视频是否满足输入端精确 -ss 快进的严格恒定帧率（CFR）前提：
 * 1) 起点为 0 且视频流无前导 PTS 偏移；
 * 2) avg_frame_rate 与 r_frame_rate 一致且均匹配目标分析帧率；
 * 3) 对片头以及长片片中/片尾抽样验证视频包 PTS 间隔、帧持续时长与全局帧网格相位严格一致
 *    （同时容忍 B 帧重排尾部未闭合包，缺包时间戳一律返回 false 绝不放行快进）。
 */
async function isStrictCfrForSeek(run, ffprobe, video, rate) {
  if (!video?.file || !rate || (video.start || 0) !== 0 || leadingVideoDelayOf(video) > 1e-4) return false;
  const step = 1 / rate;
  const tol = step * 0.04;

  const probePackets = async (interval, includeStream) => {
    let out = "";
    try {
      await run(ffprobe, [
        "-v", "error", "-select_streams", "V:0",
        "-read_intervals", interval,
        "-show_entries", (includeStream ? "stream=avg_frame_rate,r_frame_rate:" : "") + "packet=pts_time,duration_time",
        "-of", "json", video.file
      ], (line, stream) => {
        if (stream === "stdout") out += line;
      });
    } catch (error) {
      if (error.code === "canceled") throw error;
      console.warn("AeLocalizer: isStrictCfrForSeek ffprobe failed, disabling input fast-seek:", error.message || error);
      return null;
    }
    try {
      return JSON.parse(out || "{}");
    } catch (error) {
      console.warn("AeLocalizer: isStrictCfrForSeek JSON parse failed, disabling input fast-seek:", error.message || error);
      return null;
    }
  };

  const verifyWindow = (packets, minPts, basePts) => {
    if (!Array.isArray(packets) || !packets.length) return null;
    const items = [];
    for (const p of packets) {
      const pts = Number(p?.pts_time);
      // 存在缺失或非有限时间戳的包直接关闭快速定位，不静默跳过。
      if (!Number.isFinite(pts)) return null;
      if (minPts !== null && pts < minPts - step * 0.5) continue;
      const dur = Number(p.duration_time);
      items.push({ pts, dur: Number.isFinite(dur) && dur > 0 ? dur : null });
    }
    items.sort((a, b) => a.pts - b.pts);
    // 舍弃末尾最多 4 个 B 帧重排尚未闭合的解码尾包，仅校验完整连续区间；
    // 同一窗口内部出现重复 PTS（dt <= 1e-5）一律直接判为非严格 CFR，绝不静默去重放行。
    const usable = items.length > 8 ? items.length - 4 : items.length;
    if (usable < 4) return null;
    for (let i = 0; i < usable; i++) {
      if (items[i].dur !== null && Math.abs(items[i].dur - step) > tol) return null;
      if (i > 0) {
        const dt = items[i].pts - items[i - 1].pts;
        if (dt <= 1e-5 || Math.abs(dt - step) > tol) return null;
      }
    }
    if (basePts !== null) {
      const idxFloat = (items[0].pts - basePts) / step;
      if (Math.abs(idxFloat - Math.round(idxFloat)) > 0.08) return null;
    }
    return items[0].pts;
  };

  const headParsed = await probePackets("%+#24", true);
  if (!headParsed) return false;
  const stream = headParsed.streams?.[0];
  if (!stream) return false;
  const avg = parseFractionRate(stream.avg_frame_rate);
  const real = parseFractionRate(stream.r_frame_rate);
  if (!(avg > 0) || !(real > 0)) return false;
  if (Math.abs(avg - rate) > rate * 1e-3 || Math.abs(real - rate) > rate * 1e-3 || Math.abs(avg - real) > rate * 1e-3) {
    return false;
  }
  const basePts = verifyWindow(headParsed.packets, null, null);
  if (basePts === null || Math.abs(basePts) > step * 0.5) return false;

  // 对时长 >= 4 秒的素材额外抽查片中与片尾，识别片头恒定但中后段变帧率/掉帧的 VFR 文件。
  const dur = Number(video.duration);
  if (Number.isFinite(dur) && dur >= 4) {
    const spanSec = Math.max(0.6, Math.min(1.2, (16 / rate) + 0.25));
    const midStart = Math.max(1, Math.floor(dur * 0.5));
    const tailStart = Math.max(midStart + 1, Math.floor(dur - spanSec - 0.3));
    const checkpoints = tailStart > midStart && tailStart + 0.3 < dur ? [midStart, tailStart] : [midStart];
    for (const startSec of checkpoints) {
      const endSec = Math.min(dur, startSec + spanSec);
      const parsed = await probePackets(startSec + "%" + endSec.toFixed(2), false);
      if (!parsed || verifyWindow(parsed.packets, startSec, basePts) === null) return false;
    }
  }
  return true;
}

/**
 * 构建带精确输入快进的 FFmpeg 窗口输入参数：
 * 仅在已确认严格 CFR（allowFastSeek === true）且窗口起点 >= 2 秒时启用输入端 -ss 预定位；
 * 否则保持共享源全局时间轴（trimStart = winStart, trimEnd = winEnd），保证 VFR / 非规则时间戳下逐帧内容零偏移。
 */
function buildSeekWindowInput(video, winStart, winEnd, rate, allowFastSeek = true) {
  const seekThreshold = Math.max(48, Math.round(rate * 2));
  if (!allowFastSeek || winStart < seekThreshold) {
    return { inputObj: video, trimStart: winStart, trimEnd: winEnd };
  }
  const [rn, rd] = toRational(rate);
  const seekLead = 2;
  const seekFrame = winStart - seekLead;
  const seekOffsetSec = (seekFrame * rd) / rn;
  const batchDur = Math.max(0.5, ((winEnd - seekFrame + 6) * rd) / rn);
  const inputObj = {
    ...video,
    start: (video.start || 0) + seekOffsetSec,
    duration: batchDur
  };
  return { inputObj, trimStart: seekLead, trimEnd: seekLead + (winEnd - winStart) };
}

/**
 * 单遍 O(N) 原始 YUV 流式视频去重管道：
 * 适用于超长片（> 512 个离散区间）、VFR 或非零图层入点（sourceIn > 0）：
 * - 解码进程按全局 fps 时间轴单次顺序解码 yuv420p 原始帧，Node 内存按 keepMask 逐帧 O(1) 过滤；
 * - 编码进程同步接收保留帧并混入已对齐的流式音轨，带背压（pause/drain）与双进程安全终止等待；
 * - 彻底消除 VFR / 非零入点下多批重解前缀的 O(N^2) 开销且零临时分批 MP4 磁盘占用。
 */
async function exportRetainedStream(run, ffmpeg, ffprobe, spawnChild, input, ranges, frameCount, keptCount, rate, extraAudioInputs, audioMaps, file, progress, signal, codec = videoCodec) {
  let width = input.displayWidth;
  let height = input.displayHeight;
  if (!(width > 0 && height > 0)) {
    // 若输入未携带已应用旋转元数据的显示宽高，主动通过 ffprobe 获取，防止旋转视频解码与编码行宽错位花屏。
    const info = await probe(run, ffprobe, input.file);
    width = info.displayWidth || info.width;
    height = info.displayHeight || info.height;
  }
  if (!(width > 0 && height > 0)) {
    throw failure("invalid_source", "无法确定源视频分辨率以执行流式去重。", 422);
  }
  const outW = Math.ceil(width / 2) * 2;
  const outH = Math.ceil(height / 2) * 2;
  const frameBytes = (outW * outH * 3) / 2;
  const keepMask = new Uint8Array(frameCount);
  for (const [a, b] of ranges) {
    const end = Math.min(frameCount - 1, b);
    for (let i = Math.max(0, a); i <= end; i++) keepMask[i] = 1;
  }

  const [rn, rd] = toRational(rate);
  const rateStr = rd === 1 ? String(rn) : rn + "/" + rd;
  const decArgs = [
    ...common, ...readInput(input), "-map", input.videoMap || "0:V:0", "-an", "-sn", "-dn",
    "-vf", "fps=" + rate + "," + evenDimensions + ",format=yuv420p",
    "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"
  ];
  const encArgs = [
    ...common,
    "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", outW + "x" + outH, "-r", rateStr, "-i", "pipe:0",
    ...extraAudioInputs,
    "-map", "0:v:0", ...audioMaps,
    "-frames:v", String(keptCount),
    ...codec, ...audioCodec, "-movflags", "+faststart", file
  ];
  const spawner = typeof spawnChild === "function" ? spawnChild : spawn;

  await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(failure("canceled", "任务已取消。"));
      return;
    }
    const dec = spawner(ffmpeg, decArgs, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const enc = spawner(ffmpeg, encArgs, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });

    let decStderr = "";
    let encStderr = "";
    // A chunk can finish one fragmented frame and start at most one more. Whole frames use zero-copy slices.
    const freeFrames = [];
    let frameBuf;
    let assemblingWrite = false;
    let waitingDrain = false;
    let pendingChunk;
    let frameFilled = 0;
    let frameIndex = 0;
    let writtenFrames = 0;
    let lastReportTime = 0;
    let settled = false;
    let failing = false;
    let pendingErr = null;
    let decClosed = false;
    let encClosed = false;
    let decExitCode = null;
    let encExitCode = null;
    let encStdinEnded = false;
    let killTimer = null;
    let closeFallbackTimer = null;

    const clearTimers = () => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (closeFallbackTimer) { clearTimeout(closeFallbackTimer); closeFallbackTimer = null; }
    };
    const cleanup = () => {
      clearTimers();
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const finishReject = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(pendingErr);
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      progress(1);
      resolve();
    };
    const checkFailedClosed = () => {
      if (failing && decClosed && encClosed) finishReject();
    };
    const checkSuccessClosed = () => {
      if (!failing && !settled && decClosed && encClosed) {
        if (signal?.aborted) {
          failWith(failure("canceled", "任务已取消。"));
          return;
        }
        if (decExitCode !== 0) {
          failWith(failure("ffmpeg_failed", "流式去重解码失败：" + (decStderr.trim() || "退出码 " + decExitCode), 500));
          return;
        }
        if (encExitCode !== 0) {
          failWith(failure("ffmpeg_failed", "流式去重编码失败：" + (encStderr.trim() || "退出码 " + encExitCode), 500));
          return;
        }
        if (frameFilled > 0) {
          failWith(failure("incomplete_frames", "流式去重解码输出存在残缺尾帧。", 422));
          return;
        }
        if (writtenFrames !== keptCount) {
          failWith(failure("incomplete_frames",
            "流式去重输出帧数与预期不符（预期 " + keptCount + " 帧，实际 " + writtenFrames + " 帧）。", 422));
          return;
        }
        finishResolve();
      }
    };
    const safeKill = (proc, closed, label, sig) => {
      if (closed) return;
      try {
        proc.kill(sig);
      } catch (err) {
        if (err && err.code !== "ESRCH") {
          console.error("AeLocalizer: failed to terminate ffmpeg " + label + " process:", err.message || err);
        }
      }
    };
    const failWith = err => {
      if (settled) return;
      if (!pendingErr) pendingErr = err;
      if (failing) {
        checkFailedClosed();
        return;
      }
      failing = true;
      try {
        dec.stdout?.destroy();
      } catch (destroyErr) {
        console.warn("AeLocalizer: failed to destroy stream decode stdout:", destroyErr.message || destroyErr);
      }
      try {
        enc.stdin?.destroy();
      } catch (destroyErr) {
        console.warn("AeLocalizer: failed to destroy stream encode stdin:", destroyErr.message || destroyErr);
      }
      safeKill(dec, decClosed, "stream-decode", "SIGTERM");
      safeKill(enc, encClosed, "stream-encode", "SIGTERM");
      if ((!decClosed || !encClosed) && !killTimer) {
        killTimer = setTimeout(() => {
          safeKill(dec, decClosed, "stream-decode", "SIGKILL");
          safeKill(enc, encClosed, "stream-encode", "SIGKILL");
        }, 400);
        killTimer.unref?.();
      }
      checkFailedClosed();
      if (!settled && !closeFallbackTimer) {
        closeFallbackTimer = setTimeout(() => {
          console.warn("AeLocalizer: timed out waiting for ffmpeg stream deduplication processes to close.");
          finishReject();
        }, 1500);
        closeFallbackTimer.unref?.();
      }
    };
    const onAbort = () => failWith(failure("canceled", "任务已取消。"));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const endEncStdin = () => {
      if (encStdinEnded || failing) return;
      encStdinEnded = true;
      try {
        enc.stdin.end();
      } catch (endErr) {
        console.warn("AeLocalizer: failed to close stream encode stdin:", endErr.message || endErr);
      }
      if (dec.stdout && dec.stdout.isPaused()) dec.stdout.resume();
    };

    const onWriteError = err => {
      // FFmpeg may close the pipe after receiving exactly the requested number of frames.
      if (encStdinEnded && writtenFrames >= keptCount && (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED")) return;
      failWith(failure("ffmpeg_failed", "流式去重写入编码管道失败：" + err.message, 500));
    };
    const resumeDecode = () => {
      if (failing || settled || assemblingWrite || waitingDrain || !pendingChunk) return;
      const chunk = pendingChunk;
      pendingChunk = undefined;
      consume(chunk);
      if (!pendingChunk && !failing) {
        if (decClosed) endEncStdin();
        else if (dec.stdout.isPaused()) dec.stdout.resume();
      }
    };
    const emitFrame = (buf, assembled = false) => {
      const idx = frameIndex++;
      if (idx >= frameCount || !keepMask[idx]) return;
      writtenFrames++;
      let ok = true;
      if (!encStdinEnded && !failing) {
        if (assembled) {
          assemblingWrite = true;
          ok = enc.stdin.write(buf, error => {
            if (error) return onWriteError(error);
            if (failing || settled) return;
            freeFrames.push(buf);
            assemblingWrite = false;
            resumeDecode();
          });
        } else {
          ok = enc.stdin.write(buf);
        }
        if (!ok) waitingDrain = true;
      }
      const now = Date.now();
      if (writtenFrames === keptCount || now - lastReportTime >= 180) {
        lastReportTime = now;
        progress(Math.min(0.96, writtenFrames / keptCount));
      }
      if (writtenFrames >= keptCount) {
        endEncStdin();
      }
    };

    enc.stdin.on("drain", () => {
      waitingDrain = false;
      resumeDecode();
    });
    enc.stdin.on("error", onWriteError);

    dec.stderr.on("data", chunk => {
      if (decStderr.length < 4096) decStderr += chunk.toString("utf8");
    });
    enc.stderr.on("data", chunk => {
      if (encStderr.length < 4096) encStderr += chunk.toString("utf8");
    });

    function consume(chunk) {
      if (settled || failing || !chunk.length) return;
      let pos = 0;
      const len = chunk.length;
      while (pos < len && !failing) {
        if (frameIndex >= frameCount) {
          // 跳过超出预期帧数的尾字节（不主动强杀 dec，让其自然完成以保证退出码准确）
          pos = len;
          frameFilled = 0;
          break;
        }
        // Assemble the next frame while the encoder consumes the previous one. Stop before
        // completing it until the write callback and any required drain have both arrived.
        if (keepMask[frameIndex] && (waitingDrain || assemblingWrite) && frameFilled + len - pos >= frameBytes) {
          dec.stdout.pause();
          pendingChunk = chunk.subarray(pos);
          return;
        }
        if (frameFilled === 0 && len - pos >= frameBytes) {
          if (keepMask[frameIndex]) {
            // chunk 每次 data 事件均分配独立底层内存，零拷贝切片送入编码器安全无覆写
            emitFrame(chunk.subarray(pos, pos + frameBytes));
          } else {
            frameIndex++;
          }
          pos += frameBytes;
        } else {
          const need = frameBytes - frameFilled;
          const take = Math.min(need, len - pos);
          if (keepMask[frameIndex]) {
            if (!frameBuf) frameBuf = freeFrames.pop() || Buffer.allocUnsafe(frameBytes);
            chunk.copy(frameBuf, frameFilled, pos, pos + take);
          }
          frameFilled += take;
          pos += take;
          if (frameFilled === frameBytes) {
            frameFilled = 0;
            if (keepMask[frameIndex]) {
              const ready = frameBuf;
              frameBuf = undefined;
              emitFrame(ready, true);
            } else {
              frameIndex++;
            }
          }
        }
      }
    }
    dec.stdout.on("data", consume);

    dec.on("error", err => {
      decClosed = true;
      failWith(failure("ffmpeg_failed", "启动流式去重解码进程失败：" + err.message, 500));
    });
    enc.on("error", err => {
      encClosed = true;
      failWith(failure("ffmpeg_failed", "启动流式去重编码进程失败：" + err.message, 500));
    });
    dec.on("close", code => {
      decClosed = true;
      decExitCode = code;
      if (failing) {
        checkFailedClosed();
        return;
      }
      if (code !== 0 && !signal?.aborted) {
        failWith(failure("ffmpeg_failed", "流式去重解码失败：" + (decStderr.trim() || "退出码 " + code), 500));
        return;
      }
      if (!pendingChunk) endEncStdin();
      checkSuccessClosed();
    });
    enc.on("close", code => {
      encClosed = true;
      encExitCode = code;
      if (failing) {
        checkFailedClosed();
        return;
      }
      if (code !== 0 && !signal?.aborted) {
        failWith(failure("ffmpeg_failed", "流式去重编码失败：" + (encStderr.trim() || "退出码 " + code), 500));
        return;
      }
      if (writtenFrames < keptCount) {
        failWith(failure("incomplete_frames", "流式去重编码器在接收全部保留帧前退出。", 422));
        return;
      }
      checkSuccessClosed();
    });
  });
}

/**
 * 导出保留帧视频（与可选同步音轨）：
 * - 区间数 <= 512 时采用平衡二叉树 select 表达式（树深 <= 7）+ 精确时基 settb/setpts 一次成片；
 * - 区间数 > 512 时自动切换单遍 O(N) 原始 YUV 流式过滤管道（免疫 VFR / 非零入点 O(N^2) 重解）；
 * - 音频采用单次顺序 PCM 流式切分（BigInt 整数累计采样计数）并按源视频流起始 PTS 对齐；
 * - 导出后通过 ffprobe 核验实际视频流帧数与预期保留帧数一致。
 */
async function exportRetained(run, ffmpeg, ffprobe, input, map, choices, rate, file, mute, progress, { signal, spawnChild, preview } = {}) {
  const frameCount = map?.frames?.length || Math.max(1, Math.round(input.duration * rate));
  const { ranges, keptCount } = keptFrameRanges(frameCount, choices);
  if (!keptCount) throw failure("empty_output", "去除重复帧后没有可保留的画面。", 422);

  const useAudio = input.hasAudio && !mute;
  const duration = keptCount / rate;
  const workDir = path.dirname(file);

  const maxSelectTerms = 128;
  const buildSelectExpr = (slice, baseOffset) => balancedOrExpr(slice.map(([a, b]) => {
    const s = a - baseOffset;
    const e = b - baseOffset;
    return s === e ? "eq(n\\," + s + ")" : "between(n\\," + s + "\\," + e + ")";
  }));

  const tbExpr = frameTimebaseExpr(rate);
  let pcmPath;
  let pcmMeta;
  try {
    if (useAudio) {
      pcmPath = path.join(workDir, "retained-audio.s16le");
      const alignedAudioInput = audioInputForVideo(input, leadingVideoDelayOf(input));
      pcmMeta = await exportRetainedAudioPcm(ffmpeg, ffprobe, run, spawnChild, alignedAudioInput, ranges, rate, pcmPath, signal);
    }

    const extraAudioInputs = useAudio
      ? ["-f", "s16le", "-ar", String(pcmMeta.sampleRate), "-ac", String(pcmMeta.channels), "-i", pcmPath]
      : [];
    const audioMaps = useAudio ? ["-map", "1:a:0"] : [];

    // 单批 <= 512 区间（最多 4 组 128 项树状 select）直接一次成片；超长离散区间（> 512）切换单遍 O(N) 原始 YUV 流式过滤编码。
    const spec = { width: input.width, height: input.height, frames: keptCount, rate, signal, preview };
    const maxSinglePassRanges = 512;
    if (ranges.length <= maxSinglePassRanges) {
      const parts = [];
      if (ranges.length <= maxSelectTerms) {
        const expr = buildSelectExpr(ranges, 0);
        parts.push("[0:V:0]fps=" + rate + ",select='" + expr + "',settb=" + tbExpr + ",setpts=N,fps=" + rate + "," + evenDimensions + "[v]");
      } else {
        const groups = [];
        for (let i = 0; i < ranges.length; i += maxSelectTerms) groups.push(ranges.slice(i, i + maxSelectTerms));
        parts.push("[0:V:0]fps=" + rate + "[vbase];");
        const splitV = treeSplit("[vbase]", groups.length, "split", "vg");
        parts.push(splitV.graph);
        const vOuts = [];
        for (const [gi, group] of groups.entries()) {
          const winStart = group[0][0];
          const winEnd = group[group.length - 1][1] + 1;
          const expr = buildSelectExpr(group, winStart);
          const out = "[vo" + gi + "]";
          parts.push(splitV.labels[gi] + "trim=start_frame=" + winStart + ":end_frame=" + winEnd +
            ",setpts=PTS-STARTPTS,select='" + expr + "',settb=" + tbExpr + ",setpts=N" + out + ";");
          vOuts.push(out);
        }
        parts.push(treeConcat(vOuts, false, "vc", "[vcat]"));
        parts.push("[vcat]settb=" + tbExpr + ",setpts=N,fps=" + rate + "," + evenDimensions + "[v]");
      }

      const script = path.join(workDir, "trim-filter.txt");
      fs.writeFileSync(script, parts.join(""), "utf8");
      await withH264(run, ffmpeg, spec, codec => withProgress(run, ffmpeg, [
        ...readInput(input), ...extraAudioInputs, "-filter_complex_threads", "1",
        "-filter_complex_script", script, "-map", "[v]", ...audioMaps,
        "-frames:v", String(keptCount),
        ...codec, ...audioCodec, "-movflags", "+faststart", file
      ], duration, progress));
    } else {
      await withH264(run, ffmpeg, spec, codec => exportRetainedStream(
        run, ffmpeg, ffprobe, spawnChild, input, ranges, frameCount, keptCount,
        rate, extraAudioInputs, audioMaps, file, progress, signal, codec
      ));
    }
  } finally {
    if (pcmPath) await safeRemoveFileAsync(pcmPath);
  }

  const actualFrames = await countVideoFrames(run, ffprobe, file);
  if (actualFrames !== keptCount) {
    throw failure("incomplete_frames",
      "去除重复帧后输出视频帧数与预期不符（预期 " + keptCount + " 帧，实际 " + actualFrames + " 帧）。", 422);
  }
  return duration;
}

async function exportFrames(run, ffmpeg, input, rate, directory, progress, {
  firstOnly = false, pixelFormat, unpremultiply = false, span
} = {}) {
  // Trim after fps to retain the exact original frame grid even for VFR and fractional source in-points.
  const trim = span ? ",trim=start_frame=" + span[0] + ":end_frame=" + (span[1] + 1) + ",setpts=PTS-STARTPTS" : "";
  const video = input.isImage ? ["-frames:v", "1"] : ["-vf", "fps=" + rate + trim, "-fps_mode", "passthrough"];
  if (unpremultiply) {
    // AE's still template multiplies RGB by alpha against black. Reverse only RGB before matting.
    const channels = ["r", "g", "b"].map(channel =>
      channel + "='if(gt(alpha(X,Y),0),min(255,round(255*" + channel + "(X,Y)/alpha(X,Y))),0)'");
    video.push("-vf", "format=gbrap,geq=" + channels.join(":") + ":a='alpha(X,Y)',format=rgba");
  }
  if (firstOnly && !input.isImage) video.push("-frames:v", "1");
  await withProgress(run, ffmpeg, [...readInput(input), "-map", input.videoMap, "-an", "-sn", "-dn",
    ...video, ...(pixelFormat ? ["-pix_fmt", pixelFormat] : []), "-start_number", "1",
    ...sequencePng,
    path.join(directory, pngPattern)], input.duration, progress);
  const frames = await pngFiles(directory);
  if (!frames.length) throw failure("empty_output", "处理区间内没有图像帧。", 422);
  return frames;
}

async function framesToVideo(run, ffmpeg, frames, frameCount, rate, audio, file, mute, progress, spec) {
  const useAudio = audio.hasAudio && !mute;
  const videoDuration = frameCount / rate;
  const outDuration = Math.max(audio.duration, videoDuration);
  await withH264(run, ffmpeg, { ...spec, frames: frameCount, rate }, codec => withProgress(run, ffmpeg, [
    "-framerate", String(rate), "-start_number", "1", "-i", path.join(frames, pngPattern),
    ...(useAudio ? [...readInput(audio), "-map", "0:v:0", "-map", "1:a:0", "-af",
      "aresample=async=1:first_pts=0,apad,atrim=duration=" + outDuration.toFixed(8)] : ["-map", "0:v:0"]),
    "-vf", evenDimensions, "-frames:v", String(frameCount),
    ...(useAudio ? ["-t", outDuration.toFixed(8)] : []), ...codec, ...audioCodec,
    "-movflags", "+faststart", file
  ], outDuration, progress));
}

function cutChanges(cuts, frameCount, rate, targetRate, duration) {
  const ends = [...cuts].filter(index => index > 0 && index < frameCount).sort((a, b) => a - b).concat(frameCount);
  const [rn, rd] = toRational(rate);
  const [tn, td] = toRational(targetRate);
  const rNum = tn * rd;
  const rDen = td * rn;
  const g = gcd(rNum, rDen);
  const bNum = BigInt(rNum / g);
  const bDen = BigInt(rDen / g);
  const exactFramesDuration = Math.abs(duration - (frameCount * rd) / rn) <= 1e-5;
  const spans = [];
  let start = 0;
  let targetStart = 0;
  for (const end of ends) {
    let targetEnd;
    if (end < frameCount || exactFramesDuration) {
      // 严格 BigInt 有理数半入（.5 向上取整），消除 IEEE-754 浮点误差（如 49/24*60 精确得 123）。
      targetEnd = Number((BigInt(end) * bNum * 2n + bDen) / (bDen * 2n));
    } else {
      targetEnd = Math.round(duration * targetRate);
    }
    if (targetEnd > targetStart) {
      spans.push({ start, end, frames: targetEnd - targetStart, targetStart, targetEnd });
    }
    start = end;
    targetStart = targetEnd;
  }
  return spans;
}

function sortedEdges(blockedEdges) {
  if (Array.isArray(blockedEdges)) return blockedEdges;
  return [...blockedEdges].sort((a, b) => a - b);
}

function hasEdgeInRange(sorted, from, to) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length && sorted[lo] <= to;
}

function isRepairableRun(item, frameCount, blockedEdges, rate) {
  const { from, to, start, end } = item;
  const sorted = sortedEdges(blockedEdges);
  const withinDuration = rate ? (to - from) * 4 <= rate + 1e-9 : end - start <= 0.25 + 1e-9;
  return from > 0 && to < frameCount && withinDuration && !hasEdgeInRange(sorted, from, to);
}

function repairableRuns(runs, frameCount, blockedEdges, rate) {
  const sorted = sortedEdges(blockedEdges);
  return runs.filter(item => isRepairableRun(item, frameCount, sorted, rate));
}

function findLeftPositionIndex(positions, pos) {
  let lo = 0;
  let hi = positions.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (positions[mid] <= pos + 1e-9) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

async function modelUpsample(context, frames, source, directory, rate, targetRate, duration, blockedEdges, progress, key, show, skipFrames, size) {
  const { run, models, stage, signal } = context;
  const result = frameDirectory(directory, "interpolated");
  const spans = cutChanges(blockedEdges, frames.length, rate, targetRate, duration);
  const total = spans.reduce((count, span) => count + span.frames, 0);
  if (!total) throw failure("interpolation_output_incomplete", "补帧区间没有可输出的帧。", 422);
  stage("interpolating", { done: 0, total }, models.features[key].provider);
  const batched = key === "pg104" || key === "rife426";
  const { stepNum, stepDen } = rationalRatio(rate, targetRate);
  const pending = [];
  let first = 0;
  let held = 0;
  let model;
  function showSegment(segment, index) {
    // 先检查预览节流（避免无用反查），再以二分查找 O(log K) 结合 positions 反查实际左侧原画帧。
    if (typeof show?.ready === "function" && !show.ready()) return;
    const { output, span, positions, targetStart = span.targetStart, sourceStart = span.start } = segment;
    const pos = Math.max(0, ((targetStart + index) * stepNum) / stepDen - sourceStart);
    const original = positions && positions.length
      ? span.start + positions[findLeftPositionIndex(positions, pos)]
      : Math.min(span.end - 1, span.start + Math.floor(pos));
    show(original, path.join(output, pngName(index)));
  }
  const publish = async ({ output, count, first }) => {
    const generated = await validateSequentialPngs(
      output, count,
      key === "rife" ? "legacy_interpolation_incomplete" : "interpolation_output_incomplete",
      "补帧模型输出帧数或序列完整性异常。", signal, output === result ? 1 : undefined
    );
    if (output === result) return;
    for (const [index, name] of generated.entries()) {
      if (signal?.aborted) throw failure("canceled", "任务已取消。");
      const from = path.join(output, name);
      const to = path.join(result, pngName(first + index));
      await fs.promises.rename(from, to);
      const frame = context.job.enhancementFrame;
      if (frame?.enhancedPath === from) frame.enhancedPath = to;
    }
    await safeRemoveDirAsync(output);
  };
  const copyFrame = async (sourceFile, targetFile) => {
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    await linkOrCopyFile(sourceFile, targetFile);
  };
  for (const [part, span] of spans.entries()) {
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    const sourceFrames = span.end - span.start;
    if (sourceFrames === 1) {
      for (let index = 0; index < span.frames; index++) {
        await copyFrame(path.join(source, frames[span.start]), path.join(result, pngName(first + index)));
      }
      held += span.frames;
    } else {
      const output = batched && spans.length === 1 ? result : frameDirectory(directory, "span-out-" + part);
      const schedule = { targetStart: span.targetStart, sourceStart: span.start, stepNum, stepDen };
      const segment = { output, count: span.frames, first, span, ...schedule };
      if (batched) {
        // 两个 Python 引擎只读取清单指定的区间，去重时 positions 仍相对该区间起点。
        if (skipFrames?.size) {
          const positions = [];
          for (let index = span.start; index < span.end; index++) {
            if (!skipFrames.has(index)) positions.push(index - span.start);
          }
          if (positions.length >= 2 && positions.length < sourceFrames) {
            Object.assign(segment, { positions, sourceFrames });
          }
        }
        pending.push({ ...segment, input: source, inputCount: sourceFrames });
      } else {
        // NCNN 只接受独立目录。没有切镜时可以直接读整段。
        const input = spans.length === 1 ? source : frameDirectory(directory, "span-in-" + part);
        if (input !== source) {
          for (let index = span.start; index < span.end; index++) {
            await copyFrame(path.join(source, frames[index]), path.join(input, pngName(index - span.start)));
          }
        }
        model = await models.interpolate(run, input, output, span.frames, (done, index = done - 1) => {
          showSegment(segment, index);
          progress(first + Math.min(done, span.frames), total);
        }, key, schedule, signal, size);
        if (input !== source) await safeRemoveDirAsync(input);
        await publish(segment);
      }
    }
    first += span.frames;
    progress(batched ? held : first, total);
  }
  if (pending.length) {
    let part = 0;
    let offset = 0;
    model = await models.interpolateSpans(run, directory, pending, done => {
      while (part < pending.length && done > offset + pending[part].count) offset += pending[part++].count;
      if (pending[part]) showSegment(pending[part], done - offset - 1);
      progress(held + Math.min(done, total - held), total);
    }, key, signal);
    for (const segment of pending) await publish(segment);
  }
  return { directory: result, count: total, model };
}

const motionInterpolation = fps => "minterpolate=fps=" + fps + ":mi_mode=mci:scd=fdiff";

async function ffmpegUpsampleFrames(context, source, frames, work, rate, fps, duration, blockedEdges, progress, show) {
  const { run, ffmpeg, stage, signal } = context;
  const output = frameDirectory(work, "interpolated");
  const spans = cutChanges(blockedEdges || new Set(), frames.length, rate, fps, duration);
  const total = spans.reduce((count, span) => count + span.frames, 0) || Math.max(1, Math.round(duration * fps));
  const tail = Math.max(4, Math.round(rate * 0.25));
  stage("interpolating", { done: 0, total }, "FFmpeg");

  const { stepNum, stepDen } = rationalRatio(rate, fps);
  // 无切镜/转场且多帧时直接单次运行，零额外分段开销。
  if (spans.length === 1 && spans[0].end - spans[0].start > 1) {
    await run(ffmpeg, [...common, "-progress", "pipe:1", "-framerate", String(rate), "-start_number", "1",
      "-i", path.join(source, pngPattern), "-vf", "tpad=stop_mode=clone:stop=" + tail + "," + motionInterpolation(fps),
      "-an", "-frames:v", String(total), "-fps_mode", "passthrough", "-pix_fmt", "rgb24",
      ...sequencePng, "-start_number", "1", path.join(output, pngPattern)], (line, stream) => {
      const frame = stream === "stdout" && /^frame=\s*(\d+)$/.exec(line);
      if (frame) {
        const done = Number(frame[1]);
        if (done) show(Math.min(frames.length - 1, Math.floor(((done - 1) * stepNum) / stepDen)), path.join(output, pngName(done - 1)));
        progress(done, total);
      }
    });
    await validateSequentialPngs(output, total, "incomplete_frames", "FFmpeg 补帧输出不完整。", signal, 1);
    progress(total, total);
    return { directory: output, count: total };
  }

  const srcTb = frameTimebaseExpr(rate);
  const targetTb = frameTimebaseExpr(fps);
  let written = 0;
  for (const span of spans) {
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    if (span.end - span.start === 1) {
      const src = path.join(source, frames[span.start]);
      for (let i = 0; i < span.frames; i++) {
        if (signal?.aborted) throw failure("canceled", "任务已取消。");
        const dst = path.join(output, pngName(written + i));
        await linkOrCopyFile(src, dst);
        if (i === 0) show(span.start, dst);
      }
      written += span.frames;
      progress(written, total);
    } else {
      // 先截断镜头，再复制首尾作运动估计。输入和输出都直接使用全局编号。
      const segVf = "trim=end_frame=" + (span.end - span.start) +
        ",tpad=start=1:start_mode=clone:stop_mode=clone:stop=" + tail +
        ",settb=" + srcTb + ",setpts=N+" + (span.start - 1) + "," + motionInterpolation(fps) +
        ",select='gte(pts\\," + span.targetStart + ")',settb=" + targetTb + ",setpts=N,trim=end_frame=" + span.frames;
      await run(ffmpeg, [...common, "-progress", "pipe:1", "-framerate", String(rate),
        "-start_number", String(span.start + 1), "-start_number_range", "1", "-i", path.join(source, pngPattern),
        "-vf", segVf, "-an", "-frames:v", String(span.frames), "-fps_mode", "passthrough", "-pix_fmt", "rgb24",
        ...sequencePng, "-start_number", String(written + 1), path.join(output, pngPattern)], (line, stream) => {
        const frame = stream === "stdout" && /^frame=\s*(\d+)$/.exec(line);
        if (frame) {
          const done = Math.min(Number(frame[1]), span.frames);
          if (done) {
            const orig = Math.min(span.end - 1, Math.max(span.start, Math.floor(((span.targetStart + done - 1) * stepNum) / stepDen)));
            show(orig, path.join(output, pngName(written + done - 1)));
          }
          progress(written + done, total);
        }
      });
      written += span.frames;
      progress(written, total);
    }
  }
  await validateSequentialPngs(output, total, "incomplete_frames", "FFmpeg 补帧输出不完整。", signal, 1);
  progress(total, total);
  return { directory: output, count: total };
}

async function ffmpegUpsampleVideo(context, video, work, rate, fps, map, progress) {
  const { run, ffmpeg, ffprobe, stage } = context;
  stage("interpolating", undefined, "FFmpeg");
  const interpolated = path.join(work, "interpolated.mp4");
  const blocked = map?.noInterpolate || map?.cuts || new Set();
  const frameCount = map?.frames?.length || Math.max(1, Math.round(video.duration * rate));
  const videoDelay = leadingVideoDelayOf(video);
  const effectiveDuration = videoDelay > 0.5 / rate ? frameCount / rate : video.duration;
  const spans = cutChanges(blocked, frameCount, rate, fps, effectiveDuration);
  const total = spans.reduce((count, span) => count + span.frames, 0) || Math.max(1, Math.round(effectiveDuration * fps));
  const outDuration = total / fps;
  const spec = { width: video.width, height: video.height, frames: total, rate: fps,
    signal: context.signal, preview: context.job?.options?.preview };

  // 单段可补帧时直接单滤镜直出；含转场/硬切时按每段目标帧数拆分：
  // 保持段使用 tpad=stop_mode=clone 复制 (span.frames - 1) 份；多帧插值段前补 1 帧并保留全局源帧号时间戳（N + seg.start - 1），
  // 再按全局目标起始帧 pts >= seg.targetStart 截取并统一目标时基 settb + setpts=N，与 Python 调度保持同一全局采样时刻。
  const srcTb = frameTimebaseExpr(rate);
  const targetTb = frameTimebaseExpr(fps);
  if (spans.length === 1 && spans[0].end - spans[0].start > 1) {
    const tail = Math.max(4, Math.round(rate * 0.25));
    const filter = "fps=" + rate + ",tpad=stop_mode=clone:stop=" + tail + "," + motionInterpolation(fps) +
      ",settb=" + targetTb + ",setpts=N,fps=" + fps + "," + evenDimensions;
    await withH264(run, ffmpeg, spec, codec => withProgress(run, ffmpeg, [
      ...readInput(video), "-map", video.videoMap, "-an", "-sn", "-dn",
      "-vf", filter, "-frames:v", String(total), ...codec, "-movflags", "+faststart", interpolated
    ], outDuration, progress));
    const actual = await countVideoFrames(run, ffprobe, interpolated);
    if (actual !== total) {
      throw failure("incomplete_frames", "FFmpeg 补帧输出帧数与预期不符（预期 " + total + "，实际 " + actual + "）。", 422);
    }
    return { file: interpolated, duration: outDuration, frames: total };
  }

  const tail = Math.max(4, Math.round(rate * 0.25));
  const maxSpansPerBatch = 96;
  const allowFastSeek = spans.length > maxSpansPerBatch ? await isStrictCfrForSeek(run, ffprobe, video, rate) : false;
  const renderBatch = async (batchSpans, outFile, batchProgress, codec = videoCodec) => {
    const batchFrames = batchSpans.reduce((acc, seg) => acc + seg.frames, 0);
    const batchDur = batchFrames / fps;
    const winStart = batchSpans[0].start;
    const winEnd = batchSpans[batchSpans.length - 1].end;
    const { inputObj, trimStart, trimEnd } = buildSeekWindowInput(video, winStart, winEnd, rate, allowFastSeek);
    const parts = [
      "[0:V:0]fps=" + rate + ",trim=start_frame=" + trimStart + ":end_frame=" + trimEnd + ",setpts=PTS-STARTPTS[vsrc];"
    ];
    const splitV = treeSplit("[vsrc]", batchSpans.length, "split", "vs");
    parts.push(splitV.graph);
    const outLabels = [];
    for (const [i, seg] of batchSpans.entries()) {
      const out = "[vo" + i + "]";
      const relStart = seg.start - winStart;
      const relEnd = seg.end - winStart;
      const base = splitV.labels[i] + "trim=start_frame=" + relStart + ":end_frame=" + relEnd;
      if (seg.end - seg.start === 1) {
        const padExpr = seg.frames > 1 ? ",tpad=stop_mode=clone:stop=" + (seg.frames - 1) : "";
        parts.push(base + ",setpts=PTS-STARTPTS" + padExpr + ",settb=" + targetTb + ",setpts=N" + out + ";");
      } else {
        parts.push(base + ",tpad=start=1:start_mode=clone:stop_mode=clone:stop=" + tail +
          ",settb=" + srcTb + ",setpts=N+" + (seg.start - 1) + "," + motionInterpolation(fps) +
          ",select='gte(pts\\," + seg.targetStart + ")',settb=" + targetTb + ",setpts=N,trim=start_frame=0:end_frame=" + seg.frames + out + ";");
      }
      outLabels.push(out);
    }
    parts.push(treeConcat(outLabels, false, "vc", "[vcat]"));
    parts.push("[vcat]settb=" + targetTb + ",setpts=N,fps=" + fps + "," + evenDimensions + "[v]");

    const script = path.join(work, "interp-filter-" + path.basename(outFile, ".mp4") + ".txt");
    fs.writeFileSync(script, parts.join(""), "utf8");
    await withProgress(run, ffmpeg, [
      ...readInput(inputObj), "-filter_complex_threads", "1",
      "-filter_complex_script", script, "-map", "[v]", "-an", "-sn", "-dn",
      "-frames:v", String(batchFrames), ...codec, "-movflags", "+faststart", outFile
    ], batchDur, batchProgress);
    const actualBatch = await countVideoFrames(run, ffprobe, outFile);
    if (actualBatch !== batchFrames) {
      throw failure("incomplete_frames", "FFmpeg 补帧分段输出帧数与预期不符（预期 " + batchFrames + "，实际 " + actualBatch + "）。", 422);
    }
  };

  // 转场密集长片超过 96 段时自动分批渲染再无损拼接，防止滤镜图节点过度膨胀。
  if (spans.length <= maxSpansPerBatch) {
    await withH264(run, ffmpeg, spec, codec => renderBatch(spans, interpolated, progress, codec));
  } else {
    // The concatenated batches need one consistent H.264 profile even if a device becomes unavailable.
    const batchFiles = [];
    const listPath = path.join(work, "interp-batches.txt");
    try {
      let doneFrames = 0;
      for (let bi = 0; bi < spans.length; bi += maxSpansPerBatch) {
        if (context.signal?.aborted) throw failure("canceled", "任务已取消。");
        const slice = spans.slice(bi, bi + maxSpansPerBatch);
        const sliceFrames = slice.reduce((acc, s) => acc + s.frames, 0);
        const batchFile = path.join(work, "interp-batch-" + bi + ".mp4");
        batchFiles.push(batchFile);
        const startRatio = doneFrames / total;
        const spanRatio = sliceFrames / total;
        await renderBatch(slice, batchFile, value => progress(startRatio + value * spanRatio));
        doneFrames += sliceFrames;
      }
      fs.writeFileSync(listPath, batchFiles.map(p => "file '" + p.replace(/'/g, "'\\''") + "'").join("\n"), "utf8");
      await run(ffmpeg, [
        ...common, "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", "-movflags", "+faststart", interpolated
      ]);
      const actual = await countVideoFrames(run, ffprobe, interpolated);
      if (actual !== total) {
        throw failure("incomplete_frames", "FFmpeg 补帧拼接输出帧数与预期不符（预期 " + total + "，实际 " + actual + "）。", 422);
      }
    } finally {
      for (const bf of batchFiles) await safeRemoveFileAsync(bf);
      await safeRemoveFileAsync(listPath);
    }
  }
  return { file: interpolated, duration: outDuration, frames: total };
}

async function validateSinglePng(filePath, errorCode, message) {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    throw failure(errorCode, message + "（修复帧文件缺失）。", 422);
  }
  if (!stat.isFile() || stat.size < 24) {
    throw failure(errorCode, message + "（修复帧文件为空或已损坏）。", 422);
  }
  const handle = await fs.promises.open(filePath, "r");
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await handle.read(header, 0, 8, 0);
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (bytesRead < 8 || !header.equals(pngSig)) {
      throw failure(errorCode, message + "（修复帧 PNG 文件头无效）。", 422);
    }
  } finally {
    await handle.close();
  }
}

async function repairBatch(context, frameDir, frames, group, step, size) {
  const { run, models, signal } = context;
  const work = path.dirname(frameDir);
  const input = frameDirectory(work, "repair-in");
  const output = frameDirectory(work, "repair-out");
  const references = [group[0].from - 1, ...group.map(item => item.to)];
  const count = references.length * step;
  try {
    for (const [i, index] of references.entries()) {
      if (signal?.aborted) throw failure("canceled", "任务已取消。");
      await linkOrCopyFile(path.join(frameDir, frames[index]), path.join(input, pngName(i)));
    }
    await models.repairBatch(run, input, output, count, signal, size);
    const names = await validateSequentialPngs(output, count, "legacy_interpolation_incomplete",
      "旧版 RIFE 批量修复输出不完整", signal);
    // Only publish interior samples. The final interval consists of clamped copies of the last reference.
    const replacements = [];
    for (const [i, { from, to }] of group.entries()) {
      for (let index = from; index < to; index++) {
        const source = path.join(output, names[i * step + index - from + 1]);
        await validateSinglePng(source, "legacy_interpolation_incomplete", "旧版 RIFE 卡顿修复输出不完整");
        replacements.push([source, path.join(frameDir, frames[index])]);
      }
    }
    for (const [source, target] of replacements) {
      if (signal?.aborted) throw failure("canceled", "任务已取消。");
      await fs.promises.rename(source, target);
    }
  } finally {
    await safeRemoveDirAsync(input);
    await safeRemoveDirAsync(output);
  }
}

async function repairRuns(context, frameDir, frames, runs, blockedEdges, rate, progress, size) {
  const { run, models, signal } = context;
  const eligible = repairableRuns(runs, frames.length, blockedEdges, rate);
  const pair = i => path.join(frameDir, frames[i]);
  for (let index = 0; index < eligible.length;) {
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    const { from, to } = eligible[index];
    const step = to - from + 1;
    let end = index + 1;
    // Join only adjacent pairs sharing a reference. Power-of-two steps keep NCNN's float phase exact.
    if (models.repairBatch && (step & (step - 1)) === 0) {
      while (end < eligible.length && (end - index + 2) * step <= 128 &&
          eligible[end].from - 1 === eligible[end - 1].to && eligible[end].to - eligible[end].from + 1 === step) end++;
    }
    if (models.repairBatch && (end > index + 1 || step > 2)) {
      await repairBatch(context, frameDir, frames, eligible.slice(index, end), step, size);
    } else {
      for (let current = from; current < to; current++) {
        if (signal?.aborted) throw failure("canceled", "任务已取消。");
        const target = pair(current);
        const tmpTarget = target + ".repair-tmp.png";
        await safeRemoveFileAsync(tmpTarget);
        try {
          await models.repair(run, pair(from - 1), pair(to), tmpTarget, (current - from + 1) / step, signal);
          await validateSinglePng(tmpTarget, "legacy_interpolation_incomplete", "旧版 RIFE 卡顿修复输出不完整");
          if (signal?.aborted) throw failure("canceled", "任务已取消。");
          await fs.promises.rename(tmpTarget, target);
        } catch (error) {
          await safeRemoveFileAsync(tmpTarget);
          throw error;
        }
      }
    }
    index = end;
    progress(index / eligible.length);
  }
  return eligible;
}

function outputRange(layer, run) {
  return {
    start: Number((layer.rangeStart + run.start).toFixed(8)),
    end: Number((layer.rangeStart + run.end).toFixed(8)),
    frames: run.to - run.from
  };
}

async function firstPicture({ run, ffmpeg }, input, destination, rate) {
  // 只解码处理区间的第一帧。成品对比用 PNG，避免依赖 CEP 对 H.264 的支持。
  const filter = (rate ? "fps=" + rate + "," : "") + "scale='min(3840,iw)':'min(3840,ih)':force_original_aspect_ratio=decrease";
  await run(ffmpeg, [...common, ...readInput(input), "-map", "0:V:0", "-an", "-sn", "-dn", "-vf", filter,
    "-frames:v", "1", "-pix_fmt", "rgb24", "-threads:v", "1", "-compression_level", "1", "-update", "1", destination]);
  if (!fs.statSync(destination).size) throw failure("empty_output", "无法读取对比帧。", 422);
}

// 写入自带行对齐的 24 位 BMP，CEP 可直接读取分析器的小图，无需再启动 FFmpeg。
function analysisBitmap(rgb, width, height) {
  const stride = (width * 3 + 3) & ~3;
  const bmp = Buffer.alloc(54 + stride * height);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(-height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  for (let y = 0, i = 0; y < height; y++) {
    let offset = 54 + y * stride;
    for (let x = 0; x < width; x++, i += 3) {
      bmp[offset++] = rgb[i + 2];
      bmp[offset++] = rgb[i + 1];
      bmp[offset++] = rgb[i];
    }
  }
  return bmp;
}

async function enhance(context) {
  const { run, ffmpeg, ffprobe, job, layer, directory, progress, stage, models } = context;
  const { deduplicate, keepByLayer, fps, scale, model, mute, preview, interpolationModel, upscaleModel } = job.options;
  const reportFrames = (start, end) => (done, total) => {
    progress(start + (end - start) * Math.min(1, done / total), { done: Math.min(done, total), total });
  };
  stage("analyzing");
  let input = await inspect(run, ffprobe, layer, "picture");
  if (input.isImage && (deduplicate !== "off" || fps !== undefined)) {
    throw failure("unsupported_image_operation", "图片仅支持超分辨率。", 422);
  }
  if (preview) input = limitPreview(input);
  let rate = input.frameRate || 1 / job.selection.composition.frameDuration;
  if (deduplicate !== "review" && fps !== undefined && fps <= rate) {
    throw failure("invalid_target_fps", "目标帧率须大于源素材帧率。", 422);
  }
  const work = frameDirectory(directory, "work");
  try {
    const first = path.join(work, "first.png");
    const initialLeadingDelay = leadingVideoDelayOf(input);
    const firstTime = layer.rangeStart + (initialLeadingDelay > 0.001 ? initialLeadingDelay : 0);
    const sourceRate = rate;
    let previewIssue;
    if (!input.isImage && deduplicate !== "review") {
      try {
        await firstPicture(context, input, first, rate);
        job.enhancementFrame = { layerId: layer.id, originalPath: first, frameIndex: 0, compositionTime: firstTime };
        context.onFrame?.();
      } catch (error) {
        if (error.code === "canceled") throw error;
        console.warn("Cannot read enhancement input frame", error.message);
        previewIssue = { code: "preview_failed", message: "无法读取原片预览帧。" };
      }
    }
    const interpolationKeys = fps ? models.interpolationKeys(model, interpolationModel) : [];
    const hasModel = interpolationKeys.length > 0;
    const analysisProfile = model === "anime" ? "anime" : "general";
    const analysisMode = deduplicate === "off" ? "transitions" : "full";
    let shiftedToVideoStart = false;
    let transitionDetector;
    let initialTransitionFallback;
    if (deduplicate !== "off" || fps !== undefined) {
      if (models?.features?.transnetv2?.available && typeof models.prepareTransNetV2 === "function") {
        // 完整校验 TransNetV2 模型与运行库 SHA-256；model_integrity 与 canceled 严格向上抛出，不静默跳过。
        transitionDetector = await models.prepareTransNetV2(context.signal);
      } else if (models?.features?.transnetv2?.broken && models.features.transnetv2.reason) {
        initialTransitionFallback = models.features.transnetv2.reason;
      }
    }
    const thumbnails = [];
    let nextSample = Date.now() + 900;
    function sampleSource(index, width, height, readPixels, final) {
      if (nextSample === Infinity || (!final && Date.now() < nextSample) || job.enhancementFrame?.frameIndex === index) return;
      nextSample = Date.now() + 900;
      const originalPath = path.join(work, "analysis-" + index + ".bmp");
      try {
        fs.writeFileSync(originalPath, analysisBitmap(readPixels(), width, height));
        thumbnails.push(originalPath);
        if (thumbnails.length > 3) fs.unlinkSync(thumbnails.shift());
      } catch (error) {
        console.warn("Cannot refresh analysis thumbnail", error.message);
        nextSample = Infinity;
        return;
      }
      job.enhancementFrame = { layerId: layer.id, originalPath, frameIndex: index, compositionTime: firstTime + index / sourceRate };
      context.onFrame?.();
    }
    const analyze = (target, onProgress) => frameMap(run, ffmpeg, target, rate, onProgress, {
      workDir: work, profile: analysisProfile, mode: analysisMode,
      onSample: deduplicate === "review" ? undefined : sampleSource,
      signal: context.signal, spawnChild: context.spawnChild, transitionDetector, initialTransitionFallback
    });
    let map = deduplicate !== "off" || fps !== undefined
      ? await analyze(input, value => progress(value * 0.06)) : undefined;
    const detected = map ? duplicateRuns(map, input, rate) : [];
    const choices = selectedRuns(detected, layer, keepByLayer?.[layer.id] || [], rate);
    const result = {
      duration: input.duration, frameRate: input.isImage ? undefined : rate, width: input.width, height: input.height,
      duplicateRuns: detected.map(item => outputRange(layer, item)),
      ...(map?.transitionModel ? { transitionModel: map.transitionModel } : {}),
      ...(map?.transitionFallback ? { transitionFallback: map.transitionFallback } : {})
    };
    const compareTrimmed = preview && deduplicate === "remove" && (scale || fps);
    if (!input.isImage && ((preview && !compareTrimmed) || deduplicate === "review")) {
      result.originalPreviewPath = path.join(directory, "original.webm");
      result.previewDuration = await makePreview(run, ffmpeg, input, result.originalPreviewPath);
    }
    const ranged = () => ({
      start: shiftedToVideoStart && initialLeadingDelay > 0.001
        ? Number((layer.rangeStart + initialLeadingDelay).toFixed(8))
        : layer.rangeStart,
      duration: result.duration
    });
    if (deduplicate === "review") {
      result.previewPath = result.originalPreviewPath;
      return result;
    }
    let frames;
    let frameDir;
    let expectedOutputFrames;
    let originalDir = path.join(work, "source-frames");
    let sampleStep = 1;
    let lastSample = 0;
    function show(frameIndex, enhancedPath) {
      // 仅传递已写完的文件路径，限制大帧的解码频率。任务列表不携带图片内容。
      if (input.isImage || Date.now() - lastSample < 900 || frameIndex % sampleStep || !frames?.[frameIndex]) return;
      const originalPath = path.join(originalDir, frames[frameIndex]);
      if (!fs.existsSync(enhancedPath)) return;
      // 去重后帧号属于缩短的序列。按原时间轴依次跨过真正删除的区间，保留用户指定的帧。
      let sourceIndex = frameIndex;
      if (result.removedRuns) {
        for (const run of choices) {
          if (sourceIndex < run.from) break;
          sourceIndex += run.to - run.from;
        }
      }
      job.enhancementFrame = { layerId: layer.id, originalPath, enhancedPath, frameIndex,
        compositionTime: firstTime + sourceIndex / sourceRate };
      context.onFrame?.();
      lastSample = Date.now();
    }
    show.ready = () => !input.isImage && Date.now() - lastSample >= 900;

    async function releaseFrames(dir) {
      // 面板异步读取这对图片，换阶段时先让当前路径脱离即将删除的序列。
      const sample = job.enhancementFrame;
      for (const field of ["originalPath", "enhancedPath"]) {
        if (!sample?.[field] || path.dirname(sample[field]) !== dir) continue;
        const saved = path.join(work, path.basename(dir) + "-" + field + ".png");
        await linkOrCopyFile(sample[field], saved);
        sample[field] = saved;
      }
      await safeRemoveDirAsync(dir);
    }
    let alphaSource;
    let video = input;
    let output;
    const combined = Boolean(scale && fps);
    if (deduplicate === "remove" && choices.length) {
      stage("deduplicating");
      const staged = path.join(work, "trimmed.mp4");
      const duration = await exportRetained(run, ffmpeg, ffprobe, input, map, choices, rate, staged, mute,
        value => progress(0.06 + value * 0.06),
        { signal: context.signal, spawnChild: context.spawnChild, preview });
      input = video = {
        ...input, file: staged, start: 0, duration,
        videoStartOffset: 0, audioStartOffset: 0, hasAudio: input.hasAudio && !mute
      };
      if (initialLeadingDelay > 0.001) shiftedToVideoStart = true;
      if (fps !== undefined) map = remapFrameMapAfterRemoval(map, choices);
      expectedOutputFrames = Math.round(duration * rate);
      result.removedRuns = choices.map(item => outputRange(layer, item));
      result.duration = duration;
    }
    if (compareTrimmed) {
      result.originalPreviewPath = path.join(directory, "original.webm");
      result.previewDuration = await makePreview(run, ffmpeg, input, result.originalPreviewPath);
    }
    if (input.isImage || scale || deduplicate === "repair" || hasModel) {
      stage("preparingFrames");
      frameDir = frameDirectory(work, "source-frames");
      // The Windows RIFE loader uses a three-byte stride even for BGRA input. Enhanced MP4 is opaque.
      const pixelFormat = input.isImage ? undefined : "rgb24";
      frames = await exportFrames(run, ffmpeg, video, rate, frameDir, value => progress(0.12 + value * 0.08), { pixelFormat });
      if (input.isImage) {
        // CEP 不能直接显示 TIFF 等所有源格式，保留与超分模型输入相同的 PNG。
        result.originalPreviewPath = path.join(directory, "original.png");
        await linkOrCopyFile(path.join(frameDir, frames[0]), result.originalPreviewPath);
        job.enhancementFrame = { layerId: layer.id, originalPath: result.originalPreviewPath, frameIndex: 0 };
        context.onFrame?.();
      }
      if (input.isImage && scale && /^(?:rgba|bgra|argb|abgr|gbrap|yuva|ya\d|pal8)/.test(input.pixelFormat)) {
        // 部分 NCNN 构建在处理第四通道时丢失 Vulkan 设备。模型只处理 RGB，原透明度单独放大。
        alphaSource = result.originalPreviewPath;
        frameDir = frameDirectory(work, "rgb");
        await run(ffmpeg, [...common, "-i", alphaSource, "-pix_fmt", "rgb24", "-frames:v", "1",
          "-threads:v", "1", "-compression_level", "1", "-update", "1", path.join(frameDir, frames[0])]);
        await safeRemoveDirAsync(originalDir);
      }
    }
    const blockedEdges = map?.noInterpolate || map?.cuts || new Set();
    const directRepairEligible = Boolean(
      deduplicate === "repair" && choices.length && fps &&
      interpolationKeys.some(key => key === "pg104" || key === "rife426")
    );
    const directRepairRuns = directRepairEligible && frames
      ? repairableRuns(choices, frames.length, blockedEdges, rate) : [];
    const directSkipFrames = new Set();
    for (const item of directRepairRuns) {
      for (let index = item.from; index < item.to; index++) directSkipFrames.add(index);
    }
    let repairedDone = false;
    const repair = async (start, end) => {
      if (deduplicate !== "repair" || !choices.length || repairedDone) return;
      // 仅在存在真实可修复区间（有首尾参考帧、<=0.25s 且不跨切镜/转场）时才要求旧 RIFE 修复模型。
      const eligible = repairableRuns(choices, frames.length, blockedEdges, rate);
      if (!eligible.length) {
        result.repairedRuns = [];
        repairedDone = true;
        return;
      }
      if (!models.features.rife?.available) {
        throw failure("media_unavailable",
          models.features.rife?.reason || "回退路径缺少 RIFE 卡顿修复模型，无法完成卡顿修复。", 503);
      }
      stage("repairing");
      const repaired = await repairRuns(context, frameDir, frames, eligible, blockedEdges, rate,
        value => progress(start + value * (end - start)), result);
      result.repairedRuns = repaired.map(item => outputRange(layer, item));
      repairedDone = true;
    };
    if (!combined && !directRepairEligible) await repair(0.20, 0.26);
    if (scale) {
      const upscaled = frameDirectory(work, "upscaled");
      const key = models.upscaleKey(model, scale, upscaleModel);
      const resize = key === "esrganGeneral" && scale === 2;
      const total = frames.length;
      const upscaleEnd = combined ? 0.64 : 0.91;
      const modelEnd = resize ? upscaleEnd - 0.07 : upscaleEnd;
      const report = reportFrames(0.26, modelEnd);
      stage("upscaling", { done: 0, total }, models.features[key].provider);
      result.upscaleModel = await models.upscale(run, frameDir, upscaled, scale, model, (done, index = done - 1) => {
        show(index, path.join(upscaled, pngName(index)));
        report(done, total);
      }, upscaleModel, context.signal, { width: result.width, height: result.height, frames: total });
      await validateSequentialPngs(upscaled, total, "incomplete_frames", "超分输出不完整。", context.signal, 1);
      report(total, total);
      if (combined) {
        // 补帧时仍按真实原帧对比。每秒最多留一帧，长片最多留八帧，去重后也按同一时间轴配对。
        originalDir = frameDirectory(work, "samples");
        sampleStep = Math.max(2, Math.ceil(rate), Math.ceil(total / 8));
        for (let i = 0; i < total; i += sampleStep) {
          if (context.signal?.aborted) throw failure("canceled", "任务已取消。");
          await linkOrCopyFile(path.join(frameDir, frames[i]), path.join(originalDir, frames[i]));
        }
      }
      lastSample = 0;
      if (!job.enhancementFrame?.enhancedPath) show(0, path.join(upscaled, pngName(0)));
      await releaseFrames(frameDir);
      frameDir = upscaled;
      if (resize) {
        // Produce the requested 2x frames before any interpolation.
        const resized = frameDirectory(work, "upscaled-2x");
        const pixelFormat = input.isImage ? [] : ["-pix_fmt", "rgb24"];
        await withProgress(run, ffmpeg, ["-framerate", String(rate), "-start_number", "1", "-i", path.join(upscaled, pngPattern),
          "-vf", "scale=iw/2:ih/2:flags=lanczos", ...pixelFormat, ...sequencePng, "-start_number", "1",
          path.join(resized, pngPattern)], total / rate, value => progress(modelEnd + value * (upscaleEnd - modelEnd)));
        await validateSequentialPngs(resized, total, "incomplete_frames", "超分缩放输出不完整。", context.signal, 1);
        frameDir = resized;
        if (job.enhancementFrame?.enhancedPath) job.enhancementFrame.enhancedPath = path.join(resized, pngName(job.enhancementFrame.frameIndex));
        await releaseFrames(upscaled);
      }
      const resolution = await probe(run, ffprobe, path.join(frameDir, pngName(0)));
      result.width = resolution.width;
      result.height = resolution.height;
    }
    if (combined && !directRepairEligible) await repair(0.64, 0.69);
    if (fps) {
      const interpolationStart = combined ? 0.69 : 0.26;
      const interpolationEnd = combined ? 0.91 : 0.80;
      const report = reportFrames(interpolationStart, interpolationEnd);
      const videoDelay = leadingVideoDelayOf(video);
      const videoFramesDuration = frames && videoDelay > 0.5 / rate ? frames.length / rate : video.duration;
      let interpolatedFrames;
      for (const key of interpolationKeys) {
        const supportsDirect = key === "pg104" || key === "rife426";
        if (!supportsDirect && directRepairEligible && !repairedDone) {
          await repair(interpolationStart, interpolationStart + 0.03);
        }
        const attempt = frameDirectory(work, key);
        try {
          const skip = supportsDirect && directSkipFrames.size ? directSkipFrames : undefined;
          interpolatedFrames = await modelUpsample(context, frames, frameDir, attempt, rate, fps, videoFramesDuration, blockedEdges, report, key, show, skip, result);
          result.interpolationModel = interpolatedFrames.model || { provider: "保留原画面" };
          if (supportsDirect && directRepairEligible && !repairedDone) {
            result.repairedRuns = directRepairRuns.map(item => outputRange(layer, item));
            repairedDone = true;
          }
          break;
        } catch (error) {
          if (context.signal?.aborted) throw failure("canceled", "任务已取消。");
          if (!["interpolation_unavailable", "vulkan_processing_failed", "legacy_interpolation_incomplete", "interpolation_output_incomplete"].includes(error.code) ||
            (key === interpolationKeys[interpolationKeys.length - 1] && !context.ffmpegInterpolation)) throw error;
          result.interpolationFallback = [result.interpolationFallback, error.message].filter(Boolean).join(" ");
          lastSample = 0;
          if (scale) show(0, path.join(frameDir, pngName(0)));
          else if (job.enhancementFrame?.enhancedPath) {
            delete job.enhancementFrame.enhancedPath;
            context.onFrame?.();
          }
          await safeRemoveDirAsync(attempt);
        }
      }
      if (frameDir) {
        if (!interpolatedFrames) {
          if (directRepairEligible && !repairedDone) await repair(interpolationStart, interpolationStart + 0.03);
          interpolatedFrames = await ffmpegUpsampleFrames(context, frameDir, frames, work, rate, fps, videoFramesDuration, blockedEdges, report, show);
          result.interpolationModel = { provider: "FFmpeg" };
        }
        // 所有模型回退、补做修复和 FFmpeg 补帧共用同一输入。只在完整输出通过校验后释放。
        await releaseFrames(frameDir);
        if (combined) await releaseFrames(originalDir);
        frameDir = interpolatedFrames.directory;
        expectedOutputFrames = interpolatedFrames.count;
      } else {
        const interpolated = await ffmpegUpsampleVideo(context, video, work, rate, fps, map,
          value => progress(interpolationStart + value * (interpolationEnd - interpolationStart)));
        video = { ...video, file: interpolated.file, start: 0, duration: interpolated.duration, videoStartOffset: 0, audioStartOffset: 0, hasAudio: false };
        if (initialLeadingDelay > 0.001) shiftedToVideoStart = true;
        expectedOutputFrames = interpolated.frames;
        result.interpolationModel = { provider: "FFmpeg" };
      }
      result.frameRate = rate = fps;
    }
    if (input.isImage) {
      output = path.join(directory, "enhanced.png");
      const enlarged = path.join(frameDir, pngName(0));
      if (alphaSource) {
        const mask = "[1:v]format=rgba,alphaextract,scale=" + result.width + ":" + result.height + ":flags=bicubic[alpha]";
        await run(ffmpeg, [...common, "-i", enlarged, "-i", alphaSource, "-filter_complex",
          mask + ";[0:v][alpha]alphamerge,format=rgba", "-frames:v", "1", "-threads:v", "1", "-compression_level", "1", "-update", "1", output]);
      } else await fs.promises.rename(enlarged, output);
      result.previewPath = preview ? output : undefined;
      result.artifacts = preview ? [] : [artifact(output, "image", "超分图像", { ...ranged(), width: result.width, height: result.height })];
      return result;
    }

    output = path.join(work, "enhanced.mp4");
    const encodingStart = scale ? 0.91 : fps ? 0.80 : 0.30;
    const encodeProgress = value => progress(encodingStart + value * (0.99 - encodingStart));
    const spec = { width: result.width, height: result.height, rate, preview, signal: context.signal };
    stage("encoding");
    if (context.signal?.aborted) throw failure("canceled", "任务已取消。");
    if (frameDir) {
      const remDelay = leadingVideoDelayOf(input);
      const audioSource = audioInputForVideo(input, remDelay);
      if (remDelay > 0.001) shiftedToVideoStart = true;
      await framesToVideo(run, ffmpeg, frameDir, fps ? expectedOutputFrames : frames.length, rate, audioSource, output, mute, encodeProgress, spec);
      await releaseFrames(frameDir);
    } else if (video !== input) {
      // FFmpeg interpolation already produced a padded, frame-counted H.264 track at the target rate.
      if (input.hasAudio && !mute) {
        const audio = audioInputForVideo(input, leadingVideoDelayOf(input));
        const duration = Math.max(audio.duration, video.duration);
        const reuseAudio = result.removedRuns && Math.abs(duration - audio.duration) < 1e-8;
        await withProgress(run, ffmpeg, ["-i", video.file, ...(reuseAudio ? ["-i", audio.file] : readInput(audio)),
          "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy",
          ...(reuseAudio ? ["-c:a", "copy"] : ["-af",
            "aresample=async=1:first_pts=0,apad,atrim=duration=" + duration.toFixed(8), ...audioCodec]),
          "-movflags", "+faststart", output], duration, encodeProgress);
      } else {
        output = video.file;
        encodeProgress(1);
      }
    } else if (result.removedRuns) {
      // The retained video already includes the aligned AAC track or the requested mute.
      output = video.file;
      encodeProgress(1);
    } else {
      const audio = video.hasAudio && !mute;
      await withH264(run, ffmpeg, { ...spec, frames: Math.round(video.duration * rate) }, codec =>
        withProgress(run, ffmpeg, [...readInput(video), "-map", video.videoMap,
          ...(audio ? ["-map", "0:a:0"] : []), "-sn", "-dn",
          "-vf", evenDimensions, ...(audio ? ["-t", video.duration.toFixed(8)] : []),
          ...codec, ...audioCodec, "-movflags", "+faststart", output], video.duration, encodeProgress));
    }
    const actual = await probe(run, ffprobe, output);
    result.width = actual.width;
    result.height = actual.height;
    result.frameRate = actual.frameRate;
    if (expectedOutputFrames) {
      const actualVideoFrames = await countVideoFrames(run, ffprobe, output);
      if (actualVideoFrames !== expectedOutputFrames) {
        throw failure("incomplete_frames",
          "最终增强视频帧数与预期不符（预期 " + expectedOutputFrames + " 帧，实际 " + actualVideoFrames + " 帧）。", 422);
      }
      result.duration = expectedOutputFrames / rate;
    } else if (actual.duration > 0) {
      result.duration = actual.duration;
    }
    if (preview) {
      result.previewPath = path.join(directory, "preview.webm");
      result.previewDuration = await makePreview(run, ffmpeg, { ...input, file: output, start: 0 }, result.previewPath);
    } else if (!previewIssue) {
      const original = path.join(directory, "original.png");
      const processed = path.join(directory, "comparison.png");
      try {
        await firstPicture(context, { ...input, file: output, start: 0 }, processed);
        await linkOrCopyFile(first, original);
        result.originalPreviewPath = original;
        result.previewPath = processed;
      } catch (error) {
        if (error.code === "canceled") throw error;
        console.warn("Cannot read enhancement output frame", error.message);
        previewIssue = { code: "preview_failed", message: "已生成成品，无法读取对比帧。" };
      }
    }
    if (context.signal?.aborted) throw failure("canceled", "任务已取消。");
    if (!preview) {
      const published = path.join(directory, "enhanced.mp4");
      await fs.promises.rename(output, published);
      if (context.signal?.aborted) {
        await safeRemoveFileAsync(published);
        throw failure("canceled", "任务已取消。");
      }
      output = published;
      if (previewIssue) result.issue = previewIssue;
    }
    result.artifacts = preview ? [] : [artifact(output, "video", "增强视频", {
      ...ranged(), width: result.width, height: result.height, frameRate: result.frameRate
    })];
    return result;
  } finally {
    if (job.enhancementFrame) {
      delete job.enhancementFrame;
      context.onFrame?.();
    }
    await safeRemoveDirAsync(work);
  }
}

async function frameHasContent(run, ffmpeg, filePath) {
  let hasBox = false;
  const sink = process.platform === "win32" ? "NUL" : "/dev/null";
  try {
    await run(ffmpeg, [...common, "-loglevel", "info", "-i", filePath, "-vf", "bbox", "-f", "null", sink], (line, stream) => {
      if (stream === "stderr" && /\bw:\s*[1-9]\d*\s+h:\s*[1-9]\d*/.test(line)) hasBox = true;
    });
  } catch (error) {
    if (error.code === "canceled") throw error;
    console.warn("参考帧内容检测失败，保留当前帧。", error.message);
    return true;
  }
  return hasBox;
}

// ffprobe 的 videoDuration 是相对容器起点的结束时间。图层可能已裁去部分或全部前导空段。
function matteVideoInput(input) {
  if (input.isImage) return input;
  const leadingVideoDelay = leadingVideoDelayOf(input);
  const start = input.start + leadingVideoDelay;
  const duration = Math.min(input.duration - leadingVideoDelay, (input.videoDuration ?? Infinity) - start);
  if (duration <= 0) throw failure("invalid_range", "处理区间没有可用的视频画面。", 422);
  return { ...input, start, duration };
}

function matteFrameCount(input, rate) {
  return input.isImage ? 1 : Math.max(1, Math.round(input.duration * rate));
}

function mattePreviewWindow(input, rate, prompt) {
  input = matteVideoInput(input);
  const total = matteFrameCount(input, rate);
  const count = Math.min(total, Math.max(1, Math.round(5 * rate)));
  const entries = prompt?.frames ?? (prompt ? [prompt] : []);
  // Match anchor_prompt: a full box takes precedence over a foreground click.
  const anchor = entries.find(frame => frame.box) ??
    entries.find(frame => frame.x !== undefined || frame.points?.some(point => point.label === 1));
  if (prompt && !anchor) throw failure("missing_subject", "预览需要框选主体或添加保留点。");
  const indices = entries.map(frame => frame.frameIndex ?? 0);
  if (indices.some(i => !Number.isSafeInteger(i) || i < 0 || i >= total)) {
    throw failure("invalid_range", "标注帧超出素材处理区间，请重新读取参考帧。", 422);
  }
  const main = anchor?.frameIndex ?? 0;
  const first = Math.max(0, main - count + 1);
  const last = Math.min(main, total - count);
  const center = main - Math.floor(count / 2);
  let start = Math.max(first, Math.min(last, center));
  let covered = 0;
  // Coverage changes only when an annotation crosses either end of the window.
  for (const candidate of [start, ...indices, ...indices.map(i => i - count + 1)]) {
    if (candidate < first || candidate > last) continue;
    const hits = indices.filter(i => i >= candidate && i < candidate + count).length;
    if (hits > covered || (hits === covered && Math.abs(candidate - center) < Math.abs(start - center))) {
      start = candidate;
      covered = hits;
    }
  }
  const end = start + count;
  const frames = entries.filter((_, i) => indices[i] >= start && indices[i] < end)
    .map(frame => ({ ...frame, frameIndex: (frame.frameIndex ?? 0) - start }));
  const skipped = indices.filter(i => i < start || i >= end);
  const offset = start / rate;
  return {
    input: { ...input, start: input.start + offset, duration: Math.min(5, input.duration - offset) },
    prompt: prompt?.frames ? { frames } : frames[0],
    info: {
      previewStartFrame: start, previewEndFrame: end - 1, skippedFrameIndices: skipped,
      ...(skipped.length ? { issue: { code: "preview_annotations_outside_window",
        message: "预览仅覆盖第 " + (start + 1) + "–" + end + " 帧。第 " +
          skipped.map(i => i + 1).join("、") + " 帧的标注将在正式生成时使用。" } } : {})
    }
  };
}

async function pickReferenceFrame(run, ffmpeg, input, rate, directory, progress, requestedIndex, { unpremultiply = false } = {}) {
  const totalFrames = matteFrameCount(input, rate);
  const outPath = path.join(directory, pngName(0));
  const extractAt = async (index, targetDir) => {
    if (index < 0 || index >= totalFrames) throw failure("invalid_range", "参考帧超出素材处理区间。", 422);
    // 延迟视频按完整序列的 fps 网格选帧，避免逐帧 seek 重置时间戳造成取整偏差。
    const span = input.videoStartOffset > 0 && index > 0 ? [index, index] : undefined;
    const offset = span ? 0 : index / rate;
    const targetInput = offset > 0 ? { ...input, start: input.start + offset, duration: input.duration - offset } : input;
    await exportFrames(run, ffmpeg, targetInput, rate, targetDir, progress, { firstOnly: true, unpremultiply, span });
    return index;
  };
  if (requestedIndex !== undefined) {
    const chosen = await extractAt(requestedIndex, directory);
    return { previewPath: outPath, frameIndex: chosen, totalFrames, artifacts: [] };
  }
  let chosen = await extractAt(0, directory);
  if (totalFrames > 1 && !(await frameHasContent(run, ffmpeg, outPath))) {
    const probeDir = frameDirectory(directory, "pick-probe");
    try {
      const candidates = [...new Set([
        1, 2, 3, Math.floor(totalFrames / 4), Math.floor(totalFrames / 2), totalFrames - 1
      ].filter(idx => idx > 0 && idx < totalFrames))];
      for (const idx of candidates) {
        const probeFile = path.join(probeDir, pngName(0));
        await fs.promises.rm(probeFile, { force: true });
        await extractAt(idx, probeDir);
        if (await frameHasContent(run, ffmpeg, probeFile)) {
          await fs.promises.rename(probeFile, outPath);
          chosen = idx;
          break;
        }
      }
    } finally {
      await fs.promises.rm(probeDir, { recursive: true, force: true });
    }
  }
  return { previewPath: outPath, frameIndex: chosen, totalFrames, artifacts: [] };
}

async function matte(context) {
  const { run, ffmpeg, ffprobe, job, layer, directory, progress } = context;
  const { mode, pickFrame, frameIndex } = job.options;
  const videoOnly = mode === "track" || mode === "videoFine" || !!job.matteSequence;
  if (mode === "paint" && !pickFrame) {
    const base = job.matteSequence;
    const allStrokes = job.options.retouch.strokes;
    const restoreIndices = [...new Set(allStrokes.filter(s => s.restore).map(s => s.index))].sort((a, b) => a - b);
    const restoreMap = new Map();
    let restoreDir;
    try {
      if (restoreIndices.length) {
        const input = matteVideoInput(await inspect(run, ffprobe, layer, "video", { decodeAlpha: true }));
        if (input.frameRate !== base.frameRate) throw failure("source_changed", "原素材帧率已变化。", 409);
        restoreDir = frameDirectory(directory, "paint-restore-src");
        // 将需要恢复原图的帧按连续区间合并，整批单次 FFmpeg 提取（O(N) 替代逐帧 O(N^2) 重复解码）。
        const spans = [];
        for (const idx of restoreIndices) {
          const prev = spans[spans.length - 1];
          if (prev && idx === prev[1] + 1) prev[1] = idx;
          else spans.push([idx, idx]);
        }
        let extracted;
        if (spans.length === 1) {
          extracted = await exportFrames(run, ffmpeg, input, base.frameRate, restoreDir,
            value => progress(value * 0.35), { span: spans[0] });
        } else {
          const terms = spans.map(([a, b]) => (a === b ? "eq(n\\," + a + ")" : "between(n\\," + a + "\\," + b + ")"));
          const selectExpr = balancedOrExpr(terms);
          const vf = "fps=" + base.frameRate + ",select='" + selectExpr + "',setpts=N/FRAME_RATE/TB";
          const script = vf.length > 2048 ? path.join(restoreDir, "select.txt") : undefined;
          try {
            if (script) await fs.promises.writeFile(script, vf + "\n", "utf8");
            await withProgress(run, ffmpeg, [
              ...readInput(input), "-map", input.videoMap, "-an", "-sn", "-dn",
              ...(script ? ["-filter_script:v", script] : ["-vf", vf]),
              "-fps_mode", "passthrough", "-start_number", "1",
              ...sequencePng, path.join(restoreDir, pngPattern)
            ], input.duration, value => progress(value * 0.35));
          } finally {
            if (script) await safeRemoveFileAsync(script);
          }
          extracted = await pngFiles(restoreDir);
        }
        if (extracted.length !== restoreIndices.length) {
          throw failure("incomplete_frames", "无法完整提取原素材恢复参考帧。", 422);
        }
        for (let i = 0; i < restoreIndices.length; i++) {
          restoreMap.set(restoreIndices[i], path.join(restoreDir, extracted[i]));
        }
      }
      const paintContext = restoreIndices.length
        ? { ...context, progress: (value, counts) => progress(0.35 + value * 0.65, counts) }
        : context;
      return await retouchSequence(paintContext, async (work, [index], _, report) => {
        const strokes = allStrokes.filter(stroke => stroke.index === index);
        const folder = frameDirectory(work, "paint");
        const output = path.join(folder, pngName(0));
        const original = restoreMap.get(index);
        await paintFrame(context, work, path.join(path.dirname(base.path), pngName(index)), original, output, strokes);
        if (original) {
          restoreMap.delete(index);
          await safeRemoveFileAsync(original);
        }
        report(1);
        return { artifacts: [{ path: output, width: base.width, height: base.height, frames: 1 }] };
      }, pngName);
    } finally {
      if (restoreDir) await safeRemoveDirAsync(restoreDir);
    }
  }
  const input = matteVideoInput(await inspect(run, ffprobe, layer, videoOnly ? "video" : "picture", {
    decodeAlpha: true,
    stillFrame: !videoOnly && layer.isStill === true && layer.matteStillFrame === true
  }));
  if (mode === "subject" && !input.isImage) {
    throw failure("unsupported_subject_tracking", "主体抠图目前支持图片，请为人物视频选择人物抠图或视频精细抠图。", 422);
  }
  const rate = input.frameRate || 1 / job.selection.composition.frameDuration;
  if (job.matteSequence) {
    const { frames, frameRate } = job.matteSequence;
    if (rate !== frameRate) throw failure("source_changed", "素材帧率与原抠图任务不符。", 409);
    if (pickFrame) {
      await exportFrames(run, ffmpeg, input, rate, directory, progress, { span: [frameIndex, frameIndex] });
      return { previewPath: path.join(directory, pngName(0)), frameIndex, totalFrames: frames, artifacts: [] };
    }
    return retouchSequence(context, (directory, span, prompt, progress) =>
      renderMatte({ ...context, directory, progress }, input, rate, prompt, span), pngName);
  }
  if (pickFrame) {
    return pickReferenceFrame(run, ffmpeg, input, rate, directory, progress, frameIndex, {
      unpremultiply: input.isImage && layer.mattePremultiplied === true
    });
  }
  return renderMatte(context, input, rate, job.options.prompt);
}

async function renderMatte(context, input, rate, prompt, span) {
  const { run, ffmpeg, ffprobe, job, layer, directory, progress, stage, models, signal } = context;
  const { mode, preview, decontaminate, edgeShift, feather, matteModel = "auto", anchorFrame } = job.options;
  const post = { decontaminate, edgeShift, feather };
  const videoFine = mode === "videoFine";
  let previewInfo;
  if (preview) {
    ({ input, prompt, info: previewInfo } = mattePreviewWindow(input, rate, prompt));
    post.previewStartFrame = previewInfo.previewStartFrame;
  }
  if (videoFine && !prompt && Number.isSafeInteger(anchorFrame) && anchorFrame >= 0) {
    if (preview && previewInfo) {
      if (anchorFrame >= previewInfo.previewStartFrame && anchorFrame <= previewInfo.previewEndFrame) {
        post.anchorFrame = anchorFrame - previewInfo.previewStartFrame;
      }
    } else if (!span) {
      post.anchorFrame = anchorFrame;
    }
  }
  const original = frameDirectory(directory, "source-frames");
  const result = frameDirectory(directory, "alpha");
  let committed = 0, released = 0, releasing;
  let inputReleased = false, keepAlpha = false;
  try {
    if (!input.isImage && preview) {
      await makePreview(run, ffmpeg, input, path.join(directory, "original.webm"));
    }
    if (videoFine) stage("preparingFrames");
    const frames = await exportFrames(run, ffmpeg, input, rate, original, value => progress(value * 0.3),
      { unpremultiply: input.isImage && layer.mattePremultiplied === true, span });
    if (prompt && (prompt.frames ?? [prompt]).some(frame => (frame.frameIndex ?? 0) >= frames.length)) {
      throw failure("invalid_range", "导出的画面未覆盖标注帧，请检查素材处理区间。", 422);
    }
    if (post.anchorFrame !== undefined && post.anchorFrame >= frames.length) {
      throw failure("invalid_range", "自动锚点帧超出素材处理区间，请重新预览。", 422);
    }
    const onProgress = value => progress(0.3 + value * 0.65);
    let tracking;
    if (videoFine) {
      const useHr = matteModel !== "mam2" && models.features.matanyone?.available && models.features.birefnetHr?.available;
      if (!prompt) stage("matteSeed", undefined, models.features[useHr ? "birefnetHr" : "birefnet"].provider);
      tracking = await models.matteVideoFine(run, original, result,
        provider => {
          progress(0.4);
          stage("matting", { done: 0, total: frames.length }, provider || models.features.matteVideoFine.provider);
        },
        counts => progress(0.4 + 0.55 * counts.done / counts.total, counts), signal, prompt, post, matteModel);
    } else if (mode === "subject" && typeof models.matteImageFine === "function") {
      tracking = await models.matteImageFine(run, original, result, prompt, onProgress, signal, post, matteModel);
    } else if (mode === "track") tracking = await models.track(run, original, result, prompt, onProgress, signal, post);
    else {
      // MODNet 按原序写完 PNG 才报告进度，且不会回读或重试。一次只删一个文件，避免堆积异步请求。
      async function releaseWritten() {
        while (released < committed) await safeRemoveFileAsync(path.join(original, frames[released++]));
        releasing = undefined;
      }
      const onWritten = (done, total) => {
        if (total !== frames.length || done !== committed + 1 || done > total) {
          throw failure("incomplete_frames", "人物抠图输出帧序号异常。", 422);
        }
        committed = done;
        releasing ??= releaseWritten();
      };
      await models.matte(run, original, result, mode, onProgress, signal, post,
        mode === "person" && !input.isImage ? onWritten : undefined);
    }
    const outputs = await validateSequentialPngs(result, frames.length, "incomplete_frames", "抠图输出序列与素材不一致。", signal);
    if (outputs.some((name, index) => name !== frames[index])) {
      throw failure("incomplete_frames", "抠图输出序列与素材不一致。", 422);
    }
    await releasing;
    await fs.promises.rm(original, { recursive: true, force: true });
    inputReleased = true;
    const first = path.join(result, pngName(0));
    const probeResult = await probe(run, ffprobe, first);
    if (!/^(?:rgba|argb|bgra|abgr|yuva|gbrap|ya)/.test(probeResult.pixelFormat || "")) {
      throw failure("missing_alpha", "抠图结果没有透明通道。", 422);
    }
    let previewPath = first;
    if (!input.isImage && preview) {
      previewPath = path.join(directory, "preview.webm");
      await run(ffmpeg, [...common, "-framerate", String(rate), "-i", path.join(result, pngPattern),
        "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", "-crf", "33", "-b:v", "0", previewPath]);
    }
    const { width, height } = probeResult;
    const response = { ...tracking, ...previewInfo, previewPath, previewDuration: input.duration, duration: input.duration, width, height,
      originalPreviewPath: preview ? input.isImage ? input.file : path.join(directory, "original.webm") : undefined,
      artifacts: preview ? [] : [artifact(first, input.isImage ? "image" : "sequence", "抠图结果", {
        start: layer.rangeStart + (input.start - layer.sourceIn), duration: input.duration, width, height,
        ...(input.isImage ? {} : { frameRate: rate, frames: frames.length })
      })] };
    keepAlpha = input.isImage || !preview;
    return response;
  } finally {
    if (!inputReleased) {
      await releasing;
      await safeRemoveDirAsync(original);
    }
    // 视频预览只交付 WebM。图片预览、正式导出和局部重抠仍要使用 PNG。
    if (!keepAlpha) await safeRemoveDirAsync(result);
  }
}

module.exports = {
  enhance,
  matte,
  mattePreviewWindow,
  cutChanges,
  isRepairableRun,
  repairRuns,
  remapFrameMapAfterRemoval,
  rationalRatio,
  balancedOrExpr,
  exportRetained,
  exportRetainedStream,
  exportRetainedAudioPcm,
  validateSequentialPngs,
  ffmpegUpsampleVideo,
  findLeftPositionIndex,
  isStrictCfrForSeek,
  leadingVideoDelayOf,
  selectedRuns
};
