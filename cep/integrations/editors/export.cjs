"use strict";

const fs = require("node:fs");
const io = fs.promises;
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const { probe } = require("../../media/ffmpeg.cjs");
const { scene, beatMarkers, audio } = require("../../media/processors.cjs");
const { writeSrt } = require("../../media/subtitles.cjs");

const video = /\.(mp4|mov|m4v|mxf|avi|mkv|webm)$/i;
const sound = /\.(wav|mp3|flac|aif|aiff|aac|m4a|ogg)$/i;
const still = /\.(png|jpe?g|tiff?|webp|bmp|gif|psd|exr)$/i;
const layerFiles = ["background.png", "foreground.png", "layers.psd"];

function mediaKind(file) {
  if (video.test(file)) return "video";
  if (sound.test(file)) return "audio";
  if (still.test(file)) return "image";
  if (/\.srt$/i.test(file)) return "captions";
  throw Error("无法导出此文件类型：" + path.basename(file));
}

async function latestLayers(workspace) {
  const root = path.join(workspace, "layers");
  const candidates = [];
  if (fs.existsSync(root)) {
    for (const entry of await io.readdir(root, { withFileTypes: true })) {
      const dir = path.join(root, entry.name);
      if (!entry.isDirectory()) continue;
      const name = ["layers.json", "layers.psd", "foreground.png"].find(file => fs.existsSync(path.join(dir, file)));
      if (name) candidates.push({ dir, time: (await io.stat(path.join(dir, name))).mtimeMs });
    }
  }
  candidates.sort((a, b) => b.time - a.time);
  if (!candidates.length) throw Error("请先完成拆图，或选择需要交接的媒体文件。");
  return candidates[0].dir;
}

function run(binary, args, line) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    for (const stream of ["stdout", "stderr"]) {
      createInterface({ input: child[stream] }).on("line", text => {
        if (stream === "stderr") tail = (tail + "\n" + text).slice(-1500);
        line?.(text, stream);
      });
    }
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(Error(tail.trim() || "媒体处理失败 " + code)));
  });
}

function validTime(value) {
  if (!Number.isFinite(value) || value < 0 || value > 86400) throw Error("时间点无效，支持 0 至 24 小时。");
  return value;
}

function taskPath(root, file) {
  const relative = path.relative(root, file);
  if (path.isAbsolute(relative) || relative.split(path.sep)[0] === "..") throw Error("任务成品必须位于所选任务目录。");
  return file;
}

const frameName = number => "frame-" + String(number).padStart(8, "0") + ".png";

function matteSequence(root, artifact, offset) {
  const { frames, frameRate } = artifact;
  if (!Number.isSafeInteger(frames) || frames < 1 || frames > 99999999 ||
      !Number.isFinite(frameRate) || frameRate <= 0) throw Error("抠图序列帧数或帧率无效。");
  const start = validTime(artifact.start ?? offset);
  const duration = validTime(artifact.duration ?? frames / frameRate);
  if (!duration) throw Error("抠图序列时长无效。");
  const first = taskPath(root, path.resolve(root, artifact.path));
  if (path.basename(first) !== frameName(1)) throw Error("抠图序列必须从 frame-00000001.png 开始。");
  const folder = taskPath(root, fs.realpathSync(path.dirname(first)));
  return { file: path.join(folder, frameName(1)), sequence: { frames, frameRate, start, duration } };
}

