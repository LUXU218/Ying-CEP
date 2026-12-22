"use strict";

const fs = require("fs");
const path = require("path");
const { failure } = require("./ffmpeg.cjs");

// The saved input and the alpha sequence belong to the same layer of the completed job.
function retouchSource(ref, lookup) {
  const { jobId, layerId } = ref || {};
  const base = typeof jobId === "string" && /^[a-f0-9]{32}$/.test(jobId) && lookup(jobId);
  const layer = base?.selection?.layers?.find(row => row.id === layerId);
  const result = base?.results?.find(row => row.layerId === layerId);
  const sequence = result?.artifacts?.find(item => item.mediaType === "sequence");
  if (base?.kind !== "matte" || base.state !== "completed" || !layer || !Number.isSafeInteger(layerId) ||
      !Number.isSafeInteger(sequence?.frames) || sequence.frames < 1 || !(sequence.frameRate > 0) ||
      typeof sequence.path !== "string" || path.basename(sequence.path) !== "frame-00000001.png") {
    throw failure("missing_matte_sequence", "找不到原抠图序列，请重新选择已完成的视频抠图任务。", 409);
  }
  return { selection: { ...base.selection, layers: [layer] }, inputs: base.inputs?.filter(row => row.layerId === layerId),
    stamp: result.sourceStamp || base.seedStamp, sequence };
}

function spanPrompt(prompt, start, end) {
  if (!prompt) return;
  const frames = (prompt.frames || [prompt]).filter(frame => {
    const index = frame.frameIndex ?? 0;
    return index >= start && index <= end;
  }).map(frame => ({ ...frame, frameIndex: (frame.frameIndex ?? 0) - start }));
  if (!frames.some(frame => frame.x !== undefined || frame.box || frame.points?.some(point => point.label === 1))) {
    throw failure("missing_subject", "请在每个重抠区间内至少框选或点选一次主体。");
  }
  return frames.length === 1 ? frames[0] : { frames };
}

function validColorKey(key) {
  return Number.isInteger(key?.tolerance) && key.tolerance >= 0 && key.tolerance <= 100 &&
    Array.isArray(key.colors) && key.colors.length >= 1 && key.colors.length <= 6 &&
    key.colors.every(color => Array.isArray(color) && color.length === 3 &&
      color.every(v => Number.isInteger(v) && v >= 0 && v <= 255));
}

function retouchOptions({ jobId, layerId, ranges, strokes }, settings, total) {
  const { pickFrame, frameIndex, preview, mode, prompt } = settings;
  if (mode === "subject" || preview && !pickFrame) throw failure("invalid_options", "局部重抠仅支持视频序列。");
  if (pickFrame) {
    if (!Number.isSafeInteger(frameIndex) || frameIndex < 0 || frameIndex >= total) throw failure("invalid_range", "参考帧超出原序列。");
    return { jobId, layerId };
  }
  if (mode === "paint") {
    let points = 0;
    if (!Array.isArray(strokes) || !strokes.length || strokes.some(s =>
      !Number.isSafeInteger(s?.index) || s.index < 0 || s.index >= total ||
      !Number.isInteger(s.size) || s.size < 1 || s.size > 256 || typeof s.restore !== "boolean" ||
      !Array.isArray(s.path) || !s.path.length || (points += s.path.length) > 20000 ||
      (s.colorKey !== undefined && (s.polygon || s.restore || s.size !== 1 || s.path.length !== 1 || !validColorKey(s.colorKey))) ||
      (s.polygon !== undefined && (s.polygon !== true || s.restore || s.path.length < 3)) ||
      s.path.some(p => !Array.isArray(p) || p.length !== 2 || p.some(v => !Number.isFinite(v) || v < 0 || v > 1)))) {
      throw failure("invalid_options", "修补笔迹无效或过长，请分次修补。");
    }
    const frames = [...new Set(strokes.map(s => s.index))].sort((a, b) => a - b);
    return { jobId, layerId, ranges: frames.map(n => [n, n]), strokes };
  }
  // Ranges are zero-based, inclusive, ordered and merged by the editor.
  if (!Array.isArray(ranges) || !ranges.length || ranges.some((range, i) =>
    !Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger) ||
    range[0] < 0 || range[0] > range[1] || range[1] >= total || (i && range[0] <= ranges[i - 1][1] + 1))) {
    throw failure("invalid_range", "请选择原序列内有效的重抠帧。");
  }
  if (prompt) {
    if ((prompt.frames || [prompt]).some(frame => !ranges.some(([a, b]) =>
      (frame.frameIndex ?? 0) >= a && (frame.frameIndex ?? 0) <= b))) {
      throw failure("invalid_range", "标注帧不在重抠范围内，请调整帧号或清除多余标注。");
    }
    for (const [a, b] of ranges) spanPrompt(prompt, a, b);
  }
  return { jobId, layerId, ranges };
}

