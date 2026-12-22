"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { connectOrStart, resolveHostKey } = require("./index.cjs");
const { connectOrStartMediaDaemon, daemonFiles } = require("./media-client.cjs");
const localization = require("./localization.cjs");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

function mkTempRoot(t, prefix) {
  const base = process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

async function waitFor(predicate, timeoutMs = 8000, stepMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
  return false;
}

test("P1-05: same-build AE instances with distinct PID/created stay isolated while same-instance panels still share", async t => {
  // Node 按登记顺序执行清理，先注销实例再移除保存会话信息的目录。
  let instA1, instB1, instA2;
  t.after(() => instA2?.close());
  t.after(() => instB1?.close());
  t.after(() => instA1?.close());
  const root = mkTempRoot(t, "cep-p105-");
  const dataRoot = path.join(root, "workspace");
  const runtimeRoot = path.join(root, "runtime");
  const cepRoot = path.resolve(__dirname, "..");

  const summonHits = { a: 0, b: 0 };
  t.mock.method(localization, "connect", async ({ host }) => ({
    hostPid: host?.pid,
    capability: () => ({ localization: true }),
    features: async () => ({}),
    handle: async (method, pathname) => (pathname === "/localization/status" ? { state: "stopped", build: host.build } : {}),
    close: async () => {},
  }));

  const hostA = { appId: "AEFT", version: "24.1", build: "24.1.0.78", pid: 41001, created: "133800010000000000" };
  const hostB = { appId: "AEFT", version: "24.1", build: "24.1.0.78", pid: 41002, created: "133800020000000000" };
  assert.notEqual(resolveHostKey(hostA), resolveHostKey(hostB));

  instA1 = await connectOrStart({
    cepRoot, dataRoot, runtimeRoot, host: hostA,
    quickEffects: { summon: () => { summonHits.a++; }, editing: () => {}, directories: () => ({}), effectIds: () => [] },
  });
  assert.equal(instA1.shared, false);
  assert.equal(instA1.hostPid, 41001);

  instB1 = await connectOrStart({
    cepRoot, dataRoot, runtimeRoot, host: hostB,
    quickEffects: { summon: () => { summonHits.b++; }, editing: () => {}, directories: () => ({}), effectIds: () => [] },
  });
  assert.equal(instB1.shared, false, "同版本另一 AE 实例必须启动独立本机服务");
  assert.equal(instB1.hostPid, 41002);
  assert.notEqual(instB1.baseUrl, instA1.baseUrl);
  assert.notEqual(instB1.token, instA1.token);

  // 同一 AE 实例内的第二个面板仍应共享服务。
  instA2 = await connectOrStart({ cepRoot, dataRoot, runtimeRoot, host: hostA });
  assert.equal(instA2.shared, true);
  assert.equal(instA2.baseUrl, instA1.baseUrl);
  assert.equal(instA2.hostPid, 41001);

  // 在实例 B 中唤起快找只能命中实例 B，不得误唤实例 A。
  const resB = await fetch(instB1.baseUrl + "/quick-effects/summon", {
    method: "POST",
    headers: { Authorization: "Bearer " + instB1.token, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(resB.status, 200);
  assert.deepEqual(summonHits, { a: 0, b: 1 });
});

test("P1-05: rejects startup if localization hostPid disagrees with panel host.pid", async t => {
  const root = mkTempRoot(t, "cep-p105-mismatch-");
  const dataRoot = path.join(root, "workspace");
  const runtimeRoot = path.join(root, "runtime");
  const cepRoot = path.resolve(__dirname, "..");

  t.mock.method(localization, "connect", async () => ({
    hostPid: 99999,
    capability: () => ({ localization: true }),
    features: async () => ({}),
    close: async () => {},
  }));

  await assert.rejects(
    connectOrStart({
      cepRoot, dataRoot, runtimeRoot,
      host: { appId: "AEFT", version: "24.1", build: "24.1.0.78", pid: 41001, created: "133800010000000000" },
    }),
    error => error?.code === "host_pid_mismatch"
  );
});

test("P1-06 (defense B): owner with deferCloseWhileActive stays alive until attached clients detach and active jobs finish", async t => {
  const root = mkTempRoot(t, "cep-p106-lease-");
  const dataRoot = path.join(root, "workspace");
  const runtimeRoot = path.join(root, "runtime");
  const cepRoot = path.resolve(__dirname, "..");
  const host = { appId: "AEFT", version: "25.0", build: "25.0.0.10", pid: 42001, created: "133800030000000000" };

  t.mock.method(localization, "connect", async () => ({
    hostPid: 42001,
    capability: () => ({ localization: true }),
    features: async () => ({}),
    close: async () => {},
  }));

  let jobActive = true;
  let idleCb;
  let mediaClosed = false;
  const fakeMedia = {
    available: true,
    runtimeInstanceId: "fake-media-1",
    hasActiveJobs: () => jobActive,
    onIdle: cb => { idleCb = cb; return () => { idleCb = undefined; }; },
    handle: async (method, pathname) => (method === "GET" && pathname === "/jobs" ? [{ id: "job1", state: jobActive ? "running" : "completed" }] : undefined),
    close: async () => { mediaClosed = true; },
  };

  const owner = await connectOrStart({
    cepRoot, dataRoot, runtimeRoot, host,
    deferCloseWhileActive: true,
    media: () => fakeMedia,
  });
  t.after(() => owner.close({ force: true }));
  assert.equal(owner.shared, false);

  const client = await connectOrStart({ cepRoot, dataRoot, runtimeRoot, host, trackClient: true });
  t.after(() => client.close());
  assert.equal(client.shared, true);

  // 关闭首个启动服务的面板：此时仍有附着客户端和运行中任务，服务必须继续存活且不取消任务。
  await owner.close();
  assert.equal(mediaClosed, false, "存在存活客户端或运行中任务时不得关闭媒体引擎");
  const aliveRes = await fetch(client.baseUrl + "/jobs", { headers: { Authorization: "Bearer " + client.token } });
  assert.equal(aliveRes.status, 200);
  const aliveBody = await aliveRes.json();
  assert.equal(aliveBody.data[0].state, "running");

  // 客户端注销但任务仍在跑：仍保持运行。
  await client.close();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(mediaClosed, false, "仍有活跃任务时不得中止服务");

  // 任务完成后：服务自动触发优雅排空关闭。
  jobActive = false;
  idleCb?.();
  const stopped = await waitFor(() => mediaClosed, 5000);
  assert.equal(stopped, true, "全部客户端退出且活跃任务完成后应自动关闭服务");
});

test("P1-06 (defense A): detached media-daemon survives primary service close, serves reconnected sibling, and exits cleanly when idle", { timeout: 25_000 }, async t => {
  const root = mkTempRoot(t, "cep-p106-daemon-");
  const dataRoot = path.join(root, "workspace");
  const mediaDataRoot = path.join(root, "media-cache");
  const runtimeRoot = path.join(root, "runtime");
  const cepRoot = path.resolve(__dirname, "..");
  const host = { appId: "AEFT", version: "25.0", build: "25.0.0.20", pid: process.pid, created: "133800040000000000" };

  t.mock.method(localization, "connect", async () => ({
    hostPid: process.pid,
    capability: () => ({ localization: true }),
    features: async () => ({}),
    close: async () => {},
  }));

  let firstDaemonPid;
  const mediaFactory = ({ hostKey, hostPid, runtimeRoot: rt }) => connectOrStartMediaDaemon({
    cepRoot, hostKey, hostPid, runtimeRoot: rt, dataRoot: mediaDataRoot,
    nodeExecutable: process.execPath, idleGraceMs: 900,
  });

  const primary = await connectOrStart({ cepRoot, dataRoot, runtimeRoot, host, media: mediaFactory });
  const daemonMeta = daemonFiles({ runtimeRoot, hostKey: resolveHostKey(host), cepRoot, dataRoot: mediaDataRoot });
  const desc1 = JSON.parse(fs.readFileSync(daemonMeta.descriptorFile, "utf8"));
  firstDaemonPid = desc1.pid;
  t.after(() => { if (firstDaemonPid && isAlive(firstDaemonPid)) process.kill(firstDaemonPid, "SIGTERM"); });

  assert.equal(isAlive(firstDaemonPid), true, "独立媒体守护进程应正在运行");
  const jobsRes1 = await fetch(primary.baseUrl + "/jobs", { headers: { Authorization: "Bearer " + primary.token } });
  assert.equal(jobsRes1.status, 200);
  assert.deepEqual((await jobsRes1.json()).data, []);
  const poll = async (client, query) => {
    const response = await fetch(client.baseUrl + "/jobs?" + query, { headers: { Authorization: "Bearer " + client.token } });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  const first = await poll(primary, "since=0");
  assert.deepEqual(first.jobs, []);
  assert.ok(first.revision > 0);
  const cursor = "since=" + first.revision + "&delta=" + first.instance;
  assert.deepEqual(await poll(primary, cursor), { revision: first.revision, instance: first.instance, unchanged: true });

  // 模拟关闭最先启动服务的主面板：primary 退出，但 media-daemon 必须继续存活以支撑其他面板无损重连。
  await primary.close();
  assert.equal(isAlive(firstDaemonPid), true, "主面板关闭后独立媒体守护进程必须保持存活，不得中断任务");

  // 模拟独立媒体面板重连成为新 owner：应秒级复连同一个 media-daemon（相同 PID 与 runtimeInstanceId）。
  const successor = await connectOrStart({ cepRoot, dataRoot, runtimeRoot, host, media: mediaFactory });
  assert.equal(successor.shared, false);
  assert.equal(successor.mediaInstanceId, primary.mediaInstanceId, "重连后必须复连同一个独立媒体守护进程实例");
  const desc2 = JSON.parse(fs.readFileSync(daemonMeta.descriptorFile, "utf8"));
  assert.equal(desc2.pid, firstDaemonPid);
  const jobsRes2 = await fetch(successor.baseUrl + "/jobs", { headers: { Authorization: "Bearer " + successor.token } });
  assert.equal(jobsRes2.status, 200);
  assert.equal((await poll(successor, cursor)).unchanged, true);
  const id = "c".repeat(32), folder = path.join(mediaDataRoot, "jobs", id);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "job.json"), JSON.stringify({ id, kind: "audio", state: "failed" }));
  const changed = await poll(successor, cursor);
  assert.ok(changed.revision > first.revision);
  assert.deepEqual(changed.order, [id]);
  assert.equal(changed.jobs[0].state, "failed");
  assert.equal((await poll(successor, "since=" + changed.revision)).unchanged, true);

  // 关闭最后一个存活面板后，无活跃任务满宽限期应自动优雅退出且删除描述符，不留僵尸进程。
  await successor.close();
  const exitedCleanly = await waitFor(() => !isAlive(firstDaemonPid) && !fs.existsSync(daemonMeta.descriptorFile), 8000, 100);
  assert.equal(exitedCleanly, true, "全部面板退出且空闲期满后，媒体守护进程应自动退出并清理描述符");
});

test("daemon publishes pending capabilities and updates an already connected client when FFmpeg finishes", async t => {
  const root = mkTempRoot(t, "cep-probe-");
  let readingCapabilities = false, service;
  t.mock.method(localization, "connect", async () => ({
    hostPid: process.pid, capability: () => ({}), close: async () => {},
    features: async () => { readingCapabilities = true; return {}; },
  }));
  const config = { cepRoot: root, runtimeRoot: root, hostKey: "delayed", dataRoot: path.join(root, "cache"), idleGraceMs: 500 };
  const files = daemonFiles(config);
  const child = spawn(process.execPath, ["-e", [
    "const callbacks = [];",
    "require('node:child_process').execFile = (file, args, opts, cb) => callbacks.push([args[1], cb]);",
    "process.once('message', () => {",
    "  const encoders = 'libx264 aac png gif libvpx-vp9 libopus prores_ks pcm_s16le'.split(' ').map(s => ' V..... ' + s + ' codec\\n').join('');",
    "  for (const [flag, cb] of callbacks) cb(null, flag === '-filters' ? 'minterpolate palettegen paletteuse' : encoders);",
    "});",
    "require('./media-daemon.cjs').main();",
  ].join("\n")], { cwd: __dirname, windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, AELOC_CEP_FFMPEG: process.execPath, AELOC_CEP_FFPROBE: process.execPath,
      AELOC_MEDIA_DAEMON_CONFIG: JSON.stringify({ ...config, ...files }) } });
  const exit = once(child, "exit");
  try {
    assert.ok(await waitFor(() => fs.existsSync(files.descriptorFile)));
    const client = await connectOrStartMediaDaemon(config);
    assert.equal(client.daemonPid, child.pid);
    assert.equal(client.meta.ready, false);
    assert.equal(client.features.quickExport.available, false);
    const ready = client.ready;
    assert.equal(typeof ready.then, "function");
    service = await connectOrStart({
      cepRoot: root, runtimeRoot: path.join(root, "sessions"), dataRoot: path.join(root, "workspace"),
      host: { appId: "AEFT", version: "25.0", build: "25.0.0.10", pid: process.pid }, media: client,
    });
    const capabilities = fetch(service.baseUrl + "/capabilities", { headers: { Authorization: "Bearer " + service.token } });
    assert.ok(await waitFor(() => readingCapabilities));
    child.send("finish");
    await ready;
    const response = await capabilities;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.media.quickExport.available, true);
    assert.equal(client.meta.ready, true);
    assert.equal(client.features.quickExport.available, true);
    assert.equal(client.features.ffmpegInterpolation.available, true);
    assert.equal(client.mediaModels.interpolation.find(model => model.id === "ffmpeg").available, true);
    await service.close();
    await client.close();
    assert.ok(await waitFor(() => child.exitCode !== null));
    assert.deepEqual(await exit, [0, null]);
  } finally {
    await service?.close();
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exit;
  }
});

async function daemonEndpoint(root, respond) {
  const token = require("node:crypto").randomBytes(32).toString("hex");
  const server = require("node:http").createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + token);
    req.resume();
    respond(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const config = { cepRoot: root, runtimeRoot: root, hostKey: "busy", dataRoot: root };
  const files = daemonFiles(config);
  const descriptor = JSON.stringify({ version: 1, pid: process.pid, port: server.address().port, token, hostKey: config.hostKey });
  fs.writeFileSync(files.descriptorFile, descriptor);
  return { config, files, descriptor, close() { server.closeAllConnections(); server.close(); } };
}

test("slow live daemon prevents both client replacement and concurrent daemon publication", async t => {
  const root = mkTempRoot(t, "cep-live-");
  let probes = 0;
  const endpoint = await daemonEndpoint(root, req => { assert.equal(req.url, "/meta"); probes++; });
  const { config, files, descriptor } = endpoint;
  const other = spawn(process.execPath, [require.resolve("./media-daemon.cjs")], {
    windowsHide: true, stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, AELOC_MEDIA_DAEMON_CONFIG: JSON.stringify({ ...config, ...files, idleGraceMs: 500 }) },
  });
  const exit = once(other, "exit");
  try {
    await assert.rejects(connectOrStartMediaDaemon(config), { code: "media_daemon_busy", pid: process.pid });
    assert.ok(await waitFor(() => other.exitCode !== null));
    assert.deepEqual(await exit, [0, null]);
    assert.equal(probes, 2);
    assert.equal(fs.readFileSync(files.descriptorFile, "utf8"), descriptor);
  } finally {
    endpoint.close();
    if (other.exitCode === null && !other.signalCode) other.kill();
    await exit;
  }
});