async function copySequence(file, target, frames) {
  const folder = path.dirname(file);
  const entries = await io.readdir(folder, { withFileTypes: true });
  const names = new Set(entries.filter(entry => entry.isFile() && /^frame-\d{8}\.png$/.test(entry.name))
    .map(entry => entry.name));
  for (let i = 1; i <= frames; i++) {
    if (!names.has(frameName(i))) throw Error("抠图序列缺少第 " + i + " 帧或不是普通文件：" + frameName(i));
  }
  if (names.size !== frames) throw Error("抠图序列的实际帧数与任务记录不一致。");

  await io.mkdir(target);
  // PNG 的 IHDR 颜色类型 4 和 6 分别是灰度加 Alpha 和 RGBA。只读取文件头，原帧按字节复制。
  const header = Buffer.alloc(26);
  for (let i = 1; i <= frames; i++) {
    const name = frameName(i);
    const source = await io.realpath(path.join(folder, name));
    if (path.relative(folder, source) !== name) throw Error("抠图帧指向序列目录外或其他文件：" + name);
    const input = await io.open(source, "r");
    try {
      const { bytesRead } = await input.read(header, 0, header.length, 0);
      if (bytesRead !== header.length || header.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
          header.readUInt32BE(8) !== 13 || header.toString("ascii", 12, 16) !== "IHDR" || ![4, 6].includes(header[25]))
        throw Error("抠图帧不是带 Alpha 通道的 PNG：" + name);
    } finally { await input.close(); }
    await io.copyFile(source, path.join(target, name), fs.constants.COPYFILE_EXCL);
  }
}

// 含序列的交接包随附支持编号序列导入的 Premiere 入口，方便对方环境直接使用。
async function copyPremiereImporters(directory) {
  const root = path.join(directory, "Premiere");
  await io.mkdir(path.join(root, "uxp"), { recursive: true });
  await io.mkdir(path.join(root, "legacy"));
  for (const name of ["uxp/manifest.json", "uxp/index.html", "uxp/main.js"]) {
    await io.copyFile(path.join(__dirname, name), path.join(root, name), fs.constants.COPYFILE_EXCL);
  }
  await io.copyFile(path.join(__dirname, "YingPremiere.jsx"), path.join(root, "legacy/YingPremiere.jsx"), fs.constants.COPYFILE_EXCL);
}

function readTimeline(packet, root) {
  if (packet.state && packet.state !== "completed") throw Error("请选择已完成的任务。");
  const media = [], markers = [], subtitles = [];
  for (const row of packet.results || [packet]) {
    const layer = packet.selection?.layers?.find(item => item.id === row.layerId);
    const offset = validTime(layer?.rangeStart ?? 0);
    for (const beat of row.markers || []) markers.push({ time: validTime(beat.time ?? beat), type: "beat" });
    for (const cut of row.cuts || []) markers.push({ time: validTime(cut), type: "cut" });
    const versions = row.versions?.length ? row.versions : [{ captions: row.captions }];
    for (const version of versions) {
      if (!version.captions?.length) continue;
      subtitles.push(version.captions.map(cue => {
        const start = validTime(offset + validTime(cue.start));
        const end = validTime(offset + validTime(cue.end));
        if (end <= start || typeof cue.text !== "string" || !cue.text.trim()) throw Error("字幕内容或时间无效。");
        return { start, end, text: cue.text };
      }));
    }
    for (const artifact of row.artifacts || []) {
      if (artifact.mediaType === "srt" && versions.some(v => v.captions?.length)) continue;
      if (artifact.mediaType === "sequence") media.push(matteSequence(root, artifact, offset));
      else media.push({ file: taskPath(root, fs.realpathSync(path.resolve(root, artifact.path))) });
    }
  }
  if (!media.length && !markers.length && !subtitles.length) throw Error("任务没有可交接的成品、字幕或时间点。");
  return { media, markers, subtitles };
}