async function retouchSequence(context, render, pngName) {
  const { job, directory, progress, signal } = context;
  const { ranges } = job.options.retouch;
  const base = job.matteSequence;
  const sourceDirectory = path.dirname(base.path);
  const alpha = path.join(directory, "alpha");
  const work = path.join(directory, "retouch");
  const pending = path.join(work, "sequence");
  const output = index => path.join(pending, pngName(index));
  const total = ranges.reduce((sum, [start, end]) => sum + end - start + 1, 0);
  fs.mkdirSync(work);
  try {
    fs.mkdirSync(pending);
    let done = 0, cursor = 0, model;
    const copyUntil = async limit => {
      let failed;
      async function copyNext() {
        while (!failed && !signal.aborted && cursor < limit) {
          const index = cursor++;
          const source = path.join(sourceDirectory, pngName(index));
          try {
            const stat = await fs.promises.stat(source);
            if (!stat.isFile() || !stat.size) {
              throw failure("missing_matte_sequence", "原抠图序列缺少第 " + (index + 1) + " 帧。", 409);
            }
            if (!failed && !signal.aborted) await fs.promises.copyFile(source, output(index));
          } catch (error) {
            failed ??= error.code === "ENOENT"
              ? failure("missing_matte_sequence", "原抠图序列缺少第 " + (index + 1) + " 帧。", 409)
              : error;
          }
        }
      }
      // Let every outstanding file handle close before removing the staging directory.
      await Promise.all(Array.from({ length: Math.min(8, limit - cursor) }, copyNext));
      if (signal.aborted) throw failure("canceled", "任务已取消。");
      if (failed) throw failed;
    };
    for (const [start, end] of ranges) {
      await copyUntil(start);
      const count = end - start + 1;
      const prompt = spanPrompt(job.options.prompt, start, end);
      const part = await render(work, [start, end], prompt, value =>
        progress((done + value * count) / total, { done: done + Math.floor(value * count), total }));
      const [artifact] = part.artifacts;
      if (artifact.frames !== count || artifact.width !== base.width || artifact.height !== base.height) {
        throw failure("incomplete_frames", "重抠帧的数量或尺寸与原序列不符。", 422);
      }
      model = { matteModel: part.matteModel, matteFallback: part.matteFallback || model?.matteFallback };
      for (let i = 0; i < count; i++) {
        fs.renameSync(path.join(path.dirname(artifact.path), pngName(i)), output(cursor++));
      }
      fs.rmdirSync(path.dirname(artifact.path));
      done += count;
    }
    await copyUntil(base.frames);
    if (signal.aborted) throw failure("canceled", "任务已取消。");
    fs.renameSync(pending, alpha);
    return { ...model, width: base.width, height: base.height, duration: base.duration,
      previewPath: path.join(alpha, pngName(ranges[0][0])), frameIndex: ranges[0][0], totalFrames: base.frames,
      artifacts: [{ ...base, path: path.join(alpha, pngName(0)), name: "抠图修正版（" +
        (job.options.mode === "paint" ? "局部修补 " : "重抠 ") + total + " 帧）" }] };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = { retouchSource, retouchOptions, retouchSequence };
