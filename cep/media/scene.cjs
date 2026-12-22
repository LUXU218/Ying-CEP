"use strict";

const fs = require("fs");
const path = require("path");
const { common, failure } = require("./ffmpeg.cjs");

function sourceInput(input, duration = input.duration) {
  return ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm,avi,mpegts,mpeg,asf,flv,mxf",
    "-ss", input.start.toFixed(6), "-t", duration.toFixed(6), "-i", input.file];
}

function isCut(scores, lag, index, floor) {
  // 隔帧差很小而两次相邻帧差都很大时，画面闪了一帧又恢复，两个边界都应保留在原镜头内。
  const flash = i => scores[i] > floor && scores[i + 1] > floor &&
    lag[(i + 1) % 2][Math.floor((i + 1) / 2)] < Math.min(scores[i], scores[i + 1]) * 0.3;
  if (flash(index - 1) || flash(index)) return false;
  const nearby = scores.slice(Math.max(1, index - 4), index).concat(scores.slice(index + 1, index + 5));
  nearby.sort((a, b) => a - b);
  const midpoint = (nearby.length - 1) / 2;
  const motion = nearby.length ? (nearby[Math.floor(midpoint)] + nearby[Math.ceil(midpoint)]) / 2 : 0;
  return scores[index] > Math.max(floor + motion, motion * 2.25);
}

async function detectCuts(run, ffmpeg, input, layer, frameDuration, threshold, thumbnailDir, progress) {
  if (thumbnailDir) fs.mkdirSync(thumbnailDir, { recursive: true });
  // scdet 的平均绝对帧差以百分比计。沿用原 select 分值的 100 级尺度，静止段降低四分之一。
  const floor = threshold * 100 * 100 / 256 * 0.75;
  const difference = name => "scdet=t=100,metadata@" + name + "=mode=print:key=lavfi.scd.mafd";
  const filter = "[0:V:0]scale=240:135:force_original_aspect_ratio=decrease:force_divisible_by=2," +
    "format=rgb24,split=3[even][odd][scene];" +
    "[even]select='not(mod(n,2))'," + difference("even") + "[timeline];" +
    "[odd]select='mod(n,2)'," + difference("odd") + ",nullsink;" +
    "[scene]" + difference("motion") + ",metadata=mode=select:key=lavfi.scd.mafd:function=greater:value=" +
    floor + ":enable='gt(n,0)',settb=AVTB,metadata@thumb=mode=print:key=lavfi.scd.mafd[cuts]";
  const scores = [], lag = [[], []], candidates = [];
  // 第一帧保证无切点时也能初始化 JPEG 编码器；直接导出只需时间码。
  const output = thumbnailDir ? ["-c:v", "mjpeg", "-q:v", "6", "-threads:v", "1",
    "-fps_mode", "passthrough", path.join(thumbnailDir, "cut-%08d.jpg")] : ["-f", "null", "-"];
  await run(ffmpeg, [...common, "-loglevel", "info", "-progress", "pipe:1",
    ...sourceInput(input), "-filter_complex", filter, "-map", "[timeline]", "-f", "null", "-",
    "-map", "[cuts]", ...output], (line, stream) => {
    if (stream === "stdout") {
      const elapsed = /^out_time_us=(\d+)$/.exec(line);
      if (elapsed) progress(Math.min(1, Number(elapsed[1]) / 1e6 / input.duration));
      return;
    }
    // pts_time 的有效位数有限，长片中用 AVTB 的整数微秒对齐合成帧。
    const timestamp = /metadata@thumb[^\]]*\].*?\bpts:\s*(-?\d+)/.exec(line);
    if (timestamp) candidates.push({ index: scores.length - 1, offset: Number(timestamp[1]) / 1e6 });
    const score = /metadata@(even|odd|motion)[^\]]*\].*?lavfi\.scd\.mafd=([\d.]+)/.exec(line);
    if (score) {
      const value = Number(score[2]);
      if (score[1] === "motion") scores.push(value);
      else lag[score[1] === "even" ? 0 : 1].push(value);
    }
  });
  if (!scores.length || !candidates.length ||
      lag[0].length !== Math.ceil(scores.length / 2) || lag[1].length !== Math.floor(scores.length / 2)) {
    throw failure("scene_analysis_failed", "无法读取完整的镜头变化数据。", 422);
  }
  const cuts = [], thumbnails = [];
  const margin = frameDuration / 2;
  for (const [number, candidate] of candidates.entries()) {
    const file = thumbnailDir && path.join(thumbnailDir, "cut-" + String(number + 1).padStart(8, "0") + ".jpg");
    const time = Number((Math.round((layer.rangeStart + candidate.offset) / frameDuration) * frameDuration).toFixed(8));
    if (candidate.index && isCut(scores, lag, candidate.index, floor) &&
        time > layer.rangeStart + margin && time < layer.rangeEnd - margin && cuts[cuts.length - 1] !== time) {
      cuts.push(time);
      if (file) thumbnails.push({ time, path: file });
    } else if (file) fs.unlinkSync(file);
  }
  return { cuts, thumbnails };
}

async function makePreview(run, ffmpeg, input, output) {
  const duration = Math.min(input.duration, 12);
  await run(ffmpeg, [...common, ...sourceInput(input, duration), "-map", "0:V:0", "-map", "0:a:0?", "-sn", "-dn",
    "-vf", "scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2",
    "-pix_fmt", "yuv420p", "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "36",
    "-deadline", "realtime", "-cpu-used", "6", "-c:a", "libopus", output], () => {});
  return duration;
}

module.exports = { detectCuts, makePreview };
