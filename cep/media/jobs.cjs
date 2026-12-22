"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const childProcess = require("child_process");
const { failure, probe } = require("./ffmpeg.cjs");
const { captionsOnly, kinds, layerSource, taskLayers, validate } = require("./options.cjs");
const { scene, audio, beatMarkers, quickExport } = require("./processors.cjs");
const { enhance, matte } = require("./visual.cjs");
const { retouchSource, retouchOptions } = require("./matte-retouch.cjs");
const { analyzeContour } = require("./matte-assist.cjs");
const { transcribe, subtitleTranslation, subtitleExport, noSpeechIssue } = require("./subtitles.cjs");
const { createModels } = require("./models.cjs");
const { createSeparationWorker, createModelWorker } = require("./separation-worker.cjs");
const installPaths = require("../local/install-paths.cjs");
const { directoryUsage } = require("../local/storage.cjs");

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const reject = (...args) => Object.assign(failure(...args), { committed: false });
const inProgress = job => job.state === "queued" || job.state === "running";
const differentFrames = (a, b) => a?.done !== b?.done || a?.total !== b?.total;

function listRow(job) {
  const ref = job.options?.retouch;
  if (!Array.isArray(ref?.strokes)) return job;
  // 修补编辑器从结果序列重新取帧。重试和详情仍读取完整记录。
  const { strokes, ...summary } = ref;
  return { ...job, options: { ...job.options, retouch: { ...summary, strokeCount: strokes.length } } };
}

function deliveryIntent({ kind, selection, options }, delivery) {
  if (delivery === undefined) return;
  const { mode, projectSessionId, projectPath, matteTarget, targets, splitFolder } = delivery || {};
  const invalid = () => { throw reject("invalid_delivery", "任务交付方式或目标工程信息无效。"); };
  if (typeof projectSessionId !== "string" || !projectSessionId.trim() || projectSessionId === "independent" ||
      !(projectPath === null || typeof projectPath === "string" && projectPath.trim()) ||
      options.preview || options.pickFrame || options.deduplicate === "review") invalid();
  const intent = { mode, projectSessionId, projectPath };
  // 普通回写复用已冻结的合成和图层。独立文件和历史修补序列的来源并非当前目标工程。
  if (!selection.detached && !options.retouch && (selection.project?.sessionId !== projectSessionId ||
      selection.project.path !== projectPath || !Number.isSafeInteger(selection.composition.id))) invalid();
  switch (mode) {
    case "archive": {
      const { folderName, sourceAssetId } = splitFolder || {};
      if (kind !== "sceneExport" || !selection.detached || typeof folderName !== "string" || !folderName.trim() ||
          typeof sourceAssetId !== "string" || !sourceAssetId) invalid();
      return { ...intent, splitFolder: { folderName, sourceAssetId } };
    }
    case "captions":
      if (!["transcribe", "subtitleTranslation"].includes(kind)) invalid();
      if (targets === "original") {
        if (kind !== "transcribe" || selection.detached) invalid();
      } else if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length ||
          targets.some(locale => !["en", "zh", "ja", "ko"].includes(locale))) invalid();
      return { ...intent, targets };
    case "replaceMatte": {
      const { compId, layerId, sourceId } = matteTarget || {};
      if (kind !== "matte" || !options.retouch || matteTarget?.projectSessionId !== projectSessionId ||
          !Number.isSafeInteger(compId) || !Number.isSafeInteger(layerId) ||
          (sourceId !== undefined && !Number.isSafeInteger(sourceId))) invalid();
      return { ...intent, matteTarget: { projectSessionId, compId, layerId, sourceId } };
    }
    case "split":
      if (kind !== "sceneDetection" || selection.detached) invalid();
      return intent;
    case "replace":
      if (selection.detached || options.retouch || !["audio", "enhance", "matte"].includes(kind)) invalid();
      return intent;
    case "overlay":
      if (!["audio", "enhance", "matte", "sceneExport"].includes(kind)) invalid();
      return intent;
    default: invalid();
  }
}
// Once the working set grows, admit bulky transcripts only on a second unchanged read.
const coldHistoryLimit = 8 * 1024 * 1024;
const historyByteLimit = 32 * 1024 * 1024;
const recordOptions = { bigint: true, throwIfNoEntry: false };
const jobId = /^[0-9a-f]{32}$/;
const sharingViolation = error => ["EBUSY", "EPERM", "EACCES"].includes(error.code);
const toolCache = new Map();

function recordStamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs ?? stat.mtimeMs, stat.ctimeNs ?? stat.ctimeMs].join(":");
}

function probeFFmpeg(file) {
  const key = path.resolve(file);
  const stat = fs.statSync(key, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    toolCache.delete(key);
    return undefined;
  }
  const stamp = recordStamp(stat);
  const cached = toolCache.get(key);
  if (cached?.stamp === stamp) return cached;
  const entry = { stamp };
  const inspect = flag => new Promise(resolve => {
    const finish = (error, stdout) => {
      if (error) console.warn("AeLocalizer FFmpeg probe failed", key, flag, error.message);
      resolve(error ? undefined : stdout);
    };
    try {
      childProcess.execFile(key, ["-hide_banner", flag], { windowsHide: true, timeout: 5000, killSignal: "SIGKILL" }, finish);
    } catch (error) {
      if (!error.syscall) throw error;
      finish(error);
    }
  });
  entry.ready = Promise.all([inspect("-filters"), inspect("-encoders")]).then(([filters, encoders]) => {
    const names = new Set(Array.from((encoders || "").matchAll(/^\s*[A-Z.]{6}\s+([\w-]+)\s/gm), m => m[1]));
    entry.result = {
      usable: filters !== undefined,
      interpolation: /\bminterpolate\b/.test(filters || ""),
      quickExport: /\bpalettegen\b/.test(filters || "") && /\bpaletteuse\b/.test(filters || "") &&
        ["libx264", "aac", "gif", "png", "libvpx-vp9", "libopus", "prores_ks", "pcm_s16le"].every(name => names.has(name)),
      encoderError: encoders === undefined,
    };
    // A transient startup failure must not disable a replacement service.
    if ((!entry.result.usable || entry.result.encoderError) && toolCache.get(key) === entry) toolCache.delete(key);
    return entry.result;
  });
  toolCache.set(key, entry);
  return entry;
}

const handlers = { sceneDetection: scene, sceneExport: scene, enhance, matte, audio,
  transcribe, subtitleTranslation, subtitleExport, beatMarkers, quickExport };

