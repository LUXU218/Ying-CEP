"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const { start } = require("./index.cjs");
const localization = require("./localization.cjs");
const { createRoutes } = require("./localization-routes.cjs");
const rustPipe = require("./rust-pipe.cjs");

const blur = {
  effectName: "Gaussian Blur", effectMatchName: "ADBE Gaussian Blur 2",
  parameterName: "Blurriness", parameterMatchName: "ADBE Gaussian Blur 2-0001",
};
const blurWord = { key: "Blurriness", zh: "模糊度" };

function fixtureDirectory(context) {
  const scratch = fs.realpathSync(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir());
  const root = fs.mkdtempSync(path.join(scratch, "phase3-localization-"));
  context.after(() => {
    assert.equal(path.dirname(root), scratch);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function mockLocalization(context, root, translationSettings, overrides = {}) {
  const host = { appId: "AEFT", build: "26.3.0.87" };
  const packageDirectory = path.join(root, "runtime", "localization");
  fs.mkdirSync(packageDirectory, { recursive: true });
  fs.writeFileSync(path.join(packageDirectory, "AeLocalizerService.exe"), "");
  const calls = [];
  context.mock.method(rustPipe, "open", () => ({
    async request(command) {
      calls.push(command);
      if (Object.hasOwn(overrides, command.command)) return overrides[command.command](command);
      switch (command.command) {
        case "cep-host": return { build: host.build, pid: 1 };
        case "engine-state": return { available: true, session: {} };
        case "dictionary": return { rows: [blurWord] };
        case "names": return { rows: [] };
        case "translation-settings": return translationSettings();
        default: assert.fail("Unexpected Rust command: " + command.command);
      }
    },
    async close() {},
  }));
  return { host, calls };
}

async function modelServer(context, reply) {
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    calls.push({ path: request.url, authorization: request.headers.authorization, payload });
    const content = reply(JSON.parse(payload.messages[1].content));
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: "http://127.0.0.1:" + server.address().port, calls };
}

function changeBundledEndpoint(context, endpoint) {
  const previous = process.env.AELOC_CEP_LLAMA_URL;
  if (endpoint) process.env.AELOC_CEP_LLAMA_URL = endpoint;
  else delete process.env.AELOC_CEP_LLAMA_URL;
  context.after(() => {
    if (previous === undefined) delete process.env.AELOC_CEP_LLAMA_URL;
    else process.env.AELOC_CEP_LLAMA_URL = previous;
  });
}

async function send(runtime, pathname, body, authorization = "Bearer " + runtime.token) {
  const response = await fetch(runtime.baseUrl + pathname, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization, "content-type": "application/json", origin: "null" },
    body: JSON.stringify(body),
  });
  return { status: response.status, ...await response.json() };
}

test("cold AE profile checking stays in startup without masking guard failures", () => {
  const build = "26.3.0.87";
  const checking = "production-profile: adapter-checking-current-ae; title-session-lost";
  const status = (session = {}, error = checking) => localization.statusFromEngine({
    available: true,
    error,
    session: { running: true, busy: true, confirmed: false, ...session },
  }, build);
  const failure = (message) => ({ state: "error", build, message, restored: false });

  assert.deepEqual(status(), { state: "starting", build });
  assert.deepEqual(status({ confirmed: true }, ""), { state: "running", build });
  assert.deepEqual(status({ busy: false }), failure(checking));
  assert.deepEqual(status({ running: false }), failure(checking));
  assert.deepEqual(status({ confirmed: true }), failure(checking));
  assert.deepEqual(status({}, "title-session-lost"), failure("title-session-lost"));
  assert.deepEqual(status({}, "effect-title:main-window-disabled"), failure("effect-title:main-window-disabled"));
  assert.deepEqual(status({ stopping: true }), { state: "stopping", build });
  assert.deepEqual(status({ stopError: "stop failed" }), failure("stop failed"));
  assert.deepEqual(status({ startError: "start failed" }), { state: "error", build, message: "start failed" });
  assert.deepEqual(status({ guardLost: true }), failure("汉化引擎已退出，未确认恢复原文。"));
  assert.deepEqual(status({ hostLost: true }), { state: "error", build, message: "当前 AE 已退出，请重新打开 CEP 面板。" });
});