test("unknown clear-cache outcome is never replayed and a failed activity check defers shutdown", async t => {
  const root = mkTempRoot(t, "cep-clear-");
  let clears = 0, failMeta = false;
  const endpoint = await daemonEndpoint(root, (req, res) => {
    if (req.url === "/clear-cache") { clears++; req.socket.destroy(); return; }
    if (failMeta && req.url === "/meta") { req.socket.destroy(); return; }
    res.end(JSON.stringify({ ok: true, data: { pid: process.pid, draining: false, activeJobs: false, ready: true, dataRoot: root } }));
  });
  const client = await connectOrStartMediaDaemon(endpoint.config);
  try {
    await assert.rejects(client.clearCache(), { code: "ECONNRESET" });
    assert.equal(clears, 1);
    assert.equal(await client.hasActiveJobs(), false);
    failMeta = true;
    assert.equal(await client.hasActiveJobs(), true);
  } finally {
    await client.close();
    endpoint.close();
  }
});

test("an oversized job gets an uncommitted 413 before the panel finishes uploading", async t => {
  const http = require("node:http");
  const root = mkTempRoot(t, "cep-upload-");
  const service = await require("./index.cjs").start({
    cepRoot: root, dataRoot: path.join(root, "data"), host: { appId: "AEFT", build: "23.0.0.59" },
  });
  const request = http.request(service.baseUrl + "/jobs", {
    method: "POST", headers: {
      Authorization: "Bearer " + service.token, "Content-Type": "application/json",
      "Content-Length": 2 * 1024 * 1024 + 1, Connection: "keep-alive",
    },
  });
  try {
    const reply = once(request, "response");
    request.write("{");
    const [response] = await reply;
    let raw = "";
    response.setEncoding("utf8");
    for await (const chunk of response) raw += chunk;
    assert.equal(response.statusCode, 413);
    assert.notEqual(response.headers.connection, "close");
    assert.equal(response.headers["x-aeloc-committed"], "false");
    const body = JSON.parse(raw);
    assert.deepEqual([body.error.code, body.committed], ["body_too_large", false]);
  } finally {
    request.destroy();
    await service.close();
  }
});

