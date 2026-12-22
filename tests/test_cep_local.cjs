"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const { spawn } = childProcess;
const { createRequire } = require("node:module");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const vm = require("node:vm");
const { getEnvironmentData, setEnvironmentData } = require("node:worker_threads");
const { executeCopyBatch, runCopyWorker } = require("../cep/local/copy-worker.cjs");
const { start, connectOrStart } = require("../cep/local/index.cjs");
const { connect, statusFromEngine } = require("../cep/local/localization.cjs");
const { createMedia } = require("../cep/media/jobs.cjs");
const rustPipe = require("../cep/local/rust-pipe.cjs");
const { RustPipe } = rustPipe;

const cepProductionFiles = ["local", "media"].flatMap(area => {
  const directory = path.resolve(__dirname, "../cep", area);
  return fs.readdirSync(directory).filter(name => name.endsWith(".cjs") && !name.endsWith(".test.cjs"))
    .map(name => path.join(directory, name));
});

test("CEP production sources keep incompatible APIs out of unguarded code", () => {
  const forbiddenImports = /\brequire\s*\(\s*(['"])(?:node:[^'"]*|timers\/promises|stream\/promises)\1/;
  const trivia = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\r\n]*)*`;
  const sharedWait = new RegExp(String.raw`\b(?:new\b${trivia}SharedArrayBuffer\b|Atomics\b${trivia}(?:\??\.${trivia}wait|(?:\?\.${trivia})?\[${trivia}['"]wait['"]${trivia}\])${trivia}(?:\?\.${trivia})?\()`);
  // Exempt only the protected try body; the condition and catch still get scanned.
  const guardedWait = /^(function sleepBrieflySync\(ms\) \{\s*if \([^{}]*\) \{\s*try \{)[^{}]*(\} catch \{)/m;
  const workspaceFile = require.resolve("../cep/local/workspace.cjs");
  for (const file of cepProductionFiles) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, forbiddenImports, file);
    assert.doesNotMatch(file === workspaceFile ? source.replace(guardedWait, "$1$2") : source, sharedWait, file);
  }
});

async function verifyRestrictedCep({ files, root, browser, nw, noSab, noAtomics, allowWait, expectedWaits = [] }) {
  const assert = require("assert/strict"), fs = require("fs"), path = require("path");
  const Module = require("module"), load = Module._load;
  Module._load = function (request) {
    if (request.startsWith("node:") || ["timers/promises", "stream/promises", "worker_threads"].includes(request)) {
      throw Object.assign(new Error("Cannot find module '" + request + "'"), { code: "MODULE_NOT_FOUND" });
    }
    return load.apply(this, arguments);
  };
  global.AggregateError = undefined;
  if (nw) Object.defineProperty(process.versions, "nw", { value: "0.63.2" });
  if (browser) {
    global.window = global;
    global.location = require("url").pathToFileURL(path.join(root, "index.html"));
    global.crossOriginIsolated = false;
  }
  const NativeSharedArrayBuffer = global.SharedArrayBuffer, nativeWait = global.Atomics.wait;
  let allocations = 0;
  const waits = [];
  global.SharedArrayBuffer = noSab ? undefined : class extends NativeSharedArrayBuffer {
    constructor(size) { super(size); allocations++; }
  };
  global.Atomics = noAtomics ? undefined : { wait(array, index, expected, ms) {
    waits.push(ms);
    if (allowWait) return nativeWait(array, index, expected, ms);
    throw new TypeError("Atomics.wait cannot be called in this context");
  } };

  // Fresh child and module cache: even transitive imports use the restricted loader.
  for (const file of files) require(file);
  const { tryMarkerLock } = require(files.find(file => path.basename(file) === "workspace.cjs"));
  const lock = path.join(root, "marker.lock"), release = tryMarkerLock(lock);
  assert.equal(typeof release, "function");
  assert.equal(allocations, 0, "the wait buffer must not be allocated before a retry");
  assert.deepEqual(waits, []);
  const [marker] = fs.readdirSync(lock), { unlinkSync } = fs;
  let attempts = 0;
  fs.unlinkSync = file => {
    if (path.basename(file) === marker && ++attempts <= 2) {
      throw Object.assign(new Error("transient marker sharing conflict"), { code: "EBUSY" });
    }
    return unlinkSync(file);
  };
  try { release(); }
  finally { fs.unlinkSync = unlinkSync; }
  assert.equal(attempts, 3, "marker deletion must retry twice before release returns");
  assert.equal(fs.existsSync(lock), false, "marker and lock directory must be removed synchronously");
  assert.deepEqual(waits, expectedWaits);
  assert.equal(allocations, expectedWaits.length ? 1 : 0);

  if (browser && nw) {
    const { connectOrStart } = require(files.find(file => path.basename(file) === "index.cjs"));
    const owner = await connectOrStart({ cepRoot: root, dataRoot: path.join(root, "profile"), runtimeRoot: path.join(root, "runtime") });
    try {
      assert.equal(owner.shared, false);
      const response = await new Promise((resolve, reject) => {
        require("http").get(owner.healthUrl, { headers: { Authorization: "Bearer " + owner.token, Origin: "null" } }, resolve)
          .on("error", reject);
      });
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), {
        ok: true, data: { version: 1, pid: process.pid, draining: false },
      });
    } finally { await owner.close(); }
    assert.deepEqual(waits, [], "the CEP renderer must never call the blocking API");
  }
}

for (const [label, environment] of Object.entries({
  "CEP 12 file:// renderer": { browser: true, nw: true, noSab: true },
  "NW.js with SharedArrayBuffer": { nw: true },
  "browser with SharedArrayBuffer": { browser: true },
  "missing SharedArrayBuffer": { noSab: true },
  "missing Atomics": { noAtomics: true },
  "Atomics.wait rejected by host": { expectedWaits: [1] },
  "Atomics.wait supported": { allowWait: true, expectedWaits: [1, 2] },
})) {
  test(`CEP module loading and marker retry: ${label}`, t => {
    const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "cep-runtime-compat-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const input = { files: cepProductionFiles, root, ...environment };
    const result = childProcess.spawnSync(process.execPath, ["-e", `
      (${verifyRestrictedCep})(${JSON.stringify(input)}).catch(error => { console.error(error); process.exitCode = 1; });
    `], { encoding: "utf8", timeout: 5000, windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
}

test("CEP service uses the physical package directory through a Windows junction", {
  skip: process.platform !== "win32",
}, async (context) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || __dirname, "cep-junction-")));
  const packaged = path.join(root, "packaged");
  const alias = path.join(root, "installed");
  const runtime = path.join(packaged, "runtime", "localization");
  const executable = path.join(runtime, "AeLocalizerService.exe");
  context.after(() => {
    if (fs.existsSync(alias)) fs.unlinkSync(alias);
    fs.rmSync(executable, { force: true });
    for (const directory of [runtime, path.dirname(runtime), packaged, root]) {
      if (fs.existsSync(directory)) fs.rmdirSync(directory);
    }
  });
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(executable, "");
  fs.symlinkSync(packaged, alias, "junction");
  const build = "24.1.0.78";
  const open = context.mock.method(rustPipe, "open", () => ({
    async request({ command }) {
      return command === "cep-host" ? { build, pid: 1 } : { available: true, session: {} };
    },
    async close() {},
  }));
  const service = await connect({ cepRoot: alias, host: { appId: "AEFT", build } });
  context.after(() => service.close());
  assert.equal(service.capability().localization, true);
  assert.deepEqual(open.mock.calls.map(call => call.arguments), [[executable, build, undefined, undefined]]);
});

test("loopback authentication and media routing work with localization unavailable", async (context) => {
  const calls = [];
  const media = {
    available: true,
    features: { beatMarkers: { available: true }, quickExport: { available: false, reason: "缺少编码器。" } },
    handle(method, pathname, body) {
      calls.push({ method, pathname, body });
      if (pathname === "/jobs") return { accepted: true };
      throw Object.assign(new Error("任务不存在。"), { status: 404, code: "job_not_found" });
    },
    async close() { calls.push("closed"); },
  };
  const runtime = await start({ cepRoot: __dirname, host: { appId: "AEFT", build: "23.0.0.59" }, media });
  context.after(() => runtime.close());
  assert.match(runtime.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  const headers = { Authorization: "Bearer " + runtime.token, "Content-Type": "application/json", Origin: "null" };

  let response = await fetch(runtime.baseUrl + "/capabilities");
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-aeloc-committed"), "false");
  const unauthorized = await response.json();
  assert.deepEqual([unauthorized.error.code, unauthorized.committed], ["unauthorized", false]);

  response = await fetch(runtime.baseUrl + "/jobs", { headers: { ...headers, Origin: "https://example.invalid" } });
  assert.equal(response.status, 403);
  assert.equal(response.headers.has("access-control-allow-origin"), false);
  assert.equal(response.headers.get("x-aeloc-committed"), "false");
  assert.equal((await response.json()).committed, false);

  response = await fetch(runtime.baseUrl + "/capabilities", {
    method: "OPTIONS",
    headers: { Origin: "null", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "content-type,authorization" },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "null");

  response = await fetch(runtime.baseUrl + "/capabilities", { headers });
  const capabilities = (await response.json()).data;
  assert.equal(capabilities.version, 1);
  assert.equal(capabilities.localization, false);
  assert.equal(capabilities.sceneDetection, true);
  assert.deepEqual(capabilities.media, media.features);
    assert.deepEqual(capabilities.tutorials, { metadata: { available: true }, notes: { available: true }, discover: { available: true } });
  assert.equal(capabilities.mode, "cep");
  assert.ok(capabilities.localizationReason);

  response = await fetch(runtime.baseUrl + "/localization/status", { headers });
  const unavailable = (await response.json()).data;
  assert.equal(unavailable.state, "unavailable");
  assert.equal(unavailable.restored, undefined);
  for (const action of ["start", "stop"]) {
    response = await fetch(runtime.baseUrl + "/localization/" + action, { method: "POST", headers });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("x-aeloc-committed"), "false");
    const body = await response.json();
    assert.deepEqual([body.ok, body.error.code, body.committed], [false, "localization_unavailable", false]);
  }

  response = await fetch(runtime.baseUrl + "/localization/dictionary", { method: "POST", headers,
    body: JSON.stringify({ action: "save", key: "Blur", zh: "模糊" }) });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("x-aeloc-committed"), "false");
  const offline = await response.json();
  assert.deepEqual([offline.error.code, offline.committed], ["localization_unavailable", false]);

  response = await fetch(runtime.baseUrl + "/jobs", { method: "POST", headers, body: '"bad shape"' });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("x-aeloc-committed"), "false");
  const badJson = await response.json();
  assert.deepEqual([badJson.error.code, badJson.committed], ["invalid_json", false]);

  for (const [route, limit] of [["/localization/dictionary", 256 * 1024], ["/jobs", 2 * 1024 * 1024]]) {
    response = await fetch(runtime.baseUrl + route, { method: "POST", headers, body: " ".repeat(limit) });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "invalid_json", "the exact byte limit reaches the parser");
    response = await fetch(runtime.baseUrl + route, { method: "POST", headers, body: " ".repeat(limit + 1) });
    assert.equal(response.status, 413);
    assert.equal(response.headers.get("x-aeloc-committed"), "false");
    const tooLarge = await response.json();
    assert.deepEqual([tooLarge.error.code, tooLarge.committed], ["body_too_large", false]);
  }

  response = await fetch(runtime.baseUrl + "/jobs", { method: "DELETE", headers });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, POST");
  assert.equal(response.headers.get("x-aeloc-committed"), "false");
  const wrongMethod = await response.json();
  assert.deepEqual([wrongMethod.error.code, wrongMethod.committed], ["method_not_allowed", false]);
  for (const [url, contentType, status, code] of [
    ["/jobs?" + "x".repeat(2048), "application/json", 414, "url_too_long"],
    ["/jobs", "text/plain", 415, "unsupported_content_type"],
  ]) {
    response = await fetch(runtime.baseUrl + url, { method: "POST", headers: { ...headers, "Content-Type": contentType }, body: "{}" });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("x-aeloc-committed"), "false");
    const denied = await response.json();
    assert.deepEqual([denied.error.code, denied.committed], [code, false]);
  }

  response = await fetch(runtime.baseUrl + "/jobs", { method: "POST", headers, body: '{"kind":"sceneDetection"}' });
  assert.deepEqual(await response.json(), { ok: true, data: { accepted: true } });
  assert.deepEqual(calls, [{ method: "POST", pathname: "/jobs", body: { kind: "sceneDetection" } }]);

  response = await fetch(runtime.baseUrl + "/jobs/" + "a".repeat(32), { headers });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, "job_not_found");

  await Promise.all([runtime.close(), runtime.close()]);
  assert.equal(calls.filter((call) => call === "closed").length, 1);
});

function sharedRuntimeFixture(context) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || __dirname, "cep-shared-")));
  const options = { cepRoot: root, dataRoot: path.join(root, "profile"), runtimeRoot: path.join(root, "runtime") };
  const instances = [];
  context.after(async () => {
    try { await Promise.all(instances.map(instance => instance.close())); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return {
    options,
    async open(overrides = {}) {
      const instance = await connectOrStart({ ...options, ...overrides });
      instances.push(instance);
      return instance;
    },
  };
}

function runtimeDirectory(options) {
  return options.runtimeRoot || path.join(process.env.LOCALAPPDATA || os.homedir(), "AeLocalizer-CEP", "runtime");
}

const hostNamespace = hostKey => createHash("sha256").update(hostKey).digest("hex").slice(0, 24);
function hostLock(options, hostKey = "default") {
  return path.join(runtimeDirectory(options), `runtime-host-${hostNamespace(hostKey)}.lock`);
}
function registryFile(options, hostKey = "default") {
  return path.join(runtimeDirectory(options), `runtime-registry-${hostNamespace(hostKey)}.json`);
}
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
function descriptorFiles(options, hostKey = "default") {
  const directory = runtimeDirectory(options);
  return fs.readdirSync(directory).filter(file => file.startsWith(`runtime-session-${hostNamespace(hostKey)}-`) && file.endsWith(".json"))
    .map(file => path.join(directory, file));
}
function defaultSessionFile(options, owner, hostKey = "default") {
  const file = descriptorFiles(options, hostKey).find(file => readJson(file).token === owner.token);
  assert.ok(file, "expected the owner's published descriptor");
  return file;
}
function assertNoRuntime(options) {
  const root = runtimeDirectory(options);
  const entries = fs.existsSync(root) ? fs.readdirSync(root) : [];
  assert.deepEqual(entries.filter(name => /^runtime-(?:host|registry|session|revoked)-/.test(name)), []);
  assert.equal(fs.existsSync(hostLock(options)), false);
  assert.equal(fs.existsSync(registryFile(options)), false);
  assert.equal(fs.existsSync(root), false);
}
function sessionSnapshot(directory, read = fs.readFileSync) {
  if (!fs.existsSync(directory)) return null;
  return Object.fromEntries(fs.readdirSync(directory, { withFileTypes: true }).map(entry => {
    const file = path.join(directory, entry.name);
    return [entry.name, entry.isDirectory() ? sessionSnapshot(file, read) : read(file, "utf8")];
  }));
}
function revocationFile(options, token, sessionFile) {
  const digest = createHash("sha256").update(token).digest("hex").slice(0, 16);
  return sessionFile ? `${sessionFile}.revoked-${digest}.json` :
    path.join(runtimeDirectory(options), `runtime-revoked-${hostNamespace("default")}-${digest}.json`);
}

function sameDirectory(actual, expected) {
  try {
    const a = fs.statSync(actual, { bigint: true }), b = fs.statSync(expected, { bigint: true });
    return a.isDirectory() && b.isDirectory() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
    throw error;
  }
}

function sameDirectoryEntry(actual, expected, nameMatches = (name, expectedName) => name === expectedName) {
  return typeof actual === "string" && nameMatches(path.basename(actual), path.basename(expected)) &&
    sameDirectory(path.dirname(actual), path.dirname(expected));
}

function sameMarker(file, lock) {
  return sameDirectoryEntry(file, path.join(lock, "marker"), name => /^[1-9]\d*-[a-f0-9]{16}$/.test(name));
}

function inPrivateStage(file, parent, prefix, name) {
  if (typeof file !== "string" || path.basename(file) !== name) return false;
  const stage = fs.realpathSync.native(path.dirname(file));
  return sameDirectoryEntry(stage, path.join(parent, prefix), (entry, start) => entry.startsWith(start));
}

function afterSessionTempWrite(t, callback) {
  const { openSync, writeFileSync, closeSync } = fs, files = new Map();
  t.mock.method(fs, "openSync", (file, flags, ...args) => {
    const fd = openSync(file, flags, ...args);
    if (flags === "wx" && typeof file === "string" && path.basename(file) === "payload.tmp" &&
        path.basename(fs.realpathSync.native(path.dirname(file))).startsWith(".aeloc-stage-")) {
      files.set(fd, path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)));
    }
    return fd;
  });
  t.mock.method(fs, "writeFileSync", (target, data, ...args) => {
    writeFileSync(target, data, ...args);
    const file = files.get(target);
    if (file) callback(file, target, data);
  });
  t.mock.method(fs, "closeSync", fd => { files.delete(fd); return closeSync(fd); });
}

function runRegistryProcess(options, body) {
  return childProcess.execFileSync(process.execPath, ["-e", `
    const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
    ${sameDirectory}
    ${sameDirectoryEntry}
    const { connectOrStart } = require(${JSON.stringify(require.resolve("../cep/local/index.cjs"))});
    const options = ${JSON.stringify(options)};
    (async () => { ${body} })().catch(error => { console.error(error); process.exitCode = 1; });
  `], { timeout: 8000, windowsHide: true });
}

async function sharedCapabilities(instance) {
  const response = await fetch(instance.baseUrl + "/capabilities", {
    headers: { Authorization: "Bearer " + instance.token },
  });
  assert.equal(response.status, 200);
  const envelope = await response.json();
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.version, 1);
  return envelope.data;
}

test("same-host panels share a runtime, and closing an attached panel leaves the primary running", async context => {
  const { open, options } = sharedRuntimeFixture(context);
  const host = { appId: "AEFT", build: "24.1.0.78" };
  const hostPid = 42;
  const native = context.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({
    hostPid,
    capability: () => ({ localization: true }),
    features: async () => ({}),
    close: async () => {},
  }));
  const first = await open({ host });
  const sessionFile = defaultSessionFile(options, first, host.build);
  assert.equal(first.shared, false);
  assert.equal(fs.existsSync(options.dataRoot), false);
  const saved = fs.readFileSync(sessionFile, "utf8");
  const { workspacePathKey } = require("../cep/local/workspace.cjs");
  const workspaceKey = workspacePathKey(options.dataRoot);
  const { id } = JSON.parse(saved);
  assert.match(id, /^[0-9a-f]{24}$/);
  assert.equal(path.basename(sessionFile), `runtime-session-${hostNamespace(host.build)}-${id}.json`);
  assert.deepEqual(JSON.parse(saved), {
    id, state: "ready", pid: process.pid, baseUrl: first.baseUrl, healthUrl: first.healthUrl, token: first.token, hostPid, hostKey: host.build,
    workspaceKey, localizationKey: `override:${workspaceKey}`, workspaceRoot: options.dataRoot, localizationDataRoot: options.dataRoot,
  });
  if (process.platform !== "win32") assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o600);

  const mediaFactory = context.mock.fn(() => { throw new Error("shared panels must not construct media"); });
  const second = await open({ host, media: mediaFactory });
  assert.equal(mediaFactory.mock.callCount(), 0);
  assert.equal(second.shared, true);
  assert.equal(second.baseUrl, first.baseUrl);
  assert.equal(second.healthUrl, first.healthUrl);
  assert.equal(second.token, first.token);
  assert.equal(second.hostPid, first.hostPid);
  assert.equal(native.mock.callCount(), 1);
  assert.equal((await sharedCapabilities(second)).localization, true);
  await second.close();
  await sharedCapabilities(first);
  assert.equal(fs.readFileSync(sessionFile, "utf8"), saved);

  await first.close();
  assert.equal(fs.existsSync(sessionFile), false);
  await assert.rejects(fetch(first.baseUrl + "/capabilities"));
  // An abrupt renderer exit can leave a descriptor even though the server is gone.
  const exited = 123456;
  const kill = process.kill;
  context.mock.method(process, "kill", (pid, signal) => {
    if (pid === exited && signal === 0) throw Object.assign(new Error("exited"), { code: "ESRCH" });
    return kill.call(process, pid, signal);
  });
  fs.writeFileSync(sessionFile, JSON.stringify({ ...JSON.parse(saved), pid: exited }));
  const third = await open({ host });
  assert.equal(third.shared, false);
  assert.notEqual(third.token, first.token);
  assert.equal(native.mock.callCount(), 2);
  await sharedCapabilities(third);
  await first.close();
  assert.equal(fs.existsSync(sessionFile), false);
  assert.equal(readJson(defaultSessionFile(options, third, host.build)).token, third.token);
});

test("confirmed shutdown can withdraw only its own descriptor during process exit", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const otherRoot = path.join(options.cepRoot, "OtherWorkspace");
  const other = await open({ dataRoot: otherRoot });
  const otherFile = defaultSessionFile(options, other);
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const options = ${JSON.stringify(options)};
    require(${JSON.stringify(require.resolve("../cep/local/index.cjs"))}).connectOrStart(options)
      .then(instance => {
        const file = fs.readdirSync(options.runtimeRoot).filter(name => name.startsWith('runtime-session-'))
          .map(name => path.join(options.runtimeRoot, name)).find(file => JSON.parse(fs.readFileSync(file)).token === instance.token);
        const read = fs.readFileSync;
        fs.readFileSync = (entry, ...args) => {
          const content = read(entry, ...args);
          if (entry === file && JSON.parse(content).state === 'draining') {
            fs.readFileSync = read;
            process.exit(0); // Interrupt the normal locked withdrawal after resource exit was confirmed.
          }
          return content;
        };
        return instance.close().then(() => { process.exitCode = 2; });
      }).catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "inherit"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.deepEqual(descriptorFiles(options), [otherFile]);
  assert.deepEqual(readJson(registryFile(options)).sessions.map(record => record.token), [other.token]);
  assert.equal(fs.existsSync(hostLock(options)), false);
  assert.equal(JSON.parse(fs.readFileSync(otherFile, "utf8")).token, other.token);
});

test("surviving clients reconnect concurrently after their runtime owner closes", async context => {
  const { open } = sharedRuntimeFixture(context);
  const host = { appId: "AEFT", build: "25.0.0.1" };
  const owner = await open({ host });
  const clients = await Promise.all([open({ host }), open({ host }), open({ host })]);
  await Promise.all(clients.map(async client => {
    assert.equal(client.shared, true);
    await sharedCapabilities(client);
  }));
  const stateHeaders = { Authorization: "Bearer " + owner.token, "Content-Type": "application/json" };
  const initial = await (await fetch(owner.baseUrl + "/workspace/ui-state", { headers: stateHeaders })).json();
  assert.equal((await fetch(owner.baseUrl + "/workspace/ui-state", {
    method: "POST", headers: stateHeaders, body: JSON.stringify({ detachedPages: ["curve"], expectedWorkspaceEpoch: initial.data.workspaceEpoch,
      baseVersions: initial.data.fieldVersions, baseCommitTokens: initial.data.fieldCommitTokens }),
  })).status, 200);
  await owner.close();
  await Promise.all(clients.map(client => assert.rejects(fetch(client.baseUrl + "/capabilities", { headers: stateHeaders }))));
  const replacements = await Promise.all(clients.map(() => open({ host })));
  assert.equal(replacements.filter(instance => !instance.shared).length, 1);
  assert.equal(new Set(replacements.map(instance => instance.baseUrl)).size, 1);
  assert.notEqual(replacements[0].token, owner.token);
  await Promise.all(replacements.map(sharedCapabilities));
  const response = await fetch(replacements[0].baseUrl + "/workspace/ui-state", {
    headers: { Authorization: "Bearer " + replacements[0].token },
  });
  assert.deepEqual((await response.json()).data.detachedPages, ["curve"]);
});

test("a primary never removes another owner's descriptor at the overridden session path", async context => {
  const { open, options } = sharedRuntimeFixture(context);
  const sessionFile = path.join(options.cepRoot, "explicit", "custom", "session.json");
  const first = await open({ sessionFile, host: { version: "AE/25?" } });
  const second = await open({ sessionFile, host: { version: "AE/26?" } });
  assert.equal(first.shared, false);
  assert.equal(second.shared, false);
  const newer = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
  assert.equal(newer.hostKey, "AE/26?");
  assert.equal(newer.token, second.token);
  await first.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile, "utf8")), newer);
  await sharedCapabilities(second);
});