test("CEP toggles forward fresh AE revisions and fall back without a valid sample", async t => {
  const root = fixtureDirectory(t);
  const response = () => ({ available: true, session: { restored: true } });
  const { host, calls } = mockLocalization(t, root, undefined, {
    "cep-toggle": response, "engine-stop-async": response,
  });
  host.build = "25.5.0.4";
  const service = await localization.connect({ cepRoot: root, host, dataRoot: root });
  t.after(() => service.close());
  const project = { session: "1797797312186-34719", revision: 61 };
  await service.handle("POST", "/localization/start", { project });
  assert.deepEqual(calls.at(-1), { command: "cep-toggle", enabled: true, project });
  const edited = { ...project, revision: 62 };
  await service.handle("POST", "/localization/stop", { project: edited });
  assert.deepEqual(calls.at(-1), { command: "cep-toggle", enabled: false, project: edited });
  for (const sample of [undefined, { ...edited, revision: 0 }, { ...edited, session: "" }]) {
    await service.handle("POST", "/localization/stop", { project: sample });
    assert.deepEqual(calls.at(-1), { command: "engine-stop-async" });
  }
});

test("menu discovery sends only the initial project identity and never toggles a channel", async t => {
  const root = fixtureDirectory(t);
  const { host, calls } = mockLocalization(t, root);
  host.build = "25.5.0.4";
  const project = { session: "1797797312186-34719", revision: 61 };
  host.menuProject = { ...project, path: "ignored" };
  const service = await localization.connect({ cepRoot: root, host, dataRoot: root });
  t.after(() => service.close());
  assert.deepEqual(calls, [{ command: "cep-host", project }, { command: "engine-state" }]);
});