test("host discovery shares a pending request but retries after a failed bundled Node lookup", async () => {
  let calls = 0;
  const warnings = [], scripts = {};
  const file = require.resolve("./scripts.cjs");
  const load = name => name !== "child_process" ? require(name) : {
    execFile(bin, args, opts, cb) {
      if (++calls === 1) cb(new Error("CIM unavailable"));
      else cb(null, { stdout: JSON.stringify({ pid: 4812, created: "123" }) });
    },
  };
  const processInfo = { platform: "win32", env: { SystemRoot: "C:/Windows" }, execPath: "runtime/node/node.exe", pid: process.pid };
  require("node:vm").compileFunction(fs.readFileSync(file, "utf8"), ["require", "module", "process", "console"])(
    load, scripts, processInfo, { warn: (...args) => warnings.push(args.join(" ")) });
  const { resolveCurrentAeHost } = scripts.exports;
  const initial = resolveCurrentAeHost();
  assert.equal(resolveCurrentAeHost(), initial);
  assert.equal(await initial, null);
  assert.match(warnings[0], /node\.exe.*CIM unavailable/);
  assert.equal((await resolveCurrentAeHost()).pid, 4812);
  assert.equal((await resolveCurrentAeHost()).pid, 4812);
  assert.equal(calls, 2);
});