test("runtime reuse validates loopback and health, retries busy owners and never replaces a live unresponsive PID", { timeout: 15_000 }, async context => {
  let requests = 0;
  let reply;
  const server = http.createServer((request, response) => {
    requests++;
    assert.equal(request.url, "/v1/health");
    assert.equal(request.headers.authorization, "Bearer 012abc");
    reply(response);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise(resolve => server.close(resolve)));
  const { open, options } = sharedRuntimeFixture(context);
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const sessionFile = path.join(options.cepRoot, "explicit", "custom.json");
  const seed = await open({ sessionFile });
  const descriptor = { ...JSON.parse(fs.readFileSync(sessionFile, "utf8")), baseUrl, healthUrl: undefined, token: "012abc" };
  await seed.close();
  for (const invalid of [
    { baseUrl: baseUrl.replace("127.0.0.1", "localhost") },
    { baseUrl: baseUrl + "/" }, { baseUrl: baseUrl + "?q=x" }, { token: "not-hex" }, { token: "" },
  ]) {
    fs.writeFileSync(sessionFile, JSON.stringify({ ...descriptor, ...invalid }));
    const runtime = await open({ sessionFile });
    assert.equal(runtime.shared, false);
    await runtime.close();
  }
  assert.equal(requests, 0);
  const saved = JSON.stringify(descriptor);
  fs.writeFileSync(sessionFile, saved);
  const ready = response => response.end(JSON.stringify({ ok: true, data: { version: 1, pid: process.pid, draining: false } }));
  reply = response => {
    if (requests === 1) response.writeHead(429).end();
    else if (requests > 2) ready(response); // Second attempt times out.
  };
  assert.equal((await open({ sessionFile })).shared, true);
  assert.equal(requests, 3);
  const media = context.mock.fn(() => undefined);
  for (const send of [
    response => response.writeHead(429).end(),
    response => response.writeHead(401).end(),
    response => response.end(JSON.stringify({ ok: true, data: { version: 2, pid: process.pid, draining: false } })),
    response => response.end(JSON.stringify({ ok: true, data: { version: 1, pid: process.pid + 1, draining: false } })),
  ]) {
    reply = send;
    await assert.rejects(open({ sessionFile, media }), { code: "session_unresponsive" });
    assert.equal(fs.readFileSync(sessionFile, "utf8"), saved);
  }
  assert.equal(media.mock.callCount(), 0);
  assert.equal(requests, 15);
  reply = response => response.end(JSON.stringify({ ok: true, data: { version: 1, pid: process.pid, draining: true } }));
  const replacement = open({ sessionFile, media });
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(media.mock.callCount(), 0);
  fs.unlinkSync(sessionFile); // Simulate shutdown completing and withdrawing its descriptor.
  assert.equal((await replacement).shared, false);
  assert.equal(media.mock.callCount(), 1);
});

test("concurrent renderers elect one primary and can recover a dead owner's descriptor", { timeout: 10_000 }, async context => {
  const { open, options } = sharedRuntimeFixture(context);
  const modulePath = require.resolve("../cep/local/index.cjs");
  const localizationPath = require.resolve("../cep/local/localization.cjs");
  const sessionFile = path.join(options.cepRoot, "explicit", "concurrent.json");
  const script = `
    const localization = require(${JSON.stringify(localizationPath)});
    const connect = localization.connect;
    localization.connect = async (options) => {
      process.send('starting');
      await new Promise(resolve => setTimeout(resolve, 200));
      return connect(options);
    };
    require(${JSON.stringify(modulePath)}).connectOrStart(${JSON.stringify({ ...options, sessionFile })})
      .then(instance => process.send({ shared: instance.shared, baseUrl: instance.baseUrl, token: instance.token }))
      .catch(error => { console.error(error); process.exit(1); });
    process.on('message', () => process.exit(0));
  `;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  try {
    const [starting] = await Promise.race([once(child, "message"), exited]);
    assert.equal(starting, "starting");
    const childReady = Promise.race([once(child, "message"), exited]);
    const [attached, [primary]] = await Promise.all([open({ sessionFile }), childReady]);
    assert.equal(primary?.shared, false);
    assert.equal(attached.shared, true);
    assert.equal(attached.baseUrl, primary.baseUrl);
    assert.equal(attached.token, primary.token);
    await sharedCapabilities(attached);
    child.send("exit");
    assert.deepEqual(await exited, [0, null]);
    // Abrupt termination didn't confirm resource shutdown. The next owner checks the PID.
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).pid, child.pid);

    // Forced termination during startup can leave behind a lock for a dead PID.
    const abandonedLock = sessionFile + ".lock";
    fs.mkdirSync(abandonedLock);
    fs.writeFileSync(path.join(abandonedLock, `${child.pid}-0000000000000000`), "");
    const recovered = await open({ sessionFile });
    assert.equal(recovered.shared, false);
    assert.notEqual(recovered.token, primary.token);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test("loopback publishes the media model catalog and rejects invalid or unavailable choices", async context => {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || __dirname, "cep-model-catalog-"));
  const media = createMedia({ cepRoot: __dirname, modelsRoot: path.join(root, "models"), dataRoot: path.join(root, "media") });
  let runtime;
  context.after(async () => {
    if (runtime) await runtime.close();
    else await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  runtime = await start({ cepRoot: __dirname, dataRoot: root, media });
  const headers = { authorization: "Bearer " + runtime.token, "content-type": "application/json", origin: "null" };
  const request = (route, body) => fetch(runtime.baseUrl + route, {
    method: body ? "POST" : "GET", headers, body: JSON.stringify(body),
  });
  const { data: { mediaModels, media: features } } = await (await request("/capabilities")).json();
  assert.deepEqual(mediaModels, media.mediaModels);
  assert.deepEqual(Object.fromEntries(Object.entries(mediaModels).map(([kind, models]) =>
    [kind, models.map(model => model.id)])), {
    interpolation: ["auto", "pg104", "rife426", "rife", "ffmpeg"],
    upscale: ["auto", "esrganGeneral", "cuganAnime", "esrganAnime"],
    transcribe: ["auto", "qwen3Asr:vulkan", "qwen3Asr:cpu", "whisper"],
    matte: ["person", "subject", "track", "videoFine"],
      audioSeparate: ["auto", "roformer:cuda", "roformer:cpu"],
  });
  assert.equal(mediaModels.interpolation[0].available, features.ffmpegInterpolation.available);
  assert.deepEqual(mediaModels.upscale.map(model => model.available), [false, false, false, false]);
  assert.deepEqual(mediaModels.upscale.map(model => model.scales), [[], [], [], []]);
  assert.equal(mediaModels.transcribe[0].available, features.transcribe.available);
  assert.equal(mediaModels.transcribe[0].reason, features.transcribe.reason);
  assert.ok(mediaModels.transcribe.slice(1).every(model => !model.available && model.reason));
  assert.deepEqual(mediaModels.matte.map(model => model.model), ["MODNet", "BiRefNet", "SAM 2.1", "MAM2"]);

  const selection = { composition: { frameDuration: 1 / 24 }, layers: [{
    id: 8, name: "样片", eligible: true,
    sourcePath: path.resolve(root, "source.mp4"), sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1
  }] };
  for (const [kind, options, status, code] of [
    ["enhance", { fps: 48, interpolationModel: "unknown" }, 400, "invalid_options"],
    ["enhance", { scale: 2, upscaleModel: "unknown" }, 400, "invalid_options"],
    ["transcribe", { asrModel: "unknown" }, 400, "invalid_options"],
    ["enhance", { fps: 48, interpolationModel: "pg104" }, 503, "media_unavailable"],
    ["enhance", { scale: 4, upscaleModel: "cuganAnime" }, 503, "media_unavailable"],
    ["transcribe", { asrModel: "qwen3Asr:cpu" }, 503, "media_unavailable"],
    ["transcribe", { asrModel: "whisper" }, 503, "media_unavailable"],
  ]) {
    const response = await request("/jobs", { kind, selection, options });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  }
  assert.deepEqual((await (await request("/jobs")).json()).data, []);
});

test("line protocol keeps native replies associated with one request across errors", async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  const commands = [];
  child.stdin.on("data", (bytes) => {
    const command = JSON.parse(bytes).command;
    commands.push(command);
    switch (command) {
      case "reject":
        child.stdout.write('{"ok":false,"error":"不可用"}\n');
        break;
      default: {
        const reply = Buffer.from('{"ok":true,"data":"正常"}\r\n');
        const split = reply.indexOf(Buffer.from("正")) + 1;
        child.stdout.write(reply.subarray(0, split));
        child.stdout.write(reply.subarray(split));
      }
    }
  });
  child.stdin.once("finish", () => child.emit("close", 0));
  const pipe = new RustPipe(child);
  const [rejected, result] = await Promise.allSettled([
    pipe.request({ command: "reject" }),
    pipe.request({ command: "next" }),
  ]);
  assert.match(rejected.reason.message, /不可用/);
  assert.equal(result.value, "正常");
  assert.deepEqual(commands, ["reject", "next"]);
  await pipe.close();
});

test("loopback workspace keeps category directories, files, snippets and tutorial data across service restarts", async context => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || __dirname, "cep-workspace-")));
  const cover = "https://i0.hdslb.com/bfs/archive/fixture.jpg";
  context.mock.method(https, "get", (_address, _options, callback) => {
    const request = new EventEmitter();
    queueMicrotask(() => {
      const response = Object.assign(new PassThrough(), { statusCode: 200 });
      callback(response);
      response.end(JSON.stringify({ code: 0, data: { pic: cover, title: "测试教程", duration: 1840 } }));
    });
    return request;
  });
  const media = { dataRoot: path.join(root, "media") };
  const settings = { cepRoot: __dirname, dataRoot: root, media };
  const libraryRoot = path.join(root, "我的素材库");
  const videoRoot = path.join(root, "新视频目录");
  const audioRoot = path.join(root, "新音频目录");
  const asset = path.join(libraryRoot, "样片.mp4");
  const oldVideo = path.join(libraryRoot, "旧视频.mp4");
  const oldAudio = path.join(libraryRoot, "旧音频.wav");
  const image = path.join(libraryRoot, "封面.png");
  const preset = path.join(libraryRoot, "预设", "文字淡入.ffx");
  const newVideo = path.join(videoRoot, "视频", "新视频.mp4");
  const newAudio = path.join(audioRoot, "新音频.wav");
  const unrelatedImage = path.join(videoRoot, "其他图片.png");
  const unrelatedVideo = path.join(audioRoot, "其他视频.mp4");
  const job = path.join(media.dataRoot, "jobs", "生成结果");
  const taskOutputs = ["片段.mp4", "原声.wav", "图像.png"].map(name => path.join(job, name));
  for (const file of [asset, oldVideo, oldAudio, image, preset, newVideo, newAudio, unrelatedImage, unrelatedVideo, ...taskOutputs]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, path.basename(file));
  }
  fs.writeFileSync(path.join(root, "workspace.json"), JSON.stringify({
    directory: libraryRoot, paths: [asset], tutorials: {}, metadata: {},
  }));
  let runtime;
  const request = async (endpoint, body, expectedError, expectedStatus) => {
    const response = await fetch(runtime.baseUrl + endpoint, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + runtime.token, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const envelope = await response.json();
    if (expectedStatus !== undefined) assert.equal(response.status, expectedStatus);
    if (expectedError) {
      assert.equal(envelope.ok, false);
      assert.equal(envelope.error.code, expectedError);
      return;
    }
    assert.equal(envelope.ok, true, JSON.stringify(envelope));
    return envelope.data;
  };
  try {
    runtime = await start(settings);
    const unauthenticated = await fetch(runtime.baseUrl + "/snippets");
    assert.equal(unauthenticated.status, 401);
    assert.deepEqual(await request("/snippets"), []);
    const snippets = await request("/snippets/save", { name: "发光", code: "value + 1;" });
    assert.equal(snippets[0].name, "发光");
    assert.equal(snippets[0].code, "value + 1;");
    const library = await request("/library");
    const inherited = { video: libraryRoot, audio: libraryRoot, image: libraryRoot, preset: libraryRoot };
    assert.deepEqual(library.directories, inherited);
    assert.deepEqual(library.folderLists, { all: [libraryRoot], video: [], audio: [], image: [], preset: [] });
    assert.deepEqual(new Set(library.items.map(row => row.path)), new Set([asset, oldVideo, oldAudio, image, preset]));
    const item = library.items.find(row => row.path === asset);
    const presetId = library.items.find(row => row.path === preset).id;
    assert.equal(item.kind, "video");
    await request("/library/root", { category: "all", path: videoRoot }, "library_category_required");
    await request("/library/update", { id: item.id, favorite: true, tags: [" 插帧 ", "插帧"] });
    await request("/library/update", { id: presetId, presetVideoPath: asset });
    const changedVideo = await request("/library/root", { category: "video", path: videoRoot });
    assert.deepEqual(changedVideo.directories, { ...inherited, video: videoRoot });
    assert.deepEqual(new Set(changedVideo.items.map(row => row.path)), new Set([asset, oldVideo, newVideo, oldAudio, image, preset]));
    const oldVideoId = library.items.find(row => row.path === oldVideo).id;
    const changedAudio = await request("/library/root", { category: "audio", path: audioRoot });
    const expectedDirectories = { ...inherited, video: videoRoot, audio: audioRoot };
    assert.deepEqual(changedAudio.directories, expectedDirectories);
    assert.deepEqual(new Set(changedAudio.items.map(row => row.path)), new Set([asset, oldVideo, newVideo, oldAudio, newAudio, image, preset]));
    for (const category of ["image", "preset"]) {
      await request("/library/folders/add", { category, path: libraryRoot });
    }
    const unbound = await request("/library/folders/remove", { path: libraryRoot });
    assert.deepEqual(unbound.directories, expectedDirectories);
    assert.deepEqual(new Set(unbound.items.map(row => row.path)), new Set([asset, newVideo, newAudio, image, preset]));
    await request("/library/thumbnail", { id: oldVideoId, path: oldVideo }, "asset_missing", 404);
    assert.deepEqual(await request("/library/preview", { id: presetId }), { kind: "preset", mediaKind: "video", path: asset });
    await request("/library/save", { paths: taskOutputs });
    for (const file of taskOutputs) fs.unlinkSync(file);
    const { selectedId } = await request("/tutorials/add", {
      url: "课程 https://www.bilibili.com/video/BV16g411H7AX/?p=2&t=25 分享",
    });
    const metadataBody = { id: "https://www.bilibili.com/video/BV16g411H7AX/" };
    const denied = await fetch(runtime.baseUrl + "/tutorials/metadata", {
      method: "POST", headers: { Origin: "null", "Content-Type": "application/json" }, body: JSON.stringify(metadataBody),
    });
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.code, "unauthorized");
    const metadata = await request("/tutorials/metadata", metadataBody);
    assert.deepEqual(metadata, await request("/tutorials"));
    assert.equal(metadata.find(row => row.id === metadataBody.id).cover, cover);
    await request("/tutorials/update", { id: selectedId, addNote: { time: -1, text: "无效时间" } },
      "tutorial_note_invalid", 400);

    const updated = await request("/tutorials/update", {
      id: selectedId, favorite: true, opened: true, progress: 42, addNote: { time: 42, text: "这里加关键帧" },
    });
    await runtime.close();
    runtime = await start(settings);
    assert.deepEqual(await request("/snippets"), snippets);
    assert.deepEqual(await request("/snippets/remove", { id: snippets[0].id }), []);
    const reopened = await request("/library");
    assert.deepEqual(reopened.directories, expectedDirectories);
    const saved = reopened.items.find(row => row.id === item.id);
    assert.equal(saved.favorite, true);
    assert.deepEqual(saved.tags, ["插帧"]);
    const copied = [path.join(videoRoot, "片段.mp4"), path.join(audioRoot, "原声.wav"), path.join(libraryRoot, "图像.png")];
    assert.deepEqual(new Set(reopened.items.map(row => row.path)),
      new Set([asset, newVideo, newAudio, image, preset, ...copied]));
    for (const file of copied) assert.equal(fs.readFileSync(file, "utf8"), path.basename(file));
    const lesson = (await request("/tutorials")).find(row => row.id === selectedId);
    const player = new URL(lesson.playerUrl);
    assert.equal(player.origin, "https://player.bilibili.com");
    assert.equal(player.searchParams.get("p"), "2");
    assert.equal(player.searchParams.get("t"), "42");
    assert.equal(lesson.favorite, true);
    assert.ok(lesson.lastOpenedAt);
    assert.equal(lesson.cover, cover);
    assert.equal(lesson.duration, 1840);
    assert.deepEqual(lesson.notes, updated.find(row => row.id === selectedId).notes);
    assert.equal(lesson.notes[0].text, "这里加关键帧");
  } finally {
    if (runtime) await runtime.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("float player isolates its token, streams seekable ranges and posts actions to the WebView", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || __dirname, "float-player-")));
  const dir = path.join(root, "clips"), video = path.join(dir, "样片 & 版本.mov"), image = path.join(dir, "封面.png");
  const data = Buffer.from("0123456789abcdef");
  fs.mkdirSync(dir);
  fs.writeFileSync(video, data);
  fs.writeFileSync(image, "cover");
  const local = await start({ cepRoot: __dirname, dataRoot: root });
  t.after(async () => { await local.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const post = (route, data, token = local.token, origin = "null") => fetch(local.baseUrl + route, {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(data),
  });
  const api = "/library/float-player-url";
  const { data: { items: [still] } } = await (await post("/library/add", { paths: [image] })).json();
  const { data: { items } } = await (await post("/library/folders/add", { path: dir, category: "video" })).json();
  const { id } = items.find(item => item.path === video);
  assert.equal((await post(api, { id }, "invalid")).status, 401);
  assert.equal((await post(api, { id }, local.token, "https://untrusted.test")).status, 403);
  assert.equal((await post(api, { id: still.id })).status, 400);
  assert.equal((await post(api, { id: "f".repeat(64) })).status, 404);
  const { data: { url, mediaUrl } } = await (await post(api, { id, theme: "ice" })).json();
  const page = new URL(url), source = new URL(mediaUrl);
  const token = page.searchParams.get("token");
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.notEqual(token, local.token);
  assert.equal(page.searchParams.get("theme"), "ice");
  assert.equal(source.searchParams.get("token"), token);
  assert.equal(source.searchParams.get("id"), id);
  for (const endpoint of [page, source]) {
    const invalid = new URL(endpoint);
    invalid.searchParams.set("token", local.token);
    assert.equal((await fetch(invalid, { headers: { Authorization: "Bearer " + local.token } })).status, 401);
    invalid.searchParams.delete("token");
    assert.equal((await fetch(invalid)).status, 401);
    invalid.search = endpoint.search;
    invalid.searchParams.append("token", token);
    assert.equal((await fetch(invalid)).status, 401);
    invalid.searchParams.set("token", token);
    invalid.searchParams.set("id", video);
    assert.equal((await fetch(invalid)).status, 404);
  }
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  assert.equal((await fetch(local.baseUrl + "/library?token=" + token)).status, 401);
  assert.equal((await fetch(local.baseUrl + "/library?token=" + token, { headers: { Authorization: "Bearer " + local.token } })).status, 400);
  assert.equal((await post(api, { id }, token)).status, 401);
  for (const route of ["/library/save-folder", "/library/reveal", "/library/save-preset-image"]) {
    assert.equal((await post(route, {}, token)).status, 401);
    assert.equal((await post(route, {}, local.token, "https://untrusted.test")).status, 403);
  }

  const response = await fetch(url, { headers: { Origin: "https://untrusted.test" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.has("access-control-allow-origin"), false);
  assert.match(response.headers.get("content-security-policy"), /media-src 'self'/);
  const html = await response.text();
  assert.match(html, /data-theme="ice"/);
  assert.match(html, /样片 &amp; 版本_片段/);
  assert.ok(!html.includes(dir));
  const elements = new Map(), messages = [];
  const element = key => {
    if (!elements.has(key)) elements.set(key, {
      events: {}, addEventListener(event, listener) { this.events[event] = listener; },
      setAttribute() {},
    });
    return elements.get(key);
  };
  const media = Object.assign(element("video"), { dataset: { source: source.pathname + source.search },
    paused: true, currentTime: 0, duration: NaN, videoWidth: 0 });
  vm.runInNewContext(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)[1], {
    document: { getElementById: element, body: { dataset: { id } }, addEventListener() {} },
    window: { chrome: { webview: { postMessage(value) { messages.push(JSON.parse(JSON.stringify(value))); } } } },
  });
  media.events.loadedmetadata();
  assert.equal(media.src, media.dataset.source + "&compatible=1");
  assert.match(element("status").textContent, /正在转码/);
  media.events.error();
  assert.match(element("status").textContent, /无法播放/);
  element("import").onclick();
  element("scene").onclick();
  element("mode").value = "fixed";
  element("folder").value = "我的片段";
  element("seconds").value = "3.5";
  element("split").onsubmit({ preventDefault() {} });
  assert.deepEqual(messages, [{ action: "import-timeline", assetId: id }, { action: "open-media-scene", assetId: id },
    { action: "auto-split", assetId: id, mode: "fixed", threshold: 0.32, seconds: 3.5, folderName: "我的片段" }]);
  assert.match(element("feedback").textContent, /已发送/);

  for (const [range, status, contentRange, bytes] of [
    [null, 200, null, "0123456789abcdef"], ["bytes=2-5", 206, "bytes 2-5/16", "2345"],
    ["bytes=10-", 206, "bytes 10-15/16", "abcdef"], ["bytes=-3", 206, "bytes 13-15/16", "def"],
    ["bytes=14-999", 206, "bytes 14-15/16", "ef"], ["bytes=16-", 416, "bytes */16", ""],
    ["bytes=9-1", 416, "bytes */16", ""], ["bytes=0-1,5-9", 416, "bytes */16", ""],
  ]) {
    const streamed = await fetch(source, { headers: range === null ? {} : { Range: range } });
    assert.equal(streamed.status, status);
    assert.equal(streamed.headers.get("content-range"), contentRange);
    assert.equal(streamed.headers.get("content-length"), String(bytes.length));
    assert.equal(streamed.headers.get("content-type"), "video/quicktime");
    assert.equal(streamed.headers.get("accept-ranges"), "bytes");
    assert.equal(await streamed.text(), bytes);
  }
  await (await post("/library/folders/remove", { path: dir, category: "video" })).json();
  assert.equal((await fetch(page)).status, 404);
  assert.equal((await fetch(source)).status, 404);
});

test("loopback publishes tutorial discovery and accepts larger layer presets on the save endpoint", async t => {
  const dataRoot = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || __dirname, "cep-discover-presets-"));
  const local = await start({ cepRoot: __dirname, dataRoot, media: {} });
  t.after(async () => { await local.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });
  const post = async (endpoint, body, token = local.token) => {
    const response = await fetch(local.baseUrl + endpoint, { method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  };
  const discovered = await post("/tutorials/discover", { platform: "douyin", query: "时间重映射" });
  assert.equal(discovered.status, 200);
  assert.equal(discovered.data.source, "curated");
  assert.ok(discovered.data.items.length >= 2);
  assert.ok(discovered.data.items.every(item => item.vendor === "douyin" && item.topic === "时间重映射"));
  assert.equal((await post("/tutorials/discover", { platform: "douyin", page: 21 })).status, 400);
  assert.equal((await post("/tutorials/discover", { platform: "douyin" }, "invalid")).status, 401);

  const preset = { version: 1, effects: [], transforms: [{ expression: "图".repeat(100_000) }] };
  const saved = await post("/library/presets/save", { name: "关键帧", preset });
  assert.equal(saved.status, 200);
  const { savedId, savedPath } = saved.data;
  assert.ok(saved.data.library.items.some(item => item.id === savedId));
  assert.deepEqual((await post("/library/presets/read", { id: savedId, path: savedPath })).data, { preset });
  const oversized = await post("/library/presets/save", { name: "大文件", preset: { data: "x".repeat(2 * 1024 * 1024) } });
  assert.deepEqual([oversized.status, oversized.error.code], [413, "preset_too_large"]);
});

test("restored is reported only after a terminal restoration receipt", () => {
  const status = (session, engine = {}) => statusFromEngine({ available: true, session, ...engine }, "25.5.0.4");
  assert.equal(status({}).restored, undefined);
  assert.equal(status({ running: true }).state, "starting");
  assert.equal(status({ confirmed: true }).state, "running");
  assert.equal(status({ stopping: true, restored: true }).restored, undefined);
  assert.deepEqual(status({ restored: true }), { state: "stopped", build: "25.5.0.4", restored: true });
  assert.equal(status({ stopError: "没有回执" }).restored, false);
  assert.equal(status({ guardLost: true }).restored, false);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((pass, fail) => { resolve = pass; reject = fail; });
  return { promise, resolve, reject };
}

function localRequest(runtime, route, options = {}) {
  return fetch(runtime.baseUrl + route, { ...options, headers: {
    Authorization: "Bearer " + runtime.token, "Content-Type": "application/json", ...options.headers,
  } });
}

test("health is authenticated and has reserved capacity; large uploads cannot exhaust small requests", { timeout: 10_000 }, async t => {
  const { open } = sharedRuntimeFixture(t);
  const writes = deferred(), auditEntered = deferred(), allEntered = deferred();
  let audits = 0, jobs = 0;
  const features = t.mock.fn(async () => ({}));
  t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({
    capability: () => ({}), features, close: async () => {},
    async handle(_method, route) {
      assert.equal(route, "/localization/audit");
      if (++audits === 4) auditEntered.resolve();
      await writes.promise;
      return {};
    },
  }));
  const owner = await open({ media: { async handle() {
    if (++jobs === 44) allEntered.resolve();
    await writes.promise;
    return {};
  } } });
  const pending = [];
  let released = false;
  function hold(route, post = false) {
    const request = localRequest(owner, route, { method: post ? "POST" : "GET", body: post ? "{}" : undefined,
      signal: t.signal, headers: { Connection: "close" } });
    pending.push(request);
    return request.then(response => {
      if (!released) assert.fail(route + " returned early with HTTP " + response.status);
    });
  }
  const uploads = Array.from({ length: 4 }, () => hold("/localization/audit", true));
  try {
    await Promise.race([auditEntered.promise, ...uploads]);
    const limited = await localRequest(owner, "/library/presets/save", { method: "POST", body: "{}", headers: { Connection: "close" } });
    assert.equal(limited.status, 429);
    await limited.text();
    const queries = Array.from({ length: 44 }, () => hold("/jobs"));
    await Promise.race([allEntered.promise, ...uploads, ...queries]);
    assert.deepEqual([audits, jobs], [4, 44]);
    const quota = await localRequest(owner, "/capabilities", { headers: { Connection: "close" } });
    assert.equal(quota.status, 429);
    await quota.text();
    assert.equal((await localRequest(owner, "/health")).status, 200);
    assert.equal((await fetch(owner.healthUrl, { headers: { Authorization: "Bearer " + owner.token } })).status, 200);
    assert.equal(features.mock.callCount(), 0);
  } finally {
    released = true;
    writes.resolve();
    await Promise.allSettled(pending);
  }
  const replies = await Promise.all(pending);
  assert.equal(replies.filter(response => response.status === 200).length, 48);
  assert.equal((await localRequest(owner, "/capabilities")).status, 200);
});

function observeBusinessListener(t) {
  const { createServer } = http;
  const listeners = [];
  t.mock.method(http, "createServer", (...args) => {
    const server = createServer(...args);
    listeners.push(server);
    return server;
  });
  return owner => listeners.find(server => server.address()?.port === Number(new URL(owner.baseUrl).port));
}

test("health remains authenticated on the reserved port when all 64 business connections are occupied", { timeout: 10_000 }, async t => {
  const listener = observeBusinessListener(t);
  const { open } = sharedRuntimeFixture(t);
  const owner = await open(), server = listener(owner);
  const port = Number(new URL(owner.baseUrl).port);
  const sockets = [], accepted = new Set(), full = deferred(), lost = deferred();
  server.on("connection", socket => {
    accepted.add(socket);
    if (accepted.size === 64) full.resolve();
    socket.once("close", () => accepted.delete(socket));
  });
  let releasing = false;
  const healthRequest = (headers = {}, url = owner.healthUrl) => fetch(url, { signal: AbortSignal.timeout(1200), headers: {
    Authorization: "Bearer " + owner.token, ...headers,
  } });
  try {
    for (let i = 0; i < 64; i++) {
      const socket = net.connect(port, "127.0.0.1");
      sockets.push(socket);
      socket.on("error", lost.reject);
      socket.once("close", () => { if (!releasing) lost.reject(new Error("business socket closed early")); });
    }
    await Promise.race([full.promise, lost.promise]);
    assert.equal(sockets.length, 64);
    assert.equal(accepted.size, 64);
    const dropped = once(server, "drop", { signal: t.signal });
    await Promise.all([dropped, assert.rejects(localRequest(owner, "/health", { signal: AbortSignal.timeout(1200) }),
      error => ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"].includes(error.cause?.code))]);
    assert.equal((await healthRequest({ Authorization: "invalid" })).status, 401);
    assert.equal((await healthRequest({ Origin: "https://example.invalid" })).status, 403);
    assert.equal((await healthRequest({ Origin: "null" })).headers.get("access-control-allow-origin"), "null");
    assert.equal((await healthRequest({}, owner.healthUrl.replace(/health$/, "jobs"))).status, 404);
    const badHost = await new Promise((resolve, reject) => {
      http.get(owner.healthUrl, { headers: { Host: "localhost", Authorization: `Bearer ${owner.token}` } }, response => {
        response.resume(); resolve(response.statusCode);
      }).once("error", reject);
    });
    assert.equal(badHost, 403);
    const health = await healthRequest();
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, data: { version: 1, pid: process.pid, draining: false } });
    assert.equal((await open()).token, owner.token);
    assert.equal(accepted.size, 64);
  } finally {
    releasing = true;
    for (const socket of sockets) socket.destroy();
  }
});

test("slow uploads reserve capacity until abort and malformed and chunked jobs release it", { timeout: 10_000 }, async t => {
  const listener = observeBusinessListener(t);
  const owner = await start({ cepRoot: __dirname, media: { handle: () => ({ accepted: true }) } });
  t.after(() => owner.close());
  const server = listener(owner), requests = [];
  const early = deferred();
  const abortedByClient = new Set();
  const headers = { Authorization: "Bearer " + owner.token, "Content-Type": "application/json" };
  const upload = body => Promise.race([localRequest(owner, "/jobs", { method: "POST", body }), early.promise]);
  function cancel(request) {
    abortedByClient.add(request);
    request.destroy();
  }
  try {
    for (let i = 0; i < 4; i++) {
      const entered = once(server, "request", { signal: t.signal });
      const request = http.request(owner.baseUrl + "/jobs", { method: "POST", headers });
      request.once("error", error => { if (!abortedByClient.has(request)) early.reject(error); });
      request.once("response", response => early.reject(new Error("early HTTP " + response.statusCode)));
      request.write("{");
      const [incoming] = await Promise.race([entered, early.promise]);
      requests.push({ request, incoming });
    }
    assert.equal((await upload("{}")).status, 429);
    const aborted = once(requests[0].incoming, "aborted");
    cancel(requests[0].request);
    await aborted;
    assert.equal((await upload("{")).status, 400);
    const limit = 2 * 1024 * 1024;
    for (const extra of [0, 1]) {
      const response = await new Promise((resolve, reject) => {
        const request = http.request(owner.baseUrl + "/jobs", { method: "POST", headers }, resolve);
        request.on("error", reject);
        request.write("{}");
        request.end(" ".repeat(limit - 2 + extra));
      });
      response.resume();
      assert.equal(response.statusCode, extra ? 413 : 200);
    }
    assert.equal((await upload("{}")).status, 200);
  } finally {
    for (const { request } of requests) cancel(request);
  }
});

test("draining rejects pipelined writes, reports health and holds ownership until admitted writes commit", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const sessionFile = path.join(options.cepRoot, "explicit", "drain.json");
  fs.mkdirSync(options.dataRoot);
  const events = [], release = deferred(), allEntered = deferred();
  let admitted = 0;
  const owner = await open({ sessionFile, media: {
    async handle() {
      if (++admitted === 2) allEntered.resolve();
      await release.promise;
      fs.appendFileSync(path.join(options.dataRoot, "commits"), "committed\n");
      events.push("write");
      return { accepted: true };
    },
    close() { events.push("media closed"); },
  } });
  const port = Number(new URL(owner.baseUrl).port);
  async function socket() {
    const stream = net.connect(port, "127.0.0.1");
    stream.on("error", () => {});
    let body = "";
    stream.on("data", chunk => { body += chunk; });
    await once(stream, "connect");
    return { stream, contents: () => body, ended: new Promise(resolve => stream.once("close", resolve)) };
  }
  const connectionA = await socket(), connectionB = await socket();
  const header = `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${owner.token}\r\n`;
  const write = `POST /v1/jobs HTTP/1.1\r\n${header}Content-Length: 2\r\n\r\n{}`;
  try {
    connectionA.stream.write(write);
    connectionB.stream.write(write);
    await allEntered.promise;
    const closing = owner.close();
    connectionA.stream.write(write);
    connectionB.stream.write(`GET /v1/health HTTP/1.1\r\n${header}\r\n`);
    const next = open({ sessionFile, media: () => { events.push("new owner"); } });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(events, []);
    assert.equal(fs.existsSync(sessionFile + ".lock"), false);
    assert.equal(readJson(sessionFile).state, "draining");
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
    release.resolve();
    await closing;
    await Promise.all([connectionA.ended, connectionB.ended]);
    assert.match(connectionA.contents(), /HTTP\/1.1 200 OK[\s\S]+HTTP\/1.1 503/);
    assert.match(connectionA.contents(), /\"code\":\"service_draining\"/);
    assert.match(connectionB.contents(), /\"draining\":true/);
    assert.equal(admitted, 2);
    assert.notEqual((await next).token, owner.token);
    assert.deepEqual(events, ["write", "write", "media closed", "new owner"]);
  } finally {
    release.resolve();
    connectionA.stream.destroy(); connectionB.stream.destroy();
  }
});

test("draining before the first queued workspace operation starts never initializes it or launches a copy", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const mediaRoot = path.join(options.cepRoot, "media"), job = path.join(mediaRoot, "jobs", "demo");
  const file = path.join(job, "clip.mp4"), directory = path.join(options.cepRoot, "export");
  fs.mkdirSync(job, { recursive: true });
  fs.mkdirSync(directory);
  fs.writeFileSync(file, "video");
  const copyExecutor = t.mock.fn(executeCopyBatch);
  const owner = await open({ media: { dataRoot: mediaRoot }, copyExecutor });
  const workspace = require("../cep/local/workspace.cjs");
  const makeWorkspace = t.mock.method(workspace, "makeWorkspace");
  let closing, armed = true;
  const resolve = Promise.resolve;
  const hook = t.mock.method(Promise, "resolve", function (...args) {
    // Insert close in the microtask queue after trackWrite admitted the
    // request but before its .then callback runs. No timing/sleeps involved.
    if (armed && !args.length && new Error().stack.includes("at trackWrite (")) {
      armed = false;
      queueMicrotask(() => { closing = owner.close(); void closing.catch(() => {}); });
    }
    return resolve.apply(this, args);
  });
  try {
    const response = await localRequest(owner, "/workspace/export", {
      method: "POST", body: JSON.stringify({ directory, paths: [file] }), signal: AbortSignal.timeout(5000),
    });
    assert.ok(closing, "close must have raced the deferred operation");
    assert.equal(response.status, 503);
    const { error, committed } = await response.json();
    assert.deepEqual([error.code, committed], ["service_draining", false]);
    assert.equal(makeWorkspace.mock.callCount(), 0);
    assert.equal(copyExecutor.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally { hook.mock.restore(); }
  await closing;
});

for (const [route, failPreflight] of [["/workspace/export", false], ["/workspace/export", true],
  ["/library/save", true], ["/library/save-folder", true]]) {
  test(`closing during the first ${route} preflight (${failPreflight ? "ENOENT" : "valid source"}) leaves the workspace root absent`, { timeout: 10_000 }, async t => {
    const cepRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || __dirname, "first-copy-")));
    const dataRoot = path.join(cepRoot, "not-created"), mediaRoot = path.join(cepRoot, "media");
    const job = path.join(mediaRoot, "jobs", "demo"), directory = path.join(cepRoot, "export");
    const file = path.join(job, "clip.mp4");
    fs.mkdirSync(job, { recursive: true });
    fs.mkdirSync(directory);
    fs.writeFileSync(file, "video");
    const entered = deferred(), release = deferred();
    const { stat } = fs.promises;
    t.mock.method(fs.promises, "stat", async (entry, ...args) => {
      if (sameDirectoryEntry(entry, file)) {
        entered.resolve();
        await release.promise;
        if (failPreflight) throw Object.assign(new Error("source vanished during preflight"), { code: "ENOENT" });
      }
      return stat(entry, ...args);
    });
    const copyExecutor = t.mock.fn(executeCopyBatch);
    const options = { cepRoot, dataRoot, runtimeRoot: path.join(cepRoot, "runtime") };
    const owner = await connectOrStart({ ...options, media: { dataRoot: mediaRoot }, copyExecutor });
    t.after(async () => {
      release.resolve();
      await owner.close();
      fs.rmSync(cepRoot, { recursive: true, force: true });
    });
    assert.equal(fs.existsSync(dataRoot), false);
    const sessionFile = defaultSessionFile(options, owner);
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
    const request = localRequest(owner, route, {
      method: "POST", body: JSON.stringify({ directory, folderName: "Clips", paths: [file] }), signal: AbortSignal.timeout(5000),
    });
    try {
      await Promise.race([entered.promise, request.then(() => assert.fail("request ended before preflight"))]);
      const closing = owner.close();
      assert.equal(fs.existsSync(dataRoot), false);
      const response = await request;
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("x-aeloc-committed"), "false");
      const { error, committed } = await response.json();
      assert.deepEqual([error.code, committed], ["service_draining", false]);
      await closing;
      assert.equal(fs.existsSync(sessionFile), false);
      assert.equal(fs.existsSync(hostLock(options)), false);
      assert.equal(copyExecutor.mock.callCount(), 0);
      assert.equal(fs.existsSync(dataRoot), false);
      assert.deepEqual(fs.readdirSync(directory), []);
    } finally { release.resolve(); }
  });
}

for (const route of ["/library/save", "/library/save-folder"]) {
  test(`${route} drains without waiting for workspace.json and ignores a late read`, { timeout: 10_000 }, async t => {
    const { open, options } = sharedRuntimeFixture(t);
    const { cepRoot, dataRoot } = options;
    const mediaRoot = path.join(cepRoot, "media"), job = path.join(mediaRoot, "jobs", "demo");
    const artifact = path.join(job, "clip.mp4"), libraryRoot = path.join(cepRoot, "library");
    const source = path.join(libraryRoot, "source.mp4"), stateFile = path.join(dataRoot, "workspace.json");
    fs.mkdirSync(job, { recursive: true });
    fs.mkdirSync(libraryRoot);
    fs.writeFileSync(artifact, "clip");
    fs.writeFileSync(source, "source");
    const copyExecutor = t.mock.fn(executeCopyBatch);
    const owner = await open({ media: { dataRoot: mediaRoot }, copyExecutor });
    const entered = deferred(), release = deferred();
    const lateState = JSON.stringify({ paths: [source], metadata: {}, folderLists: { video: [libraryRoot] } });
    const { readFile } = fs.promises, { readFileSync } = fs;
    t.mock.method(fs, "readFileSync", (file, ...args) => {
      assert.notEqual(file, stateFile, "copy preflight must not read workspace.json synchronously");
      return readFileSync(file, ...args);
    });
    t.mock.method(fs.promises, "readFile", (file, ...args) => {
      if (file !== stateFile) return readFile(file, ...args);
      assert.deepEqual(args, ["utf8"]);
      entered.resolve();
      return release.promise;
    });
    const { createHash } = require("node:crypto");
    const sourceAssetId = createHash("sha256").update(process.platform === "win32" ? source.toLowerCase() : source).digest("hex");
    const request = localRequest(owner, route, {
      method: "POST", body: JSON.stringify({ paths: [artifact], folderName: "Clips", sourceAssetId }),
      signal: AbortSignal.timeout(2500),
    });
    try {
      await Promise.race([entered.promise, request.then(() => assert.fail("request ended before reading workspace.json"))]);
      const started = performance.now();
      // Keep readFile pending until both the HTTP receipt and close have completed.
      await Promise.all([owner.close(), request.then(async response => {
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("x-aeloc-committed"), "false");
        const { error, committed } = await response.json();
        assert.deepEqual([error.code, committed], ["service_draining", false]);
      })]);
      assert.ok(performance.now() - started < 2500, "state reads must not consume the write drain timeout");
      release.resolve(lateState);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(copyExecutor.mock.callCount(), 0);
      assert.equal(fs.existsSync(dataRoot), false);
      assert.deepEqual(fs.readdirSync(libraryRoot), [path.basename(source)]);
    } finally { release.resolve(lateState); }
  });
}

test("an unavailable workspace drive does not trap copy preflight or block close", { timeout: 10_000 }, async t => {
  const { options } = sharedRuntimeFixture(t);
  const mediaRoot = path.join(options.cepRoot, "media"), job = path.join(mediaRoot, "jobs", "demo");
  const file = path.join(job, "clip.mp4"), volume = process.platform === "win32" ? "Z:\\" : path.parse(job).root;
  const parent = path.join(volume, "aeloc-offline-volume"), dataRoot = path.join(parent, "workspace");
  fs.mkdirSync(job, { recursive: true });
  fs.writeFileSync(file, "video");
  const copyExecutor = t.mock.fn();
  const owner = await start({ ...options, dataRoot, media: { dataRoot: mediaRoot }, copyExecutor });
  const entered = deferred(), release = deferred();
  t.after(async () => { release.resolve(); await owner.close(); });
  const { lstat, readFile } = fs.promises;
  const knownDirectory = fs.lstatSync(options.cepRoot, { bigint: true });
  const realpath = t.mock.method(fs.promises, "realpath");
  const ancestors = [dataRoot, parent, volume], visited = [];
  let pause = false;
  const missing = () => Object.assign(new Error("unavailable volume"), { code: "ENOENT" });
  t.mock.method(fs.promises, "readFile", async (entry, ...args) => {
    if (entry === path.join(dataRoot, "workspace.json")) throw missing();
    return readFile(entry, ...args);
  });
  t.mock.method(fs.promises, "lstat", async (entry, ...args) => {
    if (!ancestors.includes(entry)) return lstat(entry, ...args);
    assert.ok(!visited.includes(entry), `ancestor checked twice: ${entry}`);
    visited.push(entry);
    if (pause && entry === dataRoot) {
      entered.resolve();
      await release.promise;
      return knownDirectory; // A stale success must not advance the plan.
    }
    throw missing();
  });
  const made = t.mock.method(fs, "mkdirSync"), madeAsync = t.mock.method(fs.promises, "mkdir");
  const save = () => localRequest(owner, "/library/save", {
    method: "POST", body: JSON.stringify({ paths: [file] }), signal: AbortSignal.timeout(2500),
  });
  async function expectRefusal(response, code) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("x-aeloc-committed"), "false");
    const { error, committed } = await response.json();
    assert.deepEqual([error.code, committed], [code, false]);
  }
  await expectRefusal(await save(), "workspace_directory_unavailable");
  assert.deepEqual(visited.splice(0), ancestors);
  pause = true;
  const pending = save();
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail("request ended before ancestor lookup"))]);
    const started = performance.now();
    // Do not release lstat until both the response and close have completed.
    await Promise.all([owner.close(), pending.then(response => expectRefusal(response, "service_draining"))]);
    assert.ok(performance.now() - started < 2500, "read-only preflight must not consume the write drain timeout");
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(visited, [dataRoot]);
    assert.ok(realpath.mock.calls.every(call => call.arguments[0] !== dataRoot));
    assert.equal(copyExecutor.mock.callCount(), 0);
    assert.equal(made.mock.callCount() + madeAsync.mock.callCount(), 0);
  } finally { release.resolve(); }
});

