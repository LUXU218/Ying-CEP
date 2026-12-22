"use strict";

// 独立于单个 CEP 面板进程的后台媒体任务守护进程（P1-06）：
// - 承载耗时的超分、补帧、抠图、音频分离、字幕识别与任务队列；
// - 按 AE 实例身份（hostKey + mediaDataRoot）隔离；
// - 当首个启动服务的面板关闭时，只释放租约而不取消其他面板正在执行的任务；
// - 当所有面板租约退出且无活跃任务满空闲宽限期，或所属 AE 进程（hostPid）退出时，优雅释放全部子进程并退出。

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { createMedia } = require("../media/jobs.cjs");
const { createModelRuntime } = require("./model.cjs");
const workspaceModule = require("./workspace.cjs");

const LOOPBACK = "127.0.0.1";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LEASE_TTL_MS = 35_000;
const SWEEP_INTERVAL_MS = 2_000;

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function exited(pid) {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  return false;
}

function parseConfig() {
  const raw = process.env.AELOC_MEDIA_DAEMON_CONFIG;
  if (!raw) throw new Error("缺少 AELOC_MEDIA_DAEMON_CONFIG 配置。");
  const config = JSON.parse(raw);
  if (!config || typeof config.cepRoot !== "string" || typeof config.descriptorFile !== "string" ||
      typeof config.lockDirectory !== "string" || typeof config.hostKey !== "string") {
    throw new Error("媒体守护进程配置无效。");
  }
  return config;
}

function atomicWriteJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.media-daemon-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(value), "utf8"); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); }
    catch (cleanupError) { console.warn("清理媒体连接临时文件失败", temp, cleanupError.message); }
    throw error;
  }
}

function readDescriptor(file) {
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    console.warn("读取媒体守护进程描述文件失败", file, error.message);
    throw error;
  }
}

function reply(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  }).end(body);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    const timer = setTimeout(() => finish(Object.assign(new Error("读取请求超时。"), { status: 408, code: "body_timeout" })), 10_000);
    function onData(chunk) {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) return finish(Object.assign(new Error("请求体过大。"), { status: 413, code: "body_too_large" }));
      chunks.push(chunk);
    }
    function onAborted() {
      finish(Object.assign(new Error("请求已中断。"), { status: 400, code: "body_aborted" }));
    }
    function finish(error) {
      clearTimeout(timer);
      request.off("data", onData).off("end", finish).off("aborted", onAborted);
      if (error) return reject(error);
      if (!bytes) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(Object.assign(new Error("请求应为 JSON 对象。"), { status: 400, code: "invalid_json" }));
      }
    }
    request.on("data", onData).once("end", finish).once("aborted", onAborted);
  });
}

function probeExisting(descriptor) {
  if (!descriptor || !validPid(descriptor.pid) || exited(descriptor.pid) ||
      !Number.isSafeInteger(descriptor.port) || descriptor.port <= 0 || typeof descriptor.token !== "string") {
    return Promise.resolve(false);
  }
  return new Promise(resolve => {
    const request = http.get({
      host: LOOPBACK, port: descriptor.port, path: "/meta", agent: false,
      headers: { Authorization: "Bearer " + descriptor.token },
    }, response => {
      if (response.statusCode !== 200) { response.resume(); return done(false); }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; if (body.length > 65536) done(false); });
      response.once("end", () => {
        try {
          const parsed = JSON.parse(body);
          done(parsed?.ok === true && parsed.data?.pid === descriptor.pid && parsed.data?.draining === false);
        } catch (error) { console.warn("解析已有媒体进程响应失败", descriptor.pid, error.message); done(false); }
      });
      response.once("error", () => done(false));
    });
    const timer = setTimeout(() => done(false), 3000);
    let settled = false;
    function done(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.destroy();
      // 进程繁忙时网络探测可能超时，只有确认原进程退出后才可接管描述文件。
      if (!ok && !exited(descriptor.pid)) {
        console.warn("已有媒体进程仍在运行，保留原连接", descriptor.pid);
        return resolve(true);
      }
      resolve(ok);
    }
    request.once("error", () => done(false));
  });
}

async function acquireLock(lockDirectory, deadlineMs = 15_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const release = workspaceModule.tryMarkerLock(lockDirectory);
      if (release) return release;
    } catch (error) {
      if (error.code !== "EACCES" && !workspaceModule.sharedConflict(error)) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error("等待媒体守护进程锁超时。");
}

