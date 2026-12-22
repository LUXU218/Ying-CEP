"use strict";

// Run under Node 24 from a normal terminal, outside the Adobe host process tree.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once, EventEmitter } = require("node:events");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const ts = require("typescript");
const { test } = require("node:test");

// Node 24 随附的 Acorn 可以按旧 ECMAScript 版本解析，不依赖本机另装 CEP。
const acorn = {};
vm.compileFunction(process.binding("natives")["internal/deps/acorn/acorn/dist/acorn"], ["exports", "module"])(acorn, { exports: acorn });
function compiled(name) {
  const source = fs.readFileSync(path.resolve(__dirname, "../src", name), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 }
  });
  acorn.parse(outputText, { ecmaVersion: 2017 });
  return outputText;
}
function loadBridge() {
  const bridge = {};
  vm.compileFunction(compiled("legacy-runtime.ts"), ["exports"])(bridge);
  return bridge;
}

test("CEP 9 dispatches to the bundled Node before requiring host discovery or local service code", async () => {
  const root = path.resolve(__dirname, "../..");
  const host = { appId: "AEFT", version: "16.0", build: "16.0.0.235" };
  const loaded = [], starts = [];
  const node = { require(name) {
    loaded.push(name);
    if (name === "path") return path;
    if (name === "process") return { platform: "win32", versions: { node: "8.6.0" }, env: {} };
    if (name === "fs") return { existsSync: () => true };
    if (name === "child_process") return { spawn(bin, args) {
      assert.equal(bin, path.join(root, "runtime/node/node.exe"));
      assert.deepEqual(args, [path.join(root, "local/legacy-service.cjs")]);
      const worker = new EventEmitter();
      worker.stderr = new (require("node:stream").PassThrough)();
      worker.connected = true;
      worker.send = msg => {
        starts.push(msg);
        worker.emit("message", { type: "ready", service: { shared: true, token: require("node:crypto").randomUUID(), baseUrl: "http://127.0.0.1/v1" } });
      };
      return worker;
    } };
    if (name === path.join(root, "local/install-paths.cjs")) return require(name);
    assert.fail("unexpected CEP Node import " + name);
  } };
  const window = { cep_node: node, __adobe_cep__: { getSystemPath: () => root }, addEventListener() {} };
  const frontend = {};
  vm.compileFunction(compiled("adapter.ts"), ["exports", "require", "window", "fetch"])(
    frontend, name => name === "./legacy-runtime" ? loadBridge() : {}, window,
    async () => ({ ok: true, json: async () => ({ ok: true, data: { version: 1 } }) }));
  assert.equal((await frontend.adapter.connect(host)).version, 1);
  assert.deepEqual(starts, [{ type: "start", host }]);
  const modules = loaded.filter(name => name.endsWith(".cjs"));
  assert.deepEqual(modules, [path.join(root, "local/install-paths.cjs")]);
  for (const file of [...modules, path.join(root, "local/scripts.cjs")]) {
    acorn.parse(fs.readFileSync(file, "utf8"), { ecmaVersion: 2018 });
  }
});