test("a start advances without a visible panel and stops probing once submitted or closed", async t => {
  const root = fixtureDirectory(t);
  let preparing = false;
  const { host, calls } = mockLocalization(t, root, undefined, {
    "engine-start-async": () => {
      preparing = true;
      return { available: true, session: { starting: true, busy: true } };
    },
    "engine-state": () => {
      if (!preparing) return { available: true, session: {} };
      preparing = false;
      return { available: true, session: { running: true, busy: true } };
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const service = await localization.connect({ cepRoot: root, host, dataRoot: root });
  const reads = () => calls.filter(({ command }) => command === "engine-state").length;
  assert.equal((await service.state("start")).state, "starting");
  assert.equal(reads(), 1);
  t.mock.timers.tick(70);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads(), 2);
  assert.equal(preparing, false);
  t.mock.timers.tick(500);
  assert.equal(reads(), 2);
  assert.equal((await service.state("start")).state, "starting");
  await service.close();
  t.mock.timers.tick(500);
  assert.equal(reads(), 2);
});

test("real-time translation controls request capture status without listing batches", async () => {
  const commands = [];
  const handle = createRoutes(async (command) => {
    commands.push(command);
    return { enabled: true, ...(command.history ? { history: [{ id: "batch" }] } : {}) };
  });

  assert.equal(localization.allowsQuery("/localization/capture"), true);
  const summary = await handle("GET", "/localization/capture", undefined, new URLSearchParams("view=summary"));
  const history = await handle("GET", "/localization/capture");
  assert.equal(summary.enabled, true);
  assert.equal(summary.history, undefined);
  assert.deepEqual(history.history, [{ id: "batch" }]);
  assert.deepEqual(commands, [
    { command: "capture-poll", history: false },
    { command: "capture-poll", history: true },
  ]);
});

test("a single channel toggle preserves the other channel settings", async () => {
  const commands = [];
  const observed = { state: "running", channels: { effect: { requested: false }, language: { requested: true } } };
  const handle = createRoutes(async (command) => { commands.push(command); }, async () => observed);

  assert.deepEqual(await handle("POST", "/localization/channels", {
    action: "toggle", kind: "effect", on: false, language: false,
  }), observed);
  await assert.rejects(handle("POST", "/localization/channels", { action: "toggle", kind: "both", on: false }),
    { code: "invalid_localization_request" });
  await assert.rejects(handle("POST", "/localization/channels", { action: "toggle", kind: "lang", on: "true" }),
    { code: "invalid_localization_request" });

  assert.deepEqual(commands, [{ command: "set-channel-auto", kind: "effect", on: false }]);
});

test("HTTP status and start use localization routes and rebind a restarted bundled model", { timeout: 2000 }, async (context) => {
  const modelCalls = [];
  const commands = [];
  const engine = [];
  let port = 11001;
  let modelReads = 0;
  let ready;
  const firstConfiguration = new Promise((resolve) => { ready = resolve; });
  const capture = Promise.withResolvers();

  const handle = createRoutes(async (command) => {
    commands.push(command.command);
    if (command.command === "capture-poll") {
      assert.deepEqual(engine, [undefined, "start"], "capture must not precede the start acknowledgement");
      return capture.promise;
    }
    if (command.command === "translation-settings") return { bundledSelected: true };
    if (command.command === "configure-cep-bundled") {
      modelCalls.push({ endpoint: command.base_url, key: command.key });
      ready();
    }
    return {};
  }, async (action) => {
    engine.push(action);
    return { state: action ? "running" : "stopped" };
  }, async () => {
    modelReads += 1;
    return { baseUrl: "http://127.0.0.1:" + port + "/v1", model: "Qwen-test", apiKey: "key-" + port };
  });

  context.mock.method(localization, "connect", async () => ({
    capability: () => ({ localization: true }),
    state: () => { throw new Error("HTTP status and start bypassed the localization router"); },
    handle,
    close: async () => {},
  }));

  let listener;
  const server = new EventEmitter();
  server.listen = (_port, _host, done) => done();
  server.address = () => ({ port: 10101 });
  server.close = (done) => done();
  context.mock.method(http, "createServer", (_options, callback) => {
    listener = callback;
    return server;
  });

  const runtime = await start({ cepRoot: __dirname, host: { appId: "AEFT", build: "24.1.0.78" } });
  context.after(() => runtime.close());
  async function send(method, path, body) {
    const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method, url: "/v1" + path, headers: {
        authorization: "Bearer " + runtime.token, host: "127.0.0.1:10101", "content-type": "application/json",
      },
    });
    return new Promise((resolve) => {
      const response = {
        setHeader() {},
        writeHead(status) { this.status = status; return this; },
        end(data) { resolve({ status: this.status, ...JSON.parse(data) }); },
      };
      listener(request, response);
    });
  }

  assert.deepEqual(await send("GET", "/localization/status"), { status: 200, ok: true, data: { state: "stopped" } });
  assert.equal(modelReads, 0);
  assert.deepEqual(await send("POST", "/localization/start"), { status: 200, ok: true, data: { state: "running" } });
  assert.deepEqual(commands, ["capture-poll"], "the start response did not wait for the capture refresh");
  assert.equal(modelReads, 0);
  capture.resolve({ enabled: true });
  await firstConfiguration;
  assert.equal((await send("POST", "/localization/translation", { action: "start", names: ["Glow"] })).status, 200);
  assert.equal(modelCalls.length, 1);

  port = 11002;
  assert.equal((await send("POST", "/localization/translation", { action: "start", names: ["Glow"] })).status, 200);
  assert.deepEqual(modelCalls, [
    { endpoint: "http://127.0.0.1:11001/v1", key: "key-11001" },
    { endpoint: "http://127.0.0.1:11002/v1", key: "key-11002" },
  ]);
  assert.deepEqual(commands.slice(-2), ["configure-cep-bundled", "translate"]);
});

for (const dispatched of [false, true]) test(`shared bundled configuration propagates dispatched=${dispatched} to every waiter`, async () => {
  const offline = new Error("pipe lost");
  const attempt = Promise.withResolvers();
  let configureCalls = 0;
  const handle = createRoutes(async ({ command }, onDispatch) => {
    assert.equal(command, "configure-cep-bundled");
    configureCalls++;
    if (dispatched) onDispatch();
    return attempt.promise;
  }, async () => ({}), async () => ({ baseUrl: "http://127.0.0.1:11001/v1", model: "test" }));
  const operations = [false, false, true].map(writeDispatched => ({ writeDispatched, sharedWriteDispatched: false }));
  const requests = operations.map(operation => handle("POST", "/localization/translation-settings", { action: "bundled" }, undefined, operation));
  const assertions = requests.map(request => assert.rejects(request, {
    status: 503, code: "bundled_translation_unavailable", cause: offline,
  }));
  attempt.reject(offline);
  await Promise.all(assertions);
  assert.equal(configureCalls, 1);
  assert.deepEqual(operations, [false, false, true].map(writeDispatched => ({ writeDispatched, sharedWriteDispatched: dispatched })));
  assert.ok(!Object.hasOwn(offline, "dispatched") && !Object.hasOwn(offline, "committed"));
});

