"use strict";

// 面向 index.cjs 的独立媒体守护进程客户端适配器：
// - 接口与 cep/media/jobs.cjs 的 createMedia() 完全同构；
// - 多个面板服务（或主面板退出后由其他面板新选出的服务）自动附着到同一 AE 实例的独立 media-daemon；
// - close() 只释放当前面板服务租约，绝不取消正在执行的超分/补帧/抠图/音频分离任务。

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const installPaths = require("./install-paths.cjs");

const LOOPBACK = "127.0.0.1";
const HEARTBEAT_MS = 10_000;
const STARTUP_TIMEOUT_MS = 15_000;

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function exited(pid) {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  return false;
}

function resolveDaemonNodeExecutable(cepRoot) {
  const candidates = [
    process.env.AELOC_CEP_NODE,
    cepRoot ? path.join(cepRoot, "runtime", "node", "node.exe") : null,
    process.execPath && /^node(?:\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") console.warn("检查媒体 Node 运行库失败", candidate, error.message);
    }
  }
  return null;
}

function readDescriptor(file) {
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || parsed.version !== 1 || !validPid(parsed.pid) ||
        !Number.isSafeInteger(parsed.port) || parsed.port <= 0 || typeof parsed.token !== "string") {
      return null;
    }
    return parsed;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    console.warn("读取媒体守护进程描述文件失败", file, error.message);
    throw error;
  }
}

function daemonRequest(port, token, method, pathname, body, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const headers = {
      Host: `${LOOPBACK}:${port}`,
      Authorization: "Bearer " + token,
      ...(encoded !== undefined ? {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(encoded),
      } : {}),
    };
    const request = http.request({ host: LOOPBACK, port, path: pathname, method, headers, agent: false }, response => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { raw += chunk; });
      response.once("end", () => {
        let parsed;
        try { parsed = JSON.parse(raw || "{}"); }
        catch (cause) {
          return reject(Object.assign(new Error("媒体守护进程返回格式无效。"), { code: "media_daemon_invalid_response", status: 502, cause }));
        }
        if (response.statusCode >= 200 && response.statusCode < 300 && parsed.ok === true) {
          return resolve(parsed);
        }
        const err = Object.assign(new Error(parsed?.error?.message || `媒体守护进程请求失败（${response.statusCode}）。`), {
          code: parsed?.error?.code || "media_daemon_error",
          status: response.statusCode || 500,
          committed: parsed?.committed,
          data: parsed?.data,
        });
        reject(err);
      });
      response.once("error", reject);
    });
    const timer = timeoutMs > 0 ? setTimeout(() => {
      request.destroy(Object.assign(new Error("媒体守护进程响应超时。"), { code: "media_daemon_timeout", status: 504 }));
    }, timeoutMs) : null;
    request.once("error", error => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    request.once("close", () => { if (timer) clearTimeout(timer); });
    if (encoded !== undefined) request.write(encoded);
    request.end();
  });
}

function resolveMediaDataRoot(cepRoot, explicitDataRoot) {
  if (explicitDataRoot) return path.resolve(explicitDataRoot);
  if (process.env.AELOC_CEP_MEDIA_ROOT) return path.resolve(process.env.AELOC_CEP_MEDIA_ROOT);
  const paths = installPaths.resolveInstallPaths({ cepRoot });
  return path.resolve(paths.mediaCacheRoot);
}

function daemonFiles({ runtimeRoot, hostKey, cepRoot, dataRoot }) {
  const dir = path.resolve(runtimeRoot || path.join(process.env.LOCALAPPDATA || os.homedir(), "AeLocalizer-CEP", "runtime"));
  const resolvedData = resolveMediaDataRoot(cepRoot, dataRoot);
  const key = crypto.createHash("sha256")
    .update(`${hostKey}\0${path.resolve(cepRoot).toLowerCase()}\0${resolvedData.toLowerCase()}`)
    .digest("hex")
    .slice(0, 24);
  return {
    directory: dir,
    descriptorFile: path.join(dir, `media-daemon-${key}.json`),
    lockDirectory: path.join(dir, `media-daemon-${key}.lock`),
    resolvedDataRoot: resolvedData,
  };
}

