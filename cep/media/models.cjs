"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const http = require("http");
const { failure } = require("./ffmpeg.cjs");
const { alignedCues } = require("./qwen-asr.cjs");

const models = {
  pg104: ["GMFSS PG104 · Fortuna Union", "尚未配置 GMFSS Fortuna Union CUDA 运行时。"],
  rife426: ["Practical-RIFE 4.26 / PyTorch", "尚未配置 Practical-RIFE 4.26 运行时。"],
  rife: ["RIFE / NCNN", "尚未配置 RIFE 卡顿修复模型。"],
  esrganGeneral: ["Real-ESRGAN", "尚未配置通用超分模型。"],
  esrganAnime: ["Real-ESRGAN AnimeVideo", "尚未配置动漫超分模型。"],
  cuganAnime2x: ["Real-CUGAN Pro 2× conservative / NCNN Vulkan", "尚未配置 2× Real-CUGAN。"],
  cuganAnime4x: ["Real-CUGAN SE 4× conservative / NCNN Vulkan", "尚未配置 4× Real-CUGAN。"],
  modnet: ["MODNet", "尚未配置人物抠图模型。"],
  birefnet: ["BiRefNet-matting", "尚未配置图片主体抠图模型。"],
  sam2: ["SAM 2.1", "尚未配置视频主体跟踪模型。"],
  matanyone: ["MatAnyone", "尚未配置 MatAnyone 视频抠图模型。"],
  birefnetHr: ["BiRefNet-HR", "尚未配置 BiRefNet-HR 高分抠图模型。"],
  mam2: ["Matting Anything 2", "尚未配置 MAM2 视频主体抠图模型。"],
  whisper: ["whisper.cpp", "尚未配置本地语音识别模型。"],
  qwen3Asr: ["Qwen3-ASR-0.6B", "尚未配置 Qwen3-ASR 和字幕对齐模型。"],
  transnetv2: ["TransNetV2", "尚未配置 TransNetV2 镜头与转场检测模型。"]
};
const roformer = "Mel-Band RoFormer";
const separationKeys = new Map([["roformer:cuda", "separationCuda"], ["roformer:cpu", "separationCpu"]]);
const qwenLanguages = new Set(["auto", "zh", "en", "ja", "ko", "yue", "fr", "de", "it", "pt", "ru", "es"]);

// 只在同一任务的只读帧之间共享数据。目标已存在、源丢失或磁盘写满都必须报错。
async function linkOrCopyFile(source, target) {
  try {
    await fs.promises.link(source, target);
  } catch (error) {
    if (!["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EMLINK"].includes(error.code)) throw error;
    console.warn("AeLocalizer 无法创建帧硬链接，改用复制", error.message);
    await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
  }
}

function safeFile(root, value) {
  if (typeof value !== "string" || path.isAbsolute(value)) return undefined;
  const target = path.resolve(root, value);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) return undefined;
  return target;
}

function cudaSeparationLock(entry, shared) {
  const executable = "svfi/upstream-interpolation/python/python.exe";
  const manifest = "upstream-interpolation.inventory.json";
  if (!entry?.files || typeof entry.version !== "string" || !entry.version ||
      shared?.executable !== executable || shared.runtimeManifest !== manifest || !shared.files) return;
  // The CUDA interpreter supplies Torch. The audio lock still supplies its model and other local packages.
  const cpuOnly = /^upstream-separation\/(?:python\/|python-deps-mdxc\/(?:torch\/|torch-[^/]+\.dist-info\/))/;
  return { ...entry, executable, runtimeManifest: manifest, version: entry.version.split(" / PyTorch")[0] + " / CUDA FP32",
    files: { ...Object.fromEntries(Object.entries(entry.files).filter(([file]) => !cpuOnly.test(file))),
      [executable]: shared.files[executable], [manifest]: shared.files[manifest] } };
}

// Several models share thousands of runtime files. Read each directory once per
// discovery, then verify actual files and hashes on use in verifyFiles().
function modelFileLookup() {
  const directories = new Map();
  return file => {
    const dir = path.dirname(file);
    let names = directories.get(dir);
    if (!names) {
      names = new Set();
      try {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
          if (item.isFile()) names.add(item.name);
        }
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
        if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
        console.warn("Cannot list model directory, checking individual files:", error.message);
      }
      directories.set(dir, names);
    }
    // Follow file links and respect case-insensitive volumes on a directory miss.
    return names.has(path.basename(file)) || fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  };
}

function lockedModel(root, key, entry, isFile) {
  if (!entry || !entry.version || !entry.source || !entry.license || !entry.files) return undefined;
  const files = new Map();
  for (const [file, digest] of Object.entries(entry.files)) {
    const full = safeFile(root, file);
    if (!full || typeof digest !== "string" || !/^[a-f0-9]{64}$/i.test(digest) || !isFile(full)) return undefined;
    files.set(full, digest.toLowerCase());
  }
  const executable = safeFile(root, entry.executable);
  const weight = safeFile(root, entry.weight);
  if (!files.has(executable) || !files.has(weight)) return undefined;
  if (["rife", "esrganGeneral", "esrganAnime"].includes(key) &&
      (!/\.param$/i.test(weight) || !files.has(weight.replace(/\.param$/i, ".bin")))) return undefined;
  if (key === "rife" && !path.dirname(weight).includes("rife-v4")) return undefined;
  if (key === "esrganGeneral" && path.basename(weight) !== "realesrgan-x4plus.param") return undefined;
  if (key === "esrganAnime") {
    const directory = path.dirname(weight);
    if (path.basename(weight) !== "realesr-animevideov3-x4.param" ||
      !files.has(path.join(directory, "realesr-animevideov3-x2.param")) ||
      !files.has(path.join(directory, "realesr-animevideov3-x2.bin"))) return undefined;
  }
  if (key === "cuganAnime2x" || key === "cuganAnime4x") {
    const expected = key === "cuganAnime2x" ? "up2x-conservative" : "up4x-conservative";
    if (path.basename(weight) !== expected + ".param" || !files.has(path.join(path.dirname(weight), expected + ".bin"))) {
      return undefined;
    }
  }
  const config = safeFile(root, entry.config);
  const matteWeight = safeFile(root, entry.matteWeight);
  if (key === "separation" && !files.has(config)) return undefined;
  if (key === "qwen3Asr" && (!files.has(config) || path.basename(weight) !== "qwen3-asr-0.6b-q8_0.gguf" ||
    path.basename(config) !== "qwen3-forced-aligner-0.6b-q8_0.gguf")) return undefined;
  const runtimeManifest = safeFile(root, entry.runtimeManifest);
  if (entry.runtimeManifest && !files.has(runtimeManifest)) return undefined;
  if (key === "mam2" && (!files.has(config) || !files.has(matteWeight) || !runtimeManifest ||
    path.basename(weight) !== "mam2_main.pt" || path.basename(matteWeight) !== "mam2_matter.pth")) return undefined;
  if (key === "matanyone" || key === "birefnetHr") {
    const video = key === "matanyone";
    const directory = path.join(root, "matte-v2", video ? "matanyone" : "birefnet-hr");
    const required = video
      ? ["matanyone/inference/inference_core.py", "matanyone/model/matanyone.py",
         "matanyone/config/eval_matanyone_config.yaml", "matanyone/config/model/base.yaml", "imageio/__init__.py"]
      : ["birefnet.py", "BiRefNet_config.py", "kornia/__init__.py"];
    if (!runtimeManifest || !files.has(config) ||
        weight !== path.join(directory, video ? "matanyone.pth" : "model.safetensors") ||
        !required.every(name => files.has(path.join(directory, name)))) return undefined;
  }
  if (key === "pg104" && (!files.has(config) || !runtimeManifest)) return undefined;
  if (key === "rife426" && (path.basename(weight) !== "flownet.pkl" || (entry.config && !files.has(config)))) return undefined;
  if (key === "transnetv2" && path.basename(weight) !== "transnetv2.onnx") return undefined;
  return { root, executable, weight, config, matteWeight, runtimeManifest, files, version: entry.version };
}

async function checkDigest(file, expected, signal, size) {
  const hash = crypto.createHash("sha256");
  if (size <= 128 * 1024) hash.update(await fs.promises.readFile(file, { signal }));
  else {
    for await (const data of fs.createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) hash.update(data);
  }
  if (hash.digest("hex") !== expected) {
    throw failure("model_integrity", "模型文件校验失败，请重新部署对应的本地模型。", 503);
  }
}