test("batch resolution uses the complete dictionary and truncates to the first 200 terms", async () => {
  const filler = Array.from({ length: 199 }, (_, index) => "Control " + index);
  const rows = filler.map((key, index) => ({ key, zh: "控件" + index }));
  rows.push(blurWord, { key: "Beyond limit", zh: "超出上限" },
    { key: "Blur", zh: "模糊" }, { key: "Blurred", zh: "模糊" }, { key: "No translation", zh: "" });
  const commands = [];
  const handle = createRoutes(async (command) => {
    commands.push(command);
    if (command.command === "dictionary") return { rows };
    // A response without rows must not break parameter lookup.
    return {};
  });
  const resolve = (terms) => handle("POST", "/localization/resolve-terms", { terms });

  assert.deepEqual(await resolve([]), { map: {} });
  assert.deepEqual(await resolve([" ", "", null]), { map: {} });
  await assert.rejects(resolve("Blurriness"), { status: 400, code: "invalid_localization_request" });
  assert.equal(commands.length, 0);

  const pair = { original: "Blurriness", translation: "模糊度" };
  assert.deepEqual(await resolve(["blurriness", "模糊度", "Blurr", "模糊", "No translation"]), {
    map: { blurriness: pair, 模糊度: pair },
  });
  const boundary = await resolve([...filler, "Blurriness", "Beyond limit"]);
  assert.equal(Object.keys(boundary.map).length, 200);
  assert.deepEqual(boundary.map.Blurriness, pair);
  assert.equal(boundary.map["Beyond limit"], undefined);
  assert.deepEqual(commands, [
    { command: "dictionary", query: "" }, { command: "names", query: "" },
    { command: "dictionary", query: "" }, { command: "names", query: "" },
  ]);
});

test("HTTP term resolution returns bilingual effect titles by English, localized name and match name", {
  skip: process.platform !== "win32",
}, async context => {
  const root = fixtureDirectory(context);
  const ball = { original: "CC Ball Action", translation: "CC 球体动作" };
  const light = { original: "S_Light3D", translation: "S_3D 灯光" };
  const { host, calls } = mockLocalization(context, root, () => ({}), {
    names: () => ({ rows: [
      { en: " CC Ball Action ", zh: " CC 球体动作 ", matchName: "CC Ball Action" },
      { en: "S_Light3D", zh: "S_3D 灯光", matchName: " S_Light3D " },
    ] }),
    dictionary: () => ({ rows: [blurWord, { key: "CC Ball Action", zh: "普通词典译名" }] }),
  });
  const runtime = await start({ cepRoot: root, host, dataRoot: path.join(root, "profile") });
  context.after(() => runtime.close());
  const resolve = async body => {
    const result = await send(runtime, "/localization/resolve-terms", body);
    assert.equal(result.status, 200);
    assert.equal(result.ok, true);
    return result.data.map;
  };
  assert.deepEqual(await resolve({ terms: ["CC Ball Action", "S_Light3D", "S_3D 灯光", "Blurriness"] }), {
    "CC Ball Action": ball, S_Light3D: light, "S_3D 灯光": light,
    Blurriness: { original: "Blurriness", translation: "模糊度" },
  });
  assert.deepEqual(await resolve({ effects: [
    { name: "CC Ball Action", matchName: "CC Ball Action" },
    { name: "S_3D 灯光", matchName: "S_Light3D" },
    { name: "S_3D 灯光" },
    { name: "Renamed Light", matchName: " s_light3d " },
  ] }), { "CC Ball Action": ball, S_Light3D: light, "S_3D 灯光": light, "Renamed Light": light, " s_light3d ": light });
  assert.deepEqual(await resolve({ effects: [{ name: "CC Ball Action", matchName: "S_Light3D" }] }), {
    "CC Ball Action": light, S_Light3D: light,
  });
  assert.deepEqual(calls.filter(({ command }) => command === "dictionary" || command === "names"), Array.from({ length: 3 }, () => [
    { command: "dictionary", query: "" }, { command: "names", query: "" },
  ]).flat());
});

