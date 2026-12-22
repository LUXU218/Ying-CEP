"use strict";

const childProcess = require("child_process");
const fs = require("fs").promises;
const path = require("path");
const installPaths = require("./install-paths.cjs");

const pathKey = process.platform === "win32" ? value => value.toLowerCase() : value => value;
const OPEN_TARGETS = new Map([
  ["dataRoot", "dataRoot"], ["models", "modelsRoot"], ["mediaModels", "mediaModelsRoot"],
  ["workspace", "workspaceRoot"], ["mediaCache", "mediaCacheRoot"],
]);
const mediaMounts = new Map([["asr", "语音识别"], ["matte", "抠图"], ["matte-v2", "精细抠图"], ["svfi", "补帧与超分"]]);

function error(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status, committed: false });
}

function protectedCacheEntries(state, workspace) {
  const keep = new Set();
  const previews = pathKey(path.join(workspace, "previews")) + path.sep;
  function retain(file) {
    if (typeof file !== "string" || !path.isAbsolute(file)) return;
    // 媒体任务按整个目录清理，引用文件的各级父目录也必须保留。
    for (let key = pathKey(path.resolve(file)); !keep.has(key); key = path.dirname(key)) keep.add(key);
  }
  for (const file of state.paths || []) retain(file);
  for (const row of Object.values(state.metadata || {})) {
    retain(row?.presetImagePath);
    retain(row?.presetVideoPath);
    retain(row?.samplePath);
    retain(row?.backgroundPath);
  }
  // 旧预设媒体与转码混放。索引暂缺时仍保留可识别的参考图和动效。
  return file => {
    const key = pathKey(file);
    return keep.has(key) || (key.startsWith(previews) &&
      /^preset-[^\\/]*\.(?:png|mp4|webm)$/i.test(key.slice(previews.length)));
  };
}

async function directoryUsage(target, { excludeNames = [], maxEntries = 120_000, isProtected, roots, onFile } = {}) {
  const usage = { bytes: 0, truncated: false };
  if (isProtected) usage.protectedBytes = 0;
  if (!target) return usage;
  const excluded = new Set(excludeNames.map(pathKey));
  const pending = [];
  let remaining = Math.max(0, Math.floor(maxEntries));

  async function measure(file) {
    try {
      // lstat 不跨过指向用户目录的符号链接或联接点。
      const stat = await fs.lstat(file);
      if (stat.isFile()) {
        if (isProtected?.(file)) usage.protectedBytes += stat.size;
        else {
          usage.bytes += stat.size;
          onFile?.(file, stat.size);
        }
        return;
      }
      if (!stat.isDirectory() || (usage.truncated && !remaining) || (file !== target && roots?.has(pathKey(file)))) return;
      let names = await fs.readdir(file);
      if (file === target && excluded.size) names = names.filter(name => !excluded.has(pathKey(name)));
      if (names.length > remaining) {
        usage.truncated = true;
        names.length = remaining;
      }
      remaining -= names.length;
      if (names.length) pending.push({ file, names });
    } catch (failure) {
      if (failure.code === "ENOENT" || failure.code === "ENOTDIR") return;
      if (!failure.syscall) throw failure;
      console.warn("AeLocalizer storage measurement incomplete", file, failure.message);
      usage.truncated = true;
    }
  }

  // 大目录只暂存文件名，按每批的实际需要拼接完整路径。
  await measure(target);
  while (pending.length) {
    const batch = [];
    while (pending.length && batch.length < 16) {
      const { file, names } = pending[pending.length - 1];
      batch.push(measure(path.join(file, names.pop())));
      if (!names.length) pending.pop();
    }
    await Promise.all(batch);
  }
  return usage;
}