function vulkanOptions(key, { width = 0, height = 0, frames, scale = 4 } = {}, freeMiB, cores = os.availableParallelism?.() || os.cpus().length) {
  const rife = key === "rife";
  if (rife) scale = 1;
  else if (key === "cuganAnime2x") scale = 2;
  else if (key === "esrganGeneral") scale = 4;
  const pixels = width * height;
  const large = pixels * scale * scale >= 3840 * 2160;
  const single = frames === 1 || cores <= 4;
  const lowMemory = freeMiB && freeMiB < 3072;
  // 小显存或 8K 输出时，避免多条 PNG 队列同时持有大帧。
  const io = single || pixels * scale * scale >= 7680 * 4320 ? 1 :
    Math.min(frames ?? 4, large || lowMemory ? 2 : 4, Math.ceil(cores / 5));
  const proc = single || large || lowMemory || (rife && pixels >= 1920 * 1080) ? 1 : 2;
  const options = ["-j", [Math.min(io, 3), proc, io].join(":")];
  // RIFE has no tile-size option. Its model uses the entire image to estimate motion.
  if (rife) return options;

  // A zero tile lets NCNN query the active Vulkan heap, including on Intel, AMD and multi-GPU hosts.
  let tile = 0;
  if (freeMiB && pixels) {
    const budget = freeMiB / proc;
    const cugan = key.startsWith("cugan");
    if (budget < 1024) tile = budget < 512 ? 0 : cugan ? 128 : 64;
    else if (cugan) tile = budget >= 4608 ? 512 : budget >= 2560 ? 400 : 256;
    else tile = budget >= 4096 ? 256 : budget >= 2560 ? 200 : 128;
    if (tile) tile = Math.min(tile, Math.ceil(Math.max(width, height) / 32) * 32);
  }
  return [...options, "-t", String(tile)];
}

async function vulkanMemory(run, size, signal) {
  if (process.platform !== "win32" || !process.env.SystemRoot || !(size?.width * size?.height >= 320 * 180)) return;
  // A small still cannot overlap upload and download. Use NCNN's own heap query without another process.
  if (size.frames === 1 && size.width * size.height < 1024 * 1024) return;
  const tool = path.join(process.env.SystemRoot, "System32", "nvidia-smi.exe");
  if (!fs.existsSync(tool)) return;
  const devices = [];
  try {
    await run(tool, ["--query-gpu=memory.free", "--format=csv,noheader,nounits"], (line, stream) => {
      if (stream === "stdout" && /^\d+$/.test(line.trim())) devices.push(Number(line));
    });
    if (devices.length === 1) return devices[0];
    if (!devices.length) console.warn("AeLocalizer 未取得可用显存数值，使用 NCNN 内置分块");
  } catch (error) {
    if (signal?.aborted || error.code === "canceled") throw error;
    if (!["media_process_failed", "ENOENT", "EACCES"].includes(error.code)) throw error;
    console.warn("AeLocalizer 无法查询显存，使用 NCNN 内置分块", error.message);
  }
}

async function runVulkanModel(run, executable, args, operation, onFrame) {
  let vulkanFailure = false;
  const savedFrames = new Set();
  await run(executable, onFrame ? [...args, "-v"] : args, (line, stream) => {
    if (stream === "stderr" && /\b(?:vk[A-Z]\w*\s+failed|invalid gpu device)\b/.test(line)) vulkanFailure = true;
    // Tile percentages restart for each image. A "done" line follows a successful frame write.
    const saved = onFrame && !vulkanFailure && / -> (?:.*[\\/])?(frame-\d{8}\.png) done\s*$/i.exec(line);
    if (saved && !savedFrames.has(saved[1])) {
      savedFrames.add(saved[1]);
      // 多线程推理可能乱序完成。预览按文件序号配对，进度按已写完的总数计算。
      onFrame(savedFrames.size, Number(saved[1].slice(6, 14)) - 1);
    }
  }).catch(error => {
    if (!vulkanFailure || error.code !== "media_process_failed" || /disk full|no space left|磁盘空间不足/i.test(error.message)) throw error;
    throw failure("vulkan_processing_failed", operation + "失败，Vulkan 未能完成处理。" + error.message, 422);
  });
  // NCNN can exit successfully after losing the GPU and writing invalid frames.
  if (vulkanFailure) throw failure("vulkan_processing_failed", operation + "失败，Vulkan 未能完成处理。", 422);
}

function localEndpoint(config) {
  if (!config || typeof config.url !== "string" || typeof config.model !== "string" || !config.model) return undefined;
  try {
    const url = new URL(config.url);
    if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash) return undefined;
    return { url, model: config.model, apiKey: config.apiKey };
  } catch {
    return undefined;
  }
}

function chatRequest(endpoint, body, signal) {
  const encoded = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(failure("canceled", "任务已取消。"));
    const headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(encoded) };
    if (endpoint.apiKey) headers.Authorization = "Bearer " + endpoint.apiKey;
    // CEP can pass a browser URL to Node, where the two realms have different URL constructors.
    const { hostname, port, pathname } = endpoint.url;
    const request = http.request({
      hostname: hostname === "[::1]" ? "::1" : hostname, port, path: pathname, method: "POST", headers
    }, response => {
      let output = "";
      response.setEncoding("utf8");
      response.on("data", data => {
        output += data;
        if (output.length > 1024 * 1024) request.destroy(failure("translation_response", "本地模型返回的字幕过长。", 422));
      });
      response.once("error", reject);
      response.once("end", () => {
        if (response.statusCode !== 200) {
          reject(failure("translation_response", "本地字幕翻译服务返回状态 " + response.statusCode + "。", 503));
          return;
        }
        try {
          resolve(JSON.parse(output));
        } catch {
          reject(failure("translation_response", "本地模型返回的字幕数据无效。", 422));
        }
      });
    });
    const abort = () => request.destroy(failure("canceled", "任务已取消。"));
    signal?.addEventListener("abort", abort, { once: true });
    request.once("close", () => signal?.removeEventListener("abort", abort));
    request.once("error", error => reject(error.status ? error :
      failure("translation_unavailable", "无法连接本地字幕翻译服务。", 503)));
    request.setTimeout(180000, () => request.destroy(failure("translation_timeout", "本地字幕翻译超时。", 504)));
    request.end(encoded);
  });
}

function readLock(root, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, name), "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT") return;
    if (!(error instanceof SyntaxError)) throw error;
    console.warn("Invalid model inventory:", path.join(root, name), error.message);
  }
}

function runtimeFiles(root, manifest) {
  const files = readLock(root, path.relative(root, manifest))?.files;
  if (!files || !Object.keys(files).length) return undefined;
  const entries = Object.entries(files).map(([file, digest]) => [safeFile(root, file), digest]);
  return entries.every(([file, digest]) => file && /^[a-f0-9]{64}$/.test(digest)) ? entries : undefined;
}

function diagnoseTransitionsLock(root, hasLockFile, lock, isFile) {
  const weightDirExists = Boolean(fs.statSync(path.join(root, "upstream-transnetv2"), { throwIfNoEntry: false })?.isDirectory());
  const defaultWeightExists = isFile(path.join(root, "upstream-transnetv2", "transnetv2.onnx"));
  if (!hasLockFile) {
    if (defaultWeightExists) {
      return "检测到 TransNetV2 权重文件但缺少 models.transitions.lock.json 校验清单，已自动回退至内置规则转场检测。";
    }
    return undefined;
  }
  if (!lock) return "TransNetV2 模型清单（models.transitions.lock.json）JSON 损坏，已自动回退至内置规则转场检测。";
  if (lock.schemaVersion !== 1 || !lock.models || typeof lock.models !== "object" || !lock.models.transnetv2) {
    return "TransNetV2 模型清单结构无效，已自动回退至内置规则转场检测。";
  }
  const entry = lock.models.transnetv2;
  if (!entry.version || !entry.source || !entry.license || !entry.files || typeof entry.files !== "object") {
    return "TransNetV2 模型清单缺少必要元数据字段，已自动回退至内置规则转场检测。";
  }
  const executable = safeFile(root, entry.executable);
  const weight = safeFile(root, entry.weight);
  const files = new Map();
  let missingFiles = 0;
  for (const [file, digest] of Object.entries(entry.files)) {
    const full = safeFile(root, file);
    if (!full || typeof digest !== "string" || !/^[a-f0-9]{64}$/i.test(digest)) {
      return "TransNetV2 模型清单包含无效路径或 SHA-256 摘要格式，已自动回退至内置规则转场检测。";
    }
    files.set(full, digest.toLowerCase());
    if (!isFile(full)) missingFiles++;
  }
  if (!executable || !weight || !files.has(executable) || !files.has(weight)) {
    return "TransNetV2 模型清单缺少权重或推理运行库登记，已自动回退至内置规则转场检测。";
  }
  // 若仅安装了共享锁文件包（runtime-media-locks）而未安装可选 TransNetV2 权重目录，属于正常未安装状态，不报损坏。
  if (!weightDirExists && !isFile(weight)) {
    return undefined;
  }
  if (missingFiles > 0) {
    return `TransNetV2 模型或共享推理运行库缺少 ${missingFiles} 个文件，已自动回退至内置规则转场检测。`;
  }
  return "TransNetV2 模型清单校验未通过，已自动回退至内置规则转场检测。";
}

