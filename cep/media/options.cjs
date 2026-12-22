"use strict";

const path = require("path");
const { failure } = require("./ffmpeg.cjs");

const kinds = new Set(["sceneDetection", "sceneExport", "enhance", "matte", "audio",
  "transcribe", "subtitleTranslation", "subtitleExport", "beatMarkers", "quickExport"]);
const captionsOnly = new Set(["subtitleTranslation", "subtitleExport"]);
const quickExportFormats = new Set(["mp4_hq", "mp4_light", "gif", "alpha_webm", "alpha_mov"]);
const interpolationModels = new Set(["auto", "pg104", "rife426", "rife", "ffmpeg"]);
const upscaleModels = new Set(["auto", "esrganGeneral", "cuganAnime", "esrganAnime"]);
const fineMatteModels = ["matanyone", "mam2"];
const imageMatteModels = [...fineMatteModels, "birefnetHr", "birefnet", "modnet"];
const asrFeatures = new Map([
  ["auto", "transcribe"], ["qwen3Asr:vulkan", "qwen3Asr"], ["qwen3Asr:cpu", "qwen3Asr"], ["whisper", "whisper"]
]);
const separationFeatures = new Map([
  ["auto", "audioSeparate"], ["roformer:cuda", "audioSeparateCuda"], ["roformer:cpu", "audioSeparateCpu"]
]);
const subtitleTargets = new Map([
  ["zh", "Simplified Chinese (简体中文)"], ["en", "English"], ["ja", "Japanese"], ["ko", "Korean"]
]);

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function unitCoord(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function normalizeSingleMatteFrame(entry) {
  if (!object(entry)) return null;
  const frameIndex = entry.frameIndex === undefined ? 0 : entry.frameIndex;
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0) return null;

  let box;
  if (entry.box !== undefined) {
    if (!Array.isArray(entry.box) || entry.box.length !== 4 || !entry.box.every(unitCoord)) return null;
    const [x1, y1, x2, y2] = entry.box;
    if (x2 <= x1 + 0.004 || y2 <= y1 + 0.004) return null;
    box = [x1, y1, x2, y2];
  }

  let points;
  if (entry.points !== undefined) {
    if (!Array.isArray(entry.points) || entry.points.length > 32) return null;
    points = [];
    for (const pt of entry.points) {
      if (!object(pt) || !unitCoord(pt.x) || !unitCoord(pt.y) || (pt.label !== 0 && pt.label !== 1)) return null;
      points.push({ x: pt.x, y: pt.y, label: pt.label });
    }
  }

  const hasLegacy = entry.x !== undefined || entry.y !== undefined;
  if (hasLegacy && (!unitCoord(entry.x) || !unitCoord(entry.y))) return null;

  if (hasLegacy && !box && !points && frameIndex === 0) {
    return { x: entry.x, y: entry.y };
  }
  const mergedPoints = points ? [...points] : [];
  if (hasLegacy) mergedPoints.unshift({ x: entry.x, y: entry.y, label: 1 });
  if (!box && !mergedPoints.length) return null;
  return {
    ...(box ? { box } : {}),
    ...(mergedPoints.length ? { points: mergedPoints } : {}),
    ...(frameIndex > 0 ? { frameIndex } : {})
  };
}

function normalizeMattePrompt(prompt) {
  if (!object(prompt)) return null;
  if (Array.isArray(prompt.frames)) {
    if (!prompt.frames.length || prompt.frames.length > 16) return null;
    const seen = new Set();
    const frames = [];
    let hasForeground = false;
    for (const raw of prompt.frames) {
      const normalized = normalizeSingleMatteFrame(raw);
      if (!normalized) return null;
      const idx = normalized.frameIndex ?? 0;
      if (seen.has(idx)) return null;
      seen.add(idx);
      if (normalized.box || normalized.x !== undefined || normalized.points?.some(pt => pt.label === 1)) {
        hasForeground = true;
      }
      frames.push(normalized);
    }
    if (!hasForeground) return null;
    frames.sort((a, b) => (a.frameIndex ?? 0) - (b.frameIndex ?? 0));
    if (frames.length === 1) return frames[0];
    return { frames };
  }
  const single = normalizeSingleMatteFrame(prompt);
  if (!single) return null;
  const hasForeground = Boolean(single.box) || single.x !== undefined || Boolean(single.points?.some(pt => pt.label === 1));
  return hasForeground ? single : null;
}