for (const profile of ["custom", "default", "default without LOCALAPPDATA"]) {
  test(`connectOrStart and closing during a read-only library GET leave the ${profile} workspace absent`, { timeout: 10_000 }, async t => {
    const { open, options } = sharedRuntimeFixture(t);
    const stock = profile !== "custom", product = path.join(options.cepRoot, "AeLocalizer-CEP");
    const dataRoot = stock ? path.join(product, "workspace") : options.dataRoot;
    const runtimeRoot = stock ? undefined : options.runtimeRoot;
    const localAppData = process.env.LOCALAPPDATA, workspaceOverride = process.env.AELOC_CEP_WORKSPACE_ROOT;
    if (stock) {
      if (profile === "default") process.env.LOCALAPPDATA = options.cepRoot;
      else {
        delete process.env.LOCALAPPDATA;
        // Deliberately separate the user home from the package/workspace parent.
        t.mock.method(os, "homedir", () => path.join(options.cepRoot, "home"));
      }
      delete process.env.AELOC_CEP_WORKSPACE_ROOT;
    }
    try {
      const owner = await open({ dataRoot: stock ? undefined : dataRoot, runtimeRoot });
      const sessionFile = defaultSessionFile({ ...options, runtimeRoot }, owner);
      assert.equal(fs.existsSync(path.join(path.dirname(dataRoot), ".aeloc-runtime")), false);
      if (profile === "default without LOCALAPPDATA") assert.equal(fs.existsSync(product), false);
      assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
      if (stock) {
        const cepRoot = profile === "default" ? path.dirname(options.cepRoot) : options.cepRoot;
        const attached = await open({ dataRoot, cepRoot, runtimeRoot });
        assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
      }
      assert.equal(fs.existsSync(dataRoot), false);
      let closing;
      const physicalRoot = require("../cep/local/workspace.cjs").resolvePhysicalWorkspaceRoot(dataRoot);
      const read = fs.promises.readFile;
      t.mock.method(fs.promises, "readFile", (file, ...args) => {
        if (file === path.join(physicalRoot, "workspace.json")) closing ??= owner.close();
        return read(file, ...args);
      });
      const response = await localRequest(owner, "/library");
      assert.ok(closing, "close must start during the read-only GET");
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).data.items, []);
      assert.equal(fs.existsSync(dataRoot), false);
      await closing;
      assert.equal(fs.existsSync(dataRoot), false);
      assert.equal(fs.existsSync(sessionFile), false);
      if (stock) {
        const replacements = await Promise.all([open({ dataRoot, runtimeRoot }), open({ dataRoot: undefined, runtimeRoot })]);
        assert.equal(replacements.filter(instance => !instance.shared).length, 1);
        assert.equal(replacements[0].token, replacements[1].token);
        assert.notEqual(replacements[0].token, owner.token);
        assert.equal(readJson(defaultSessionFile({ ...options, runtimeRoot }, replacements[0])).token, replacements[0].token);
        assert.equal(fs.existsSync(dataRoot), false);
      }
    } finally {
      if (localAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = localAppData;
      if (workspaceOverride === undefined) delete process.env.AELOC_CEP_WORKSPACE_ROOT;
      else process.env.AELOC_CEP_WORKSPACE_ROOT = workspaceOverride;
    }
  });
}

test("implicit and explicit default workspaces hand off without changing localization startup", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const dataRoot = path.join(options.cepRoot, "AeLocalizer-CEP", "workspace");
  const envKeys = ["AELOC_CEP_WORKSPACE_ROOT", "AELOC_DATA_ROOT"];
  const saved = envKeys.map(key => process.env[key]);
  t.after(() => envKeys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  }));
  process.env.AELOC_CEP_WORKSPACE_ROOT = dataRoot;
  delete process.env.AELOC_DATA_ROOT;
  const localization = t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({ close() {} }));
  const implicit = await open({ dataRoot: undefined });
  const before = readJson(defaultSessionFile(options, implicit));
  assert.equal((await open({ dataRoot })).token, implicit.token);
  const registration = sessionSnapshot(options.runtimeRoot);
  await assert.rejects(open({ dataRoot, localizationDataRoot: path.join(options.cepRoot, "independent") }), {
    code: "session_incompatible", committed: false,
  });
  assert.deepEqual(sessionSnapshot(options.runtimeRoot), registration);
  const closing = implicit.close();
  const explicit = await open({ dataRoot });
  await closing;
  assert.equal(explicit.shared, false);
  assert.notEqual(explicit.token, implicit.token);
  assert.equal((await open({ dataRoot: undefined })).token, explicit.token);
  const after = readJson(defaultSessionFile(options, explicit));
  assert.notEqual(after.id, before.id);
  assert.equal(after.workspaceKey, before.workspaceKey);
  assert.equal(after.localizationKey, before.localizationKey);
  assert.equal(localization.mock.callCount(), 2);
  const [first, second] = localization.mock.calls.map(call => call.arguments[0]);
  assert.equal(first.dataRoot, undefined, "a default workspace must not override the localization profile");
  assert.deepEqual(second, first);
});

function useLocalAppData(t, directory) {
  const values = { LOCALAPPDATA: directory, AELOC_CEP_WORKSPACE_ROOT: undefined, AELOC_DATA_ROOT: undefined };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test("a workspace under the initially missing default localization profile attaches without creating either root", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  useLocalAppData(t, options.cepRoot);
  const profile = path.join(options.cepRoot, "AeLocalizer"), dataRoot = path.join(profile, "NestedWorkspace");
  const localization = t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({ close() {} }));
  const workspace = require("../cep/local/workspace.cjs");
  const locks = t.mock.method(workspace, "tryMarkerLock");
  assert.equal(fs.existsSync(profile), false);
  const expected = workspace.resolveWorkspaceIdentity(profile).key;
  const owner = await open({ dataRoot, localizationDataRoot: "" });
  assert.equal(owner.shared, false);
  assert.equal(fs.existsSync(profile), false);
  assert.equal(fs.existsSync(dataRoot), false);
  const sessionFile = defaultSessionFile(options, owner);
  const descriptor = fs.readFileSync(sessionFile, "utf8");
  assert.equal(JSON.parse(descriptor).localizationKey, `default:${expected}`);
  assert.equal(JSON.parse(descriptor).localizationDataRoot, profile);
  assert.equal(workspace.resolveWorkspaceIdentity(profile).key, expected);
  const attached = await open({ dataRoot, localizationDataRoot: "" });
  assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
  assert.deepEqual(locks.mock.calls.map(call => call.arguments[0]), Array(4).fill(hostLock(options)));
  assert.equal(fs.readFileSync(sessionFile, "utf8"), descriptor);
  assert.equal(localization.mock.callCount(), 1);
});

test("runtimeRoot cannot create an absent workspace as a side effect of election", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const runtimeRoot = path.join(options.dataRoot, "runtime");
  await assert.rejects(open({ runtimeRoot }), { status: 503, code: "workspace_directory_unavailable" });
  assert.equal(fs.existsSync(options.dataRoot), false);
  assertNoRuntime({ runtimeRoot });
  fs.mkdirSync(options.dataRoot);
  await assert.rejects(open({ runtimeRoot }), { status: 503, code: "workspace_directory_unavailable" });
  assertNoRuntime({ runtimeRoot });
  assert.deepEqual(fs.readdirSync(options.dataRoot), []);
});

test("an offline workspace rejects election without writing any registry artifacts", async t => {
  const { options, open } = sharedRuntimeFixture(t);
  const volume = process.platform === "win32" ? "Z:\\" : path.join(options.cepRoot, "offline-volume");
  const dataRoot = path.join(volume, "profile");
  const { lstatSync } = fs;
  t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (file === volume || file === dataRoot) throw Object.assign(new Error("offline volume"), { code: "ENODEV" });
    return lstatSync(file, ...args);
  });
  const mkdir = t.mock.method(fs, "mkdirSync");
  const lock = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
  const media = t.mock.fn();
  await assert.rejects(open({ dataRoot, media }), { status: 503, code: "workspace_directory_unavailable" });
  assertNoRuntime(options);
  assert.deepEqual([mkdir.mock.callCount(), lock.mock.callCount(), media.mock.callCount()], [0, 0, 0]);
});

test("session mkdir must not publish a default localization identity that no longer matches", {
  skip: process.platform !== "win32",
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const localAppData = path.join(options.cepRoot, "NewLocalAppData");
  const sessionFile = path.join(localAppData, "runtime-session-default.json");
  useLocalAppData(t, localAppData);
  const { readdirSync } = fs, { spawnSync } = childProcess;
  t.mock.method(fs, "readdirSync", (directory, ...args) => {
    if (sameDirectoryEntry(directory, localAppData)) throw Object.assign(new Error("not listable"), { code: "EACCES" });
    return readdirSync(directory, ...args);
  });
  // Model a newly available ancestor whose actual rule differs from the one
  // inferred before mkdir. Only the localization identity is affected.
  const query = t.mock.fn(() => ({ status: 0, stdout: Buffer.from(`Case sensitive attribute on directory ${localAppData} is enabled.`) }));
  t.mock.method(childProcess, "spawnSync", (file, args, options) => args[1] === "queryCaseSensitiveInfo" && sameDirectoryEntry(args[2], localAppData)
    ? query() : spawnSync(file, args, options));
  const locks = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
  const localization = t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({ close() {} }));
  assert.equal(fs.existsSync(localAppData), false);
  await assert.rejects(open({ sessionFile, localizationDataRoot: "" }), { status: 503, code: "session_incompatible" });
  assert.ok(query.mock.callCount() > 0);
  assert.equal(fs.existsSync(localAppData), true);
  assert.equal(fs.existsSync(sessionFile), false);
  assert.equal(locks.mock.callCount(), 0);
  assert.equal(localization.mock.callCount(), 0);
});

test("standalone start recognizes existing default workspace aliases without Windows case probes", {
  skip: process.platform !== "win32",
}, async t => {
  const { options } = sharedRuntimeFixture(t);
  useLocalAppData(t, options.cepRoot);
  const dataRoot = path.join(options.cepRoot, "AeLocalizer-CEP", "workspace");
  const alias = path.join(options.cepRoot, "aelocalizer-cep", "WORKSPACE");
  const namespacedAlias = path.toNamespacedPath(alias);
  fs.mkdirSync(dataRoot, { recursive: true });
  const { realpathSync, lstatSync } = fs, native = realpathSync.native;
  assert.equal(native(alias), native(dataRoot));
  const volume = "Z:\\", offline = path.join(volume, "workspace");
  const unavailable = () => { throw Object.assign(new Error("unavailable volume"), { code: "ENOENT" }); };
  const onOfflineVolume = file => file === volume || file === offline;
  t.mock.method(realpathSync, "native", (file, ...args) => {
    if (onOfflineVolume(file)) return unavailable();
    const actual = native(file, ...args);
    // Simulate a native spelling with a long-path prefix and lowercase drive letter.
    return file === namespacedAlias ? path.toNamespacedPath(actual.replace(/^[A-Z](?=:)/, c => c.toLowerCase())) : actual;
  });
  const listing = t.mock.method(fs, "readdirSync", () => {
    throw Object.assign(new Error("not listable"), { code: "EACCES" });
  });
  const { spawnSync } = childProcess;
  const query = t.mock.fn(() => ({ status: 1 }));
  t.mock.method(childProcess, "spawnSync", (file, args, options) => args?.[1] === "queryCaseSensitiveInfo"
    ? query() : spawnSync(file, args, options));
  const localization = t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({ close() {} }));
  for (const spelling of [undefined, dataRoot, alias, namespacedAlias]) {
    const instance = await start({ ...options, dataRoot: spelling });
    await instance.close();
  }
  assert.deepEqual(localization.mock.calls.map(call => call.arguments[0].dataRoot), Array(4).fill(undefined));
  assert.equal(listing.mock.callCount(), 0);
  assert.equal(query.mock.callCount(), 0);

  // Keep the standalone fallback for an unavailable drive, independent of the test machine's mounts.
  const lookup = t.mock.method(fs, "lstatSync", (file, ...args) => onOfflineVolume(file) ? unavailable() : lstatSync(file, ...args));
  const instance = await start({ ...options, dataRoot: offline });
  await instance.close();
  assert.ok(lookup.mock.calls.some(call => call.arguments[0] === volume), "the identity fallback reached the unavailable drive");
  assert.equal(localization.mock.calls.at(-1).arguments[0].dataRoot, offline);
});

test("standalone start treats ASCII aliases of a missing Unicode default workspace as default", {
  skip: process.platform !== "win32",
}, async t => {
  const { options } = sharedRuntimeFixture(t);
  useLocalAppData(t, options.cepRoot);
  const witness = path.join(options.cepRoot, "Witness");
  fs.mkdirSync(witness);
  assert.equal(fs.realpathSync.native(path.join(options.cepRoot, "wITNESS")), witness);
  const dataRoot = path.join(options.cepRoot, "Équipe", "Workspace");
  const alias = path.join(options.cepRoot, "ÉQUIPE", "WORKSPACE");
  process.env.AELOC_CEP_WORKSPACE_ROOT = dataRoot;
  const localization = t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({ close() {} }));
  for (const spelling of [undefined, dataRoot, alias]) {
    const instance = await start({ ...options, dataRoot: spelling });
    await instance.close();
  }
  assert.deepEqual(localization.mock.calls.map(call => call.arguments[0].dataRoot), Array(3).fill(undefined));
  assert.equal(fs.existsSync(path.dirname(dataRoot)), false);
});

test("a shared session checks both identities before probing or giving out its token", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const sessionFile = path.join(options.cepRoot, "runtime-session-default.json");
  const localizationDataRoot = path.join(options.cepRoot, "Localization");
  fs.mkdirSync(localizationDataRoot);
  const localization = t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({ close() {} }));
  const owner = await open({ sessionFile, localizationDataRoot });
  const saved = fs.readFileSync(sessionFile, "utf8"), descriptor = JSON.parse(saved);
  assert.equal(localization.mock.calls[0].arguments[0].dataRoot, localizationDataRoot);
  assert.equal((await open({ sessionFile, localizationDataRoot: localizationDataRoot + path.sep })).token, owner.token);
  fs.writeFileSync(sessionFile, JSON.stringify({ ...descriptor, id: undefined, state: undefined, workspaceRoot: undefined }));
  assert.equal((await open({ sessionFile, localizationDataRoot })).token, owner.token, "only root-less records can use the historical key");
  fs.writeFileSync(sessionFile, saved);
  const probes = t.mock.method(http, "get");
  for (const overrides of [{}, { localizationDataRoot: options.cepRoot }, { dataRoot: path.join(options.cepRoot, "other"), localizationDataRoot }]) {
    await assert.rejects(open({ sessionFile, ...overrides }), { code: "session_incompatible", committed: false });
    assert.equal(fs.readFileSync(sessionFile, "utf8"), saved);
  }
  for (const missing of [{ workspaceRoot: undefined, workspaceKey: undefined }, { localizationKey: undefined }]) {
    fs.writeFileSync(sessionFile, JSON.stringify({ ...descriptor, ...missing }));
    await assert.rejects(open({ sessionFile, localizationDataRoot }), { code: "session_incompatible" });
  }
  fs.writeFileSync(sessionFile, saved);
  assert.equal(probes.mock.callCount(), 0);
  assert.equal(localization.mock.callCount(), 1);
});

test("Windows case-sensitive sibling workspaces and localization overrides never share a token", {
  skip: process.platform !== "win32", timeout: 10_000,
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const parent = path.join(options.cepRoot, "case-sensitive");
  fs.mkdirSync(parent);
  const profiles = ["CaseProfile", "caseprofile"].map(name => path.join(parent, name));
  // Back the simulated Windows lookups with real distinct inodes even when the
  // test volume does not allow enabling directory-level case sensitivity.
  const backing = ["upper", "lower"].map(name => path.join(parent, name));
  const { lstatSync, readdirSync, realpathSync } = fs, native = realpathSync.native;
  const { spawnSync } = childProcess;
  const lookup = new Map(profiles.map((profile, index) => [profile, backing[index]]));
  t.mock.method(fs, "lstatSync", (file, ...args) => lstatSync(lookup.get(file) ?? file, ...args));
  t.mock.method(realpathSync, "native", (file, ...args) => lookup.has(file) ? file : native(file, ...args));
  let deniedListings = 0;
  t.mock.method(fs, "readdirSync", (directory, ...args) => {
    if (sameDirectoryEntry(directory, parent)) { deniedListings++; throw Object.assign(new Error("not listable"), { code: "EACCES" }); }
    return readdirSync(directory, ...args);
  });
  t.mock.method(childProcess, "spawnSync", (file, args, options) => args[1] === "queryCaseSensitiveInfo" && sameDirectoryEntry(args[2], parent)
    ? { status: 0, stdout: Buffer.from(`Case sensitive attribute on directory ${parent} is enabled.`) }
    : spawnSync(file, args, options));
  const workspace = require("../cep/local/workspace.cjs");
  const locks = t.mock.method(workspace, "tryMarkerLock");
  for (const profile of profiles) assert.equal(fs.existsSync(profile), false);
  const [first, second] = await Promise.all(profiles.map((dataRoot, index) => open({
    dataRoot, localizationDataRoot: profiles[1 - index],
  })));
  assert.deepEqual([first.shared, second.shared], [false, false]);
  assert.notEqual(first.token, second.token);
  assert.deepEqual(new Set(locks.mock.calls.map(call => call.arguments[0])), new Set([hostLock(options)]));
  assert.ok(deniedListings > 0);
  const files = [first, second].map(owner => defaultSessionFile(options, owner));
  assert.equal(new Set(files).size, 2);
  const descriptors = files.map(file => JSON.parse(fs.readFileSync(file, "utf8")));
  backing.forEach(directory => fs.mkdirSync(directory));
  assert.notEqual(fs.statSync(backing[0], { bigint: true }).ino, fs.statSync(backing[1], { bigint: true }).ino);
  const parentKey = workspace.resolveWorkspaceIdentity(parent).key;
  for (const [index, owner] of [first, second].entries()) {
    const descriptor = descriptors.find(record => record.token === owner.token);
    assert.ok(descriptor);
    const expected = file => path.join(parentKey, path.basename(file));
    assert.equal(descriptor.workspaceKey, expected(profiles[index]));
    assert.equal(descriptor.localizationKey, `override:${expected(profiles[1 - index])}`);
    const attached = await open({ dataRoot: profiles[index], localizationDataRoot: profiles[1 - index] });
    assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
    assert.equal(locks.mock.calls.at(-1).arguments[0], hostLock(options));
    const other = index ? first : second;
    const response = await localRequest(owner, "/capabilities", { headers: { Authorization: `Bearer ${other.token}` } });
    assert.equal(response.status, 401);
  }
  const sessionFile = files[descriptors.findIndex(record => record.token === first.token)];
  const probes = t.mock.method(http, "get");
  // Explicit mode cannot open a descriptor owned by the managed registry.
  for (const dataRoot of profiles) {
    await assert.rejects(open({ sessionFile, dataRoot, localizationDataRoot: dataRoot }), { status: 400, code: "session_file_conflict" });
  }
  assert.equal(probes.mock.callCount(), 0);
  assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, first.token);
});

for (const listable of [true, false]) {
  test(`Windows ASCII workspace aliases keep the same owner through external mkdir (${listable ? "listable" : "EACCES"} parent)`, {
    skip: process.platform !== "win32", timeout: 10_000,
  }, async t => {
    const { open, options } = sharedRuntimeFixture(t);
    const parent = path.join(options.cepRoot, "profile-parent");
    const dataRoot = path.join(parent, "MixedCase"), alias = path.join(parent, "mixedcase");
    fs.mkdirSync(parent);
    const query = t.mock.fn();
    let confirmed = false;
    if (!listable) {
      const { readdirSync } = fs, { spawnSync } = childProcess;
      t.mock.method(fs, "readdirSync", (directory, ...args) => {
        if (sameDirectoryEntry(directory, parent)) throw Object.assign(new Error("not listable"), { code: "EACCES" });
        return readdirSync(directory, ...args);
      });
      t.mock.method(childProcess, "spawnSync", (file, args, options) => {
        if (args[1] !== "queryCaseSensitiveInfo" || !sameDirectoryEntry(args[2], parent)) return spawnSync(file, args, options);
        query();
        return confirmed ? {
          status: 0, stdout: Buffer.from(`Case sensitive attribute on directory ${parent} is disabled.`),
        } : { status: 1 };
      });
    }
    const locks = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
    const localization = t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({ close() {} }));
    if (!listable) {
      for (const spelling of [dataRoot, alias]) {
        await assert.rejects(open({ dataRoot: spelling }), { status: 503, code: "workspace_directory_unavailable" });
      }
      assert.equal(locks.mock.callCount(), 0);
      assert.equal(localization.mock.callCount(), 0);
      assertNoRuntime(options);
      confirmed = true;
    }
    const owner = await open({ dataRoot });
    assert.equal(owner.shared, false);
    const sessionFile = defaultSessionFile(options, owner);
    const descriptor = fs.readFileSync(sessionFile, "utf8");
    assert.match(JSON.parse(descriptor).workspaceKey, /[\\/]mixedcase$/);
    assert.equal(localization.mock.calls[0].arguments[0].dataRoot, dataRoot, "I/O preserves MixedCase");
    assert.equal(fs.existsSync(dataRoot), false);
    const before = await open({ dataRoot: alias });
    assert.deepEqual([before.shared, before.token], [true, owner.token]);
    if (!listable) assert.ok(query.mock.callCount() > 0, "case rules were queried without listing the parent");
    fs.mkdirSync(dataRoot); // The owner did not choose the spelling on disk.
    assert.equal(fs.realpathSync.native(alias), dataRoot);
    for (const spelling of [dataRoot, alias]) {
      const attached = await open({ dataRoot: spelling });
      assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
    }
    assert.deepEqual(locks.mock.calls.map(call => call.arguments[0]), Array(8).fill(hostLock(options)));
    assert.equal(fs.readFileSync(sessionFile, "utf8"), descriptor);
    assert.equal(localization.mock.callCount(), 1);
  });
}

test("Windows short-name aliases cannot elect before mkdir and then reuse the long-name session", {
  skip: process.platform !== "win32", timeout: 10_000,
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const dataRoot = path.join(options.cepRoot, "Program Files"), alias = path.join(options.cepRoot, "PROGRA~1");
  const { lstatSync, statSync, realpathSync } = fs, native = realpathSync.native;
  // Model an 8.3 alias independently of the volume's short-name generation setting.
  t.mock.method(fs, "lstatSync", (file, ...args) => lstatSync(file === alias ? dataRoot : file, ...args));
  t.mock.method(fs, "statSync", (file, ...args) => statSync(file === alias ? dataRoot : file, ...args));
  t.mock.method(realpathSync, "native", (file, ...args) => native(file === alias ? dataRoot : file, ...args));
  const locks = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
  const localization = t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({ close() {} }));
  for (const missing of [alias, path.join(options.cepRoot, "FOOBAR~2.DIR", "Workspace"),
    path.join(options.cepRoot, "Trimmed."), path.join(options.cepRoot, "Trimmed ")]) {
    await assert.rejects(open({ dataRoot: missing }), {
      status: 503, code: "workspace_directory_unavailable", committed: false, message: /请先创建该目录/,
    });
    assertNoRuntime(options);
  }
  assert.equal(locks.mock.callCount(), 0);
  assert.equal(localization.mock.callCount(), 0);

  fs.mkdirSync(dataRoot); // An external mkdir makes the same short spelling resolve to the long name.
  assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(dataRoot));
  const owner = await open({ dataRoot });
  assert.equal(owner.shared, false);
  const sessionFile = defaultSessionFile(options, owner);
  const descriptor = fs.readFileSync(sessionFile, "utf8");
  assert.equal(JSON.parse(descriptor).token, owner.token);
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = locks.mock.callCount();
    const attached = await open({ dataRoot: alias });
    assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
    const acquired = locks.mock.calls.slice(first).map(call => call.arguments[0]);
    assert.deepEqual(acquired, Array(2).fill(hostLock(options)));
  }
  assert.equal(fs.readFileSync(sessionFile, "utf8"), descriptor);
  assert.equal(localization.mock.callCount(), 1);
});

function lateShortAlias(t, alias, physical) {
  // Simulate 8.3 lookups without requiring native short-name creation privileges.
  let active = false;
  function translate(file) {
    if (!active || typeof file !== "string") return file;
    if (file === alias) return physical;
    if (file.startsWith(alias + path.sep)) return physical + file.slice(alias.length);
    return file;
  }
  const { lstatSync, statSync, realpathSync } = fs, native = realpathSync.native;
  t.mock.method(fs, "lstatSync", (file, ...args) => lstatSync(translate(file), ...args));
  t.mock.method(fs, "statSync", (file, ...args) => statSync(translate(file), ...args));
  t.mock.method(realpathSync, "native", (file, ...args) => native(translate(file), ...args));
  return () => { fs.mkdirSync(physical); active = true; };
}

for (const [scenario, nested, fixed] of [
  ["canonical long name and late short alias", false, false],
  ["late ancestor short alias with host registry", true, false],
  ["late ancestor short alias with explicit session file", true, true],
]) {
  test(`${scenario} discover the same original owner`, { timeout: 10_000 }, async t => {
    const { open, options } = sharedRuntimeFixture(t);
    const alias = path.join(options.cepRoot, "LEGACY"), physical = path.join(options.cepRoot, "LongDirectory");
    const shortRoot = nested ? path.join(alias, "Nested") : alias;
    const longRoot = nested ? path.join(physical, "Nested") : physical;
    const activate = lateShortAlias(t, alias, physical);
    const sessionFile = fixed ? path.join(options.cepRoot, "explicit", "session.json") : undefined;
    const workspace = require("../cep/local/workspace.cjs");
    const locks = t.mock.method(workspace, "tryMarkerLock");
    const media = t.mock.fn();
    const owner = await open({ dataRoot: shortRoot, sessionFile, media });
    assert.equal(owner.shared, false);
    assert.equal(fs.existsSync(alias), false);
    const file = sessionFile ?? defaultSessionFile(options, owner);
    const saved = fs.readFileSync(file, "utf8");
    const record = JSON.parse(saved);
    assert.deepEqual([record.workspaceRoot, record.localizationDataRoot, record.token], [shortRoot, shortRoot, owner.token]);

    activate();
    assert.equal(fs.realpathSync.native(alias), physical);
    const lock = fixed ? file + ".lock" : hostLock(options);
    const { get } = http;
    const probes = t.mock.method(http, "get", (...args) => {
      assert.equal(fs.existsSync(lock), false, "health network I/O must run outside the election lock");
      return get(...args);
    });
    for (const created of nested ? [false, true] : [true]) {
      if (nested && created) fs.mkdirSync(longRoot);
      for (const dataRoot of [longRoot, shortRoot]) {
        const attached = await open({ dataRoot, sessionFile, media });
        assert.deepEqual([attached.shared, attached.token, attached.baseUrl], [true, owner.token, owner.baseUrl]);
        assert.equal(fs.existsSync(longRoot), created);
      }
    }
    const beforeRefusal = sessionSnapshot(path.dirname(file));
    await assert.rejects(open({ dataRoot: longRoot, sessionFile, media, localizationDataRoot: options.cepRoot }),
      { status: 503, code: "session_incompatible" });
    assert.deepEqual(sessionSnapshot(path.dirname(file)), beforeRefusal);
    assert.equal(probes.mock.callCount(), nested ? 4 : 2);
    assert.deepEqual(locks.mock.calls.map(call => call.arguments[0]), Array(nested ? 11 : 7).fill(lock));
    assert.equal(media.mock.callCount(), 1);
    assert.equal(fs.readFileSync(file, "utf8"), saved);
    if (!fixed) assert.deepEqual(descriptorFiles(options), [file]);
    await owner.close();
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(lock), false);
    if (fixed) assert.equal(fs.existsSync(options.runtimeRoot), false);
    if (!nested) {
      // A crashed pre-alias owner may also have left its old registry entry behind.
      const deadPid = 123456, kill = process.kill;
      t.mock.method(process, "kill", (pid, signal) => {
        if (pid === deadPid && signal === 0) throw Object.assign(new Error("exited"), { code: "ESRCH" });
        return kill.call(process, pid, signal);
      });
      fs.writeFileSync(file, JSON.stringify({ ...record, pid: deadPid }));
      const next = await open({ dataRoot: shortRoot, media });
      assert.equal(next.shared, false);
      assert.notEqual(next.token, owner.token);
      assert.equal(readJson(defaultSessionFile(options, next)).token, next.token);
      assert.equal(fs.existsSync(file), false);
    }
  });
}

test("host election resumes after an empty released slot survives a transient rmdir conflict", async t => {
  const { open, options } = sharedRuntimeFixture(t), media = t.mock.fn();
  const owner = await open({ media }), lock = hostLock(options);
  const release = require("../cep/local/workspace.cjs").tryMarkerLock(lock);
  assert.ok(release);
  const [marker] = fs.readdirSync(lock), { rmdirSync, readFileSync, unlinkSync } = fs;
  const schedule = global.setTimeout, retries = [];
  let removals = 0;
  const rmdir = t.mock.method(fs, "rmdirSync", (directory, ...args) => {
    if (sameDirectoryEntry(directory, lock) && ++removals === 1) {
      assert.deepEqual(fs.readdirSync(lock), [], "the marker is gone before empty-slot cleanup retries");
      throw Object.assign(new Error("transient directory sharing violation"), { code: "EBUSY" });
    }
    return rmdirSync(directory, ...args);
  });
  const timer = t.mock.method(global, "setTimeout", (callback, ...args) => {
    if (callback.name !== "retryReleasedMarker") return schedule(callback, ...args);
    return { unref() { retries.push(callback); } };
  });
  const warn = t.mock.method(console, "warn", () => {});
  try {
    release();
    assert.equal(removals, 1);
    assert.equal(retries.length, 1, "empty-slot cleanup must queue an unreferenced retry");
    const read = t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (typeof file === "string") assert.notEqual(path.basename(file), marker);
      return readFileSync(file, ...args);
    });
    const unlink = t.mock.method(fs, "unlinkSync", file => {
      assert.notEqual(path.basename(file), marker);
      return unlinkSync(file);
    });
    try { retries.shift()(); }
    finally { read.mock.restore(); unlink.mock.restore(); }
    assert.deepEqual([removals, retries.length, warn.mock.callCount()], [2, 0, 0]);
    assert.equal(fs.existsSync(lock), false);
  } finally { rmdir.mock.restore(); timer.mock.restore(); warn.mock.restore(); }
  const attached = await open({ media });
  assert.deepEqual([attached.shared, attached.token, media.mock.callCount()], [true, owner.token, 1]);
});

test("a client re-resolves an alias that appeared while it was waiting for the host lock", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const alias = path.join(options.cepRoot, "LEGACY"), physical = path.join(options.cepRoot, "LongDirectory");
  const activate = lateShortAlias(t, alias, physical);
  const media = t.mock.fn();
  const owner = await open({ dataRoot: physical, media });
  const unlock = require("../cep/local/workspace.cjs").tryMarkerLock(hostLock(options));
  assert.equal(typeof unlock, "function");
  const pending = open({ dataRoot: alias, media });
  try { activate(); }
  finally { unlock(); }
  const attached = await pending;
  assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
  assert.equal(media.mock.callCount(), 1);
});

test("the default localization identity is re-resolved without becoming an override", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  useLocalAppData(t, options.cepRoot);
  const profile = path.join(options.cepRoot, "AeLocalizer"), physical = path.join(options.cepRoot, "LocalizationProfile");
  const activate = lateShortAlias(t, profile, physical);
  const media = t.mock.fn();
  const owner = await open({ localizationDataRoot: "", media });
  assert.equal(fs.existsSync(profile), false);
  assert.equal(readJson(defaultSessionFile(options, owner)).localizationDataRoot, profile);
  activate();
  const attached = await open({ localizationDataRoot: "", media });
  assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
  const probes = t.mock.method(http, "get");
  await assert.rejects(open({ localizationDataRoot: physical, media }), { status: 503, code: "session_incompatible" });
  assert.equal(probes.mock.callCount(), 0);
  assert.equal(media.mock.callCount(), 1);
});

test("a junction under a read-only parent attaches without attempting to write there", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const parent = path.join(options.cepRoot, "read-only"), junction = path.join(parent, "junction");
  const physical = path.join(options.cepRoot, "physical", "workspace");
  fs.mkdirSync(physical, { recursive: true });
  const nested = path.join(parent, "nested", "deep");
  fs.mkdirSync(nested, { recursive: true });
  fs.symlinkSync(physical, junction, "junction");
  assert.equal(fs.realpathSync.native(junction), physical);
  const denied = [];
  const protectedId = fs.statSync(parent, { bigint: true });
  function isProtected(file) {
    if (sameDirectoryEntry(file, parent)) return true;
    const handle = process.platform === "linux" && /^\/proc\/self\/fd\/(\d+)\/(.*)$/.exec(file);
    if (handle) file = path.join(fs.readlinkSync(`/proc/self/fd/${handle[1]}`), handle[2]);
    let directory = path.dirname(file);
    for (;;) {
      try { directory = fs.realpathSync.native(directory); break; }
      catch (error) {
        const ancestor = path.dirname(directory);
        if (error.code !== "ENOENT" || directory === ancestor) throw error;
        directory = ancestor;
      }
    }
    for (;;) {
      const stat = fs.statSync(directory, { bigint: true });
      if (stat.dev === protectedId.dev && stat.ino === protectedId.ino) return true;
      const ancestor = path.dirname(directory);
      if (directory === ancestor) return false;
      directory = ancestor;
    }
  }
  const operations = ["mkdirSync", "mkdtempSync", "writeFileSync", "renameSync", "unlinkSync", "rmdirSync", "openSync"];
  const guards = operations.map(operation => {
    const call = fs[operation];
    return t.mock.method(fs, operation, (...args) => {
      if (operation === "openSync") {
        const flags = args[1];
        const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
        if (flags === undefined || (typeof flags === "number" ? !(flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) : !/[+wa]/.test(flags))) {
          return call(...args);
        }
      }
      for (const file of args.slice(0, operation === "renameSync" ? 2 : 1)) {
        if (typeof file === "string" && isProtected(file)) {
          denied.push(file);
          throw Object.assign(new Error("junction parent is read-only"), { code: "EACCES" });
        }
      }
      return call(...args);
    });
  });
  try {
    const probes = [path.join(parent, "must-not-create"), path.join(nested, "missing", "must-not-create")];
    const fd = process.platform === "linux" ? fs.openSync(nested, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY) : undefined;
    try {
      if (fd !== undefined) probes.push(`/proc/self/fd/${fd}/missing/must-not-create`);
      for (const probe of probes) assert.throws(() => fs.mkdirSync(probe, { recursive: true }), { code: "EACCES" });
      assert.deepEqual(denied.splice(0), probes);
    } finally { if (fd !== undefined) fs.closeSync(fd); }
    const media = t.mock.fn();
    const owner = await open({ dataRoot: physical, media });
    assert.equal(owner.shared, false);
    for (const dataRoot of [physical, junction]) {
      const attached = await open({ dataRoot, media });
      assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
    }
    assert.equal(media.mock.callCount(), 1);
    assert.deepEqual(descriptorFiles(options), [defaultSessionFile(options, owner)]);
    await owner.close();
    assert.deepEqual(denied, []);
    assert.deepEqual(fs.readdirSync(parent).sort(), ["junction", "nested"]);
    assert.deepEqual(fs.readdirSync(nested), []);
  } finally { guards.forEach(guard => guard.mock.restore()); }
});