function createModels(root, translation, separationWorker, options = {}) {
  root = path.resolve(root);
  const searchRoots = [root];
  const seenRoots = new Set([process.platform === "win32" ? root.toLowerCase() : root]);
  for (const extra of Array.isArray(options.fallbackRoots) ? options.fallbackRoots : []) {
    if (typeof extra !== "string" || !extra.trim()) continue;
    const candidate = path.resolve(extra);
    const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (!seenRoots.has(key)) {
      seenRoots.add(key);
      searchRoots.push(candidate);
    }
  }
  const locksByRoot = searchRoots.map(dir => ({
    root: dir,
    lock: readLock(dir, "models.lock.json"),
    svfiLock: readLock(dir, "models.svfi.lock.json"),
    asrLock: readLock(dir, "models.asr.lock.json"),
    matteLock: readLock(dir, "models.matte.lock.json"),
    matteV2: readLock(dir, "models.matte-v2.lock.json"),
    transitionsLockExists: Boolean(fs.statSync(path.join(dir, "models.transitions.lock.json"), { throwIfNoEntry: false })?.isFile()),
    transitionsLock: readLock(dir, "models.transitions.lock.json"),
  }));
  const lockForKey = (bundle, key) => key === "qwen3Asr" ? bundle.asrLock : key === "mam2" ? bundle.matteLock :
    key === "transnetv2" ? (bundle.transitionsLock?.schemaVersion === 1 ? bundle.transitionsLock : undefined) :
    ["matanyone", "birefnetHr"].includes(key) ? (bundle.matteV2?.schemaVersion === 1 ? bundle.matteV2 : undefined) :
    ["pg104", "rife426", "cuganAnime2x", "cuganAnime4x"].includes(key) ? bundle.svfiLock : bundle.lock;
  const configured = {};
  const features = {};
  const verified = new Map();
  const isFile = modelFileLookup();
  let preferredAsr = false;
  let preferredMatte = false;
  for (const [key, [provider, reason]] of Object.entries(models)) {
    let entry;
    let matchedLock;
    let transitionsBrokenReason;
    for (const bundle of locksByRoot) {
      const modelLock = lockForKey(bundle, key);
      const found = lockedModel(bundle.root, key, modelLock?.models?.[key], isFile);
      if (!found && modelLock?.models?.[key] && ["matanyone", "birefnetHr"].includes(key)) {
        console.warn("抠图模型清单或文件不完整，已停用", key, bundle.root);
      }
      if (!found && key === "transnetv2" && !transitionsBrokenReason) {
        const issue = diagnoseTransitionsLock(bundle.root, bundle.transitionsLockExists, bundle.transitionsLock, isFile);
        if (issue) {
          transitionsBrokenReason = issue;
          console.warn("TransNetV2 模型清单或文件异常，已降级规则检测：", transitionsBrokenReason, bundle.root);
        }
      }
      if (found) {
        entry = found;
        matchedLock = modelLock;
        break;
      }
    }
    configured[key] = entry;
    features[key] = entry
      ? { available: true, provider, version: entry.version }
      : (key === "transnetv2" && transitionsBrokenReason
          ? { available: false, broken: true, reason: transitionsBrokenReason }
          : { available: false, reason });
    if (key === "qwen3Asr" && entry && matchedLock?.schemaVersion === 1 && matchedLock.preferred === "qwen3Asr") {
      preferredAsr = true;
    }
    if (key === "mam2" && entry && matchedLock?.schemaVersion === 1 && matchedLock.preferred === "mam2") {
      preferredMatte = true;
    }
  }
  for (const [key, backend] of [["separationCuda", "CUDA"], ["separationCpu", "CPU"]]) {
    let entry;
    for (const bundle of locksByRoot) {
      const separation = bundle.lock?.models?.separation;
      const source = key === "separationCuda"
        ? cudaSeparationLock(separation, bundle.svfiLock?.models?.pg104)
        : separation;
      let candidate = lockedModel(bundle.root, "separation", source, isFile);
      if (candidate?.runtimeManifest && !runtimeFiles(bundle.root, candidate.runtimeManifest)?.every(([file]) => isFile(file))) {
        candidate = undefined;
      }
      if (candidate) {
        entry = candidate;
        break;
      }
    }
    configured[key] = entry;
    features[key] = entry ? { available: true, provider: roformer, version: entry.version, backend } :
      { available: false, reason: "尚未配置 RoFormer " + backend + " 运行库和模型。" };
  }
  const preferredSeparation = [features.separationCuda, features.separationCpu].find(feature => feature.available);
  features.separation = preferredSeparation ? { available: true, provider: roformer, version: preferredSeparation.version } :
    { available: false, reason: "音频分离需要本地 RoFormer 模型及 CUDA 或 CPU 运行库。" };
  const preferQwen = preferredAsr && features.qwen3Asr.available;
  features.transcribe = preferQwen ? features.qwen3Asr : features.whisper;
  const fineMatteAvailable = preferredMatte && features.mam2.available && features.birefnet.available;
  features.matteTrack = features.sam2;
  features.matteSubject = features.birefnetHr.available ? features.birefnetHr : features.birefnet;
  const missingGuidance = { available: false, reason: "手动选区需要 MAM2 的 SAM2 引导模型和运行库。" };
  features.matteSubjectManual = features.mam2.available ? features.mam2 : missingGuidance;
  features.matteVideoFineManual = !features.mam2.available ? missingGuidance :
    features.matanyone.available ? features.matanyone : features.mam2;
  const useMatAnyone = features.matanyone.available && (features.birefnetHr.available || features.birefnet.available);
  features.matteVideoFine = useMatAnyone ? features.matanyone : fineMatteAvailable ? features.mam2 :
    { available: false, reason: "视频精细抠图需要 MatAnyone 或 MAM2 以及主体种子模型。" };
  const local = localEndpoint(translation || {
    url: process.env.AELOC_CEP_LLAMA_URL,
    model: process.env.AELOC_CEP_LLAMA_MODEL,
    apiKey: process.env.AELOC_CEP_LLAMA_API_KEY
  });
  let translationProvider;
  const subtitleTranslation = { available: Boolean(local), provider: "llama.cpp" };
  if (!local) subtitleTranslation.reason = "尚未配置本地字幕翻译模型。";
  features.subtitleTranslation = subtitleTranslation;

  function catalog(ffmpegInterpolationAvailable, capabilities = features) {
    const option = (id, label, tier, hardware, { available, reason, scales }, model) => ({
      id, label, tier, hardware, available, ...(reason ? { reason } : {}), ...(scales ? { scales } : {}),
      ...(model ? { model } : {})
    });
    const ffmpeg = ffmpegInterpolationAvailable ? { available: true } :
      { available: false, reason: "当前 FFmpeg 构建没有运动插帧滤镜。" };
    const generalScales = capabilities.esrganGeneral.available ? [2, 4] : [];
    const animeScales = capabilities.esrganAnime.available ? [2, 4] : [];
    const cuganScales = [2, 4].filter(scale => capabilities[`cuganAnime${scale}x`].available);
    const cuganReason = [...new Set([capabilities.cuganAnime2x.reason, capabilities.cuganAnime4x.reason])]
      .filter(Boolean).join(" ");
    const autoScales = [2, 4].filter(scale =>
      generalScales.includes(scale) || animeScales.includes(scale) || cuganScales.includes(scale));
    return {
      interpolation: [
        option("auto", "自动推荐", "auto", "优先高画质，异常自动回退",
          { available: Boolean(interpolationKeys("general").length || interpolationKeys("anime").length || ffmpeg.available) }),
        option("pg104", "GMFSS PG104 · Fortuna", "high", "CUDA 高配（动漫流畅）", features.pg104),
        option("rife426", "Practical-RIFE 4.26", "high", "CUDA / PyTorch 通用高画质", features.rife426),
        option("rife", "RIFE NCNN", "light", "Vulkan 轻量（低显存 / A卡适用）", features.rife),
        option("ffmpeg", "FFmpeg 运动插帧", "cpu", "纯 CPU · 零显存兼容", ffmpeg),
      ],
      upscale: [
        option("auto", "自动推荐", "auto", "通用用 Real-ESRGAN，动漫优先 Real-CUGAN",
          { available: autoScales.length > 0, scales: autoScales }),
        option("esrganGeneral", "Real-ESRGAN x4plus", "high", "Vulkan · 实拍/通用高清",
          { ...capabilities.esrganGeneral, scales: generalScales }),
        option("cuganAnime", "Real-CUGAN Pro/SE", "high", "Vulkan · 动漫锐利高精",
          { available: cuganScales.length > 0, reason: cuganReason, scales: cuganScales }),
        option("esrganAnime", "Real-ESRGAN AnimeVideo", "light", "Vulkan · 动漫轻量高速",
          { ...capabilities.esrganAnime, scales: animeScales }),
      ],
      transcribe: [
        option("auto", "自动推荐", "auto", "优先 Qwen3-ASR 逐词对齐", capabilities.transcribe),
        option("qwen3Asr:vulkan", "Qwen3-ASR-0.6B（Vulkan）", "high", "GPU 加速 · 字级对齐", capabilities.qwen3Asr),
        option("qwen3Asr:cpu", "Qwen3-ASR-0.6B（CPU）", "balanced", "纯 CPU · 字级对齐", capabilities.qwen3Asr),
        option("whisper", "whisper.cpp", "light", "轻量省显存 · 广泛兼容", capabilities.whisper),
      ],
      matte: [
        option("person", "MODNet · 轻量快速", "light", "CPU/低显存 · 人物视频/图片", features.modnet, "MODNet"),
        features.birefnetHr.available ?
          option("subject", "BiRefNet-HR", "high", "CUDA FP16 · 2048 图片抠图", capabilities.matteSubject, "BiRefNet-HR") :
        option("subject", fineMatteAvailable ? "MAM2 · 图片精细抠图" : "BiRefNet-matting", "high",
          fineMatteAvailable ? "CUDA BF16 精修 · 静态图片主体" : "高精度边缘 · 静态图片主体",
          capabilities.matteSubject, fineMatteAvailable ? "MAM2 / BiRefNet" : "BiRefNet"),
        option("track", "SAM 2.1 · 点选跟踪", "balanced", "CPU/内存 · 指定视频主体", features.sam2, "SAM 2.1"),
        useMatAnyone ?
          option("videoFine", "MatAnyone", "high", "CUDA · 视频记忆抠图", capabilities.matteVideoFine, "MatAnyone") :
        option("videoFine", "Matting Anything 2", "high", "CUDA BF16 高配 · 视频精细抠图", capabilities.matteVideoFine, "MAM2"),
      ],
      audioSeparate: [
        option("auto", "自动推荐", "auto", "优先 CUDA 加速，无 CUDA 运行库时自动切 CPU",
          capabilities.audioSeparate ?? features.separation),
        option("roformer:cuda", "Mel-Band RoFormer（CUDA）", "high", "NVIDIA CUDA FP32 · 高速分离",
          capabilities.audioSeparateCuda ?? features.separationCuda),
        option("roformer:cpu", "Mel-Band RoFormer（CPU）", "cpu", "纯 CPU 兼容 · 无需 CUDA（耗时较长）",
          capabilities.audioSeparateCpu ?? features.separationCpu),
      ],
    };
  }

  function setTranslationProvider(provider, available = true) {
    translationProvider = available && typeof provider === "function" ? provider : undefined;
    subtitleTranslation.available = Boolean(translationProvider || local);
    if (subtitleTranslation.available) delete subtitleTranslation.reason;
    else subtitleTranslation.reason = "尚未配置本地字幕翻译模型。";
  }

  async function verifyFiles(files, signal, concurrency) {
    async function verify([file, sha]) {
      if (signal?.aborted) throw failure("canceled", "任务已取消。");
      let stat;
      try {
        stat = await fs.promises.stat(file);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") {
          throw failure("model_integrity", "模型或运行库文件不完整。", 503);
        }
        throw error;
      }
      if (!stat.isFile()) throw failure("model_integrity", "模型或运行库文件不完整。", 503);
      const version = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, sha].join(":");
      if (verified.get(file) === version) return;
      await checkDigest(file, sha, signal, stat.size);
      verified.set(file, version);
    }
    const entries = Array.isArray(files) ? files : Array.from(files);
    for (let index = 0; index < entries.length; index += concurrency) {
      // Bound simultaneous reads and wait for the whole batch before propagating a failure.
      const results = await Promise.allSettled(entries.slice(index, index + concurrency).map(verify));
      const error = results.find(result => result.status === "rejected");
      if (error) throw error.reason;
    }
  }

  async function get(key, signal, concurrency = 8) {
    const entry = configured[key];
    if (!entry) throw failure("media_unavailable", features[key].reason, 503);
    await verifyFiles(entry.files, signal, concurrency);
    if (entry.runtimeManifest) {
      const files = runtimeFiles(entry.root, entry.runtimeManifest);
      if (!files) throw failure("model_integrity", "模型运行库校验清单无效。", 503);
      await verifyFiles(files, signal, concurrency);
    }
    return entry;
  }

  // 局部选区只读取透明 PNG，校验用到的 Python、NumPy 和 OpenCV 即可。
  async function contourRuntime(signal) {
    for (const { root, matteLock, matteV2 } of locksByRoot) {
      const image = path.join(root, "matte", "deps", "image");
      const executable = path.join(root, "svfi", "upstream-interpolation", "python", "python.exe");
      const inventory = path.join(root, "upstream-interpolation.inventory.json");
      const source = [matteLock?.models?.mam2, matteV2?.models?.matanyone, matteV2?.models?.birefnetHr]
        .find(entry => entry?.files?.["matte/deps/image/cv2/cv2.pyd"] &&
          entry.files["upstream-interpolation.inventory.json"] && entry.files["svfi/upstream-interpolation/python/python.exe"]);
      if (!source || !isFile(executable) || !isFile(path.join(image, "cv2", "cv2.pyd"))) continue;
      const libraries = Object.entries(source.files).filter(([name]) => name.startsWith("matte/deps/image/") ||
        name === "upstream-interpolation.inventory.json" || name === "svfi/upstream-interpolation/python/python.exe")
        .map(([name, hash]) => [safeFile(root, name), hash]);
      if (libraries.some(([file, hash]) => !file || !/^[a-f0-9]{64}$/i.test(hash)))
        throw failure("model_integrity", "图像运行库校验清单无效。", 503);
      await verifyFiles(libraries, signal, 8);
      const runtime = runtimeFiles(root, inventory);
      const deps = path.join(root, "svfi", "upstream-interpolation", "support");
      if (!runtime?.some(([file]) => file === path.join(deps, "numpy", "__init__.py")))
        throw failure("model_integrity", "缺少 NumPy 运行库清单。", 503);
      await verifyFiles(runtime.filter(([file]) => file.startsWith(path.dirname(executable) + path.sep) ||
        file.startsWith(path.join(deps, "numpy") + path.sep) || file.startsWith(path.join(deps, "numpy.libs") + path.sep)), signal, 8);
      return { executable, image };
    }
    throw failure("media_unavailable", "未找到本地抠图图像库，请安装完整抠图运行库或手动勾勒。", 503);
  }

  function interpolationKeys(profile, preferred = "auto") {
    if (preferred !== "auto") {
      return ["pg104", "rife426", "rife"].includes(preferred) && configured[preferred] ? [preferred] : [];
    }
    return [profile === "anime" ? "pg104" : "rife426", "rife"].filter(key => configured[key]);
  }

  async function interpolatePython(run, key, sequence, onFrame, signal) {
    const active = await get(key, signal);
    const runner = key === "pg104" ? "interpolate_fortuna.py" : "interpolate_rife.py";
    const weightDirectory = path.dirname(active.weight);
    const modelArgs = key === "pg104" ? ["--weights", weightDirectory, "--source", path.dirname(active.config)] :
      ["--weights", path.dirname(weightDirectory), ...(active.config ? ["--pillow", path.dirname(path.dirname(active.config))] : [])];
    let unavailable;
    let backend;
    try {
      await run(active.executable, ["-B", "-X", "utf8", path.join(__dirname, runner), ...sequence, ...modelArgs], (line, stream) => {
        const frames = stream === "stdout" && /^progress=(\d+)\/\d+$/.exec(line);
        if (frames) onFrame?.(Number(frames[1]));
        if (stream === "stderr" && line.startsWith("interpolation_fallback=")) console.warn(key, line);
        if (stream === "stderr" && line.startsWith("interpolation_unavailable=")) {
          unavailable = line.slice("interpolation_unavailable=".length);
        }
        if (stream === "stdout" && /^interpolation_backend=(cpu|cuda)$/.test(line)) backend = line.endsWith("cuda") ? "CUDA" : "CPU";
      });
    } catch (error) {
      if (!unavailable || error.code !== "media_process_failed" || signal?.aborted) throw error;
      const reason = key === "rife426" && {
        runtime_import: "Practical-RIFE 4.26 运行库无法加载。",
        memory: "Practical-RIFE 4.26 内存不足。",
        cuda_runtime: "Practical-RIFE 4.26 无法使用当前 CUDA 运行库。"
      }[unavailable];
      throw failure("interpolation_unavailable", reason || unavailable, 422);
    }
    return { ...features[key], backend };
  }

  async function interpolateSpans(run, directory, spans, onFrame, key = "pg104", signal) {
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    const manifest = path.join(directory, key + "-spans.json");
    await fs.promises.writeFile(manifest, JSON.stringify(spans.map(({
      input, output, count, inputCount, positions, sourceFrames, targetStart, sourceStart, stepNum, stepDen
    }) => ({
      input, output, count,
      ...(inputCount !== undefined ? { input_count: inputCount } : {}),
      ...(positions ? { positions, source_frames: sourceFrames } : {}),
      ...(targetStart !== undefined ? { target_start: targetStart } : {}),
      ...(sourceStart !== undefined ? { source_start: sourceStart } : {}),
      ...(stepNum !== undefined && stepDen !== undefined ? { step_num: stepNum, step_den: stepDen } : {})
    }))));
    return interpolatePython(run, key, ["--spans", manifest], onFrame, signal);
  }

  async function interpolate(run, input, output, count, onFrame, key = "rife", schedule, signal, size) {
    if (key !== "rife") {
      const args = ["--input", input, "--output", output, "--count", String(count)];
      if (key === "rife426" && schedule?.positions) {
        if (signal?.aborted) throw failure("canceled", "任务已取消。");
        const schedulePath = path.join(path.dirname(output), path.basename(output) + "-positions.json");
        await fs.promises.writeFile(schedulePath, JSON.stringify({
          positions: schedule.positions, source_frames: schedule.sourceFrames,
          ...(schedule.targetStart !== undefined ? { target_start: schedule.targetStart } : {}),
          ...(schedule.sourceStart !== undefined ? { source_start: schedule.sourceStart } : {}),
          ...(schedule.stepNum !== undefined && schedule.stepDen !== undefined ? { step_num: schedule.stepNum, step_den: schedule.stepDen } : {})
        }));
        args.push("--positions", schedulePath);
      }
      return interpolatePython(run, key, args, onFrame, signal);
    }
    const active = await get(key, signal);
    await runVulkanModel(run, active.executable, ["-i", input, "-o", output, "-n", String(count),
      "-m", path.dirname(active.weight), "-f", "frame-%08d.png", ...vulkanOptions(key, { ...size, frames: count })], "插帧", onFrame);
    return { ...features.rife, backend: "Vulkan" };
  }

  // The 20221029 directory runner maps frame i to i * inputCount / outputCount and clamps the tail.
  // Other builds may use endpoint-inclusive timing, so keep their explicit -s interface.
  const repairBatch = /^20221029(?:\/|$)/.test(configured.rife?.version)
    ? (run, input, output, count, signal, size) => interpolate(run, input, output, count, undefined, "rife", undefined, signal, size)
    : undefined;

  async function repair(run, before, after, output, time, signal) {
    const active = await get("rife", signal);
    await runVulkanModel(run, active.executable, ["-0", before, "-1", after, "-o", output, "-s", String(time),
      "-m", path.dirname(active.weight), "-j", "1:1:1"], "补帧");
  }

  function upscaleKey(imageModel, scale, preferred = "auto") {
    if (preferred === "esrganGeneral" || preferred === "esrganAnime") return preferred;
    const cugan = scale === 2 ? "cuganAnime2x" : "cuganAnime4x";
    if (preferred === "cuganAnime") return cugan;
    const order = imageModel === "anime" ? [cugan, "esrganAnime", "esrganGeneral"] :
      ["esrganGeneral", cugan, "esrganAnime"];
    return order.find(key => configured[key]) || (imageModel === "anime" ? "esrganAnime" : "esrganGeneral");
  }

  async function upscale(run, input, output, scale, imageModel, onFrame, preferred, signal, size) {
    const key = upscaleKey(imageModel, scale, preferred);
    const active = await get(key, signal);
    const tuning = vulkanOptions(key, { ...size, scale }, await vulkanMemory(run, size, signal));
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    if (key === "cuganAnime2x" || key === "cuganAnime4x") {
      await runVulkanModel(run, active.executable, ["-i", input, "-o", output, "-s", String(scale),
        "-m", path.dirname(active.weight), "-n", "-1", "-f", "png", ...tuning], "超分", onFrame);
      return features[key];
    }
    const general = key === "esrganGeneral";
    await runVulkanModel(run, active.executable, ["-i", input, "-o", output, "-s", String(general ? 4 : scale),
      "-m", path.dirname(active.weight), "-n", general ? "realesrgan-x4plus" : "realesr-animevideov3", "-f", "png", ...tuning],
    "超分", onFrame);
    return features[key];
  }

  function modelProgress(progress, onWritten) {
    return (line, stream) => {
      const fraction = /^progress=(\d+)\/(\d+)$/.exec(line);
      if (!fraction) return;
      const done = Number(fraction[1]), total = Number(fraction[2]);
      if (stream === "stdout" && done > 0) onWritten?.(done, total);
      progress(done / total);
    };
  }

  function mattePostFlags(post) {
    if (!post) return [];
    const flags = [];
    if (post.decontaminate === false) flags.push("--no-decontaminate");
    if (typeof post.edgeShift === "number" && Number.isFinite(post.edgeShift) && post.edgeShift !== 0) {
      flags.push("--edge-shift", String(post.edgeShift));
    }
    if (typeof post.feather === "number" && Number.isFinite(post.feather) && post.feather > 0) {
      flags.push("--feather", String(post.feather));
    }
    return flags;
  }

  async function matte(run, input, output, mode, progress, signal, post, onWritten) {
    const key = mode === "person" ? "modnet" : "birefnet";
    const active = await get(key, signal);
    const flags = mattePostFlags(post);
    const shared = configured.mam2;
    if (key === "modnet" && shared) {
      // The lightweight ONNX interpreter lacks OpenCV. Verify the shared
      // package before adding it to this worker's import path.
      const dir = path.join(shared.root, "matte", "deps", "image");
      const prefix = dir + path.sep;
      if (shared.files.has(path.join(dir, "cv2", "__init__.py")) && shared.files.has(path.join(dir, "cv2", "cv2.pyd"))) {
        await verifyFiles([...shared.files].filter(([file]) => file.startsWith(prefix)), signal, 8);
        flags.push("--opencv-path", dir);
      }
    }
    await run(active.executable, ["-B", path.join(__dirname, "matte_onnx.py"), key, active.weight, input, output,
      ...flags], modelProgress(progress, onWritten));
  }

  function promptFramePayload(entry) {
    const payload = { frame_index: entry.frameIndex ?? 0 };
    if (Array.isArray(entry.box) && entry.box.length === 4) payload.box = entry.box;
    if (Array.isArray(entry.points) && entry.points.length) {
      payload.points = entry.points.map(pt => [pt.x, pt.y]);
      payload.labels = entry.points.map(pt => pt.label);
    } else if (typeof entry.x === "number" && typeof entry.y === "number") {
      payload.points = [[entry.x, entry.y]];
      payload.labels = [1];
    }
    return payload;
  }

  function promptPayload(prompt) {
    if (Array.isArray(prompt?.frames) && prompt.frames.length) {
      return { frames: prompt.frames.map(promptFramePayload) };
    }
    return promptFramePayload(prompt);
  }

  async function previewMatte(worker, mode, file, stamp, prompt, signal) {
    const key = mode === "track" ? "sam2" : "mam2";
    const entry = configured[key];
    if (!entry) throw failure("media_unavailable", features[key].reason, 503);
    const args = ["-B", "-X", "utf8", path.join(__dirname, "matte_preview.py"), key, entry.weight];
    if (key === "mam2") args.push(entry.config);
    let result;
    // A running predictor already holds the verified weights. Recheck the lock before every fresh launch.
    const info = await worker.run(entry.executable, args, { file, stamp, prompt: prompt && promptFramePayload(prompt) },
      (line, stream) => {
        if (stream === "stdout" && line.startsWith("matte_preview=")) result = JSON.parse(line.slice(14));
      }, signal, () => get(key, signal, 12));
    if (!result || (prompt && !result.overlay)) throw failure("matte_preview_missing", "未收到单帧遮罩，请重试。", 422);
    return { ...result, reused: info.reused };
  }

  async function track(run, input, output, prompt, progress, signal, post) {
    const active = await get("sam2", signal);
    const postFlags = mattePostFlags(post);
    const legacySingle = typeof prompt?.x === "number" && typeof prompt?.y === "number" &&
      !prompt.box && !prompt.points?.length && !prompt.frameIndex && !prompt.frames?.length && !postFlags.length;
    if (legacySingle) {
      await run(active.executable, ["-B", "-X", "utf8", path.join(__dirname, "track_subject.py"), active.weight, input, output,
        String(prompt.x), String(prompt.y)], modelProgress(progress));
      return { matteModel: { ...features.sam2, backend: "CPU" } };
    }
    const tempDir = await fs.promises.mkdtemp(path.join(path.dirname(output), "sam2-prompt-"));
    try {
      const promptPath = path.join(tempDir, "prompt.json");
      await fs.promises.writeFile(promptPath, JSON.stringify(promptPayload(prompt)), "utf8");
      await run(active.executable, ["-B", "-X", "utf8", path.join(__dirname, "track_subject.py"), active.weight, input, output,
        "--prompt-json", promptPath, ...postFlags], modelProgress(progress));
      return { matteModel: { ...features.sam2, backend: "CPU · 手动选区" } };
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  }

  async function *liteSeeds(run, input, temp, signal, stop = "all") {
    const lite = await get("birefnet", signal);
    const names = (await fs.promises.readdir(input)).filter(name => /^frame-\d{8}\.png$/i.test(name)).sort();
    const n = names.length;
    const candidates = [...new Set([0, 1, 2, 3, Math.floor(n / 4), Math.floor(n / 2), Math.floor(3 * n / 4), n - 1])]
      .filter(i => i >= 0 && i < n);
    if (!candidates.length) return;
    const dst = path.join(temp, "alpha");
    await fs.promises.mkdir(dst);

    const runSingle = async frameIdx => {
      const src = path.join(temp, "seed-" + frameIdx);
      await fs.promises.mkdir(src);
      await linkOrCopyFile(path.join(input, names[frameIdx]), path.join(src, names[frameIdx]));
      let pixels, peak = 0;
      await run(lite.executable, ["-B", path.join(__dirname, "matte_onnx.py"), "birefnet", lite.weight, src, dst, "--seed-only"],
        line => {
          const match = /^seed_pixels=(\d+)\s+seed_peak=(\d+)$/.exec(line);
          if (match) { pixels = Number(match[1]); peak = Number(match[2]); }
        });
      return { frameIdx, pixels, peak };
    };

    const first = await runSingle(candidates[0]);
    if (first.pixels !== 0 || first.peak >= 38) {
      yield { frameIdx: first.frameIdx, pixels: first.pixels, alphaPath: path.join(dst, names[first.frameIdx]) };
    }

    const rest = candidates.slice(1);
    if (!rest.length) return;
    if (rest.length === 1) {
      const next = await runSingle(rest[0]);
      if (next.pixels !== 0 || next.peak >= 38) {
        yield { frameIdx: next.frameIdx, pixels: next.pixels, alphaPath: path.join(dst, names[next.frameIdx]) };
      }
      return;
    }

    const results = [];
    let currentIdx;
    await run(lite.executable, ["-B", path.join(__dirname, "matte_onnx.py"), "birefnet", lite.weight, input, dst,
      "--seed-candidates", rest.join(","), "--seed-stop", stop],
      line => {
        const cand = /^seed_candidate=(\d+)$/.exec(line);
        if (cand) { currentIdx = Number(cand[1]); return; }
        const match = /^seed_pixels=(\d+)\s+seed_peak=(\d+)$/.exec(line);
        if (match) {
          const frameIdx = currentIdx ?? rest[results.length];
          currentIdx = undefined;
          if (frameIdx !== undefined) results.push({ frameIdx, pixels: Number(match[1]), peak: Number(match[2]) });
        }
      });
    for (const item of results) {
      // A fade-in can have no pixels above 50% opacity. MAM2 can still use its box.
      if (item.pixels !== 0 || item.peak >= 38) {
        yield { frameIdx: item.frameIdx, pixels: item.pixels, alphaPath: path.join(dst, names[item.frameIdx]) };
      }
    }
  }

  async function clearMatteOutputs(output) {
    for (const name of await fs.promises.readdir(output)) {
      if (/^frame-\d{8}\.png$/i.test(name)) await fs.promises.unlink(path.join(output, name));
    }
  }

  async function runV2(run, input, output, key, onSeed, onFrames, signal, prompt, post) {
    const active = await get(key, signal);
    const video = key === "matanyone";
    const flags = [active.config, input, output, ...mattePostFlags(post)];
    const temp = await fs.promises.mkdtemp(path.join(path.dirname(output), "matte-v2-"));
    let unavailable, matteSeed, anchor, resolution, selectedResolution, seedSelectMeta;
    const shotMetas = [];
    try {
      if (video) flags.push("--video-weight", active.weight);
      if (prompt) {
        const sam = await get("mam2", signal);
        const file = path.join(temp, "prompt.json");
        await fs.promises.writeFile(file, JSON.stringify(promptPayload(prompt)));
        flags.push("--sam-weight", sam.weight, "--prompt-json", file);
      } else if (!video || configured.birefnetHr) {
        const hr = video ? await get("birefnetHr", signal) : active;
        flags.push("--hr-weight", hr.weight);
        if (video && Number.isSafeInteger(post?.anchorFrame) && post.anchorFrame >= 0) {
          flags.push("--anchor-frame", String(post.anchorFrame));
        }
      } else {
        for await (const seed of liteSeeds(run, input, temp, signal, "pixels")) {
          if (seed.pixels === 0) continue;
          flags.push("--seed-alpha", seed.alphaPath, "--frame-index", String(seed.frameIdx));
          break;
        }
        if (!flags.includes("--seed-alpha")) throw failure("matte_backend_unavailable", "未找到可用的主体遮罩。", 422);
      }
      await run(active.executable, ["-B", "-X", "utf8", path.join(__dirname, "track_subject_matanyone.py"), ...flags],
        (line, stream) => {
          if (stream === "stderr") {
            const code = /^matte_backend_unavailable=(runtime|cuda|memory|seed)(?::|$)/.exec(line);
            if (code) unavailable = code[1];
            return;
          }
          const mask = /^matte_seed=([a-f0-9]{64}) (\d+)$/.exec(line);
          if (mask) {
            matteSeed = { sha256: mask[1], pixels: Number(mask[2]), threshold: 0.5 };
            onSeed(features[key].provider);
          }
          const position = /^matte_anchor=(\d+)$/.exec(line);
          if (position) anchor = Number(position[1]);
          const selectedSize = /^matte_hr_selected=(\d+)$/.exec(line);
          if (selectedSize) selectedResolution = Number(selectedSize[1]);
          const size = /^matte_hr=(\d+)/.exec(line);
          if (size) resolution = Number(size[1]);
          const selInfo = /^matte_seed_select=(.+)$/.exec(line);
          if (selInfo) seedSelectMeta = selInfo[1].trim();
          const shotMeta = /^matte_shot_meta=(.+)$/.exec(line);
          if (shotMeta) shotMetas.push(shotMeta[1].trim());
          const frames = /^progress=(\d+)\/(\d+)$/.exec(line);
          if (frames) onFrames({ done: Number(frames[1]), total: Number(frames[2]) });
        });
      const effectiveResolution = selectedResolution ?? resolution;
      if (video ? !matteSeed || anchor === undefined : !effectiveResolution) {
        throw failure("matte_backend", "未收到抠图模型的种子或分辨率回执。", 422);
      }
      const seed = prompt ? "SAM2 手动选区" : effectiveResolution ? "BiRefNet-HR " + effectiveResolution : "BiRefNet";
      const backend = video ? "CUDA · " + seed + " · 第 " + (anchor + (post?.previewStartFrame ?? 0) + 1) + " 帧" :
        "CUDA FP16 · " + effectiveResolution;
      return {
        matteModel: { ...features[key], backend },
        ...(matteSeed ? {
          matteSeed: {
            ...matteSeed,
            ...(seedSelectMeta ? { selectMeta: seedSelectMeta } : {}),
            ...(shotMetas.length ? { shots: shotMetas } : {}),
            ...(anchor !== undefined ? { anchorFrame: anchor + (post?.previewStartFrame ?? 0) } : {})
          }
        } : {})
      };
    } catch (error) {
      await clearMatteOutputs(output);
      if (!unavailable || error.code === "canceled" || signal?.aborted) throw error;
      const reason = { cuda: "CUDA 不可用", memory: "显存不足", runtime: "运行库加载失败", seed: "主体遮罩为空" };
      throw failure("matte_backend_unavailable", features[key].provider + " " + reason[unavailable] + "。", 422);
    } finally {
      await fs.promises.rm(temp, { recursive: true, force: true });
    }
  }

  async function matteVideoFine(run, input, output, onSeed, onFrames, signal, prompt, post, preferred = "auto") {
    if (!["auto", "mam2", "matanyone"].includes(preferred)) throw failure("invalid_options", "视频抠图模型无效。");
    if (prompt && !features.mam2.available) throw failure("media_unavailable", missingGuidance.reason, 503);
    if (preferred === "matanyone" || (preferred === "auto" && (prompt ? features.matanyone.available : useMatAnyone))) {
      try {
        return await runV2(run, input, output, "matanyone", onSeed, onFrames, signal, prompt, post);
      } catch (error) {
        if (preferred !== "auto" || (!prompt && !fineMatteAvailable) || error.code !== "matte_backend_unavailable" || signal?.aborted) throw error;
        console.warn(error.message, "切换至 MAM2。");
        const result = await runMam2Fine(run, input, output, onSeed, onFrames, signal, prompt, post);
        return { ...result, matteFallback: error.message };
      }
    }
    return runMam2Fine(run, input, output, onSeed, onFrames, signal, prompt, post);
  }

  async function runMam2Fine(run, input, output, onSeed, onFrames, signal, prompt, post) {
    const active = await get("mam2", signal);
    const seed = await fs.promises.mkdtemp(path.join(path.dirname(output), "matte-seed-"));
    const postFlags = mattePostFlags(post);
    const unavailableMessages = { runtime: "MAM2 运行库无法加载。", cuda: "视频精细抠图需要支持 BF16 的 CUDA 显卡。",
      memory: "视频精细抠图的显存不足。", seed: "未检测到可用的主体遮罩，可切换「点选 / 笔刷」直接框选或点选主体。" };
    let unavailable;
    let matteSeed;

    const runMam2 = async args => {
      unavailable = undefined;
      matteSeed = undefined;
      await run(active.executable, ["-B", "-X", "utf8", path.join(__dirname, "track_subject_mam2.py"), ...args], (line, stream) => {
        if (stream === "stderr") {
          const match = /^matte_backend_unavailable=(runtime|cuda|memory|seed)(?::|$)/.exec(line);
          if (match) unavailable = match[1];
          return;
        }
        const frames = /^progress=(\d+)\/(\d+)$/.exec(line);
        if (frames) onFrames({ done: Number(frames[1]), total: Number(frames[2]) });
        const mask = /^matte_seed=([a-f0-9]{64}) (\d+)$/.exec(line);
        if (mask) matteSeed = { sha256: mask[1], pixels: Number(mask[2]), threshold: 0.5 };
      });
    };

    try {
      if (prompt) {
        const promptPath = path.join(seed, "prompt.json");
        await fs.promises.writeFile(promptPath, JSON.stringify(promptPayload(prompt)), "utf8");
        onSeed(features.mam2.provider);
        await runMam2([active.weight, active.matteWeight, active.config, input, output, "-", "--prompt-json", promptPath, ...postFlags]);
        const multiCount = Array.isArray(prompt.frames) ? prompt.frames.length : 1;
        return { matteModel: { ...features.mam2, backend: multiCount > 1 ? `CUDA · ${multiCount} 帧联合选区` : "CUDA · 手动选区" } };
      }

      let started = false;
      for await (const chosen of liteSeeds(run, input, seed, signal)) {
        if (!started) onSeed(features.mam2.provider);
        started = true;
        const mam2Args = [active.weight, active.matteWeight, active.config, input, output, chosen.alphaPath];
        if (chosen.frameIdx > 0) mam2Args.push("--frame-index", String(chosen.frameIdx));
        if (postFlags.length) mam2Args.push(...postFlags);
        try {
          await runMam2(mam2Args);
          const backend = chosen.frameIdx > 0
            ? `CUDA · BiRefNet 第 ${chosen.frameIdx + 1} 帧遮罩`
            : "CUDA · BiRefNet 首帧遮罩";
          return { matteModel: { ...features.mam2, backend }, matteSeed };
        } catch (error) {
          if (unavailable !== "seed" || error.code === "canceled" || signal?.aborted) throw error;
          unavailable = undefined;
          await clearMatteOutputs(output);
        }
      }
      throw failure("matte_backend_unavailable", unavailableMessages.seed, 422);
    } catch (error) {
      await clearMatteOutputs(output);
      if (unavailable && error.code !== "canceled" && !signal?.aborted) {
        throw failure("matte_backend_unavailable", unavailableMessages[unavailable], 422);
      }
      throw error;
    } finally {
      await fs.promises.rm(seed, { recursive: true, force: true });
    }
  }

  async function matteImageFine(run, input, output, prompt, progress, signal, post, preferred = "auto") {
    if (!["auto", "birefnetHr", "birefnet", "modnet", "mam2", "matanyone"].includes(preferred)) {
      throw failure("invalid_options", "图片抠图模型无效。");
    }
    if (prompt && !["auto", "mam2", "matanyone"].includes(preferred)) {
      throw failure("invalid_options", "手动选区需要 MAM2 或 MatAnyone。");
    }
    if (prompt && !features.mam2.available) throw failure("media_unavailable", missingGuidance.reason, 503);
    if (preferred === "matanyone" || preferred === "birefnetHr" || (preferred === "auto" && configured.birefnetHr && !prompt)) {
      try {
        return await runV2(run, input, output, preferred === "auto" ? "birefnetHr" : preferred,
          () => {}, counts => progress(counts.done / counts.total), signal, prompt, post);
      } catch (error) {
        if (preferred !== "auto" || error.code !== "matte_backend_unavailable" || signal?.aborted ||
            (!configured.birefnet && !configured.modnet)) throw error;
        console.warn(error.message, "切换至兼容图片抠图。");
        const fallback = configured.birefnet ? "birefnet" : "modnet";
        const result = await matteImageFine(run, input, output, prompt, progress, signal, post, fallback);
        return { ...result, matteFallback: error.message };
      }
    }
    if (preferred === "modnet" || preferred === "birefnet") {
      await matte(run, input, output, preferred === "modnet" ? "person" : "subject", progress, signal, post);
      return { matteModel: features[preferred] };
    }
    if (preferred === "mam2" || fineMatteAvailable || (prompt && configured.mam2)) {
      try {
        const result = await runMam2Fine(run, input, output, () => progress(0.35),
          counts => progress(0.35 + 0.65 * counts.done / Math.max(1, counts.total)), signal, prompt, post);
        return {
          ...result,
          matteModel: {
            ...features.mam2,
            backend: prompt ? "CUDA · 图片精细手动选区" : "CUDA · 图片精细抠图"
          }
        };
      } catch (error) {
        if (error.code === "canceled" || signal?.aborted) throw error;
        if (preferred !== "auto" || error.code !== "matte_backend_unavailable" || (prompt && !features.sam2.available)) throw error;
        console.warn(error.message, "切换至兼容图片抠图。");
        if (prompt && features.sam2.available) {
          const fallbackTrack = await track(run, input, output, prompt, progress, signal, post);
          return { ...fallbackTrack, matteFallback: error.message };
        }
        await matte(run, input, output, "subject", progress, signal, post);
        return { matteModel: { ...features.birefnet, backend: "CPU · 兼容回退" }, matteFallback: error.message };
      }
    }
    const fallback = configured.birefnet ? "birefnet" : "modnet";
    return matteImageFine(run, input, output, undefined, progress, signal, post, fallback);
  }

  async function separate(run, input, output, onStart, onProgress, signal, preferredModel = "auto") {
    const key = preferredModel === "auto"
      ? configured.separationCuda ? "separationCuda" : "separationCpu"
      : separationKeys.get(preferredModel);
    if (!key) throw failure("invalid_options", "音频分离模型无效。");
    if (!features.separation.available && preferredModel === "auto") {
      throw failure("media_unavailable", features.separation.reason, 503);
    }
    const backend = key === "separationCuda" ? "CUDA" : "CPU";
    const device = backend.toLowerCase();
    const started = Date.now();
    const paths = { vocals: path.join(output, "vocals.wav"), background: path.join(output, "background.wav") };
    let unsupported;
    let detail;
    let metrics;
    try {
      const active = await get(key, signal, 12);
      const validationSeconds = (Date.now() - started) / 1000;
      const args = ["-B", "-X", "utf8", path.join(__dirname, "separate_audio.py"), "--device", device, active.weight, active.config];
      const onLine = (line, stream) => {
        if (stream === "stderr") {
          const match = /^separation_(cuda|cpu)_unavailable=(runtime|device|memory)$/.exec(line);
          if (match?.[1] === device) unsupported = match[2];
          return;
        }
        const counts = /^progress=(\d+)\/(\d+)$/.exec(line);
        if (counts) {
          onProgress({ done: Number(counts[1]), total: Number(counts[2]) });
        } else if (line.startsWith("separation_model=") || line.startsWith("separation_metrics=")) {
          try {
            const message = JSON.parse(line.slice(line.indexOf("=") + 1));
            if (line.startsWith("separation_metrics=")) metrics = message;
            else if (message?.backend === backend) {
              detail = { ...message, provider: roformer };
              onStart(detail);
            }
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
      };
      const worker = separationWorker
        ? await separationWorker.run(active.executable, [...args, "--worker"], { input, output }, onLine, signal)
        : await run(active.executable, [...args, input, output], onLine);
      if (!detail) throw failure("separation_backend", "无法确认音频分离使用的 " + backend + " 后端。", 422);
      return { ...paths, separationModel: { ...detail, ...metrics, ...worker, validationSeconds } };
    } catch (error) {
      await separationWorker?.release();
      await Promise.all(Object.values(paths).map(file => fs.promises.rm(file, { force: true })));
      if (error.code === "canceled" || signal?.aborted) throw error;
      if (unsupported) {
        const message = {
          runtime: "无法加载音频分离的 " + backend + " 运行库。",
          device: backend === "CUDA" ? "未检测到可用于音频分离的 NVIDIA CUDA 显卡。" : "无法启用音频分离的 CPU 后端。",
          memory: backend === "CUDA" ? "音频分离的显存不足。" : "音频分离的内存不足。",
        }[unsupported];
        error = failure("separation_" + device + "_unavailable", message, 422);
      }
      if (preferredModel === "auto" && key === "separationCuda" && configured.separationCpu &&
          error.code === "separation_cuda_unavailable") {
        return separate(run, input, output, onStart, onProgress, signal, "roformer:cpu");
      }
      throw error;
    }
  }

  async function transcribeAligned(run, input, prefix, language, duration, progress, signal, preferredBackend) {
    if (!preferredBackend && !preferQwen) return undefined;
    if (!qwenLanguages.has(language)) {
      if (preferredBackend) throw failure("invalid_language", "所选 Qwen3-ASR 模型不支持该识别语言。");
      return undefined;
    }
    const active = await get("qwen3Asr", signal);
    const transcriptPath = prefix + ".txt";
    const wordPath = prefix + ".words.json";
    const args = ["--task", "asr", "--mode", "offline", "--family", "qwen3_asr", "--model", active.weight,
      "--audio", input, "--text-out", transcriptPath, "--words-out", wordPath,
      "--session-option", "qwen3_asr.forced_aligner_path=" + active.config,
      // The portable distribution does not include the external Silero model used by auto+word timestamps.
      "--audio-chunk-mode", "fixed", "--request-option", "preserve_punctuation=true",
      "--request-option", "trim_chunk_overlap=true", "--request-option", "clamp_timestamps_to_audio=true"];
    if (language !== "auto") args.push("--language", language);
    const backends = preferredBackend ? [preferredBackend] : ["vulkan", "cpu"];
    for (const backend of backends) {
      try {
        progress(0.25);
        await run(active.executable, [...args, "--backend", backend]);
      } catch (error) {
        if (error.code !== "media_process_failed" || preferredBackend || (backend === "cpu" && !features.whisper.available)) throw error;
        await fs.promises.rm(transcriptPath, { force: true });
        await fs.promises.rm(wordPath, { force: true });
        continue;
      }
      const transcript = await fs.promises.readFile(transcriptPath, "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
        throw failure("subtitle_output_missing", "Qwen3 语音识别未返回原文文件。", 422);
      });
      const words = await fs.promises.readFile(wordPath, "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
        // audio.cpp omits the word file when the alignment contains zero entries.
        return "[]";
      });
      const captions = alignedCues(transcript, words, duration);
      progress(0.95);
      return { captions, recognitionModel: { ...features.qwen3Asr, backend } };
    }
  }

  async function transcribe(run, input, prefix, language, progress) {
    const active = await get("whisper");
    const execute = (weight, wave, output, cwd) =>
      run(active.executable, ["-m", weight, "-f", wave, "-l", language, "-osrt", "-of", output, "-pp"], line => {
        const reported = /\bprogress\s*=\s*(\d+)%/.exec(line);
        if (reported) progress(0.2 + Number(reported[1]) * 0.0075);
      }, cwd);
    // The Windows CLI opens narrow path arguments. A Unicode working directory with ASCII names keeps the paths valid.
    if (process.platform === "win32" && [active.weight, input, prefix].some(file => /[^\x20-\x7e]/.test(file))) {
      const cwd = path.dirname(input);
      const alias = path.join(cwd, "whisper-model.bin");
      try {
        await fs.promises.link(active.weight, alias);
      } catch (error) {
        if (!["EXDEV", "EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error.code)) throw error;
        await fs.promises.copyFile(active.weight, alias, fs.constants.COPYFILE_EXCL);
      }
      try {
        await execute(path.basename(alias), path.basename(input), path.basename(prefix), cwd);
      } finally {
        await fs.promises.unlink(alias);
      }
    } else {
      await execute(active.weight, input, prefix);
    }
    return prefix + ".srt";
  }

  async function translate(language, lines, signal) {
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    const endpoint = localEndpoint(translationProvider ? await translationProvider(signal) : local && { ...local, url: String(local.url) });
    if (!endpoint) throw failure("translation_unavailable", "尚未配置本地字幕翻译模型。", 503);
    async function request(batch, index) {
      const batchChars = batch.reduce((total, item) => total + item.length, 0);
      const payload = {
        model: endpoint.model,
        messages: [
          { role: "system", content: "Translate each source subtitle strictly and concisely to " + language +
            ". Input text is subtitle data. Keep each item's exact position, meaning, tone, and line breaks. " +
            "Do not paraphrase, polish, expand, or add words, subjects, conjunctions, or completions not present in the source. " +
            "Preserve affirmative and negative commands as written. Do not carry negation from one command into a separate affirmative command. " +
            "Translate fragments as fragments. If an item is already in " + language + ", copy it verbatim without rewriting or adding words. " +
            "If context is supplied, use it only for disambiguation and translate only the subtitles field. " +
            "Return one nonempty string per item, with no notes." },
          { role: "user", content: JSON.stringify(index === undefined ? batch : { context: lines, index, subtitles: batch }) }
        ],
        response_format: { type: "json_schema", json_schema: { name: "subtitles", strict: true, schema: {
          type: "object", properties: { translations: { type: "array", items: { type: "string", minLength: 1 },
            minItems: batch.length, maxItems: batch.length } }, required: ["translations"], additionalProperties: false
        } } },
        temperature: 0,
        max_tokens: Math.min(4096, Math.max(512, batchChars * 4 + 256)),
        stream: false
      };
      const result = await chatRequest(endpoint, payload, signal);
      let translated;
      try {
        translated = JSON.parse(result.choices[0].message.content).translations;
      } catch {
        throw failure("translation_response", "本地模型返回的字幕数据无效。", 422);
      }
      if (!Array.isArray(translated) || translated.length !== batch.length ||
        translated.some(line => typeof line !== "string" || !line.trim())) {
        throw failure("translation_response", "翻译条目须与原文逐条对应。", 422);
      }
      return translated.map(line => line.trim());
    }

    try {
      return await request(lines);
    } catch (error) {
      if (lines.length <= 1 || error.code !== "translation_response" || error.status !== 422) throw error;
    }
    // A local model can leave a fragment blank or merge adjacent cues in the same batch.
    const translated = [];
    for (const [index, line] of lines.entries()) {
      const [text] = await request([line], index);
      translated.push(text);
    }
    return translated;
  }

  async function prepareTransNetV2(signal) {
    const active = await get("transnetv2", signal, 12);
    return {
      executable: active.executable,
      weight: active.weight,
      scriptPath: path.join(__dirname, "detect_transitions_onnx.py"),
      provider: features.transnetv2.provider,
      version: active.version
    };
  }

  return { features, catalog, setTranslationProvider, interpolationKeys, interpolate, interpolateSpans, repair, repairBatch, upscaleKey, upscale, matte,
    matteImageFine, matteVideoFine, previewMatte, contourRuntime, track, separate,
    transcribe, transcribeAligned, translate, prepareTransNetV2 };
}

module.exports = { createModels, vulkanOptions, linkOrCopyFile };
