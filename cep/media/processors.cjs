"use strict";

const fs = require("fs");
const path = require("path");
const { detectBeats: beatMarkers } = require("./beats.cjs");
const { detectCuts, makePreview } = require("./scene.cjs");
const { artifact, audioCodec, common, evenDimensions, failure, inputOptions, inspect, readInput,
  sourceFile, videoCodec, withProgress } = require("./ffmpeg.cjs");

function alignedCuts(times, layer, frameDuration) {
  const margin = frameDuration / 2;
  const frames = times.map(time => Number((Math.round(time / frameDuration) * frameDuration).toFixed(8)));
  return [...new Set(frames)].filter(time => time > layer.rangeStart + margin && time < layer.rangeEnd - margin)
    .sort((a, b) => a - b);
}

function fixedCuts(layer, interval, frameDuration) {
  if (interval < frameDuration) throw failure("invalid_interval", "固定分段间隔至少为一帧。");
  const count = Math.ceil((layer.rangeEnd - layer.rangeStart - 1e-8) / interval) - 1;
  if (count > 1000) throw failure("too_many_segments", "当前区间的片段太多，请增加分段间隔。");
  const times = Array.from({ length: count }, (_, i) => layer.rangeStart + (i + 1) * interval);
  return alignedCuts(times, layer, frameDuration);
}

async function fixedThumbnails(run, ffmpeg, input, layer, cuts, directory, progress) {
  if (!cuts.length) return [];
  fs.mkdirSync(directory, { recursive: true });
  const result = [];
  // 密集切点顺序解码，稀疏切点直接定位。按实际 PTS 配对，低帧率素材的多个切点可共用一张图。
  const batch = cuts.length > 1 && cuts[1] - cuts[0] <= 2 ? 64 : 1;
  let next = 0;
  for (let i = 0; i < cuts.length; i += batch) {
    const times = cuts.slice(i, i + batch);
    const duration = (cuts[i + batch] ?? layer.rangeEnd) - times[0];
    const offset = time => Math.round((time - times[0]) * 1e6);
    const select = ["not(n)", ...times.slice(1).map(offset).map(t => "gte(pts," + t + ")*lt(prev_pts," + t + ")")];
    const filter = "settb=AVTB,select='" + select.join("+") +
      "',scale=240:135:force_original_aspect_ratio=decrease:force_divisible_by=2,showinfo=checksum=0";
    await run(ffmpeg, [...common, "-loglevel", "info", ...readInput(input, times[0] - layer.rangeStart, duration),
      "-map", input.videoMap, "-frames:v", String(times.length), "-an", "-sn", "-dn", "-vf", filter,
      "-c:v", "mjpeg", "-threads:v", "1", "-q:v", "6", "-fps_mode", "passthrough", "-start_number", String(i + 1),
      path.join(directory, "cut-%08d.jpg")], line => {
      const frame = /showinfo.*\bn:\s*(\d+)\s+pts:\s*(-?\d+)/.exec(line);
      if (!frame) return;
      const file = path.join(directory, "cut-" + String(i + 1 + Number(frame[1])).padStart(8, "0") + ".jpg");
      while (next < cuts.length && offset(cuts[next]) <= Number(frame[2])) result.push({ time: cuts[next++], path: file });
    });
    progress((i + times.length) / cuts.length);
  }
  return result;
}

