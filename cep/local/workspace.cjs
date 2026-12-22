"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const childProcess = require("child_process");
const { isDeepStrictEqual, TextDecoder } = require("util");
const { runCopyWorker, snapshotExportDirectory, copyProgress, unsupportedCopyBatch } = require("./copy-worker.cjs");
const installPaths = require("./install-paths.cjs");
const { protectedCacheEntries } = require("./storage.cjs");
const { common: ffmpegOptions, inputOptions } = require("../media/ffmpeg.cjs");
const { curated, discoverTutorials, fetchTutorialMetadata, parseTutorialCover, resolveTutorial, resolveDouyinPlayer, tutorialView } =
  require("./tutorials.cjs");

const extensions = {
  video: ["mp4", "mov", "m4v", "mxf", "avi", "mkv", "webm", "mpg", "mpeg", "mts", "m2ts", "wmv"],
  audio: ["wav", "mp3", "m4a", "aac", "flac", "ogg", "opus", "aiff", "aif"],
  image: ["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff", "exr", "psd"],
  preset: ["ffx", "aelocpreset"]
};
const knownExtensions = new Map(Object.entries(extensions).flatMap(([kind, names]) =>
  names.map(name => ["." + name, kind])));
const assetKinds = Object.keys(extensions);
const folderCategories = ["all", ...assetKinds];
const routes = {
  "/library": ["GET"], "/library/root": ["POST"], "/library/add": ["POST"], "/library/save": ["POST"],
  "/library/folders/add": ["POST"], "/library/folders/remove": ["POST"],
  "/library/presets/save": ["POST"], "/library/presets/read": ["POST"], "/library/presets/export": ["POST"],
  "/library/update": ["POST"], "/library/preview": ["POST"], "/library/thumbnail": ["POST"],
  "/library/render-preset-preview": ["POST"], "/library/save-preset-image": ["POST"],
  "/library/effects": ["POST"], "/library/preview-source": ["POST"],
  "/library/save-folder": ["POST"], "/library/reveal": ["POST"],
  "/tutorials": ["GET"], "/tutorials/add": ["POST"], "/tutorials/update": ["POST"], "/tutorials/player": ["POST"],
  "/tutorials/discover": ["POST"],
  "/tutorials/metadata": ["POST"], "/tutorials/remove": ["POST"], "/workspace/paths": ["POST"],
  "/workspace/paths/release": ["POST"], "/workspace/preset-frame": ["POST"], "/workspace/export": ["POST"],
  "/workspace/ui-state": ["GET", "POST"],
  "/workspace/timer-lease": ["POST"], "/workspace/timer-checkpoint": ["POST"], "/workspace/timer-control": ["POST"],
  "/snippets": ["GET"], "/snippets/save": ["POST"], "/snippets/remove": ["POST"]
};

const error = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const notCommitted = failure => Object.assign(failure, { committed: false });
const reject = (...args) => notCommitted(error(...args));
const randomToken = (bytes = 16) => crypto.randomBytes(bytes).toString("hex");
const normalize = value => process.platform === "win32" ? value.toLowerCase() : value;
const hash = value => crypto.createHash("sha256").update(value, "utf8").digest("hex");
const presetPreviewLimit = 2_000_000;
const presetImageLimit = 4_000_000;
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;
const presetSizeLimit = 2 * 1024 * 1024;
const presetExtension = ".aelocpreset";
const detachablePages = new Set(["localization", "media", "curve", "library", "tutorials", "tools", "clock"]);
const uiStateObjectLimits = { appearance: 16_384, clockPrefs: 16_384, projectTime: 65_536 };
const uiStateFields = ["appearance", "detachedPages", "clockPrefs", "projectTime"];
const workspaceWrites = new Map();
const pendingStaleLockTokens = new Map();
const pendingStaleLockTokensByDirectoryId = new Map();
const cleanupRetryLimit = 8;
const sharedConflict = failure => failure.code === "EBUSY" || failure.code === "EPERM";
const lockConflict = failure => failure.code === "EACCES" || sharedConflict(failure);
const cleanupConflict = failure => (failure.cause ?? failure).code === "EIO" || lockConflict(failure.cause ?? failure);
const deferredCleanups = new Set();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const validId = value => typeof value === "string" && value.length <= 128 && value.trim().length > 0;
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
const stamp = value => Number.isSafeInteger(value) && value >= 0;
const receiptWindow = 64;
const timerQueueLimit = 32;
const cursorRotation = Number.MAX_SAFE_INTEGER - 1000;
const expiredReceipt = data => syncConflict("receipt_expired", "该同步请求回执已过期，请同步最新状态。", data);
const syncConflict = (code, message, data) => Object.assign(reject(code, message, 409), { data });

function parseUiReceiptQuery(query) {
  const invalid = () => reject("invalid_query", "回执核对只接受一个有效的原请求 ID。");
  const separator = query.indexOf("=");
  if (separator < 0 || /[&?\uD800-\uDFFF]/u.test(query)) throw invalid();
  // Decode each side strictly, preserving literal '+' and any '=' inside the ID.
  try {
    const requestId = decodeURIComponent(query.slice(separator + 1));
    if (decodeURIComponent(query.slice(0, separator)) === "receipt" && validId(requestId)) return requestId;
  } catch (failure) { if (!(failure instanceof URIError)) throw failure; }
  throw invalid();
}

const epochMismatch = current => syncConflict("workspace_epoch_mismatch", "工作区代号已变更，请先同步最新快照。", current);

function appendReceipt(receipts, receipt) {
  const recent = receipts.slice(1 - receiptWindow);
  recent.push(receipt);
  let excess = jsonBytes(recent) - 2 * 1024 * 1024;
  // Count each evicted JSON object and its separator only once.
  while (excess > 0) excess -= jsonBytes(recent.shift()) + 1;
  return recent;
}

const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative);
};

function assertPath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw reject("absolute_path_required", "请选择实际存在的本地文件或目录。");
  return value;
}

async function fileInfo(value) {
  try {
    const file = await fs.promises.realpath(assertPath(value));
    return assetFileInfo(file, await fs.promises.stat(file));
  } catch (failure) {
    if (missingPath(failure)) throw error("file_missing", "找不到此文件。", 404);
    throw failure;
  }
}

function assetFileInfo(file, info) {
  const kind = knownExtensions.get(path.extname(file).toLowerCase());
  if (!info.isFile() || !kind) throw error("unsupported_asset", "请选择视频、音频、图片或图层预设。");
  return { id: hash(normalize(file)), path: file, name: path.basename(file), kind, size: info.size, modified: info.mtimeMs };
}

async function selectedDirectory(value) {
  const target = assertPath(value);
  let directory;
  try {
    directory = await fs.promises.realpath(target);
  } catch (failure) {
    if (failure?.code === "ENOENT" || failure?.code === "ENOTDIR") {
      throw error("directory_missing", "找不到此目录。", 404);
    }
    throw error("directory_unreadable", `无法访问此目录（${failure?.code || failure?.message || "IO 错误"}）。`, 403);
  }
  const info = await fs.promises.stat(directory);
  if (!info.isDirectory()) throw error("directory_missing", "找不到此目录。", 404);
  return directory;
}

const directoryKey = directory => normalize(path.resolve(directory));
const foldAscii = value => value.replace(/[A-Z]/g, char => char.toLowerCase());
const foldDrive = value => value.replace(/^[A-Z](?=:)/, foldAscii);
function hasNonAsciiCasedChars(segment) {
  const rest = segment.replace(/[A-Za-z]/g, "");
  return rest !== rest.toLowerCase() || rest !== rest.toUpperCase();
}
const workspaceDirectoryUnavailable = cause => Object.assign(
  reject("workspace_directory_unavailable", "工作区目录或所在磁盘不可用。", 503), { cause });
const serviceDraining = () => reject("service_draining", "本机服务正在关闭。", 503);
const sessionConflict = message => reject("session_file_conflict", message, 503);

function raceWithDrain(promise, drainSignal) {
  if (!drainSignal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(serviceDraining());
    const finish = settle => value => {
      drainSignal.removeEventListener("abort", abort);
      if (drainSignal.aborted) abort();
      else settle(value);
    };
    // Always observe late rejections, including when the signal was already aborted.
    Promise.resolve(promise).then(finish(resolve), finish(reject));
    if (drainSignal.aborted) abort();
    else drainSignal.addEventListener("abort", abort, { once: true });
  });
}

const resolveWorkspaceRoot = ({ cepRoot, dataRoot } = {}) => installPaths.resolveWorkspaceRoot({ cepRoot, dataRoot });

function unnamespaceWindowsPath(file) {
  if (process.platform !== "win32") return file;
  return file.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\(?=[A-Z]:\\)/i, "");
}

function existingWorkspaceRealpath(root) {
  try { return foldDrive(unnamespaceWindowsPath(fs.realpathSync.native(root))); }
  catch { return undefined; }
}

function probeDirectoryCaseSensitivity(directory) {
  try {
    // Only alternate spellings of a regular child can prove a case-insensitive lookup.
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    const witness = entries.find(entry => /[A-Za-z]/.test(entry.name) && (entry.isDirectory() || entry.isFile()));
    if (witness) {
      const alternate = witness.name.replace(/[A-Za-z]/g, char => char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase());
      if (entries.some(entry => entry.name === alternate)) return true;
      const actual = fs.realpathSync.native(path.join(directory, alternate));
      if (foldDrive(unnamespaceWindowsPath(actual)) === foldDrive(path.join(directory, witness.name))) return false;
    }
  } catch (error) {
    // The alternate name can be absent on case-sensitive volumes.
    if (!missingPath(error)) console.warn("AeLocalizer directory probe failed, querying volume attributes", error.code);
  }
  // Query empty or non-listable directories without creating a probe on disk.
  if (!process.env.SystemRoot) return undefined;
  const fsutil = path.join(process.env.SystemRoot, "System32", "fsutil.exe");
  const result = childProcess.spawnSync(fsutil, ["file", "queryCaseSensitiveInfo", directory],
    { windowsHide: true, timeout: 1000, maxBuffer: 4096 });
  if (result.status !== 0 || !result.stdout) return undefined;
  const output = result.stdout.toString("utf8").trim();
  const english = /^Case sensitive attribute on directory [^\r\n]+ is (enabled|disabled)\.$/.exec(output);
  if (english) return english[1] === "enabled";
  const chinese = /^已(启用|禁用)目录 [^\r\n]+ 的区分大小写属性。$/;
  let match = chinese.exec(output);
  if (!match) {
    // A CEP Node build without GBK support must also fail closed.
    try { match = chinese.exec(new TextDecoder("gbk").decode(result.stdout).trim()); }
    catch { return undefined; }
  }
  return match ? match[1] === "启用" : undefined;
}

function isDirectoryCaseSensitive(directory, cache) {
  const key = foldDrive(directory);
  if (!cache.has(key)) cache.set(key, probeDirectoryCaseSensitivity(directory));
  return cache.get(key);
}

const directoryEntryKey = directory =>
  process.platform === "win32" && probeDirectoryCaseSensitivity(directory) === false ? foldAscii : name => name;

const bigintStats = { bigint: true };
const directoryIdentity = stat => stat.isDirectory() && stat.ino ? `${stat.dev}:${stat.ino}` : undefined;

const missingPath = failure => failure.code === "ENOENT" || failure.code === "ENOTDIR";
const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino && a.isSymbolicLink() === b.isSymbolicLink() &&
  a.isDirectory() === b.isDirectory() && a.isFile() === b.isFile();