test("Windows RenderCache~2026 can elect an owner without creating the workspace", {
  skip: process.platform !== "win32", timeout: 10_000,
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const dataRoot = path.join(options.cepRoot, "RenderCache~2026");
  const media = t.mock.fn();
  assert.equal(fs.existsSync(dataRoot), false);
  const owner = await open({ dataRoot, media });
  assert.equal(owner.shared, false);
  const attached = await open({ dataRoot, media });
  assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
  assert.equal((await localRequest(owner, "/library")).status, 200);
  assert.equal(fs.existsSync(dataRoot), false);
  assert.equal(media.mock.callCount(), 1);
});

test("Windows Unicode aliases share an existing workspace but cannot elect an owner before mkdir", {
  skip: process.platform !== "win32", timeout: 10_000,
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  fs.mkdirSync(path.join(options.cepRoot, "Witness")); // Confirm the real parent's ASCII case rule without fsutil.
  const upper = path.join(options.cepRoot, "\u0376"), lower = path.join(options.cepRoot, "\u0377");
  const locks = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
  const localization = t.mock.method(require("../cep/local/localization.cjs"), "connect", async () => ({ close() {} }));
  for (const dataRoot of [upper, lower]) {
    await assert.rejects(open({ dataRoot }), {
      status: 503, code: "workspace_directory_unavailable", committed: false, message: /请先创建该目录/,
    });
    assert.equal(fs.existsSync(dataRoot), false);
  }
  assert.equal(locks.mock.callCount(), 0);
  assert.equal(localization.mock.callCount(), 0);
  assertNoRuntime(options);

  fs.mkdirSync(upper);
  assert.equal(fs.realpathSync.native(lower), fs.realpathSync.native(upper));
  const owner = await open({ dataRoot: lower });
  assert.equal(owner.shared, false);
  const sessionFile = defaultSessionFile(options, owner);
  assert.deepEqual(descriptorFiles(options), [sessionFile]);
  const descriptor = fs.readFileSync(sessionFile, "utf8");
  assert.equal(JSON.parse(descriptor).token, owner.token);
  assert.equal(JSON.parse(descriptor).workspaceKey.endsWith(path.sep + "\u0376"), true);
  for (const dataRoot of [upper, lower]) {
    const first = locks.mock.callCount();
    const attached = await open({ dataRoot });
    assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
    const acquired = locks.mock.calls.slice(first).map(call => call.arguments[0]);
    assert.deepEqual(acquired, Array(2).fill(hostLock(options)));
  }
  assert.equal(fs.readFileSync(sessionFile, "utf8"), descriptor);
  assert.equal(localization.mock.callCount(), 1);
});

test("Windows Tasks and TasKs stay isolated under the same host lock", {
  skip: process.platform !== "win32", timeout: 10_000,
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  // Recreate the two names on the test volume without modifying System32.
  const tasks = path.join(options.cepRoot, "Tasks"), kelvin = path.join(options.cepRoot, "TasKs");
  fs.mkdirSync(tasks);
  const workspace = require("../cep/local/workspace.cjs");
  const locks = t.mock.method(workspace, "tryMarkerLock");
  const first = await open({ dataRoot: tasks });
  const firstFile = defaultSessionFile(options, first);
  const firstDescriptor = fs.readFileSync(firstFile, "utf8");
  await assert.rejects(open({ dataRoot: kelvin }), {
    status: 503, code: "workspace_directory_unavailable", committed: false, message: /请先创建该目录/,
  });
  assert.equal(fs.existsSync(kelvin), false);
  assert.deepEqual(locks.mock.calls.map(call => call.arguments[0]), Array(2).fill(hostLock(options)));
  assert.equal(fs.readFileSync(firstFile, "utf8"), firstDescriptor);

  fs.mkdirSync(kelvin);
  const second = await open({ dataRoot: kelvin });
  assert.equal(second.shared, false);
  assert.notEqual(second.token, first.token);
  const secondFile = defaultSessionFile(options, second);
  assert.notEqual(secondFile, firstFile);
  const before = fs.readFileSync(secondFile, "utf8");
  assert.match(JSON.parse(before).workspaceKey, /[\\/]tasKs$/u);
  assert.match(JSON.parse(firstDescriptor).workspaceKey, /[\\/]tasks$/u);
  const attached = await open({ dataRoot: path.join(options.cepRoot, "TASKS") });
  assert.deepEqual([attached.shared, attached.token], [true, second.token]);
  assert.deepEqual(locks.mock.calls.map(call => call.arguments[0]), Array(6).fill(hostLock(options)));
  assert.equal(fs.readFileSync(secondFile, "utf8"), before);
});

test("Windows CJK workspace keeps the same descriptor, lock and owner across mkdir", {
  skip: process.platform !== "win32", timeout: 10_000,
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const parent = path.join(options.cepRoot, "工作区"), dataRoot = path.join(parent, "子目录");
  const locks = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
  assert.equal(fs.existsSync(parent), false);
  const owner = await open({ dataRoot });
  assert.equal(owner.shared, false);
  assert.equal(fs.existsSync(dataRoot), false);
  const sessionFile = defaultSessionFile(options, owner);
  const descriptor = fs.readFileSync(sessionFile, "utf8");
  assert.equal(JSON.parse(descriptor).token, owner.token);
  const response = await localRequest(owner, "/workspace/ui-state");
  assert.equal(response.status, 200);
  assert.ok((await response.json()).data.workspaceEpoch);
  assert.ok(fs.existsSync(dataRoot));
  const attached = await open({ dataRoot });
  assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
  assert.deepEqual(locks.mock.calls.map(call => call.arguments[0]), Array(4).fill(hostLock(options)));
  assert.equal(fs.readFileSync(sessionFile, "utf8"), descriptor);
});

test("ordinary, namespaced and junction workspace paths reuse one Windows descriptor and lock through handoff", {
  skip: process.platform !== "win32", timeout: 10_000,
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const junction = path.join(options.cepRoot, "junction"), physical = path.join(options.cepRoot, "Physical");
  fs.mkdirSync(physical);
  fs.symlinkSync(physical, junction, "junction");
  const dataRoot = path.join(physical, "missing", "Profile");
  const alias = path.toNamespacedPath(dataRoot.toLowerCase());
  assert.ok(alias.startsWith("\\\\?\\"));
  const entered = deferred(), release = deferred();
  const owner = await open({ dataRoot, media: { async close() { entered.resolve(); await release.promise; } } });
  const descriptor = defaultSessionFile(options, owner);
  const media = t.mock.fn(() => undefined);
  let closing, replacements;
  try {
    for (const spelling of [alias, path.join(junction, "missing", "profile")]) {
      const attached = await open({ dataRoot: spelling, media });
      assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
    }
    assert.equal(media.mock.callCount(), 0);
    assert.equal(fs.existsSync(dataRoot), false);
    assert.equal(JSON.parse(fs.readFileSync(descriptor, "utf8")).token, owner.token);
    closing = owner.close();
    await entered.promise;
    assert.equal(fs.existsSync(hostLock(options)), false);
    assert.equal(readJson(defaultSessionFile(options, owner)).state, "draining");
    const waiting = deferred();
    // Both requests must try the original lock, not start a new owner under
    // another directory while the first owner's resources are draining.
    const workspace = require("../cep/local/workspace.cjs"), lock = workspace.tryMarkerLock;
    let attempts = 0;
    const hook = t.mock.method(workspace, "tryMarkerLock", directory => {
      assert.equal(directory, hostLock(options));
      if (++attempts === 2) waiting.resolve();
      return lock(directory);
    });
    replacements = Promise.all([open({ dataRoot: alias, media }), open({ dataRoot, media })]);
    await Promise.race([waiting.promise, replacements.then(() => assert.fail("replacement bypassed the lock"))]);
    assert.equal(media.mock.callCount(), 0);
    hook.mock.restore();
    release.resolve();
    await closing;
    const next = await replacements;
    assert.equal(next.filter(instance => !instance.shared).length, 1);
    assert.equal(next[0].token, next[1].token);
    assert.notEqual(next[0].token, owner.token);
    assert.equal(media.mock.callCount(), 1);
    assert.equal(fs.existsSync(descriptor), false);
    assert.equal(readJson(defaultSessionFile(options, next[0])).token, next[0].token);
    assert.equal(fs.existsSync(dataRoot), false);
  } finally {
    release.resolve();
    await Promise.allSettled([closing, replacements]);
  }
});

for (const nw of [true, false]) {
  test(`CEP copy fallback (${nw ? "NW.js with Worker" : "worker_threads unavailable"}) yields to health and preserves copy checks`,
    { timeout: 10_000 }, async t => {
      const { open, options } = sharedRuntimeFixture(t);
      const mediaRoot = path.join(options.cepRoot, "media"), source = path.join(mediaRoot, "jobs", "demo");
      const directory = path.join(options.cepRoot, "export"), file = path.join(source, "clip.mp4");
      const target = path.join(directory, path.basename(file));
      fs.mkdirSync(source, { recursive: true });
      fs.mkdirSync(directory);
      const chunk = 1024 * 1024;
      const bytes = Buffer.concat([Buffer.alloc(chunk, 7), Buffer.alloc(chunk, 29), Buffer.from([85])]);
      fs.writeFileSync(file, bytes);

      const entered = deferred(), release = deferred(), events = [], scopedFs = Object.create(fs);
      let firstRead = true;
      scopedFs.read = (...args) => {
        events.push("read");
        assert.equal(args[3], chunk);
        if (!firstRead) return fs.read(...args);
        firstRead = false;
        entered.resolve();
        void release.promise.then(() => fs.read(...args));
      };
      const schedule = callback => setImmediate(() => { events.push("yield"); callback(); });
      const entry = require.resolve("../cep/local/copy-worker.cjs"), local = { exports: {} };
      const load = createRequire(entry);
      vm.runInThisContext(`(function (require, module, __filename, process, setImmediate) {
        ${fs.readFileSync(entry, "utf8")}\n})`, { filename: entry })(name => {
        if (name === "fs") return scopedFs;
        if (name !== "worker_threads") return load(name);
        if (!nw) throw Object.assign(new Error("worker_threads unavailable"), { code: "MODULE_NOT_FOUND" });
        return { Worker: class { constructor() { assert.fail("NW.js must not start a Worker"); } } };
      }, local, entry, { platform: process.platform, versions: nw ? { ...process.versions, nw: "0.63.2" } : process.versions }, schedule);
      const fallback = local.exports.runCopyWorker;
      let batch, receipt;
      const owner = await open({ media: { dataRoot: mediaRoot }, async copyExecutor(plan) {
        batch = plan;
        return receipt = await fallback(plan);
      } });
      const request = localRequest(owner, "/workspace/export", {
        method: "POST", body: JSON.stringify({ directory, paths: [file] }), signal: AbortSignal.timeout(6000),
      });
      void request.catch(() => {});
      try {
        await Promise.race([entered.promise, request.then(() => assert.fail("export ended before the fallback read"))]);
        const health = await fetch(owner.healthUrl, {
          headers: { Authorization: `Bearer ${owner.token}` }, signal: AbortSignal.timeout(2000),
        });
        assert.equal(health.status, 200);
        assert.equal((await health.json()).data.draining, false);
        assert.equal(receipt, undefined, "health replied while copy was still pending");
      } finally { release.resolve(); }
      assert.deepEqual(await (await request).json(), { ok: true, data: { paths: [target] } });
      assert.deepEqual(events.slice(events.indexOf("read")), ["read", "yield", "read", "yield", "read", "yield", "read"]);
      assert.deepEqual(fs.readFileSync(target), bytes);
      assert.deepEqual(receipt, { progress: { writtenPaths: [target], createdDirectories: [], outcomeUncertain: false,
        failedPath: undefined, failedDirectory: undefined } });

      const folder = path.join(directory, "frames");
      const publish = { snapshots: batch.snapshots, steps: [{ kind: "mkdir", target: folder }] };
      const expected = executeCopyBatch(publish);
      if (!expected.failure) fs.rmdirSync(folder);
      assert.deepEqual(await fallback(publish), expected);
      assert.equal(fs.existsSync(folder), !expected.failure);

      const rejected = path.join(directory, "rejected.mp4");
      const stale = structuredClone({ ...batch, steps: [{ ...batch.steps[0], target: rejected }] });
      const last = stale.snapshots[0].chain.at(-1);
      last.realpath += "-different";
      async function assertRejected(plan) {
        const expected = executeCopyBatch(plan);
        assert.equal(expected.failure.code, "export_path_rejected");
        assert.deepEqual(await fallback(plan), expected);
        assert.equal(fs.existsSync(rejected), false);
      }
      await assertRejected(stale); // Same inode, mismatched realpath.
      fs.renameSync(directory, directory + "-moved");
      fs.mkdirSync(directory);
      await assertRejected({ ...stale, snapshots: batch.snapshots }); // Same path, different inode.
    });
}

test("slow copy leaves the dedicated health port responsive and handoff waits for worker exit", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const mediaRoot = path.join(options.cepRoot, "media"), source = path.join(mediaRoot, "jobs", "demo");
  const directory = path.join(options.cepRoot, "导出 copy"), blocked = path.join(options.cepRoot, "preflight");
  const file = path.join(source, "素材.mp4"), target = path.join(directory, path.basename(file));
  const sessionFile = path.join(options.cepRoot, "explicit", "slow-copy.json");
  for (const dir of [source, directory, blocked]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, "video");
  const preload = path.join(options.cepRoot, "slow-copy-fixture.cjs"), envKey = "aeloc-test-copy-phase";
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const { getEnvironmentData, parentPort } = require('node:worker_threads');
    const phase = new Int32Array(getEnvironmentData(${JSON.stringify(envKey)}));
    const read = fs.readSync, post = parentPort.postMessage.bind(parentPort);
    fs.readSync = (...args) => {
      if (Atomics.compareExchange(phase, 0, 0, 1) === 0) {
        Atomics.wait(phase, 0, 1, 1350); // Block the first read of the verified source handle.
      }
      return read(...args);
    };
    parentPort.postMessage = receipt => {
      post(receipt);
      // A receipt is not exit confirmation. Keep the worker alive after it.
      setImmediate(() => {
        Atomics.store(phase, 0, 2);
        Atomics.wait(phase, 1, 0, 5000);
      });
    };
  `);
  const phase = new Int32Array(new SharedArrayBuffer(8)), previous = getEnvironmentData(envKey);
  const entered = deferred(), releasePreflight = deferred();
  const { lstat } = fs.promises;
  t.mock.method(fs.promises, "lstat", async (entry, ...args) => {
    if (entry === path.join(blocked, path.basename(file))) { entered.resolve(); await releasePreflight.promise; }
    return lstat(entry, ...args);
  });
  const copyExecutor = t.mock.fn(batch => runCopyWorker(batch, { execArgv: ["--require", preload] }));
  const owner = await open({ sessionFile, media: { dataRoot: mediaRoot }, copyExecutor });
  assert.notEqual(new URL(owner.healthUrl).port, new URL(owner.baseUrl).port);
  const send = destination => localRequest(owner, "/workspace/export", {
    method: "POST", body: JSON.stringify({ directory: destination, paths: [file] }), signal: AbortSignal.timeout(7000),
  });
  const health = async draining => {
    const start = performance.now();
    const response = await fetch(owner.healthUrl, { headers: { Authorization: `Bearer ${owner.token}` }, signal: AbortSignal.timeout(750) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.draining, draining);
    assert.ok(performance.now() - start < 600, "health should respond far sooner than the 1350 ms copy");
  };
  async function waitForPhase(expected) {
    const deadline = performance.now() + 4000;
    while (Atomics.load(phase, 0) < expected) {
      assert.ok(performance.now() < deadline, `worker did not reach phase ${expected}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  setEnvironmentData(envKey, phase.buffer);
  const request = send(directory);
  void request.catch(() => {});
  try {
    await waitForPhase(1);
    await health(false);
    assert.equal(Atomics.load(phase, 0), 1, "copy was still running when health replied");
    const preflight = send(blocked);
    void preflight.catch(() => {});
    await entered.promise;
    let closed = false, replaced = false;
    const closing = owner.close().then(() => { closed = true; });
    void closing.catch(() => {});
    const replacement = open({ sessionFile }).then(next => { replaced = true; return next; });
    void replacement.catch(() => {});
    await health(true);
    releasePreflight.resolve();
    for (const rejected of [await preflight, await send(blocked)]) {
      assert.equal(rejected.status, 503);
      const { error, committed } = await rejected.json();
      assert.deepEqual([error.code, committed], ["service_draining", false]);
    }
    assert.equal(copyExecutor.mock.callCount(), 1, "even preflight admitted before draining cannot launch a worker");
    assert.deepEqual(fs.readdirSync(blocked), []);
    await waitForPhase(2);
    assert.equal(fs.readFileSync(target, "utf8"), "video");
    await health(true);
    assert.equal(closed, false);
    assert.equal(replaced, false);
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
    Atomics.store(phase, 1, 1);
    Atomics.notify(phase, 1);
    const response = await request;
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data.paths, [target]);
    await closing;
    assert.notEqual((await replacement).token, owner.token);
  } finally {
    releasePreflight.resolve();
    Atomics.store(phase, 1, 1);
    Atomics.notify(phase, 1);
    setEnvironmentData(envKey, previous);
  }
});

test("a write drain timeout bounds close without releasing the live ownership fence", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const entered = deferred(), release = deferred();
  const owner = await connectOrStart({ ...options, media: { async handle() { entered.resolve(); await release.promise; return {}; } } });
  const request = localRequest(owner, "/jobs", { method: "POST" }).then(response => response.json());
  await entered.promise;
  const replacementAbort = new AbortController();
  const media = t.mock.fn(() => undefined);
  try {
    await assert.rejects(owner.close(), { code: "write_drain_timeout" });
    assert.equal(fs.existsSync(hostLock(options)), false);
    assert.equal(readJson(defaultSessionFile(options, owner)).state, "draining");
    const replacement = open({ signal: replacementAbort.signal, media });
    replacementAbort.abort();
    await assert.rejects(replacement, { code: "aborted" });
    assert.equal(media.mock.callCount(), 0);
  } finally {
    release.resolve();
    await request;
    await connectOrStart(options).then(instance => instance.close());
  }
});

test("compatible media transcode is canceled and cleaned before runtime handoff", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const sessionFile = path.join(options.cepRoot, "explicit", "transcode.json");
  const source = path.join(options.cepRoot, "source.mov");
  const ffmpeg = process.env.AELOC_CEP_FFMPEG || path.join(options.cepRoot, "runtime", "media", "ffmpeg.exe");
  fs.writeFileSync(source, "video");
  const { existsSync } = fs;
  t.mock.method(fs, "existsSync", file => file === ffmpeg || existsSync(file));
  const launched = deferred(), cancelled = deferred(), child = new EventEmitter();
  child.kill = signal => { cancelled.resolve(signal); return true; };
  const launch = t.mock.method(childProcess, "spawn", (file, args, settings) => {
    if (file !== ffmpeg) return spawn(file, args, settings);
    const output = args.at(-1);
    fs.writeFileSync(output, "temporary output");
    launched.resolve(output);
    return child;
  });
  const owner = await open({ sessionFile });
  const post = async (route, body) => (await (await localRequest(owner, route, { method: "POST", body: JSON.stringify(body) })).json()).data;
  const { items: [item] } = await post("/library/add", { paths: [source] });
  const { mediaUrl } = await post("/library/float-player-url", { id: item.id });
  const request = fetch(mediaUrl + "&compatible=1");
  void request.catch(() => {});
  const temporary = await launched.promise;
  try {
    const closing = owner.close();
    assert.equal(await cancelled.promise, "SIGKILL");
    const rejected = await fetch(mediaUrl + "&compatible=1");
    assert.equal(rejected.status, 503);
    assert.equal((await rejected.json()).error.code, "service_draining");
    assert.equal(await (await fetch(mediaUrl)).text(), "video", "normal range/stream path stays read-only");
    const factory = t.mock.fn(() => undefined);
    const successor = open({ sessionFile, media: factory });
    void successor.catch(() => {});
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
    assert.equal(factory.mock.callCount(), 0);
    assert.equal(fs.existsSync(temporary), true);
    child.emit("close", null, "SIGKILL");
    assert.equal((await request).status, 503);
    await closing;
    assert.equal(fs.existsSync(temporary), false);
    assert.equal(fs.existsSync(path.join(path.dirname(temporary), "video.webm")), false);
    assert.notEqual((await successor).token, owner.token);
    assert.equal(launch.mock.callCount(), 1);
  } finally { child.emit("close", null, "SIGKILL"); }
});

test("media process errors and failed queued cancellation records cannot release or strand the runtime fence", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  fs.mkdirSync(options.dataRoot, { recursive: true });
  const sessionFile = path.join(options.cepRoot, "explicit", "media-exit.json");
  const source = path.join(options.cepRoot, "source.mov");
  fs.writeFileSync(source, "media fixture");
  const ffmpeg = process.env.AELOC_CEP_FFMPEG || process.execPath;
  const ffprobe = process.env.AELOC_CEP_FFPROBE || process.execPath;
  const mediaOptions = { ...options, dataRoot: path.join(options.dataRoot, "media"), ffmpeg, ffprobe };
  const media = createMedia(mediaOptions), observer = createMedia(mediaOptions);
  const started = [deferred(), deferred()], children = [];
  t.mock.method(console, "warn", () => {});
  t.mock.method(childProcess, "spawn", (file, args, settings) => {
    if (file !== ffprobe) return spawn(file, args, settings);
    const killed = deferred();
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed });
    child.kill = t.mock.fn(signal => {
      if (signal === "SIGTERM") queueMicrotask(() => child.emit("error", new Error("kill did not finish")));
      if (signal === "SIGKILL") killed.resolve();
      return true;
    });
    started[children.length].resolve(child);
    children.push(child);
    return child;
  });
  const owner = await open({ sessionFile, media });
  const registry = path.join(media.dataRoot, "active-instances");
  assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).mediaInstanceId, media.runtimeInstanceId);
  const staleRegistration = path.join(registry, media.runtimeInstanceId);
  assert.ok(fs.existsSync(staleRegistration));
  const { unlink } = fs.promises;
  let unlinkAttempts = 0;
  t.mock.method(fs.promises, "unlink", file => {
    if (!sameDirectoryEntry(file, staleRegistration)) return unlink(file);
    ++unlinkAttempts;
    return Promise.reject(Object.assign(new Error("legacy registration cannot be removed"), { code: "EACCES" }));
  });
  const post = (route, body) => localRequest(owner, route, { method: "POST", body: JSON.stringify(body) });
  const request = { kind: "sceneDetection", selection: { composition: { id: 15, frameDuration: 1 / 24 }, layers: [{
    id: 8, name: "待取消任务", eligible: true, sourcePath: source, sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1,
  }] } };
  try {
    const running = await (await post("/jobs", request)).json();
    assert.ok(running.data?.id, JSON.stringify(running));
    const jobChild = await started[0].promise;
    const queued = (await (await post("/jobs", request)).json()).data;
    assert.deepEqual([queued.state, queued.ownerPid, queued.ownerInstanceId], ["queued", process.pid, media.runtimeInstanceId]);
    const jobRoute = `/jobs/${queued.id}`;
    assert.equal(observer.handle("GET", jobRoute).state, "queued");
    assert.throws(() => observer.handle("POST", `${jobRoute}/retry`), { code: "job_active" });
    assert.throws(() => observer.handle("POST", `${jobRoute}/cancel`), { code: "job_owned_elsewhere" });
    const queuedRecord = path.join(media.dataRoot, "jobs", queued.id, "job.json");
    const { readdirSync, renameSync } = fs;
    let failRegistryRead = true;
    t.mock.method(fs, "readdirSync", (directory, ...args) => {
      if (failRegistryRead && sameDirectoryEntry(directory, registry)) {
        failRegistryRead = false;
        throw Object.assign(new Error("registry busy"), { code: "EBUSY" });
      }
      return readdirSync(directory, ...args);
    });
    assert.equal(observer.handle("GET", jobRoute).state, "queued", "a failed registry read is not revocation");
    assert.equal(failRegistryRead, false);
    let attempts = 0, recordBusy = true;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (sameDirectoryEntry(to, queuedRecord) && JSON.parse(fs.readFileSync(from, "utf8")).state === "canceled") {
        ++attempts;
        if (recordBusy) throw Object.assign(new Error("record in use"), { code: "EBUSY" });
      }
      return renameSync(from, to);
    });
    const probe = post("/media/probe", { path: source });
    void probe.catch(() => {});
    const probeChild = await started[1].promise;
    let confirmed = false;
    void media.confirmedExit.then(() => { confirmed = true; });
    const closing = owner.close();
    void closing.catch(() => {});
    let nextMedia;
    const factory = t.mock.fn(() => nextMedia = createMedia(mediaOptions));
    const successor = open({ sessionFile, media: factory });
    void successor.catch(() => {});
    await Promise.all(children.map(child => child.killed.promise));
    assert.ok(attempts >= 1);
    assert.equal(observer.handle("GET", jobRoute).state, "queued", "do not recover while the owning instance is draining");
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
    assert.equal(confirmed, false);
    jobChild.emit("exit", null, "SIGKILL");
    const health = await fetch(owner.healthUrl, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal((await health.json()).data.draining, true);
    assert.equal(confirmed, false, "the probe is still alive");
    assert.equal(factory.mock.callCount(), 0);
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
    probeChild.emit("close", null, "SIGKILL");
    assert.equal((await probe).status, 400);
    await closing;
    assert.equal(confirmed, true);
    assert.notEqual((await successor).token, owner.token);
    assert.equal(factory.mock.callCount(), 1);
    assert.equal(unlinkAttempts, 1);
    assert.ok(fs.existsSync(staleRegistration));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(registry, `revoked-${media.runtimeInstanceId}.json`), "utf8")),
      { instanceId: media.runtimeInstanceId });
    assert.ok(fs.existsSync(path.join(registry, nextMedia.runtimeInstanceId)));
    assert.equal(JSON.parse(fs.readFileSync(queuedRecord, "utf8")).state, "queued", "exit must not wait for a busy record");
    const attemptsBeforeRecovery = attempts;
    recordBusy = false;
    const recovered = nextMedia.handle("GET", jobRoute);
    assert.deepEqual([recovered.state, recovered.error.code], ["failed", "interrupted"]);
    assert.equal(JSON.parse(fs.readFileSync(queuedRecord, "utf8")).error.code, "interrupted");
    assert.equal(nextMedia.handle("POST", `${jobRoute}/cancel`).state, "failed");
    const retried = nextMedia.handle("POST", `${jobRoute}/retry`);
    assert.notEqual(retried.id, queued.id);
    assert.notEqual(nextMedia.runtimeInstanceId, media.runtimeInstanceId);
    assert.deepEqual([retried.state, retried.ownerPid, retried.ownerInstanceId], ["queued", process.pid, nextMedia.runtimeInstanceId]);
    nextMedia.handle("POST", `/jobs/${retried.id}/cancel`);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(attempts, attemptsBeforeRecovery, "the revoked runtime cannot retry cancellation writes");
    assert.equal(JSON.parse(fs.readFileSync(queuedRecord, "utf8")).error.code, "interrupted");
  } finally {
    for (const child of children) child.emit("close", null, "SIGKILL");
    await observer.close();
  }
});

test("revocation permission failure reports a bounded close error and retains the session descriptor", { timeout: 10_000 }, async t => {
  const { options } = sharedRuntimeFixture(t);
  const sessionFile = path.join(options.cepRoot, "explicit", "media-no-revocation.json");
  const media = createMedia({ ...options, dataRoot: path.join(options.dataRoot, "media"), ffmpeg: process.execPath, ffprobe: process.execPath });
  const owner = await connectOrStart({ ...options, sessionFile, media });
  const directory = path.join(media.dataRoot, "active-instances");
  const revoked = path.join(directory, `revoked-${media.runtimeInstanceId}.json`);
  const { rename } = fs.promises;
  let attempts = 0;
  t.mock.method(fs.promises, "rename", async (from, to) => {
    if (!sameDirectoryEntry(to, revoked)) return rename(from, to);
    ++attempts;
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  });
  await assert.rejects(owner.close(), { code: "media_revocation_failed", message: /EACCES.*所有权保护已保留/ });
  await assert.rejects(media.confirmedExit, { code: "media_revocation_failed" });
  assert.equal(attempts, 3);
  assert.ok(!fs.existsSync(revoked));
  assert.ok(fs.existsSync(path.join(directory, media.runtimeInstanceId)));
  assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
  const factory = t.mock.fn(() => undefined);
  const now = Date.now();
  let elapsed = 0;
  const clock = t.mock.method(Date, "now", () => now + elapsed);
  const read = fs.readFileSync;
  const advance = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === sessionFile) elapsed = 90_001;
    return read(file, ...args);
  });
  try {
    await assert.rejects(connectOrStart({ ...options, sessionFile, media: factory }), { status: 503, code: "session_draining" });
  } finally { advance.mock.restore(); clock.mock.restore(); }
  assert.equal(factory.mock.callCount(), 0);
  assert.equal(attempts, 3, "no background retries after a permanent permission failure");
});

test("a rejected media close report cannot override its independent exit confirmation", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const sessionFile = path.join(options.cepRoot, "explicit", "media-report.json"), exit = deferred();
  const closeError = new Error("record not saved");
  const owner = await connectOrStart({ ...options, sessionFile, media: {
    confirmedExit: exit.promise, async close() { throw closeError; },
  } });
  try {
    await assert.rejects(owner.close(), error => error === closeError);
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
    const factory = t.mock.fn(() => undefined);
    const successor = open({ sessionFile, media: factory });
    void successor.catch(() => {});
    assert.equal(factory.mock.callCount(), 0);
    exit.resolve();
    assert.notEqual((await successor).token, owner.token);
    assert.equal(factory.mock.callCount(), 1);
  } finally { exit.resolve(); }
});

function nativeFixture(t, cepRoot, shutdownMs = 65_000, model) {
  const directory = path.join(cepRoot, "runtime", "localization");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "AeLocalizerService.exe"), "");
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdin: new PassThrough(), stdout: new PassThrough() });
  child.kill = t.mock.fn(() => true);
  const pipe = new RustPipe(child, shutdownMs);
  const nativeOpen = t.mock.method(rustPipe, "open", () => pipe);
  // Exercise the actual Windows handshake on any test host, with only spawn substituted.
  const file = require.resolve("../cep/local/localization.cjs");
  const exports = {};
  const module = { exports };
  vm.runInNewContext(fs.readFileSync(file, "utf8"), { module, require: createRequire(file),
    process: { platform: "win32", env: process.env }, setInterval, clearInterval, Error }, { filename: file });
  const localization = require("../cep/local/localization.cjs");
  const connect = localization.connect;
  t.mock.method(localization, "connect", options => options.host?.appId === "AEFT"
    ? module.exports.connect({ ...options, model: model ?? options.model }) : connect(options));
  return { child, pipe, nativeOpen, host: { appId: "AEFT", build: "25.6.0.101" } };
}

test("four status polls share one native read and queued expired picker writes return 409 without dispatch", { timeout: 10_000 }, async t => {
  const listener = observeBusinessListener(t);
  const { open, options } = sharedRuntimeFixture(t);
  const { child, pipe, host } = nativeFixture(t, options.cepRoot);
  const sent = [], entered = deferred(), queued = deferred(), afterWrite = deferred();
  let polling = false, polls = 0;
  const reply = data => child.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
  child.stdin.once("finish", () => child.emit("exit", 0));
  child.stdin.on("data", bytes => {
    const command = JSON.parse(bytes).command;
    sent.push(command);
    if (command === "cep-host") return reply({ build: host.build, pid: 42 });
    if (polling && command === "engine-state" && ++polls === 1) return;
    reply({ available: true, session: { restored: polling } });
  });
  const owner = await open({ host });
  let requests = 0;
  listener(owner).on("request", request => {
    if (request.url === "/v1/localization/status" && ++requests === 4) entered.resolve();
  });
  const native = pipe.request.bind(pipe);
  t.mock.method(pipe, "request", (command, ...args) => {
    const pending = native(command, ...args);
    if (command.command === "picker-add") queued.resolve();
    if (command.command === "engine-state" && requests >= 4) afterWrite.resolve();
    return pending;
  });
  polling = true;
  const status = () => localRequest(owner, "/localization/status").then(res => res.json());
  const concurrent = Array.from({ length: 4 }, status);
  await entered.promise;
  const now = Date.now(), clock = t.mock.method(Date, "now", () => now);
  const write = localRequest(owner, "/localization/effects", { method: "POST",
    body: JSON.stringify({ action: "add", id: "Blur", deadline: now + 30 }) });
  await queued.promise;
  assert.equal(polls, 1);
  const next = status();
  await afterWrite.promise;
  clock.mock.mockImplementation(() => now + 70);
  reply({ available: true, session: {} });
  const failed = await write;
  clock.mock.restore();
  const result = await failed.json();
  assert.deepEqual([failed.status, failed.headers.get("X-AeLoc-Committed"), result.error.code, result.committed],
    [409, "false", "quick_expired", false]);
  assert.ok((await Promise.all(concurrent)).every(row => row.ok && row.data.restored === undefined));
  assert.equal((await next).data.restored, true);
  assert.deepEqual(sent, ["cep-host", "engine-state", "engine-state", "engine-state"]);
  t.diagnostic("4 simultaneous polls -> 1 engine-state, 1 post-write poll, expired picker dispatches=0");
});