async function scene({ run, ffmpeg, ffprobe, job, layer, directory, progress }) {
  const input = await inspect(run, ffprobe, layer, "video");
  const { frameDuration } = job.selection.composition;
  const { cutsByLayer, mode, seconds: interval, threshold } = job.options;
  const supplied = cutsByLayer?.[layer.id];
  let cuts;
  let thumbnails = [];
  const thumbs = job.kind === "sceneDetection" ? path.join(directory, "cuts") : undefined;
  if (supplied) {
    cuts = alignedCuts(supplied, layer, frameDuration);
  } else if (mode === "fixed") {
    cuts = fixedCuts(layer, interval, frameDuration);
    if (thumbs) {
      thumbnails = await fixedThumbnails(run, ffmpeg, input, layer, cuts, thumbs, fraction => progress(fraction * 0.8));
    }
  } else {
    ({ cuts, thumbnails } = await detectCuts(run, ffmpeg, input, layer, frameDuration, threshold, thumbs,
      fraction => progress(fraction * (thumbs ? 0.8 : 0.3))));
  }
  if (thumbs) {
    const previewPath = path.join(directory, "preview.webm");
    const previewDuration = await makePreview(run, ffmpeg, input, previewPath);
    return { cuts, thumbnails, previewPath, previewDuration, frameRate: input.frameRate,
      width: input.width, height: input.height, duration: input.duration };
  }
  const times = [layer.rangeStart, ...cuts, layer.rangeEnd];
  const artifacts = [];
  for (let index = 0; index + 1 < times.length; index++) {
    const start = times[index];
    const duration = Number((times[index + 1] - start).toFixed(8));
    const name = "片段 " + (index + 1);
    const output = path.join(directory, "clip-" + String(index + 1).padStart(4, "0") + ".mp4");
    await withProgress(run, ffmpeg, [...readInput(input, start - layer.rangeStart, duration),
      "-map", input.videoMap, "-map", "0:a:0?", "-sn", "-dn", "-vf", evenDimensions,
      ...videoCodec, ...audioCodec, "-movflags", "+faststart", output], duration,
      fraction => progress(0.3 + 0.7 * (index + fraction) / (times.length - 1)));
    artifacts.push(artifact(output, "video", name, { start, duration }));
  }
  return { cuts, artifacts };
}

function wavOutput(index, output, duration, rate, mono = false) {
  // 先重采样再按目标采样数截断，避免两条音轨各自舍入时多出或少掉一个采样。
  const resample = "aresample=async=1:first_pts=0" + (rate ? ":osr=" + rate : "");
  const trim = rate ? "end_sample=" + Math.round(duration * rate) : "duration=" + duration;
  return ["-map", index + ":a:0", "-vn", "-sn", "-dn", ...(mono ? ["-ac", "1"] : []),
    "-af", resample + ",apad,atrim=" + trim, "-c:a", "pcm_s16le", "-rf64", "auto", output];
}

async function extractAudio(run, ffmpeg, input, output, progress, speech = false, duration = input.duration) {
  return withProgress(run, ffmpeg, [...readInput(input), ...wavOutput(0, output, duration, speech ? 16000 : input.sampleRate, speech)],
    input.duration, progress);
}

async function audio({ run, ffmpeg, ffprobe, job, layer, directory, progress, stage, models, signal }) {
  const input = await inspect(run, ffprobe, layer, "audio", { padAudio: true });
  const file = path.join(directory, "audio.wav");
  const separate = job.options.mode === "separate";
  if (separate) stage("extractingAudio");
  await extractAudio(run, ffmpeg, input, file, fraction => progress(fraction * (separate ? 0.1 : 1)));
  const range = { start: layer.rangeStart, duration: input.duration };
  if (!separate) return { artifacts: [artifact(file, "audio", "完整音轨", { ...range, role: "mix" })],
    previewPath: file, previewDuration: input.duration };

  stage("preparingSeparation");
  const showModel = model => model.provider + " · " + model.backend;
  const stems = await models.separate(run, file, directory,
    model => stage("separating", undefined, showModel(model)),
    frames => progress(0.1 + 0.8 * frames.done / frames.total, frames), signal, job.options.separationModel);
  stage("aligningAudio", undefined, showModel(stems.separationModel));
  const tracks = [["vocals", "人声"], ["background", "背景"]].map(([role, name]) => ({
    role, name, file: sourceFile(stems[role]), output: path.join(directory, role + "-aligned.wav")
  }));
  await withProgress(run, ffmpeg, [
    ...tracks.flatMap(track => readInput({ file: track.file, start: 0, duration: input.duration })),
    ...tracks.flatMap((track, i) => wavOutput(i, track.output, input.duration, input.sampleRate))
  ], input.duration, fraction => progress(0.9 + 0.1 * fraction));
  const artifacts = tracks.map(({ role, name, output }) => artifact(output, "audio", name, { ...range, role }));
  // 对齐成品已生成，清理未交付的中间 WAV（audio.wav / vocals.wav / background.wav），避免随任务长期占用数 GB 磁盘。
  const keepPaths = new Set(artifacts.map(item => path.resolve(item.path).toLowerCase()));
  for (const tempWav of [file, ...tracks.map(track => track.file)]) {
    if (!tempWav || keepPaths.has(path.resolve(tempWav).toLowerCase())) continue;
    await fs.promises.unlink(tempWav).catch(err => {
      if (err && err.code !== "ENOENT") console.warn("AeLocalizer failed to clean intermediate separation wav", tempWav, err.message);
    });
  }
  return { artifacts, previewPath: artifacts[0].path, previewDuration: input.duration, separationModel: stems.separationModel };
}