test("visual effect titles only include requested AE matches and distinguish scoped homonyms", async () => {
  const handle = createRoutes(async ({ command }) => command === "dictionary" ? { rows: [
    { key: "Glow", zh: "发光", scopeKey: "title\x1fADBE Glow\x1fname\x1fGlow" },
    { key: "Glow", zh: "辉光", kind: "内置效果", scopeLabel: "XY Glow" },
    { key: "Blur", zh: "模糊量", scopeKey: "param\x1fVendor\x1fVendor-001" },
    { key: "Sweep", zh: "扫光" },
  ] } : { rows: [
    { en: "Glow", zh: "", matchName: "ADBE Glow" },
    { en: "Missing", zh: "未安装", matchName: "not here" },
  ] });
  const rows = await handle("POST", "/localization/visual-effects", { effects: [
    { match: "ADBE Glow", displayName: "本地显示名" },
    { match: "XY Glow", displayName: "Glow" },
    { match: "Vendor", displayName: "Blur" },
    { match: "Generic", displayName: "Sweep" },
  ] });
  assert.deepEqual(rows, [
    { match: "ADBE Glow", en: "Glow", zh: "发光" },
    { match: "XY Glow", en: "Glow", zh: "辉光" },
    { match: "Vendor", en: "Blur", zh: "" },
    { match: "Generic", en: "Sweep", zh: "扫光" },
  ]);
});

test("untranslated catalog rows fall back to scoped titles and general words", async () => {
  const dictionary = [
    { key: "Gaussian Blur", zh: "高斯模糊", scopeKey: "title\x1fADBE Gaussian Blur 2\x1fname\x1fGaussian Blur" },
    { key: "Gaussian Blur", zh: "其他效果", kind: "内置效果", scopeLabel: "ADBE Other Blur" },
    { key: "CC Mr. Smoothie", zh: "CC 平滑" },
  ];
  const handle = createRoutes(async ({ command }) => command === "dictionary" ? { rows: dictionary } : { rows: [
    { en: "Gaussian Blur", zh: "", matchName: "ADBE Gaussian Blur 2" },
    { en: "CC Mr. Smoothie", zh: " cc mr. smoothie ", matchName: "CC Mr. Smoothie" },
  ] });
  const gaussian = { original: "Gaussian Blur", translation: "高斯模糊" };
  assert.deepEqual(await handle("POST", "/localization/resolve-terms", {
    terms: [" adbe Gaussian Blur 2 ", "高斯模糊", "CC 平滑"],
    effects: [{ name: "高斯模糊", matchName: "ADBE Gaussian Blur 2" }, { matchName: "CC Mr. Smoothie" }],
  }), { map: {
    " adbe Gaussian Blur 2 ": gaussian, 高斯模糊: gaussian, "ADBE Gaussian Blur 2": gaussian,
    "CC 平滑": { original: "CC Mr. Smoothie", translation: "CC 平滑" },
    "CC Mr. Smoothie": { original: "CC Mr. Smoothie", translation: "CC 平滑" },
  } });
});

test("effect inputs are validated and capped independently; a failing catalog keeps scoped dictionary fallback", async () => {
  const commands = [];
  const handle = createRoutes(async ({ command }) => {
    commands.push(command);
    if (command === "names") throw new Error("插件清单尚未加载");
    return { rows: [blurWord, { key: "Blurriness", zh: "指定效果模糊度", scopeKey: "param\x1fADBE Example\x1fParam-01" },
      { key: "Beyond limit", zh: "超出上限" }] };
  });
  const resolve = (effects, terms) => handle("POST", "/localization/resolve-terms", { effects, terms });
  for (const effects of [null, {}, [null], ["Blurriness"], [{ name: 1 }], [{ matchName: false }]]) {
    await assert.rejects(resolve(effects), { status: 400, code: "invalid_localization_request" });
  }
  assert.deepEqual(commands, []);
  const fillers = Array.from({ length: 199 }, (_, index) => ({ name: `Unknown ${index}` }));
  assert.deepEqual(await resolve([...fillers, { name: "Blurriness", matchName: "ADBE Example" },
    { name: "Beyond limit", matchName: "ADBE Beyond" }], ["模糊度"]), { map: {
    模糊度: { original: "Blurriness", translation: "模糊度" },
    Blurriness: { original: "Blurriness", translation: "指定效果模糊度" },
    "ADBE Example": { original: "Blurriness", translation: "指定效果模糊度" },
  } });
  assert.deepEqual(commands, ["dictionary", "names"]);
});