test("HTTP dictionary writes distinguish in-flight, queued and already offline native requests", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const { child, pipe, host } = nativeFixture(t, options.cepRoot);
  const dispatched = deferred(), queued = deferred(), writes = [];
  const request = pipe.request.bind(pipe);
  t.mock.method(pipe, "request", (command, ...args) => {
    const result = request(command, ...args);
    if (command.command === "save-word" && command.key === "Queued") queued.resolve();
    return result;
  });
  child.stdin.on("data", bytes => {
    const command = JSON.parse(bytes);
    if (command.command === "save-word") {
      writes.push(command.key);
      dispatched.resolve();
      return; // The child dies without returning this write's receipt.
    }
    const data = command.command === "cep-host" ? { build: host.build, pid: 42 } : { available: true, session: {} };
    child.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
  });
  try {
    const runtime = await open({ host, sessionFile: path.join(options.cepRoot, "explicit", "dictionary-offline.json") });
    async function save(key) {
      const response = await fetch(runtime.baseUrl + "/localization/dictionary", { method: "POST",
        headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json", Origin: "null" },
        body: JSON.stringify({ action: "save", key, zh: "模糊" }),
      });
      return [response.status, response.headers.get("X-AeLoc-Committed"), await response.json()];
    }
    const inFlight = save("In flight");
    await dispatched.promise;
    const waiting = save("Queued");
    await queued.promise;
    assert.deepEqual(writes, ["In flight"]);
    child.emit("exit", 0);
    const [activeResult, queuedResult, offlineResult] = await Promise.all([inFlight, waiting, save("After exit")]);
    for (const [status, , body] of [activeResult, queuedResult, offlineResult]) {
      assert.equal(status, 503);
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "localization_unavailable");
    }
    assert.equal(activeResult[1], null);
    assert.ok(!Object.hasOwn(activeResult[2], "committed"));
    for (const [, header, body] of [queuedResult, offlineResult]) {
      assert.equal(header, "false");
      assert.equal(body.committed, false);
    }
    assert.deepEqual(writes, ["In flight"]);
    assert.ok(!Object.hasOwn(pipe.failure, "committed") && !Object.hasOwn(pipe.failure, "status"));
    const errors = await Promise.all([pipe.request({}).catch(error => error), pipe.request({}).catch(error => error)]);
    assert.notEqual(errors[0], errors[1]);
    for (const error of errors) { assert.equal(error.cause, pipe.failure); assert.equal(error.committed, false); }
  } finally { child.emit("exit", 0); }
});

for (const dispatched of [false, true]) {
  test(`HTTP bundled configuration distinguishes ${dispatched ? "dispatched" : "queued"} pipe loss`, { timeout: 10_000 }, async t => {
    const { open, options } = sharedRuntimeFixture(t);
    const model = t.mock.fn(async () => ({ baseUrl: "http://127.0.0.1:11001/v1", model: "test" }));
    const { child, pipe, host } = nativeFixture(t, options.cepRoot, undefined, model);
    const dictionaryWritten = deferred(), configuring = deferred(), sent = [];
    const request = pipe.request.bind(pipe);
    t.mock.method(pipe, "request", (command, ...args) => {
      const result = request(command, ...args);
      if (command.command === "configure-cep-bundled" && !dispatched) configuring.resolve();
      return result;
    });
    child.stdin.on("data", bytes => {
      const { command } = JSON.parse(bytes);
      sent.push(command);
      if (command === "save-word") { dictionaryWritten.resolve(); return; }
      if (command === "configure-cep-bundled") { configuring.resolve(); return; }
      const data = command === "cep-host" ? { build: host.build, pid: 42 } : { available: true, session: {} };
      child.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
    });
    try {
      const runtime = await open({ host, sessionFile: path.join(options.cepRoot, "explicit", "bundled-offline.json") });
      const post = (route, body) => localRequest(runtime, route, { method: "POST", body: JSON.stringify(body) });
      const dictionary = !dispatched && post("/localization/dictionary", { action: "save", key: "Glow", zh: "发光" });
      if (dictionary) await dictionaryWritten.promise;
      const configuration = post("/localization/translation-settings", { action: "bundled" });
      await configuring.promise;
      assert.deepEqual(sent, ["cep-host", "engine-state", dispatched ? "configure-cep-bundled" : "save-word"]);
      child.emit("exit", 0);
      const response = await configuration;
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("X-AeLoc-Committed"), dispatched ? null : "false");
      const body = await response.json();
      assert.deepEqual([body.ok, body.error.code], [false, "bundled_translation_unavailable"]);
      if (dispatched) assert.ok(!Object.hasOwn(body, "committed"));
      else assert.equal(body.committed, false);
      if (dictionary) {
        const response = await dictionary;
        assert.equal(response.status, 503);
        assert.ok(!Object.hasOwn(await response.json(), "committed"));
      }
      assert.ok(!Object.hasOwn(pipe.failure, "committed") && !Object.hasOwn(pipe.failure, "status"));
      assert.equal(model.mock.callCount(), 1);
    } finally { child.emit("exit", 0); }
  });
}

test("HTTP translation preflight is read-only when bundled configuration never reaches the pipe", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const modelEntered = deferred(), modelReady = deferred(), blockerWritten = deferred(), configurationQueued = deferred();
  const { child, pipe, host } = nativeFixture(t, options.cepRoot, undefined, () => {
    modelEntered.resolve();
    return modelReady.promise;
  });
  const request = pipe.request.bind(pipe), sent = [];
  t.mock.method(pipe, "request", (command, ...args) => {
    const result = request(command, ...args);
    if (command.command === "configure-cep-bundled") configurationQueued.resolve();
    return result;
  });
  child.stdin.on("data", bytes => {
    const { command } = JSON.parse(bytes);
    sent.push(command);
    if (command === "save-word") { blockerWritten.resolve(); return; }
    const data = command === "cep-host" ? { build: host.build, pid: 42 }
      : command === "translation-settings" ? { bundledSelected: true } : { available: true, session: {} };
    child.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
  });
  try {
    const runtime = await open({ host, sessionFile: path.join(options.cepRoot, "explicit", "translation-preflight-offline.json") });
    const post = (route, body) => localRequest(runtime, route, { method: "POST", body: JSON.stringify(body) });
    const translation = post("/localization/translation", { action: "start", names: ["Glow"] });
    await modelEntered.promise; // translation-settings succeeded; configuration has not yet queued.
    const blocker = post("/localization/dictionary", { action: "save", key: "Glow", zh: "发光" });
    await blockerWritten.promise;
    modelReady.resolve({ baseUrl: "http://127.0.0.1:11001/v1", model: "test" });
    await configurationQueued.promise;
    child.emit("exit", 0);
    const response = await translation;
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("X-AeLoc-Committed"), "false");
    const body = await response.json();
    assert.deepEqual([body.error.code, body.committed], ["bundled_translation_unavailable", false]);
    const blocked = await blocker;
    assert.equal(blocked.status, 503);
    assert.ok(!Object.hasOwn(await blocked.json(), "committed"));
    assert.ok(!Object.hasOwn(pipe.failure, "committed") && !Object.hasOwn(pipe.failure, "status"));
    assert.deepEqual(sent, ["cep-host", "engine-state", "translation-settings", "save-word"]);
  } finally { child.emit("exit", 0); }
});

for (const action of ["start", "stop"]) for (const dispatched of [false, true]) {
  test(`HTTP ${action} ${dispatched ? "loses its acknowledgement" : "loses the pipe before dispatch"}`, { timeout: 10_000 }, async t => {
    const { open, options } = sharedRuntimeFixture(t);
    const { child, pipe, host } = nativeFixture(t, options.cepRoot);
    const commandName = `engine-${action}-async`, sent = [];
    const request = pipe.request.bind(pipe);
    t.mock.method(pipe, "request", (command, ...args) => {
      const result = request(command, ...args);
      if (!dispatched && command.command === commandName) child.emit("exit", 0);
      return result;
    });
    child.stdin.on("data", bytes => {
      const { command } = JSON.parse(bytes);
      sent.push(command);
      if (command === commandName) { child.emit("exit", 0); return; }
      const data = command === "cep-host" ? { build: host.build, pid: 42 }
        : command === "capture-poll" ? { enabled: false } : { available: true, session: {} };
      child.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
    });
    try {
      const runtime = await open({ host, sessionFile: path.join(options.cepRoot, "explicit", `${action}-offline.json`) });
      const post = () => localRequest(runtime, `/localization/${action}`, { method: "POST", body: "{}" });
      async function assertResult(response, uncommitted) {
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("X-AeLoc-Committed"), uncommitted ? "false" : null);
        const body = await response.json();
        assert.deepEqual([body.ok, body.error.code], [false, "localization_unavailable"]);
        if (uncommitted) assert.equal(body.committed, false);
        else assert.ok(!Object.hasOwn(body, "committed"));
      }
      await assertResult(await post(), !dispatched);
      await assertResult(await post(), true);
      const poll = await localRequest(runtime, "/localization/status");
      assert.equal(poll.status, 200);
      assert.equal((await poll.json()).data.state, "error");
      assert.deepEqual(sent, ["cep-host", "engine-state", ...(dispatched ? [commandName] : [])],
        "no capture poll can write on behalf of an unacknowledged start");
    } finally { child.emit("exit", 0); }
  });
}

test("a native step rejected before dispatch does not mark a multi-step write uncommitted", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const { child, host } = nativeFixture(t, options.cepRoot);
  const sent = [];
  child.stdin.on("data", bytes => {
    const { command } = JSON.parse(bytes);
    sent.push(command);
    const data = command === "cep-host" ? { build: host.build, pid: 42 }
      : command === "poll-plugin-scan" ? { scanned: true, aeVersion: host.build }
      : { available: true, session: {} };
    child.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
    if (command === "start-plugin-scan") child.emit("exit", 0);
  });
  try {
    const runtime = await open({ host, sessionFile: path.join(options.cepRoot, "explicit", "scan-offline.json") });
    const response = await localRequest(runtime, "/localization/plugins", { method: "POST", body: JSON.stringify({ action: "scan" }) });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("X-AeLoc-Committed"), null);
    const body = await response.json();
    assert.equal(body.error.code, "localization_unavailable");
    assert.ok(!Object.hasOwn(body, "committed"));
    assert.deepEqual(sent, ["cep-host", "engine-state", "poll-plugin-scan", "start-plugin-scan"]);
  } finally { child.emit("exit", 0); }
});

test("close timeout fences the session until the Rust child really exits", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const { child, host } = nativeFixture(t, options.cepRoot, 25);
  const sessionFile = path.join(options.cepRoot, "explicit", "native-timeout.json");
  child.stdin.on("data", bytes => {
    const { command } = JSON.parse(bytes);
    const data = command === "cep-host" ? { build: host.build, pid: 42 } : { available: true, session: {} };
    child.stdout.write(JSON.stringify({ ok: true, data }) + "\n");
  });
  // This owner intentionally reports a shutdown error; the fixture only tracks the successor.
  const owner = await connectOrStart({ ...options, sessionFile, host });
  try {
    await assert.rejects(owner.close(), { code: "native_exit_timeout" });
    assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [["SIGKILL"]]);
    assert.equal(fs.existsSync(sessionFile + ".lock"), false);
    assert.equal(readJson(sessionFile).state, "draining");
    assert.equal((await (await fetch(owner.healthUrl, { headers: { Authorization: `Bearer ${owner.token}` } })).json()).data.draining, true);
    // The contender must use the same host key; skip native spawn only after the old child exits.
    const factory = t.mock.fn(() => undefined);
    const successor = open({ sessionFile, host: { version: host.build }, media: factory });
    void successor.catch(() => {});
    child.emit("close", null, "SIGKILL"); // A spawned child needs the real exit event.
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8")).token, owner.token);
    assert.equal(factory.mock.callCount(), 0);
    child.emit("exit", null, "SIGKILL");
    assert.notEqual((await successor).token, owner.token);
    assert.equal(factory.mock.callCount(), 1);
    await assert.rejects(fetch(owner.healthUrl));
  } finally { child.emit("exit", null, "SIGKILL"); }
});

test("canceling a blocked native handshake terminates it without sending the next command", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const { child, host, nativeOpen } = nativeFixture(t, options.cepRoot);
  const sessionFile = path.join(options.cepRoot, "explicit", "abort-handshake.json");
  const entered = deferred(), abort = new AbortController(), commands = [];
  child.stdin.on("data", bytes => { commands.push(JSON.parse(bytes).command); entered.resolve(); });
  const pending = open({ sessionFile, host, signal: abort.signal });
  const rejected = assert.rejects(pending, { code: "aborted" });
  await entered.promise;
  try {
    abort.abort();
    assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [["SIGKILL"]]);
    child.stdout.write(JSON.stringify({ ok: true, data: { build: host.build, pid: 42 } }) + "\n");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fs.existsSync(sessionFile + ".lock"), false);
    assert.equal(readJson(sessionFile).state, "starting", "the reservation fences startup until native exit");
    assert.deepEqual(commands, ["cep-host"]);
  } finally { child.emit("exit", null, "SIGKILL"); }
  await rejected;
  assert.equal(nativeOpen.mock.callCount(), 1);
  assert.equal(fs.existsSync(sessionFile + ".lock"), false);
  assert.equal(fs.existsSync(sessionFile), false);
});

test("session marker acquisition and a first EBUSY unlink preserve successful handoff", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const sessionFile = path.join(options.cepRoot, "explicit", "marker.json"), lock = sessionFile + ".lock";
  const { unlinkSync, mkdtempSync } = fs;
  let acquireConflicts = 0, unlinkConflicts = 0, unlinked = 0;
  t.mock.method(fs, "mkdtempSync", prefix => {
    if (!acquireConflicts && sameDirectoryEntry(prefix, lock + "-")) {
      acquireConflicts++;
      throw Object.assign(new Error("busy directory"), { code: "EPERM" });
    }
    return mkdtempSync(prefix);
  });
  t.mock.method(fs, "unlinkSync", file => {
    if (sameMarker(file, lock) && ++unlinked === 1) {
      unlinkConflicts++;
      throw Object.assign(new Error("busy marker"), { code: "EBUSY" });
    }
    return unlinkSync(file);
  });
  const owner = await open({ sessionFile });
  assert.equal((await open({ sessionFile })).token, owner.token);
  await owner.close();
  assert.deepEqual([acquireConflicts, unlinkConflicts], [1, 1]);
  assert.ok(unlinked > 1);
  assert.notEqual((await open({ sessionFile })).token, owner.token);
});

test("connect cancellation while waiting for the lock or publishing cleans up without creating an orphan", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const sessionFile = path.join(options.cepRoot, "explicit", "cancel.json"), lock = sessionFile + ".lock";
  fs.mkdirSync(lock, { recursive: true });
  const marker = `${process.pid}-0011223344556677`;
  fs.writeFileSync(path.join(lock, marker), "");
  const factory = t.mock.fn(() => ({ close: t.mock.fn() }));
  const first = new AbortController();
  const waiting = open({ sessionFile, signal: first.signal, media: factory });
  setTimeout(() => first.abort(), 25);
  await assert.rejects(waiting, { code: "aborted" });
  let cancelled = false;
  const polling = open({ sessionFile, isCancelled: () => cancelled, media: factory });
  setTimeout(() => { cancelled = true; }, 25);
  await assert.rejects(polling, { code: "aborted" });
  assert.equal(factory.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(lock), [marker]);
  fs.unlinkSync(path.join(lock, marker)); fs.rmdirSync(lock);
  const second = new AbortController();
  afterSessionTempWrite(t, (file, fd, data) => {
    if (inPrivateStage(file, path.dirname(sessionFile), ".aeloc-stage-", "payload.tmp") && JSON.parse(data).state === "ready") second.abort();
  });
  await assert.rejects(open({ sessionFile, signal: second.signal, media: factory }), { code: "aborted" });
  assert.deepEqual(fs.readdirSync(path.dirname(sessionFile)), []);
  assert.equal(fs.existsSync(options.dataRoot), false);
  assert.equal(factory.mock.callCount(), 1);
  assert.equal(factory.mock.calls[0].result.close.mock.callCount(), 1);
});

test("an unreadable live descriptor is not replaced and cancellation tears down an outstanding health probe", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  fs.mkdirSync(options.dataRoot);
  const file = path.join(options.cepRoot, "explicit", "probe.json");
  const contacted = deferred();
  const service = http.createServer((request) => contacted.resolve(request));
  await new Promise(resolve => service.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => service.close(resolve)));
  const seed = await open({ sessionFile: file });
  const saved = JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), token: "deadbeef", healthUrl: undefined,
    baseUrl: `http://127.0.0.1:${service.address().port}/v1` });
  await seed.close();
  fs.writeFileSync(file, saved);
  const media = t.mock.fn(() => undefined);
  const read = fs.readFileSync;
  let denials = 0;
  const unreadable = t.mock.method(fs, "readFileSync", (target, ...args) => {
    if (sameDirectoryEntry(target, file)) { denials++; throw Object.assign(new Error("sharing violation"), { code: "EBUSY" }); }
    return read(target, ...args);
  });
  await assert.rejects(open({ sessionFile: file, media }), { code: "EBUSY" });
  assert.ok(denials > 0);
  unreadable.mock.restore();
  const controller = new AbortController();
  const connecting = open({ sessionFile: file, signal: controller.signal, media });
  const request = await contacted.promise;
  const socketClosed = new Promise(resolve => request.socket.once("close", resolve));
  controller.abort();
  await assert.rejects(connecting, { code: "aborted" });
  await socketClosed;
  assert.equal(media.mock.callCount(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), saved);
  assert.equal(fs.existsSync(file + ".lock"), false);
});

test("Windows workspace ownership follows live case rules, not the historical key or filename", {
  skip: process.platform !== "win32", timeout: 10_000,
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const parent = path.join(options.cepRoot, "CaseParent");
  const upper = path.join(parent, "CaseProfile"), lower = path.join(parent, "caseprofile");
  const backing = new Map([[upper, path.join(parent, "upper-inode")], [lower, path.join(parent, "lower-inode")]]);
  fs.mkdirSync(parent);
  let sensitive = false;
  const { lstatSync, readdirSync, realpathSync } = fs, native = realpathSync.native;
  const { spawnSync } = childProcess;
  t.mock.method(fs, "lstatSync", (file, ...args) => lstatSync(backing.get(file) ?? file, ...args));
  t.mock.method(realpathSync, "native", (file, ...args) => {
    const actual = native(backing.get(file) ?? file, ...args);
    return backing.has(file) ? file : actual;
  });
  let deniedListings = 0;
  t.mock.method(fs, "readdirSync", (directory, ...args) => {
    if (sameDirectoryEntry(directory, parent)) { deniedListings++; throw Object.assign(new Error("not listable"), { code: "EACCES" }); }
    return readdirSync(directory, ...args);
  });
  t.mock.method(childProcess, "spawnSync", (file, args, settings) => args?.[1] === "queryCaseSensitiveInfo" && sameDirectoryEntry(args[2], parent)
    ? { status: 0, stdout: Buffer.from(`Case sensitive attribute on directory ${parent} is ${sensitive ? "enabled" : "disabled"}.`) }
    : spawnSync(file, args, settings));
  const media = t.mock.fn(), localizationDataRoot = options.cepRoot;
  const first = await open({ dataRoot: upper, localizationDataRoot, media });
  const firstFile = defaultSessionFile(options, first);
  const historical = readJson(firstFile);
  assert.ok(deniedListings > 0);
  assert.equal(path.basename(historical.workspaceKey), "caseprofile");
  assert.equal(fs.existsSync(upper), false);
  assert.equal((await open({ dataRoot: lower, localizationDataRoot, media })).token, first.token);

  sensitive = true;
  for (const file of backing.values()) fs.mkdirSync(file);
  const second = await open({ dataRoot: lower, localizationDataRoot, media });
  const secondFile = defaultSessionFile(options, second);
  assert.deepEqual([first.shared, second.shared], [false, false]);
  assert.notEqual(second.token, first.token);
  assert.notEqual(secondFile, firstFile);
  assert.equal(readJson(secondFile).workspaceKey, historical.workspaceKey, "a reused historical key must not occupy the new instance's filename");
  assert.deepEqual(readJson(firstFile), historical);
  for (const [dataRoot, expected] of [[upper, first], [lower, second]]) {
    const attached = await open({ dataRoot, localizationDataRoot, media });
    assert.deepEqual([attached.shared, attached.token], [true, expected.token]);
  }
  assert.equal(media.mock.callCount(), 2);
  assert.equal(readJson(registryFile(options)).sessions.length, 2);
});

test("two live workspace records converging through a late alias refuse attachment before any health probe", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const shortRoot = path.join(options.cepRoot, "LEGACY"), longRoot = path.join(options.cepRoot, "LongDirectory");
  const activate = lateShortAlias(t, shortRoot, longRoot);
  const media = t.mock.fn();
  const [first, second] = await Promise.all([open({ dataRoot: shortRoot, media }), open({ dataRoot: longRoot, media })]);
  assert.notEqual(first.token, second.token);
  const files = descriptorFiles(options);
  assert.equal(files.length, 2);
  const live = readJson(files[0]);
  const deadId = "f".repeat(24), deadPid = 123456;
  const zombie = path.join(options.runtimeRoot, `runtime-session-${hostNamespace("default")}-${deadId}.json`);
  fs.writeFileSync(zombie, JSON.stringify({ ...live, id: deadId, pid: deadPid }));
  const { kill } = process;
  t.mock.method(process, "kill", (target, signal) => {
    if (target === deadPid && signal === 0) throw Object.assign(new Error("dead owner"), { code: "ESRCH" });
    return kill(target, signal);
  });
  activate();
  const probes = t.mock.method(http, "get");
  const before = sessionSnapshot(options.runtimeRoot);
  await assert.rejects(open({ dataRoot: longRoot, media }), { status: 503, code: "session_ambiguous" });
  assert.equal(probes.mock.callCount(), 0);
  assert.equal(media.mock.callCount(), 2);
  assert.deepEqual(sessionSnapshot(options.runtimeRoot), before, "a rejected election must not even commit planned zombie cleanup");
  assert.equal(fs.existsSync(hostLock(options)), false);
  await first.close();
  assert.equal((await open({ dataRoot: longRoot, localizationDataRoot: longRoot, media })).token, second.token);
  assert.equal(fs.existsSync(zombie), false, "an accepted scan can still reap the dead record");
});

test("missing workspaces cannot be created inside runtime roots, session slots, or their locks", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const sessionFile = path.join(options.cepRoot, "explicit", "session.json");
  const mkdir = t.mock.method(fs, "mkdirSync"), media = t.mock.fn();
  for (const [dataRoot, fixed] of [[hostLock(options)], [options.runtimeRoot], [registryFile(options), sessionFile],
    [sessionFile, sessionFile], [path.join(sessionFile, "child"), sessionFile], [sessionFile + ".lock", sessionFile]]) {
    await assert.rejects(open({ dataRoot, sessionFile: fixed, media }), { status: 503, code: "workspace_directory_unavailable" });
    assertNoRuntime(options);
    assert.equal(fs.existsSync(dataRoot), false);
    assert.equal(fs.existsSync(path.dirname(sessionFile)), false);
  }
  assert.deepEqual([mkdir.mock.callCount(), media.mock.callCount()], [0, 0]);
});

for (const phase of ["before-lock", "after-lock", "before-rename"]) {
  test(`explicit parent remapped into managed storage is fenced at ${phase} without changing the workspace`, async t => {
    const { options, open } = sharedRuntimeFixture(t);
    const media = t.mock.fn(), owner = await open({ media });
    const managedFile = defaultSessionFile(options, owner);
    const local = path.join(options.cepRoot, "independent-storage"), alias = path.join(options.cepRoot, "explicit-parent");
    fs.mkdirSync(local);
    fs.symlinkSync(local, alias, "junction");
    const file = path.join(alias, path.basename(managedFile));
    const before = sessionSnapshot(options.runtimeRoot);
    const workspace = require("../cep/local/workspace.cjs"), workspaceKey = workspace.workspacePathKey(options.dataRoot);
    let remapped = false;
    function remap() {
      assert.equal(remapped, false);
      remapped = true;
      fs.rmSync(alias, { recursive: true });
      fs.symlinkSync(options.runtimeRoot, alias, "junction");
    }
    const { mkdirSync } = fs, { tryMarkerLock } = workspace;
    const lock = t.mock.method(workspace, "tryMarkerLock", (directory, ...args) => {
      const release = tryMarkerLock(directory, ...args);
      if (phase === "after-lock" && !remapped && release) remap();
      return release;
    });
    t.mock.method(fs, "mkdirSync", (directory, ...args) => {
      const made = mkdirSync(directory, ...args);
      if (phase === "before-lock" && sameDirectoryEntry(directory, local) && !remapped) remap();
      return made;
    });
    let temporary;
    afterSessionTempWrite(t, (file, fd) => {
      if (phase === "before-rename" && inPrivateStage(file, local, ".aeloc-stage-", "payload.tmp") && !remapped) {
        temporary = file;
        assert.equal(fs.fstatSync(fd, { bigint: true }).ino, fs.lstatSync(file, { bigint: true }).ino);
        remap();
      }
    });
    const { renameSync } = fs;
    let triedToPublish = false;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (temporary && sameDirectoryEntry(from, temporary)) triedToPublish = true;
      return renameSync(from, to);
    });
    await assert.rejects(open({ sessionFile: file, media }), { status: 400, code: "session_file_conflict" });
    assert.ok(remapped);
    assert.equal(workspace.workspacePathKey(options.dataRoot), workspaceKey);
    assert.deepEqual(sessionSnapshot(options.runtimeRoot), before);
    assert.deepEqual(sessionSnapshot(local), {});
    assert.equal(lock.mock.callCount(), phase === "before-lock" ? 0 : 1);
    if (phase === "before-rename") {
      assert.ok(temporary);
      assert.equal(triedToPublish, false);
      assert.equal(fs.existsSync(temporary), false);
    }
    assert.equal(media.mock.callCount(), 1);
  });
}

for (const phase of ["after-lock", "after-write"]) {
  test(`moving the physical session parent ${phase} cannot leave a staged file or alter either registry`, {
    skip: !["win32", "linux"].includes(process.platform),
  }, async t => {
    const { options, open } = sharedRuntimeFixture(t);
    const media = t.mock.fn();
    await open({ media });
    const managedBefore = sessionSnapshot(options.runtimeRoot);
    const local = path.join(options.cepRoot, "physical"), moved = local + "-moved";
    const replacement = local + "-replacement", alias = local + "-alias";
    for (const directory of [local, replacement]) {
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, "keep.txt"), directory);
    }
    fs.symlinkSync(local, alias, "junction");
    const localBefore = sessionSnapshot(local), replacementBefore = sessionSnapshot(replacement);
    const sessionFile = path.join(alias, "session.json");
    let attempted = false;
    function replaceParent() {
      assert.equal(attempted, false);
      attempted = true;
      // On Windows the OS, not an injected sharing error, must reject moving
      // the real directory. Repointing its junction must still fail the fence.
      if (process.platform === "win32") {
        assert.throws(() => fs.renameSync(local, moved), { code: /^(?:EPERM|EACCES|EBUSY)$/ });
        fs.rmSync(alias, { recursive: true });
        fs.symlinkSync(replacement, alias, "junction");
      } else {
        fs.renameSync(local, moved);
        fs.renameSync(replacement, local);
      }
    }
    if (phase === "after-lock") {
      const workspace = require("../cep/local/workspace.cjs"), { tryMarkerLock } = workspace;
      t.mock.method(workspace, "tryMarkerLock", (directory, ...args) => {
        const release = tryMarkerLock(directory, ...args);
        if (release && sameDirectoryEntry(directory, path.join(local, "session.json.lock"))) replaceParent();
        return release;
      });
    } else afterSessionTempWrite(t, (file, fd) => {
      if (!inPrivateStage(file, local, ".aeloc-stage-", "payload.tmp")) return;
      assert.ok(fs.fstatSync(fd).size > 0);
      replaceParent();
    });
    await assert.rejects(open({ sessionFile, media }), { status: 503, code: "session_file_conflict" });
    assert.equal(attempted, true);
    assert.equal(media.mock.callCount(), 1);
    assert.deepEqual(sessionSnapshot(options.runtimeRoot), managedBefore);
    assert.deepEqual(sessionSnapshot(process.platform === "win32" ? local : moved), localBefore);
    assert.deepEqual(sessionSnapshot(process.platform === "win32" ? replacement : local), replacementBefore);
  });
}