function validateCuts(value, ids) {
  if (value === undefined) return undefined;
  if (!object(value) || Object.entries(value).some(([id, list]) =>
    !ids.has(Number(id)) || !Array.isArray(list) || list.length > 1000 || list.some(time => !Number.isFinite(time)))) {
    throw failure("invalid_cuts", "切点数据无效，请检查分段设置。");
  }
  return value;
}

function validateKeepRuns(value, ids) {
  if (value === undefined) return undefined;
  if (!object(value) || Object.entries(value).some(([id, list]) =>
    !ids.has(Number(id)) || !Array.isArray(list) || list.length > 100000 ||
    list.some(time => !Number.isFinite(time) || time < 0))) {
    throw failure("invalid_keep_runs", "保留定格数据无效，请重新复核重复帧。");
  }
  return value;
}

function validateCaptions(value, selection) {
  const layers = new Map(selection.layers.map(layer => [String(layer.id), layer]));
  if (!object(value) || Object.keys(value).length !== layers.size) {
    throw failure("invalid_captions", "请提供各图层校对后的字幕。");
  }
  for (const [id, list] of Object.entries(value)) {
    const layer = layers.get(id);
    if (!layer || !Array.isArray(list) || !list.length || list.length > 10000) {
      throw failure("invalid_captions", "字幕不属于当前任务的图层。");
    }
    let previousEnd = 0;
    for (const cue of list) {
      if (!object(cue) || !Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.start < 0 ||
        cue.start < previousEnd || cue.end <= cue.start || cue.end > layer.rangeEnd - layer.rangeStart + 0.001 ||
        typeof cue.text !== "string" || !cue.text.trim() || cue.text.length > 4000) {
        throw failure("invalid_captions", "字幕条目须包含按时间排序的有效起止时间和文字。");
      }
      previousEnd = cue.end;
    }
  }
  return value;
}

function requireFeature(features, key) {
  const feature = features[key];
  if (!feature?.available) throw failure("media_unavailable", feature?.reason || "当前服务未提供 " + key + "。", 503);
}

function requireMatteModel(features, mode, model, manual) {
  const supported = mode === "subject" && !manual ? imageMatteModels :
    mode === "subject" || mode === "videoFine" ? fineMatteModels : [];
  if (!supported.includes(model)) throw failure("invalid_options", "当前抠图方式或选区不支持此抠图引擎。");

  // Older job services expose only the default provider for each mode.
  const video = features.matteVideoFine;
  const engines = {
    modnet: features.modnet ?? features.mattePerson,
    birefnet: features.birefnet ?? (features.matteSubject?.provider !== "BiRefNet-HR" ? features.matteSubject : undefined),
    birefnetHr: features.birefnetHr,
    matanyone: features.matanyone ?? (video?.provider === "MatAnyone" ? video : undefined),
    mam2: features.mam2 ?? (video?.provider === "Matting Anything 2" ? video : undefined)
  };
  requireFeature(engines, model);
  // Automatic masks need a BiRefNet seed. Manual guidance is checked for every engine below.
  if (!manual && (model === "mam2" || (model === "matanyone" && !engines.birefnetHr?.available))) {
    requireFeature(engines, "birefnet");
  }
}