async function main() {
  const config = parseConfig();
  const { cepRoot, descriptorFile, lockDirectory, hostKey, dataRoot } = config;
  const hostPid = validPid(config.hostPid) ? config.hostPid : null;
  const idleGraceMs = Math.max(500, Number(process.env.AELOC_MEDIA_DAEMON_IDLE_MS) || config.idleGraceMs || 30_000);

  fs.mkdirSync(path.dirname(descriptorFile), { recursive: true, mode: 0o700 });
  const unlock = await acquireLock(lockDirectory);
  let media, model, server, token, port;
  const leases = new Map();
  let draining = false, closing, idleSince = null;

  try {
    const existing = readDescriptor(descriptorFile);
    if (existing && await probeExisting(existing)) {
      // 另一个并发拉起的守护进程已经就绪，直接礼让退出。
      return;
    }
    media = createMedia({ cepRoot, ...(dataRoot ? { dataRoot } : {}) });
    let mediaReady = false, probeError;
    const probing = media.ready.then(() => { mediaReady = true; }, error => {
      probeError = error;
      console.warn("媒体能力探测失败", error);
    });
    model = createModelRuntime(cepRoot);
    media.setTranslationProvider?.(model.startSubtitles, model.available, model.releaseSubtitles, model.scheduleSubtitleIdleRelease);
    token = crypto.randomBytes(32).toString("hex");
    const expectedAuth = Buffer.from("Bearer " + token);

    const sockets = new Set();
    server = http.createServer({ maxHeaderSize: 16 * 1024 }, (request, response) => {
      handleRequest(request, response).catch(error => {
        if (response.headersSent || response.destroyed) return;
        const known = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600;
        reply(response, known ? error.status : 500, {
          ok: false,
          error: {
            code: typeof error?.code === "string" ? error.code : "media_daemon_error",
            message: error?.message || "媒体守护进程处理失败。",
          },
          committed: error?.committed,
          data: error?.data,
        });
      });
    });
    server.on("connection", socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });

    async function handleRequest(request, response) {
      if (request.headers.host !== `${LOOPBACK}:${port}`) {
        return reply(response, 403, { ok: false, error: { code: "origin_rejected", message: "拒绝非法主机头。" } });
      }
      const auth = Buffer.from(request.headers.authorization || "");
      if (auth.length !== expectedAuth.length || !crypto.timingSafeEqual(auth, expectedAuth)) {
        return reply(response, 401, { ok: false, error: { code: "unauthorized", message: "访问令牌无效。" } });
      }
      const pathname = (request.url || "").split("?")[0];
      if (request.method === "GET" && pathname === "/meta") {
        if (request.url === "/meta?wait=ready") await probing;
        if (probeError) throw probeError;
        return reply(response, 200, {
          ok: true,
          data: {
            version: 1, pid: process.pid, hostKey, hostPid, draining,
            available: media.available, reason: media.reason, features: media.features,
            mediaModels: media.mediaModels, ready: mediaReady,
            runtimeInstanceId: media.runtimeInstanceId,
            dataRoot: media.dataRoot, modelsRoot: media.modelsRoot,
            activeJobs: media.hasActiveJobs(), leaseCount: leases.size,
          },
        });
      }
      if (request.method !== "POST") {
        return reply(response, 405, { ok: false, error: { code: "method_not_allowed", message: "仅支持 POST。" } });
      }
      const body = await readJsonBody(request);
      if (pathname === "/lease") {
        if (draining) return reply(response, 503, { ok: false, error: { code: "service_draining", message: "媒体守护进程正在关闭。" } });
        const id = typeof body.leaseId === "string" && body.leaseId.trim() ? body.leaseId.trim() : crypto.randomBytes(12).toString("hex");
        const ownerPid = validPid(body.pid) ? body.pid : null;
        leases.set(id, { pid: ownerPid, lastSeen: Date.now() });
        idleSince = null;
        return reply(response, 200, { ok: true, data: { leaseId: id, leaseCount: leases.size } });
      }
      if (pathname === "/release") {
        if (typeof body.leaseId === "string") leases.delete(body.leaseId);
        // 仅注销当前面板租约，绝不取消任何正在运行或排队中的媒体任务！
        evaluateLifecycle();
        return reply(response, 200, { ok: true, data: { released: true, leaseCount: leases.size, activeJobs: media.hasActiveJobs() } });
      }
      if (pathname === "/handle") {
        if (draining) return reply(response, 503, { ok: false, error: { code: "service_draining", message: "媒体守护进程正在关闭。" }, committed: false });
        const result = await media.handle(body.method, body.pathname, body.body, body.cursor);
        idleSince = null;
        return reply(response, 200, { ok: true, data: result === undefined ? null : result, missing: result === undefined });
      }
      if (pathname === "/clear-cache" || pathname === "/inspect-cache") {
        if (draining) return reply(response, 503, { ok: false, error: { code: "service_draining", message: "媒体守护进程正在关闭。" }, committed: false });
        const protectedIds = new Set(Array.isArray(body.protectedJobIds) ? body.protectedJobIds : []);
        const protectedDirs = new Set(Array.isArray(body.protectedDirs) ? body.protectedDirs.map(d => process.platform === "win32" ? String(d).toLowerCase() : String(d)) : []);
        const isProtected = dir => {
          if (protectedIds.has(path.basename(dir))) return true;
          const key = process.platform === "win32" ? path.resolve(dir).toLowerCase() : path.resolve(dir);
          return protectedDirs.has(key);
        };
        const result = pathname === "/inspect-cache"
          ? media.inspectCacheJobs(body.ids, isProtected) : await media.clearCache(isProtected);
        return reply(response, 200, { ok: true, data: result });
      }
      return reply(response, 404, { ok: false, error: { code: "not_found", message: "未知媒体守护接口。" } });
    }

    port = await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, LOOPBACK, () => {
        server.off("error", reject);
        resolve(server.address().port);
      });
    });

    const descriptor = {
      version: 1, pid: process.pid, hostKey, hostPid, port, token,
      runtimeInstanceId: media.runtimeInstanceId,
      dataRoot: media.dataRoot, modelsRoot: media.modelsRoot, cepRoot: path.resolve(cepRoot),
    };
    atomicWriteJson(descriptorFile, descriptor);

    const stopServer = () => new Promise(resolve => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    });

    function removeOwnDescriptor() {
      try {
        const current = readDescriptor(descriptorFile);
        if (current && current.pid === process.pid && current.token === token) {
          fs.unlinkSync(descriptorFile);
        }
      } catch (error) { console.warn("清理媒体守护进程描述文件失败", descriptorFile, error.message); }
    }

    function shutdown(reason) {
      if (closing) return closing;
      draining = true;
      clearInterval(sweepTimer);
      closing = Promise.resolve().then(async () => {
        removeOwnDescriptor();
        const results = await Promise.allSettled([
          stopServer(),
          media?.close?.(),
          model?.close?.(),
        ]);
        for (const result of results) {
          if (result.status === "rejected") console.warn("关闭媒体守护进程资源失败", reason, result.reason);
        }
      }).finally(() => {
        removeOwnDescriptor();
        process.exit(0);
      });
      return closing;
    }

    function pruneDeadLeases(now) {
      for (const [id, lease] of leases) {
        if ((lease.pid && exited(lease.pid)) || now - lease.lastSeen > LEASE_TTL_MS) {
          leases.delete(id);
        }
      }
    }

    function evaluateLifecycle() {
      if (draining) return;
      const now = Date.now();
      // 所属 AE 进程退出时，无论是否仍有残留任务立即优雅清理，防止孤儿进程。
      if (hostPid && exited(hostPid)) {
        void shutdown("ae_exited");
        return;
      }
      pruneDeadLeases(now);
      if (leases.size > 0 || media.hasActiveJobs()) {
        idleSince = null;
        return;
      }
      if (idleSince === null) idleSince = now;
      if (now - idleSince >= idleGraceMs) {
        void shutdown("idle");
      }
    }

    media.onIdle?.(() => evaluateLifecycle());
    const sweepTimer = setInterval(evaluateLifecycle, Math.min(SWEEP_INTERVAL_MS, Math.max(250, Math.floor(idleGraceMs / 2))));
    process.on("SIGTERM", () => void shutdown("sigterm"));
    process.on("SIGINT", () => void shutdown("sigint"));
    process.on("exit", removeOwnDescriptor);
  } catch (error) {
    try { await media?.close?.(); } catch (cause) { console.warn("启动失败后关闭媒体引擎失败", cause); }
    try { await model?.close?.(); } catch (cause) { console.warn("启动失败后关闭模型失败", cause); }
    if (server?.listening) server.close();
    throw error;
  } finally {
    unlock();
  }
}

module.exports = { main };

if (require.main === module) {
  main().catch(error => {
    console.error("AeLocalizer media daemon failed:", error?.message || error);
    process.exit(1);
  });
}