// 标记已按时间排序。只写出下一个标记之前的采样，保留重叠部分，静音间隔直接跳过。
async function writeClicks(file, markers) {
  const rate = 24000, length = 480, last = Math.round(markers.at(-1).time * rate);
  const size = (last + length) * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF"); header.writeUInt32LE(36 + size, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(size, 40);
  const tone = freq => Int16Array.from({ length }, (_, i) =>
    Math.round(11000 * Math.sin(2 * Math.PI * freq * i / rate) * (1 - i / length)));
  const tones = { cut: tone(1760), beat: tone(880) };
  const mix = new Float64Array(length), pcm = Buffer.alloc(length * 2);
  let start = Math.round(markers[0].time * rate);
  const handle = await io.open(file, "wx");
  async function flush(count) {
    for (let i = 0; i < count; i++) {
      pcm.writeInt16LE(Math.max(-32768, Math.min(32767, mix[i])), i * 2);
    }
    await handle.write(pcm, 0, count * 2, 44 + start * 2);
    mix.copyWithin(0, count);
    mix.fill(0, length - count);
  }
  try {
    await handle.write(header);
    for (const marker of markers) {
      const position = Math.round(marker.time * rate);
      if (position > start) await flush(Math.min(length, position - start));
      start = position;
      const click = tones[marker.type];
      for (let i = 0; i < length; i++) mix[i] += click[i];
    }
    await flush(length);
  } finally { await handle.close(); }
}

async function analyze(source, flags, fps, runtime, directory, add, markers) {
  const ffmpeg = path.join(runtime, "ffmpeg.exe"), ffprobe = path.join(runtime, "ffprobe.exe");
  if (![ffmpeg, ffprobe].every(file => fs.existsSync(file))) throw Error("需要随包提供的 FFmpeg 和 ffprobe。");
  const info = await probe(run, ffprobe, source);
  const duration = validTime(info.videoDuration || info.audioDuration || info.duration);
  const layer = { id: 1, sourcePath: source, name: path.basename(source), sourceIn: 0, sourceOut: duration,
    rangeStart: 0, rangeEnd: duration };
  const job = { kind: "sceneExport", selection: { composition: { frameDuration: 1 / (info.frameRate || fps) } },
    options: { mode: "scene", threshold: 0.32, band: "bass", sensitivity: 0.55, minGap: 0.25 } };
  const context = { run, ffmpeg, ffprobe, job, directory, layer, progress() {} };
  if (flags.beats || flags.extract) {
    if (!info.hasAudio) throw Error("源文件没有音轨。");
    if (flags.beats) {
      const beats = await beatMarkers(context);
      for (const beat of beats.markers) markers.push({ time: beat.time, type: "beat" });
    }
    if (flags.extract) {
      const result = await audio(context);
      for (const artifact of result.artifacts) await add(artifact.path);
    }
  }
  if (flags.split) {
    const result = await scene(context);
    for (const time of result.cuts) markers.push({ time, type: "cut" });
    for (const artifact of result.artifacts) await add(artifact.path);
  }
}