function taskLayers({ kind, selection, inputs }) {
  const layers = selection?.layers;
  if (kind !== "quickExport" || !Array.isArray(layers) || layers.length ||
      !Array.isArray(inputs) || inputs.length !== 1 || !object(inputs[0])) return layers;
  // A rendered work area is one baked input and can be exported with no layer selected in AE.
  const { layerId, sourceIn = 0, sourceOut } = inputs[0];
  const duration = Number.isFinite(sourceIn) && Number.isFinite(sourceOut) ? sourceOut - sourceIn : NaN;
  return [{ id: layerId, name: selection.composition?.name, eligible: false, rangeStart: 0, rangeEnd: duration }];
}

function validate(body, features) {
  const { kind, selection, inputs, options = {} } = body || {};
  if (!kinds.has(kind)) throw failure("unsupported_job", "不支持此媒体任务。");
  if (!object(options)) throw failure("invalid_options", "媒体任务设置无效。");
  const composition = selection?.composition;
  const layers = taskLayers({ kind, selection, inputs });
  if (!composition || !Number.isFinite(composition.frameDuration) || composition.frameDuration <= 0 ||
      !Array.isArray(layers) || !layers.length) {
    throw failure("missing_selection", "请选择要处理的媒体图层或本地文件。");
  }
  if (inputs !== undefined && !Array.isArray(inputs)) throw failure("invalid_input", "素材输入数据无效。");
  const overrides = new Map();
  for (const input of inputs || []) {
    if (!input || !Number.isSafeInteger(input.layerId) || overrides.has(input.layerId) ||
        typeof input.path !== "string" || !path.isAbsolute(input.path)) {
      throw failure("invalid_input", "素材输入必须对应唯一图层和本地文件。");
    }
    overrides.set(input.layerId, input);
  }
  const ids = new Set();
  for (const layer of layers) {
    if (!layer || !Number.isSafeInteger(layer.id) || ids.has(layer.id) || typeof layer.eligible !== "boolean") {
      throw failure("invalid_selection", "图层选区数据无效，请刷新选区。");
    }
    ids.add(layer.id);
    if (![layer.rangeStart, layer.rangeEnd].every(Number.isFinite) || layer.rangeEnd <= layer.rangeStart) {
      throw failure("invalid_range", "图层的处理时间区间无效，请刷新选区。");
    }
    if (captionsOnly.has(kind) || (kind === "beatMarkers" && options.audioJobId !== undefined)) continue;
    const override = overrides.get(layer.id);
    // AE's eligibility flag describes scene detection. Other tasks can accept still images or direct audio.
    const directAudio = layer.hasAudio === true &&
      ((kind === "audio" || kind === "transcribe" || kind === "beatMarkers") && layer.mediaMode === "direct" ||
        ((kind === "transcribe" || kind === "beatMarkers") && layer.subtitleSource));
    const directStill = layer.mediaMode === "direct" && layer.isStill === true && layer.hasVideo === true &&
      (kind === "quickExport" || kind === "matte" && options.mode !== "track" ||
        kind === "enhance" && !options.fps && (options.deduplicate === undefined || options.deduplicate === "off"));
    if (!override && !layer.eligible && !directAudio && !directStill) {
      throw failure("unsupported_layer", layer.reason || "「" + layer.name + "」无法直接读取，请先预渲染。");
    }
    const source = layerSource(layer, override, kind);
    if (typeof source.sourcePath !== "string" || !path.isAbsolute(source.sourcePath) ||
        ![source.sourceIn, source.sourceOut].every(Number.isFinite) ||
        source.sourceIn < 0 || source.sourceOut <= source.sourceIn ||
        Math.abs((layer.rangeEnd - layer.rangeStart) - (source.sourceOut - source.sourceIn)) > 0.001) {
      throw failure("invalid_range", "图层的素材时间区间无效，请刷新选区。");
    }
  }
  for (const layerId of overrides.keys()) {
    if (!ids.has(layerId)) throw failure("invalid_input", "素材输入不属于当前选区。");
  }

  let settings;
  switch (kind) {
    case "sceneDetection":
    case "sceneExport": {
      requireFeature(features, kind);
      const { mode = "scene", threshold = 0.32, seconds = 5, cutsByLayer } = options;
      if (mode !== "scene" && mode !== "fixed") throw failure("invalid_mode", "分段方式无效。");
      if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) {
        throw failure("invalid_threshold", "镜头切换阈值需大于 0 且小于 1。");
      }
      if (!Number.isFinite(seconds) || seconds <= 0) throw failure("invalid_interval", "固定时长必须大于零。");
      settings = { mode, threshold, seconds, cutsByLayer: validateCuts(cutsByLayer, ids) };
      break;
    }
    case "enhance": {
      const { deduplicate = "off", keepByLayer, fps, scale, model = "general", mute = false, preview = false,
        interpolationModel = "auto", upscaleModel = "auto" } = options;
      if (fps !== undefined && (!Number.isFinite(fps) || fps < 1 || fps > 999)) {
        throw failure("invalid_options", "目标帧率须在 AE 支持的 1 到 999 fps 之间。");
      }
      if (!["off", "review", "remove", "repair"].includes(deduplicate) || !["general", "anime"].includes(model) ||
        (scale !== undefined && ![2, 4].includes(scale)) ||
        !interpolationModels.has(interpolationModel) || !upscaleModels.has(upscaleModel) ||
        typeof mute !== "boolean" || typeof preview !== "boolean") {
        throw failure("invalid_options", "视频增强设置无效。");
      }
      requireFeature(features, "enhancement");
      if (deduplicate !== "off") requireFeature(features, "deduplicate");
      // review 仅执行重复帧分析与预览复核，不运行补帧、超分或卡顿修复，跳过与复核无关的模型校验。
      if (deduplicate !== "review") {
        const directRepairSupported = Boolean(
          deduplicate === "repair" && fps !== undefined && (
            interpolationModel === "pg104" && features.pg104?.available ||
            interpolationModel === "rife426" && features.rife426?.available ||
            interpolationModel === "auto" && (model === "anime" ? features.pg104?.available : features.rife426?.available)
          )
        );
        if (deduplicate === "repair" && !directRepairSupported) requireFeature(features, "repair");
        if (interpolationModel !== "auto") {
          requireFeature(features, interpolationModel === "ffmpeg" ? "ffmpegInterpolation" : interpolationModel);
        } else if (fps !== undefined) requireFeature(features, model === "anime" ? "interpolationAnime" : "interpolation");
        if (upscaleModel === "cuganAnime") {
          requireFeature(features, { 2: "cuganAnime2x", 4: "cuganAnime4x" }[scale] || "cuganAnime");
        } else if (upscaleModel !== "auto") {
          requireFeature(features, upscaleModel);
        } else if (scale !== undefined) {
          const profileFeature = model === "anime" ? "upscaleAnime" : "upscaleGeneral";
          requireFeature(features, scale === 2 ? profileFeature + "2x" : profileFeature);
        }
      }
      settings = { deduplicate, keepByLayer: validateKeepRuns(keepByLayer, ids), fps, scale, model, mute, preview,
        interpolationModel: options.interpolationModel, upscaleModel: options.upscaleModel };
      break;
    }
    case "matte": {
      const { mode = "person", preview = false, pickFrame = false, seedId, prompt, frameIndex,
        anchorFrame, decontaminate, edgeShift, feather, matteModel } = options;
      if (mode === "paint") {
        if (!options.retouch || typeof pickFrame !== "boolean" || preview !== pickFrame ||
            prompt !== undefined || matteModel !== undefined ||
            (seedId !== undefined && (typeof seedId !== "string" || !/^[a-f0-9]{32}$/.test(seedId)))) {
          throw failure("invalid_options", "局部修补需要已完成的抠图序列。");
        }
        settings = { mode, preview, ...(pickFrame ? { pickFrame, frameIndex } : {}), ...(seedId ? { seedId } : {}) };
        break;
      }
      const feature = { person: "mattePerson", subject: "matteSubject", track: "matteTrack", videoFine: "matteVideoFine" };
      const supportsPickFrame = mode === "track" || mode === "videoFine" || mode === "subject";
      if (typeof mode !== "string" || !Object.prototype.hasOwnProperty.call(feature, mode) || typeof preview !== "boolean" ||
          typeof pickFrame !== "boolean" || (pickFrame && (!supportsPickFrame || !preview))) {
        throw failure("invalid_mode", "抠图方式无效。");
      }
      if ((decontaminate !== undefined && typeof decontaminate !== "boolean") ||
          (edgeShift !== undefined && (!Number.isFinite(edgeShift) || edgeShift < -3 || edgeShift > 3)) ||
          (feather !== undefined && (!Number.isFinite(feather) || feather < 0 || feather > 5))) {
        throw failure("invalid_options", "抠图边缘微调参数无效。");
      }
      if (anchorFrame !== undefined) {
        if (mode !== "videoFine" || pickFrame || prompt !== undefined || matteModel === "mam2" ||
            !Number.isSafeInteger(anchorFrame) || anchorFrame < 0) {
          throw failure("invalid_options", "自动锚点帧仅适用于自动 MatAnyone 视频精细抠图。");
        }
      }
      const manual = (mode === "subject" || mode === "videoFine") && (prompt !== undefined || pickFrame);
      const explicit = matteModel !== undefined && matteModel !== "auto";
      if (explicit) requireMatteModel(features, mode, matteModel, manual);
      if (manual) {
        requireFeature(features, "mam2");
        const key = feature[mode] + "Manual";
        if (features[key]) requireFeature(features, key);
      } else if (!explicit) {
        const image = mode === "subject" && (features.birefnetHr || features.birefnet);
        const imageKey = features.birefnetHr?.available ? "birefnetHr" : "birefnet";
        requireFeature(features, image ? imageKey : feature[mode]);
      }
      settings = {
        mode,
        preview,
        matteModel,
        ...(anchorFrame !== undefined ? { anchorFrame } : {}),
        ...(decontaminate !== undefined ? { decontaminate } : {}),
        ...(edgeShift !== undefined && edgeShift !== 0 ? { edgeShift } : {}),
        ...(feather !== undefined && feather !== 0 ? { feather } : {})
      };
      if ((mode === "track" || mode === "videoFine") &&
          (layers.length !== 1 || layers[0].isStill === true || layers[0].hasVideo === false)) {
        throw failure("invalid_subject_video", "请选择一条视频图层或一个本地视频。");
      }
      if (mode === "subject" && (pickFrame || prompt !== undefined) &&
          (layers.length !== 1 || layers[0].hasVideo === false || layers[0].isStill === false)) {
        throw failure("invalid_subject_image", "手动选区图片抠图请选择 1 个静态图片图层。");
      }
      if (pickFrame) {
        settings.pickFrame = true;
        if (frameIndex !== undefined) {
          if (!Number.isSafeInteger(frameIndex) || frameIndex < 0) throw failure("invalid_options", "参考帧序号无效。");
          settings.frameIndex = frameIndex;
        }
        if (seedId !== undefined) {
          if (typeof seedId !== "string" || !/^[a-f0-9]{32}$/.test(seedId)) throw failure("invalid_options", "参考帧标识无效。");
          settings.seedId = seedId;
        }
      } else if (mode === "track") {
        const normalized = normalizeMattePrompt(prompt);
        if (typeof seedId !== "string" || !/^[a-f0-9]{32}$/.test(seedId) || !normalized) {
          throw failure("missing_subject", "请在所选视频的参考帧框选或点选主体。");
        }
        Object.assign(settings, { seedId, prompt: normalized });
      } else if ((mode === "videoFine" || mode === "subject") && prompt !== undefined) {
        const normalized = normalizeMattePrompt(prompt);
        if (!normalized || (seedId !== undefined && (typeof seedId !== "string" || !/^[a-f0-9]{32}$/.test(seedId)))) {
          throw failure("missing_subject", "请在参考帧框选遮罩范围或添加保留点。");
        }
        Object.assign(settings, { ...(seedId ? { seedId } : {}), prompt: normalized });
      }
      break;
    }
    case "audio": {
      const { mode = "extract", separationModel = "auto" } = options;
      if (!["extract", "separate"].includes(mode)) throw failure("invalid_mode", "音频处理方式无效。");
      const feature = separationFeatures.get(separationModel);
      if (!feature) throw failure("invalid_options", "音频分离模型无效。");
      requireFeature(features, mode === "extract" ? "audioExtract" : feature);
      settings = mode === "extract" ? { mode } : { mode, separationModel };
      break;
    }
    case "beatMarkers": {
      requireFeature(features, kind);
      const { band = "bass", sensitivity = 0.55, minGap = 0.25, audioJobId } = options;
      if (!["bass", "full"].includes(band) || !Number.isFinite(sensitivity) || sensitivity < 0.1 || sensitivity > 0.9 ||
          !Number.isFinite(minGap) || minGap < 0.08 || minGap > 2 ||
          (audioJobId !== undefined && (typeof audioJobId !== "string" || !/^[a-f0-9]{32}$/.test(audioJobId)))) {
        throw failure("invalid_options", "节拍检测设置无效。");
      }
      settings = { band, sensitivity, minGap, audioJobId };
      break;
    }
    case "quickExport": {
      requireFeature(features, kind);
      const { format, maxWidth, fps } = options;
      if (!quickExportFormats.has(format) ||
          (maxWidth !== undefined && (!Number.isSafeInteger(maxWidth) || maxWidth < 2)) ||
          (fps !== undefined && (!Number.isFinite(fps) || fps <= 0))) {
        throw failure("invalid_options", "快速导出设置无效。");
      }
      settings = { format, maxWidth, fps };
      break;
    }
    case "transcribe": {
      const { language = "auto", audioJobId, asrModel = "auto" } = options;
      const feature = asrFeatures.get(asrModel);
      if (!feature) throw failure("invalid_options", "语音识别模型无效。");
      if (typeof language !== "string" || !/^(?:auto|[a-z]{2,3})$/.test(language)) {
        throw failure("invalid_language", "识别语言无效。");
      }
      requireFeature(features, feature);
      settings = { language, asrModel: options.asrModel, ...(/^[a-f0-9]{32}$/.test(audioJobId) ? { audioJobId } : {}) };
      break;
    }
    case "subtitleTranslation": {
      requireFeature(features, "subtitleTranslation");
      const { languages, captionsByLayer, transcriptionId } = options;
      if (!Array.isArray(languages) || !languages.length || languages.some(lang => !subtitleTargets.has(lang))) {
        throw failure("invalid_language", "请选择简体中文、英文、日文或韩文字幕。");
      }
      settings = { languages: [...new Set(languages)], captionsByLayer: validateCaptions(captionsByLayer, selection),
        ...(/^[a-f0-9]{32}$/.test(transcriptionId) ? { transcriptionId } : {}) };
      break;
    }
    case "subtitleExport": {
      const { language = "source", captionsByLayer } = options;
      if (typeof language !== "string" || !/^(?:source|[a-z]{2,3})$/.test(language)) {
        throw failure("invalid_language", "导出字幕语言无效。");
      }
      settings = { language, captionsByLayer: validateCaptions(captionsByLayer, selection) };
      break;
    }
  }
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
}

function layerSource(layer, input, kind) {
  if (!input) return (kind === "transcribe" || kind === "beatMarkers") && layer.subtitleSource
    ? { ...layer, sourceIn: layer.subtitleSource.sourceIn, sourceOut: layer.subtitleSource.sourceOut }
    : layer;
  const sourceIn = input.sourceIn ?? 0;
  const sourceOut = input.sourceOut ?? sourceIn + layer.rangeEnd - layer.rangeStart;
  return { ...layer, eligible: true, sourcePath: input.path, sourceIn, sourceOut,
    sourceFileSize: undefined, sourceModified: undefined };
}

module.exports = { captionsOnly, kinds, layerSource, subtitleTargets, taskLayers, validate };