test("audit reports missing installed effects and unique effect parameters with scoped dictionary coverage", async () => {
  const rows = [
    blurWord,
    { key: "Threshold", zh: "门限", scopeKey: "param\x1fSapphire Glow\x1fGlow-001\x1fThreshold" },
    { key: "Repeat Edge Pixels", zh: "重复边缘", scopeKey: "Other Effect\x1fPopup-001\x1fRepeat Edge Pixels" },
  ];
  let calls = 0;
  const handle = createRoutes(async () => { calls++; return { rows }; });
  const audit = (effects) => handle("POST", "/localization/audit", { effects });
  assert.deepEqual(await audit([]), {
    totalEffects: 0, missingEffects: [], totalTerms: 0, translatedTerms: 0, coverage: 0, untranslated: [],
  });
  await assert.rejects(audit([null]), { status: 400, code: "invalid_localization_request" });
  assert.equal(calls, 0);
  assert.deepEqual(await audit([
    { matchName: blur.effectMatchName, name: blur.effectName, count: 3, missing: false,
      parameters: ["模糊度", "Repeat Edge Pixels", "Threshold", " "] },
    { matchName: blur.effectMatchName, name: blur.effectName, count: 1, missing: false,
      parameters: ["Threshold", "threshold"] },
    { matchName: "Sapphire Glow", name: "S_Glow", count: 5, missing: true, parameters: ["Threshold", "Brightness"] },
  ]), {
    totalEffects: 2, missingEffects: ["S_Glow"], totalTerms: 5, translatedTerms: 2, coverage: 0.4,
    untranslated: [
      { effect: blur.effectName, matchName: blur.effectMatchName, term: "Repeat Edge Pixels" },
      { effect: blur.effectName, matchName: blur.effectMatchName, term: "Threshold" },
      { effect: "S_Glow", matchName: "Sapphire Glow", term: "Brightness" },
    ],
  });
  assert.equal(calls, 1);
});

test("HTTP coverage groups installed effects and includes bundled and scoped title translations", {
  skip: process.platform !== "win32",
}, async context => {
  const root = fixtureDirectory(context);
  const effects = [
    { en: "Gaussian Blur", matchName: "ADBE Gaussian Blur 2", zh: "高斯模糊", suite: "Adobe 内置" },
    { en: "Gaussian Blur (Legacy)", matchName: "ADBE Gaussian Blur 2", zh: "", suite: "Adobe 内置" },
    { en: "Glow", matchName: "ADBE Glow", zh: "", suite: "Adobe 内置" },
    { en: "S_Glow", matchName: "Sapphire Glow", zh: "", suite: "Sapphire" },
    { en: "S_Blur", matchName: "Sapphire Blur", zh: " S_Blur ", suite: "Sapphire" },
    { en: "Color Difference Key", matchName: "com.FXHOME.HitFilm.ColorDifferenceKey", zh: "", suite: "Ignite" },
    { en: "Glow", matchName: "com.FXHOME.HitFilm.Glow", zh: "", suite: "Ignite" },
    { en: "Footage Importer", zh: "导入器", nameVerified: false, suite: "Adobe 内置" },
  ];
  const dictionary = Array.from({ length: 100 }, (_, index) => ({ key: `Control ${index}`, zh: "控件" }));
  dictionary.push(
    { key: "S_Glow", zh: "S_辉光", kind: "内置效果" },
    { key: "Color Difference Key", zh: "色差键控", kind: "内置效果", scopeLabel: "com.FXHOME.HitFilm.ColorDifferenceKey" },
    { key: "Glow", zh: "辉光", scopeKey: "title\x1fADBE Glow\x1fname\x1fGlow" },
    { key: "S_Blur", zh: "模糊", scopeKey: "param\x1fSapphire Blur\x1fS_Blur-001\x1fS_Blur" },
  );
  let pending = true;
  const { host, calls } = mockLocalization(context, root, () => ({}), {
    "poll-plugin-scan": () => ({ pending, scanned: !pending }),
    names: () => ({ rows: effects }),
    dictionary: () => ({ rows: dictionary }),
  });
  const runtime = await start({ cepRoot: root, host, dataRoot: path.join(root, "profile") });
  context.after(() => runtime.close());
  assert.deepEqual((await send(runtime, "/capabilities")).data.localizationFeatures.coverage, { available: true });
  const route = "/localization/coverage";
  assert.equal((await send(runtime, route, undefined, "invalid")).status, 401);
  assert.equal((await send(runtime, route, {})).status, 405);
  assert.equal((await send(runtime, route + "?q=Glow")).status, 400);
  const waiting = await send(runtime, route);
  assert.equal(waiting.status, 503);
  assert.equal(waiting.error.code, "coverage_scan_pending");

  pending = false;
  assert.deepEqual(await send(runtime, route), { status: 200, ok: true, data: {
    totalEffects: 6, translatedEffects: 4,
    suites: [
      { id: "adobe", label: "Adobe 原生效果", total: 2, translated: 2, coverage: 1 },
      { id: "ignite", label: "Ignite", total: 2, translated: 1, coverage: 0.5 },
      { id: "sapphire", label: "Sapphire", total: 2, translated: 1, coverage: 0.5 },
    ],
  } });
  assert.deepEqual(calls.slice(-3), [{ command: "poll-plugin-scan" }, { command: "names", query: "" },
    { command: "dictionary", query: "" }]);
  effects[4].zh = "S_模糊";
  assert.equal((await send(runtime, route)).data.suites.find(suite => suite.id === "sapphire").coverage, 1);
  effects.length = 0;
  assert.deepEqual((await send(runtime, route)).data, { totalEffects: 0, translatedEffects: 0, suites: [] });
});