// AE projects can reference files in the job directory directly, including outputs from older builds.
function hasProtectedDeliverables(job) {
  if (job.state === "failed" && job.error?.code === "job_store_failed" && job.results?.length) return true;
  if (job.state !== "completed") return false;
  if (job.delivery && !job.deliveryCompleted && (job.deliveryClaim ||
      job.results?.some(row => row.cuts?.length || row.captions?.length))) return true;
  if (job.deliveredToAe === true) return true;
  if (!["matte", "enhance", "audio", "quickExport", "sceneExport"].includes(job.kind) ||
      job.options?.preview === true || job.options?.pickFrame === true || job.options?.deduplicate === "review") return false;
  return Array.isArray(job.results) && job.results.some(result =>
    Array.isArray(result?.artifacts) && result.artifacts.some(artifact =>
      artifact !== null && typeof artifact === "object" && !Array.isArray(artifact) && artifact.mediaType !== "srt"));
}

function finishTranscription(job) {
  if (job.kind !== "transcribe" || job.state !== "completed" || !job.results?.length) return;
  const empty = job.results.filter(result => !result.captions?.length);
  for (const result of empty) {
    result.issue ??= noSpeechIssue(result.previewDuration, job.options.language);
    // Early receipts stored a BOM-only SRT even when Whisper returned no cues.
    if (result.artifacts) result.artifacts = result.artifacts.filter(artifact => artifact.mediaType !== "srt");
  }
  if (empty.length === job.results.length) {
    job.state = "failed";
    job.error = empty[0].issue;
  }
}

function backgroundInputs(audioJob, selection) {
  if (audioJob?.kind !== "audio" || audioJob.state !== "completed" || audioJob.options?.mode !== "separate" ||
      audioJob.selection.project?.sessionId !== selection.project?.sessionId ||
      audioJob.selection.composition.id !== selection.composition.id) {
    throw reject("background_audio_missing", "请选择当前合成中已完成的音频分离任务。", 409);
  }
  const sourceFields = ["sourcePath", "sourceId", "sourceFileSize", "sourceModified", "startTime", "stretch"];
  return selection.layers.map(layer => {
    const original = audioJob.selection.layers.find(row => row.id === layer.id);
    const background = audioJob.results?.find(row => row.layerId === layer.id)?.artifacts
      ?.find(item => item.mediaType === "audio" && item.role === "background");
    if (!original || !background || sourceFields.some(key => original[key] !== layer[key]) ||
        layer.rangeStart < background.start - 0.000001 ||
        layer.rangeEnd > background.start + background.duration + 0.000001) {
      throw reject("background_audio_missing", "音频分离任务的背景轨不覆盖「" + layer.name + "」的当前区间。", 409);
    }
    // Separation artifacts start at the original processing range, not the footage's source zero.
    const sourceIn = Math.max(0, layer.rangeStart - background.start);
    return { layerId: layer.id, path: background.path, sourceIn, sourceOut: sourceIn + layer.rangeEnd - layer.rangeStart };
  });
}

function sourceStat(layer, previous) {
  let stat;
  try {
    stat = fs.statSync(layer.sourcePath);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
  if (!stat?.isFile()) {
    throw failure(previous ? "source_changed" : "source_missing", "找不到「" + layer.name + "」的源素材。", 422);
  }
  if (previous && (stat.size !== previous.size || stat.mtimeMs !== previous.mtimeMs)) {
    throw failure("source_changed", "「" + layer.name + "」的源素材在处理期间发生了修改。", 409);
  }
  const sizeChanged = Number.isFinite(layer.sourceFileSize) && stat.size !== layer.sourceFileSize;
  // ExtendScript may report the file's modification time at whole-second precision.
  const timeChanged = Number.isFinite(layer.sourceModified) && Math.abs(stat.mtimeMs - layer.sourceModified) >= 1000;
  if (sizeChanged || timeChanged) {
    throw failure("source_changed", "「" + layer.name + "」的源素材已修改，请刷新选区并重新提交。", 409);
  }
  return stat;
}

function trackChildren() {
  const live = new Map();
  const warn = error => console.warn("AeLocalizer media child error", error.message);

  function terminate(child, force = false) {
    const entry = live.get(child);
    if (!entry || (entry.terminating && !force)) return;
    entry.terminating = true;
    clearTimeout(entry.retry);
    entry.retry = setTimeout(() => terminate(child, true), 500);
    entry.retry.unref?.();
    try { child.kill(force ? "SIGKILL" : "SIGTERM"); }
    catch (error) { warn(error); }
  }

  function spawn(bin, args, options) {
    const child = childProcess.spawn(bin, args, options);
    let resolve;
    const entry = { exited: new Promise(done => { resolve = done; }) };
    live.set(child, entry);
    const confirmed = () => {
      clearTimeout(entry.retry);
      live.delete(child);
      resolve();
    };
    child.once("exit", confirmed);
    child.once("close", confirmed);
    child.on("error", error => {
      warn(error);
      // A failed kill does not prove the child has stopped. Defer the retry
      // so a synchronous kill error cannot recurse.
      if (!live.has(child)) return;
      clearTimeout(entry.retry);
      entry.retry = setTimeout(() => terminate(child, true), 50);
      entry.retry.unref?.();
    });
    return child;
  }

  return { spawn, terminate, async drain() {
    for (const child of live.keys()) terminate(child);
    await Promise.all([...live.values()].map(entry => entry.exited));
  } };
}

function run(bin, args, onLine = () => {}, operation, env, cwd, children) {
  return new Promise((resolve, reject) => {
    if (operation.canceled) {
      reject(failure("canceled", "任务已取消。"));
      return;
    }
    const child = children.spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env, cwd });
    operation.child = child;
    let tail = "", processError, exited = false;
    const report = (line, stream) => {
      if (processError || operation.canceled) return;
      try { onLine(line, stream); }
      catch (error) { processError = error; children.terminate(child); }
    };
    const buffers = { stdout: "", stderr: "" };
    for (const stream of ["stdout", "stderr"]) {
      child[stream].setEncoding("utf8");
      child[stream].on("data", data => {
        if (stream === "stderr") tail = (tail + data).slice(-1500);
        const lines = (buffers[stream] + data).split(/\r?\n/);
        buffers[stream] = lines.pop();
        for (const line of lines) report(line, stream);
      });
    }
    const finish = code => {
      operation.controller.signal.removeEventListener("abort", onAbort);
      if (operation.child === child) operation.child = undefined;
      if (operation.canceled) reject(failure("canceled", "任务已取消。"));
      else if (processError) reject(processError);
      else if (code === 0) resolve();
      else reject(failure("media_process_failed", tail.trim() || "媒体处理退出（" + code + "）。", 422));
    };
    const onAbort = () => { if (exited) finish(); };
    operation.controller.signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", error => {
      processError ??= error;
      if (exited) finish();
    });
    child.once("exit", code => {
      exited = true;
      // Normally consume remaining stdout at close; failures/cancellation don't need it.
      if (operation.canceled || processError) finish(code);
    });
    child.once("close", code => {
      for (const stream of ["stdout", "stderr"]) {
        if (buffers[stream]) report(buffers[stream], stream);
      }
      finish(code);
    });
  });
}