async function probeDescriptor(descriptorFile, expectedHostKey) {
  const descriptor = readDescriptor(descriptorFile);
  if (!descriptor || descriptor.hostKey !== expectedHostKey || exited(descriptor.pid)) return null;
  try {
    const res = await daemonRequest(descriptor.port, descriptor.token, "GET", "/meta", undefined, 3500);
    if (res.data?.pid === descriptor.pid && res.data?.draining === false) {
      return { descriptor, meta: res.data };
    }
    throw new Error("媒体进程正在退出或连接信息已变化。");
  } catch (cause) {
    if (exited(descriptor.pid)) return null;
    throw Object.assign(new Error("媒体守护进程仍在运行但暂时无法连接，请稍后重试。"), {
      code: "media_daemon_busy", status: 503, pid: descriptor.pid, cause,
    });
  }
}

async function connectOrStartMediaDaemon({ cepRoot, hostKey = "default", hostPid, runtimeRoot, dataRoot, nodeExecutable, signal, idleGraceMs }) {
  const nodeBin = nodeExecutable || resolveDaemonNodeExecutable(cepRoot);
  if (!nodeBin) throw Object.assign(new Error("找不到可用于启动独立媒体守护进程的 node.exe。"), { code: "node_runtime_missing" });

  const { directory, descriptorFile, lockDirectory, resolvedDataRoot } = daemonFiles({ runtimeRoot, hostKey, cepRoot, dataRoot });
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  let connected = await probeDescriptor(descriptorFile, hostKey);
  if (!connected) {
    const daemonScript = path.join(__dirname, "media-daemon.cjs");
    const config = {
      cepRoot: path.resolve(cepRoot),
      descriptorFile,
      lockDirectory,
      hostKey,
      hostPid: validPid(hostPid) ? hostPid : null,
      ...(dataRoot ? { dataRoot: resolvedDataRoot } : {}),
      ...(idleGraceMs ? { idleGraceMs } : {}),
    };
    const child = spawn(nodeBin, [daemonScript], {
      cwd: path.resolve(cepRoot),
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, AELOC_MEDIA_DAEMON_CONFIG: JSON.stringify(config) },
    });
    let spawnError;
    child.once("error", error => { spawnError = error; });
    child.unref();

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error("已取消连接媒体守护进程。"), { code: "aborted", status: 503 });
      if (spawnError) throw spawnError;
      connected = await probeDescriptor(descriptorFile, hostKey);
      if (connected) break;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    if (!connected) {
      throw Object.assign(new Error("等待独立媒体守护进程启动超时。"), { code: "media_daemon_timeout", status: 503 });
    }
  }

  let { descriptor, meta } = connected;
  const leaseId = crypto.randomBytes(12).toString("hex");
  let closed = false;
  let pendingMeta;

  async function readMeta(waitReady) {
    const target = descriptor;
    const { data } = await daemonRequest(target.port, target.token, "GET",
      waitReady ? "/meta?wait=ready" : "/meta", undefined, waitReady ? 8000 : 3500);
    if (data?.pid !== target.pid || typeof data.activeJobs !== "boolean" || data.draining) {
      throw new Error("媒体守护进程状态无效或正在退出。");
    }
    // 较早的活动查询可能晚于能力探测返回，不能覆盖已就绪的快照。
    if (target === descriptor && (data.ready === true || meta.ready !== true)) meta = data;
    return data;
  }

  function refreshMeta() {
    if (closed || meta.ready === true) return Promise.resolve(meta);
    if (!pendingMeta) {
      const target = descriptor;
      pendingMeta = readMeta(true).then(data => {
        if (data.ready !== true) throw new Error("媒体守护进程未确认能力探测完成。");
        return data;
      }).finally(() => { if (target === descriptor) pendingMeta = undefined; });
    }
    return pendingMeta;
  }

  function updateCapabilities() {
    if (!closed && meta.ready !== true && !pendingMeta) {
      void refreshMeta().catch(error => console.warn("刷新媒体能力失败", descriptor.pid, error.message));
    }
  }

  async function renewLease() {
    if (closed) return;
    try {
      await daemonRequest(descriptor.port, descriptor.token, "POST", "/lease", { leaseId, pid: process.pid }, 3000);
      updateCapabilities();
    } catch (error) {
      console.warn("媒体守护进程租约续期失败", descriptor.pid, error.message);
    }
  }

  await daemonRequest(descriptor.port, descriptor.token, "POST", "/lease", { leaseId, pid: process.pid }, 3000);
  updateCapabilities();
  const heartbeat = setInterval(() => { void renewLease(); }, HEARTBEAT_MS);
  heartbeat.unref?.();

  async function ensureConnected() {
    const live = await probeDescriptor(descriptorFile, hostKey);
    if (live) {
      descriptor = live.descriptor;
      meta = live.meta;
      pendingMeta = undefined;
      updateCapabilities();
      await daemonRequest(descriptor.port, descriptor.token, "POST", "/lease", { leaseId, pid: process.pid }, 3000);
      return;
    }
    const restarted = await connectOrStartMediaDaemon({
      cepRoot, hostKey, hostPid, runtimeRoot, dataRoot, nodeExecutable: nodeBin, signal, idleGraceMs,
    });
    // 同步底层目标后释放临时租约，复用当前 leaseId。
    descriptor = restarted._descriptor;
    meta = restarted._meta;
    pendingMeta = undefined;
    updateCapabilities();
    await restarted.close();
    await daemonRequest(descriptor.port, descriptor.token, "POST", "/lease", { leaseId, pid: process.pid }, 3000);
  }

  async function callDaemon(method, pathname, body, timeoutMs, retryOnDead = false) {
    try {
      return await daemonRequest(descriptor.port, descriptor.token, method, pathname, body, timeoutMs);
    } catch (error) {
      const dead = error && (error.code === "ECONNREFUSED" || error.code === "ECONNRESET" || error.code === "service_draining");
      if (retryOnDead && dead && !closed) {
        await ensureConnected();
        return daemonRequest(descriptor.port, descriptor.token, method, pathname, body, timeoutMs);
      }
      throw error;
    }
  }

  async function handle(method, pathname, body, cursor) {
    // 非幂等 POST（如提交任务）绝不自动重放；只读 GET 与探针可按需重连。
    const retryable = method === "GET" || pathname === "/media/probe";
    const timeoutMs = pathname === "/media/probe" || pathname === "/media/matte-preview" || pathname === "/media/matte-assist"
      ? 120_000 : 30_000;
    const response = await callDaemon("POST", "/handle", { method, pathname, body, cursor }, timeoutMs, retryable);
    return response.missing ? undefined : response.data;
  }

  async function inspectCacheJobs(ids, isProtected) {
    const protectedJobIds = ids.filter(id => isProtected(path.join(meta.dataRoot, "jobs", id)));
    const response = await callDaemon("POST", "/inspect-cache", { ids, protectedJobIds }, 10000, true);
    return response.data;
  }

  async function clearCache(isProtected = () => false) {
    const protectedJobIds = [];
    const storeDir = path.join(meta.dataRoot, "jobs");
    try {
      const entries = await fs.promises.readdir(storeDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^[0-9a-f]{32}$/.test(entry.name)) continue;
        if (isProtected(path.join(storeDir, entry.name))) protectedJobIds.push(entry.name);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const response = await callDaemon("POST", "/clear-cache", { protectedJobIds }, 60_000, false);
    return response.data;
  }

  async function hasActiveJobs() {
    try {
      return (await readMeta(false)).activeJobs;
    } catch (error) {
      console.warn("无法确认媒体任务状态，暂缓关闭", descriptor.pid, error.message);
      return true;
    }
  }

  let confirmExit;
  const confirmedExit = new Promise(resolve => { confirmExit = resolve; });
  let closing;
  function close() {
    if (closing) return closing;
    closed = true;
    clearInterval(heartbeat);
    closing = Promise.resolve().then(async () => {
      try {
        await daemonRequest(descriptor.port, descriptor.token, "POST", "/release", { leaseId }, 1500);
      } catch (error) {
        console.warn("释放媒体守护进程租约失败", descriptor.pid, error.message);
      }
    }).finally(() => { confirmExit(); });
    return closing;
  }

  return {
    get available() { return meta.available; },
    get reason() { return meta.reason; },
    get features() { updateCapabilities(); return meta.features; },
    get mediaModels() { return meta.mediaModels; },
    get ready() { return refreshMeta(); },
    get meta() { updateCapabilities(); return meta; },
    refreshMeta,
    get runtimeInstanceId() { return meta.runtimeInstanceId; },
    get dataRoot() { return meta.dataRoot; },
    get modelsRoot() { return meta.modelsRoot; },
    get daemonPid() { return descriptor.pid; },
    get _descriptor() { return descriptor; },
    get _meta() { return meta; },
    detachedDaemon: true,
    handle,
    clearCache,
    inspectCacheJobs,
    hasActiveJobs,
    setTranslationProvider() {}, // 守护进程内部已自行管理本地字幕翻译模型。
    confirmedExit,
    close,
  };
}

module.exports = { connectOrStartMediaDaemon, resolveDaemonNodeExecutable, daemonFiles };