test("session publication atomically promotes the private payload and leaves no staging directory", async t => {
  const { options, open } = sharedRuntimeFixture(t);
  const parent = path.join(options.cepRoot, "explicit"), sessionFile = path.join(parent, "session.json");
  fs.mkdirSync(parent);
  const { renameSync } = fs, states = [];
  t.mock.method(fs, "renameSync", (from, to) => {
    if (sameDirectoryEntry(to, sessionFile)) {
      assert.ok(inPrivateStage(from, parent, ".aeloc-stage-", "payload.tmp"));
      const stage = fs.realpathSync.native(path.dirname(from));
      assert.deepEqual(fs.readdirSync(stage).sort(), ["anchor", "payload.tmp"]);
      assert.equal(fs.statSync(path.join(stage, "anchor")).size, 0);
      if (process.platform !== "win32") assert.equal(fs.statSync(stage).mode & 0o777, 0o700);
      states.push(readJson(from).state);
    }
    return renameSync(from, to);
  });
  const owner = await open({ sessionFile, media: t.mock.fn() });
  assert.deepEqual(states, ["starting", "ready"]);
  assert.deepEqual(fs.readdirSync(parent), ["session.json"]);
  await owner.close();
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("staging rollback truncates and removes its own moved inode without touching a replacement at the old name", async t => {
  const { options, open } = sharedRuntimeFixture(t);
  const media = t.mock.fn();
  await open({ media });
  const managed = sessionSnapshot(options.runtimeRoot);
  const directory = path.join(options.cepRoot, "explicit"), sessionFile = path.join(directory, "session.json");
  fs.mkdirSync(directory);
  const statOptions = { bigint: true };
  let temp, moved;
  afterSessionTempWrite(t, (file, fd) => {
    if (!inPrivateStage(file, directory, ".aeloc-stage-", "payload.tmp")) return;
    temp = file;
    moved = file + "-moved.tmp";
    fs.renameSync(file, moved);
    fs.writeFileSync(file, "replacement must survive");
    assert.equal(fs.fstatSync(fd, statOptions).ino, fs.lstatSync(moved, statOptions).ino);
    assert.notEqual(fs.fstatSync(fd, statOptions).ino, fs.lstatSync(temp, statOptions).ino);
  });
  const { ftruncateSync, unlinkSync } = fs;
  const truncate = t.mock.method(fs, "ftruncateSync", (fd, size) => {
    assert.equal(size, 0);
    assert.equal(fs.fstatSync(fd, statOptions).ino, fs.lstatSync(moved, statOptions).ino);
    return ftruncateSync(fd, size);
  });
  let removedMoved = 0;
  t.mock.method(fs, "unlinkSync", file => {
    if (moved && sameDirectoryEntry(file, moved)) {
      removedMoved++;
      assert.equal(fs.statSync(file).size, 0);
    }
    return unlinkSync(file);
  });
  await assert.rejects(open({ sessionFile, media }), { status: 503, code: "session_file_conflict" });
  assert.deepEqual([truncate.mock.callCount(), removedMoved], [1, 1]);
  assert.equal(media.mock.callCount(), 1);
  assert.deepEqual(sessionSnapshot(directory), { [path.basename(path.dirname(temp))]: { "payload.tmp": "replacement must survive" } });
  assert.deepEqual(sessionSnapshot(options.runtimeRoot), managed);
});

for (const [truncateFailures, unlinkFailures, duringDelay] of [[1, 0], [0, 1], [0, 3], [3, 0], [Infinity, 0],
  [0, 3, "renamed again"], [0, 3, "inode reused with new birth time"], [0, 3, "inode reused with nonzero size"],
  [0, 3, "payload escaped"], [0, 3, "private stage replaced"], [0, 0, "birth time unavailable"]]) {
  test(`staging rollback: ${duringDelay ?? `${truncateFailures} truncate and ${unlinkFailures} unlink conflicts`}`, async t => {
    const { options, open } = sharedRuntimeFixture(t);
    const directory = path.join(options.cepRoot, "explicit"), sessionFile = path.join(directory, "session.json");
    fs.mkdirSync(directory);
    let stagedFd, identity, stage, moved, renamedAgain, closed = false;
    const { fstatSync, openSync } = fs;
    if (duringDelay === "birth time unavailable") {
      t.mock.method(fs, "openSync", (file, flags, ...args) => {
        const fd = openSync(file, flags, ...args);
        if (flags === "wx" && inPrivateStage(file, directory, ".aeloc-stage-", "payload.tmp")) stagedFd = fd;
        return fd;
      });
      t.mock.method(fs, "fstatSync", (fd, options) => {
        const stat = fstatSync(fd, options);
        if (fd === stagedFd && options?.bigint) stat.birthtimeNs = 0n;
        return stat;
      });
    }
    afterSessionTempWrite(t, (file, fd, data) => {
      if (!inPrivateStage(file, directory, ".aeloc-stage-", "payload.tmp")) return;
      assert.ok(JSON.parse(data).token);
      stagedFd = fd;
      identity = fs.fstatSync(fd, { bigint: true });
      if (duringDelay === "birth time unavailable") assert.equal(identity.birthtimeNs, 0n);
      stage = path.dirname(file);
      moved = path.join(stage, "moved-staging.bak");
      renamedAgain = path.join(stage, "moved-again.bak");
      fs.renameSync(file, moved);
    });
    const { closeSync, ftruncateSync, unlinkSync, lstatSync } = fs;
    const schedule = global.setTimeout, timers = [], events = [];
    const exitListeners = process.listenerCount("exit");
    let truncateDenials = 0, unlinkDenials = 0;
    t.mock.method(global, "setTimeout", (callback, delay, ...args) => {
      if (callback.name !== "retryAnchoredCleanup") return schedule(callback, delay, ...args);
      const timer = { callback, delay, refs: 1, unref() { this.refs--; } };
      timers.push(timer);
      return timer;
    });
    t.mock.method(fs, "closeSync", fd => {
      closeSync(fd);
      if (fd === stagedFd) closed = true;
    });
    t.mock.method(fs, "ftruncateSync", (fd, length) => {
      assert.equal(fd, stagedFd, "never reopen a path to truncate it");
      assert.equal(closed, false);
      const stat = fs.fstatSync(fd, { bigint: true });
      assert.deepEqual([stat.dev, stat.ino, length], [identity.dev, identity.ino, 0]);
      if (truncateDenials < truncateFailures) {
        truncateDenials++;
        events.push("truncate failed");
        throw Object.assign(new Error("truncate I/O conflict"), { code: "EIO" });
      }
      ftruncateSync(fd, length);
      events.push("truncated");
    });
    t.mock.method(fs, "unlinkSync", file => {
      if (moved && (sameDirectoryEntry(file, moved) || sameDirectoryEntry(file, renamedAgain))) {
        assert.notEqual(duringDelay, "birth time unavailable", "unknown birth time forbids unlink even with a pinned inode");
        assert.ok(events.includes("truncated"), "each unlink must follow confirmed truncation");
        assert.equal(closed, process.platform === "win32", "keep the inode pinned through unlink where supported");
        assert.equal(fs.statSync(file).size, 0);
        events.push("unlink");
        if (unlinkDenials < unlinkFailures) {
          unlinkDenials++;
          throw Object.assign(new Error("sharing conflict"), { code: "EBUSY" });
        }
      }
      return unlinkSync(file);
    });
    const media = t.mock.fn(), warn = t.mock.method(console, "warn", () => {});
    await assert.rejects(open({ sessionFile, media }), { code: "session_file_conflict" });
    assert.deepEqual([truncateDenials, unlinkDenials, media.mock.callCount()],
      [Math.min(truncateFailures, 3), unlinkFailures, 0]);
    if (truncateFailures === 1) assert.deepEqual(events, ["truncate failed", "truncated", "unlink"]);
    if (truncateFailures >= 3) assert.deepEqual(events, Array(3).fill("truncate failed"));
    const retries = truncateFailures === Infinity ? 8 : truncateFailures === 3 || unlinkFailures === 3 ? 1 : 0;
    assert.equal(closed, !retries || (process.platform === "win32" && unlinkFailures === 3));
    assert.equal(process.listenerCount("exit"), exitListeners + Number(retries > 0));
    if (retries) assert.deepEqual(fs.readdirSync(stage), [path.basename(moved)]);
    const escaped = path.join(directory, "outside-stage"), oldStage = stage + "-old";
    let counterfeit = false, replacement = "replacement inode", forgedStats = 0;
    if (duringDelay === "renamed again") {
      fs.renameSync(moved, renamedAgain);
      fs.writeFileSync(moved, replacement);
    } else if (duringDelay?.startsWith("inode reused")) {
      const changedBirthTime = duringDelay.endsWith("birth time");
      if (changedBirthTime) replacement = "";
      unlinkSync(moved);
      fs.writeFileSync(moved, replacement);
      counterfeit = true;
      if (process.platform === "win32") {
        assert.ok(closed && identity.birthtimeNs > 0n);
        t.mock.method(fs, "lstatSync", (file, options) => {
          const stat = lstatSync(file, options);
          if (options?.bigint && sameDirectoryEntry(file, moved)) {
            forgedStats++;
            Object.assign(stat, { dev: identity.dev, ino: identity.ino,
              birthtimeNs: identity.birthtimeNs + (changedBirthTime ? 1n : 0n) });
          }
          return stat;
        });
      } else assert.notEqual(lstatSync(moved, { bigint: true }).ino, identity.ino, "the open handle prevents inode reuse");
    } else if (duringDelay === "payload escaped") {
      fs.renameSync(moved, escaped);
    } else if (duringDelay === "private stage replaced") {
      fs.renameSync(stage, oldStage);
      fs.mkdirSync(stage);
      // Even the original staging inode is not a deletion permit in a replacement directory.
      fs.renameSync(path.join(oldStage, path.basename(moved)), moved);
    }
    const beforeRetry = events.length;
    for (let n = 0; n < retries; n++) {
      assert.equal(timers.length, 1);
      const { callback, delay, refs } = timers.shift();
      assert.deepEqual([delay, refs], [10 * 2 ** n, 0]);
      callback();
    }
    assert.deepEqual(timers, []);
    assert.equal(closed, true);
    assert.equal(process.listenerCount("exit"), exitListeners);
    if (truncateFailures === Infinity) {
      assert.deepEqual(events, Array(11).fill("truncate failed"));
      assert.equal(warn.mock.callCount(), 1);
      assert.ok(readJson(moved).token);
    } else {
      const noDelete = counterfeit || ["payload escaped", "private stage replaced", "birth time unavailable"].includes(duringDelay);
      if (duringDelay === "birth time unavailable") {
        assert.deepEqual(events, ["truncated"]);
        assert.match(warn.mock.calls[0]?.arguments[0] ?? "", /session staging identity unavailable/);
      }
      if (noDelete) assert.equal(events.length, beforeRetry);
      else assert.equal(events.filter(event => event === "unlink").length, unlinkFailures + 1);
      if (counterfeit && process.platform === "win32") assert.ok(forgedStats > 0, "rollback observed the simulated inode reuse");
      assert.equal(warn.mock.callCount(), Number(noDelete));
      const residue = {};
      if (duringDelay === "payload escaped") residue[path.basename(escaped)] = "";
      else if (counterfeit || duringDelay === "renamed again" || noDelete) {
        residue[path.basename(stage)] = { [path.basename(moved)]: ["private stage replaced", "birth time unavailable"].includes(duringDelay) ? "" : replacement };
      }
      if (duringDelay === "private stage replaced" && process.platform !== "linux") residue[path.basename(oldStage)] = {};
      assert.deepEqual(sessionSnapshot(directory), residue);
    }
  });
}

test("staging rollback scrubs by handle and queues cleanup while private directory identity cannot be queried", async t => {
  const { options, open } = sharedRuntimeFixture(t);
  const directory = path.join(options.cepRoot, "explicit"), sessionFile = path.join(directory, "session.json");
  fs.mkdirSync(directory);
  const { closeSync, openSync, fstatSync, lstatSync, ftruncateSync } = fs, schedule = global.setTimeout, timers = [];
  let staged, stage, directoryFd, directoryClosed = false, outage = false, denials = 0;
  t.mock.method(fs, "openSync", (file, flags, ...args) => {
    const fd = openSync(file, flags, ...args);
    if (typeof flags === "number" && sameDirectoryEntry(file, path.join(directory, ".aeloc-stage-"), name => name.startsWith(".aeloc-stage-"))) {
      directoryFd = fd;
      directoryClosed = false;
    }
    return fd;
  });
  t.mock.method(fs, "closeSync", fd => {
    closeSync(fd);
    if (fd === directoryFd) directoryClosed = true;
  });
  function failIdentity() {
    if (outage) { denials++; throw Object.assign(new Error("directory identity unavailable"), { code: "EIO" }); }
  }
  t.mock.method(fs, "fstatSync", (fd, ...args) => {
    if (fd === directoryFd) failIdentity();
    return fstatSync(fd, ...args);
  });
  t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (directoryFd === undefined && stage === file) failIdentity();
    return lstatSync(file, ...args);
  });
  t.mock.method(fs, "ftruncateSync", (fd, length) => { ftruncateSync(fd, length); outage = true; });
  afterSessionTempWrite(t, file => {
    if (!inPrivateStage(file, directory, ".aeloc-stage-", "payload.tmp")) return;
    stage = path.dirname(file);
    staged = file + "-moved";
    fs.renameSync(file, staged);
  });
  t.mock.method(global, "setTimeout", (callback, delay, ...args) => {
    if (callback.name !== "retryAnchoredCleanup") return schedule(callback, delay, ...args);
    const timer = { callback, delay, referenced: true, unref() { this.referenced = false; } };
    timers.push(timer);
    return timer;
  });
  await assert.rejects(open({ sessionFile, media: t.mock.fn() }), { code: "session_file_conflict" });
  assert.equal(denials, 6, "both cleanups exhausted their synchronous directory checks");
  assert.equal(fs.statSync(staged).size, 0, "scrubbing only requires the original file handle");
  for (const delay of [10, 20]) {
    if (process.platform === "linux") {
      assert.equal(typeof directoryFd, "number");
      assert.equal(directoryClosed, false);
    }
    assert.deepEqual(timers.map(timer => [timer.delay, timer.referenced]), [[delay, false], [delay, false]]);
    if (delay === 20) outage = false;
    for (const timer of timers.splice(0)) timer.callback();
    if (delay === 10) assert.equal(fs.existsSync(staged), true);
  }
  assert.equal(denials, 8);
  if (process.platform === "linux") assert.equal(directoryClosed, true);
  assert.deepEqual(timers, []);
  assert.deepEqual(fs.readdirSync(directory), []);
});

for (const scenario of ["dangling link", "dangling link ENOTDIR", "directory EIO", "link stat EIO", "link realpath EIO", "workspace lstat EIO"]) {
  test(`first session path resolution preserves stable ${scenario}`, async t => {
    const { options, open } = sharedRuntimeFixture(t);
    const parent = path.join(options.cepRoot, "explicit"), target = parent + "-target";
    const dangling = scenario.startsWith("dangling");
    if (scenario.includes("link")) {
      if (!dangling) fs.mkdirSync(target);
      fs.symlinkSync(target, parent, "junction");
    } else fs.mkdirSync(parent);
    const { statSync, lstatSync, realpathSync } = fs, native = realpathSync.native;
    const io = Object.assign(new Error("stable lookup error"), { code: dangling ? "ENOTDIR" : "EIO" });
    let checked = 0, errors = 0;
    t.mock.method(fs, "lstatSync", (file, ...args) => {
      if (file === options.dataRoot && scenario === "workspace lstat EIO") { errors++; throw io; }
      if (file === parent && args[0]?.bigint) checked++;
      return lstatSync(file, ...args);
    });
    t.mock.method(fs, "statSync", (file, ...args) => {
      if (file === parent && ["link stat EIO", "dangling link ENOTDIR"].includes(scenario)) { errors++; throw io; }
      return statSync(file, ...args);
    });
    t.mock.method(realpathSync, "native", (file, ...args) => {
      if (file === parent && ["directory EIO", "link realpath EIO"].includes(scenario)) { errors++; throw io; }
      return native(file, ...args);
    });
    const media = t.mock.fn(), lock = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
    await assert.rejects(open({ sessionFile: path.join(parent, "session.json"), media }), error => dangling ?
      error.code === "workspace_directory_unavailable" && ["ENOENT", "ENOTDIR"].includes(error.cause?.code) : error === io);
    assert.equal(errors, scenario === "dangling link" ? 0 : 1);
    if (scenario !== "workspace lstat EIO") assert.ok(checked >= 2, "failed follow must recheck the original entry");
    assert.deepEqual([media.mock.callCount(), lock.mock.callCount()], [0, 0]);
    if (!dangling) assert.deepEqual(fs.readdirSync(parent), []);
    assertNoRuntime(options);
  });
}

for (const drift of [true, false]) {
  test(`session mkdir failure ${drift ? "rechecks a moved runtime parent" : "preserves ENOSPC with a stable parent"}`, async t => {
    const { options, open } = sharedRuntimeFixture(t);
    const directory = options.runtimeRoot, moved = directory + "-moved";
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "keep.txt"), "original runtime");
    const { mkdirSync, renameSync } = fs;
    const io = Object.assign(new Error("mkdir failed"), { code: drift ? "ENOENT" : "ENOSPC" });
    let attempts = 0;
    t.mock.method(fs, "mkdirSync", (target, ...args) => {
      if (!sameDirectoryEntry(target, directory)) return mkdirSync(target, ...args);
      attempts++;
      if (drift) renameSync(directory, moved);
      throw io;
    });
    const lock = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock"), media = t.mock.fn();
    await assert.rejects(open({ media }), error => drift ? error.code === "session_file_conflict" : error === io);
    assert.deepEqual([attempts, lock.mock.callCount(), media.mock.callCount()], [1, 0, 0]);
    assert.deepEqual(sessionSnapshot(drift ? moved : directory), { "keep.txt": "original runtime" });
    if (drift) assert.equal(fs.existsSync(directory), false);
  });
}

for (const explicit of [false, true]) {
  for (const drift of [true, false]) {
    test(`mkdir of a missing ${explicit ? "explicit session parent" : "runtime directory"} ${drift ? "detects a replaced ancestor" : "preserves genuine ENOSPC"}`, async t => {
      const { options, open } = sharedRuntimeFixture(t);
      const ancestor = path.join(options.cepRoot, "ancestor"), moved = ancestor + "-moved";
      const directory = path.join(ancestor, "missing", "nested"), sessionFile = explicit ? path.join(directory, "session.json") : undefined;
      fs.mkdirSync(ancestor);
      const io = Object.assign(new Error("mkdir out of space"), { code: "ENOSPC" });
      const { mkdirSync, renameSync } = fs;
      const originalId = fs.statSync(ancestor, { bigint: true });
      let attempts = 0;
      t.mock.method(fs, "mkdirSync", (target, ...args) => {
        if (path.basename(target) !== path.basename(directory) || !sameDirectoryEntry(path.dirname(target), path.dirname(directory))) {
          return mkdirSync(target, ...args);
        }
        attempts++;
        if (!drift) throw io;
        renameSync(ancestor, moved);
        mkdirSync(ancestor);
        assert.notEqual(fs.statSync(ancestor, { bigint: true }).ino, originalId.ino);
        return mkdirSync(target, ...args);
      });
      const lock = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock"), media = t.mock.fn();
      await assert.rejects(open({ ...(explicit ? { sessionFile } : { runtimeRoot: directory }), media }),
        error => drift ? error.code === "session_file_conflict" : error === io);
      assert.deepEqual([attempts, lock.mock.callCount(), media.mock.callCount()], [1, 0, 0]);
      if (drift) assert.deepEqual([fs.readdirSync(moved), fs.readdirSync(directory)], [[], []]);
      else assert.deepEqual(fs.readdirSync(ancestor), []);
    });
  }
}

test("runtime artifacts linked into the workspace are refused before taking the host lock", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  fs.mkdirSync(options.runtimeRoot);
  fs.mkdirSync(options.dataRoot);
  const file = path.join(options.dataRoot, "workspace.json");
  fs.writeFileSync(file, "untouched");
  const namespace = hostNamespace("default");
  const links = [hostLock(options), registryFile(options),
    path.join(options.runtimeRoot, `runtime-session-${namespace}-${"1".repeat(24)}.json`),
    path.join(options.runtimeRoot, `runtime-revoked-${namespace}-${"2".repeat(16)}.json`)];
  const lock = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
  const mkdir = t.mock.method(fs, "mkdirSync"), media = t.mock.fn();
  for (const link of links) {
    fs.symlinkSync(options.dataRoot, link, "junction");
    await assert.rejects(open({ media }), { status: 503, code: "workspace_directory_unavailable" });
    assert.deepEqual(fs.readdirSync(options.runtimeRoot), [path.basename(link)]);
    assert.equal(fs.readFileSync(file, "utf8"), "untouched");
    fs.rmSync(link, { recursive: true });
  }
  assert.deepEqual([mkdir.mock.callCount(), lock.mock.callCount(), media.mock.callCount()], [0, 0, 0]);
});

test("a managed runtime junction switching to another disjoint directory after lock acquisition aborts", async t => {
  const { options, open } = sharedRuntimeFixture(t);
  const first = path.join(options.cepRoot, "first-runtime"), second = path.join(options.cepRoot, "second-runtime");
  for (const directory of [first, second]) fs.mkdirSync(directory);
  fs.symlinkSync(first, options.runtimeRoot, "junction");
  const workspace = require("../cep/local/workspace.cjs"), { tryMarkerLock } = workspace;
  t.mock.method(workspace, "tryMarkerLock", (directory, ...args) => {
    const release = tryMarkerLock(directory, ...args);
    if (release) {
      fs.rmSync(options.runtimeRoot, { recursive: true });
      fs.symlinkSync(second, options.runtimeRoot, "junction");
    }
    return release;
  });
  const media = t.mock.fn();
  await assert.rejects(open({ media }), { status: 503, code: "session_file_conflict" });
  assert.deepEqual([sessionSnapshot(first), sessionSnapshot(second)], [{}, {}]);
  assert.equal(media.mock.callCount(), 0);
});

for (const phase of ["before anchor open", "at lock promotion", "at published marker open"]) {
  test(`session lock fences storage drift ${phase} without leaving a live PID lock`, async t => {
    const { options, open } = sharedRuntimeFixture(t);
    const parent = path.join(options.cepRoot, "physical-runtime"), moved = parent + "-moved", other = parent + "-other";
    for (const directory of [parent, other]) fs.mkdirSync(directory);
    fs.symlinkSync(parent, options.runtimeRoot, "junction");
    const lock = hostLock({ ...options, runtimeRoot: parent });
    const { openSync, renameSync, mkdtempSync } = fs;
    let stages = 0, remapped = false, promoted = false;
    t.mock.method(fs, "mkdtempSync", (prefix, ...args) => {
      if (sameDirectoryEntry(prefix, lock + "-")) stages++;
      // On Windows, move the still-unpinned parent before a private directory
      // exists; once the child opens, NTFS itself pins both directories.
      if (process.platform === "win32" && phase === "before anchor open" && !remapped &&
          sameDirectoryEntry(prefix, path.join(parent, ".aeloc-anchor-"))) {
        renameSync(parent, moved);
        repointRuntime();
        fs.mkdirSync(parent);
      }
      return mkdtempSync(prefix, ...args);
    });
    function repointRuntime() {
      remapped = true;
      fs.rmSync(options.runtimeRoot, { recursive: true });
      fs.symlinkSync(other, options.runtimeRoot, "junction");
    }
    const publish = t.mock.method(fs, "renameSync", (from, to) => {
      if (!sameDirectoryEntry(to, lock)) return renameSync(from, to);
      if (phase === "at lock promotion") {
        repointRuntime();
        throw Object.assign(new Error("simulated ENOENT at lock promotion"), { code: "ENOENT" });
      }
      renameSync(from, to);
      promoted = true;
    });
    const guard = t.mock.method(fs, "openSync", (file, flags, ...args) => {
      const openingParent = flags === "wx" && inPrivateStage(file, parent, ".aeloc-anchor-", "anchor");
      const openingMarker = flags === "r" && sameMarker(file, lock);
      if (!remapped && ((phase === "before anchor open" && openingParent) || (phase === "at published marker open" && openingMarker))) {
        assert.equal(promoted, openingMarker);
        if (!openingMarker || process.platform === "linux") renameSync(parent, moved);
        repointRuntime();
        if (openingMarker && process.platform !== "linux") {
          throw Object.assign(new Error("simulated ENOENT at marker open"), { code: "ENOENT" });
        }
      }
      return openSync(file, flags, ...args);
    });
    const media = t.mock.fn();
    try { await assert.rejects(open({ media }), { code: "session_file_conflict", status: 503 }); }
    finally { guard.mock.restore(); publish.mock.restore(); }
    assert.equal(remapped, true);
    assert.equal(media.mock.callCount(), 0);
    assert.equal(stages, phase === "before anchor open" ? 0 : 1);
    const original = fs.existsSync(moved) ? moved : parent;
    assert.deepEqual(sessionSnapshot(original), {});
    assert.deepEqual(sessionSnapshot(other), {});
    if (original !== parent && fs.existsSync(parent)) assert.deepEqual(sessionSnapshot(parent), {});
    runRegistryProcess({ ...options, runtimeRoot: original }, `
      process.kill(${process.pid}, 0);
      const next = await connectOrStart({ ...options, signal: AbortSignal.timeout(2500) });
      try { assert.equal(next.shared, false); }
      finally { await next.close(); }
    `);
    assert.deepEqual(sessionSnapshot(original), {});
  });
}

test("explicit session paths cannot create a workspace or overlap the physical managed registry", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const media = t.mock.fn();
  const nested = path.join(options.dataRoot, "absent", "session.json");
  const conflict = { status: 400, code: "session_file_conflict" };
  const lock = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
  await assert.rejects(open({ sessionFile: nested, media }), { status: 503, code: "workspace_directory_unavailable" });
  await assert.rejects(open({ sessionFile: path.join(options.runtimeRoot, "descendants", "session.json"), media }), conflict);
  assert.equal(fs.existsSync(options.dataRoot), false);
  assert.equal(fs.existsSync(nested), false);
  assert.equal(fs.existsSync(nested + ".lock"), false);
  assertNoRuntime(options);
  assert.equal(lock.mock.callCount(), 0);
  assert.equal(media.mock.callCount(), 0);

  const owner = await open({ media });
  const file = defaultSessionFile(options, owner);
  const alias = path.join(options.cepRoot, "registry-alias");
  fs.symlinkSync(options.runtimeRoot, alias, "junction");
  const before = lock.mock.callCount();
  const saved = sessionSnapshot(options.runtimeRoot);
  for (const sessionFile of [file, path.join(alias, path.basename(file)), hostLock(options), registryFile(options)]) {
    await assert.rejects(open({ sessionFile, media }), conflict);
    assert.equal(fs.existsSync(sessionFile + ".lock"), false);
    assert.deepEqual(sessionSnapshot(options.runtimeRoot), saved);
  }
  assert.equal(lock.mock.callCount(), before);
  assert.equal((await open({ media })).token, owner.token);
  assert.equal(media.mock.callCount(), 1);
});

test("case-insensitive runtime storage keeps BuildA and builda in separate namespaces", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  // Store registry files in a case-insensitive in-memory directory. Like NTFS,
  // enumeration returns the published spelling but lookup folds case.
  const files = new Map();
  const keyOf = file => typeof file === "string" && /^runtime-(session|registry)-.*\.json$/i.test(path.basename(file)) &&
    sameDirectory(path.dirname(file), options.runtimeRoot) ? path.basename(file).toLowerCase() : undefined;
  const missing = () => { throw Object.assign(new Error("fixture absent"), { code: "ENOENT" }); };
  const { readFileSync, existsSync, renameSync, readdirSync, unlinkSync } = fs;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    const key = keyOf(file);
    return key ? files.get(key)?.data ?? missing() : readFileSync(file, ...args);
  });
  t.mock.method(fs, "existsSync", file => keyOf(file) ? files.has(keyOf(file)) : existsSync(file));
  t.mock.method(fs, "renameSync", (from, to) => {
    if (!keyOf(to)) return renameSync(from, to);
    const data = readFileSync(from, "utf8");
    unlinkSync(from);
    files.set(keyOf(to), { name: path.basename(to), data });
  });
  t.mock.method(fs, "readdirSync", (directory, ...args) => {
    const actual = readdirSync(directory, ...args);
    if (!sameDirectory(directory, options.runtimeRoot)) return actual;
    const virtual = [...files.values()].map(({ name }) => args[0]?.withFileTypes
      ? { name, isFile: () => true, isDirectory: () => false } : name);
    return [...actual, ...virtual];
  });
  t.mock.method(fs, "unlinkSync", file => {
    if (!keyOf(file)) return unlinkSync(file);
    if (!files.delete(keyOf(file))) missing();
  });
  const locks = t.mock.method(require("../cep/local/workspace.cjs"), "tryMarkerLock");
  const media = t.mock.fn();
  const upper = { build: "BuildA" }, lower = { build: "builda" };
  const first = await open({ host: upper, media });
  const second = await open({ host: lower, media });
  const again = await open({ host: upper, media });
  assert.deepEqual([first.shared, second.shared, again.shared], [false, false, true]);
  assert.notEqual(second.token, first.token);
  assert.equal(again.token, first.token);
  assert.equal(media.mock.callCount(), 2);
  const a = defaultSessionFile(options, first, upper.build), b = defaultSessionFile(options, second, lower.build);
  assert.notEqual(a.toLowerCase(), b.toLowerCase());
  assert.deepEqual([readJson(a).hostKey, readJson(b).hostKey], [upper.build, lower.build]);
  assert.equal(readJson(registryFile(options, upper.build)).sessions[0].token, first.token);
  assert.equal(readJson(registryFile(options, lower.build)).sessions[0].token, second.token);
  assert.deepEqual(new Set(locks.mock.calls.map(call => call.arguments[0])), new Set([hostLock(options, upper.build), hostLock(options, lower.build)]));
});

test("workspace B can start and attach while workspace A waits for confirmed exit", { timeout: 10_000 }, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const entered = deferred(), confirmed = deferred(), waiting = deferred();
  const owner = await open({ media: { close() { entered.resolve(); }, confirmedExit: confirmed.promise } });
  const aFile = defaultSessionFile(options, owner);
  const closing = owner.close();
  const { readFileSync } = fs;
  let successor;
  try {
    await entered.promise;
    const record = readJson(aFile);
    assert.equal(record.state, "draining");
    assert.ok(Number.isFinite(record.drainingSince));
    assert.equal(fs.existsSync(hostLock(options)), false);
    const index = () => readJson(registryFile(options)).sessions;
    assert.deepEqual(index().map(({ token, state, drainingSince }) => [token, state, drainingSince]),
      [[owner.token, "draining", record.drainingSince]]);
    const observe = t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (file === aFile) waiting.resolve();
      return readFileSync(file, ...args);
    });
    const media = t.mock.fn(() => {
      assert.equal(fs.existsSync(aFile), false);
      assert.equal(index().some(record => record.token === owner.token), false);
    });
    successor = open({ signal: AbortSignal.timeout(5000), media });
    void successor.catch(() => {});
    await Promise.race([waiting.promise, successor.then(() => assert.fail("same-workspace replacement started before confirmed exit"))]);
    observe.mock.restore();
    const dataRoot = path.join(options.cepRoot, "OtherWorkspace");
    const b = await open({ dataRoot, signal: AbortSignal.timeout(1500) });
    assert.equal(b.shared, false);
    assert.equal((await open({ dataRoot, signal: AbortSignal.timeout(1500) })).token, b.token);
    assert.equal(media.mock.callCount(), 0);
    assert.equal(readJson(aFile).token, owner.token);
    confirmed.resolve();
    await closing;
    const next = await successor;
    assert.equal(next.shared, false);
    assert.notEqual(next.token, owner.token);
    assert.equal(media.mock.callCount(), 1);
    assert.deepEqual(new Set(index().map(({ token }) => token)), new Set([b.token, next.token]));
    assert.equal(fs.existsSync(hostLock(options)), false);
  } finally { confirmed.resolve(); await Promise.allSettled([closing, successor]); }
});

for (const fault of ["missing descriptor", "corrupt descriptor", "both corrupt"]) {
  test(`a live owner with ${fault} refuses replacement without changing the registry`, async t => {
    const { open, options } = sharedRuntimeFixture(t);
    const media = t.mock.fn(), a = await open({ media });
    const file = defaultSessionFile(options, a), index = registryFile(options);
    const saved = sessionSnapshot(options.runtimeRoot);
    try {
      if (fault === "missing descriptor") fs.unlinkSync(file);
      else fs.writeFileSync(file, "{not JSON");
      if (fault === "both corrupt") fs.writeFileSync(index, "{not JSON either");
      const corrupt = { statusCode: 503, status: 503, code: "session_registry_corrupt" };
      const before = sessionSnapshot(options.runtimeRoot);
      await assert.rejects(open({ media }), corrupt);
      assert.equal(media.mock.callCount(), 1);
      assert.deepEqual(sessionSnapshot(options.runtimeRoot), before);
      if (fault === "both corrupt") {
        await assert.rejects(open({ dataRoot: path.join(options.cepRoot, "unrelated"), media }), corrupt);
        assert.deepEqual(sessionSnapshot(options.runtimeRoot), before);
        assert.equal(media.mock.callCount(), 1);
      } else {
        const dataRoot = path.join(options.cepRoot, "unrelated"), b = await open({ dataRoot, media });
        assert.equal(b.shared, false);
        assert.equal((await open({ dataRoot, media })).token, b.token);
        assert.equal(readJson(index).sessions.find(record => record.token === a.token).pid, process.pid);
        const both = sessionSnapshot(options.runtimeRoot);
        await assert.rejects(open({ media }), corrupt);
        assert.deepEqual(sessionSnapshot(options.runtimeRoot), both);
        assert.equal(media.mock.callCount(), 2);
      }
    } finally {
      fs.writeFileSync(file, saved[path.basename(file)]);
      if (fault === "both corrupt") fs.writeFileSync(index, saved[path.basename(index)]);
    }
  });
}

test("a corrupt index and a missing descriptor cannot elect a second owner, even after another workspace attaches", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const media = t.mock.fn(), owner = await open({ media });
  const file = defaultSessionFile(options, owner), index = registryFile(options);
  const descriptor = fs.readFileSync(file), saved = fs.readFileSync(index);
  try {
    fs.unlinkSync(file);
    for (const broken of ["{invalid JSON", '{"version":1,"hostKey":"default","sessions":{}}']) {
      fs.writeFileSync(index, broken);
      const before = sessionSnapshot(options.runtimeRoot);
      await assert.rejects(open({ media }), { status: 503, code: "session_registry_corrupt" });
      assert.equal(media.mock.callCount(), 1);
      assert.deepEqual(sessionSnapshot(options.runtimeRoot), before);
    }
    fs.writeFileSync(index, saved);
    const dataRoot = path.join(options.cepRoot, "other-workspace"), other = await open({ dataRoot, media });
    const both = fs.readFileSync(index);
    try {
      fs.writeFileSync(index, "{invalid JSON");
      const before = sessionSnapshot(options.runtimeRoot);
      assert.equal((await open({ dataRoot, media })).token, other.token);
      await assert.rejects(open({ media }), { status: 503, code: "session_registry_corrupt" });
      assert.deepEqual(sessionSnapshot(options.runtimeRoot), before, "attaching B must not erase the only witness of index corruption");
      assert.equal(media.mock.callCount(), 2);
    } finally { fs.writeFileSync(index, both); }
  } finally {
    fs.writeFileSync(file, descriptor);
    if (media.mock.callCount() === 1) fs.writeFileSync(index, saved);
  }
});

test("a readable descriptor missing its native PID cannot override the indexed live native owner", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const owner = await open();
  const index = registryFile(options), descriptor = defaultSessionFile(options, owner), saved = readJson(index);
  const record = readJson(descriptor);
  await owner.close();
  const dead = 123456, nativePid = 123457, { kill } = process;
  let nativeExited = false;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === dead || (pid === nativePid && nativeExited)) throw Object.assign(new Error("exited"), { code: "ESRCH" });
    if (pid !== nativePid) return kill.call(process, pid, signal);
  });
  fs.writeFileSync(descriptor, JSON.stringify({ ...record, pid: dead, nativePid: undefined }));
  fs.writeFileSync(index, JSON.stringify({ ...saved, sessions: [{ ...saved.sessions[0], pid: dead, nativePid }] }));
  const before = sessionSnapshot(options.runtimeRoot), media = t.mock.fn();
  const probe = t.mock.method(http, "get");
  await assert.rejects(open({ media, signal: AbortSignal.timeout(400) }), { code: "aborted" });
  assert.equal(probe.mock.callCount(), 0, "the indexed native PID keeps the old session draining");
  assert.equal(media.mock.callCount(), 0);
  assert.deepEqual(sessionSnapshot(options.runtimeRoot), before);
  nativeExited = true;
  const successor = await open({ media });
  assert.notEqual(successor.token, owner.token);
  assert.deepEqual(descriptorFiles(options), [defaultSessionFile(options, successor)]);
  assert.deepEqual(readJson(index).sessions.map(entry => entry.token), [successor.token]);
  assert.equal(media.mock.callCount(), 1);
});

test("an index-only owner is pruned after confirmed PID exit, but never while its native PID remains", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const a = await open();
  const index = registryFile(options), record = readJson(index).sessions[0];
  const descriptor = defaultSessionFile(options, a);
  await a.close();
  const dead = 123456, nativePid = 123457, { kill } = process;
  let nativeExited = false;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === dead || (pid === nativePid && nativeExited)) throw Object.assign(new Error("exited"), { code: "ESRCH" });
    if (pid !== nativePid) return kill.call(process, pid, signal);
  });
  fs.writeFileSync(index, JSON.stringify({ version: 1, hostKey: "default", sessions: [{ ...record, pid: dead, nativePid }] }));
  const before = sessionSnapshot(options.runtimeRoot), media = t.mock.fn();
  await assert.rejects(open({ media }), { code: "session_registry_corrupt" });
  assert.deepEqual(sessionSnapshot(options.runtimeRoot), before);
  assert.equal(media.mock.callCount(), 0);
  nativeExited = true;
  const successor = await open({ media });
  assert.deepEqual(descriptorFiles(options), [defaultSessionFile(options, successor)]);
  assert.equal(fs.existsSync(descriptor), false);
  assert.deepEqual(readJson(index).sessions.map(entry => entry.token), [successor.token]);
  assert.equal(media.mock.callCount(), 1);
});