function cancel(operation, children) {
  operation.canceled = true;
  operation.controller.abort();
  if (operation.child) children.terminate(operation.child);
}

function createMedia({ cepRoot, dataRoot, ffmpeg, ffprobe, modelsRoot, translation }) {
  const tools = path.join(cepRoot, "runtime", "media");
  const resolvedPaths = installPaths.resolveInstallPaths({ cepRoot, mediaRoot: dataRoot, modelsRoot });
  ffmpeg = ffmpeg || process.env.AELOC_CEP_FFMPEG || path.join(tools, "ffmpeg.exe");
  ffprobe = ffprobe || process.env.AELOC_CEP_FFPROBE || path.join(tools, "ffprobe.exe");
  const environment = { ...process.env };
  const pathKey = Object.keys(environment).find(key => key.toLowerCase() === "path") || "PATH";
  environment[pathKey] = path.dirname(ffmpeg) + path.delimiter + (environment[pathKey] || "");
  environment.PYTHONDONTWRITEBYTECODE = "1";
  const toolProbe = probeFFmpeg(ffmpeg);
  const available = Boolean(toolProbe) && fs.existsSync(ffprobe);
  const reason = available ? undefined : "尚未配置 FFmpeg 和 ffprobe。";
  const children = trackChildren();
  const separationWorker = createSeparationWorker({ environment, spawnChild: children.spawn, terminateChild: children.terminate });
  const matteWorker = createModelWorker({ environment, spawnChild: children.spawn, terminateChild: children.terminate,
    name: "遮罩预览", done: "matte_preview_done", busyCode: "matte_preview_busy", idleMs: 90_000 });
  let previewOperation;
  const activeModelsRoot = resolvedPaths.mediaModelsRoot || tools;
  const fallbackRoots = resolvedPaths.sources.mediaModelsRoot === "config" &&
    (process.platform === "win32"
      ? path.resolve(activeModelsRoot).toLowerCase() !== path.resolve(tools).toLowerCase()
      : path.resolve(activeModelsRoot) !== path.resolve(tools))
    ? [tools]
    : [];
  const models = createModels(activeModelsRoot, translation, separationWorker, { fallbackRoots });
  const standard = available ? { available, provider: "FFmpeg" } : { available, reason };
  const withModel = key => available ? models.features[key] : standard;
  const checking = { available: false, reason: reason || "正在检测 FFmpeg 功能。" };
  let interpolation = checking;
  const interpolationFor = profile => {
    const [key] = models.interpolationKeys(profile);
    return key ? withModel(key) : interpolation;
  };
  const upscaleFor = (profile, scale) => withModel(models.upscaleKey(profile, scale));
  const features = {
    ...Object.fromEntries(["pg104", "rife426", "rife", "esrganGeneral", "esrganAnime", "cuganAnime2x", "cuganAnime4x",
      "matanyone", "mam2", "birefnetHr", "birefnet", "modnet", "qwen3Asr", "whisper"].map(key => [key, withModel(key)])),
    ffmpegInterpolation: interpolation,
    cuganAnime: withModel(models.features.cuganAnime2x.available ? "cuganAnime2x" : "cuganAnime4x"),
    sceneDetection: standard,
    sceneExport: standard,
    enhancement: standard,
    deduplicate: checking,
    repair: withModel("rife"),
    interpolation: interpolationFor("general"),
    interpolationAnime: interpolationFor("anime"),
    upscaleGeneral: upscaleFor("general", 4),
    upscaleGeneral2x: upscaleFor("general", 2),
    upscaleAnime: upscaleFor("anime", 4),
    upscaleAnime2x: upscaleFor("anime", 2),
    upscale: models.features.esrganGeneral.available ? withModel("esrganGeneral") : withModel(models.upscaleKey("anime", 4)),
    mattePerson: withModel("modnet"),
    matteSubject: withModel("matteSubject"),
    matteSubjectManual: withModel("matteSubjectManual"),
    matteVideoFineManual: withModel("matteVideoFineManual"),
    matteTrack: withModel("matteTrack"),
    matteVideoFine: withModel("matteVideoFine"),
    audioExtract: standard,
    audioSeparate: withModel("separation"),
    audioSeparateCuda: withModel("separationCuda"),
    audioSeparateCpu: withModel("separationCpu"),
    beatMarkers: toolProbe ? { available: true } : { available: false, reason },
    quickExport: checking,
    transcribe: withModel("transcribe"),
    subtitleTranslation: models.features.subtitleTranslation,
    subtitleExport: { available: true, provider: "SRT" }
  };
  const mediaModels = models.catalog(false, features);
  function applyCapabilities(result) {
    const unusable = !result.usable ? "FFmpeg 无法运行，请检查安装。" : reason;
    interpolation = available && result.interpolation ? standard :
      { available: false, reason: unusable || "当前 FFmpeg 构建没有运动插帧滤镜。" };
    features.ffmpegInterpolation = interpolation;
    features.interpolation = interpolationFor("general");
    features.interpolationAnime = interpolationFor("anime");
    features.deduplicate = unusable ? { available: false, reason: unusable } : standard;
    features.beatMarkers = result.usable ? { available: true } : { available: false, reason: unusable };
    features.quickExport = available && result.quickExport ? { available: true } :
      { available: false, reason: unusable || (result.encoderError ? "无法检测 FFmpeg 编码器。" :
        "当前 FFmpeg 构建缺少快速导出的编码器或滤镜。") };
    mediaModels.interpolation = models.catalog(interpolation.available, features).interpolation;
  }
  if (toolProbe?.result) applyCapabilities(toolProbe.result);
  const ready = toolProbe && !toolProbe.result ? toolProbe.ready.then(applyCapabilities) : Promise.resolve();
  const pendingValidation = new WeakSet();
  const root = resolvedPaths.mediaCacheRoot;
  const store = path.resolve(root, "jobs");
  const runtimeInstanceId = `${process.pid}-${crypto.randomBytes(16).toString("hex")}`;
  const registry = path.resolve(root, "active-instances");
  const registration = path.join(registry, runtimeInstanceId);
  const revokedName = id => `revoked-${id}.json`;
  const revocation = path.join(registry, revokedName(runtimeInstanceId));
  const jobs = new Map();
  const history = new Map();
  const dirty = new Set();
  const recheck = new Set();
  let historyBytes = 0;
  let revision = 1;
  let ordered, storeStat, watcher, nextCheck = 0;
  const probes = new Set();
  const terminalRetries = new Map();
  let revoking = false;
  let active;
  let closing, confirmExit, failExit;
  const confirmedExit = new Promise((resolve, reject) => { confirmExit = resolve; failExit = reject; });
  // Standalone callers may only await close(). Preserve the rejection for other subscribers.
  void confirmedExit.catch(error => console.warn("AeLocalizer media exit confirmation failed", error.message));
  let releaseTranslation;
  let idleReleaseTranslation;

  function setTranslationProvider(provider, enabled = true, release, idleRelease) {
    models.setTranslationProvider(provider, enabled);
    releaseTranslation = enabled ? release : undefined;
    idleReleaseTranslation = enabled ? idleRelease : undefined;
  }

  fs.mkdirSync(store, { recursive: true });

  function bumpRevision(id) {
    const entry = history.get(id);
    if (entry) entry.revision = ++revision;
  }

  function forgetJob(id) {
    recheck.delete(id);
    const cached = history.get(id);
    if (!cached) return;
    history.delete(id);
    revision++;
    historyBytes -= cached.bytes;
    ordered = undefined;
  }

  function rememberJob(job, stat) {
    const { id, createdAt } = job;
    const entry = history.get(id) || { id, bytes: 0 };
    historyBytes -= entry.bytes;
    // Local operations already own their mutable job. Only charge disk-backed records.
    const bytes = stat ? Number(stat.size) : 0;
    const stamp = stat && recordStamp(stat);
    // 超出缓存预算的记录再次读入时，文件版本不变就沿用原版本号。
    if (!stat || entry.stamp !== stamp) entry.revision = ++revision;
    const size = historyBytes + bytes;
    const keep = size <= historyByteLimit &&
      (size <= coldHistoryLimit || bytes <= 256 * 1024 || stamp === entry.stamp);
    if (!history.has(id) || entry.createdAt !== createdAt) ordered = undefined;
    entry.createdAt = createdAt;
    entry.active = inProgress(job);
    entry.job = keep ? job : undefined;
    // Reuse overflow rows while a caller still holds them, without pinning their payloads.
    entry.weak = size > historyByteLimit && !inProgress(job) ? new WeakRef(job) : undefined;
    entry.stamp = stamp;
    entry.bytes = keep ? bytes : 0;
    history.set(id, entry);
    historyBytes += entry.bytes;
    if (!keep || (stat && inProgress(job))) recheck.add(id);
    else recheck.delete(id);
  }

  function persist(job) {
    const dir = path.join(store, job.id);
    fs.mkdirSync(dir, { recursive: true });
    const record = path.join(dir, "job.json");
    // Delivery amends a terminal receipt. Rename from the store so even a peer
    // that has not drained its filesystem notifications sees the directory change.
    const staging = (job.deliveredToAe || job.deliveryClaim || job.deliveryCompleted ? dir : record) + `.${runtimeInstanceId}.tmp`;
    try {
      fs.writeFileSync(staging, JSON.stringify(job), { encoding: "utf8" });
      fs.renameSync(staging, record);
    } catch (error) {
      try { fs.unlinkSync(staging); }
      catch (cleanup) {
        if (cleanup.code !== "ENOENT") console.warn("AeLocalizer media staging cleanup failed", staging, cleanup.message);
      }
      throw error;
    }
    if (inProgress(job)) {
      rememberJob(job);
      dirty.add(job.id);
    } else {
      jobs.delete(job.id);
      // Keep the in-process result, including fields without a JSON representation.
      // The record is already committed. A cache lookup failure must not undo it.
      try {
        const stat = fs.lstatSync(record, recordOptions);
        if (stat?.isFile()) rememberJob(job, stat);
        else forgetJob(job.id);
      } catch (error) {
        forgetJob(job.id);
        dirty.add(job.id);
        console.warn("AeLocalizer cannot cache the saved media job", job.id, error.message);
      }
    }
  }

  function readJob(id, record = path.join(store, id, "job.json")) {
    let job;
    try {
      job = JSON.parse(fs.readFileSync(record, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      if (error instanceof SyntaxError) {
        console.warn("AeLocalizer invalid media job record", record, error.message);
        return undefined;
      }
      throw error;
    }
    return job?.id === id && kinds.has(job.kind) ? job : undefined;
  }

  function progressWriter(job) {
    const record = path.join(store, job.id, "job.json");
    const staging = record + `.${runtimeInstanceId}.progress.tmp`;
    let writing, dirty = false, fixed, lastWrite = Date.now();
    async function flush() {
      try {
        do {
          dirty = false;
          lastWrite = Date.now();
          // Captions, strokes and layer metadata can dwarf the changing stage fields.
          const { selection, options, inputs, matteSequence, ...status } = job;
          fixed ??= JSON.stringify({ selection, options, inputs, matteSequence }).slice(0, -1) + ",";
          await fs.promises.writeFile(staging, fixed + JSON.stringify(status).slice(1), "utf8");
          await fs.promises.rename(staging, record);
        } while (dirty);
      } catch (error) {
        console.warn("AeLocalizer could not save media progress", job.id, error.message);
        try { await fs.promises.unlink(staging); }
        catch (cleanup) {
          if (cleanup.code !== "ENOENT") console.warn("AeLocalizer progress cleanup failed", staging, cleanup.message);
        }
      } finally {
        writing = undefined;
      }
    }
    return {
      update(stageChanged) {
        if (!stageChanged && Date.now() - lastWrite < 2000) return;
        if (writing) dirty = true;
        else writing = flush();
      },
      finish() {
        // The terminal snapshot supersedes queued updates, but never an in-flight rename.
        dirty = false;
        return writing;
      }
    };
  }

  function ownerIsLive(job) {
    if (!Number.isSafeInteger(job.ownerPid) || job.ownerPid <= 0) return false;
    if (job.ownerRegistered === true && typeof job.ownerInstanceId === "string" &&
        new RegExp(`^${job.ownerPid}-[a-f0-9]{32}$`).test(job.ownerInstanceId)) {
      try {
        // An atomically published revocation takes precedence over a stale
        // registration and a live PID. Missing old registrations are also
        // recognized for compatibility with older runtimes.
        const entries = fs.readdirSync(registry);
        if (entries.includes(revokedName(job.ownerInstanceId)) || !entries.includes(job.ownerInstanceId)) return false;
      } catch (error) {
        console.warn("AeLocalizer cannot verify media owner, retaining active job", job.id, error.message);
        return true;
      }
    }
    // Legacy records have no registration. For those and crash leftovers,
    // accept only definitive process death, never a failed permission probe.
    try { process.kill(job.ownerPid, 0); }
    catch (error) { return error.code !== "ESRCH"; }
    return true;
  }

  async function publishRevocation() {
    for (let attempt = 1; ; attempt++) {
      const temporary = `${revocation}.${attempt}.tmp`;
      try {
        const handle = await fs.promises.open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify({ instanceId: runtimeInstanceId }));
          await handle.sync();
        } finally { await handle.close(); }
        await fs.promises.rename(temporary, revocation);
        break;
      } catch (error) {
        try { await fs.promises.unlink(temporary); }
        catch (cleanup) {
          if (cleanup.code !== "ENOENT") console.warn("AeLocalizer media revocation cleanup failed", temporary, cleanup.message);
        }
        if (attempt >= 3 || !sharingViolation(error)) {
          throw Object.assign(failure("media_revocation_failed", `无法持久发布媒体实例撤销记录（${error.code || "I/O"}），所有权保护已保留。`, 503), { cause: error });
        }
        await delay(25 * attempt);
      }
    }
  }

  async function removeLegacyRegistration() {
    // Ownership is already withdrawn. A locked legacy marker can remain.
    try { await fs.promises.unlink(registration); }
    catch (error) {
      if (error.code !== "ENOENT") console.warn("AeLocalizer stale media registration retained", registration, error.message);
    }
  }

  async function saveTerminalRecord(job) {
    for (let attempt = 0; !revoking; attempt++) {
      try {
        // A retry can run after a successor has recovered or replaced the record.
        const prior = readJob(job.id);
        if (!prior || !inProgress(prior) || prior.ownerPid !== job.ownerPid || prior.ownerInstanceId !== job.ownerInstanceId) {
          jobs.delete(job.id);
          forgetJob(job.id);
          recheck.add(job.id);
          return;
        }
        persist(job);
        return;
      } catch (error) {
        if (sharingViolation(error) && attempt < 5) {
          await new Promise(resolve => {
            const timer = setTimeout(() => {
              terminalRetries.delete(timer);
              resolve();
            }, 50 * (attempt + 1));
            terminalRetries.set(timer, resolve);
          });
          continue;
        }
        console.warn("AeLocalizer terminal media job record was not saved", job.id, error.message);
        if (job.state !== "completed") return;
        job.state = "failed";
        job.error = { code: "job_store_failed", message: "成品已生成，任务记录保存失败。" + error.message };
        // Keep the recoverable paths and explicitly commit the failed receipt.
        attempt = -1;
      }
    }
  }

  function savedJob(id) {
    const record = path.join(store, id, "job.json");
    const stat = fs.lstatSync(record, recordOptions);
    const cached = history.get(id);
    let job = cached?.job || cached?.weak?.deref();
    if (!job || !stat || cached.stamp !== recordStamp(stat)) {
      job = stat?.isFile() && readJob(id, record);
      if (!job) {
        forgetJob(id);
        return undefined;
      }
      finishTranscription(job);
      rememberJob(job, stat);
    }
    // Ownership can be revoked without modifying the active job record.
    if (inProgress(job) && !ownerIsLive(job)) {
      job = { ...job, state: "failed", error: { code: "interrupted", message: "上次处理已中断，可以重试。" } };
      void saveTerminalRecord(job);
    }
    return job;
  }

  function watchStore() {
    // Replacing a nested job.json does not change the store's timestamps.
    const failed = error => {
      console.warn("AeLocalizer cannot watch media jobs, checking file stamps", store, error.message);
      watcher?.close();
      watcher = undefined;
      nextCheck = 0;
    };
    try {
      watcher = fs.watch(store, { recursive: true, persistent: false }, (event, file) => {
        if (!file) {
          nextCheck = 0;
          return;
        }
        const match = /^([0-9a-f]{32})([\\/]job\.json)?$/.exec(file);
        if (!match) return;
        const id = match[1];
        // In-place writes can preserve both the byte count and the timestamp.
        if (match[2] && event === "change" && history.has(id)) history.get(id).stamp = undefined;
        dirty.add(id);
      });
      watcher.on("error", failed);
    } catch (error) { failed(error); }
  }

  function syncHistory() {
    const stat = fs.statSync(store, recordOptions);
    if (!stat) {
      resetHistory();
      ordered = [];
      return;
    }
    if (storeStat && (stat.dev !== storeStat.dev || stat.ino !== storeStat.ino)) resetHistory();
    const now = Date.now();
    const audit = now >= nextCheck;
    // NTFS can assign the same timestamp to several creates and deletes in one
    // clock tick, before the watcher has a chance to deliver their names.
    const sameTick = Math.abs(now - Number(stat.mtimeMs)) <= 2;
    if (audit || sameTick || stat.mtimeNs !== storeStat?.mtimeNs || stat.ctimeNs !== storeStat?.ctimeNs) {
      if (!watcher && !closing) watchStore();
      const ids = new Set(fs.readdirSync(store).filter(id => jobId.test(id)));
      for (const id of history.keys()) if (!ids.has(id)) forgetJob(id);
      for (const id of recheck) if (!ids.has(id)) recheck.delete(id);
      for (const id of dirty) if (!ids.has(id)) dirty.delete(id);
      // A synchronous peer can publish before the watch callback gets its turn.
      const verify = audit || !dirty.size;
      for (const id of ids) if (verify || !history.has(id)) dirty.add(id);
      storeStat = stat;
      if (audit) nextCheck = now + 30_000;
    }
    if (!watcher) for (const id of history.keys()) dirty.add(id);
    for (const id of recheck) dirty.add(id);
    let transient;
    for (const id of dirty) {
      const local = jobs.get(id);
      if (local && !history.has(id)) rememberJob(local);
      const cached = history.get(id);
      if (!local && cached?.stamp && !cached.job && !cached.active) {
        const stat = fs.lstatSync(path.join(store, id, "job.json"), recordOptions);
        if (stat && cached.stamp === recordStamp(stat)) continue;
      }
      const job = local || savedJob(id);
      // A peer can create the directory before publishing the first receipt.
      if (!job) recheck.add(id);
      else if (history.get(id)?.job !== job) (transient ??= new Map()).set(id, job);
    }
    dirty.clear();
    ordered ??= [...history.values()].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "") || a.id.localeCompare(b.id));
    return transient;
  }

  function listJobs(cursor) {
    const transient = syncHistory();
    const read = entry => transient?.get(entry.id) || entry.job || entry.weak?.deref() || savedJob(entry.id);
    if (!cursor) return ordered.map(read);
    // 守护进程重启后版本号可以相同，只有同一实例的增量游标可复用。
    const { since, delta } = cursor;
    const version = { revision, instance: runtimeInstanceId };
    if (since === revision && (!delta || delta === runtimeInstanceId)) return { ...version, unchanged: true };
    if (delta === runtimeInstanceId && since > 0 && since < revision) {
      return { ...version, order: ordered.map(entry => entry.id),
        jobs: ordered.filter(entry => entry.revision > since).map(entry => listRow(read(entry))) };
    }
    return { ...version, jobs: ordered.map(entry => listRow(read(entry))) };
  }

  function resetHistory() {
    if (history.size) revision++;
    watcher?.close();
    watcher = storeStat = ordered = undefined;
    history.clear();
    dirty.clear();
    recheck.clear();
    nextCheck = historyBytes = 0;
  }

  function submit(request) {
    if (closing) throw reject("media_closing", "媒体服务正在退出。", 503);
    let seedStamp;
    const ref = request?.kind === "matte" ? request.options?.retouch : undefined;
    let previous;
    if (ref !== undefined) {
      try { previous = retouchSource(ref, id => jobs.get(id) || savedJob(id)); }
      catch (error) { throw Object.assign(error, { committed: false }); }
      request = { ...request, selection: previous.selection, inputs: previous.inputs };
      seedStamp = previous.stamp;
    }
    const matteMode = request?.options?.mode;
    const supportsSeed = request?.kind === "matte" && (matteMode === "track" || matteMode === "videoFine" || matteMode === "subject" || matteMode === "paint");
    const seedId = supportsSeed && typeof request.options?.seedId === "string"
      ? request.options.seedId : undefined;
    if (typeof seedId === "string" && /^[a-f0-9]{32}$/.test(seedId)) {
      const seed = jobs.get(seedId) || savedJob(seedId);
      const stamp = seed?.results?.[0]?.sourceStamp;
      if (seed?.kind !== "matte" || !seed.options.pickFrame || seed.state !== "completed" || !stamp ||
          seed.options.retouch?.jobId !== ref?.jobId || seed.options.retouch?.layerId !== ref?.layerId ||
          seedStamp && (stamp.size !== seedStamp.size || stamp.mtimeMs !== seedStamp.mtimeMs)) {
        throw reject("missing_subject_frame", "参考帧已失效，请重新读取参考帧。", 409);
      }
      seedStamp = stamp;
      request = { ...request, selection: seed.selection, inputs: seed.inputs };
    }
    // Cold callers still receive a queued job synchronously. Check option syntax now,
    // then require the probed filters/encoders before starting any work on that job.
    const cold = toolProbe && !toolProbe.result && ["quickExport", "beatMarkers", "enhance"].includes(request?.kind);
    let options;
    try {
      // Beat detection uses FFmpeg alone, even on installations without ffprobe.
      const provisional = cold && request.kind === "beatMarkers" ? { available: true } : standard;
      const capabilities = cold ? Object.fromEntries(Object.entries(features).map(([key, value]) =>
        [key, value === checking ? provisional : value])) : features;
      options = validate(request, capabilities);
      if (previous) options.retouch = retouchOptions(ref, options, previous.sequence.frames);
    }
    catch (error) { throw Object.assign(error, { committed: false }); }
    const { kind, selection } = request;
    const delivery = deliveryIntent({ kind, selection, options }, request.delivery);
    const inputs = kind === "beatMarkers" && options.audioJobId
      ? backgroundInputs(jobs.get(options.audioJobId) || savedJob(options.audioJobId), selection)
      : request.inputs;
    const job = {
      id: crypto.randomBytes(16).toString("hex"),
      kind, state: "queued", progress: 0, selection, options,
      ...(delivery ? { delivery } : {}),
      ...(inputs?.length ? { inputs } : {}),
      ...(seedStamp ? { seedStamp } : {}),
      ...(previous ? { matteSequence: previous.sequence } : {}),
      ownerPid: process.pid,
      ownerInstanceId: runtimeInstanceId,
      ownerRegistered: true,
      createdAt: new Date().toISOString()
    };
    persist(job);
    if (cold) pendingValidation.add(job);
    jobs.set(job.id, job);
    setImmediate(processNext);
    return job;
  }

  async function processNext() {
    if (active || closing) return;
    const job = Array.from(jobs.values()).find(candidate => candidate.state === "queued");
    if (!job) return;
    let finish;
    const operation = { job, canceled: false, controller: new AbortController(),
      finished: new Promise(resolve => { finish = resolve; }) };
    active = operation;
    const execute = (bin, args, onLine, cwd) => run(bin, args, onLine, operation, environment, cwd, children);
    const separates = job.kind === "audio" && job.options.mode === "separate";
    const progress = progressWriter(job);
    let terminal;

    try {
      job.state = "running";
      persist(job);
      if (pendingValidation.delete(job)) {
        await ready;
        validate(job, features);
      }
      if (!job.options.pickFrame) {
        if (previewOperation) cancel(previewOperation, children);
        await matteWorker.release();
      }
      if (!separates) await separationWorker.release();
      if (job.kind !== "subtitleTranslation") await releaseTranslation?.();
      const sourceLanguage = job.kind === "subtitleTranslation" && job.options.transcriptionId
        ? (jobs.get(job.options.transcriptionId) || savedJob(job.options.transcriptionId))?.options?.language
        : undefined;
      const results = [];
      const layers = taskLayers(job);
      const overrideByLayer = new Map((job.inputs || []).map(input => [input.layerId, input]));
      for (const [index, captured] of layers.entries()) {
        if (operation.canceled) throw failure("canceled", "任务已取消。");
        const layer = layerSource(captured, overrideByLayer.get(captured.id), job.kind);
        const eraseOnly = job.kind === "matte" && job.options.mode === "paint" && !job.options.pickFrame &&
          !job.options.retouch.strokes.some(stroke => stroke.restore);
        const original = !eraseOnly && !captionsOnly.has(job.kind) && sourceStat(layer, job.seedStamp);
        const directory = path.join(store, job.id, "layer-" + layer.id);
        fs.mkdirSync(directory);
        const spawnChild = (bin, args, options = {}) => {
          const child = children.spawn(bin, args, { ...options, env: environment });
          operation.child = child;
          child.once("close", () => { if (operation.child === child) operation.child = undefined; });
          return child;
        };
        const result = await handlers[job.kind]({
          job, layer, directory, ffmpeg, ffprobe, models, run: execute, spawnChild, signal: operation.controller.signal,
          ffmpegInterpolation: interpolation.available, sourceLanguage,
          onFrame: () => bumpRevision(job.id),
          stage: (name, frames, model) => {
            const stageChanged = job.stage !== name;
            if (stageChanged || differentFrames(frames, job.stageFrames) || model !== job.stageModel) bumpRevision(job.id);
            job.stage = name;
            if (frames) job.stageFrames = frames;
            else delete job.stageFrames;
            if (model) job.stageModel = model;
            else delete job.stageModel;
            progress.update(stageChanged);
          },
          progress: (fraction, frames) => {
            const value = Math.max(job.progress, (index + fraction) / layers.length);
            if (value !== job.progress || (frames && differentFrames(frames, job.stageFrames))) bumpRevision(job.id);
            job.progress = value;
            if (frames) job.stageFrames = frames;
            progress.update(false);
          }
        });
        if (original) sourceStat(layer, original);
        if (original && job.kind === "matte" && (job.options.pickFrame || result.artifacts?.some(item => item.mediaType === "sequence"))) {
          result.sourceStamp = { size: original.size, mtimeMs: original.mtimeMs };
        }
        results.push({ layerId: layer.id, ...result });
        const value = (index + 1) / layers.length;
        if (value !== job.progress) bumpRevision(job.id);
        job.progress = value;
      }
      if (operation.canceled) throw failure("canceled", "任务已取消。");
      terminal = { ...job, results, state: "completed" };
      finishTranscription(terminal);
    } catch (error) {
      terminal = { ...job, state: operation.canceled ? "canceled" : "failed" };
      if (!operation.canceled) terminal.error = { code: error.code || "media_failed", message: error.message };
    } finally {
      try {
        if (separates && terminal.state !== "completed") await separationWorker.release();
        if (job.kind === "subtitleTranslation") {
          if (terminal.state === "completed" && idleReleaseTranslation) idleReleaseTranslation();
          else await releaseTranslation?.();
        }
      } catch (error) {
        console.warn("AeLocalizer media worker release failed", job.id, error.message);
      }
      await progress.finish();
      await saveTerminalRecord(terminal);
      Object.assign(job, terminal);
      if (jobs.has(job.id)) bumpRevision(job.id);
      active = undefined;
      finish();
      notifyIdleIfQuiescent();
      setImmediate(processNext);
    }
  }

  async function inspectFile(body) {
    if (closing) throw reject("media_closing", "媒体服务正在退出。", 503);
    if (!available) throw reject("media_unavailable", reason, 503);
    const operation = { canceled: false, controller: new AbortController() };
    const execute = (bin, args, onLine, cwd) => run(bin, args, onLine, operation, environment, cwd, children);
    probes.add(operation);
    try {
      return await probe(execute, ffprobe, body?.path);
    } catch (error) {
      // Inspection is read-only, including a failure after ffprobe started.
      throw Object.assign(error, { committed: false });
    } finally {
      probes.delete(operation);
      notifyIdleIfQuiescent();
    }
  }

  async function previewMatte(body) {
    if (closing) throw reject("media_closing", "媒体服务正在退出。", 503);
    if (previewOperation || (active && !active.job.options.pickFrame)) {
      throw reject("matte_preview_busy", "媒体模型正在使用中，稍后可重试预览。", 409);
    }
    const { seedId, mode, prompt } = body || {};
    const seed = typeof seedId === "string" && /^[a-f0-9]{32}$/.test(seedId) && (jobs.get(seedId) || savedJob(seedId));
    const result = seed?.results?.[0];
    const layer = seed?.selection?.layers?.[0];
    if (seed?.kind !== "matte" || !seed.options.pickFrame || seed.state !== "completed" || !result?.sourceStamp || !layer) {
      throw reject("missing_subject_frame", "参考帧已失效，请重新读取参考帧。", 409);
    }
    if (!["track", "videoFine", "subject"].includes(mode) || prompt?.frames !== undefined || prompt?.frameIndex !== undefined) {
      throw reject("invalid_options", "单帧预览仅接受当前帧的标注。");
    }
    const settings = validate({ kind: "matte", selection: seed.selection, inputs: seed.inputs,
      options: { mode, seedId, preview: true, pickFrame: prompt === undefined, prompt } }, features);
    const source = layerSource(layer, seed.inputs?.find(input => input.layerId === layer.id), "matte");
    sourceStat(source, result.sourceStamp);
    const file = path.join(store, seedId, "layer-" + layer.id, "frame-00000001.png");
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || file !== result.previewPath) throw reject("missing_subject_frame", "找不到参考帧，请重新读取。", 409);
    const operation = previewOperation = { canceled: false, controller: new AbortController() };
    probes.add(operation);
    try {
      await separationWorker.release();
      const mask = await models.previewMatte(matteWorker, mode, file, recordStamp(stat), settings.prompt, operation.controller.signal);
      sourceStat(source, result.sourceStamp);
      return mask;
    } finally {
      probes.delete(operation);
      previewOperation = undefined;
      notifyIdleIfQuiescent();
    }
  }

  let contour;
  async function assistMatte(body) {
    if (closing) throw reject("media_closing", "媒体服务正在退出。", 503);
    const { op, command } = body || {};
    if (typeof op !== "string" || !/^[a-z0-9-]{1,96}$/.test(op))
      throw reject("invalid_options", "选区请求标识无效。");
    if (command === "status" || command === "stop") {
      if (contour?.op !== op) return { running: false };
      if (command === "stop") cancel(contour, children);
      return { running: !contour.canceled, progress: contour.progress };
    }
    if (contour) throw reject("matte_assist_busy", "正在处理其他选区，请稍后再试。", 409);
    const { sequence } = retouchSource(body, id => jobs.get(id) || savedJob(id));
    const operation = contour = { op, controller: new AbortController(), canceled: false };
    probes.add(operation);
    try {
      return await analyzeContour(body, sequence, root, () => models.contourRuntime(operation.controller.signal),
        (bin, args, onLine) => run(bin, args, onLine, operation, environment, root, children),
        progress => { operation.progress = progress; });
    } finally {
      probes.delete(operation);
      contour = undefined;
      notifyIdleIfQuiescent();
    }
  }

  // 多个面板及进程内引擎可能共用任务目录。先互斥登记领取，再允许宿主写入。
  // 若写入后面板退出，保留领取号，直到用户核对结果，避免自动重复导入。
  function updateDelivery(id, action, body) {
    const lock = path.join(store, id, "delivery.lock");
    try { fs.writeFileSync(lock, runtimeInstanceId, { flag: "wx" }); }
    catch (error) {
      if (error.code === "EEXIST") throw reject("delivery_busy", "其他面板正在记录交付状态，请核对任务后再试。", 409);
      if (error.code === "ENOENT") throw reject("job_missing", "找不到此任务。", 404);
      throw error;
    }
    try {
      const job = jobs.get(id) || savedJob(id);
      if (!job) throw reject("job_missing", "找不到此任务。", 404);
      if (job.state !== "completed") throw reject("job_not_completed", "只能标记已完成的媒体任务。", 409);
      if (action === "claim") {
        if (!job.delivery) throw reject("invalid_delivery", "此任务未设置自动交付。");
        if (job.deliveryCompleted || job.deliveredToAe || job.deliveryClaim !== body?.previousClaim) return { claimed: false };
        deliveryIntent(job, job.delivery);
        const claim = crypto.randomBytes(16).toString("hex");
        persist({ ...job, deliveryClaim: claim });
        return { claimed: true, claim };
      }
      if (!job.delivery) {
        if (job.deliveredToAe !== true) persist({ ...job, deliveredToAe: true });
        return { id, deliveredToAe: true };
      }
      if (!job.deliveryCompleted) {
        if (!job.deliveryClaim || job.deliveryClaim !== body?.claim)
          throw reject("delivery_conflict", "交付状态已变化，请刷新任务。", 409);
        const { deliveryClaim, ...rest } = job;
        const deliveredToAe = job.delivery.mode !== "archive" &&
          !(job.kind === "transcribe" && job.delivery.targets !== "original");
        persist({ ...rest, deliveryCompleted: true, deliveredToAe });
      }
      return { id, deliveryCompleted: true };
    } finally { fs.unlinkSync(lock); }
  }

  function handle(method, pathname, body, cursor) {
    if (pathname === "/media/matte-assist" && method === "POST") return assistMatte(body);
    if (pathname === "/media/matte-preview" && method === "POST") return previewMatte(body);
    if (pathname === "/media/probe" && method === "POST") return inspectFile(body);
    if (pathname === "/jobs") {
      if (method === "GET") return listJobs(cursor);
      if (method === "POST") return submit(body);
    }
    const match = /^\/jobs\/([0-9a-f]{32})(?:\/(cancel|retry|claim|delivered))?$/.exec(pathname);
    if (!match) return undefined;
    const [, id, action] = match;
    if (method === "POST" && (action === "claim" || action === "delivered")) return updateDelivery(id, action, body);
    const job = jobs.get(id) || savedJob(id);
    if (!job) throw reject("job_missing", "找不到此任务。", 404);
    if (method === "GET" && !action) return job;
    if (method === "POST" && action === "cancel") {
      if (!jobs.has(id) && inProgress(job)) {
        throw reject("job_owned_elsewhere", "请在提交此任务的面板中取消。", 409);
      }
      if (job.state === "queued") {
        job.state = "canceled";
        bumpRevision(job.id);
        void saveTerminalRecord(job);
      }
      if (active && active.job === job) cancel(active, children);
      return job;
    }
    if (method === "POST" && action === "retry") {
      if (inProgress(job)) {
        throw reject("job_active", "任务仍在运行。", 409);
      }
      return submit(job);
    }
    return undefined;
  }

  function close() {
    if (closing) return closing;
    closing = Promise.resolve().then(async () => {
      if (active) cancel(active, children);
      for (const operation of probes) cancel(operation, children);
      // No new child can start after closing/cancellation. Start the exit fence
      // independently of writing any queued job's terminal record.
      const exited = children.drain();
      const settled = Promise.allSettled([active?.finished, matteWorker.release(), separationWorker.release(), releaseTranslation?.()]);
      for (const job of jobs.values()) {
        if (job.state !== "queued") continue;
        job.state = "canceled";
        bumpRevision(job.id);
        void saveTerminalRecord(job);
      }
      await exited;
      // The active job can still write its final record after the child exits.
      const results = await settled;
      resetHistory();
      // Stop future attempts before publishing the fence. A successor may
      // recover any record left in progress as soon as revocation is visible.
      revoking = true;
      for (const [timer, resume] of terminalRetries) {
        clearTimeout(timer);
        resume();
      }
      terminalRetries.clear();
      try { await publishRevocation(); }
      catch (error) { failExit(error); throw error; }
      confirmExit();
      void removeLegacyRegistration();
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
    return closing;
  }

  function cacheDisposition(id, job, isProtected) {
    if (active?.job.id === id || jobs.has(id) || (job && inProgress(job))) return "active";
    if (!job || !["completed", "failed", "canceled"].includes(job.state)) return "unknown";
    if (hasProtectedDeliverables(job) || isProtected(path.join(store, id))) return "output";
    return "temporary";
  }

  function inspectCacheJobs(ids, isProtected) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)))
      throw reject("invalid_job", "任务编号无效。");
    if (!fs.lstatSync(store, recordOptions)?.isDirectory()) return [];
    return ids.map(id => {
      const dir = path.join(store, id), record = path.join(dir, "job.json");
      if (!fs.lstatSync(dir, recordOptions)?.isDirectory()) return { id, reason: "unknown" };
      const job = fs.lstatSync(record, recordOptions)?.isFile() && readJob(id, record);
      const name = job?.selection?.layers?.[0]?.name || job?.selection?.composition?.name;
      return { id, reason: cacheDisposition(id, job, isProtected), kind: job?.kind,
        name: typeof name === "string" ? name : undefined, createdAt: job?.createdAt };
    });
  }

  async function clearCache(isProtected = () => false) {
    if (closing) throw reject("media_closing", "媒体服务正在退出。", 503);
    const result = { freedBytes: 0, removedJobs: 0, skippedActiveJobs: 0, skippedJobs: 0 };
    let entries;
    try {
      if (!(await fs.promises.lstat(store)).isDirectory()) {
        throw reject("invalid_job_store", "任务目录不是普通目录，已停止清理。", 409);
      }
      entries = await fs.promises.readdir(store, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return result;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[0-9a-f]{32}$/.test(entry.name)) continue;
      const id = entry.name;
      const dir = path.join(store, id);
      try {
        const record = path.join(dir, "job.json");
        const stat = fs.lstatSync(record, recordOptions);
        if (history.has(id) && (!stat || history.get(id).stamp !== recordStamp(stat))) dirty.add(id);
        const job = stat?.isFile() && readJob(id, record);
        const disposition = cacheDisposition(id, job, isProtected);
        if (disposition === "active") {
          result.skippedActiveJobs++;
          continue;
        }
        // A peer may have created the directory without publishing its first record yet.
        if (disposition === "unknown") {
          console.warn("AeLocalizer retained an unrecognized media job", id);
          result.skippedJobs++;
          continue;
        }
        if (disposition === "output") {
          result.preservedOutputJobs = (result.preservedOutputJobs ?? 0) + 1;
          continue;
        }
        const usage = await directoryUsage(dir, { maxEntries: Infinity });
        const current = fs.lstatSync(record, recordOptions);
        if (usage.truncated || !current?.isFile() || recordStamp(current) !== recordStamp(stat)) {
          dirty.add(id);
          console.warn("AeLocalizer retained an incomplete or changed media job", id);
          result.skippedJobs++;
          continue;
        }
        await fs.promises.rm(dir, { recursive: true, force: true });
        jobs.delete(id);
        forgetJob(id);
        result.freedBytes += usage.bytes;
        result.removedJobs++;
      } catch (error) {
        console.warn("AeLocalizer media cache cleanup failed", id, error.message);
        result.skippedJobs++;
      }
    }
    return result;
  }

  const idleListeners = new Set();
  function hasActiveJobs() {
    if (active || probes.size > 0) return true;
    for (const job of jobs.values()) {
      if (job.state === "queued" || job.state === "running") return true;
    }
    return false;
  }
  function notifyIdleIfQuiescent() {
    if (hasActiveJobs() || !idleListeners.size) return;
    for (const listener of [...idleListeners]) {
      try { listener(); } catch (error) { console.warn("AeLocalizer media idle listener failed", error?.message || error); }
    }
  }
  function onIdle(listener) {
    idleListeners.add(listener);
    return () => { idleListeners.delete(listener); };
  }

  fs.mkdirSync(registry, { recursive: true, mode: 0o700 });
  fs.writeFileSync(registration, "", { flag: "wx", mode: 0o600 });
  return { available, reason, features, mediaModels, ready, runtimeInstanceId,
    dataRoot: path.resolve(root), modelsRoot: path.resolve(activeModelsRoot),
    handle, close, confirmedExit, setTranslationProvider, clearCache, inspectCacheJobs, hasActiveJobs, onIdle };
}

module.exports = { createMedia };