async function existingDirectoryOrAncestor(target) {
  let current = path.resolve(target);
  while (true) {
    try {
      if ((await fs.stat(current)).isDirectory()) return current;
    } catch (failure) {
      if (failure.code !== "ENOENT" && failure.code !== "ENOTDIR") throw failure;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

async function diskInfo(target) {
  const mount = path.parse(target).root;
  try {
    const current = await existingDirectoryOrAncestor(target);
    if (!current) return null;
    if (fs.statfs) {
      const { bsize, bavail, blocks } = await fs.statfs(current);
      return { mount, freeBytes: Math.max(0, bavail * bsize), totalBytes: Math.max(0, blocks * bsize) };
    }
  } catch (failure) {
    console.warn("AeLocalizer disk space unavailable", mount, failure.message);
  }
  return { mount, freeBytes: null, totalBytes: null };
}

function summarizePacks(features, modelAvailable) {
  const ready = (...keys) => keys.some(key => features?.[key]?.available);
  const pack = (id, name, detail) => ({
    id, name, available: Boolean(detail), detail: detail || "未下载，可在模型管理器按需安装",
  });
  return [
    pack("asr", "AI 语音转字幕", ready("qwen3Asr") ? "Qwen3-ASR 已就绪" : ready("whisper") && "Whisper 兼容模式"),
    pack("translate", "AI 离线字幕翻译", (modelAvailable || ready("subtitleTranslation")) && "Qwen3-4B 本地模型已就绪"),
    pack("separation", "AI 人声与伴奏分离", ready("audioSeparateCuda") ? "RoFormer CUDA 极速模式" :
      ready("audioSeparateCpu") ? "RoFormer CPU 模式" : ready("audioSeparate") && "人声与伴奏分离已就绪"),
    pack("matte", "AI 视频/图片抠图", ready("matteVideoFine", "matteVideoFineManual") ?
      (ready("matanyone") ? "含 MatAnyone 视频精细抠图" : "含 MAM2 视频精细抠图") :
      ready("mattePerson", "matteSubject", "matteSubjectManual", "matteTrack") && "基础抠图已就绪"),
    pack("enhance", "AI 超分与高帧率补帧", ready("pg104", "rife426") ? "含 CUDA 高画质补帧" :
      ready("upscaleGeneral", "upscaleGeneral2x", "upscaleAnime", "upscaleAnime2x", "cuganAnime", "rife") &&
      "Vulkan 轻量超分/补帧已就绪"),
  ];
}

function resolveStoragePaths(options = {}) {
  const { cepRoot, explicitDataRoot, configFile, env } = options;
  const resolved = installPaths.resolveInstallPaths({ cepRoot, dataRoot: explicitDataRoot, configFile, env });
  const paths = { dataRoot: resolved.dataRoot };
  const sources = { ...resolved.sources };
  for (const key of Object.keys(sources)) {
    paths[key] = options[key] ? path.resolve(options[key]) : resolved[key];
    if (paths[key] && (!resolved[key] || path.relative(paths[key], resolved[key]))) sources[key] = "arg";
  }
  return { resolved, paths, sources };
}

async function externalModels(root, roots) {
  const result = [];
  if (!root) return result;
  for (const [id, label] of mediaMounts) {
    const folder = path.join(root, id);
    try {
      if (!(await fs.lstat(folder)).isSymbolicLink()) continue;
      const location = await fs.realpath(folder);
      // 单列外接运行库，避免将目标盘容量归到入口所在盘或重复统计嵌套目录。
      if (!/^[a-z]:[\\]/i.test(location) || Array.from(roots.keys()).some(base =>
        pathKey(location) === base || pathKey(location).startsWith(base + path.sep))) continue;
      if (result.some(item => pathKey(item.path) === pathKey(location))) continue;
      const { bytes, truncated } = await directoryUsage(location, { roots });
      result.push({ id, label, path: location, bytes, truncated });
    } catch (failure) {
      if (failure.code !== "ENOENT" && failure.code !== "ENOTDIR") console.warn("AeLocalizer external models", folder, failure.message);
    }
  }
  return result;
}

async function getStorageInfo(options = {}) {
  const { resolved, paths, sources } = resolveStoragePaths(options);
  const { workspaceRoot, mediaCacheRoot, modelsRoot, mediaModelsRoot } = paths;
  const state = await fs.readFile(path.join(workspaceRoot, "workspace.json"), "utf8").catch(failure => {
    if (failure.code !== "ENOENT") throw failure;
    return "{}";
  });
  const isProtected = protectedCacheEntries(JSON.parse(state), workspaceRoot);
  const caches = {
    mediaJobs: path.join(mediaCacheRoot, "jobs"),
    previews: path.join(workspaceRoot, "previews"),
    thumbnails: path.join(workspaceRoot, "thumbnails"),
    renders: path.join(workspaceRoot, "renders"),
  };
  // 自定义模型目录可能重合或嵌套。每个根只扫一次，父目录不再计入子目录的占用。
  const roots = new Map();
  const usage = { cacheBytes: 0, truncated: false };
  const dirs = { workspaceData: workspaceRoot, llmModels: modelsRoot, mediaModels: mediaModelsRoot, ...caches };
  for (const [name, dir] of Object.entries(dirs)) {
    usage[name + "Bytes"] = 0;
    if (dir && !roots.has(pathKey(dir))) roots.set(pathKey(dir), { name, dir });
  }
  const jobBytes = new Map();
  function jobFile(file, size) {
    const id = path.relative(caches.mediaJobs, file).split(path.sep)[0];
    jobBytes.set(id, (jobBytes.get(id) || 0) + size);
  }
  let renderWarning;
  const [disk, renders, linked, ...sizes] = await Promise.all([
    diskInfo(paths.dataRoot),
    options.workspace?.inspectRenders(isProtected).catch(failure => {
      console.warn("AeLocalizer render inventory", failure.message);
      renderWarning = "部分渲染文件暂时无法核对，已保留。" + failure.message;
      return [];
    }) ?? [],
    externalModels(mediaModelsRoot, roots),
    ...Array.from(roots.values(), async ({ name, dir }) => ({
      name, ...await directoryUsage(dir, { roots, isProtected: caches[name] && isProtected,
        onFile: name === "mediaJobs" ? jobFile : undefined }),
    })),
  ]);
  for (const { name, bytes, protectedBytes, truncated } of sizes) {
    usage[name + "Bytes"] += bytes;
    usage.truncated ||= truncated;
    if (caches[name]) {
      usage.cacheBytes += bytes;
      usage.workspaceDataBytes += protectedBytes;
    }
  }
  usage.modelsBytes = usage.llmModelsBytes + usage.mediaModelsBytes;
  usage.totalBytes = usage.modelsBytes + usage.cacheBytes + usage.workspaceDataBytes;
  const ids = Array.from(jobBytes.keys()).filter(id => /^[0-9a-f]{32}$/.test(id));
  const details = new Map();
  let jobWarning;
  if (ids.length && options.media) {
    try {
      const rows = await options.media.inspectCacheJobs(ids, isProtected);
      for (const row of rows) details.set(row.id, row);
    } catch (failure) {
      console.warn("AeLocalizer job inventory", failure.message);
      jobWarning = "无法确认媒体任务的用途，已将任务计入保留项。请刷新后重试。";
    }
  }
  const jobs = Array.from(jobBytes, ([id, size]) => ({ id, size, reason: "unknown", ...details.get(id) }));
  jobs.sort((a, b) => b.size - a.size);
  const byReason = (rows, reason) => rows.reduce((n, row) => row.reason === reason ? n + row.size : n, 0);
  const temporaryBytes = usage.previewsBytes + usage.thumbnailsBytes + byReason(jobs, "temporary") + byReason(renders, "temporary");
  const legacyBytes = byReason(renders, "legacy");
  const retainedBytes = Math.max(0, usage.cacheBytes - temporaryBytes - legacyBytes);
  const { configFile, configExists, configValid, configError } = resolved;
  const manager = installPaths.findInstallerExecutable(options, resolved);
  return {
    configFile, configExists, configValid, ...(configError && { configError }),
    paths, sources, usage, disk,
    breakdown: { temporaryBytes, legacyBytes, retainedBytes, renders, jobs, linked, renderWarning, jobWarning },
    packs: summarizePacks(options.mediaFeatures, options.modelAvailable),
    manager: manager ? { available: true, path: manager } : { available: false },
  };
}

async function clearStorageCache({ workspace, media }) {
  let jobs = {}, files = {};
  // 任务清理仍在工作区锁内执行，使用同一份预设引用列表。
  async function clearJobs(isProtected) {
    if (media?.clearCache) jobs = await media.clearCache(isProtected);
  }
  if (workspace?.clearCaches) files = await workspace.clearCaches(clearJobs);
  else await clearJobs();
  return {
    freedBytes: (files.freedBytes || 0) + (jobs.freedBytes || 0),
    removedFiles: files.removedFiles || 0, skippedFiles: files.skippedFiles || 0,
    removedJobs: jobs.removedJobs || 0, preservedOutputJobs: jobs.preservedOutputJobs || 0,
    skippedActiveJobs: jobs.skippedActiveJobs || 0, skippedJobs: jobs.skippedJobs || 0,
  };
}

function launch(spawn, executable, args, code, message, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, stdio: "ignore", detached: true });
    child.once("spawn", resolve);
    child.once("error", cause => reject(Object.assign(error(code, message, 503), { cause })));
    child.unref?.();
  });
}