test("registry index isolates unrelated ACL failures and refuses unreadable matching or orphan records", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const media = t.mock.fn();
  const a = await open({ media });
  const aFile = defaultSessionFile(options, a), index = registryFile(options);
  const bRoot = path.join(options.cepRoot, "OtherWorkspace");
  const unreadable = { status: 503, code: "session_registry_unreadable" };
  const { readFileSync } = fs;
  const readsDenied = [];
  let denied = new Map([[aFile, "EACCES"]]);
  const guard = t.mock.method(fs, "readFileSync", (file, ...args) => {
    for (const [target, code] of denied) if (sameDirectoryEntry(file, target)) {
      readsDenied.push(target);
      throw Object.assign(new Error("read forbidden"), { code });
    }
    return readFileSync(file, ...args);
  });
  try {
    const b = await open({ dataRoot: bRoot, media });
    assert.equal(b.shared, false);
    assert.equal((await open({ dataRoot: bRoot, media })).token, b.token);
    assert.deepEqual(readsDenied, [], "nonmatching indexed A is not opened during B election or attachment");
    const registration = sessionSnapshot(options.runtimeRoot, readFileSync);
    await assert.rejects(open({ media }), unreadable);
    assert.deepEqual(sessionSnapshot(options.runtimeRoot, readFileSync), registration);
    assert.deepEqual(readsDenied, [aFile]);
    const before = readFileSync(index, "utf8");
    const saved = JSON.parse(before);
    const orphan = { ...saved, sessions: saved.sessions.filter(record => record.token !== a.token) };
    for (const broken of [JSON.stringify(orphan), "bad-json", undefined]) {
      if (broken === undefined) fs.unlinkSync(index);
      else fs.writeFileSync(index, broken);
      const registration = sessionSnapshot(options.runtimeRoot, readFileSync);
      await assert.rejects(open({ dataRoot: bRoot, media }), unreadable);
      assert.deepEqual(sessionSnapshot(options.runtimeRoot, readFileSync), registration);
      assert.equal(readsDenied.at(-1), aFile);
    }
    fs.writeFileSync(index, before);
    denied = new Map([[index, "EPERM"]]);
    const deniedIndex = sessionSnapshot(options.runtimeRoot, readFileSync);
    await assert.rejects(open({ dataRoot: bRoot, media }), unreadable);
    assert.deepEqual(sessionSnapshot(options.runtimeRoot, readFileSync), deniedIndex);
    assert.equal(readsDenied.at(-1), index);
    assert.equal(media.mock.callCount(), 2);
    assert.equal(fs.existsSync(hostLock(options)), false);
    assert.equal(readFileSync(index, "utf8"), before);
    denied.clear();
    fs.writeFileSync(index, "corrupt");
    try {
      assert.equal((await open({ dataRoot: bRoot, media })).token, b.token);
      assert.equal(readFileSync(index, "utf8"), "corrupt", "a successful probe does not prove the index can be rebuilt safely");
    } finally { fs.writeFileSync(index, before); }
  } finally { guard.mock.restore(); }
});

test("session lock release recovers from EACCES both immediately and by token on the next acquisition", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const owner = await open();
  const lock = hostLock(options), { unlinkSync, readFileSync } = fs;
  const descriptor = defaultSessionFile(options, owner);
  let once = true, blocking = false, denied = 0, scans = 0;
  t.mock.method(fs, "unlinkSync", file => {
    if ((once || blocking) && sameMarker(file, lock)) {
      once = false; denied++;
      throw Object.assign(new Error("ACL"), { code: "EACCES" });
    }
    return unlinkSync(file);
  });
  assert.equal((await open()).token, owner.token);
  assert.equal(denied, 1);
  assert.equal(fs.existsSync(lock), false);
  const observe = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (sameDirectoryEntry(file, descriptor) && ++scans === 2) blocking = true; // Release of the second locked scan.
    return readFileSync(file, ...args);
  });
  const attached = await open({ signal: AbortSignal.timeout(1500) });
  assert.deepEqual([attached.shared, attached.token], [true, owner.token]);
  assert.equal(denied, 4);
  assert.equal(fs.existsSync(lock), true);
  observe.mock.restore();
  blocking = false;
  const [marker] = fs.readdirSync(lock);
  assert.equal(marker, `${process.pid}-${readJson(path.join(lock, marker)).lockToken}`);
  const again = await open({ signal: AbortSignal.timeout(1500) });
  assert.deepEqual([again.shared, again.token], [true, owner.token]);
  assert.equal(fs.existsSync(lock), false);
});

for (const scenario of ["memory only", "managed receipt", "damaged descriptor receipt", "index-only receipt", "explicit receipt"]) {
  test(`confirmed exit remains recoverable after nine denied withdrawals (${scenario})`, async t => {
    const { open, options } = sharedRuntimeFixture(t);
    const sessionFile = scenario === "explicit receipt" ? path.join(options.cepRoot, "explicit", "session.json") : undefined;
    const exit = deferred(), closingResource = deferred();
    const media = t.mock.fn(() => ({ close() { closingResource.resolve(); }, confirmedExit: exit.promise }));
    const owner = await open({ sessionFile, media });
    const file = sessionFile ?? defaultSessionFile(options, owner), index = registryFile(options);
    const old = readJson(file), receipt = revocationFile(options, owner.token, sessionFile);
    const { unlinkSync, renameSync } = fs;
    let attempts = 0, receiptAttempts = 0;
    const guarded = scenario === "index-only receipt" ? index : file;
    const denial = () => Object.assign(new Error("permission denial"), { code: "EACCES" });
    const guard = t.mock.method(fs, "unlinkSync", target => {
      if (!sameDirectoryEntry(target, guarded)) return unlinkSync(target);
      attempts++;
      throw denial();
    });
    const receiptGuard = t.mock.method(fs, "renameSync", (from, to) => {
      // Deny either all receipt publications or just the first one.
      if (sameDirectoryEntry(to, receipt) && (++receiptAttempts === 1 || scenario === "memory only")) throw denial();
      return renameSync(from, to);
    });
    const timers = [], schedule = global.setTimeout;
    t.mock.method(global, "setTimeout", (callback, delay, ...args) => {
      if (callback.name !== "retryWithdrawal") return schedule(callback, delay, ...args);
      const timer = { callback, delay, refs: 1, unref() { this.refs--; } };
      timers.push(timer);
      return timer;
    });
    const warn = t.mock.method(console, "warn", () => {});
    try {
      const closing = owner.close();
      await closingResource.promise;
      assert.equal(attempts, 0, "withdrawal must wait for independent resource exit confirmation");
      assert.equal(fs.existsSync(receipt), false);
      exit.resolve();
      await closing;
      assert.equal(attempts, 1);
      assert.ok(receiptAttempts > 0, "the receipt rename fault must be injected");
      for (let n = 0; n < 8; n++) {
        assert.equal(timers.length, 1);
        const { callback, delay, refs } = timers.shift();
        assert.equal(refs, 0);
        assert.ok(delay > 0 && delay <= 500);
        callback();
      }
      assert.deepEqual(timers, []);
      assert.equal(attempts, 9);
      assert.equal(warn.mock.callCount(), 1);
      if (scenario === "index-only receipt") assert.equal(fs.existsSync(file), false);
      else assert.equal(readJson(file).state, "draining");
      if (!sessionFile) assert.equal(readJson(index).sessions[0].token, owner.token);
      assert.equal(fs.existsSync(sessionFile ? sessionFile + ".lock" : hostLock(options)), false);
      assert.equal(fs.existsSync(receipt), scenario !== "memory only");
    } finally { exit.resolve(); guard.mock.restore(); receiptGuard.mock.restore(); }
    let successor;
    if (scenario === "memory only") {
      assert.equal(receiptAttempts, 9);
      successor = await open({ media });
    } else {
      assert.equal(receiptAttempts, 2);
      const proof = readJson(receipt);
      assert.deepEqual(proof, { pid: process.pid, token: owner.token, descriptorId: old.id, hostKey: old.hostKey,
        workspaceRoot: old.workspaceRoot, revokedAt: proof.revokedAt });
      assert.ok(Number.isFinite(proof.revokedAt));
      // Fresh module instance: no access to the owner's confirmedRevokedSessions.
      // Its PID is still alive, so exit detection cannot mask a receipt failure.
      const entry = require.resolve("../cep/local/index.cjs"), cached = require.cache[entry];
      delete require.cache[entry];
      try {
        const fresh = require(entry).connectOrStart;
        const connect = () => fresh({ ...options, sessionFile, media, signal: AbortSignal.timeout(2500) });
        if (scenario === "damaged descriptor receipt") fs.writeFileSync(file, "{invalid JSON");
        if (scenario === "index-only receipt" || scenario === "damaged descriptor receipt") {
          for (const mismatch of [{ pid: proof.pid + 1 }, { token: "f".repeat(64) }, { descriptorId: "f".repeat(24) }]) {
            fs.writeFileSync(receipt, JSON.stringify({ ...proof, ...mismatch }));
            const before = sessionSnapshot(options.runtimeRoot);
            await assert.rejects(connect(), { code: "session_registry_corrupt" });
            assert.deepEqual(sessionSnapshot(options.runtimeRoot), before);
            assert.equal(media.mock.callCount(), 1);
          }
          fs.writeFileSync(receipt, JSON.stringify(proof));
        }
        successor = await connect();
      } finally { require.cache[entry] = cached; }
    }
    try {
      assert.equal(successor.shared, false);
      assert.notEqual(successor.token, owner.token);
      assert.equal(media.mock.callCount(), 2);
      assert.equal(fs.existsSync(receipt), false);
      if (sessionFile) assert.equal(readJson(file).token, successor.token);
      else {
        assert.equal(fs.existsSync(file), false);
        assert.deepEqual(readJson(index).sessions.map(record => record.token), [successor.token]);
      }
    } finally { await successor.close(); }
  });
}

test("confirmed exit leaves a durable receipt throughout a busy host lock and a foreign process can take over", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const exit = deferred(), closingResource = deferred();
  const media = { close() { closingResource.resolve(); }, confirmedExit: exit.promise };
  const owner = await open({ media });
  const file = defaultSessionFile(options, owner), index = registryFile(options);
  const receipt = revocationFile(options, owner.token);
  const lock = hostLock(options), workspace = require("../cep/local/workspace.cjs"), { tryMarkerLock } = workspace;
  const timers = [], schedule = global.setTimeout;
  t.mock.method(global, "setTimeout", (callback, delay, ...args) => {
    if (callback.name !== "retryWithdrawal") return schedule(callback, delay, ...args);
    const timer = { callback, referenced: true, unref() { this.referenced = false; } };
    timers.push(timer);
    return timer;
  });
  const warn = t.mock.method(console, "warn", () => {});
  const closing = owner.close();
  try {
    await closingResource.promise;
    const draining = readJson(file);
    assert.equal(draining.state, "draining");
    const unlock = tryMarkerLock(lock), { renameSync } = fs;
    assert.ok(unlock);
    const sharedBefore = sessionSnapshot(options.runtimeRoot);
    let attempts = 0, receiptAttempts = 0;
    const block = t.mock.method(workspace, "tryMarkerLock", target => {
      assert.ok(sameDirectoryEntry(target, lock));
      if (++attempts % 2) return null;
      throw Object.assign(new Error("host lock ACL"), { code: "EACCES" });
    });
    const denyFirstReceipt = t.mock.method(fs, "renameSync", (from, to) => {
      if (sameDirectoryEntry(to, receipt) && ++receiptAttempts === 1) throw Object.assign(new Error("receipt ACL"), { code: "EACCES" });
      return renameSync(from, to);
    });
    try {
      exit.resolve();
      await closing;
      assert.equal(attempts, 1);
      assert.equal(receiptAttempts, 1, "a busy lock cannot defer even the first receipt write");
      assert.deepEqual(sessionSnapshot(options.runtimeRoot), sharedBefore);
      for (let n = 0; n < 8; n++) {
        assert.equal(timers.length, 1);
        const { callback, referenced } = timers.shift();
        assert.equal(referenced, false);
        callback();
        assert.equal(fs.existsSync(receipt), true);
      }
      assert.deepEqual(timers, []);
      assert.equal(attempts, 9);
      assert.equal(receiptAttempts, 2);
      assert.equal(warn.mock.callCount(), 1);
      const proof = readJson(receipt), after = sessionSnapshot(options.runtimeRoot);
      assert.deepEqual(proof, { pid: process.pid, token: owner.token, hostKey: draining.hostKey,
        descriptorId: draining.id, workspaceRoot: draining.workspaceRoot, revokedAt: proof.revokedAt });
      assert.ok(Number.isFinite(proof.revokedAt));
      delete after[path.basename(receipt)];
      assert.deepEqual(after, sharedBefore, "lock-free revocation must not touch shared registration");
    } finally { block.mock.restore(); denyFirstReceipt.mock.restore(); unlock(); }
    runRegistryProcess(options, `
      const [old, index, receipt] = ${JSON.stringify([file, index, receipt])};
      assert.notEqual(process.pid, ${process.pid});
      process.kill(${process.pid}, 0);
      const next = await connectOrStart({ ...options, signal: AbortSignal.timeout(4000) });
      try {
        assert.equal(next.shared, false);
        assert.notEqual(next.token, ${JSON.stringify(owner.token)});
        assert.equal(fs.existsSync(old), false);
        assert.equal(fs.existsSync(receipt), false);
        assert.deepEqual(JSON.parse(fs.readFileSync(index, 'utf8')).sessions.map(entry => entry.token), [next.token]);
      } finally { await next.close(); }
    `);
    assert.deepEqual(sessionSnapshot(options.runtimeRoot), {});
  } finally { exit.resolve(); await closing; }
});

for (const phase of ["anchor open", "temp open", "temp write", "rename ENOENT"]) {
  test(`lock-free revocation rolls back storage drift at ${phase}`, async t => {
    const { options, open } = sharedRuntimeFixture(t);
    await open(); // Keep a real managed registry to check for unintended mutations.
    const managedBefore = sessionSnapshot(options.runtimeRoot);
    const parent = path.join(options.cepRoot, "physical-explicit"), alias = parent + "-alias";
    const moved = parent + "-moved", other = parent + "-other";
    for (const directory of [parent, other]) {
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, "keep.txt"), directory);
    }
    fs.symlinkSync(parent, alias, "junction");
    const sessionFile = path.join(alias, "session.json"), physicalFile = path.join(parent, "session.json");
    const exit = deferred(), closingResource = deferred();
    const owner = await open({ sessionFile, media: { close() { closingResource.resolve(); }, confirmedExit: exit.promise } });
    const receipt = revocationFile(options, owner.token, physicalFile);
    const workspace = require("../cep/local/workspace.cjs");
    const closing = owner.close();
    try {
      await closingResource.promise;
      assert.equal(readJson(physicalFile).state, "draining");
      const before = sessionSnapshot(parent), otherBefore = sessionSnapshot(other);
      const { openSync, closeSync, renameSync, writeFileSync, mkdtempSync } = fs, schedule = global.setTimeout, timers = [];
      let attempts = 0, tempFd, wrote = 0, closed = 0, rejectedRenames = 0, remapped = false;
      const movesPhysicalParent = phase === "anchor open" || process.platform === "linux";
      function remap() {
        assert.equal(remapped, false);
        remapped = true;
        if (movesPhysicalParent) renameSync(parent, moved);
        fs.rmSync(alias, { recursive: true });
        fs.symlinkSync(other, alias, "junction");
        if (phase === "anchor open" && process.platform !== "linux") fs.mkdirSync(parent);
      }
      const block = t.mock.method(workspace, "tryMarkerLock", () => null);
      t.mock.method(global, "setTimeout", (callback, ...args) => {
        if (callback.name !== "retryWithdrawal") return schedule(callback, ...args);
        timers.push(callback);
        return { unref() {} };
      });
      const warn = t.mock.method(console, "warn", () => {});
      const stage = t.mock.method(fs, "mkdtempSync", (prefix, ...args) => {
        if (process.platform === "win32" && phase === "anchor open" && attempts === 8 && !remapped &&
            sameDirectoryEntry(prefix, path.join(parent, ".aeloc-stage-"))) remap();
        return mkdtempSync(prefix, ...args);
      });
      const guard = t.mock.method(fs, "openSync", (file, flags, ...args) => {
        if (flags === "wx" && inPrivateStage(file, parent, ".aeloc-stage-", "anchor")) {
          // Inject the race on the final withdrawal attempt so the logged
          // failure is from this write, not from a subsequent fence check.
          if (++attempts < 9) throw Object.assign(new Error("temporary ACL"), { code: "EACCES" });
          if (phase === "anchor open" && !remapped) remap();
        }
        if (flags !== "wx" || !inPrivateStage(file, parent, ".aeloc-stage-", "payload.tmp")) {
          return openSync(file, flags, ...args);
        }
        if (phase === "temp open") remap();
        tempFd = openSync(file, flags, ...args);
        assert.equal(fs.fstatSync(tempFd).size, 0);
        return tempFd;
      });
      const writer = t.mock.method(fs, "writeFileSync", (target, data, ...args) => {
        writeFileSync(target, data, ...args);
        if (target !== tempFd) return;
        wrote += Buffer.byteLength(data);
        if (phase !== "temp write") return;
        if (process.platform === "win32") {
          childProcess.execFileSync(process.execPath, ["-e", `
            const assert = require('node:assert/strict'), fs = require('node:fs');
            assert.throws(() => fs.renameSync(${JSON.stringify(parent)}, ${JSON.stringify(moved)}),
              { code: /^(?:EPERM|EACCES|EBUSY)$/ });
          `], { windowsHide: true, timeout: 5000 });
        }
        remap();
      });
      const close = t.mock.method(fs, "closeSync", fd => {
        closeSync(fd);
        if (fd === tempFd) { closed++; tempFd = undefined; }
      });
      const publish = t.mock.method(fs, "renameSync", (from, to) => {
        if (phase === "rename ENOENT" && sameDirectoryEntry(to, receipt)) {
          rejectedRenames++;
          assert.ok(fs.fstatSync(tempFd).size > 0, "publication must keep the original staging handle open");
          remap();
          throw Object.assign(new Error("simulated ENOENT at receipt rename"), { code: "ENOENT" });
        }
        return renameSync(from, to);
      });
      try {
        exit.resolve();
        await closing;
        for (let n = 0; n < 8; n++) {
          assert.equal(timers.length, 1);
          timers.shift()();
        }
        assert.deepEqual(timers, []);
        assert.equal(attempts, 9);
        assert.equal(rejectedRenames, phase === "rename ENOENT" ? 1 : 0);
        assert.equal(remapped, true);
        assert.equal(closed, phase === "anchor open" ? 0 : 1);
        assert.equal(wrote === 0, phase.endsWith("open"), "no JSON may be written before the staging checks pass");
        assert.equal(warn.mock.callCount(), 1);
        assert.match(warn.mock.calls[0].arguments[2], /^session_file_conflict:/);
        assert.deepEqual(sessionSnapshot(movesPhysicalParent ? moved : parent), before);
        assert.deepEqual(sessionSnapshot(other), otherBefore);
        if (movesPhysicalParent && fs.existsSync(parent)) assert.deepEqual(sessionSnapshot(parent), {});
        assert.deepEqual(sessionSnapshot(options.runtimeRoot), managedBefore);
      } finally {
        for (const hook of [block, stage, guard, writer, close, publish]) hook.mock.restore();
      }
      // Restore the configured slot so a later connection can consume the
      // in-memory confirmed exit and neither the test nor the owner stays registered.
      if (movesPhysicalParent) {
        if (fs.existsSync(parent)) fs.rmdirSync(parent);
        renameSync(moved, parent);
      }
      fs.rmSync(alias, { recursive: true });
      fs.symlinkSync(parent, alias, "junction");
      const next = await open({ sessionFile });
      assert.notEqual(next.token, owner.token);
    } finally { exit.resolve(); await closing; }
  });
}

test("a foreign process sweeps an explicit orphan receipt using the actual case-insensitive slot name", {
  skip: process.platform !== "win32",
}, async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const parent = path.join(options.cepRoot, "explicit"), sessionFile = path.join(parent, "Session.json");
  const owner = await open({ sessionFile });
  const receipt = revocationFile(options, owner.token, sessionFile);
  const { directoryEntryKey } = require("../cep/local/workspace.cjs");
  const nameKey = directoryEntryKey(parent);
  assert.equal(nameKey("Session.JSON"), "session.json");
  assert.notEqual(nameKey("TasKs"), nameKey("Tasks"));
  const timers = [], schedule = global.setTimeout, { unlinkSync } = fs;
  t.mock.method(global, "setTimeout", (callback, ...args) => {
    if (callback.name !== "retryWithdrawal") return schedule(callback, ...args);
    timers.push(callback);
    return { unref() {} };
  });
  let denials = 0;
  const deny = t.mock.method(fs, "unlinkSync", file => {
    if (sameDirectoryEntry(file, fs.existsSync(receipt) ? receipt : sessionFile)) {
      denials++;
      throw Object.assign(new Error("temporary ACL"), { code: "EACCES" });
    }
    return unlinkSync(file);
  });
  try {
    await owner.close();
    assert.equal(readJson(receipt).token, owner.token);
    assert.equal(timers.length, 1);
    timers.shift()();
    assert.equal(denials, 2);
    assert.deepEqual(fs.readdirSync(parent), [path.basename(receipt)]);
  } finally { deny.mock.restore(); }
  const other = revocationFile(options, "abcdef", sessionFile);
  fs.writeFileSync(other, JSON.stringify({ ...readJson(receipt), token: "abcdef", descriptorId: "invalid" }));
  const lowercase = path.join(parent, "session.json");
  runRegistryProcess({ ...options, sessionFile: lowercase }, `
    const receipt = ${JSON.stringify(receipt)}, unrelated = ${JSON.stringify(other)};
    const unlink = fs.unlinkSync, removed = [];
    fs.unlinkSync = file => {
      if (sameDirectoryEntry(file, receipt, (name, expected) => name.toLowerCase() === expected.toLowerCase())) removed.push(file);
      return unlink(file);
    };
    const next = await connectOrStart({ ...options, signal: AbortSignal.timeout(4000) });
    try {
      assert.equal(next.shared, false);
      assert.equal(fs.existsSync(receipt), false);
      assert.deepEqual(removed, [receipt]);
      assert.equal(fs.existsSync(unrelated), true);
    } finally { await next.close(); }
  `);
  assert.deepEqual(fs.readdirSync(parent), [path.basename(other)]);
});

for (const [explicit, crossProcess] of [[false, false], [false, true], [true, false], [true, true]]) {
  test(`orphan revocation is swept by ${crossProcess ? "another" : "the original"} process (${explicit ? "explicit" : "managed"} slot)`, {
    timeout: 10_000,
  }, async t => {
    const { options } = sharedRuntimeFixture(t);
    const sessionFile = explicit ? path.join(options.cepRoot, "explicit", "session.json") : undefined;
    const lock = sessionFile ? sessionFile + ".lock" : hostLock(options);
    const entry = require.resolve("../cep/local/index.cjs");
    // Observe the real module's private Map without adding a production export.
    const module = { exports: {} };
    const pending = vm.runInThisContext(`(function(require, module) {
      ${fs.readFileSync(entry, "utf8")}\nreturn () => confirmedRevokedSessions.size;
    })`, { filename: entry })(createRequire(entry), module);
    const client = { ...options, sessionFile };
    const open = () => module.exports.connectOrStart({ ...client, signal: AbortSignal.timeout(5000) });
    const owner = await open();
    const descriptor = sessionFile ?? defaultSessionFile(options, owner);
    const oldReceipt = revocationFile(options, owner.token, sessionFile);
    const timers = [], schedule = global.setTimeout;
    t.mock.method(global, "setTimeout", (callback, ...args) => {
      if (callback.name !== "retryWithdrawal") return schedule(callback, ...args);
      const timer = { callback, referenced: true, unref() { this.referenced = false; } };
      timers.push(timer);
      return timer;
    });
    const denial = () => Object.assign(new Error("temporary ACL"), { code: "EACCES" });
    const { unlinkSync } = fs;
    let denyDescriptor = true, descriptorDenials = 0, receiptDenials = 0, restored = false;
    t.mock.method(console, "warn", () => {});
    t.mock.method(fs, "unlinkSync", file => {
      if (denyDescriptor && sameDirectoryEntry(file, descriptor)) { descriptorDenials++; throw denial(); }
      if (sameDirectoryEntry(file, oldReceipt)) {
        assert.ok(fs.existsSync(lock), "revocation cleanup must hold the session lock");
        if (!restored) { receiptDenials++; throw denial(); }
      }
      return unlinkSync(file);
    });
    let successor, liveReceipt;
    try {
      await owner.close();
      assert.equal(readJson(oldReceipt).token, owner.token);
      assert.equal(pending(), 1);
      assert.equal(descriptorDenials, 1);
      denyDescriptor = false;
      for (let n = 0; n < 8; n++) {
        assert.equal(timers.length, 1);
        const { callback, referenced } = timers.shift();
        assert.equal(referenced, false);
        callback();
      }
      assert.deepEqual(timers, []);
      assert.equal(receiptDenials, 8);
      assert.equal(fs.existsSync(descriptor), false);
      assert.equal(fs.existsSync(registryFile(options)), false);
      assert.equal(fs.existsSync(oldReceipt), true);
      assert.equal(pending(), 1);

      // An orphan receipt that is still undeletable must not block election.
      successor = await open();
      assert.equal(successor.shared, false);
      assert.notEqual(successor.token, owner.token);
      assert.ok(receiptDenials > 8);
      assert.equal(fs.existsSync(oldReceipt), true);
      assert.equal(pending(), 1);
      // A near-match is not revocation proof, and the still-live descriptor
      // (the same explicit file in explicit mode) must prevent its sweeping.
      const live = readJson(sessionFile ?? defaultSessionFile(options, successor));
      liveReceipt = revocationFile(options, live.token, sessionFile);
      fs.writeFileSync(liveReceipt, JSON.stringify({ pid: live.pid + 1, token: live.token, descriptorId: live.id,
        hostKey: live.hostKey, workspaceRoot: live.workspaceRoot, revokedAt: Date.now() }));
      restored = true;
      if (crossProcess) {
        const script = `
          const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
          ${sameDirectory}
          ${sameDirectoryEntry}
          const oldReceipt = ${JSON.stringify(oldReceipt)}, lock = ${JSON.stringify(lock)};
          const unlink = fs.unlinkSync;
          let swept = 0;
          fs.unlinkSync = file => {
            if (sameDirectoryEntry(file, oldReceipt)) { swept++; assert.ok(fs.existsSync(lock)); }
            return unlink(file);
          };
          require(${JSON.stringify(entry)}).connectOrStart({ ...${JSON.stringify(client)}, signal: AbortSignal.timeout(5000) })
            .then(async attached => {
              assert.deepEqual([attached.shared, attached.token], [true, ${JSON.stringify(successor.token)}]);
              assert.equal(fs.existsSync(oldReceipt), false);
              assert.equal(swept, 1);
              await attached.close();
            }).catch(error => { console.error(error); process.exitCode = 1; });
        `;
        const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "inherit"] });
        t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
        assert.deepEqual(await once(child, "exit"), [0, null]);
        assert.equal(fs.existsSync(oldReceipt), false);
        assert.equal(pending(), 1, "only the original process can free its memory");
      }
      const attached = await open();
      assert.deepEqual([attached.shared, attached.token], [true, successor.token]);
      assert.equal(fs.existsSync(oldReceipt), false);
      assert.equal(fs.existsSync(liveReceipt), true);
      assert.equal(pending(), 0);
      await attached.close();
    } finally {
      denyDescriptor = false;
      restored = true;
      if (liveReceipt) fs.rmSync(liveReceipt, { force: true });
      await Promise.all([owner.close(), successor?.close()]);
    }
  });
}

test("permanently denied withdrawal does not keep a renderer process alive", { timeout: 10_000 }, async t => {
  const { options } = sharedRuntimeFixture(t);
  const script = `
    const fs = require('node:fs'), path = require('node:path');
    ${sameDirectory}
    ${sameDirectoryEntry}
    const options = ${JSON.stringify(options)};
    require(${JSON.stringify(require.resolve("../cep/local/index.cjs"))}).connectOrStart(options).then(async owner => {
      const unlink = fs.unlinkSync;
      const handles = [], schedule = setTimeout;
      global.setTimeout = (callback, ...args) => {
        const timer = schedule(callback, ...args);
        if (callback.name === 'retryWithdrawal') handles.push(timer);
        return timer;
      };
      let denials = 0;
      fs.unlinkSync = (target, ...args) => {
        if (sameDirectoryEntry(target, path.join(options.runtimeRoot, 'runtime-session-'), (name, prefix) => name.startsWith(prefix) && name.endsWith('.json'))) {
          denials++;
          throw Object.assign(new Error('ACL'), { code: 'EPERM' });
        }
        return unlink(target, ...args);
      };
      await owner.close();
      process.once('beforeExit', () => {
        if (!denials || !handles.length || handles.some(timer => timer.hasRef())) process.exitCode = 2;
      });
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "inherit"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  const [file] = descriptorFiles(options);
  assert.equal(readJson(file).state, "draining", "ACL denial left a recoverable dead-PID record");
  assert.equal(fs.existsSync(hostLock(options)), false);
});

let adapterSource, legacySource;
function adapterFixture({ connectOrStart, fetch, shortcuts = [], virtualTimers = false }) {
  if (!adapterSource) {
    const ts = require("../cep/frontend/node_modules/typescript");
    const compile = file => ts.transpileModule(fs.readFileSync(path.resolve(__dirname, "../cep/frontend/src", file), "utf8"), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    } }).outputText;
    adapterSource = compile("adapter.ts");
    legacySource = compile("legacy-runtime.ts");
  }
  const callbacks = [], timers = [], selectionUpdates = [], flushes = [];
  let clockOffset = 0, timerId = 0, seq = 0;
  const scheduled = new Map();
  const window = Object.assign(new EventTarget(), {
    setTimeout(callback, delay) {
      timers.push(delay);
      if (!virtualTimers) return setTimeout(callback, delay);
      scheduled.set(++timerId, { at: clockOffset + delay, callback });
      return timerId;
    },
    clearTimeout(id) { if (virtualTimers) scheduled.delete(id); else clearTimeout(id); },
    __adobe_cep__: {
      getSystemPath: () => __dirname,
      evalScript(script, complete) { callbacks.push({ script, complete }); },
    },
    cep_node: { require(name) {
      if (name.endsWith("index.cjs")) return { connectOrStart };
      if (name.endsWith("jobs.cjs")) return { createMedia() { assert.fail("adapter must pass media as a lazy factory"); } };
      if (name === "fs") return { existsSync: name => name.endsWith("AeLocalizerQuickEffects.exe") };
      return require(name);
    } },
  });
  const exports = {}, legacy = {};
  vm.runInNewContext(legacySource, { exports: legacy, URL, console }, { filename: "legacy-runtime.ts" });
  vm.runInNewContext(adapterSource, { exports, window, fetch, AbortController, TextEncoder, console, Error, require(name) {
    if (name === "./mock") return {};
    if (name === "./legacy-runtime") return legacy;
    if (name === "./panel-sync") return {
      acceptSelection(update) { selectionUpdates.push(update); },
      nextSampleSequence: () => ++seq,
      monotonicWallTime: () => virtualTimers ? clockOffset : performance.now(),
      async flushSharedUiState(final) { flushes.push(final); return true; },
    };
    if (name === "./quick-effects-transport") return { startEffectShortcut(_node, _exe, _root, _profile, pid) {
      shortcuts.push(["start", pid]);
      return { stop() { shortcuts.push(["stop", pid]); }, summon() { shortcuts.push(["summon", pid]); } };
    } };
    throw new Error("Unexpected adapter import: " + name);
  } }, { filename: "adapter.ts" });
  return { adapter: exports.adapter, callbacks, timers, selectionUpdates, flushes,
    advanceClock(ms) {
      clockOffset += ms;
      for (const [id, timer] of scheduled) if (timer.at <= clockOffset) { scheduled.delete(id); timer.callback(); }
    }, hide: () => window.dispatchEvent(new Event("pagehide")) };
}

const cepHost = { appId: "AEFT", build: "25.6.0.101", version: "25.6.0" };
const okResponse = data => Response.json({ ok: true, data });
const fakeRuntime = (token, shared = false) => ({ baseUrl: `http://127.0.0.1:12345/v1`, token, shared, hostPid: 42, close() {} });

test("adapter reconnects once and never replays a non-idempotent POST, but replays GETs and explicitly guarded writes", async () => {
  for (const scenario of ["jobs", "guarded"]) {
    const old = fakeRuntime("old"), replacement = fakeRuntime("new", true), shortcuts = [], calls = [];
    const original = new TypeError("connection reset after sending body");
    let starts = 0;
    const { adapter, hide, flushes } = adapterFixture({ shortcuts, async connectOrStart(options) {
      assert.equal(options.signal.aborted, false);
      assert.equal(typeof options.media, "function");
      return starts++ === 0 ? old : replacement;
    }, async fetch(url, request) {
      const route = url.split("/v1")[1];
      const owner = request.headers.Authorization.slice(7);
      calls.push([owner, request.method ?? "GET", route]);
      if (route === "/capabilities") return okResponse({ version: 1 });
      if (owner === "old") throw original;
      return okResponse({ accepted: true });
    } });
    await adapter.connect(cepHost);
    if (scenario === "jobs") {
      await Promise.all([
        assert.rejects(adapter.request("/jobs", "POST", { kind: "sceneDetection" }), error => {
          assert.equal(error.code, "operation_unconfirmed");
          assert.equal(error.outcomeUnknown, true);
          assert.equal(error.cause, original);
          assert.match(error.message, /待确认.*connection reset/);
          return true;
        }),
        adapter.request("/jobs").then(value => assert.deepEqual(value, { accepted: true })),
      ]);
      assert.equal(calls.filter(([, method, route]) => method === "POST" && route === "/jobs").length, 1);
    } else {
      assert.deepEqual(await adapter.request("/workspace/ui-state", "POST", {
        appearancePatch: { theme: "rose" }, baseVersions: { appearance: 2 },
      }, { retryable: true }), { accepted: true });
      assert.deepEqual(calls.filter(([, method]) => method === "POST").map(([owner]) => owner), ["old", "new"]);
    }
    assert.equal(starts, 2);
    assert.equal(calls.filter(([, , route]) => route === "/health").length, 2);
    adapter.summonQuickEffects(); hide();
    assert.deepEqual(flushes, [true]);
    assert.deepEqual(shortcuts, [["start", 42], ["stop", 42]]);
  }
});

test("adapter keeps the current runtime on healthy or busy probes and never reconnects after HTTP headers", async () => {
  let starts = 0, probes = 0;
  const network = new TypeError("single network failure"), brokenBody = new TypeError("response body interrupted");
  const invalid = new Error("invalid request setup");
  const { adapter } = adapterFixture({ async connectOrStart() { starts++; return fakeRuntime("owner"); }, async fetch(url) {
    if (url.endsWith("/capabilities")) return okResponse({ version: 1 });
    if (url.endsWith("/health")) return ++probes === 1 ? okResponse({ version: 1, draining: false }) : new Response(null, { status: 429 });
    if (url.endsWith("/jobs")) throw network;
    if (url.endsWith("/invalid")) throw invalid;
    if (url.endsWith("/broken-success")) return { ok: true, status: 200, json: async () => { throw brokenBody; } };
    if (url.endsWith("/broken-error")) return { ok: false, status: 503, json: async () => { throw brokenBody; } };
    return Response.json({ ok: false, error: { code: "workspace_busy", message: "busy" } }, { status: 409 });
  } });
  await adapter.connect(cepHost);
  await assert.rejects(adapter.jobs(), error => error === network);
  await assert.rejects(adapter.jobs(), error => error === network);
  await assert.rejects(adapter.request("/invalid"), error => error === invalid);
  await assert.rejects(adapter.request("/broken-success"), error => error === brokenBody);
  await assert.rejects(adapter.request("/broken-error"), { status: 503, cause: brokenBody });
  await assert.rejects(adapter.request("/workspace/ui-state"), { status: 409, code: "workspace_busy", message: "busy" });
  assert.equal(probes, 2);
  assert.equal(starts, 1);
});

test("adapter marks header loss and truncated 2xx writes unknown even when the dedicated probe is healthy", async () => {
  const headerLoss = new TypeError("connection closed before headers"), bodyLoss = new TypeError("truncated response body");
  const owner = { ...fakeRuntime("owner"), healthUrl: "http://127.0.0.1:12346/v1/health" };
  let starts = 0, probes = 0;
  const writes = [];
  const { adapter } = adapterFixture({ async connectOrStart() { starts++; return owner; }, async fetch(url, req) {
    if (url === owner.healthUrl) {
      probes++;
      assert.equal(req.headers.Authorization, "Bearer owner");
      return okResponse({ version: 1, draining: false });
    }
    assert.notEqual(url, owner.baseUrl + "/health");
    if (url.endsWith("/capabilities")) return okResponse({ version: 1 });
    assert.equal(req.method, "POST");
    writes.push(url);
    if (url.endsWith("/lost")) throw headerLoss;
    if (url.endsWith("/truncated")) return { ok: true, status: 200, json: async () => { throw bodyLoss; } };
    return Response.json({ ok: false, committed: false, error: { code: "timer_lease_stale", message: "stale" }, data: { cursor: 4 } }, { status: 409 });
  } });
  await adapter.connect(cepHost);
  for (const [route, cause, status] of [["/lost", headerLoss], ["/truncated", bodyLoss, 200]]) {
    await assert.rejects(adapter.request(route, "POST", {}), error => {
      assert.equal(error.code, "operation_unconfirmed");
      assert.equal(error.outcomeUnknown, true);
      assert.equal(error.status, status);
      assert.equal(error.cause, cause);
      assert.match(error.message, /先核对/);
      return true;
    });
  }
  await assert.rejects(adapter.request("/workspace/timer-checkpoint", "POST", {}), error => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "timer_lease_stale");
    assert.equal(error.outcomeUnknown, undefined);
    assert.deepEqual(error.data, { cursor: 4 });
    return true;
  });
  assert.equal(probes, 1);
  assert.equal(starts, 1);
  assert.equal(writes.length, 3);
});