test("capabilities keep existing fields and report unavailable preset encoding and coverage", async context => {
  const root = fixtureDirectory(context);
  const saved = process.env.AELOC_CEP_FFMPEG;
  process.env.AELOC_CEP_FFMPEG = path.join(root, "missing-ffmpeg.exe");
  context.after(() => {
    if (saved === undefined) delete process.env.AELOC_CEP_FFMPEG;
    else process.env.AELOC_CEP_FFMPEG = saved;
  });
  const runtime = await start({ cepRoot: root, dataRoot: path.join(root, "profile") });
  context.after(() => runtime.close());
  const { data } = await send(runtime, "/capabilities");
  assert.equal(data.version, 1);
  assert.equal(data.mode, "cep");
  assert.equal(data.localization, false);
  assert.equal(data.library.renderPresetPreview.available, false);
  assert.ok(data.library.renderPresetPreview.reason);
  assert.deepEqual(data.localizationFeatures.coverage, { available: false, reason: data.localizationReason });
  assert.deepEqual(data.localizationFeatures.resolveTerms, data.localizationFeatures.coverage);
  assert.deepEqual(data.localizationFeatures.audit, data.localizationFeatures.coverage);
  const coverage = await send(runtime, "/localization/coverage");
  assert.equal(coverage.status, 503);
  assert.equal(coverage.error.code, "localization_unavailable");
});