async function openStorageDirectory(targetKey, paths, spawn = childProcess.spawn) {
  const field = OPEN_TARGETS.get(targetKey);
  let target = field && paths[field];
  if (typeof targetKey === "string" && !field) {
    if (["previews", "thumbnails", "renders"].includes(targetKey)) target = path.join(paths.workspaceRoot, targetKey);
    else if (/^render:ae-[a-z0-9]{6}$/i.test(targetKey)) target = path.join(paths.workspaceRoot, "renders", targetKey.slice(7));
    else if (/^job:[a-f0-9]{32}$/.test(targetKey)) target = path.join(paths.mediaCacheRoot, "jobs", targetKey.slice(4));
    else if (targetKey === "jobs") target = path.join(paths.mediaCacheRoot, "jobs");
    else if (targetKey.startsWith("mount:") && mediaMounts.has(targetKey.slice(6)))
      target = await fs.realpath(path.join(paths.mediaModelsRoot, targetKey.slice(6)));
  }
  if (!field && !target) throw error("invalid_storage_target", "不支持打开此存储目录。");
  if (!target) throw error("storage_path_missing", "尚未配置该存储目录。", 404);
  const directory = await existingDirectoryOrAncestor(target);
  if (!directory) throw error("directory_missing", "找不到该目录或其所在磁盘。", 404);
  if (process.platform !== "win32") throw error("open_dir_unavailable", "仅 Windows 支持打开资源管理器。", 503);
  const explorer = path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");
  await launch(spawn, explorer, [directory], "open_dir_failed", "无法打开资源管理器。");
  return { opened: true, path: directory };
}

async function launchInstallerManager({ cepRoot, configFile, env = process.env, spawn = childProcess.spawn, args = ["--manage"] } = {}) {
  const executable = installPaths.findInstallerExecutable({ cepRoot, configFile, env });
  if (!executable) throw error("manager_missing", "未找到 AeLocalizerSetup.exe 安装与模型管理器，请从开始菜单或下载目录手动打开。", 404);
  if (process.platform !== "win32") throw error("manager_unavailable", "仅 Windows 支持启动安装与模型管理器。", 503);
  await launch(spawn, executable, Array.isArray(args) ? args : ["--manage"],
    "manager_launch_failed", "无法启动 AeLocalizerSetup.exe。", path.dirname(executable));
  return { launched: true, path: executable };
}

module.exports = {
  protectedCacheEntries, directoryUsage, resolveStoragePaths, getStorageInfo,
  clearStorageCache, openStorageDirectory, launchInstallerManager,
};