test("adapter marks complete and truncated unmarked HTTP errors unknown but keeps proven rejections ordinary", async () => {
  const calls = [], stopped = new TypeError("response stream reset");
  let starts = 0;
  const { adapter } = adapterFixture({ async connectOrStart() { starts++; return fakeRuntime("owner"); }, async fetch(url, req) {
    const route = url.split("/v1")[1];
    if (route === "/capabilities") return okResponse({ version: 1 });
    calls.push([req.method, route]);
    if (route === "/truncated-500" || route === "/truncated-404") {
      let pulls = 0;
      const body = new ReadableStream({ pull(controller) {
        if (++pulls === 1) controller.enqueue(new TextEncoder().encode('{"ok":false,"error":'));
        else controller.error(stopped);
      } });
      return new Response(body, { status: route === "/truncated-404" ? 404 : 500 });
    }
    const [status, code] = route === "/commit-500" ? [500, "internal_error"] : route === "/unmarked-404" ? [404, "not_found"] : route === "/draining" ?
      [503, "service_draining"] : [400, "bad_input"];
    if (route === "/truncated-rejection") return { ok: false, status: 409, headers: new Headers({ "X-AeLoc-Committed": "false" }),
      json: async () => { throw stopped; } };
    if (route === "/truncated-conflict") return { ok: false, status: 409, json: async () => { throw stopped; } };
    if (route === "/partial-conflict") return Response.json({ ok: false, committed: "partial", data: { writtenPaths: ["first"], failedPath: "second" },
      error: { code: "copy_failed", message: "original copy failure" } }, { status: 409, headers: { "X-AeLoc-Committed": "false" } });
    return Response.json({ ok: false, ...(route === "/invalid" ? { committed: false } : {}),
      error: { code, message: `original ${code}` } }, { status });
  } });
  await adapter.connect(cepHost);
  await assert.rejects(adapter.request("/commit-500", "POST", {}), error => {
    assert.equal(error.status, 500);
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.cause.code, "internal_error");
    assert.match(error.message, /操作结果待确认.*original internal_error/);
    return true;
  });
  await assert.rejects(adapter.request("/truncated-500", "POST", {}), error => {
    assert.equal(error.status, 500);
    assert.equal(error.outcomeUnknown, true);
    assert.equal(error.cause, stopped);
    assert.match(error.message, /操作结果待确认.*response stream reset/);
    return true;
  });
  for (const [route, status, code] of [["/draining", 503, "service_draining"], ["/unmarked-404", 404, "not_found"]]) {
    await assert.rejects(adapter.request(route, "POST", {}), error => {
      assert.deepEqual([error.status, error.cause.code, error.outcomeUnknown], [status, code, true]);
      assert.equal(error.cause.message, `original ${code}`);
      return true;
    });
  }
  await assert.rejects(adapter.request("/truncated-404", "POST", {}), { status: 404, outcomeUnknown: true, cause: stopped });
  await assert.rejects(adapter.request("/invalid", "POST", {}), { status: 400, code: "bad_input", committed: false });
  await assert.rejects(adapter.request("/unmarked-400", "POST", {}), { status: 400, outcomeUnknown: true });
  await assert.rejects(adapter.request("/truncated-conflict", "POST", {}), { status: 409, outcomeUnknown: true, cause: stopped });
  await assert.rejects(adapter.request("/truncated-rejection", "POST", {}), error => {
    assert.deepEqual([error.status, error.committed, error.outcomeUnknown, error.cause], [409, false, undefined, stopped]);
    return true;
  });
  await assert.rejects(adapter.request("/partial-conflict", "POST", {}), {
    status: 409, committed: "partial", outcomeUnknown: true, data: { writtenPaths: ["first"], failedPath: "second" },
  });
  assert.deepEqual(calls, ["/commit-500", "/truncated-500", "/draining", "/unmarked-404", "/truncated-404", "/invalid",
    "/unmarked-400", "/truncated-conflict", "/truncated-rejection", "/partial-conflict"].map(route => ["POST", route]));
  assert.equal(starts, 1);
});

test("real adapter distinguishes explicit server rejections from first and later copy failures with residual files", async t => {
  const { open, options } = sharedRuntimeFixture(t);
  const mediaRoot = path.join(options.cepRoot, "media");
  const source = path.join(mediaRoot, "jobs", "demo", "layer-1");
  const directory = path.join(options.cepRoot, "export");
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(directory);
  const paths = [path.join(source, "first.mp4"), path.join(source, "second.mp4")];
  paths.forEach(file => fs.writeFileSync(file, path.basename(file)));
  const runtime = await open({ media: { dataRoot: mediaRoot }, copyExecutor: executeCopyBatch });
  const route = "/workspace/export";
  const { openSync, writeSync } = fs;
  const exclusiveWrite = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
  let failFile, failFd, failedWrites = 0;
  const copied = t.mock.fn();
  t.mock.method(fs, "openSync", (target, flags, ...args) => {
    const fd = openSync(target, flags, ...args);
    if (flags === exclusiveWrite && sameDirectory(path.dirname(target), directory)) {
      copied();
      if (failFile && sameDirectoryEntry(target, path.join(directory, failFile))) failFd = fd;
    }
    return fd;
  });
  t.mock.method(fs, "writeSync", (fd, ...args) => {
    if (fd !== failFd) return writeSync(fd, ...args);
    failFd = undefined;
    failedWrites++;
    writeSync(fd, "incomplete");
    throw Object.assign(new Error("disk failure"), { code: "EIO" });
  });
  const invalidRequest = { directory, paths, sequences: [paths[1]] };
  const refused = await localRequest(runtime, route, { method: "POST", body: JSON.stringify(invalidRequest) });
  assert.equal(refused.status, 400);
  assert.equal(refused.headers.get("x-aeloc-committed"), "false");
  const { error, committed } = await refused.json();
  assert.deepEqual([error.code, committed, copied.mock.callCount(), fs.readdirSync(directory)], ["invalid_sequence", false, 0, []]);
  const requests = [];
  const { adapter } = adapterFixture({ async connectOrStart() { return runtime; }, async fetch(url, req) {
    const response = await fetch(url, req);
    if (req.method === "POST") requests.push([url, response.headers.get("x-aeloc-committed")]);
    return response;
  } });
  await adapter.connect(cepHost);
  for (const [endpoint, body, status, code] of [
    ["/missing-route", {}, 404, "not_found"], ["/library/update", {}, 404, "asset_missing"],
    ["/tutorials/update", { addNote: {} }, 400, "tutorial_note_invalid"], [route, invalidRequest, 400, "invalid_sequence"],
    ["/workspace/timer-checkpoint", {}, 409, "workspace_epoch_mismatch"],
    ["/localization/dictionary", { action: "save", key: "Blur", zh: "模糊" }, 503, "localization_unavailable"],
  ]) {
    await assert.rejects(adapter.request(endpoint, "POST", body), failure => {
      assert.deepEqual([failure.status, failure.code, failure.committed, failure.outcomeUnknown], [status, code, false, undefined]);
      return true;
    });
    assert.deepEqual(requests.pop(), [runtime.baseUrl + endpoint, "false"]);
  }
  const target = fs.realpathSync(directory);
  for (const [index, committed] of [[0, "unknown"], [1, "partial"]]) {
    failFile = path.basename(paths[index]);
    await assert.rejects(adapter.request(route, "POST", { directory, paths }), failure => {
      assert.deepEqual([failure.status, failure.code, failure.committed, failure.outcomeUnknown], [500, "operation_unconfirmed", committed, true]);
      assert.equal(failure.cause.code, "export_write_failed");
      assert.equal(failure.data.reason, "EIO");
      assert.deepEqual(failure.data.writtenPaths, paths.slice(0, index).map(file => path.join(target, path.basename(file))));
      assert.equal(failure.data.failedPath, path.join(target, failFile));
      assert.equal(fs.readFileSync(failure.data.failedPath, "utf8"), "incomplete");
      assert.deepEqual(failure.data, failure.cause.data);
      return true;
    });
    fs.unlinkSync(path.join(target, failFile)); // The caller decides whether to clean up.
  }
  failFile = undefined;
  assert.deepEqual(fs.readdirSync(directory), ["first.mp4"]);
  assert.deepEqual([copied.mock.callCount(), failedWrites], [3, 2]);
  assert.deepEqual(requests, [[runtime.baseUrl + route, "unknown"], [runtime.baseUrl + route, "partial"]], "uncertain POSTs are never replayed");

  const result = await adapter.request(route, "POST", { directory, paths: [paths[0], paths[0]] });
  assert.deepEqual(result.paths, [path.join(target, "first-2.mp4"), path.join(target, "first-3.mp4")]);
});

async function sequenceExportAdapterCase(t, publishDirectory) {
  const { open, options } = sharedRuntimeFixture(t);
  const mediaRoot = path.join(options.cepRoot, "media"), source = path.join(mediaRoot, "jobs", "demo", "layer-1");
  const directory = path.join(options.cepRoot, "export"), alpha = path.join(source, "alpha");
  fs.mkdirSync(directory);
  fs.mkdirSync(alpha, { recursive: true });
  const clip = path.join(source, "first.mp4"), frames = [1, 2].map(i => path.join(alpha, `frame-0000000${i}.png`));
  for (const file of [clip, ...frames]) fs.writeFileSync(file, path.basename(file));
  const copyExecutor = !publishDirectory && process.platform === "win32" ? batch => {
    // Exercise the other worker branch on Windows, leaving HTTP and the
    // adapter real. On POSIX the test uses the actual worker instead.
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...descriptor, value: "linux" });
    try { return executeCopyBatch(batch); }
    finally { Object.defineProperty(process, "platform", descriptor); }
  } : undefined;
  const runtime = await open({ media: { dataRoot: mediaRoot }, copyExecutor });
  const { adapter } = adapterFixture({ async connectOrStart() { return runtime; }, fetch });
  await adapter.connect(cepHost);
  const route = "/workspace/export", output = fs.realpathSync(directory);
  if (publishDirectory) {
    const result = await adapter.request(route, "POST", { directory, paths: [clip, clip, frames[0]], sequences: [frames[0]] });
    assert.deepEqual(result.paths, [path.join(output, "first.mp4"), path.join(output, "first-2.mp4"),
      path.join(output, "alpha-layer-1", path.basename(frames[0]))]);
    assert.deepEqual(fs.readdirSync(path.dirname(result.paths[2])).sort(), frames.map(file => path.basename(file)));
  } else {
    await assert.rejects(adapter.request(route, "POST", { directory, paths: [clip, frames[0]], sequences: [frames[0]] }), {
      status: 500, code: "export_write_failed", committed: false,
      data: { writtenPaths: [], createdDirectories: [], failedDirectory: path.join(output, "alpha-layer-1"),
        failedPath: path.join(output, "alpha-layer-1", path.basename(frames[0])), reason: "export_directory_publish_unsupported" },
    });
    assert.deepEqual(fs.readdirSync(output), []);
    const { paths: [saved] } = await adapter.request(route, "POST", { directory, paths: [clip] });
    assert.equal(saved, path.join(output, path.basename(clip)));
    assert.equal(fs.readFileSync(saved, "utf8"), path.basename(clip));
  }
  assert.equal(fs.existsSync(options.dataRoot), false);
}

test("Windows adapter publishes a mixed export with a new sequence directory", { skip: process.platform !== "win32" },
  t => sequenceExportAdapterCase(t, true));
test("non-Windows adapter refuses a new sequence directory without side effects and copies into an existing directory",
  t => sequenceExportAdapterCase(t, false));

test("adapter preserves original and reconnect errors and retires the owner shortcut on failure or pagehide", async () => {
  for (const scenario of ["reconnect failed", "pagehide"]) {
    const original = new TypeError("request transport broke"), reason = new Error(scenario);
    const queued = deferred(), shortcuts = [];
    let starts = 0, posts = 0;
    const { adapter, hide } = adapterFixture({ shortcuts, async connectOrStart({ signal }) {
      if (++starts === 1) return fakeRuntime("owner");
      if (scenario === "reconnect failed") throw reason;
      queued.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(reason), { once: true }));
    }, async fetch(url, request) {
      if (url.endsWith("/capabilities")) return okResponse({ version: 1 });
      if (request.method === "POST") posts++;
      throw original;
    } });
    await adapter.connect(cepHost);
    const pending = assert.rejects(adapter.request("/jobs", "POST", {}), error => {
      assert.equal(error.cause, original); assert.equal(error.reconnectError, reason);
      assert.equal(error.outcomeUnknown, true);
      assert.match(error.message, /request transport broke.*重连失败/);
      return true;
    });
    if (scenario === "pagehide") {
      await queued.promise;
      hide();
      await assert.rejects(adapter.jobs(), { code: "aborted" });
    }
    await pending;
    adapter.summonQuickEffects();
    hide();
    assert.equal(starts, 2);
    assert.equal(posts, 1);
    assert.deepEqual(shortcuts, [["start", 42], ["stop", 42]]);
  }
});

test("mock panels share effect references, UI receipts and the fenced timer authority", async () => {
  const ts = require("../cep/frontend/node_modules/typescript");
  const source = fs.readFileSync(path.join(__dirname, "../cep/frontend/src/mock.ts"), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const storage = new Map();
  let seq = 0, services = 0;
  function panel() {
    const exports = {}, panelInstanceId = "panel-" + ++services;
    const requireMock = name => name === "./panel-sync" ? { panelInstanceId, monotonicWallTime: Date.now,
      nextSampleSequence: () => ++seq, acceptSelection() {} } : { default: name };
    const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
    new Function("exports", "require", "localStorage", "navigator", "window", code)(
      exports, requireMock, localStorage, {}, { location: { search: "" } });
    return exports.createMockAdapter();
  }
  const a = panel(), b = panel();
  const [oldEffect] = (await a.selection("layer", false)).effects;
  const pick = (panel, body) => panel.request("/localization/effects", "POST", body);
  await pick(a, { action: "open" });
  await pick(a, { action: "add", id: "CC Jaws" });
  const lean = await a.selection("layer", false);
  const jaws = lean.effects.find(row => row.matchName === "CC Jaws");
  assert.ok(jaws);
  assert.deepEqual(await b.locateEffect(jaws), { selected: true });
  const rich = await b.selection("layer", true);
  const [effect] = rich.effects;
  assert.equal(rich.selectionToken, lean.selectionToken);
  assert.deepEqual(rich.effects.map(row => row.refId), lean.effects.map(row => row.refId));
  assert.deepEqual(await a.locateEffect(jaws), { selected: true });
  const parameter = effect.parameters[0];
  assert.deepEqual(await a.locateEffect({ ...effect, parameterPath: parameter.path, parameterMatchName: parameter.matchName }), { selected: true });
  await assert.rejects(b.locateEffect({ ...effect, refId: undefined }), { code: "stale_selection" });
  await assert.rejects(b.locateEffect({ ...effect, name: " " }), { code: "stale_selection" });
  await assert.rejects(a.locateEffect(oldEffect), { code: "stale_selection" });
  await pick(b, { action: "open" });
  await pick(b, { action: "remove", index: jaws.index - 1 });
  assert.ok(!(await a.selection("layer")).effects.some(row => row.matchName === "CC Jaws"));
  await assert.rejects(a.locateEffect(jaws), { code: "stale_selection" });
  await assert.rejects(a.host("applyExpression", { preset: "loop" }), { code: "stale_selection" });
  const ui = (panel, body) => panel.request("/workspace/ui-state", body ? "POST" : "GET", body);
  const initial = await ui(a);
  const expectedWorkspaceEpoch = initial.workspaceEpoch;
  const future = { expectedWorkspaceEpoch, requestId: "future", appearance: { theme: "future" }, baseVersions: { appearance: 29 } };
  const rejected = await ui(a, future);
  assert.deepEqual(rejected.rejectedFields, ["appearance"]);
  const first = { expectedWorkspaceEpoch, requestId: "a", appearance: { theme: "ice" }, baseVersions: { appearance: 0 },
    baseCommitTokens: { appearance: initial.fieldCommitTokens.appearance } };
  const applied = await ui(a, first);
  const sibling = await ui(b, { ...first, requestId: "b" });
  assert.deepEqual([sibling.requestId, sibling.replayed, sibling.appliedFields, sibling.rejectedFields], ["b", undefined, [], ["appearance"]]);
  assert.deepEqual(await ui(b, future), { ...rejected, replayed: true });
  assert.deepEqual(await ui(b, first), { ...applied, replayed: true });
  await ui(a, { ...first, requestId: "\uFFFD" });
  const beforeLookup = [...storage];
  const { requestId, replayed, appearance, detachedPages, clockPrefs, projectTime, workspaceEpoch, ...stamps } = applied;
  assert.deepEqual(await b.request("/workspace/ui-state?receipt=a"), { ...await ui(b),
    receiptLookup: { requestId, status: "found", receipt: stamps } });
  assert.deepEqual((await b.request("/workspace/ui-state?receipt=unknown")).receiptLookup,
    { requestId: "unknown", status: "missing" });
  assert.equal((await b.request("/workspace/ui-state?%72eceipt=%EF%BF%BD")).receiptLookup.status, "found");
  for (const query of ["", "?receipt=a", "receipt=", "receipt=a&receipt=b", "receipt=a&", "receipt=%FF", "receipt=%E0%A4%A", "receipt=%ED%A0%80"]) {
    await assert.rejects(b.request(`/workspace/ui-state?${query}`), { code: "invalid_query", status: 400, committed: false });
  }
  assert.deepEqual([...storage], beforeLookup);
  const timer = (panel, route, body) => panel.request("/workspace/timer-" + route, "POST", body);
  const lease = await timer(a, "lease", { clientId: "a", priority: 1 });
  const takeover = await timer(b, "lease", { clientId: "b", priority: 2 });
  assert.equal(takeover.epoch, lease.epoch + 1);
  const checkpoint = { expectedWorkspaceEpoch, clientId: "a", epoch: lease.epoch, expectedCursor: lease.cursor, nextCursor: lease.cursor + 1,
    expectedProjectTimeCommitToken: lease.projectTimeCommitToken, projectTime: {} };
  await assert.rejects(timer(a, "checkpoint", checkpoint), { code: "timer_lease_stale", status: 409, data: takeover });
  assert.equal((await timer(b, "checkpoint", { ...checkpoint, clientId: "b", epoch: takeover.epoch })).cursor, takeover.cursor + 1);
  const oldPause = { expectedWorkspaceEpoch, commandId: "pause", action: "pause" };
  const pause = await timer(a, "control", oldPause);
  const reset = await timer(b, "control", { expectedWorkspaceEpoch, commandId: "reset", action: "reset" });
  assert.equal(reset.paused, true);
  assert.deepEqual(reset.controlAck, ["pause", "reset"]);
  assert.deepEqual(await timer(b, "control", { ...oldPause, action: "resume" }), { ...reset, commandId: pause.commandId });
  assert.deepEqual((await ui(a, { expectedWorkspaceEpoch, projectTime: null })).rejectedFields, ["projectTime"]);
  assert.notEqual((await ui(b)).fieldCommitTokens.projectTime, initial.fieldCommitTokens.projectTime);
  const command = (clientCommandSeq, action) => ({ commandId: `cmd-${clientCommandSeq}`, clientId: "A", clientCommandSeq, action, expectedWorkspaceEpoch });
  const staged = await timer(a, "control", command(2, "resume"));
  assert.deepEqual([staged.status, staged.cursor, staged.paused, staged.controlAck], ["staged", reset.cursor, true, reset.controlAck]);
  const progress = await timer(a, "lease", { clientId: "A" });
  assert.ok(progress.commandStreamEpoch);
  assert.deepEqual([progress.commandStreamEpoch, progress.nextExpectedSeq, progress.stagedSeqs], [staged.commandStreamEpoch, 1, [2]]);
  const drained = await timer(b, "control", command(1, "pause"));
  assert.deepEqual([drained.status, drained.cursor, drained.paused, drained.controlAck.slice(-2)], ["applied", reset.cursor + 2, false, ["cmd-1", "cmd-2"]]);
  assert.deepEqual(await timer(a, "control", command(2, "resume")), { ...drained, commandId: "cmd-2" });
  assert.deepEqual([drained.nextExpectedSeq, drained.stagedSeqs], [3, []]);
  const gap = { ...command(4, "pause"), commandStreamEpoch: progress.commandStreamEpoch };
  assert.equal((await timer(a, "control", gap)).status, "staged");
  const stream = await timer(a, "lease", { clientId: "A", expectedWorkspaceEpoch,
    resetCommandStream: true, commandStreamEpoch: progress.commandStreamEpoch });
  assert.notEqual(stream.commandStreamEpoch, progress.commandStreamEpoch);
  assert.deepEqual([stream.nextExpectedSeq, stream.stagedSeqs], [1, []]);
  await assert.rejects(timer(b, "control", gap), { status: 409, code: "timer_command_stream_mismatch", data: stream });
  await assert.rejects(timer(b, "control", { ...gap, commandStreamEpoch: stream.commandStreamEpoch, clientCommandSeq: 1 }),
    { status: 409, code: "receipt_expired", data: stream });

  const rejectedEventuallyValid = { ...future, requestId: "yet-future", expectedWorkspaceEpoch, baseVersions: { appearance: 65 } };
  assert.deepEqual((await ui(a, rejectedEventuallyValid)).rejectedFields, ["appearance"]);
  for (let i = 1; i <= 64; i++) {
    const base = await ui(b);
    await ui(b, { requestId: `new-${i}`, appearance: { theme: `new-${i}` }, expectedWorkspaceEpoch,
      baseVersions: base.fieldVersions, baseCommitTokens: base.fieldCommitTokens });
    await timer(b, "control", { commandId: `resume-${i}`, action: "resume", expectedWorkspaceEpoch });
  }
  const current = await ui(a);
  assert.equal(current.fieldVersions.appearance, 65);
  await assert.rejects(ui(a, first), { status: 409, code: "receipt_expired", data: current });
  await assert.rejects(ui(a, rejectedEventuallyValid), { status: 409, code: "receipt_expired", data: current });
  await assert.rejects(timer(a, "control", oldPause), error => {
    assert.deepEqual([error.status, error.code, error.data.paused], [409, "receipt_expired", false]);
    return true;
  });
  const authority = await timer(b, "lease", { clientId: "b", priority: 2 });
  const write = { ...checkpoint, clientId: "b", epoch: authority.epoch, expectedCursor: authority.cursor, nextCursor: authority.cursor + 1,
    expectedProjectTimeCommitToken: authority.projectTimeCommitToken };
  const snapshot = [...storage];
  await assert.rejects(ui(b, { ...first, expectedWorkspaceEpoch: "foreign", baseVersions: current.fieldVersions }),
    { status: 409, code: "workspace_epoch_mismatch", data: current });
  await assert.rejects(timer(b, "checkpoint", { ...write, expectedWorkspaceEpoch: "foreign" }),
    { status: 409, code: "workspace_epoch_mismatch", data: authority });
  await assert.rejects(timer(b, "control", { ...command(2, "resume"), expectedWorkspaceEpoch: "foreign" }),
    { status: 409, code: "workspace_epoch_mismatch", data: { ...authority, commandStreamEpoch: stream.commandStreamEpoch } });
  await assert.rejects(ui(b, { ...first, expectedWorkspaceEpoch: undefined }),
    { status: 409, code: "workspace_epoch_mismatch", committed: false, data: current });
  await assert.rejects(timer(b, "checkpoint", { ...write, expectedWorkspaceEpoch: undefined }),
    { status: 409, code: "workspace_epoch_mismatch", committed: false, data: authority });
  await assert.rejects(timer(b, "control", { ...oldPause, expectedWorkspaceEpoch: undefined }),
    { status: 409, code: "workspace_epoch_mismatch", committed: false, data: authority });
  for (const route of ["checkpoint", "control"]) {
    await assert.rejects(timer(b, route), { status: 409, code: "workspace_epoch_mismatch", committed: false });
  }
  await assert.rejects(timer(b, "checkpoint", { ...write, expectedWorkspaceEpoch, nextCursor: Number.MAX_SAFE_INTEGER - 1 }),
    { status: 400, code: "invalid_timer_cursor" });
  assert.deepEqual([...storage], snapshot);

  const key = [...storage.keys()].find(key => key.endsWith("workspace-ui-state-v2"));
  const backup = storage.get(key);
  const prior = JSON.parse(backup);
  const cursor = Number.MAX_SAFE_INTEGER - 1000;
  const ledger = { timer: { cursor, paused: true, sessionSeconds: 42 }, daily: { elapsed: 22 }, projects: { log: { total: 74 } } };
  prior.ui.projectTime = ledger;
  Object.assign(prior.timer, { cursor, paused: true, expiresAt: Date.now() + 5000 });
  storage.set(key, JSON.stringify(prior));
  const rotated = await timer(a, "checkpoint", { ...write, expectedWorkspaceEpoch, expectedCursor: cursor, nextCursor: cursor + 1 });
  assert.deepEqual([rotated.epoch, rotated.cursor, rotated.paused, rotated.cursorRotated], [authority.epoch + 1, 0, true, true]);
  assert.deepEqual(rotated.projectTime, { ...ledger, timer: { ...ledger.timer, cursor: 0 } });
  storage.set(key, backup);
  const restored = await ui(b);
  assert.notEqual(restored.workspaceEpoch, expectedWorkspaceEpoch);
  assert.deepEqual(restored, { ...current, workspaceEpoch: restored.workspaceEpoch });
  storage.clear();
  const cleared = await ui(a);
  storage.clear();
  const fresh = await ui(a);
  assert.notEqual(fresh.workspaceEpoch, cleared.workspaceEpoch);
  const paint = async (panel, theme) => {
    const base = await ui(panel);
    return ui(panel, { expectedWorkspaceEpoch: fresh.workspaceEpoch, appearance: { theme },
      baseVersions: base.fieldVersions, baseCommitTokens: base.fieldCommitTokens });
  };
  await paint(a, "base");
  const wholeBackup = [...storage];
  await paint(a, "old-2");
  const old = await paint(a, "old-3");
  storage.clear();
  for (const entry of wholeBackup) storage.set(...entry);
  await paint(b, "new-2");
  const latest = await paint(b, "new-3");
  assert.deepEqual([latest.workspaceEpoch, latest.fieldVersions], [old.workspaceEpoch, old.fieldVersions]);
  assert.notEqual(latest.fieldCommitTokens.appearance, old.fieldCommitTokens.appearance);
  const cas = await ui(a, { expectedWorkspaceEpoch: old.workspaceEpoch, appearance: { theme: "stale" },
    baseVersions: { appearance: 3 }, baseCommitTokens: { appearance: old.fieldCommitTokens.appearance } });
  const legacy = await ui(a, { expectedWorkspaceEpoch: old.workspaceEpoch, appearance: { theme: "stale" }, baseVersions: { appearance: 3 } });
  assert.deepEqual([cas.rejectedFields, legacy.rejectedFields, (await ui(b)).appearance], [["appearance"], ["appearance"], { theme: "new-3" }]);

  const initialLease = await timer(a, "lease", { clientId: "writer" });
  const proposal = (lease, sessionSeconds) => ({ expectedWorkspaceEpoch: lease.workspaceEpoch, clientId: lease.ownerId,
    epoch: lease.epoch, expectedCursor: lease.cursor, nextCursor: lease.cursor + 1,
    expectedProjectTimeCommitToken: lease.projectTimeCommitToken, projectTime: { timer: { sessionSeconds } } });
  const baseline = await timer(a, "checkpoint", proposal(initialLease, 1));
  const timerBackup = [...storage];
  const oldBranch = await timer(a, "checkpoint", proposal(baseline, 2));
  storage.clear();
  for (const entry of timerBackup) storage.set(...entry);
  const resetBySibling = await timer(b, "control", { expectedWorkspaceEpoch: baseline.workspaceEpoch, commandId: "sibling-reset", action: "reset" });
  assert.deepEqual([resetBySibling.workspaceEpoch, resetBySibling.epoch, resetBySibling.cursor],
    [oldBranch.workspaceEpoch, oldBranch.epoch, oldBranch.cursor]);
  assert.notEqual(resetBySibling.projectTimeCommitToken, oldBranch.projectTimeCommitToken);
  assert.equal(resetBySibling.projectTimeCommitToken, (await ui(b)).fieldCommitTokens.projectTime);
  assert.equal(resetBySibling.projectTime.timer.sessionSeconds, 0);
  const resetStorage = [...storage];
  const delayed = proposal(oldBranch, 3);
  for (const body of [delayed, { ...delayed, expectedProjectTimeCommitToken: undefined }]) {
    await assert.rejects(timer(a, "checkpoint", body), error => {
      assert.deepEqual([error.status, error.committed, error.code], [409, false, "timer_lease_stale"]);
      assert.equal(error.data.projectTimeCommitToken, resetBySibling.projectTimeCommitToken);
      assert.deepEqual(error.data.projectTime, resetBySibling.projectTime);
      return true;
    });
    assert.deepEqual([...storage], resetStorage);
  }
});

test("adapter never accumulates timed-out scripts and uses the original dispatch stamp for coalesced reads", async () => {
  const { adapter, callbacks, timers, selectionUpdates, advanceClock } = adapterFixture({ virtualTimers: true });
  const samples = [], opts = { timeoutMs: 10, publish: false, onSample: sample => samples.push(sample) };
  const output = JSON.stringify({ ok: true, data: { selectionToken: "example" } });
  for (let window = 0; window < 4; window++) {
    const read = assert.rejects(adapter.selection("layer", false, opts), { code: "host_read_timeout" });
    advanceClock(10_000);
    await read;
    assert.equal(callbacks.length, 1);
  }
  assert.ok(samples.every(sample => sample === samples[0]));
  assert.deepEqual([samples[0].seq, samples[0].capturedAt], [1, 0]);
  await assert.rejects(adapter.selection("layer", true, opts), { code: "host_read_pending" });
  const interactive = adapter.selection("layer", false); // Join the raw, untimed read, not its expired waiter.
  assert.equal(callbacks.length, 1);
  assert.deepEqual(timers, [10]);
  callbacks[0].complete(output);
  assert.equal((await interactive).selectionToken, "example");
  assert.deepEqual([selectionUpdates[0].seq, selectionUpdates[0].capturedAt], [1, 0]);

  const fresh = adapter.selection("layer", false, opts);
  advanceClock(5);
  const shared = adapter.selection("layer", false, { ...opts, publish: true });
  assert.equal(callbacks.length, 2);
  callbacks[1].complete(output);
  await Promise.all([fresh, shared]);
  assert.equal(samples.at(-2), samples.at(-1));
  assert.deepEqual([selectionUpdates[1].seq, selectionUpdates[1].capturedAt], [2, 40_000]);

  const readCurve = assert.rejects(adapter.host("toolSelection", { scope: "curve" }, opts), { code: "host_read_timeout" });
  advanceClock(10);
  await readCurve;
  await assert.rejects(adapter.host("toolSelection", { scope: "expression" }, opts), { code: "host_read_pending" });
  const manual = adapter.host("toolSelection", { scope: "expression" });
  assert.equal(callbacks.length, 4);
  callbacks[3].complete(output);
  await manual;
  callbacks[2].complete(output);
  const target = { layerId: 1, index: 2, matchName: "Blur", name: "Blur B", refId: "3:1" };
  for (const field of ["name", "refId"]) await assert.rejects(adapter.locateEffect({ ...target, [field]: "" }), { code: "stale_selection" });
  assert.equal(callbacks.length, 4);
  const locate = adapter.locateEffect(target);
  assert.match(callbacks[4].script, /Blur B/);
  assert.match(callbacks[4].script, /3:1/);
  callbacks[4].complete(JSON.stringify({ ok: true, data: { selected: true } }));
  assert.equal((await locate).selected, true);
});