function cpuModel(t, ready) {
  const { EventEmitter } = require("node:events");
  const root = mkTempRoot(t, "cep-cpu-");
  fs.mkdirSync(path.join(root, "llama"));
  fs.writeFileSync(path.join(root, "llama/llama-server.exe"), "model fixture");
  fs.writeFileSync(path.join(root, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"), "weights fixture");
  const children = [], checks = [], module = {};
  const load = name => {
    if (name === "child_process") return { spawn(bin, args) {
      assert.equal(args[args.indexOf("--n-gpu-layers") + 1], "0");
      const child = new EventEmitter();
      child.killed = false;
      child.kill = () => { child.killed = true; queueMicrotask(() => child.emit("close")); };
      children.push(child);
      return child;
    } };
    if (name === "http") return { get(url, { signal }, callback) {
      const request = new EventEmitter();
      const respond = () => callback({ statusCode: 200, resume() {} });
      checks.push({ signal, respond });
      if (ready) queueMicrotask(respond);
      else signal.addEventListener("abort", () => request.emit("error", new Error("aborted")), { once: true });
      return request;
    } };
    return require(name);
  };
  require("node:vm").compileFunction(fs.readFileSync(require.resolve("./model.cjs"), "utf8"),
    ["module", "require", "process"])(module, load, { env: {} });
  const runtime = module.exports.createModelRuntime(root, { modelsRoot: root });
  t.after(() => runtime.close());
  return { runtime, children, checks };
}

test("CPU subtitle model is reclaimed after idle, can restart, and keeps a live localization endpoint", async t => {
  const { runtime, children } = cpuModel(t, true);
  await runtime.startSubtitles();
  runtime.scheduleSubtitleIdleRelease(1);
  assert.ok(await waitFor(() => children[0].killed));
  const endpoint = await runtime.startSubtitles();
  assert.equal(children.length, 2);
  runtime.scheduleSubtitleIdleRelease(1);
  assert.equal(await runtime.start(), endpoint);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(children[1].killed, false);
  await runtime.releaseSubtitles();
  assert.equal(await runtime.start(), endpoint);
  await runtime.close();
  assert.equal(children[1].killed, true);
});

test("cancelling the last CPU subtitle waiter aborts an outstanding health check immediately", async t => {
  const { runtime, children, checks } = cpuModel(t, false);
  const first = new AbortController(), second = new AbortController();
  const a = runtime.startSubtitles(first.signal), b = runtime.startSubtitles(second.signal);
  assert.ok(await waitFor(() => checks.length > 0));
  first.abort();
  await assert.rejects(a, /已取消/);
  assert.equal(checks[0].signal.aborted, false);
  assert.equal(children[0].killed, false);
  second.abort();
  await assert.rejects(b, /已取消/);
  assert.equal(checks[0].signal.aborted, true);
  assert.equal(children[0].killed, true);
  assert.equal(children.length, 1);
  const next = runtime.startSubtitles();
  assert.ok(await waitFor(() => checks.length === 2));
  checks[1].respond();
  assert.ok((await next).baseUrl);
  await runtime.releaseSubtitles();
  assert.equal(children[1].killed, true);
});

test("production pagehide preserves an in-process job after daemon failure and waits for the remaining panel", async t => {
  const root = mkTempRoot(t, "cep-fallback-");
  const host = { appId: "AEFT", version: "25.0", build: "25.0.0.10", pid: process.pid };
  const options = { cepRoot: root, dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "sessions"), host };
  t.mock.method(localization, "connect", async () => ({
    hostPid: host.pid, capability: () => ({}), features: async () => ({}), close: async () => {},
  }));
  const ts = require("../frontend/node_modules/typescript");
  const source = fs.readFileSync(path.join(__dirname, "../frontend/src/adapter.ts"), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } });
  let pagehide, owner, media, fallback = 0, closing, reconnection;
  const window = { __adobe_cep__: { getSystemPath: () => root }, setTimeout, clearTimeout,
    addEventListener(name, handler) { if (name === "pagehide") pagehide = handler; },
    cep_node: { require(name) {
      if (name === path.join(root, "local/index.cjs")) return { async connectOrStart(start) {
        assert.equal(start.deferCloseWhileActive, true);
        if (owner) return reconnection = await connectOrStart({ ...start, ...options });
        owner = await connectOrStart({ ...start, ...options });
        return { ...owner, close(opts) { closing = owner.close(opts); return closing; } };
      } };
      if (name === path.join(root, "local/media-client.cjs")) return {
        resolveDaemonNodeExecutable: () => process.execPath,
        async connectOrStartMediaDaemon() { fallback++; throw new Error("daemon failed"); },
      };
      if (name === path.join(root, "media/jobs.cjs")) return { createMedia({ cepRoot }) {
        return media = require("../media/jobs.cjs").createMedia({ cepRoot, dataRoot: path.join(root, "jobs") });
      } };
      return require(name);
    } } };
  const frontend = {};
  let disconnected = false;
  function request(url, init) {
    if (url.endsWith("/jobs") && !disconnected) {
      disconnected = true;
      throw new TypeError("connection interrupted");
    }
    if (disconnected && url === owner.healthUrl) throw new TypeError("health unavailable");
    return fetch(url, init);
  }
  require("node:vm").compileFunction(code.outputText, ["exports", "require", "window", "fetch"])(
    frontend, () => ({ extensionDirectory: value => value, flushSharedUiState: async () => true }), window, request);
  await frontend.adapter.connect(host);
  assert.equal(fallback, 1);
  const peer = await connectOrStart({ ...options, trackClient: true });
  const gate = Promise.withResolvers();
  try {
    assert.equal(peer.shared, true);
    assert.deepEqual(await frontend.adapter.jobs(), []);
    assert.equal(reconnection.shared, true);
    assert.equal(reconnection.token, owner.token);
    media.setTranslationProvider(undefined, true, () => gate.promise);
    const job = media.handle("POST", "/jobs", { kind: "subtitleExport",
      selection: { composition: { frameDuration: 1 / 25 }, layers: [
        { id: 1, name: "字幕", eligible: false, sourceIn: 0, sourceOut: 2, rangeStart: 0, rangeEnd: 2 },
      ] }, options: { language: "zh", captionsByLayer: { 1: [{ start: 0, end: 1, text: "字幕" }] } } });
    assert.ok(await waitFor(() => job.state === "running"));
    pagehide();
    assert.ok(await waitFor(() => closing !== undefined));
    await closing;
    assert.equal(job.state, "running");
    gate.resolve();
    assert.ok(await waitFor(() => job.state === "completed"));
    const result = await fetch(peer.baseUrl + "/jobs/" + job.id, { headers: { Authorization: "Bearer " + peer.token } });
    assert.equal((await result.json()).data.state, "completed");
    let stopped = false;
    const exit = media.confirmedExit.then(() => { stopped = true; });
    await peer.close();
    assert.ok(await waitFor(() => stopped));
    await exit;
  } finally {
    gate.resolve();
    await peer.close();
    await reconnection?.close();
    await owner.close({ force: true });
  }
});