async function exportBundle({ workspace, output, files = [], fps = 30, beats = false, split = false,
  extract = false, runtime = path.resolve(__dirname, "../../runtime/media") }) {
  if (!path.isAbsolute(output) || !Array.isArray(files) || !files.every(f => path.isAbsolute(f)))
    throw Error("请选择有效的输入文件和输出目录。");
  if (!Number.isFinite(fps) || fps < 1 || fps > 999) throw Error("帧率无效。");
  if (!files.length) files = [await latestLayers(workspace)];
  const inputs = new Map(), subtitles = [], points = [];
  function include(file, sequence) {
    // 同时选中任务和首帧时保留完整序列，只交接一次。
    if (sequence || !inputs.has(file)) inputs.set(file, sequence);
  }
  for (const file of files) {
    let actual = await io.realpath(file);
    if ((await io.stat(actual)).isDirectory()) {
      if (fs.existsSync(path.join(actual, "job.json"))) actual = path.join(actual, "job.json");
      else {
        const receipt = path.join(actual, "layers.json");
        const mode = fs.existsSync(receipt) ? JSON.parse(await io.readFile(receipt, "utf8")).mode : null;
        const images = layerFiles.filter(name => fs.existsSync(path.join(actual, name)) &&
          !(mode === "erase" && name === "foreground.png") && !(mode === "cutout" && name === "background.png"));
        if (!images.length) throw Error("请选择拆图结果、媒体任务目录或具体文件。");
        for (const image of images) include(path.join(actual, image));
        continue;
      }
    }
    if (/\.json$/i.test(actual)) {
      const packet = JSON.parse((await io.readFile(actual, "utf8")).replace(/^\uFEFF/, ""));
      const timeline = readTimeline(packet, path.dirname(actual));
      for (const { file, sequence } of timeline.media) include(file, sequence);
      subtitles.push(...timeline.subtitles);
      points.push(...timeline.markers);
    } else include(actual);
  }
  for (const input of inputs.keys()) mediaKind(input);
  const sources = [...inputs.keys()].filter(file => video.test(file) || sound.test(file));
  const processMedia = beats || split || extract;
  if (processMedia && sources.length !== 1) throw Error("节拍、分段和音轨处理每次需选一个音视频源。");
  await io.mkdir(output, { recursive: true });
  const directory = await io.mkdtemp(path.join(output, "Ying-"));
  const scratch = path.join(directory, ".processing");
  const media = [];
  async function add(file, sequence) {
    const prefix = String(media.length + 1).padStart(3, "0") + "-";
    if (sequence) {
      const folder = prefix + "matte";
      await copySequence(file, path.join(directory, folder), sequence.frames);
      const firstFrame = folder + "/" + path.basename(file);
      media.push({ kind: "sequence", name: firstFrame, firstFrame, ...sequence, alpha: true });
      return;
    }
    const name = prefix + path.basename(file);
    const target = path.join(directory, name);
    await io.copyFile(file, target, fs.constants.COPYFILE_EXCL);
    media.push({ name, kind: mediaKind(file) });
  }
  try {
    await io.mkdir(scratch);
    for (const [file, sequence] of inputs) await add(file, sequence);
    for (const [index, cues] of subtitles.entries()) await add(writeSrt(scratch, "track-" + (index + 1), cues).path);
    if (processMedia) await analyze(sources[0], { beats, split, extract }, fps, runtime, scratch, add, points);
    const markers = [...new Map(points.map(point => [point.type + point.time, point])).values()]
      .sort((a, b) => a.time - b.time);
    if (markers.length) {
      await writeClicks(path.join(scratch, "timing.wav"), markers);
      await add(path.join(scratch, "timing.wav"));
      await io.writeFile(path.join(directory, "timing.csv"), "seconds,frame,type\r\n" +
        markers.map(p => [p.time, Math.round(p.time * fps), p.type].join(",")).join("\r\n") + "\r\n");
    }
    await io.rm(scratch, { recursive: true });
    if (media.some(item => item.kind === "sequence")) await copyPremiereImporters(directory);
    const manifest = path.join(directory, "ying.json");
    await io.writeFile(manifest, JSON.stringify({ version: 1, fps, media, markers }, null, 2));
    const rows = ["YING1", ...media.map(m => m.kind === "sequence"
      ? ["sequence", m.firstFrame, m.frames, m.frameRate, "alpha", m.start, m.duration].join("\t")
      : "file\t" + m.name), ...markers.map(p => p.type + "\t" + p.time)];
    await io.writeFile(path.join(directory, "ying.tsv"), "\uFEFF" + rows.join("\n"));
    return { directory, manifest, count: media.length, markerCount: markers.length };
  } catch (error) {
    // Only the unique directory created above belongs to this unfinished export.
    await io.rm(directory, { recursive: true });
    throw error;
  }
}

async function main(args) {
  if (args[0] === "--picker") {
    const powershell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const selected = execFileSync(powershell, ["-NoProfile", "-STA", "-File", path.join(__dirname, "picker.ps1")],
      { encoding: "utf8" }).trim();
    if (!selected) return;
    const result = await exportBundle(JSON.parse(selected));
    console.log(result.directory);
    const viewer = spawn(path.join(process.env.SystemRoot, "explorer.exe"), [result.directory], { stdio: "ignore" });
    viewer.unref();
  } else {
    const [workspace, output, ...files] = args;
    console.log(JSON.stringify(await exportBundle({ workspace, output, files })));
  }
}

module.exports = { exportBundle };
if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