test("HTTP explain reuses bundled inference, saves both cache key forms and serves them with the model offline", {
  skip: process.platform !== "win32",
}, async (context) => {
  const root = fixtureDirectory(context);
  const dataRoot = path.join(root, "profile");
  const { host, calls } = mockLocalization(context, root, () => ({ bundledSelected: true }));
  const summary = "调大时边缘更模糊，调小时画面更清晰。";
  const provider = await modelServer(context, (details) => {
    const note = details.parameterName === blur.parameterName
      ? { translation: "模型译名", summary }
      : { translation: "强度", summary: "调大时辉光更强，调小时辉光更弱。".repeat(5) };
    return "```json\n" + JSON.stringify(note) + "\n```";
  });
  changeBundledEndpoint(context, provider.url + "/v1");
  const runtime = await start({ cepRoot: root, dataRoot, host });
  context.after(() => runtime.close());
  assert.deepEqual((await send(runtime, "/capabilities")).data.localizationFeatures, {
    resolveTerms: { available: true }, explain: { available: true }, audit: { available: true }, coverage: { available: true },
  });
  assert.deepEqual(await send(runtime, "/localization/resolve-terms", { terms: ["模糊度"] }), {
    status: 200, ok: true, data: { map: { 模糊度: { original: blur.parameterName, translation: "模糊度" } } },
  });
  const parameters = Array.from({ length: 2500 }, (_, index) => "Example Parameter With A Lengthy Name ".repeat(3) + index);
  const audit = { effects: [{ matchName: blur.effectMatchName, name: blur.effectName, count: 2, missing: false,
    parameters: [blur.parameterName, ...parameters] }] };
  assert.ok(Buffer.byteLength(JSON.stringify(audit)) > 256 * 1024);
  const audited = await send(runtime, "/localization/audit", audit);
  assert.equal(audited.status, 200);
  assert.equal(audited.data.totalTerms, parameters.length + 1);
  assert.equal(audited.data.translatedTerms, 1);
  assert.equal(audited.data.untranslated.length, parameters.length);

  assert.equal((await send(runtime, "/localization/explain", blur, "Bearer wrong")).status, 401);
  const first = { original: "Blurriness", translation: "模糊度", summary };
  const fallback = { effectName: "Glow", effectMatchName: "ADBE Glo2", parameterName: "Intensity" };
  const results = await Promise.all([
    send(runtime, "/localization/explain", blur),
    send(runtime, "/localization/explain", { ...blur, effectName: "高斯模糊", parameterName: "模糊度" }),
    send(runtime, "/localization/explain", fallback),
  ]);
  assert.deepEqual(results.slice(0, 2).sort((a, b) => Number(a.data?.cached) - Number(b.data?.cached)), [
    { status: 200, ok: true, data: { cached: false, ...first } },
    { status: 200, ok: true, data: { cached: true, ...first } },
  ]);
  assert.equal(results[2].status, 200);
  assert.equal(results[2].data.original, "Intensity");
  assert.equal(results[2].data.translation, "强度");
  assert.equal([...results[2].data.summary].length, 50);
  assert.equal(provider.calls.length, 2);
  assert.ok(provider.calls.every(call => call.path === "/v1/chat/completions"));
  const cacheFile = path.join(dataRoot, "param_notes_cache.json");
  const { cached, ...fallbackNote } = results[2].data;
  assert.equal(cached, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(cacheFile, "utf8")), {
    "ADBE Gaussian Blur 2::ADBE Gaussian Blur 2-0001": first,
    "Glow::Intensity": fallbackNote,
  });

  const commandsBefore = calls.length;
  assert.deepEqual(await send(runtime, "/localization/explain", blur), {
    status: 200, ok: true, data: { cached: true, ...first },
  });
  assert.equal(calls.length, commandsBefore);
  await runtime.close();
  delete process.env.AELOC_CEP_LLAMA_URL;
  const offline = await start({ cepRoot: root, dataRoot });
  context.after(() => offline.close());
  assert.deepEqual(await send(offline, "/localization/explain", fallback), {
    status: 200, ok: true, data: { cached: true, ...fallbackNote },
  });
  const unavailable = { code: "explain_model_unavailable", message: "未启用随包本地模型，也未配置翻译服务。" };
  assert.deepEqual(await send(offline, "/localization/explain", { ...fallback, parameterName: "Radius" }), {
    status: 400, ok: false, error: unavailable,
  });
  assert.deepEqual((await send(offline, "/capabilities")).data.localizationFeatures.explain, {
    available: false, reason: unavailable.message,
  });
  assert.equal(provider.calls.length, 2);
});

test("HTTP explain uses the configured service and its saved DPAPI credential", {
  skip: process.platform !== "win32",
}, async (context) => {
  const root = fixtureDirectory(context);
  const dataRoot = path.join(root, "配置");
  const keyFile = path.join(dataRoot, "ai_key.dat");
  fs.mkdirSync(dataRoot);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes = [Text.Encoding]::UTF8.GetBytes('test-credential')",
    "$blob = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')",
    "[IO.File]::WriteAllBytes($env:AELOC_CEP_FIXTURE_KEY_FILE, [Text.Encoding]::ASCII.GetBytes('LXK1') + $blob)",
  ].join("\n");
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, AELOC_CEP_FIXTURE_KEY_FILE: keyFile }, windowsHide: true, timeout: 10_000,
  });
  const summary = "数值越大模糊范围越广，越小越清晰。";
  const provider = await modelServer(context, () => JSON.stringify({ translation: "模糊度", summary }));
  let hasKey = false;
  const { host } = mockLocalization(context, root, () => ({
    baseUrl: provider.url + "/gateway/v1/", model: "user-configured-model", provider: "custom", hasKey,
    providers: [{ key: "custom", needsKey: true }],
  }));
  changeBundledEndpoint(context);
  const runtime = await start({ cepRoot: root, dataRoot, host });
  context.after(() => runtime.close());
  assert.equal((await send(runtime, "/capabilities")).data.localizationFeatures.explain.available, false);
  assert.equal((await send(runtime, "/localization/explain", blur)).error.code, "explain_model_unavailable");
  assert.equal(provider.calls.length, 0);
  hasKey = true;
  assert.equal((await send(runtime, "/capabilities")).data.localizationFeatures.explain.available, true);
  assert.deepEqual(await send(runtime, "/localization/explain", blur), {
    status: 200, ok: true, data: { cached: false, original: blur.parameterName, translation: "模糊度", summary },
  });
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0].path, "/gateway/v1/chat/completions");
  assert.equal(provider.calls[0].authorization, "Bearer test-credential");
  assert.equal(provider.calls[0].payload.model, "user-configured-model");
});
