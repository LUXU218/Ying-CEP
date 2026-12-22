"use strict";

const fs = require("fs");
const path = require("path");

const inputOptions = ["-protocol_whitelist", "file", "-format_whitelist",
  "mov,matroska,webm,avi,mpegts,mpeg,asf,flv,mxf,wav,mp3,flac,ogg,aac,aiff,caf,gif,image2,png_pipe,jpeg_pipe,webp_pipe,tiff_pipe,bmp_pipe"];
const common = ["-hide_banner", "-nostdin", "-nostats", "-y", "-loglevel", "error"];
const videoCodec = ["-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p"];
const audioCodec = ["-c:a", "aac", "-b:a", "192k"];
const evenDimensions = "pad=ceil(iw/2)*2:ceil(ih/2)*2";

const hardwareCodecs = [
  ["-c:v", "h264_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-b:v", "0", "-cq", "16"],
  ["-c:v", "h264_qsv", "-preset", "slow", "-global_quality", "14"],
  ["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "12", "-qp_p", "14", "-qp_b", "16"]
].map(args => [...args, "-pix_fmt", "yuv420p"]);
const encoderProbes = new Map();

function checkEncodeError(error, signal) {
  if (signal?.aborted) throw failure("canceled", "任务已取消。");
  if ((error.code && !["media_process_failed", "ffmpeg_failed"].includes(error.code)) ||
      /no space left|disk full|permission denied|磁盘空间不足|拒绝访问/i.test(error.message)) throw error;
}

async function withH264(run, ffmpeg, { width, height, rate, frames, preview, signal }, encode) {
  if (signal?.aborted) throw failure("canceled", "任务已取消。");
  // Small jobs finish in software before a device session pays for itself. Pad before checking device limits.
  const w = Math.ceil(width / 2) * 2;
  const h = Math.ceil(height / 2) * 2;
  if (!(w >= 160 && h >= 128 && w <= 4096 && h <= 4096 && rate <= 60 && w * h * frames >= 300e6)) {
    return encode(videoCodec);
  }
  for (const codec of hardwareCodecs) {
    // Only NVENC has been quality-checked for the master. Other devices can accelerate preview intermediates.
    if (!preview && codec[1] !== "h264_nvenc") break;
    const key = ffmpeg + "\n" + codec[1];
    if (!encoderProbes.has(key)) {
      try {
        await run(ffmpeg, [...common, "-abort_on", "empty_output", "-f", "lavfi", "-i", "color=s=320x180:r=24", "-an",
          "-frames:v", "1", ...codec, "-f", "null", "-"]);
        encoderProbes.set(key, true);
      } catch (error) {
        checkEncodeError(error, signal);
        console.warn("AeLocalizer 编码器探测失败", codec[1], error.message);
        encoderProbes.set(key, false);
      }
    }
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    if (!encoderProbes.get(key)) continue;
    try {
      return await encode(codec);
    } catch (error) {
      checkEncodeError(error, signal);
      console.warn("AeLocalizer 硬件编码失败，改用 libx264", codec[1], error.message);
      encoderProbes.set(key, false);
      break;
    }
  }
  return encode(videoCodec);
}

function failure(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function sourceFile(file) {
  if (typeof file !== "string" || !path.isAbsolute(file)) {
    throw failure("invalid_source", "请选择本地媒体文件。");
  }
  let real;
  try {
    real = fs.realpathSync(file);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    throw failure("source_missing", "找不到所选媒体文件。", 404);
  }
  if (!fs.statSync(real).isFile()) throw failure("invalid_source", "请选择本地媒体文件。");
  return real;
}

async function probe(run, ffprobe, file, decodeAlpha = false) {
  let output = "";
  await run(ffprobe, ["-v", "error", ...inputOptions,
    "-show_entries", "stream=codec_name,codec_type,duration,start_time,avg_frame_rate,r_frame_rate,width,height,pix_fmt,sample_rate:stream_tags=alpha_mode,rotate:stream_side_data=rotation:stream_disposition=attached_pic:format=duration,start_time,format_name",
    "-of", "json", "-i", sourceFile(file)], (line, stream) => {
    if (stream === "stdout") output += line + "\n";
  });
  const { streams = [], format = {} } = JSON.parse(output);
  const video = streams.find(stream => stream.codec_type === "video" && !stream.disposition?.attached_pic);
  const audio = streams.find(stream => stream.codec_type === "audio");
  const alphaDecoder = decodeAlpha && video?.tags?.alpha_mode === "1" &&
    { vp8: "libvpx", vp9: "libvpx-vp9" }[video.codec_name];
  const [numerator, denominator] = (video?.avg_frame_rate || "0/0").split("/").map(Number);
  const [base, divisor] = (video?.r_frame_rate || "0/0").split("/").map(Number);
  const frameRate = numerator > 0 && denominator > 0 ? numerator / denominator :
    base > 0 && divisor > 0 ? base / divisor : undefined;
  const duration = Number(format.duration || video?.duration || audio?.duration);
  const isImage = Boolean(video && !audio && /(?:_pipe|^image2)$/.test(format.format_name || ""));
  const formatStartTime = Number.isFinite(Number(format.start_time)) ? Number(format.start_time) : 0;
  const videoStartTime = video && Number.isFinite(Number(video.start_time)) ? Number(video.start_time) : formatStartTime;
  const audioStartTime = audio && Number.isFinite(Number(audio.start_time)) ? Number(audio.start_time) : formatStartTime;
  const videoStartOffset = Math.max(0, videoStartTime - formatStartTime);
  const audioStartOffset = Math.max(0, audioStartTime - formatStartTime);
  let rawRotation = 0;
  if (Array.isArray(video?.side_data_list)) {
    for (const sd of video.side_data_list) {
      const val = Number(sd?.rotation);
      if (Number.isFinite(val)) { rawRotation = val; break; }
    }
  }
  if (!rawRotation && video?.tags?.rotate !== undefined) {
    const tagRot = Number(video.tags.rotate);
    if (Number.isFinite(tagRot)) rawRotation = tagRot;
  }
  const swapsAxes = Math.abs(Math.abs(rawRotation % 180) - 90) < 1.0;
  const codedWidth = video?.width;
  const codedHeight = video?.height;
  const displayWidth = codedWidth && codedHeight ? (swapsAxes ? codedHeight : codedWidth) : codedWidth;
  const displayHeight = codedWidth && codedHeight ? (swapsAxes ? codedWidth : codedHeight) : codedHeight;
  const streamDuration = stream => {
    const length = Number(stream?.duration);
    const offset = Math.max(0, Number(stream?.start_time || 0) - formatStartTime);
    return Number.isFinite(length) ? length + offset : undefined;
  };
  let fileStat;
  try { fileStat = fs.statSync(file); }
  catch (err) {
    if (err && err.code !== "ENOENT") console.warn("AeLocalizer probe stat failed", file, err.message);
  }
  return {
    duration: Number.isFinite(duration) ? duration : undefined,
    sourceModified: fileStat ? fileStat.mtimeMs : undefined,
    sourceFileSize: fileStat ? fileStat.size : undefined,
    videoDuration: streamDuration(video),
    audioDuration: streamDuration(audio),
    formatStartTime,
    videoStartTime,
    audioStartTime,
    videoStartOffset,
    audioStartOffset,
    frameRate,
    width: displayWidth,
    height: displayHeight,
    displayWidth,
    displayHeight,
    codedWidth,
    codedHeight,
    rotation: rawRotation ? ((Math.round(rawRotation) % 360) + 360) % 360 : 0,
    pixelFormat: video?.pix_fmt,
    sampleRate: audio ? Number(audio.sample_rate) : undefined,
    isImage,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    videoMap: video ? "0:V:0" : undefined,
    ...(alphaDecoder ? { alphaDecoder } : {})
  };
}

async function inspect(run, ffprobe, layer, kind, { padAudio = false, stillFrame = false, decodeAlpha = false } = {}) {
  const file = sourceFile(layer.sourcePath);
  const media = await probe(run, ffprobe, file, decodeAlpha);
  if (kind === "video" && (!media.hasVideo || media.isImage)) {
    throw failure("missing_video", "「" + layer.name + "」没有可处理的视频流。", 422);
  }
  if (kind === "picture" && !media.hasVideo) {
    throw failure("missing_video", "「" + layer.name + "」没有可处理的图像或视频流。", 422);
  }
  if (kind === "audio" && !media.hasAudio) {
    throw failure("missing_audio", "「" + layer.name + "」没有可处理的音轨。", 422);
  }
  const length = kind === "audio"
    ? (padAudio ? media.duration ?? media.audioDuration : media.audioDuration ?? media.duration)
    : media.videoDuration ?? media.duration;
  // A single AE render frame may be carried in an alpha-capable video container.
  const isImage = media.isImage || stillFrame;
  if (!isImage && Number.isFinite(length) && layer.sourceOut > length + 0.05) {
    throw failure("invalid_range", "「" + layer.name + "」的处理区间超出源素材时长。", 422);
  }
  return { ...media, isImage, file, start: layer.sourceIn, duration: layer.sourceOut - layer.sourceIn };
}

function readInput(input, start = 0, duration = input.duration - start) {
  if (input.isImage) return [...inputOptions, "-i", input.file];
  const decoder = input.alphaDecoder ? ["-c:v", input.alphaDecoder] : [];
  return [...inputOptions, "-ss", (input.start + start).toFixed(8), "-t", duration.toFixed(8), ...decoder, "-i", input.file];
}

function withProgress(run, ffmpeg, args, duration, progress) {
  return run(ffmpeg, [...common, "-progress", "pipe:1", ...args], (line, stream) => {
    const time = stream === "stdout" && /^out_time_us=(\d+)$/.exec(line);
    if (time) progress(Math.max(0, Math.min(1, Number(time[1]) / 1e6 / duration)));
  });
}

function artifact(file, mediaType, name, fields = {}) {
  if (!fs.statSync(file).size) throw failure("empty_output", "媒体处理没有生成有效文件。", 422);
  return { path: file, mediaType, name, ...fields };
}

module.exports = {
  failure, sourceFile, probe, inspect, readInput, withProgress, withH264, artifact,
  inputOptions, common, videoCodec, audioCodec, evenDimensions
};