function resolveWorkspacePath(root, isDraining, { allowFile, withDirectoryId, requireExisting, verifyIdentity } = {}) {
  const checkDraining = () => { if (isDraining()) throw serviceDraining(); };
  const missing = [];
  let current = path.resolve(unnamespaceWindowsPath(root)), entry;
  // Missing components inherit the closest existing ancestor. Never create the path during election.
  while (!entry) {
    checkDraining();
    try { entry = fs.lstatSync(current, verifyIdentity ? bigintStats : undefined); }
    catch (cause) {
      checkDraining();
      const parent = path.dirname(current);
      if (requireExisting || cause.code !== "ENOENT" || parent === current) throw workspaceDirectoryUnavailable(cause);
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
  checkDraining();
  const isLink = entry.isSymbolicLink();
  const drift = () => sessionConflict("会话存储目录在解析期间已变更。");
  let target, physical, stat;
  function verifyEntry() {
    const actual = fs.lstatSync(current, bigintStats);
    if (!sameEntry(actual, entry) || (isLink &&
        (actual.birthtimeNs !== entry.birthtimeNs || actual.mtimeNs !== entry.mtimeNs))) throw drift();
  }
  function verifyTarget() {
    if (target?.ino && !sameEntry(fs.statSync(current, bigintStats), target)) throw drift();
  }
  try {
    // A junction can be replaced even when both links resolve to the same target.
    if (verifyIdentity) target = isLink ? fs.statSync(current, bigintStats) : entry;
    physical = unnamespaceWindowsPath(fs.realpathSync.native(current));
    stat = verifyIdentity ? fs.lstatSync(physical, bigintStats) : isLink ? fs.statSync(physical) : entry;
    if (verifyIdentity) {
      if (target.ino && !sameEntry(stat, target)) throw drift();
      if (isLink || physical !== current) verifyTarget();
      verifyEntry();
    }
  } catch (cause) {
    checkDraining();
    if (cause.code === "session_file_conflict") throw cause;
    // A stable dangling link or I/O failure alone does not prove identity drift.
    if (verifyIdentity) for (const verify of [verifyEntry, verifyTarget]) {
      try { verify(); }
      catch (failure) {
        if (failure.code === "session_file_conflict") throw failure;
        if (missingPath(failure)) throw drift();
      }
    }
    throw workspaceDirectoryUnavailable(cause);
  }
  checkDraining();
  if (!stat.isDirectory() && !(allowFile && !missing.length && stat.isFile())) throw workspaceDirectoryUnavailable();
  const id = withDirectoryId ? directoryIdentity(stat) : undefined;
  return { physical, missing, directoryId: missing.length ? undefined : id,
    existingAncestor: withDirectoryId && missing.length ? { root: physical, directoryId: id } : undefined };
}

function resolvePhysicalWorkspaceRoot(root, isDraining = () => false) {
  const { physical, missing } = resolveWorkspacePath(root, isDraining);
  return path.join(physical, ...missing);
}

const dos83Name = /^[A-Za-z0-9!#$%&'()@^_`{}~\-]{1,8}(?:\.[A-Za-z0-9!#$%&'()@^_`{}~\-]{1,3})?$/;
function workspaceElectionKey(physical, missing, isDraining, caseCache) {
  const volume = path.parse(physical).root;
  const existing = physical.slice(volume.length).split(path.sep).filter(Boolean);
  let parent = volume, key = foldDrive(volume), caseSensitive;
  for (const [index, segment] of [...existing, ...missing].entries()) {
    if (isDraining()) throw serviceDraining();
    // Missing descendants share the last existing parent's rule.
    const hasAsciiLetters = /[A-Za-z]/.test(segment);
    if (index === existing.length || (index < existing.length && hasAsciiLetters)) {
      caseSensitive = isDirectoryCaseSensitive(parent, caseCache);
    }
    if (isDraining()) throw serviceDraining();
    if (index >= existing.length) {
      const ambiguous = reason => reject("workspace_directory_unavailable",
        `工作区路径段「${segment}」${reason}，无法安全确定会话身份。请先创建该目录，再连接本机服务。`, 503);
      if (/[. ]$/.test(segment) || (/~\d+/.test(segment) && dos83Name.test(segment))) {
        throw ambiguous("可能是 Windows 短名称或含尾部点号、空格");
      }
      if (caseSensitive !== true && hasNonAsciiCasedChars(segment)) throw ambiguous("含非 ASCII 大小写字符");
    }
    if (caseSensitive === undefined && hasAsciiLetters) throw workspaceDirectoryUnavailable();
    key = path.join(key, caseSensitive === false ? foldAscii(segment) : segment);
    parent = path.join(parent, segment);
  }
  return key;
}

function resolveWorkspaceIdentity(root, isDraining = () => false, caseCache = new Map(), options = {}) {
  const { physical, missing, directoryId, existingAncestor } =
    resolveWorkspacePath(root, isDraining, { ...options, verifyIdentity: true });
  const identity = { root: path.join(physical, ...missing) };
  if (process.platform !== "win32") identity.key = identity.root;
  else if (options.forElection === false) {
    // Standalone comparison preserves the ancestor's native spelling.
    const fold = missing.length > 0 && isDirectoryCaseSensitive(physical, caseCache) === false;
    if (isDraining()) throw serviceDraining();
    identity.key = path.join(foldDrive(physical), ...(fold ? missing.map(foldAscii) : missing));
  } else identity.key = workspaceElectionKey(physical, missing, isDraining, caseCache);
  return options.withDirectoryId ? { ...identity, directoryId, existingAncestor } : identity;
}

const workspacePathKey = (root, isDraining) => resolveWorkspaceIdentity(root, isDraining).key;

function libraryFolderLists(state) {
  return Object.fromEntries(folderCategories.map(category => {
    const configured = state.folderLists?.[category];
    const directories = Array.isArray(configured) ? [...configured] : [];
    directories.push(state.directories?.[category]);
    if (category === "all") directories.push(state.directory);
    const unique = new Map();
    for (const directory of directories) {
      if (typeof directory !== "string" || !directory.trim()) continue;
      const key = directoryKey(directory);
      if (!unique.has(key)) unique.set(key, directory);
    }
    return [category, [...unique.values()]];
  }));
}

function libraryDirectories(folderLists) {
  return Object.fromEntries(assetKinds.map(kind => [kind, folderLists[kind][0] ?? folderLists.all[0] ?? null]));
}

// Readers share one immutable snapshot. A fresh parse always gets a fresh membership index.
const libraryIndex = new WeakMap();
function assetInLibrary(state, { kind, path }) {
  let index = libraryIndex.get(state);
  if (!index) {
    index = { folders: libraryFolderLists(state) };
    libraryIndex.set(state, index);
  }
  const file = normalize(path), contains = root => within(normalize(root), file);
  if (index.folders[kind].some(contains) || index.folders.all.some(contains)) return true;
  index.paths ??= new Set(state.paths.map(normalize));
  return index.paths.has(file);
}

function withAssetMetadata(row, metadata) {
  const preset = row.kind === "preset";
  return {
    tags: [], favorite: false, ...metadata, ...row,
    presetVideoPath: preset && typeof metadata?.presetVideoPath === "string" ? metadata.presetVideoPath : null,
    presetImagePath: preset && typeof metadata?.presetImagePath === "string" && metadata.presetImagePath.trim()
      ? metadata.presetImagePath : null,
  };
}

function safeName(name, maxChars, maxBytes) {
  // Slice before splitting into code points so very long names allocate only the usable prefix.
  const chars = Array.from(name.slice(0, maxChars * 2)).slice(0, maxChars);
  if (maxBytes) {
    let bytes = Buffer.byteLength(chars.join(""));
    while (bytes > maxBytes) bytes -= Buffer.byteLength(chars.pop());
  }
  const safe = chars.join("").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/^[. ]+|[. ]+$/g, "");
  return deviceName.test(safe) ? "_" + safe : safe;
}

function presetName(name) {
  if (typeof name !== "string" || !name.trim()) throw reject("preset_name_required", "请输入预设名称。");
  const safe = safeName(name.trim().replace(/\.aelocpreset$/i, ""), 100);
  if (!safe) throw reject("preset_name_required", "请输入有效的预设名称。");
  return safe;
}

function clipFolderName(name) {
  // Reserve space for the collision suffix, sequence number and extension on Windows.
  const safe = typeof name === "string" ? safeName(name.trim().replace(/^[. ]+/, ""), 80, 224) : "";
  if (!safe) throw error("folder_name_required", "请输入有效的片段文件夹名称。");
  return safe;
}

const isPresetObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

function isPlainJsonObject(value) {
  if (!isPresetObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validUiStateObject(value, limit) {
  if (value === null) return true;
  if (!isPlainJsonObject(value)) return false;
  try { return jsonBytes(value) <= limit; }
  catch { return false; }
}

function normalizeUiState(saved) {
  const { workspaceEpoch, revision } = saved ?? {};
  const ui = { workspaceEpoch: validId(workspaceEpoch) ? workspaceEpoch : undefined,
    revision: stamp(revision) ? revision : 0, fieldVersions: {}, fieldCommitTokens: {} };
  for (const field of uiStateFields) {
    const version = saved?.fieldVersions?.[field], token = saved?.fieldCommitTokens?.[field];
    ui.fieldVersions[field] = stamp(version) ? version : 0;
    if (validId(token)) ui.fieldCommitTokens[field] = token;
    const value = saved?.[field];
    if (field === "detachedPages") {
      ui[field] = Array.isArray(value) ? [...new Set(value.filter(page => detachablePages.has(page)))] : [];
    } else ui[field] = validUiStateObject(value, uiStateObjectLimits[field]) ? value : null;
  }
  return ui;
}

const nonemptyDirectory = failure => failure.code === "ENOTEMPTY" || failure.code === "EEXIST";
function bestEffortRemove(remove) {
  try { remove(); }
  catch (failure) {
    if (failure.code !== "ENOENT" && !nonemptyDirectory(failure)) console.warn("AeLocalizer workspace cleanup failed", failure.message);
  }
}

// Windows readers can transiently deny a rename or removal. Surface permanent errors immediately.
async function retryFile(operation, retries, backoff, retryable = sharedConflict) {
  for (let attempt = 0;; attempt++) {
    try { return await operation(); }
    catch (failure) {
      if (attempt >= retries || !retryable(failure)) throw failure;
      await delay(backoff(attempt + 1));
    }
  }
}

async function writeJsonAtomically(file, value) {
  const temporary = file + "." + randomToken(6) + ".tmp";
  const descriptor = fs.openSync(temporary, "wx");
  try {
    try { fs.writeFileSync(descriptor, JSON.stringify(value), "utf8"); }
    finally { fs.closeSync(descriptor); }
    await retryFile(() => fs.renameSync(temporary, file), 4, attempt => 15 * attempt);
  } catch (failure) {
    bestEffortRemove(() => fs.unlinkSync(temporary));
    throw failure;
  }
}

const releaseReceipt = (markerPath, lockToken) => `${markerPath}.released-${hash(lockToken).slice(0, 16)}`;
const markerName = /^([1-9]\d*)-([0-9a-f]{16})$/;

function removeMarkerFile(file) {
  try { fs.unlinkSync(file); }
  catch (failure) { if (failure.code !== "ENOENT") throw failure; }
}

function removeEmptyAnchoredDirectory({ root, directoryId, directoryFd, slotPath = root }) {
  const atPath = file => stillInLockSlot({ root: file, directoryId });
  const pinned = directoryFd !== undefined;
  function status() {
    if (!pinned) return atPath(slotPath) ? "retry" : "unverified";
    const held = fs.fstatSync(directoryFd, bigintStats);
    if (directoryIdentity(held) !== directoryId) return "unverified";
    return held.nlink === 0n ? "done" : "retry";
  }
  // rmdir needs a path. A moved Linux directory can be found again through its open descriptor.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const state = status();
      if (state !== "retry") return state;
      const candidate = !pinned || atPath(slotPath) ? slotPath : fs.readlinkSync(root);
      if (pinned && !atPath(candidate)) continue;
      fs.rmdirSync(candidate);
      return "done";
    } catch (failure) {
      if (cleanupConflict(failure)) break;
      if (!missingPath(failure)) throw failure;
      if (!pinned) break;
    }
  }
  try { return status(); }
  catch (failure) { if (cleanupConflict(failure)) return "retry"; throw failure; }
}

const missingMarker = (file, physical) => stillInLockSlot(physical) && entryMissing(file) && stillInLockSlot(physical);

function unlinkLockMarker(markerPath, receipt, physical) {
  try { fs.unlinkSync(markerPath); }
  catch (failure) {
    if (failure.code !== "ENOENT") throw failure;
    if (!missingMarker(markerPath, physical)) return false;
  }
  if (receipt) bestEffortRemove(() => { if (stillInLockSlot(physical)) removeMarkerFile(receipt); });
  return true;
}

function readLockProof(file) {
  let contents;
  try { contents = fs.readFileSync(file, "utf8"); }
  catch (error) { return error?.code === "ENOENT" ? { status: "missing" } : { status: "unreadable", error }; }
  try { return { status: "ok", marker: JSON.parse(contents) }; }
  catch { return { status: "ok", marker: null }; } // Readable, but not a matching proof.
}

const physicalLockDirectory = directory => resolveWorkspaceIdentity(directory, undefined, undefined,
  { forElection: false, withDirectoryId: true, requireExisting: true });

function fileStat(file) {
  try {
    const stat = fs.lstatSync(file, bigintStats);
    return stat.isFile() ? stat : undefined;
  } catch (failure) { if (!missingPath(failure)) throw failure; }
}

function ownsFile(file, identity) {
  if (!identity?.ino) return false;
  const stat = fileStat(file);
  return stat?.dev === identity.dev && stat?.ino === identity.ino;
}

let markerDeleteRetry;
function sleepBrieflySync(ms) {
  if (markerDeleteRetry !== null && !process.versions?.nw && typeof window === "undefined" &&
      typeof SharedArrayBuffer === "function" && typeof Atomics !== "undefined" && typeof Atomics?.wait === "function") {
    try {
      markerDeleteRetry ??= new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(markerDeleteRetry, 0, 0, ms);
      return;
    } catch {
      // Some hosts expose the APIs but forbid waiting. Do not probe again.
      markerDeleteRetry = null;
    }
  }
  // Keep CEP's synchronous micro-retry bounded even if the wall clock changes.
  const deadline = process.hrtime.bigint() + BigInt(Math.min(ms, 8)) * 1_000_000n;
  while (process.hrtime.bigint() < deadline) { /* deliberate micro-backoff */ }
}

function retrySharedCleanup(remove, retryable = lockConflict) {
  for (let attempt = 0;; attempt++) {
    try { return remove(); }
    catch (failure) {
      if (!retryable(failure) || attempt === 2) throw failure;
      sleepBrieflySync(1 << attempt);
    }
  }
}

function finishDeferredCleanups() {
  for (const finish of deferredCleanups) finish();
}

function scheduleCleanup(callback, attempt) {
  setTimeout(callback, 10 * 2 ** attempt).unref();
}

function cleanupAnchoredEntry(anchor, remove, description, { prepare, finish, onUnknown } = {}) {
  let release, attempts = 0;
  function done() {
    if (deferredCleanups.delete(done) && !deferredCleanups.size) process.removeListener("exit", finishDeferredCleanups);
    try { finish?.(); }
    finally { release?.(); }
  }
  function clean() {
    // Scrub by handle even if the staging directory has moved.
    prepare?.();
    return anchor.stillAnchored() ? remove(anchor.root, anchor.stillAnchored) : onUnknown?.();
  }
  function retryAnchoredCleanup() {
    if (!deferredCleanups.has(done)) return;
    let result;
    try { result = clean(); }
    catch (failure) {
      if (cleanupConflict(failure) && attempts < cleanupRetryLimit) result = "retry";
      else console.warn(`AeLocalizer ${description} cleanup failed`, failure.message);
    }
    if (result === "retry") {
      if (attempts < cleanupRetryLimit) return scheduleCleanup(retryAnchoredCleanup, attempts++);
      console.warn(`AeLocalizer ${description} cleanup retry budget exhausted; could not confirm the current directory path`);
    }
    done();
  }
  let deferred = false;
  try {
    try { if (retrySharedCleanup(clean, cleanupConflict) !== "retry") return; }
    catch (failure) { if (!cleanupConflict(failure)) throw failure; }
    release = anchor.retain?.();
    if (!deferredCleanups.size) process.once("exit", finishDeferredCleanups);
    deferredCleanups.add(done);
    scheduleCleanup(retryAnchoredCleanup, attempts++);
    deferred = true;
  } finally { if (!deferred) done(); }
}

function closeCleanupFd(fd, description) {
  if (fd === undefined) return;
  try { fs.closeSync(fd); }
  catch (failure) { console.warn(`AeLocalizer ${description} close failed`, failure.message); }
}

const directoryHandlePath = fd => `/proc/self/fd/${fd}`;

function openDirectoryHandle(directory) {
  if (process.platform === "linux" && fs.existsSync("/proc/self/fd")) {
    return fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  }
}

function cleanupPrivateFile(stage, name, identity, description, { prepare, close, findMoved = false } = {}) {
  const leave = () => console.warn(`AeLocalizer ${description} identity unavailable; leaving unverified entry in place`);
  cleanupAnchoredEntry(stage, (root, stillAnchored) => {
    // Win32 may defer deletion until close. Linux can keep the inode pinned.
    if (!stage.pinned) close();
    if (!identity?.ino || !(identity.birthtimeNs > 0n)) return leave();
    function matches(file) {
      const stat = fileStat(file);
      return stat?.size === 0n && sameMarkerIdentity(stat, identity);
    }
    let file = path.join(root, name);
    if (findMoved && !matches(file) && stillAnchored()) {
      // Never search the shared parent or follow the payload out of this stage.
      file = fs.readdirSync(root).filter(entry => entry !== name).map(entry => path.join(root, entry)).find(matches);
    }
    if (!file || !stillAnchored() || !matches(file) || !stillAnchored()) return leave();
    try { fs.unlinkSync(file); }
    catch (failure) { if (!missingPath(failure)) throw failure; leave(); }
  }, description, { prepare, finish: close, onUnknown: leave });
}

function createStage(prefix) {
  const slotPath = fs.mkdtempSync(prefix);
  const stage = { slotPath, root: slotPath, directoryId: directoryIdentity(fs.lstatSync(slotPath, bigintStats)) };
  stage.stillAnchored = () => stillInLockSlot(stage);
  return stage;
}

// Keep the stage available for rollback even when opening its descriptor fails.
function pinStage(stage) {
  stage.directoryFd = openDirectoryHandle(stage.slotPath);
  stage.pinned = stage.directoryFd !== undefined;
  if (stage.pinned) stage.root = directoryHandlePath(stage.directoryFd);
  return stage.stillAnchored();
}

function cleanupStage(stage, description, finish, removeMarker) {
  // Never remove unverified entries or recursively delete a nonempty stage.
  const { root, stillAnchored } = stage;
  try {
    cleanupAnchoredEntry({ root, stillAnchored }, () => {
      removeMarker?.();
      removeMarker = undefined;
      try { return removeEmptyAnchoredDirectory(stage); }
      catch (failure) { if (!missingPath(failure) && !nonemptyDirectory(failure)) throw failure; }
    }, description, { finish });
  } catch (failure) {
    console.warn(`AeLocalizer ${description} cleanup failed`, failure.message);
  }
}

function openParentAnchor(directory, prefix) {
  const id = directoryIdentity(fs.lstatSync(directory, bigintStats));
  if (!id) throw sessionConflict("无法核验锚点的父目录。");
  let directoryFd, anchorFd, identity, stage;
  let references = 1, closed = false;
  function release() {
    if (--references !== 0) return;
    const finish = () => {
      closeCleanupFd(stage?.directoryFd, "private staging directory");
      closeCleanupFd(directoryFd, "parent directory");
    };
    if (!stage?.directoryId) return finish();
    cleanupStage(stage, "private staging directory", finish);
  }
  function closeAnchorFile() {
    const fd = anchorFd;
    anchorFd = undefined;
    closeCleanupFd(fd, "parent anchor");
  }
  function close() {
    if (closed) return;
    closed = true;
    try {
      if (anchorFd !== undefined) cleanupPrivateFile(stage, "anchor", identity, "parent anchor", { close: closeAnchorFile });
    } catch (failure) {
      console.warn("AeLocalizer parent anchor cleanup failed", failure.message);
    } finally { release(); }
  }
  try {
    directoryFd = openDirectoryHandle(directory);
    const root = directoryFd === undefined ? directory : directoryHandlePath(directoryFd);
    stage = createStage(path.join(root, prefix));
    stage.retain = () => { references++; return release; };
    if (!pinStage(stage)) throw sessionConflict("无法核验私有暂存目录。");
    // The open child pins Win32 ancestors. Linux uses directory descriptors.
    anchorFd = fs.openSync(path.join(stage.root, "anchor"), "wx", 0o600);
    identity = fs.fstatSync(anchorFd, bigintStats);
    if (!identity.isFile() || !identity.ino) throw sessionConflict("无法核验父目录锚点。");
    const parent = { root, directoryFd };
    parent.directoryId = retrySharedCleanup(() => directoryIdentity(directoryStat(parent)));
    const matches = () => parent.directoryId === id && stillInLockSlot({ root: directory, directoryId: id }) &&
      stillInLockSlot(parent) && stillInLockSlot({ root: stage.slotPath, directoryId: stage.directoryId }) &&
      stage.stillAnchored() && ownsFile(path.join(stage.root, "anchor"), identity);
    const handle = { get root() { return stage.root; }, get pinned() { return stage.pinned; },
      retain: stage.retain, stillAnchored: stage.stillAnchored };
    return { get root() { return root; }, id, close, stage: handle, matches };
  } catch (failure) {
    close();
    throw failure;
  }
}

const matchesLockProof = (proof, pid, lockToken) => proof.status === "ok" &&
  proof.marker?.pid === pid && proof.marker.lockToken === lockToken;

const markerIdentityFields = ["dev", "ino", "birthtimeNs"];
const validMarkerIdentity = identity => identity && markerIdentityFields.every(field => typeof identity[field] === "bigint") &&
  identity.dev >= 0n && identity.ino > 0n && identity.birthtimeNs > 0n;
const sameMarkerIdentity = (actual, expected) => !!actual && actual.dev === expected.dev &&
  actual.ino === expected.ino && actual.birthtimeNs === expected.birthtimeNs;
const ownsLockMarker = (file, identity) => !!validMarkerIdentity(identity) && sameMarkerIdentity(fileStat(file), identity);

function readReceiptIdentity(proof, pid, lockToken, directoryId) {
  if (!matchesLockProof(proof, pid, lockToken) || proof.marker.directoryId !== directoryId) return;
  const encoded = proof.marker.markerIdentity;
  if (!markerIdentityFields.every(field => typeof encoded?.[field] === "string" && /^(0|[1-9]\d*)$/.test(encoded[field]))) return;
  const identity = Object.fromEntries(markerIdentityFields.map(field => [field, BigInt(encoded[field])]));
  if (validMarkerIdentity(identity)) return identity;
}

const verifiedLockMarker = (file, physical, identity) =>
  stillInLockSlot(physical) && ownsLockMarker(file, identity) && stillInLockSlot(physical);

const directoryStat = ({ root, directoryFd }) => directoryFd === undefined ?
  fs.lstatSync(root, bigintStats) : fs.fstatSync(directoryFd, bigintStats);

function stillInLockSlot(physical) {
  try { return !!physical.directoryId && directoryIdentity(directoryStat(physical)) === physical.directoryId; }
  catch (failure) { if (missingPath(failure)) return false; throw failure; }
}

const pendingIndexes = ({ key, directoryId }) => [[pendingStaleLockTokens, key], [pendingStaleLockTokensByDirectoryId, directoryId]];

function forgetPendingMarker(marker, pending) {
  for (const [index, id] of pendingIndexes(pending.physical)) {
    const markers = index.get(id);
    if (markers?.get(marker) === pending && markers.delete(marker) && !markers.size) index.delete(id);
  }
}

function rememberPendingMarker(marker, pending) {
  for (const [index, id] of pendingIndexes(pending.physical)) {
    const previous = index.get(id)?.get(marker);
    if (previous) forgetPendingMarker(marker, previous);
    if (!index.has(id)) index.set(id, new Map());
    index.get(id).set(marker, pending);
  }
}

function forgetIfMarkerMissing(marker, pending, physical) {
  const markerPath = path.join(physical.root, marker);
  if (!missingMarker(markerPath, physical)) return;
  bestEffortRemove(() => { if (stillInLockSlot(physical)) removeMarkerFile(releaseReceipt(markerPath, pending.record.lockToken)); });
  if (stillInLockSlot(physical)) forgetPendingMarker(marker, pending);
}

function originalSlotAbsent(parent, pending) {
  const { physical, receiptPath } = pending;
  if (!pending.receiptConfirmed || pending.pinnedSlot || pending.slotMoved || physical.parentId !== parent.directoryId) return false;
  const before = fs.lstatSync(parent.root, bigintStats);
  if (directoryIdentity(before) !== parent.directoryId || !entryMissing(physical.root) || !entryMissing(receiptPath)) return false;
  // Rule out a rename within this parent before forgetting the directory identity.
  for (const entry of fs.readdirSync(parent.root)) {
    if (directoryIdentity(fs.lstatSync(path.join(parent.root, entry), bigintStats)) === physical.directoryId) return false;
  }
  if (!entryMissing(physical.root) || !entryMissing(receiptPath)) return false;
  const after = fs.lstatSync(parent.root, bigintStats);
  return directoryIdentity(after) === parent.directoryId && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function reapPendingStaleMarkers(parent, target) {
  if (!pendingStaleLockTokensByDirectoryId.size) return;
  let directoryId;
  try { directoryId = directoryIdentity(fs.lstatSync(target, bigintStats)); }
  catch (failure) {
    if (cleanupConflict(failure)) return;
    if (!missingPath(failure)) throw failure;
  }
  const current = pendingStaleLockTokensByDirectoryId.get(directoryId);
  if (current) {
    // Prefer the current slot identity, including after a directory rename.
    for (const [marker, pending] of current) {
      try { forgetIfMarkerMissing(marker, pending, { root: target, directoryId }); }
      catch (failure) { if (!cleanupConflict(failure)) throw failure; }
    }
    return;
  }
  // A missing slot only has its recorded native spelling.
  for (const [key, markers] of pendingStaleLockTokens) {
    if (path.dirname(key) !== parent.key) continue;
    for (const [marker, pending] of markers) {
      const { physical } = pending;
      try {
        if (stillInLockSlot(physical)) forgetIfMarkerMissing(marker, pending, physical);
        else if (originalSlotAbsent(parent, pending)) forgetPendingMarker(marker, pending);
      } catch (failure) { if (!cleanupConflict(failure) && !missingPath(failure)) throw failure; }
    }
  }
}

function entryMissing(file) {
  try { fs.lstatSync(file, bigintStats); }
  catch (failure) { if (failure.code === "ENOENT") return true; throw failure; }
  return false;
}

function reapReleasedMarker(markerPath, pid, lockToken, physical) {
  const receipt = releaseReceipt(markerPath, lockToken), name = path.basename(markerPath);
  const { directoryId } = physical;
  const pending = pendingStaleLockTokensByDirectoryId.get(directoryId)?.get(name);
  if (pending && (pending.record.pid !== pid || pending.record.lockToken !== lockToken)) return false;
  if (!stillInLockSlot(physical)) return false;
  const marker = readLockProof(markerPath);
  if (marker.status === "missing") {
    if (!entryMissing(markerPath) || !stillInLockSlot(physical)) return false;
    bestEffortRemove(() => removeMarkerFile(receipt));
    if (!stillInLockSlot(physical)) return false;
    if (pending) forgetPendingMarker(name, pending);
    return true;
  }
  if (marker.status === "unreadable") {
    if (pending) writeReleaseReceipt(markerPath, pending, physical);
    return false;
  }
  if (!matchesLockProof(marker, pid, lockToken)) return false;
  // A matching token cannot authorize removal of a replacement inode.
  const identity = pending ? pending.identity : readReceiptIdentity(readLockProof(receipt), pid, lockToken, directoryId);
  if (!verifiedLockMarker(markerPath, physical, identity)) return false;
  try { if (!unlinkLockMarker(markerPath, receipt, physical)) return false; }
  catch (failure) {
    if (pending) writeReleaseReceipt(markerPath, pending, physical);
    else if (!lockConflict(failure)) throw failure;
    return false;
  }
  if (pending) forgetPendingMarker(name, pending);
  return true;
}

function writeReleaseReceipt(markerPath, pending, physical) {
  const { record, identity } = pending;
  const { directoryId } = physical;
  const receipt = releaseReceipt(markerPath, record.lockToken);
  try {
    if (directoryId !== pending.physical.directoryId || !stillInLockSlot(physical) || !ownsLockMarker(markerPath, identity)) return;
    const existing = readLockProof(receipt);
    if (existing.status === "unreadable") return;
    if (sameMarkerIdentity(readReceiptIdentity(existing, record.pid, record.lockToken, directoryId), identity)) {
      if (stillInLockSlot(physical)) pending.receiptConfirmed = true;
      return;
    }
    const marker = readLockProof(markerPath);
    // A temporarily unreadable proof is still bound to the original generation.
    if (marker.status !== "unreadable" && !matchesLockProof(marker, record.pid, record.lockToken)) return;
    if (verifiedLockMarker(markerPath, physical, identity)) {
      const markerIdentity = Object.fromEntries(markerIdentityFields.map(field => [field, identity[field].toString()]));
      fs.writeFileSync(receipt, JSON.stringify({ ...record, directoryId, markerIdentity }), { mode: 0o600 });
      if (stillInLockSlot(physical)) pending.receiptConfirmed = true;
    }
  } catch (failure) {
    if (!cleanupConflict(failure) && !missingPath(failure)) console.warn("AeLocalizer lock receipt failed", failure.message);
  }
}

function releaseMarker(name, pid, lockToken, physical, identity, directoryFd) {
  const anchored = directoryFd === undefined ? physical : { ...physical, directoryFd,
    slotPath: physical.root, root: directoryHandlePath(directoryFd) };
  const markerPath = path.join(anchored.root, name);
  let attempts = 0, markerRemoved = false, pending, cleanupError;
  const isPending = () => pendingStaleLockTokensByDirectoryId.get(physical.directoryId)?.get(name) === pending;
  function close() {
    if (pending) pending.pinnedSlot = false;
    closeCleanupFd(directoryFd, "lock slot directory");
  }
  function cleanDirectory() {
    try {
      const result = removeEmptyAnchoredDirectory(anchored);
      if (result === "unverified") {
        console.warn("AeLocalizer lock slot directory identity unavailable; leaving unverified directory in place", physical.root);
      }
      return result;
    } catch (failure) {
      console.warn("AeLocalizer lock slot directory cleanup unverified; leaving directory in place", physical.root, failure.message);
      return "unverified";
    }
  }
  function reportUnconfirmed() {
    if (pending.pinnedSlot) {
      // A moved slot needs both recovery indexes even after its descriptor closes.
      try { pending.slotMoved = !stillInLockSlot(physical); }
      catch (failure) {
        pending.slotMoved = true;
        cleanupError = failure.code ?? failure.name;
      }
    }
    try {
      if (stillInLockSlot(anchored)) {
        const receipt = readLockProof(releaseReceipt(markerPath, lockToken));
        if (receipt.status !== "unreadable" && stillInLockSlot(anchored)) {
          pending.receiptConfirmed = sameMarkerIdentity(readReceiptIdentity(receipt, pid, lockToken, physical.directoryId), identity);
        }
      }
    } catch (failure) { cleanupError = failure.code ?? failure.name; }
    const state = pending.receiptConfirmed ? "on-disk release receipt confirmed for other processes" : "no on-disk release receipt confirmed";
    console.warn(`AeLocalizer published marker cleanup retry budget exhausted; marker removal unconfirmed; ${state}`,
      path.join(physical.root, name), cleanupError ?? "identity unconfirmed");
  }
  function retryReleasedMarker() {
    if (!markerRemoved) {
      if (!isPending()) return close();
      try { markerRemoved = reapReleasedMarker(markerPath, pid, lockToken, anchored); }
      catch (failure) {
        cleanupError = failure.code ?? failure.name;
        if (!cleanupConflict(failure) && !missingPath(failure)) console.warn("AeLocalizer lock cleanup failed", markerPath, failure.message);
      }
      if (!markerRemoved && !isPending()) return close();
    }
    if (markerRemoved && cleanDirectory() !== "retry") return close();
    if (attempts < cleanupRetryLimit) return scheduleCleanup(retryReleasedMarker, attempts++);
    if (markerRemoved) {
      console.warn("AeLocalizer lock slot directory cleanup retry budget exhausted; empty directory removal unconfirmed", physical.root);
    } else reportUnconfirmed();
    close();
  }
  try {
    markerRemoved = retrySharedCleanup(() => {
      if (!stillInLockSlot(anchored)) return false;
      const proof = readLockProof(markerPath);
      if (proof.status === "unreadable") throw proof.error;
      if (proof.status === "missing") return missingMarker(markerPath, anchored);
      return matchesLockProof(proof, pid, lockToken) && verifiedLockMarker(markerPath, anchored, identity) &&
        unlinkLockMarker(markerPath, undefined, anchored);
    });
  } catch (failure) { cleanupError = failure.code ?? failure.name; }
  if (markerRemoved) {
    if (cleanDirectory() !== "retry") return close();
  } else {
    // Persist proof in the opened slot before waiting for any timers.
    pending = { record: { pid, lockToken, releasedAt: Date.now() }, physical, identity,
      receiptPath: releaseReceipt(path.join(physical.root, name), lockToken), pinnedSlot: directoryFd !== undefined };
    rememberPendingMarker(name, pending);
    writeReleaseReceipt(markerPath, pending, anchored);
  }
  scheduleCleanup(retryReleasedMarker, attempts++);
}

function reapLockDirectory(directory) {
  let entries, physical;
  try {
    if (!fs.lstatSync(directory).isDirectory()) return false;
    physical = physicalLockDirectory(directory);
    if (!stillInLockSlot(physical)) return false;
    entries = fs.readdirSync(physical.root);
  } catch (failure) {
    if (missingPath(failure.cause ?? failure)) return true;
    throw failure.cause ?? failure;
  }
  for (const entry of entries) {
    const owner = markerName.exec(entry);
    if (!owner) continue;
    const pid = Number(owner[1]), lockToken = owner[2], markerPath = path.join(physical.root, entry);
    let dead = false;
    if (pid !== process.pid) {
      try { process.kill(pid, 0); }
      catch (failure) { dead = failure.code === "ESRCH"; }
    }
    if (dead) bestEffortRemove(() => {
      if (stillInLockSlot(physical)) unlinkLockMarker(markerPath, releaseReceipt(markerPath, lockToken), physical);
    });
    else reapReleasedMarker(markerPath, pid, lockToken, physical);
  }
  // Reap receipts left behind by a sharing violation only after checking all markers.
  for (const entry of entries) {
    const marker = entry.split(".released-")[0];
    const owner = markerName.exec(marker);
    if (!owner || releaseReceipt(marker, owner[2]) !== entry) continue;
    try {
      if (missingMarker(path.join(physical.root, marker), physical)) {
        bestEffortRemove(() => removeMarkerFile(path.join(physical.root, entry)));
      }
    } catch (failure) { if (!cleanupConflict(failure)) throw failure; }
  }
  try {
    if (!stillInLockSlot(physical)) return entryMissing(directory);
    fs.rmdirSync(physical.root);
  } catch (failure) { return failure.code === "ENOENT" && entryMissing(directory); }
  return true;
}

function tryMarkerLock(directory, { beforePromote } = {}) {
  const pid = process.pid, lockToken = randomToken(8);
  const marker = `${pid}-${lockToken}`, requestedParent = path.dirname(directory);
  let parent, anchor, stage, physical, markerId, markerAnchorFd, promoted = false, released = false;
  function release() {
    if (released) return;
    released = true;
    closeCleanupFd(markerAnchorFd, "published marker");
    releaseMarker(marker, pid, lockToken, physical, markerId, stage.directoryFd);
  }
  function verifyParentIdentity() {
    if (!parent?.directoryId) return;
    try {
      if (directoryIdentity(fs.statSync(requestedParent, bigintStats)) === parent.directoryId &&
          (!anchor || (anchor.id === parent.directoryId && anchor.matches()))) return;
    } catch (failure) {
      if (!missingPath(failure)) throw failure;
    }
    throw sessionConflict("锁的父目录已变更。");
  }
  function verifyParent() {
    beforePromote?.();
    verifyParentIdentity();
  }
  function lockFailure(failure) {
    if (failure.code === "session_file_conflict") return failure;
    for (const verify of [beforePromote, verifyParentIdentity]) {
      try { verify?.(); }
      catch (drift) { if (drift.code === "session_file_conflict") return drift; }
    }
    return failure.cause ?? failure;
  }
  try {
    parent = physicalLockDirectory(requestedParent);
    anchor = openParentAnchor(parent.root, ".aeloc-anchor-");
    verifyParent(); // No staging directory (or PID proof) until the parent is pinned and verified.
    const slotName = path.basename(directory), target = path.join(parent.root, slotName);
    reapPendingStaleMarkers(parent, target);
    const lock = path.join(anchor.root, slotName);
    stage = createStage(lock + "-");
    if (!stage.directoryId) throw sessionConflict("无法核验锁暂存目录。");
    if (!pinStage(stage)) throw sessionConflict("锁暂存目录已变更。");
    const stagedFd = fs.openSync(path.join(stage.root, marker), "wx", 0o600);
    try {
      markerId = fs.fstatSync(stagedFd, bigintStats);
      if (!markerId.isFile() || !validMarkerIdentity(markerId)) throw sessionConflict("无法核验锁暂存文件。");
      fs.writeFileSync(stagedFd, JSON.stringify({ pid, lockToken }));
    } finally { fs.closeSync(stagedFd); }
    physical = { root: target, key: path.join(parent.key, slotName), directoryId: stage.directoryId, parentId: parent.directoryId };
    for (let attempt = 0;; attempt++) {
      verifyParent();
      if (!stillInLockSlot({ root: stage.slotPath, directoryId: stage.directoryId })) throw sessionConflict("锁暂存目录已变更。");
      try { fs.renameSync(stage.slotPath, lock); promoted = true; break; }
      catch (failure) {
        if (!lockConflict(failure) && !nonemptyDirectory(failure)) throw failure;
        verifyParent();
        if (attempt || !reapLockDirectory(lock)) return null;
      }
    }
    // Keep the parent pinned until the published marker has been opened and verified.
    markerAnchorFd = fs.openSync(path.join(physical.root, marker), "r");
    verifyParent();
    const openedId = fs.fstatSync(markerAnchorFd, bigintStats);
    if (!stillInLockSlot(physical) || !openedId.isFile() || !sameMarkerIdentity(openedId, markerId) ||
        !ownsLockMarker(path.join(lock, marker), markerId)) {
      throw sessionConflict("已发布的锁目录已变更。");
    }
    return release;
  } catch (failure) {
    const error = lockFailure(failure);
    if (promoted) {
      try { release(); }
      catch (cleanupFailure) { console.warn("AeLocalizer published marker rollback failed", cleanupFailure.message); }
    }
    throw error;
  } finally {
    if (!promoted && stage?.directoryId) {
      stage.slotPath = path.join(parent.root, path.basename(stage.slotPath));
      const close = () => closeCleanupFd(stage.directoryFd, "lock staging directory");
      cleanupStage(stage, "unpublished lock staging", close, () => {
        const file = path.join(stage.root, marker);
        if (ownsFile(file, markerId) && stage.stillAnchored()) removeMarkerFile(file);
      });
    }
    anchor?.close();
  }
}

function limitConcurrency(limit) {
  let running = 0;
  const waiting = [];
  return async operation => {
    if (running < limit) running++;
    else await new Promise(resolve => waiting.push(resolve));
    try { return await operation(); }
    finally {
      if (waiting.length) waiting.shift()();
      else running--;
    }
  };
}

// Only share work while it is running. A subsequent request must see changes on disk.
function shareRequest(requests, key, run) {
  if (!requests.has(key)) requests.set(key, run().finally(() => requests.delete(key)));
  return requests.get(key);
}

const libraryParallelism = 16;
async function readLibraryFiles(files, schedule) {
  // Keep a bounded number of reads queued per root, refilling each slot as soon as it finishes.
  const rows = new Array(files.length);
  let next = 0;
  async function readNext() {
    while (next < files.length) {
      const index = next++, file = files[index];
      try { rows[index] = await schedule(() => fileInfo(file)); }
      catch (failure) {
        if (!["file_missing", "unsupported_asset"].includes(failure.code)) {
          console.warn("AeLocalizer could not read library item", file, failure.message);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(files.length, libraryParallelism) }, readNext));
  return rows.filter(Boolean);
}

async function listDirectory(root, kinds, schedule) {
  const rows = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    const files = [];
    try {
      // Hold the slot until the iterator closes its directory handle.
      await schedule(async () => {
        const items = await fs.promises.opendir(directory);
        for await (const item of items) {
          if (item.isDirectory()) pending.push(path.join(directory, item.name));
          if (item.isFile() && kinds.has(knownExtensions.get(path.extname(item.name).toLowerCase()))) {
            files.push(path.join(directory, item.name));
          }
        }
      });
    } catch (failure) {
      if (!missingPath(failure)) {
        console.warn("AeLocalizer could not read library folder", directory, failure.message);
      }
    }
    for (const row of await readLibraryFiles(files, schedule)) {
      if (kinds.has(row.kind) && within(root, row.path)) rows.push(row);
    }
  }
  return rows;
}

async function preflight(operation, checkFailure) {
  try { return await operation(); }
  catch (failure) {
    checkFailure?.();
    throw notCommitted(failure);
  }
}

async function withInput(file, read, flags = "r") {
  const input = await fs.promises.open(file, flags);
  try { return await read(input); }
  finally { await input.close(); }
}

function exportTarget(directory, basename) {
  const target = path.join(directory, basename);
  if (path.dirname(target) !== directory || path.basename(target) !== basename ||
      (process.platform === "win32" ? basename.length > 255 || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(basename) || deviceName.test(basename)
        : Buffer.byteLength(basename) > 255)) {
    throw error("export_path_rejected", "导出目标路径无效。");
  }
  return target;
}

async function diskEntry(file, options) {
  try { return await fs.promises.lstat(file, options); }
  catch (failure) { if (failure.code !== "ENOENT") throw failure; }
}

async function nonempty(file) {
  const stat = await diskEntry(file);
  return stat?.isFile() && stat.size > 0;
}

async function planTarget(read, directory, name, ext, reserved = new Set()) {
  for (let attempt = 0; attempt < 9999; attempt++) {
    const target = exportTarget(directory, (attempt ? `${name}-${attempt + 1}` : name) + ext);
    const key = directoryKey(target);
    if (reserved.has(key) || await read(() => diskEntry(target))) continue;
    reserved.add(key);
    return target;
  }
  throw error("export_collision", "导出目录已有太多同名文件。", 409);
}

const changedSource = () => error("export_source_rejected", "导出源文件的路径、身份或内容在校验后发生变化。");
function verifyExportFileIdentity(source, info) {
  if (!info?.isFile() || info.dev !== source.dev || info.ino !== source.ino ||
      info.size !== source.size || info.mtimeNs !== source.mtimeNs) throw changedSource();
}

async function verifyExportSource(read, source) {
  const resolved = await read(() => fs.promises.realpath(source.path).catch(() => null));
  if (!resolved || normalize(resolved) !== normalize(source.realpath) || !within(source.boundary, resolved)) {
    throw error("export_path_rejected", "导出源文件的规范路径在校验后发生变化。");
  }
  verifyExportFileIdentity(source, await read(() => diskEntry(source.path, bigintStats)));
}

async function readableExportFile(read, requireWritable, file, boundary) {
  if (!within(boundary, file)) throw error("export_path_rejected", "只能导出当前媒体任务的产物。");
  const entry = await read(() => fs.promises.lstat(file, bigintStats));
  if (!entry.isFile()) throw error("invalid_artifact", "请选择可读取的媒体任务文件。");
  const { dev, ino, size, mtimeNs } = entry;
  const source = { path: file, realpath: file, boundary, dev, ino, size, mtimeNs };
  verifyExportFileIdentity(source, await read(() => fs.promises.stat(file, bigintStats)));
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
  // Keep cleanup coupled to the open, even if the caller has already drained.
  await read(() => withInput(file, ({ fd }) => {
    requireWritable();
    verifyExportFileIdentity(source, fs.fstatSync(fd, bigintStats));
  }, openFlags));
  return source;
}

function exportFailure(failure, { writtenPaths, createdDirectories, outcomeUncertain, failedPath, failedDirectory, incomplete }) {
  const refusal = ["export_source_rejected", "export_directory_publish_unsupported"].includes(failure.code);
  const message = refusal ? failure.message : failure.code === "export_path_rejected" ?
    "导出目录链或目录身份未通过校验，已停止写入。" : "导出未能完成，请先核对目标目录。";
  return Object.assign(error("export_write_failed", message, 500), {
    cause: failure, committed: writtenPaths.length || createdDirectories.length || incomplete ? "partial" : outcomeUncertain ? "unknown" : false,
    data: { writtenPaths, createdDirectories, ...(incomplete && { incomplete }), ...(failedPath !== undefined && { failedPath }),
      ...(failedDirectory !== undefined && { failedDirectory }), reason: failure.code || (outcomeUncertain ? "copy_failed" : "export_failed") },
  });
}

function ffmpegPath(cepRoot) {
  return process.env.AELOC_CEP_FFMPEG || path.join(cepRoot, "runtime", "media", "ffmpeg.exe");
}

function fileVersionSync(file) {
  try {
    const stat = fs.statSync(file, bigintStats);
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.size].join(":");
  } catch (failure) {
    if (failure.code !== "ENOENT") throw failure;
    return null;
  }
}

async function fileVersion(file) {
  try {
    const stat = await fs.promises.stat(file, bigintStats);
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.size].join(":");
  } catch (failure) {
    if (failure.code !== "ENOENT") throw failure;
    return null;
  }
}

function encoderProbe(ffmpeg, signal) {
  let cached;
  return async () => {
    const version = await fileVersion(ffmpeg);
    if (!version) return;
    if (cached?.version === version) return cached.result;
    const result = new Promise(resolve => {
      childProcess.execFile(ffmpeg, ["-hide_banner", "-encoders"], {
        encoding: "utf8", windowsHide: true, timeout: 5000, signal,
      }, (failure, stdout) => {
        if (failure) {
          console.warn("AeLocalizer FFmpeg encoder probe failed", ffmpeg, failure.message);
          resolve(null);
        } else if (/^\s*V[A-Z.]{5}\s+libvpx-vp9\s/m.test(stdout)) resolve("libvpx-vp9");
        else if (/^\s*V[A-Z.]{5}\s+libx264\s/m.test(stdout)) resolve("libx264");
        else resolve(null);
      });
    });
    cached = { version, result };
    return result;
  };
}

const unavailableEncoder = encoder => encoder === undefined ? "生成预设预览需要 FFmpeg。" :
  "当前 FFmpeg 无法编码 VP9 或 H.264 预设预览。";

let standaloneProbe;
async function presetPreviewCapability(cepRoot, probe) {
  if (!probe) {
    const ffmpeg = ffmpegPath(cepRoot);
    if (standaloneProbe?.ffmpeg !== ffmpeg) standaloneProbe = { ffmpeg, run: encoderProbe(ffmpeg) };
    probe = standaloneProbe.run;
  }
  const encoder = await probe();
  return encoder ? { available: true } : { available: false, reason: unavailableEncoder(encoder) };
}

function makeWorkspace({ cepRoot, dataRoot, mediaRoot, copyExecutor = runCopyWorker,
  isDraining = () => false, drainSignal } = {}) {
  const root = resolveWorkspaceRoot({ cepRoot, dataRoot });
  const jobStore = path.join(installPaths.resolveMediaCacheRoot({ cepRoot, mediaRoot }), "jobs");
  const stateFile = path.join(root, "workspace.json");
  const uiStateFile = path.join(root, "ui-state.json");
  // The separate commit marker detects a restore of workspace.json alone.
  const syncFile = path.join(root, "workspace-sync.json");
  const lockDirectory = stateFile + ".lock";
  const cache = path.join(root, "previews");
  const presetMediaDir = path.join(root, "preset-media");
  const renders = path.join(root, "renders");
  const renderRecords = path.join(root, "render-reservations");
  const renderSession = randomToken();
  const ffmpeg = ffmpegPath(cepRoot);
  const thumbnailCache = path.join(root, "thumbnails");
  const shellHelper = process.platform === "win32" && path.join(cepRoot, "runtime", "drag", "AeLocalizerDragFile.exe");
  const thumbnailRequests = new Map(), videoRequests = new Map();
  const scans = new WeakMap(), libraryPaths = new Map();
  const activeCopies = new Set(), encodingRenders = new Set();
  const probeEncoder = encoderProbe(ffmpeg, drainSignal);
  const scheduleThumbnail = limitConcurrency(2);
  const scheduleTranscode = limitConcurrency(1);
  const scheduleFile = limitConcurrency(libraryParallelism);
  let snapshot, pendingWorkspaceEpoch, copyDrain;

  function requireWritable() {
    if (copyDrain || drainSignal?.aborted || isDraining()) throw serviceDraining();
  }

  async function readCopy(operation) {
    requireWritable();
    const result = await raceWithDrain(operation(), drainSignal);
    requireWritable();
    return result;
  }

  function beginCopyDrain() {
    return copyDrain ??= Promise.allSettled([...activeCopies]);
  }

  async function copyFiles(prepare, finish) {
    // Until admission, a drain takes precedence over validation or I/O errors.
    const plan = await preflight(prepare, requireWritable);
    const progress = await writeCopyBatch(plan);
    try { return await finish(progress.writtenPaths, plan); }
    catch (failure) {
      // A published path may already belong to another writer. Report it, never roll it back by name.
      throw exportFailure(failure, progress);
    }
  }

  async function writeCopyBatch({ snapshots, steps }) {
    requireWritable();
    const unsupported = unsupportedCopyBatch(steps);
    if (unsupported) throw exportFailure(unsupported.failure, unsupported.progress);
    await preflight(async () => {
      const verified = new Set();
      for (const { source } of steps) {
        if (!source || verified.has(source)) continue;
        await verifyExportSource(readCopy, source);
        verified.add(source);
      }
    }, requireWritable);
    // Directory creation belongs to the worker and must wait for this last drain check.
    requireWritable();
    let pending;
    try { pending = Promise.resolve(copyExecutor({ snapshots, steps })); }
    catch (failure) { throw exportFailure(failure, copyProgress()); }
    activeCopies.add(pending);
    let receipt;
    try { receipt = await pending; }
    catch (failure) { throw exportFailure(failure, { ...copyProgress(), outcomeUncertain: true }); }
    finally { activeCopies.delete(pending); }
    if (receipt.failure) throw exportFailure(receipt.failure, receipt.progress);
    return receipt.progress;
  }

  const emptyState = () => ({ paths: [], metadata: {}, tutorials: {} });

  function readJson(file, onMissing) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (failure) {
      if (failure.code !== "ENOENT") throw failure;
      return onMissing?.();
    }
  }
  const readState = () => readJson(stateFile, emptyState);
  let cachedState;

  // 高频 UI 状态与回执查询优先按文件指纹命中内存缓存，避免小 JSON 每次跨越三次 libuv 线程池宏任务。
  function readStateCached() {
    const version = fileVersionSync(stateFile);
    if (cachedState?.version === version) return cachedState.value;
    const value = version === null ? emptyState() : readState();
    cachedState = fileVersionSync(stateFile) === version ? { version, value } : undefined;
    return value;
  }

  // Only readers share parsed data. Writers always load their own copy under the marker lock.
  async function readStateAsync() {
    const version = await fileVersion(stateFile);
    if (snapshot?.version === version) return snapshot.result;
    const entry = { version };
    snapshot = entry;
    entry.result = loadSnapshot(entry);
    return entry.result;
  }

  async function loadSnapshot(entry) {
    try {
      const text = await fs.promises.readFile(stateFile, "utf8").catch(failure => {
        if (failure.code !== "ENOENT") throw failure;
      });
      const version = await fileVersion(stateFile);
      if (snapshot === entry && version === entry.version) return text === undefined ? emptyState() : JSON.parse(text);
    } catch (failure) {
      if (snapshot === entry) snapshot = undefined;
      throw failure;
    }
    if (snapshot === entry) snapshot = undefined;
    return readStateAsync();
  }

  function withWorkspaceLock(operation, { priorSideEffects = false } = {}) {
    const key = directoryKey(root);
    const run = () => runLocked(operation, priorSideEffects);
    const write = (workspaceWrites.get(key) ?? Promise.resolve()).then(run, run);
    workspaceWrites.set(key, write);
    const release = () => { if (workspaceWrites.get(key) === write) workspaceWrites.delete(key); };
    void write.then(release, release);
    return write;
  }

  async function runLocked(operation, priorSideEffects) {
    // Admitted copies may finish registration during shutdown only in an existing workspace.
    const missingRoot = !fs.existsSync(root);
    if (!priorSideEffects || missingRoot) requireWritable();
    if (missingRoot) fs.mkdirSync(root, { recursive: true });
    const deadline = Date.now() + 2000;
    let unlock;
    while (Date.now() < deadline) {
      try { unlock = tryMarkerLock(lockDirectory); }
      catch (failure) { if (!sharedConflict(failure)) throw failure; }
      const remaining = deadline - Date.now();
      if (unlock || remaining <= 0) break;
      await delay(Math.min(25, remaining));
    }
    if (!unlock) {
      const busy = error("workspace_busy", "素材库正在保存，请稍后再试。", 409);
      // Some callers already created files and must account for those first.
      throw priorSideEffects ? busy : notCommitted(busy);
    }
    try { return await operation(); }
    finally { unlock(); }
  }

  function updateState(operation, afterSave, { sync = false, priorSideEffects = false } = {}) {
    return withWorkspaceLock(async () => {
      const state = readState();
      let changed = true;
      const witness = sync ? readSyncCommit() : undefined;
      const result = operation(state, () => { changed = false; }, witness);
      if (changed) await publishState(state, sync, witness);
      if (afterSave) await afterSave(result);
      return result;
    }, { priorSideEffects });
  }

  async function publishState(state, sync, witness) {
    // A crash between renames must invalidate the previous generation.
    if (sync) {
      state.syncCommit = randomToken();
      await writeJsonAtomically(syncFile, state.syncCommit);
    }
    try { await writeJsonAtomically(stateFile, state); }
    catch (failure) {
      if (sync) await writeJsonAtomically(syncFile, witness ?? null).catch(restore => {
        console.warn("AeLocalizer workspace witness cleanup failed", restore.message);
      });
      throw failure;
    }
    snapshot = undefined;
    cachedState = undefined;
    if (sync) pendingWorkspaceEpoch = undefined;
  }

  function readSyncCommit() {
    try {
      const value = readJson(syncFile);
      return validId(value) ? value : undefined;
    } catch (failure) {
      if (!(failure instanceof SyntaxError)) throw failure;
      console.warn("AeLocalizer discarded an invalid workspace commit marker");
    }
  }

  function readUiMirror() {
    try { return readJson(uiStateFile); }
    catch (failure) {
      if (!missingPath(failure)) console.warn("AeLocalizer could not read the UI snapshot", failure.code || failure.name);
    }
  }

  function prepareUiState(state, witness) {
    const saved = normalizeUiState(state.uiState);
    let legacyRollback = false;
    if (!witness && !state.syncCommit && saved.workspaceEpoch) {
      // Before the witness existed, a newer same-epoch boot mirror is a
      // conservative migration signal. It never supplies authoritative fields.
      const mirror = normalizeUiState(readUiMirror());
      legacyRollback = mirror.workspaceEpoch === saved.workspaceEpoch && mirror.revision > saved.revision;
    }
    const restored = state.syncCommit !== witness || legacyRollback;
    const initialize = restored || !saved.workspaceEpoch || !witness ||
      uiStateFields.some(field => !own(saved.fieldCommitTokens, field));
    if (restored) {
      // Stable even when a mismatching POST must return the authority without saving.
      saved.workspaceEpoch = hash(JSON.stringify([directoryKey(root), witness, state.syncCommit, saved.workspaceEpoch])).slice(0, 32);
    } else if (!saved.workspaceEpoch) {
      // A completely cleared directory also gets a new incarnation, even at the same path.
      saved.workspaceEpoch = pendingWorkspaceEpoch ??= randomToken();
    }
    for (const field of uiStateFields) {
      // Legacy tokens must agree across read-only rejections, GET and other panels.
      saved.fieldCommitTokens[field] ??= hash(JSON.stringify(["legacy-field", saved.workspaceEpoch, state.syncCommit, field])).slice(0, 32);
    }
    if (restored) clearSyncHistory(state);
    return { saved, initialize };
  }

  function clearSyncHistory(state) {
    state.uiStateProcessed = [...new Set([...(state.uiStateProcessed ?? []),
      ...(state.uiStateReceipts ?? []).map(receipt => receipt.requestId)])];
    delete state.uiStateReceipts;
    if (state.timerAuthority) {
      const lease = state.timerAuthority;
      lease.processedCommands = [...new Set([...(lease.processedCommands ?? []), ...(lease.controlAck ?? []),
        ...(lease.controlReceipts ?? []).map(receipt => receipt.commandId),
        ...Object.values(lease.commandClients ?? {}).flatMap(client => client.stagedCommands.map(command => command.commandId))])];
      Object.assign(lease, { ownerId: null, priority: 0, expiresAt: 0, controlAck: [] });
      delete lease.controlReceipts;
      delete lease.commandClients;
    }
  }

  // Trusted local restore entry point for a parsed workspace.json backup.
  // Restore content and its new incarnation together, under the normal lock.
  function restoreWorkspaceBackup(backup) {
    if (!isPlainJsonObject(backup)) throw reject("invalid_workspace_backup", "备份应为工作区 JSON 对象。");
    const restored = JSON.parse(JSON.stringify(backup));
    return updateState(state => {
      clearSyncHistory(state);
      clearSyncHistory(restored);
      const requests = [...new Set([...state.uiStateProcessed, ...restored.uiStateProcessed])];
      const commands = [...new Set([...(state.timerAuthority?.processedCommands ?? []),
        ...(restored.timerAuthority?.processedCommands ?? [])])];
      for (const key of Object.keys(state)) delete state[key];
      Object.assign(state, emptyState(), restored, { uiStateProcessed: requests });
      const saved = normalizeUiState(state.uiState);
      saved.workspaceEpoch = randomToken();
      saved.fieldCommitTokens = Object.fromEntries(uiStateFields.map(field => [field, randomToken()]));
      if (commands.length) {
        state.timerAuthority ??= initialTimer(saved);
        state.timerAuthority.processedCommands = commands;
      }
      state.uiState = saved;
      return saved;
    }, mirrorUiState, { sync: true });
  }

  function currentUiState(state) {
    const saved = normalizeUiState(state.uiState);
    if (saved.workspaceEpoch && state.syncCommit && state.syncCommit === readSyncCommit() &&
        uiStateFields.every(field => own(saved.fieldCommitTokens, field))) return saved;
  }

  // Read and edit under one lock. Replays repair the boot mirror with the current
  // authority even when their response contains an older receipt.
  function editUiState(operation, mirror = true) {
    let current;
    return updateState((state, skipWrite, witness) => {
      const { saved, initialize } = prepareUiState(state, witness);
      current = saved;
      return operation(saved, state, initialize, skipWrite);
    }, mirror ? () => mirrorUiState(current) : undefined, { sync: true });
  }

  async function readUiState() {
    return currentUiState(readStateCached()) || editUiState((saved, state, initialize, skipWrite) => {
      if (initialize) state.uiState = saved;
      else skipWrite();
      return saved;
    });
  }

  async function lookupUiStateReceipt(requestId) {
    // Receipt queries never initialize an epoch, take the write lock or repair the mirror.
    const state = readStateCached(), current = currentUiState(state);
    if (!current) throw reject("ui_state_not_initialized", "请先读取本机工作区状态。", 409);
    const found = state.uiStateReceipts?.find(receipt => receipt.requestId === requestId && receipt.workspaceEpoch === current.workspaceEpoch);
    if (!found) return { ...current, receiptLookup: { requestId, status: state.uiStateProcessed?.includes(requestId) ? "expired" : "missing" } };
    const { revision, fieldVersions, fieldCommitTokens, appliedFields, rejectedFields } = found;
    return { ...current, receiptLookup: { requestId, status: "found", receipt: {
      revision, fieldVersions, fieldCommitTokens, appliedFields, rejectedFields,
    } } };
  }

  async function mirrorUiState(saved) {
    // workspace.json is authoritative; a later save/replay can repair the boot snapshot.
    if (isDeepStrictEqual(readUiMirror(), saved)) return;
    try { await writeJsonAtomically(uiStateFile, saved); }
    catch (failure) { console.warn("AeLocalizer could not update the UI snapshot", failure.message); }
  }

  const invalidUiState = message => reject("invalid_ui_state", message);
  function parseUiPatch(body) {
    if (!isPlainJsonObject(body)) throw invalidUiState("界面状态应为 JSON 对象。");
    const updates = new Map();
    const { requestId, clientId, clientRequestSeq, baseVersions = {}, baseCommitTokens = {} } = body;
    if (own(body, "requestId") && !validId(requestId)) throw invalidUiState("requestId 应为 1 到 128 字符的非空字符串。");
    if ((clientId !== undefined && !validId(clientId)) ||
        (clientRequestSeq !== undefined && (!requestId || !validId(clientId) || !stamp(clientRequestSeq) || !clientRequestSeq))) {
      throw invalidUiState("界面状态客户端序号无效。");
    }
    function pages(value) {
      if (!Array.isArray(value) || value.some(page => !detachablePages.has(page))) {
        throw invalidUiState("detachedPages 应为支持独立面板的页面 ID 数组。");
      }
      return [...new Set(value)];
    }
    function checkObject(field, value) {
      const limit = uiStateObjectLimits[field];
      if (!validUiStateObject(value, limit)) throw invalidUiState(`${field} 应为 null 或不超过 ${limit} 字节的 JSON 对象。`);
    }
    function addUpdate(field, update) {
      if (updates.has(field)) throw invalidUiState(`${field} 不能同时提交整字段与增量更新。`);
      updates.set(field, update);
    }
    for (const [field, value] of Object.entries(body)) {
      if (["requestId", "expectedWorkspaceEpoch", "clientId", "clientRequestSeq", "baseVersions", "baseCommitTokens"].includes(field)) continue;
      if (field === "detachedPages") {
        const list = pages(value);
        addUpdate(field, () => list);
      } else if (field === "detachedPagesOps") {
        if (!isPlainJsonObject(value) || Object.keys(value).some(key => key !== "add" && key !== "remove")) {
          throw invalidUiState("detachedPagesOps 仅支持 add 和 remove。");
        }
        const add = own(value, "add") ? pages(value.add) : [];
        const remove = new Set(own(value, "remove") ? pages(value.remove) : []);
        addUpdate("detachedPages", current => [...new Set([...current, ...add])].filter(page => !remove.has(page)));
      } else if (field === "appearancePatch" || field === "clockPrefsPatch") {
        const target = field.slice(0, -5);
        if (!isPlainJsonObject(value)) throw invalidUiState(`${field} 应为 JSON 对象。`);
        checkObject(target, value);
        addUpdate(target, current => {
          if (!Object.keys(value).length) return current;
          const merged = { ...current, ...value };
          checkObject(target, merged);
          return merged;
        });
      } else if (own(uiStateObjectLimits, field)) {
        checkObject(field, value);
        addUpdate(field, () => value);
      } else {
        throw invalidUiState("界面状态包含不支持的字段。");
      }
    }
    return { requestId, baseVersions, baseCommitTokens, updates };
  }

  function saveUiState(body) {
    const receiptOnly = body?.receiptOnly === true;
    return editUiState((saved, state, initialize, skipWrite) => {
      if (body?.expectedWorkspaceEpoch !== saved.workspaceEpoch) throw epochMismatch(saved);
      if (receiptOnly && (!validId(body.requestId) || Object.keys(body).some(key =>
        !["requestId", "expectedWorkspaceEpoch", "receiptOnly"].includes(key)))) {
        throw invalidUiState("回执核对只接受原请求 ID 和工作区代号。");
      }
      const { requestId, baseVersions, baseCommitTokens, updates } = receiptOnly ? body : parseUiPatch(body);
      const receipts = state.uiStateReceipts ?? [];
      const existing = requestId && receipts.find(receipt => receipt.requestId === requestId);
      if (existing) {
        skipWrite();
        return { ...existing, replayed: true };
      }
      const processed = state.uiStateProcessed ?? receipts.map(receipt => receipt.requestId);
      if (requestId && processed.includes(requestId)) throw expiredReceipt(saved);
      if (receiptOnly) {
        // Absence is not proof that a legacy request never committed (e.g. a
        // same-generation backup may not contain the original history).
        skipWrite();
        return null;
      }
      const hasCasMaps = isPlainJsonObject(baseVersions) && isPlainJsonObject(baseCommitTokens);
      if (!hasCasMaps && !updates.size) throw invalidUiState("字段版本与提交令牌应为 JSON 对象。");
      if (hasCasMaps) {
        if (Object.entries(baseVersions).some(([field, version]) =>
          !uiStateFields.includes(field) || (!updates.has(field) && !stamp(version)))) {
          throw invalidUiState("baseVersions 应为有效的字段版本号。");
        }
        if (Object.entries(baseCommitTokens).some(([field, token]) =>
          !uiStateFields.includes(field) || (!updates.has(field) && (!validId(token) || !own(baseVersions, field))))) {
          throw invalidUiState("baseCommitTokens 必须与相应的字段版本一起提交。");
        }
      }
      // Normalization gives this transaction fresh version/token maps. Both
      // checks compare against validated values, including for no-op patches.
      let changed = false;
      const appliedFields = [], rejectedFields = [];
      for (const [field, update] of updates) {
        if (!hasCasMaps || (field === "projectTime" && state.timerAuthority) ||
            !own(baseVersions, field) || baseVersions[field] !== saved.fieldVersions[field] ||
            !own(baseCommitTokens, field) || baseCommitTokens[field] !== saved.fieldCommitTokens[field]) {
          rejectedFields.push(field);
          continue;
        }
        const next = update(saved[field]);
        appliedFields.push(field);
        if (!isDeepStrictEqual(saved[field], next)) {
          saved[field] = next;
          saved.fieldVersions[field]++;
          saved.fieldCommitTokens[field] = randomToken();
          changed = true;
        }
      }
      if (changed) saved.revision++;
      if (changed || initialize) state.uiState = saved;
      const receipt = { ...saved, appliedFields, rejectedFields };
      if (requestId) {
        receipt.requestId = requestId;
        // Keep the IDs (including CAS rejections) after the full snapshots expire.
        processed.push(requestId);
        state.uiStateProcessed = processed;
        state.uiStateReceipts = appendReceipt(receipts, receipt);
      } else if (!changed && !initialize) skipWrite();
      return receipt;
    }, !receiptOnly);
  }

  const timerInvalid = () => reject("invalid_timer_state", "工程计时请求无效。");
  const timerRecord = value => isPlainJsonObject(value) ? value : {};

  function timerLedger(value, cursor, paused) {
    const { timer, daily, projects } = timerRecord(value);
    const bounded = row => isPlainJsonObject(row) && jsonBytes(row) <= 4096 ? row : {};
    const ledger = { timer: { ...bounded(timer), cursor, paused }, daily: bounded(daily), projects: {} };
    const entries = Object.entries(timerRecord(projects)).filter(([, row]) => isPlainJsonObject(row));
    const updated = row => Number.isFinite(row.updatedAt) ? row.updatedAt : 0;
    entries.sort(([a, left], [b, right]) => updated(right) - updated(left) || (a < b ? -1 : 1));
    // Count each encoded key, colon, value and separator once, including UTF-8 escapes.
    let remaining = 26_000 - jsonBytes(ledger);
    const kept = [];
    for (const [key, row] of entries.slice(0, 40)) {
      const bytes = jsonBytes(key) + 1 + jsonBytes(row) + (kept.length ? 1 : 0);
      if (bytes > remaining) continue;
      kept.push([key, row]);
      remaining -= bytes;
    }
    ledger.projects = Object.fromEntries(kept);
    return ledger;
  }

  function initialTimer(saved) {
    const legacy = saved.projectTime?.timer;
    return { ownerId: null, priority: 0, epoch: 0, expiresAt: 0,
      cursor: typeof legacy?.cursor === "number" && legacy.cursor >= 0 ? legacy.cursor : 0,
      paused: legacy?.paused === true, controlAck: [] };
  }

  // The initial stream is scoped by (workspaceEpoch, clientId). Its epoch
  // can be returned before that client has any persisted stream state.
  const initialStreamEpoch = workspaceEpoch => `${workspaceEpoch}:initial`;
  const commandClient = (lease, clientId) => validId(clientId) && own(lease.commandClients ?? {}, clientId) ?
    lease.commandClients[clientId] : undefined;
  function streamStatus(lease, workspaceEpoch, clientId) {
    const client = commandClient(lease, clientId);
    return { commandStreamEpoch: client?.commandStreamEpoch ?? initialStreamEpoch(workspaceEpoch),
      nextExpectedSeq: client ? client.nextExpectedSeq : 1,
      stagedSeqs: (client?.stagedCommands ?? []).map(command => command.clientCommandSeq).sort((a, b) => a - b) };
  }
  function checkCommandStream(expected, authority) {
    if (expected !== authority.commandStreamEpoch) {
      throw syncConflict("timer_command_stream_mismatch", "工程计时命令流已废止，请同步当前命令流。", authority);
    }
  }

  function timerOperation(operation, { clientId, expectedWorkspaceEpoch, requireEpoch = true }) {
    return editUiState((saved, state, initialize, skipWrite) => {
      const lease = state.timerAuthority ?? initialTimer(saved);
      if (!Array.isArray(lease.controlAck)) lease.controlAck = [];
      const authority = () => ({ workspaceEpoch: saved.workspaceEpoch, ownerId: lease.ownerId, epoch: lease.epoch,
        expiresAt: lease.expiresAt, cursor: lease.cursor, paused: lease.paused, projectTime: saved.projectTime,
        projectTimeCommitToken: saved.fieldCommitTokens.projectTime, controlAck: lease.controlAck,
        ...streamStatus(lease, saved.workspaceEpoch, clientId) });
      if (requireEpoch && expectedWorkspaceEpoch !== saved.workspaceEpoch) throw epochMismatch(authority());
      const { write = true, receipt } = operation(lease, saved, authority) ?? {};
      if (!write && !initialize) skipWrite();
      else {
        state.uiState = saved;
        state.timerAuthority = lease;
      }
      return receipt ?? authority();
    });
  }

  function advanceTimerEpoch(lease) {
    lease.epoch = lease.epoch < Number.MAX_SAFE_INTEGER && stamp(lease.epoch) ? lease.epoch + 1 : 1;
  }

  // Only a fresh checkpoint may replace the ledger. Control commands and cursor
  // rotation preserve historical projects, including entries beyond the new ledger limit.
  function advanceTimer(saved, lease, { projectTime, paused, action, projectKey } = {}) {
    const rotated = !stamp(lease.cursor) || lease.cursor >= cursorRotation;
    if (rotated) advanceTimerEpoch(lease);
    lease.cursor = rotated ? 0 : lease.cursor + 1;
    if (projectTime && !rotated) {
      lease.paused = paused ?? lease.paused;
      saved.projectTime = timerLedger(projectTime, lease.cursor, lease.paused);
    } else {
      if (action === "pause" || action === "resume") lease.paused = action === "pause";
      const old = saved.projectTime;
      const timer = { ...timerRecord(old?.timer), cursor: lease.cursor, paused: lease.paused };
      if (action === "reset") Object.assign(timer, { sessionSeconds: 0, sessionEpoch: lease.cursor });
      let projects = timerRecord(old?.projects);
      if (action === "removeProject") {
        projects = { ...projects };
        delete projects[projectKey];
      }
      saved.projectTime = { ...old, timer, daily: timerRecord(old?.daily), projects };
    }
    saved.revision++;
    saved.fieldVersions.projectTime++;
    saved.fieldCommitTokens.projectTime = randomToken();
    return rotated;
  }

  function timerLease(body) {
    const { clientId, priority = 0, resetCommandStream, expectedWorkspaceEpoch, commandStreamEpoch } = timerRecord(body);
    if (!validId(clientId) || !stamp(priority) || (resetCommandStream !== undefined && typeof resetCommandStream !== "boolean")) {
      throw timerInvalid();
    }
    return timerOperation((lease, saved, authority) => {
      if (resetCommandStream) {
        checkCommandStream(commandStreamEpoch, authority());
        const client = commandClient(lease, clientId);
        lease.processedCommands = [...new Set([...(lease.processedCommands ?? lease.controlAck),
          ...(client?.stagedCommands ?? []).map(command => command.commandId)])];
        lease.commandClients = { ...lease.commandClients, [clientId]: {
          commandStreamEpoch: randomToken(), nextExpectedSeq: 1, stagedCommands: [],
        } };
        // A stream reset is independent of acquiring or renewing the timer lease.
        return;
      }
      const now = Date.now();
      if (lease.expiresAt <= now || lease.ownerId === null || (lease.ownerId !== clientId && priority > lease.priority)) {
        lease.ownerId = clientId;
        advanceTimerEpoch(lease);
      } else if (lease.ownerId !== clientId) return { write: false };
      lease.priority = priority;
      lease.expiresAt = now + 5000;
      // An unsafe stored cursor cannot even be echoed in a valid checkpoint.
      if (!stamp(lease.cursor) || lease.cursor === Number.MAX_SAFE_INTEGER) advanceTimer(saved, lease);
    }, { clientId, expectedWorkspaceEpoch, requireEpoch: resetCommandStream === true || expectedWorkspaceEpoch !== undefined });
  }

  function timerCheckpoint(body) {
    const { clientId, epoch, expectedCursor, nextCursor, projectTime, paused, commandId,
      expectedWorkspaceEpoch, expectedProjectTimeCommitToken } = timerRecord(body);
    return timerOperation((lease, saved, authority) => {
      if (expectedProjectTimeCommitToken !== saved.fieldCommitTokens.projectTime) {
        throw syncConflict("timer_lease_stale", "工程计时账本已更新。", authority());
      }
      if (!validId(clientId) || !isPlainJsonObject(projectTime) || !stamp(epoch) ||
          (paused !== undefined && typeof paused !== "boolean") || (commandId !== undefined && !validId(commandId))) throw timerInvalid();
      if (!stamp(expectedCursor) || !stamp(nextCursor) || nextCursor !== expectedCursor + 1) {
        throw reject("invalid_timer_cursor", "工程计时游标必须逐次递增。");
      }
      if (lease.ownerId !== clientId || lease.epoch !== epoch || lease.cursor !== expectedCursor || lease.expiresAt <= Date.now()) {
        throw syncConflict("timer_lease_stale", "工程计时租约或检查点已更新。", authority());
      }
      const rotated = advanceTimer(saved, lease, { projectTime, paused });
      if (rotated) return { receipt: { ...authority(), cursorRotated: true } };
      // Correlation only. Checkpoints never acknowledge controls.
      if (commandId !== undefined) return { receipt: { ...authority(), commandId } };
    }, { clientId, expectedWorkspaceEpoch });
  }

  function timerControl(body) {
    const { commandId, action, projectKey, clientId, clientCommandSeq, expectedWorkspaceEpoch, commandStreamEpoch } = timerRecord(body);
    return timerOperation((lease, saved, authority) => {
      if (!validId(commandId) || !["pause", "resume", "reset", "removeProject"].includes(action) ||
          (action === "removeProject" && (typeof projectKey !== "string" || !projectKey.trim() || projectKey.length > 4096)) ||
          (clientId !== undefined && !validId(clientId)) ||
          (clientCommandSeq !== undefined && (!validId(clientId) || !stamp(clientCommandSeq) || !clientCommandSeq)) ||
          (commandStreamEpoch !== undefined && (!validId(clientId) || clientCommandSeq === undefined))) throw timerInvalid();
      const initial = initialStreamEpoch(saved.workspaceEpoch);
      checkCommandStream(commandStreamEpoch === undefined ? initial : commandStreamEpoch, authority());
      const receipts = lease.controlReceipts ?? [];
      const existing = receipts.find(receipt => receipt.commandId === commandId);
      if (existing) {
        if ((existing.commandStreamEpoch ?? initial) !== (commandStreamEpoch ?? initial)) throw expiredReceipt(authority());
        // Replay the execution acknowledgement, but pair the ledger and token with live authority.
        return { write: false, receipt: { ...authority(), status: "applied", commandId } };
      }
      const processed = lease.processedCommands ?? lease.controlAck;
      if (processed.includes(commandId)) throw expiredReceipt(authority());

      const clients = lease.commandClients ?? {};
      const conflict = () => syncConflict("timer_command_conflict", "工程计时命令 ID 或序号已被占用。", authority());
      const command = { commandId, action, ...(action === "removeProject" ? { projectKey } : {}), clientCommandSeq };
      const staged = () => ({ ...authority(), status: "staged", commandId });
      const client = clientCommandSeq === undefined ? undefined : commandClient(lease, clientId) ??
        { commandStreamEpoch: initial, nextExpectedSeq: 1, stagedCommands: [] };
      if (client && (client.nextExpectedSeq === null || clientCommandSeq < client.nextExpectedSeq)) throw expiredReceipt(authority());
      for (const [owner, queue] of Object.entries(clients)) {
        const prior = queue.stagedCommands.find(item => item.commandId === commandId);
        if (!prior) continue;
        if (owner !== clientId || prior.clientCommandSeq !== clientCommandSeq || prior.action !== action || prior.projectKey !== command.projectKey) {
          throw conflict();
        }
        return { write: false, receipt: staged() };
      }
      if (client && !own(clients, clientId)) {
        Object.defineProperty(clients, clientId, { value: client, enumerable: true });
        lease.commandClients = clients;
      }
      if (client && clientCommandSeq > client.nextExpectedSeq) {
        if (client.stagedCommands.some(item => item.clientCommandSeq === clientCommandSeq)) throw conflict();
        if (client.stagedCommands.length >= timerQueueLimit) {
          throw syncConflict("timer_queue_full", "工程计时乱序队列已满，请先补交缺失的命令。", authority());
        }
        if (!stamp(lease.cursor)) advanceTimer(saved, lease);
        client.stagedCommands.push(command);
        return { receipt: staged() };
      }

      const receipt = id => ({ ...authority(), status: "applied", commandId: id });
      lease.processedCommands ??= [...processed];
      let ready = command;
      for (;;) {
        advanceTimer(saved, lease, ready);
        lease.controlAck = [...lease.controlAck.slice(1 - receiptWindow), ready.commandId];
        lease.processedCommands.push(ready.commandId);
        if (!client) break;
        const seq = ready.clientCommandSeq;
        client.nextExpectedSeq = seq < Number.MAX_SAFE_INTEGER ? seq + 1 : null;
        if (ready !== command) receipts.push(receipt(ready.commandId));
        const next = client.stagedCommands.findIndex(item => item.clientCommandSeq === client.nextExpectedSeq);
        if (next < 0) break;
        [ready] = client.stagedCommands.splice(next, 1);
      }
      // The gap-closing call sees the final ledger. Trim the entire contiguous batch once.
      const result = receipt(commandId);
      lease.controlReceipts = appendReceipt(receipts, result);
      return { receipt: result };
    }, { clientId, expectedWorkspaceEpoch });
  }

  async function library(state) {
    state ??= await readStateAsync();
    return shareRequest(scans, state, () => scanLibrary(state));
  }

  async function scanLibrary(state) {
    const folderLists = libraryFolderLists(state);
    const directories = libraryDirectories(folderLists);
    const kindsByDirectory = new Map();
    for (const category of folderCategories) {
      for (const directory of folderLists[category]) {
        const key = directoryKey(directory);
        const entry = kindsByDirectory.get(key) || { directory, kinds: new Set() };
        for (const kind of category === "all" ? assetKinds : [category]) entry.kinds.add(kind);
        kindsByDirectory.set(key, entry);
      }
    }
    const scansByRoot = [...kindsByDirectory.values()];
    const batches = await Promise.all([
      ...scansByRoot.map(({ directory, kinds }) => listDirectory(directory, kinds, scheduleFile)),
      readLibraryFiles(state.paths, scheduleFile),
    ]);
    // A previous generation may finish after a binding change in another panel.
    const current = await readStateAsync();
    if (state !== current) return library(current);
    const byId = new Map();
    for (const rows of batches) for (const row of rows) byId.set(row.id, row);
    const roots = scansByRoot.map(entry => entry.directory).sort((a, b) => b.length - a.length);
    const foldersByPath = new Map();
    const items = [];
    libraryPaths.clear();
    for (const row of byId.values()) {
      libraryPaths.set(row.id, row.path);
      const folderPath = path.dirname(row.path), key = normalize(folderPath);
      let group = foldersByPath.get(key);
      // A category binding may override the common root for one kind in a mixed folder.
      let location = group?.kinds.get(row.kind);
      if (!location) {
        const file = normalize(row.path), contains = directory => within(normalize(directory), file);
        const base = folderLists[row.kind].find(contains) || roots.find(contains);
        const folder = base ? path.relative(base, folderPath).split(path.sep).join("/") : path.basename(folderPath);
        const folderName = folder || (base ? path.basename(base) || base.replace(/[\\/]+$/, "") || base : "未分类");
        location = { folder, folderName };
        if (!group) {
          group = { path: folderPath, name: folderName, count: 0, kinds: new Map() };
          foldersByPath.set(key, group);
        }
        group.kinds.set(row.kind, location);
      }
      group.count++;
      const item = withAssetMetadata(row, state.metadata[row.id]);
      item.folderPath = folderPath;
      items.push(Object.assign(item, location));
    }
    const folders = [...foldersByPath.values()]
      .map(group => ({ ...group, kinds: assetKinds.filter(kind => group.kinds.has(kind)) }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
    return { directories, items, folders, folderLists };
  }

  const missingAsset = () => reject("asset_missing", "素材不在当前库中。", 404);

  async function boundAsset(id, file, listed = false) {
    // A prior listing is only a path hint. Resolve the file before reading the latest bindings.
    let item;
    try { item = await fileInfo(file); }
    catch (failure) {
      if (!listed) throw notCommitted(failure);
      if (["file_missing", "unsupported_asset"].includes(failure.code)) throw missingAsset();
      throw failure;
    }
    const state = await readStateAsync();
    if (item.id !== id || !assetInLibrary(state, item)) throw missingAsset();
    return withAssetMetadata(item, state.metadata[id]);
  }

  async function libraryAsset(id, state) {
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw missingAsset();
    if (!libraryPaths.has(id)) await library(state);
    const file = libraryPaths.get(id);
    if (!file) throw missingAsset();
    return boundAsset(id, file, true);
  }

  async function videoAsset(id) {
    const item = await libraryAsset(id);
    if (item.kind !== "video") throw reject("unsupported_asset", "请选择素材库中的视频。");
    return item;
  }

  // 效果没有独立预设文件。用 AE 的稳定标识生成独立键，译名与分组变化不影响关联预览。
  function effectAsset(effectMatch, state) {
    if (typeof effectMatch !== "string" || !effectMatch.trim() || /[\x00-\x1f]/.test(effectMatch)) {
      throw reject("invalid_effect", "请选择 AE 中的有效效果。");
    }
    const id = hash("effect\0" + effectMatch);
    return withAssetMetadata({ id, effectMatch, kind: "preset", path: "", name: effectMatch, size: 0, modified: 0 }, state.metadata[id]);
  }

  async function previewTarget(body) {
    if (body.effectMatch === undefined) return libraryAsset(body.id);
    const effect = effectAsset(body.effectMatch, await readStateAsync());
    if (body.id !== effect.id) throw reject("invalid_effect", "效果标识已变化，请刷新后重试。");
    return effect;
  }

  async function previewSource({ sampleKind, samplePath, backgroundPath }) {
    if (!["text", "shape", "selectedLayer", "video"].includes(sampleKind)) {
      throw reject("invalid_sample", "请选择预览素材类型。");
    }
    async function mediaPath(file, imageOnly) {
      const source = await fileInfo(file);
      if (!source.size || (source.kind !== "image" && (imageOnly || source.kind !== "video"))) {
        throw reject("invalid_sample", imageOnly ? "请选择背景图片。" : "请选择视频或图片。");
      }
      if ([cache, thumbnailCache, renders, jobStore].some(directory => within(directory, source.path))) {
        throw reject("temporary_sample", "此文件位于可清理的缓存中，请先另存到素材目录再使用。");
      }
      return source.path;
    }
    return { sampleKind, samplePath: sampleKind === "video" ? await mediaPath(samplePath, false) : undefined,
      backgroundPath: backgroundPath ? await mediaPath(backgroundPath, true) : undefined };
  }

  async function changeFolders(body, action) {
    const category = body.category === undefined && action !== "set" ? "all" : body.category;
    if (!(action === "set" ? assetKinds : folderCategories).includes(category)) {
      throw reject("library_category_required", "请选择素材分类。");
    }
    const requested = assertPath(body.path);
    const directory = action === "remove"
      ? await fs.promises.realpath(requested).catch(failure => {
        if (!missingPath(failure)) console.warn("AeLocalizer removing unavailable folder by stored path", requested, failure.message);
        return requested;
      })
      : await preflight(() => selectedDirectory(requested));
    const keys = new Set([directoryKey(requested), directoryKey(directory)]);
    const matches = value => typeof value === "string" && keys.has(directoryKey(value));
    await updateState(state => {
      const lists = libraryFolderLists(state);
      if (action === "set") {
        lists[category] = [directory];
        state.directories = { ...state.directories, [category]: directory };
      } else if (action === "add") {
        if (!lists[category].some(matches)) lists[category].push(directory);
      } else {
        lists[category] = lists[category].filter(value => !matches(value));
        if (matches(state.directories?.[category])) delete state.directories[category];
        if (category === "all" && matches(state.directory)) delete state.directory;
      }
      state.folderLists = lists;
    });
    return library();
  }

  function registerAssets(paths, priorSideEffects = false) {
    return updateState(state => {
      const registered = new Set(state.paths.map(normalize));
      for (const file of paths) {
        const key = normalize(file);
        if (registered.has(key)) continue;
        registered.add(key);
        state.paths.push(file);
      }
    }, undefined, { priorSideEffects });
  }

  async function addAssets(paths) {
    if (!Array.isArray(paths) || !paths.length) throw reject("asset_path_missing", "请选择要添加的素材。");
    const rows = await preflight(() => Promise.all(paths.map(fileInfo)));
    await registerAssets(rows.map(row => row.path));
    return library();
  }

  async function saveLayerPreset({ name, preset }) {
    const safe = presetName(name);
    let data;
    try { if (isPresetObject(preset)) data = JSON.stringify(preset); }
    catch (cause) { throw Object.assign(reject("preset_invalid", "预设应为有效的 JSON 对象。"), { cause }); }
    if (!data) throw reject("preset_invalid", "预设应为有效的 JSON 对象。");
    if (Buffer.byteLength(data) > presetSizeLimit) throw reject("preset_too_large", "图层预设超过 2 MB。", 413);
    const [configured] = libraryFolderLists(await readStateAsync()).preset;
    const selected = configured && await selectedDirectory(configured).catch(failure => {
      if (!["directory_missing", "ENOENT"].includes(failure.code)) throw failure;
      console.warn("AeLocalizer preset folder unavailable, saving in workspace", configured, failure.message);
    });
    const directory = selected || path.join(root, "presets");
    requireWritable();
    const createdDirectory = !selected && await fs.promises.mkdir(directory, { recursive: true });
    const destination = await fs.promises.realpath(directory);
    for (let attempt = 0; attempt < 9999; attempt++) {
      const suffix = preset.version === 2 && preset.layer ? ".图层" : "";
      const file = path.join(destination, safe + (attempt ? "-" + (attempt + 1) : "") + suffix + presetExtension);
      let descriptor;
      try { descriptor = fs.openSync(file, "wx"); }
      catch (failure) {
        if (failure.code === "EEXIST") continue;
        throw failure;
      }
      try {
        try { fs.writeFileSync(descriptor, data, "utf8"); }
        finally { fs.closeSync(descriptor); }
        if (!selected) await registerAssets([file], true);
      } catch (failure) {
        await fs.promises.unlink(file);
        throw failure;
      }
      return { library: await library(), savedPath: file, savedId: hash(normalize(file)) };
    }
    const collision = error("preset_collision", "目录已有太多同名预设。", 409);
    throw createdDirectory ? collision : notCommitted(collision);
  }

  async function readLayerPreset({ id, path: file }) {
    const item = await boundAsset(id, file);
    if (path.extname(item.path).toLowerCase() !== presetExtension) throw error("preset_invalid", "请选择 .aelocpreset 图层预设。");
    // The inclusive end reads one extra byte to catch a file that grew after stat.
    const chunks = [];
    let size = 0;
    for await (const chunk of fs.createReadStream(item.path, { end: presetSizeLimit })) {
      size += chunk.length;
      if (size > presetSizeLimit) throw error("preset_too_large", "图层预设超过 2 MB。", 413);
      chunks.push(chunk);
    }
    let preset;
    try { preset = JSON.parse(Buffer.concat(chunks, size).toString("utf8").replace(/^\uFEFF/, "")); }
    catch (cause) { throw Object.assign(error("preset_invalid", "无法读取图层预设。", 422), { cause }); }
    if (!isPresetObject(preset)) throw error("preset_invalid", "无法读取图层预设。", 422);
    return { preset };
  }

  function runPreviewTool(executable, args, timeout, signal = drainSignal) {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const child = childProcess.spawn(executable, args, { windowsHide: true, stdio: "ignore" });
      let retry;
      function kill() {
        try { child.kill("SIGKILL"); }
        catch (failure) { console.warn("AeLocalizer could not stop the preview process", failure.message); }
      }
      function stop() {
        if (retry) return;
        retry = setInterval(kill, 1000);
        retry.unref?.();
        kill();
      }
      const timer = setTimeout(stop, timeout);
      signal?.addEventListener("abort", stop, { once: true });
      // Only close confirms exit, including when spawning fails.
      child.on("error", failure => console.warn("AeLocalizer preview process error", failure.message));
      child.once("close", code => {
        clearTimeout(timer);
        clearInterval(retry);
        signal?.removeEventListener("abort", stop);
        resolve(code === 0 && !signal?.aborted);
      });
      if (signal?.aborted) stop();
    });
  }

  async function cacheThumbnail(item, source, key, maxWidth, native) {
    const jpeg = source.kind === "video" || /\.jpe?g$/i.test(source.path);
    const output = path.join(thumbnailCache, key + (jpeg ? ".jpg" : ".png"));
    if (await nonempty(output)) return output;
    const nativeOutput = native && path.join(thumbnailCache, key + ".png");
    if (nativeOutput && await nonempty(nativeOutput)) return nativeOutput;
    return scheduleThumbnail(async () => {
      requireWritable();
      // The asset or a preset's linked file can change while an encoder slot is busy.
      const current = await readStateAsync();
      if (!item.effectMatch && !assetInLibrary(current, item)) throw missingAsset();
      const latest = item.kind === "preset" ? await presetMedia(current.metadata[item.id]) : await fileInfo(source.path);
      if (latest?.id !== source.id || latest.size !== source.size || latest.modified !== source.modified) {
        throw reject("asset_missing", "素材已变化，请刷新后重试。", 404);
      }
      return generateThumbnail(source, key, maxWidth, output, nativeOutput);
    });
  }

  async function generateThumbnail(source, key, maxWidth, output, nativeOutput) {
    const video = source.kind === "video", jpeg = output.endsWith(".jpg");
    requireWritable();
    await fs.promises.mkdir(thumbnailCache, { recursive: true });
    const stamp = path.join(thumbnailCache, key + "-" + randomToken(6));
    const maxHeight = Math.max(64, Math.round(maxWidth * 2 / 3));
    const scale = `scale='min(${maxWidth},iw)':'min(${maxHeight},ih)':force_original_aspect_ratio=decrease,setsar=1`;
    // Discard near-black frames before histogram sampling, including on short clips with black intros.
    const filters = video
      ? "blackframe=amount=0:threshold=32,metadata=select:key=lavfi.blackframe.pblack:value=98:function=less,thumbnail=24," + scale
      : scale;
    const encoding = jpeg ? ["-q:v", "4"] : ["-pix_fmt", "rgba"];
    const frame = (temporary, seek = []) => runPreviewTool(ffmpeg, ["-hide_banner", "-nostdin", "-v", "error", "-y",
      "-abort_on", "empty_output", "-protocol_whitelist", "file", "-threads", "1", ...seek, "-i", source.path,
      "-map", video ? "0:V:0" : "0:v:0", "-frames:v", "1", "-filter_threads", "1", "-vf", filters, ...encoding,
      "-threads", "1", "-update", "1", temporary], 10000);
    async function publish(destination, render) {
      const file = stamp + path.extname(destination);
      try {
        if (!await render(file) || !await nonempty(file)) return null;
        try { await fs.promises.rename(file, destination); }
        catch (failure) { if (!await nonempty(destination)) throw failure; }
        return destination;
      } finally { await fs.promises.rm(file, { force: true }); }
    }
    if (video && await publish(output, file => frame(file, ["-ss", "2"]))) return output;
    if (await publish(output, frame)) return output;
    // Windows Shell produces a 192×128 PNG when FFmpeg cannot decode the video.
    return nativeOutput ? publish(nativeOutput, file => runPreviewTool(shellHelper, ["--thumbnail", source.path, file], 5000)) : null;
  }

  async function assetThumbnail(body) {
    const { maxWidth = 360 } = body;
    if (!Number.isInteger(maxWidth) || maxWidth < 64 || maxWidth > 1920) {
      throw reject("invalid_thumbnail_size", "缩略图宽度需为 64 到 1920 的整数。");
    }
    const item = body.effectMatch === undefined ? await boundAsset(body.id, body.path) : await previewTarget(body);
    const source = item.kind === "preset" ? await presetMedia(item) : item;
    if (!source?.size || (source.kind !== "video" && source.kind !== "image")) return { path: null };
    if (item.kind === "preset" && source.kind === "image" && !fs.existsSync(ffmpeg)) return { path: source.path };
    const native = source.kind === "video" && maxWidth === 360 && Boolean(shellHelper && fs.existsSync(shellHelper));
    const key = hash(JSON.stringify([source.kind === "video" ? 3 : 2, source.id, source.size, source.modified, maxWidth, native]));
    return { path: await shareRequest(thumbnailRequests, key, () => cacheThumbnail(item, source, key, maxWidth, native)) };
  }

  const featured = new Map(curated.map(item => [item.id, { ...item, curated: true }]));
  function tutorials(state) {
    const rows = new Map(featured);
    for (const [id, row] of Object.entries(state.tutorials)) rows.set(id, { ...rows.get(id), ...row });
    return Array.from(rows.values(), row => tutorialView({ ...row, notes: row.notes ?? [] }));
  }

  function editTutorials(edit) {
    return updateState(state => {
      edit(state.tutorials);
      return tutorials(state);
    });
  }

  async function refreshTutorialMetadata({ id, ids }) {
    const requested = id === undefined ? ids : [id];
    if ((id !== undefined && ids !== undefined) || !Array.isArray(requested) || requested.length > 8 ||
        requested.some(value => typeof value !== "string" || !value.trim())) {
      throw reject("tutorial_metadata_invalid", "请选择最多 8 条教程。");
    }
    // Start all requested fetches in this turn. Merge into the latest state once they complete.
    const selected = tutorials(readState()).filter(item => item.vendor === "bilibili" && requested.includes(item.id) && !item.cover);
    const metadata = (await Promise.all(selected.map(async item => ({
      id: item.id, ...await fetchTutorialMetadata(item),
    })))).filter(item => item.cover || item.duration);

    if (!metadata.length) return tutorials(await readStateAsync());
    return editTutorials(rows => {
      for (const item of metadata) {
        // Merge into the current row after the network fetch so edits made meanwhile are kept.
        if (!rows[item.id] && !featured.has(item.id)) continue;
        const row = rows[item.id] ??= {};
        if (item.cover && !row.cover) row.cover = item.cover;
        if (item.duration && !row.duration) row.duration = item.duration;
      }
    });
  }

  function updateTutorial(body) {
    const { addNote, removeNoteId } = body;
    let note;
    if (addNote !== undefined) {
      const text = typeof addNote?.text === "string" ? addNote.text.trim() : "";
      if (!Number.isFinite(addNote?.time) || addNote.time < 0 || !text || [...text].length > 200) {
        throw reject("tutorial_note_invalid", "请输入有效的时间点和 1 到 200 字的笔记。");
      }
      note = { id: "n_" + randomToken(), time: addNote.time, text, createdAt: new Date().toISOString() };
    }
    if (removeNoteId !== undefined && typeof removeNoteId !== "string") {
      throw reject("tutorial_note_invalid", "请选择要删除的笔记。");
    }
    return editTutorials(rows => {
      const initial = featured.get(body.id);
      if (!initial && !own(rows, body.id)) throw reject("tutorial_missing", "找不到此教程。", 404);
      const row = rows[body.id] ??= {};
      if (typeof body.favorite === "boolean") row.favorite = body.favorite;
      if (Number.isFinite(body.progress) && body.progress >= 0) row.progress = Math.floor(body.progress);
      if (body.opened) row.lastOpenedAt = new Date().toISOString();
      if (note || removeNoteId !== undefined) {
        const notes = (row.notes ?? initial?.notes ?? []).filter(saved => saved.id !== removeNoteId);
        if (note) notes.push(note);
        row.notes = notes.sort((a, b) => a.time - b.time);
      }
    });
  }

  async function thumbnailVideo(input, output, full, signal) {
    if (!fs.existsSync(ffmpeg)) throw error("preview_unavailable", "本地预览需要 FFmpeg。", 503);
    const temporary = output.replace(/\.webm$/, "-" + randomToken(6) + ".webm");
    try {
      const converted = await runPreviewTool(ffmpeg, [...ffmpegOptions,
        ...(full ? ["-abort_on", "empty_output", ...inputOptions] : ["-protocol_whitelist", "file"]),
        "-i", input, ...(full ? [] : ["-t", "15"]), "-map", full ? "0:V:0" : "0:v:0", "-map", "0:a:0?",
        "-vf", "scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2", "-c:v", "libvpx-vp9",
        "-pix_fmt", "yuv420p", "-b:v", "0", "-crf", "35", "-deadline", "realtime", "-cpu-used", "6", "-c:a", "libopus",
        "-threads", "2", temporary], full ? 600_000 : 60_000, signal);
      if (signal?.aborted) throw error("service_draining", "本机服务正在关闭。", 503);
      if (!converted || !await nonempty(temporary)) throw error("preview_failed", "无法生成此文件的预览。", 422);
      await fs.promises.rename(temporary, output);
      return output;
    } finally {
      try { await retryFile(() => fs.promises.rm(temporary, { force: true }), 5, attempt => 20 * attempt); }
      catch (failure) {
        console.warn("AeLocalizer compatible output cleanup failed", temporary, failure.code, failure.message);
        throw failure;
      }
    }
  }

  async function compatibleVideo(item, full = true, runWrite = operation => operation()) {
    const key = hash(JSON.stringify([2, [item.id, item.size, item.modified], "shape", full ? "full" : null, null]));
    const directory = path.join(cache, key);
    const output = path.join(directory, "video.webm");
    if (await nonempty(output)) return output;
    return shareRequest(videoRequests, key, () => runWrite(signal => scheduleTranscode(async () => {
      requireWritable();
      await fs.promises.mkdir(directory, { recursive: true });
      return thumbnailVideo(item.path, output, full, signal || drainSignal);
    })));
  }

  async function presetMedia({ presetVideoPath, presetImagePath, presetPreviewKind } = {}) {
    const sources = [["video", presetVideoPath], ["image", presetImagePath]];
    if (presetPreviewKind === "image") sources.reverse();
    for (const [kind, file] of sources) {
      if (!file) continue;
      try {
        const info = await fileInfo(file);
        if (info.kind === kind && info.size) return info;
        console.warn("AeLocalizer invalid preset preview", file);
      } catch (failure) {
        console.warn("AeLocalizer unavailable preset preview", file, failure.message);
      }
    }
    return null;
  }

  function replacePresetMedia(state, id, field, output) {
    const row = state.metadata[id] ||= {};
    const old = row[field];
    row[field] = output;
    row.presetPreviewKind = field === "presetImagePath" || !output ? "image" : "video";
    if (!row.presetImagePath && !row.presetVideoPath) delete row.presetPreviewKind;
    if (typeof old !== "string" || ![cache, presetMediaDir].some(dir => normalize(path.dirname(old)) === normalize(dir))) return;
    const match = /^preset-(?:img-)?([a-f0-9]{64})-[a-f0-9]{12}\.(?:png|webm|mp4)$/i.exec(path.basename(old));
    if (match?.[1] !== id) return;
    const referenced = file => typeof file === "string" && normalize(path.resolve(file)) === normalize(old);
    if (state.paths.some(referenced) || Object.values(state.metadata).some(meta =>
      referenced(meta.presetVideoPath) || referenced(meta.presetImagePath) ||
      referenced(meta.samplePath) || referenced(meta.backgroundPath))) return;
    return old;
  }

  // Called under the workspace lock only after the replacement is durable.
  async function removeReplacedPreview(old) {
    if (!old) return;
    try {
      if (!(await fs.promises.lstat(path.dirname(old))).isDirectory() || !(await fs.promises.lstat(old)).isFile()) {
        console.warn("AeLocalizer retained redirected preset preview", old);
        return;
      }
      await fs.promises.unlink(old);
    } catch (failure) {
      if (failure.code !== "ENOENT") console.warn("AeLocalizer replaced preset media cleanup failed", old, failure.message);
    }
  }

  async function previewAsset(body) {
    const item = await previewTarget(body);
    if (item.kind === "audio" || item.kind === "image") return { path: item.path, kind: item.kind };
    if (item.kind === "preset") {
      const source = await presetMedia(item);
      if (source) return { kind: item.kind, mediaKind: source.kind, path: source.path };
      if (!item.presetVideoPath) {
        if (item.presetImagePath) throw reject("preset_image_missing", "找不到关联的预设参考图。", 404);
        throw reject("preset_video_unset", "请先为此预设选择预览视频。", 404);
      }
      throw reject("preset_video_missing", "找不到关联的预览视频，请重新选择。", 404);
    }
    return { kind: item.kind, path: await compatibleVideo(item, false) };
  }

  const renderFolder = /^ae-[a-z0-9]{6}$/i;
  const frameName = /^input-[1-9]\d*\.png$/i;
  const framePending = failure => ["file_missing", "ENOENT", "EBUSY", "preset_image_invalid"].includes(failure.code);
  const renderRootPath = async () => path.join(await fs.promises.realpath(root), "renders");
  const renderError = message => error("render_path_rejected", message);

  async function reservedRender(rawPath, pattern) {
    // Never consume aliases to other files, even when the alias resembles a reserved AE output.
    const input = assertPath(rawPath);
    const renderRoot = await renderRootPath();
    const requested = [renders, renderRoot].map(directory => path.relative(directory, input).split(path.sep))
      .find(parts => parts.length === 2 && renderFolder.test(parts[0]) && pattern.test(parts[1]));
    const invalid = () => renderError("请使用工作区为 AE 分配的临时渲染文件。");
    if (!requested) throw invalid();
    const raw = await fileInfo(input);
    const expected = path.join(renderRoot, ...requested);
    if (normalize(expected) !== normalize(raw.path)) throw invalid();
    const reservation = await renderReservation(path.dirname(raw.path));
    const slot = renderSlot(reservation, path.basename(raw.path));
    if (!slot || !reservation.active.includes(slot)) throw invalid();
    raw.version = (await renderFile(raw.path)).version;
    return raw;
  }

  async function savePresetMedia(item, raw, field, filename, body, convert) {
    const source = body.source ? await preflight(() => previewSource(body.source)) : undefined;
    const key = normalize(raw.path);
    if (encodingRenders.has(key)) throw reject("preset_preview_busy", "此预设预览正在处理。", 409);
    requireWritable();
    const output = path.join(presetMediaDir, filename);
    encodingRenders.add(key);
    let cleanupWarning;
    try {
      await fs.promises.mkdir(presetMediaDir, { recursive: true });
      if (!(await fs.promises.lstat(presetMediaDir)).isDirectory()) {
        throw reject("preset_directory_invalid", "预设媒体目录不能是链接。");
      }
      try {
        const schedule = field === "presetVideoPath" ? scheduleTranscode : scheduleThumbnail;
        await schedule(() => { requireWritable(); return convert(output); });
      } catch (failure) {
        // The failure is uncommitted only if removal of this unpublished output succeeds.
        try { await fs.promises.rm(output, { force: true }); }
        catch (cleanup) {
          console.warn("AeLocalizer preset staging cleanup failed", cleanup.message);
          throw failure;
        }
        throw notCommitted(failure);
      }
      // Once publication starts, metadata may already reference this file even on failure.
      await updateState(state => {
        if (!item.effectMatch && (!assetInLibrary(state, item) || !fs.existsSync(item.path))) {
          throw error("asset_missing", "素材不在当前库中。", 404);
        }
        if (!fs.existsSync(output)) throw error("preset_preview_missing", "预览文件已被清理，请重新生成。");
        if (source) Object.assign(state.metadata[item.id] ||= {}, source);
        return replacePresetMedia(state, item.id, field, output);
      }, removeReplacedPreview, { priorSideEffects: true });
      try { await releaseRenders([raw.path], raw.version); }
      catch (failure) {
        if (failure.code !== "ENOENT") {
          cleanupWarning = "预设媒体已保存，但未能清理 AE 临时渲染文件。";
          console.warn("AeLocalizer preset render cleanup failed", failure.message);
        }
      }
    } finally {
      encodingRenders.delete(key);
    }
    // 队列中的每一项只返回更新行，避免重复遍历素材目录。
    const result = item.effectMatch || body.compact === true ? { item: await previewTarget(body) } : await library();
    return cleanupWarning ? { ...result, cleanupWarning } : result;
  }

  async function renderPresetPreview(body) {
    const { id, rawPath } = body;
    const item = await previewTarget(body);
    if (item.kind !== "preset") throw reject("preset_video_invalid", "只有图层预设可以生成预览视频。");
    const raw = await preflight(() => reservedRender(rawPath, /^input-[1-9]\d*\.(?:avi|mov|mp4|mxf)$/i));
    const presetEncoder = fs.existsSync(ffmpeg) ? await probeEncoder() : undefined;
    if (!presetEncoder) throw reject("preset_preview_unavailable", unavailableEncoder(presetEncoder), 503);
    const vp9 = presetEncoder === "libvpx-vp9";
    const filename = `preset-${id}-${randomToken(6)}.${vp9 ? "webm" : "mp4"}`;
    return savePresetMedia(item, raw, "presetVideoPath", filename, body, async output => {
      // Lower the quality for large clips so the byte limit never cuts the loop short.
      for (const crf of vp9 ? [36, 48] : [28, 38, 48]) {
        const converted = await runPreviewTool(ffmpeg, [...ffmpegOptions, "-abort_on", "empty_output", ...inputOptions, "-i", raw.path,
          "-map", "0:V:0", "-an", "-vf", "fps=24,scale=-2:480,setsar=1", "-c:v", presetEncoder,
          "-pix_fmt", "yuv420p", "-crf", String(crf), ...(vp9 ? ["-b:v", "0", "-deadline", "realtime", "-cpu-used", "6"] :
            ["-preset", "veryfast", "-movflags", "+faststart"]), "-threads", "2", output], 60_000);
        const encoded = converted && await fs.promises.stat(output).catch(() => null);
        if (!encoded?.size) throw error("preset_preview_failed", "无法转码 AE 生成的预设预览。", 422);
        if (encoded.size <= presetPreviewLimit) return;
      }
      throw error("preset_preview_too_large", "预设预览超过 2 MB，请缩短渲染时长。", 422);
    });
  }

  function checkPresetPng(file) {
    return withInput(file, async input => {
      const { size } = await input.stat();
      const header = Buffer.alloc(24);
      const end = Buffer.alloc(12);
      if (size < 45 || (await input.read(header, 0, header.length, 0)).bytesRead !== header.length ||
          header.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
          !header.readUInt32BE(16) || !header.readUInt32BE(20) ||
          (await input.read(end, 0, end.length, size - end.length)).bytesRead !== end.length ||
          end.toString("hex") !== "0000000049454e44ae426082") {
        throw error("preset_image_invalid", "AE 参考图不是有效的 PNG 文件。", 422);
      }
      return size;
    });
  }

  async function readPresetFrame(rawPath) {
    const raw = await reservedRender(rawPath, frameName);
    return { raw, size: await checkPresetPng(raw.path) };
  }

  async function waitPresetFrame({ rawPath }) {
    const parts = path.relative(renders, assertPath(rawPath)).split(path.sep);
    if (parts.length !== 2 || !renderFolder.test(parts[0]) || !frameName.test(parts[1]) ||
        normalize(await fs.promises.realpath(path.dirname(rawPath))) !== normalize(path.join(await renderRootPath(), parts[0]))) {
      throw renderError("请选择工作区分配的预设参考图。");
    }
    // AE may start writing after the script returns. Subscribe before checking the existing file.
    let deadline, inspect;
    try {
      return await new Promise((resolve, reject) => {
        inspect = () => readPresetFrame(rawPath).then(() => resolve({ path: rawPath }), failure => {
          if (!framePending(failure)) reject(failure);
        });
        deadline = setTimeout(() => reject(error("render_failed", "未收到完整的预设参考图，请检查视频解码和写入权限。", 422)), 45_000);
        fs.watchFile(rawPath, { interval: 100 }, inspect);
        inspect();
      });
    } finally {
      clearTimeout(deadline);
      fs.unwatchFile(rawPath, inspect);
    }
  }

  async function savePresetImage(body) {
    const { id, rawPath } = body;
    const item = await previewTarget(body);
    if (item.kind !== "preset") throw reject("preset_image_invalid", "只有图层预设可以关联参考图。");
    const { raw, size } = await preflight(() => retryFile(() => readPresetFrame(rawPath), 4, () => 25, framePending));
    const filename = `preset-img-${id}-${randomToken(6)}.png`;
    const tooLarge = () => error("preset_image_too_large", "预设参考图超过 4 MB。", 422);
    const canConvert = fs.existsSync(ffmpeg);
    if (!canConvert && size > presetImageLimit) throw notCommitted(tooLarge());
    return savePresetMedia(item, raw, "presetImagePath", filename, body, async output => {
      if (canConvert) {
        const converted = await runPreviewTool(ffmpeg, [...ffmpegOptions, "-abort_on", "empty_output", "-protocol_whitelist", "file",
          "-f", "png_pipe", "-threads", "1", "-i", raw.path, "-map", "0:v:0", "-frames:v", "1",
          "-filter_threads", "1", "-vf", "scale='min(640,iw)':-1,setsar=1", "-pix_fmt", "rgba",
          "-threads", "1", "-compression_level", "9", "-update", "1", output], 10_000);
        if (!converted) throw error("preset_image_failed", "无法压缩 AE 生成的预设参考图。", 422);
      } else {
        await fs.promises.copyFile(raw.path, output, fs.constants.COPYFILE_EXCL);
      }
      if (await checkPresetPng(output) > presetImageLimit) throw tooLarge();
    });
  }

  // Store ownership outside the AE output directory. AE may change the extension
  // or produce a numbered still, so only the actual submitted path is released.
  const renderRecord = directory => path.join(renderRecords, path.basename(directory) + ".json");
  async function renderDirectoryId(directory) {
    const info = await fs.promises.lstat(directory, bigintStats);
    if (!info.isDirectory() || !info.ino) throw renderError("无法确认渲染目录身份。");
    return [info.dev, info.ino, info.birthtimeNs].join(":");
  }

  async function renderFile(file) {
    const info = await fs.promises.lstat(file, bigintStats);
    if (!info.isFile() || !info.ino) throw renderError("无法确认渲染文件身份。");
    const version = [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs, info.ctimeNs].join(":");
    return { size: Number(info.size), version, modified: Number(info.mtimeMs) };
  }

  async function renderReservation(directory) {
    const file = renderRecord(directory);
    if (!(await diskEntry(renderRecords))?.isDirectory() || !(await diskEntry(file))?.isFile()) return;
    const record = JSON.parse(await fs.promises.readFile(file, "utf8"));
    if (record?.version !== 1 || !validId(record.session) || !Array.isArray(record.active) ||
        !Array.isArray(record.expected) || !Array.isArray(record.released) ||
        record.directoryId !== await renderDirectoryId(directory)) return;
    return record;
  }

  function renderSlot(record, name) {
    const match = /^input-([1-9]\d*)(\.(?:avi|mov|mp4|mxf|wav|aiff?|png)|-still-\d+\.(?:png|tiff?))$/i.exec(name);
    if (!record || !match) return;
    const slot = record.expected[Number(match[1]) - 1];
    if (typeof slot !== "string" || !slot.startsWith("input-" + match[1] + ".")) return;
    if (slot.endsWith(".png")) return name.toLowerCase() === slot ? slot : undefined;
    if (slot.endsWith(".wav")) return /^\.(?:wav|aiff?)$/i.test(match[2]) ? slot : undefined;
    if (/\.(avi|mov)$/.test(slot) && match[2].toLowerCase() !== ".png") return slot;
  }

  async function releaseRenders(paths, consumedVersion) {
    const files = paths.filter(file => typeof file === "string" && renderFolder.test(path.basename(path.dirname(file))));
    if (!files.length) return;
    await withWorkspaceLock(async () => {
      const physical = await renderRootPath();
      if (!(await diskEntry(physical))?.isDirectory()) return;
      const records = new Map();
      for (const file of files) {
        const parent = path.dirname(file);
        if (![normalize(renders), normalize(physical)].includes(normalize(path.dirname(parent)))) continue;
        const directory = path.join(physical, path.basename(parent)), name = path.basename(file);
        const record = records.get(directory) || await renderReservation(directory);
        const slot = renderSlot(record, name);
        const index = slot ? record.active.indexOf(slot) : -1;
        if (index < 0) {
          if (consumedVersion) throw renderError("预留渲染目录已变化。");
          continue;
        }
        const { version } = await renderFile(file);
        if (consumedVersion && version !== consumedVersion) throw renderError("预设渲染文件已变化。");
        record.active.splice(index, 1);
        record.released.push({ name, version });
        records.set(directory, record);
      }
      for (const [directory, record] of records) {
        if (record.directoryId !== await renderDirectoryId(directory)) throw renderError("预留渲染目录已变化。");
        await writeJsonAtomically(renderRecord(directory), record);
      }
      if (consumedVersion) {
        if (!records.size || (await renderFile(files[0])).version !== consumedVersion) throw renderError("预设渲染文件已变化。");
        await fs.promises.unlink(files[0]);
      }
    }, { priorSideEffects: true });
  }

  async function releasePaths(body) {
    const paths = Array.isArray(body?.paths) ? body.paths.filter(file => typeof file === "string") : [];
    const remove = body?.remove === true;
    const files = paths.filter(file => renderFolder.test(path.basename(path.dirname(file))));
    if (!files.length) return { released: 0 };
    requireWritable();
    let released = 0;
    await withWorkspaceLock(async () => {
      const physical = await renderRootPath().catch(failure => {
        if (failure?.code === "ENOENT") return null;
        throw failure;
      });
      if (!physical || !(await diskEntry(physical))?.isDirectory()) return;
      const records = new Map();
      for (const file of files) {
        const parent = path.dirname(file);
        if (![normalize(renders), normalize(physical)].includes(normalize(path.dirname(parent)))) continue;
        const directory = path.join(physical, path.basename(parent)), name = path.basename(file);
        const record = records.get(directory) || await renderReservation(directory);
        if (!record) continue;
        const slot = renderSlot(record, name);
        const index = slot ? record.active.indexOf(slot) : -1;
        if (index < 0) continue;
        record.active.splice(index, 1);
        const full = path.join(directory, name);
        const entry = await diskEntry(full);
        if (entry?.isFile()) {
          if (remove) {
            await fs.promises.unlink(full);
          } else {
            const { version } = await renderFile(full);
            record.released.push({ name, version });
          }
        }
        released++;
        records.set(directory, record);
      }
      for (const [directory, record] of records) {
        if (record.directoryId !== await renderDirectoryId(directory)) continue;
        if (!record.active.length) {
          const remaining = await fs.promises.readdir(directory).catch(() => null);
          if (Array.isArray(remaining) && remaining.length === 0) {
            await fs.promises.rmdir(directory).catch(() => {});
            await fs.promises.unlink(renderRecord(directory)).catch(() => {});
            continue;
          }
        }
        await writeJsonAtomically(renderRecord(directory), record);
      }
    }, { priorSideEffects: true });
    return { released };
  }

  async function reserve(body) {
    const count = Number(body.count || 1);
    if (!Number.isSafeInteger(count) || count < 1 || count > 1000) {
      throw reject("invalid_output_count", "请选择需要处理的图层。");
    }
    requireWritable();
    const suffix = ["avi", "mov", "wav", "png"].includes(body.extension) ? "." + body.extension : ".avi";
    const expected = Array.from({ length: count }, (_, index) => "input-" + (index + 1) + suffix);
    return withWorkspaceLock(async () => {
      for (const parent of [renders, renderRecords]) {
        await fs.promises.mkdir(parent, { recursive: true });
        if (!(await fs.promises.lstat(parent)).isDirectory()) throw reject("render_path_rejected", "渲染目录不能是链接。");
      }
      const directory = await fs.promises.mkdtemp(path.join(renders, "ae-"));
      const record = { version: 1, session: renderSession, ownerPid: process.pid, directoryId: await renderDirectoryId(directory),
        expected, active: expected, released: [] };
      await fs.promises.writeFile(renderRecord(directory), JSON.stringify(record), { flag: "wx" });
      return { paths: expected.map(name => path.join(directory, name)) };
    });
  }

  async function exportSources(paths, classify = false) {
    if (!Array.isArray(paths) || !paths.length) throw error("no_artifact", "任务没有可导出的文件。");
    const actualJobs = await readCopy(() => fs.promises.realpath(jobStore));
    const requested = paths.map(assertPath);
    const files = await readCopy(() => Promise.all(requested.map(file => fs.promises.realpath(file))));
    if (files.some(file => !within(actualJobs, file))) throw error("export_path_rejected", "只能导出当前媒体任务的产物。");
    const sources = new Map();
    for (const file of new Set(files)) sources.set(file, await readableExportFile(readCopy, requireWritable, file, actualJobs));
    const ordered = files.map(file => sources.get(file));
    if (!classify) return ordered;
    return Promise.all(ordered.map(async source => {
      await verifyExportSource(readCopy, source);
      const info = await readCopy(() => fs.promises.stat(source.path, bigintStats));
      verifyExportFileIdentity(source, info);
      return { kind: assetFileInfo(source.path, info).kind, ...source };
    }));
  }

  async function planWorkspaceDirectory(...parts) {
    // Snapshot the closest existing ancestor; never create a root in preflight.
    let anchor = path.resolve(root);
    const missing = [];
    for (;;) {
      const entry = await readCopy(() => diskEntry(anchor, bigintStats));
      if (entry) break;
      const parent = path.dirname(anchor);
      if (parent === anchor) throw workspaceDirectoryUnavailable();
      missing.unshift(path.basename(anchor));
      anchor = parent;
    }
    const boundary = await readCopy(() => fs.promises.realpath(anchor)), knownDirs = new Map();
    const directory = path.join(boundary, ...missing, ...parts);
    let existing = boundary;
    // Stop at the first missing entry. Never adopt a subtree inserted after that observation.
    if (!missing.length) for (const part of parts) {
      const next = path.join(existing, part);
      const entry = await readCopy(() => diskEntry(next, bigintStats));
      if (!entry) break;
      const realpath = await readCopy(() => fs.promises.realpath(next));
      if (!entry.isDirectory() || entry.isSymbolicLink() || normalize(realpath) !== normalize(next)) {
        throw error("export_path_rejected", "导出目录必须位于当前工作区内。");
      }
      knownDirs.set(directoryKey(next), { realpath, dev: entry.dev, ino: entry.ino });
      existing = next;
    }
    await readCopy(() => fs.promises.access(existing, fs.constants.W_OK));
    const snapshot = await readCopy(() => snapshotExportDirectory(existing, knownDirs));
    const steps = [{ kind: "workspace", target: boundary, root: anchor }];
    const remaining = path.relative(existing, directory);
    if (remaining) for (const part of remaining.split(path.sep)) {
      existing = path.join(existing, part);
      steps.push({ kind: "mkdir", target: existing, reuse: true });
    }
    return { directory, snapshot, steps };
  }

  async function namedCopy(source, directory, reserved) {
    const { name, ext } = path.parse(source.path);
    return { kind: "copy", source, target: await planTarget(readCopy, directory, name, ext, reserved) };
  }

  function saveAssets(paths) {
    return copyFiles(async () => {
      const sources = await exportSources(paths, true);
      const directories = libraryDirectories(libraryFolderLists(await readCopy(readStateAsync)));
      const snapshots = new Map(), steps = [], reserved = new Set();
      for (const kind of new Set(sources.map(source => source.kind))) {
        if (!directories[kind]) {
          const destination = await planWorkspaceDirectory("assets", kind);
          snapshots.set(kind, destination.snapshot);
          steps.push(...destination.steps);
          directories[kind] = destination.directory;
          continue;
        }
        const directory = directories[kind] = path.resolve(assertPath(directories[kind]));
        const key = directoryKey(directory);
        if (snapshots.has(key)) continue;
        snapshots.set(key, await readCopy(() => snapshotExportDirectory(directory)));
        await readCopy(() => fs.promises.access(directory, fs.constants.W_OK));
      }
      for (const source of sources) steps.push(await namedCopy(source, directories[source.kind], reserved));
      return { steps, snapshots: [...snapshots.values()] };
    }, async paths => {
      await registerAssets(paths, true);
      return library();
    });
  }

  async function planClipFolder({ paths, folderName, sourceAssetId, category }) {
    category = category || "video";
    if (!folderCategories.includes(category)) throw error("library_category_required", "请选择素材分类。");
    const safe = clipFolderName(folderName);
    const sources = await exportSources(paths, true);
    const parents = new Set();
    const state = sourceAssetId ? await readCopy(readStateAsync) : undefined;
    const source = state && await readCopy(() => libraryAsset(sourceAssetId, state).catch(failure => {
      if (failure.code !== "asset_missing") throw failure;
    }));
    if (source) {
      const folders = libraryFolderLists(state);
      const bound = await readCopy(() => Promise.all([...folders[source.kind], ...folders.all].map(directory =>
        selectedDirectory(directory).catch(failure => {
          console.warn("AeLocalizer cannot use bound clip directory", directory, failure.message);
        }))));
      const containing = bound.filter(directory => directory && within(normalize(directory), normalize(source.path)));
      if (containing.length) {
        parents.add(path.dirname(source.path));
        for (const directory of containing) parents.add(directory);
      }
    }
    let folderPath, snapshot, steps = [];
    for (const parent of parents) {
      try {
        await readCopy(() => fs.promises.access(parent, fs.constants.W_OK));
        snapshot = await readCopy(() => snapshotExportDirectory(parent));
        folderPath = await planTarget(readCopy, parent, safe, "");
        break;
      } catch (failure) {
        if (!["EACCES", "EPERM", "EROFS", "ENOENT"].includes(failure.code)) throw failure;
      }
    }
    if (!folderPath) {
      const fallback = await planWorkspaceDirectory("assets", "clips");
      ({ snapshot, steps } = fallback);
      folderPath = await planTarget(readCopy, fallback.directory, safe, "");
    }
    const name = path.basename(folderPath);
    steps.push({ kind: "mkdir", target: folderPath });
    for (const [index, source] of sources.entries()) {
      const target = exportTarget(folderPath, `${name}_${String(index + 1).padStart(3, "0")}${path.extname(source.path)}`);
      steps.push({ kind: "copy", source, target });
    }
    return { snapshots: [snapshot], steps, category, sources, folderPath, name };
  }

  function saveFolder(body) {
    return copyFiles(() => planClipFolder(body), async (saved, { category, sources, folderPath, name }) => {
      await updateState(state => {
        const lists = libraryFolderLists(state);
        const covered = kind => [...lists[kind], ...lists.all].some(directory =>
          directoryKey(directory) === directoryKey(folderPath) || within(directoryKey(directory), directoryKey(folderPath)));
        if (!covered(category)) lists[category].push(folderPath);
        state.folderLists = lists;
        // Mixed outputs still appear in the folder group even if the selected binding filters their type.
        for (const [index, source] of sources.entries()) {
          if (!covered(source.kind)) state.paths.push(saved[index]);
        }
      }, undefined, { priorSideEffects: true });
      return { library: await library(), folderPath, folderName: name, count: saved.length };
    });
  }

  async function revealAsset(body) {
    const missing = () => reject("asset_missing", "素材或文件夹不在当前库中。", 404);
    let requested;
    try {
      requested = await fs.promises.realpath(assertPath(body.path));
    } catch (failure) {
      if (failure?.code === "ENOENT" || failure?.code === "ENOTDIR") throw missing();
      throw reject("asset_unreadable", `无法访问素材路径（${failure?.code || failure?.message || "IO 错误"}）。`, 403);
    }
    if (!requested || (process.platform === "win32" && requested.includes('"'))) throw missing();
    const { items, folders, folderLists } = await library();
    const matches = value => directoryKey(value) === directoryKey(requested);
    let info;
    try {
      info = await fs.promises.stat(requested);
    } catch (failure) {
      if (failure?.code === "ENOENT" || failure?.code === "ENOTDIR") throw missing();
      throw reject("asset_unreadable", `无法读取素材状态（${failure?.code || failure?.message || "IO 错误"}）。`, 403);
    }
    const bound = Object.values(folderLists).flat();
    if (!(info?.isFile() && items.some(item => matches(item.path))) &&
        !(info?.isDirectory() && (folders.some(folder => matches(folder.path)) || bound.some(matches)))) {
      throw missing();
    }
    if (process.platform !== "win32") throw reject("reveal_unavailable", "仅 Windows 支持在资源管理器中显示素材。", 503);
    const explorer = path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");
    await new Promise((resolve, reject) => {
      // Explorer parses the comma itself; quote only the path so commas and spaces in filenames stay literal.
      const child = info.isFile()
        ? childProcess.spawn(explorer, [`/select,"${requested}"`], { stdio: "ignore", windowsVerbatimArguments: true })
        : childProcess.spawn(explorer, [requested], { stdio: "ignore" });
      child.once("spawn", resolve);
      child.once("error", () => reject(error("reveal_failed", "无法打开资源管理器。", 503)));
      child.unref();
    });
    return { revealed: true };
  }

  function exportPreset({ id, directory }) {
    return copyFiles(async () => {
      const preset = await readCopy(() => libraryAsset(id));
      if (preset.kind !== "preset") throw error("preset_invalid", "请选择要导出的预设。");
      const parent = await readCopy(() => selectedDirectory(directory));
      const snapshot = await readCopy(() => snapshotExportDirectory(parent));
      const name = presetName(path.parse(preset.name).name);
      const folder = await planTarget(readCopy, parent, name, "");
      const steps = [{ kind: "mkdir", target: folder }];
      // 仅复制库中已登记的文件。先验证整组源文件，再发布新目录，已有同名包不覆盖。
      for (const [kind, file, suffix] of [["preset", preset.path, ""],
        ["image", preset.presetImagePath, "-参考图"], ["video", preset.presetVideoPath, "-动效"]]) {
        if (!file) continue;
        const item = await readCopy(() => fileInfo(file));
        if (item.kind !== kind || !item.size || normalize(item.path) !== normalize(file)) {
          throw error("preset_export_invalid", "预设或预览源文件已变化，请刷新后再导出。");
        }
        const source = await readableExportFile(readCopy, requireWritable, item.path, path.dirname(item.path));
        const target = exportTarget(folder, name + suffix + path.extname(item.path));
        steps.push({ kind: "copy", source, target });
      }
      return { snapshots: [snapshot], steps, folder };
    }, (paths, { folder }) => ({ folder, paths }));
  }

  async function planExport({ directory: requested, paths, sequences = [] }) {
    const directory = path.resolve(assertPath(requested));
    const snapshot = await readCopy(() => snapshotExportDirectory(directory));
    const sources = await exportSources(paths);
    await readCopy(() => fs.promises.access(directory, fs.constants.W_OK));
    const invalidSequence = () => error("invalid_sequence", "请选择媒体任务生成的 PNG 序列。");
    const requestedPaths = new Set(paths);
    if (!Array.isArray(sequences) || sequences.some(file => !requestedPaths.has(file))) throw invalidSequence();
    const sequencePaths = new Set(sequences), reserved = new Set(), steps = [], outputs = [];
    for (const [index, source] of sources.entries()) {
      if (!sequencePaths.has(paths[index])) {
        const copy = await namedCopy(source, directory, reserved);
        steps.push(copy);
        outputs.push(copy.target);
        continue;
      }
      const sequence = path.dirname(source.path), first = "frame-00000001.png";
      if (path.basename(source.path) !== first || path.basename(sequence) !== "alpha") throw invalidSequence();
      const frames = (await readCopy(() => fs.promises.readdir(sequence, { withFileTypes: true })))
        .filter(entry => /^frame-\d{8}\.png$/.test(entry.name)).sort((a, b) => a.name.localeCompare(b.name));
      if (!frames.length || frames.some((frame, i) => !frame.isFile() || frame.name !== `frame-${String(i + 1).padStart(8, "0")}.png`)) {
        throw error("incomplete_sequence", "PNG 序列缺少图像帧。");
      }
      const folder = await planTarget(readCopy, directory, `alpha-${path.basename(path.dirname(sequence))}`, "", reserved);
      const target = path.join(folder, first);
      outputs.push(target);
      // A failed folder creation also identifies the sequence's first frame.
      steps.push({ kind: "mkdir", target: folder, failedPath: target, failedDirectory: folder });
      for (const { name } of frames) {
        const frame = name === first ? source : await readableExportFile(readCopy, requireWritable, path.join(sequence, name), source.boundary);
        steps.push({ kind: "copy", source: frame, target: exportTarget(folder, name) });
      }
    }
    return { snapshots: [snapshot], steps, outputs };
  }

  function exportFiles(body) {
    return copyFiles(() => planExport(body), (_, { outputs }) => ({ paths: outputs }));
  }

  function saveSnippet({ id, name, code }) {
    if (typeof name !== "string" || !name.trim() || Array.from(name.trim()).length > 60 ||
        typeof code !== "string" || !code.trim() || Buffer.byteLength(code, "utf8") > 16384 ||
        (id !== undefined && (typeof id !== "string" || !id.trim()))) {
      throw reject("invalid_snippet", "请输入名称（最多 60 字）和表达式（最多 16384 字节）。");
    }
    return updateState(state => {
      const snippets = state.snippets ?? [];
      if (id === undefined && snippets.length >= 100) {
        throw reject("snippet_limit", "个人表达式最多保存 100 条。", 409);
      }
      if (id !== undefined && !snippets.some(snippet => snippet.id === id)) {
        throw reject("snippet_missing", "找不到要更新的表达式。", 404);
      }
      const saved = { id: id ?? "sn_" + randomToken(),
        name: name.trim(), code, updatedAt: new Date().toISOString() };
      state.snippets = [saved, ...snippets.filter(snippet => snippet.id !== saved.id)];
      return state.snippets;
    });
  }

  async function addTutorial(body) {
    const item = await resolveTutorial(body.url);
    if (!item) throw reject("tutorial_link_unsupported", "请输入 B 站或抖音的视频分享链接。");
    const customTitle = String(body.title || "").trim();
    const suggestedCover = parseTutorialCover(body.suggestedCover, item.vendor);
    // 抖音的嵌入接口只在播放时调用。
    const bilibili = item.vendor === "bilibili";
    const metadata = bilibili && (!suggestedCover || !customTitle) ? await fetchTutorialMetadata(item) : {};
    const items = await editTutorials(rows => {
      const old = rows[item.id] || {};
      const title = (customTitle || old.title || featured.get(item.id)?.title || metadata.title ||
        String(body.suggestedTitle || "").trim() || (bilibili ? "B 站教程" : "抖音教程")).slice(0, 100);
      const cover = suggestedCover || old.cover || metadata.cover;
      rows[item.id] = { ...item, ...old, title, ...(cover && { cover }), ...(metadata.duration && { duration: metadata.duration }) };
    });
    return { items, selectedId: item.id };
  }

  async function updateAsset(body) {
    const item = await previewTarget(body);
    const { favorite, tags, presetVideoPath } = body;
    let video;
    if (own(body, "presetVideoPath")) {
      if (item.kind !== "preset") throw reject("preset_video_invalid", "只有图层预设可以关联预览视频。");
      video = presetVideoPath === null ? null : await preflight(() => fileInfo(presetVideoPath));
      if (video && (video.kind !== "video" || !video.size)) throw reject("preset_video_invalid", "请选择一个本地视频文件。");
    }
    await updateState(state => {
      const row = state.metadata[item.id] ||= {};
      if (typeof favorite === "boolean") row.favorite = favorite;
      if (Array.isArray(tags)) row.tags = [...new Set(tags.filter(tag => typeof tag === "string")
        .map(tag => tag.trim().slice(0, 40)).filter(Boolean))].slice(0, 24);
      if (video !== undefined) return replacePresetMedia(state, item.id, "presetVideoPath", video?.path ?? null);
    }, removeReplacedPreview);
    return item.effectMatch ? { item: await previewTarget(body) } : library();
  }

  async function handle(method, pathname, body = {}, query) {
    if (!routeFor(pathname).includes(method)) return;
    switch (pathname) {
      case "/snippets": return (await readStateAsync()).snippets ?? [];
      case "/snippets/save": return saveSnippet(body);
      case "/snippets/remove": {
        if (typeof body.id !== "string" || !body.id.trim()) {
          throw reject("invalid_snippet", "请提供要删除的表达式 ID。");
        }
        return updateState(state => {
          state.snippets = (state.snippets ?? []).filter(snippet => snippet.id !== body.id);
          return state.snippets;
        });
      }
      case "/library": return library();
      case "/library/root": return changeFolders(body, "set");
      case "/library/folders/add": return changeFolders(body, "add");
      case "/library/folders/remove": return changeFolders(body, "remove");
      case "/library/presets/save": return saveLayerPreset(body);
      case "/library/presets/export": return exportPreset(body);
      case "/library/presets/read": return preflight(() => readLayerPreset(body));
      case "/library/effects": {
        if (!Array.isArray(body.matches)) throw reject("invalid_effect", "无法读取 AE 效果列表。");
        const state = await readStateAsync();
        return [...new Set(body.matches)].map(match => effectAsset(match, state));
      }
      case "/library/preview-source": return preflight(() => previewSource(body));
      case "/library/add": return addAssets(body.paths);
      case "/library/save": return saveAssets(body.paths);
      case "/library/save-folder": return saveFolder(body);
      case "/library/reveal": return revealAsset(body);
      case "/library/update": return updateAsset(body);
      case "/library/preview": return previewAsset(body);
      case "/library/thumbnail": return assetThumbnail(body);
      case "/library/render-preset-preview": return renderPresetPreview(body);
      case "/library/save-preset-image": return savePresetImage(body);
      case "/tutorials": return tutorials(await readStateAsync());
      case "/tutorials/discover": return preflight(async () => discoverTutorials(body, { saved: tutorials(await readStateAsync()) }));
      case "/tutorials/player": {
        const item = tutorials(await readStateAsync()).find(row => row.id === body.id);
        if (!item) throw reject("tutorial_missing", "找不到这条教程。", 404);
        if (item.vendor === "douyin") return resolveDouyinPlayer(item.url);
        return item.playerUrl ? { status: "available", playerUrl: item.playerUrl } : { status: "unavailable" };
      }
      case "/tutorials/add": return addTutorial(body);
      case "/tutorials/metadata": return refreshTutorialMetadata(body);
      case "/tutorials/update": return updateTutorial(body);
      case "/tutorials/remove": return editTutorials(rows => { delete rows[body.id]; });
      case "/workspace/paths": return reserve(body);
      case "/workspace/paths/release": return releasePaths(body);
      case "/workspace/preset-frame": return waitPresetFrame(body);
      case "/workspace/export": return exportFiles(body);
      case "/workspace/ui-state":
        if (method === "POST") return saveUiState(body);
        return query === undefined ? readUiState() : lookupUiStateReceipt(parseUiReceiptQuery(query));
      case "/workspace/timer-lease": return timerLease(body);
      case "/workspace/timer-checkpoint": return timerCheckpoint(body);
      case "/workspace/timer-control": return timerControl(body);
    }
  }

  // Other panels can own jobs in the same store. A reference frame also keeps its input for later picks.
  async function referencedRenderDirectories(history) {
    const retained = new Set();
    let entries;
    try {
      if (!(await fs.promises.lstat(jobStore)).isDirectory()) throw error("invalid_job_store", "无法确认渲染文件的使用状态。");
      entries = await fs.promises.readdir(jobStore, { withFileTypes: true });
    } catch (failure) {
      if (failure.code === "ENOENT") return retained;
      throw failure;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f]{32}$/.test(entry.name)) continue;
      const record = path.join(jobStore, entry.name, "job.json");
      if (!(await fs.promises.lstat(record)).isFile()) throw error("invalid_job_record", "无法确认任务输入文件。");
      const job = JSON.parse(await fs.promises.readFile(record, "utf8"));
      if (history) {
        for (const input of [...(job.inputs || []), ...(job.selection?.layers || [])]) {
          const file = input.path || input.sourcePath;
          if (file) history.add(normalize(path.basename(path.dirname(file))));
        }
      }
      const isCompletedMatteSequence = job.kind === "matte" && job.state === "completed" && !job.options?.preview &&
        Array.isArray(job.results) && job.results.some(row => Array.isArray(row?.artifacts) &&
          row.artifacts.some(item => item?.mediaType === "sequence" && typeof item.path === "string" && fs.existsSync(item.path)));
      if (job.state !== "queued" && job.state !== "running" &&
          !(job.state === "completed" && job.options?.pickFrame === true) && !isCompletedMatteSequence) continue;
      for (const input of job.inputs || []) {
        if (input.path) retained.add(normalize(path.basename(path.dirname(input.path))));
      }
    }
    return retained;
  }

  function abandonedRender(record) {
    const pid = record.ownerPid;
    if (!record.active.length || record.session === renderSession || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try { process.kill(pid, 0); return false; }
    catch (failure) {
      if (failure.code === "ESRCH") return true;
      if (failure.code !== "EPERM") console.warn("AeLocalizer cannot check render owner", pid, failure.message);
      return false;
    }
  }

  function releasedRender(record, name, version, abandoned) {
    const slot = renderSlot(record, name);
    if (!slot || (record.active.length && !abandoned)) return false;
    const owned = record.released.find(entry => entry.name === name);
    return owned ? owned.version === version : abandoned && record.active.includes(slot);
  }

  // 旧版临时渲染没有预留记录。只列出可识别的独立文件，常规清理永远不删除它们。
  async function inspectRenders(isProtected) {
    const rows = [];
    if (!(await diskEntry(renders))?.isDirectory()) return rows;
    const history = new Set(), retained = await referencedRenderDirectories(history);
    const recordRoot = await diskEntry(renderRecords);
    if (recordRoot && !recordRoot.isDirectory()) throw renderError("无法核对渲染记录目录。");
    for (const folder of await fs.promises.readdir(renders, { withFileTypes: true })) {
      if (!folder.isDirectory() || !renderFolder.test(folder.name)) continue;
      const dir = path.join(renders, folder.name), key = normalize(folder.name);
      if (isProtected(dir)) continue;
      const directoryId = await renderDirectoryId(dir);
      const known = await diskEntry(renderRecord(dir));
      const record = known && await renderReservation(dir);
      const abandoned = record && abandonedRender(record);
      for (const item of await fs.promises.readdir(dir, { withFileTypes: true })) {
        const file = path.join(dir, item.name);
        if (!item.isFile() || isProtected(file)) continue;
        const { version, size, modified } = await renderFile(file);
        let reason = "unknown";
        if (retained.has(key) || encodingRenders.has(normalize(file))) reason = "active";
        else if (record && releasedRender(record, item.name, version, abandoned)) reason = "temporary";
        else if (record?.active.length && !abandoned) reason = "active";
        else if (history.has(key)) reason = "referenced";
        else if (!known && /^input-[1-9]\d*(?:\.(?:avi|mov|mp4|mxf|wav|aiff?|png)|-still-\d+\.(?:png|tiff?))$/i.test(item.name))
          reason = "legacy";
        const id = hash([directoryId, item.name, version].join("\0"));
        rows.push({ id, reason, folder: folder.name, name: item.name, size, modified });
      }
    }
    return rows.sort((a, b) => b.size - a.size);
  }

  async function removeLegacyRenders({ ids, confirm } = {}) {
    if (confirm !== true || !Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)))
      throw reject("render_confirmation", "请先选择并确认要删除的旧版渲染文件。");
    requireWritable();
    return withWorkspaceLock(async () => {
      const wanted = new Set(ids), isProtected = protectedCacheEntries(readState(), root);
      const rows = (await inspectRenders(isProtected)).filter(row => row.reason === "legacy" && wanted.has(row.id));
      if (wanted.size !== rows.length) throw reject("render_changed", "文件或任务引用已改变，请刷新后重新选择。");
      let freedBytes = 0, removedFiles = 0, skippedFiles = 0;
      for (const row of rows) {
        requireWritable();
        const dir = path.join(renders, row.folder), file = path.join(dir, row.name);
        try {
          const key = await renderDirectoryId(dir), current = await renderFile(file);
          if (hash([key, row.name, current.version].join("\0")) !== row.id || await diskEntry(renderRecord(dir)) ||
              encodingRenders.has(normalize(file))) {
            skippedFiles++;
            continue;
          }
          await fs.promises.unlink(file);
          freedBytes += current.size;
          removedFiles++;
        } catch (failure) {
          console.warn("AeLocalizer cannot remove selected old render", file, failure.message);
          skippedFiles++;
        }
      }
      return { freedBytes, removedFiles, skippedFiles, removedJobs: 0 };
    });
  }

  async function clearCaches(clearJobs) {
    requireWritable();
    // 读取引用与删除操作共用工作区锁，避免其他面板在扫描后关联待清理的文件。
    return withWorkspaceLock(async () => {
      const isProtected = protectedCacheEntries(readState(), root);
      await clearJobs?.(isProtected);
      return clearWorkspaceCaches(isProtected);
    });
  }

  async function clearWorkspaceCaches(isProtected) {
    let freedBytes = 0, removedFiles = 0, skippedFiles = 0;
    function retained(message, ...details) {
      skippedFiles++;
      console.warn("AeLocalizer " + message, ...details);
    }
    async function removeFile(file, size) {
      requireWritable();
      await fs.promises.unlink(file);
      freedBytes += size;
      removedFiles++;
    }
    async function cleanRender(directory) {
      const record = await renderReservation(directory);
      if (!record) {
        skippedFiles++;
        return;
      }
      const abandonedSession = abandonedRender(record);
      if (record.active.length && !abandonedSession) {
        skippedFiles++;
        return;
      }
      const entries = await fs.promises.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        requireWritable();
        const full = path.join(directory, entry.name);
        const slot = renderSlot(record, entry.name);
        if (!entry.isFile() || !slot || isProtected(full) || encodingRenders.has(normalize(full)) ||
            record.directoryId !== await renderDirectoryId(directory)) {
          skippedFiles++;
          continue;
        }
        const { version, size } = await renderFile(full);
        if (releasedRender(record, entry.name, version, abandonedSession)) await removeFile(full, size);
        else skippedFiles++;
      }
      if (record.directoryId !== await renderDirectoryId(directory)) return;
      requireWritable();
      try { await fs.promises.rmdir(directory); }
      catch (failure) {
        if (failure.code === "ENOTEMPTY") return;
        throw failure;
      }
      await fs.promises.unlink(renderRecord(directory));
    }

    async function cleanDirectory(directory, removeSelf) {
      let entries, inUse;
      try {
        if (!(await fs.promises.lstat(directory)).isDirectory()) return retained("retained a linked or non-directory cache", directory);
        entries = await fs.promises.readdir(directory, { withFileTypes: true });
      } catch (failure) {
        if (failure.code !== "ENOENT") retained("could not read the cache directory", directory, failure.message);
        return;
      }
      if (directory === renders && entries.length) {
        try { inUse = await referencedRenderDirectories(); }
        catch (failure) { return retained("retained render cache because job inputs could not be verified", failure.message); }
      }
      for (const entry of entries) {
        requireWritable();
        const full = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) { skippedFiles++; continue; }
        if (directory === renders) {
          if (!entry.isDirectory() || !renderFolder.test(entry.name) || inUse.has(normalize(entry.name)) || isProtected(full)) {
            skippedFiles++;
            continue;
          }
          try { await cleanRender(full); }
          catch (failure) {
            if (failure.code === "service_draining") throw failure;
            retained("retained unverified render cache", full, failure.message);
          }
        } else if (!isProtected(full)) {
          if (entry.isDirectory()) await cleanDirectory(full, true);
          else if (entry.isFile()) await cleanFile(full);
        }
      }
      if (!removeSelf) return;
      try { await fs.promises.rmdir(directory); }
      catch (failure) {
        if (!["ENOENT", "ENOTEMPTY"].includes(failure.code)) retained("cache directory cleanup failed", directory, failure.message);
      }
    }

    async function cleanFile(file) {
      try {
        const stat = await fs.promises.lstat(file);
        if (!stat.isFile() || (encodingRenders.size && encodingRenders.has(normalize(await fs.promises.realpath(file))))) return;
        await removeFile(file, stat.size);
      } catch (failure) {
        if (failure.code === "service_draining") throw failure;
        if (failure.code !== "ENOENT") retained("cache file cleanup failed", file, failure.message);
      }
    }

    for (const dir of [cache, thumbnailCache, renders]) await cleanDirectory(dir, false);
    libraryPaths.clear();
    return { freedBytes, removedFiles, skippedFiles };
  }

  return { handle, beginCopyDrain, lookupUiStateReceipt, videoAsset, compatibleVideo, restoreWorkspaceBackup, clearCaches, releaseRenders,
    inspectRenders, removeLegacyRenders,
    presetPreviewCapability: () => presetPreviewCapability(cepRoot, probeEncoder) };
}

function routeFor(pathname) {
  return Object.prototype.hasOwnProperty.call(routes, pathname) ? routes[pathname] : [];
}

module.exports = { makeWorkspace, parseUiReceiptQuery, presetPreviewCapability, presetSizeLimit, routeFor, tryMarkerLock, sharedConflict,
  resolveWorkspaceRoot, existingWorkspaceRealpath, resolvePhysicalWorkspaceRoot, resolveWorkspaceIdentity, workspacePathKey, directoryEntryKey,
  openParentAnchor, ownsFile, ownsDirectory: stillInLockSlot, cleanupPrivateFile };