test("legacy panel starts a real isolated local service, forwards callbacks and shuts down both workers", async t => {
  const executable = process.argv[2];
  assert.ok(executable && fs.statSync(executable).isFile(), "Provide the built AeLocalizerService.exe path.");
  const scratch = process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP;
  const root = fs.mkdtempSync(path.join(scratch, "legacy-窗口-"));
  const controller = new AbortController();
  const exits = [];
  const workers = [];
  t.after(async () => {
    controller.abort();
    await Promise.all(exits);
    // Windows 在独立媒体进程退出前仍锁定随包 node.exe。
    const runtime = path.join(root, "profile", "AeLocalizer-CEP", "runtime");
    const file = fs.existsSync(runtime) && fs.readdirSync(runtime).find(name => /^media-daemon-.*\.json$/.test(name));
    if (file) {
      const { pid } = JSON.parse(fs.readFileSync(path.join(runtime, file), "utf8"));
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try { process.kill(pid, 0); }
        catch (error) { if (error.code === "ESRCH") break; throw error; }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const name of ["local", "media"]) {
    const source = path.resolve(__dirname, "../..", name);
    fs.mkdirSync(path.join(root, name));
    for (const file of fs.readdirSync(source)) {
      if (file.endsWith(".cjs") && !file.endsWith(".test.cjs")) fs.copyFileSync(path.join(source, file), path.join(root, name, file));
    }
  }
  fs.mkdirSync(path.join(root, "runtime/node"), { recursive: true });
  fs.mkdirSync(path.join(root, "runtime/localization"));
  fs.copyFileSync(process.execPath, path.join(root, "runtime/node/node.exe"));
  fs.copyFileSync(executable, path.join(root, "runtime/localization/AeLocalizerService.exe"));
  const env = { ...process.env, LOCALAPPDATA: path.join(root, "profile"), APPDATA: path.join(root, "roaming"),
    AELOC_MEDIA_DAEMON_IDLE_MS: "500",
    AELOC_CEP_INSTALL_PATHS_FILE: path.join(root, "config.json"), AELOC_CEP_WORKSPACE_ROOT: path.join(root, "workspace"),
    AELOC_DATA_ROOT: path.join(root, "native-data"), AELOC_CEP_MEDIA_ROOT: path.join(root, "media-cache"),
    AELOC_CEP_MODELS_ROOT: path.join(root, "models"), AELOC_CEP_LLM_ROOT: path.join(root, "llm") };
  const node = { require(name) {
    if (name === "process") return { env };
    if (name !== "child_process") return require(name);
    return { spawn(bin, args, options) {
      const child = spawn(bin, args, { env, ...options });
      workers.push(child);
      exits.push(once(child, "close"));
      return child;
    } };
  } };
  const { startLegacyRuntime, extensionDirectory, localFileUrl } = loadBridge();
  assert.equal(extensionDirectory(pathToFileURL(root).href), root.replaceAll("\\", "/"));
  const nativePath = path.join(root, "有空格 #01.png");
  assert.equal(localFileUrl({ require: () => ({}) }, nativePath), pathToFileURL(nativePath).href);
  const actions = [];
  const service = await startLegacyRuntime(node, root, { appId: "AEFT", version: "17.0", build: "17.0.0.557" },
    controller.signal, { summon() { actions.push("summon"); } });
  assert.equal(workers.length, 2);
  const request = async (url, method = "GET") => {
    const response = await fetch(url, { headers: { Authorization: "Bearer " + service.token, "Content-Type": "application/json" },
      method, body: method === "POST" ? "{}" : undefined });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result.error));
    assert.equal(result.ok, true);
    return result.data;
  };
  const health = await request(service.healthUrl);
  assert.equal(health.pid, workers[0].pid);
  assert.equal(health.draining, false);
  assert.equal((await fetch(service.baseUrl + "/capabilities")).status, 401);
  const caps = await request(service.baseUrl + "/capabilities");
  assert.equal(caps.mode, "cep");
  assert.equal(caps.version, 1);
  // A regular Node process cannot supply an Adobe host identity.
  assert.equal(caps.localization, false);
  assert.ok(caps.localizationReason);
  t.diagnostic("Native host check: " + caps.localizationReason);
  assert.deepEqual(await request(service.baseUrl + "/jobs"), []);
  assert.deepEqual(await request(service.baseUrl + "/quick-effects/summon", "POST"), { opened: true });
  assert.deepEqual(actions, ["summon"]);
  service.close();
  const [worker, native] = await Promise.all(exits);
  assert.deepEqual(worker, [0, null]);
  assert.equal(native[1], null);
  assert.ok(Number.isInteger(native[0]));
  await assert.rejects(fetch(service.healthUrl), /fetch failed/);
});