const quickFormats = {
  mp4_hq: { extension: "mp4", video: videoCodec, audio: audioCodec, mux: ["-movflags", "+faststart"] },
  mp4_light: { extension: "mp4", maxWidth: 1080, video: ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "24"],
    audio: audioCodec, mux: ["-movflags", "+faststart"] },
  gif: { extension: "gif", maxWidth: 640, fps: 15 },
  alpha_webm: { extension: "webm", alpha: true, video: ["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "28"],
    audio: ["-c:a", "libopus"], mux: [] },
  alpha_mov: { extension: "mov", alpha: true, video: ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le"],
    audio: ["-c:a", "pcm_s16le"], mux: [] }
};

async function quickExport({ run, ffmpeg, ffprobe, job, layer, directory, progress }) {
  const settings = quickFormats[job.options.format];
  const gif = settings.extension === "gif";
  const input = await inspect(run, ffprobe, layer, "picture", { decodeAlpha: gif || settings.alpha });
  const fps = job.options.fps ?? settings.fps;
  const width = gif ? Math.min(job.options.maxWidth ?? settings.maxWidth, settings.maxWidth) :
    job.options.maxWidth ?? settings.maxWidth;
  const filters = [];
  if (fps !== undefined) filters.push("fps=" + fps);
  if (width !== undefined) {
    const limit = "min(iw," + width + ")";
    const even = !gif && settings.extension !== "mov";
    filters.push("scale=w='" + (even ? "max(2,trunc(" + limit + "/2)*2)" : limit) + "':h=" + (even ? "-2" : "-1"));
  } else if (settings.extension === "mp4") {
    filters.push(evenDimensions);
  }
  const source = input.isImage
    ? [...inputOptions, "-f", "image2", "-pattern_type", "none", "-loop", "1", "-framerate",
      String(fps ?? 1 / job.selection.composition.frameDuration), "-t", input.duration.toFixed(8), "-i", input.file]
    : readInput(input);
  const options = ["-t", input.duration.toFixed(8), "-sn", "-dn"];
  const output = path.join(directory, "export." + settings.extension);
  if (gif) {
    const palette = path.join(directory, "palette.png");
    const filter = filters.join(",");
    try {
      await withProgress(run, ffmpeg, [...source, ...options, "-map", input.videoMap, "-an",
        "-vf", filter + ",palettegen", "-frames:v", "1", "-update", "1", palette],
      input.duration, fraction => progress(fraction * 0.5));
      await withProgress(run, ffmpeg, [...source, "-i", palette, ...options, "-an",
        "-filter_complex", "[0:V:0]" + filter + "[frames];[frames][1:v]paletteuse[gif]",
        "-map", "[gif]", "-loop", "0", output], input.duration, fraction => progress(0.5 + fraction * 0.5));
    } finally {
      await fs.promises.rm(palette, { force: true });
    }
  } else {
    await withProgress(run, ffmpeg, [...source, ...options, "-map", input.videoMap, "-map", "0:a:0?",
      ...(filters.length ? ["-vf", filters.join(",")] : []), ...settings.video, ...settings.audio, ...settings.mux, output],
      input.duration, progress);
  }
  return { artifacts: [artifact(output, gif ? "image" : "video", layer.name || "快速导出",
    { start: layer.rangeStart, duration: input.duration })] };
}

module.exports = { scene, audio, extractAudio, beatMarkers, quickExport };
