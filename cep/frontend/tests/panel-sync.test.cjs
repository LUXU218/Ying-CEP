"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { test } = require("node:test");
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const ts = require("typescript");
const { makeWorkspace } = require("../../local/workspace.cjs");

const route = "/workspace/ui-state";
const source = name => {
  const base = path.resolve(__dirname, "../src", name);
  return fs.existsSync(base + ".ts") ? base + ".ts" : base + ".tsx";
};
const compiled = new Map();
const turn = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const plain = value => JSON.parse(JSON.stringify(value));

function browser(filesRoot) {
  const storage = new Map(), panels = new Set(), timers = new Map();
  let ms = Date.UTC(2026, 0, 2, 12), id = 0;
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [ms])); } static now() { return ms; } }
  const postStorage = (sender, key, newValue) => {
    for (const receiver of panels) if (receiver !== sender) queueMicrotask(() => {
      receiver.dispatchEvent(Object.assign(new Event("storage"), { key, newValue }));
    });
  };
  let paneId = 0;
  function pane(extra = {}) {
    const window = new EventTarget(), document = Object.assign(new EventTarget(), {
      hidden: false, hasFocus: () => true, getElementById: () => ({}), querySelectorAll: () => [],
      documentElement: { dataset: {}, style: { setProperty() {} } },
    }, extra.document);
    const paneTimers = new Set();
    const schedule = (callback, delay, interval = false) => {
      timers.set(++id, { callback, at: ms + delay, repeat: interval ? delay : 0 });
      paneTimers.add(id);
      return id;
    };
    Object.assign(window, { setTimeout: schedule, clearTimeout: i => timers.delete(i),
      setInterval: (cb, delay) => schedule(cb, delay, true), clearInterval: i => timers.delete(i),
      requestAnimationFrame: cb => schedule(cb, 16), cancelAnimationFrame: i => timers.delete(i) });
    panels.add(window);
    Object.assign(window, { location: { search: '' } }, extra.window);
    if (filesRoot) window.cep_node = { require: name => name === 'process' ? { env: { AELOC_CEP_WORKSPACE_ROOT: filesRoot } } : require(name) };
    const localStorage = {
      get length() { return storage.size; }, key: i => [...storage.keys()][i] ?? null,
      getItem: key => storage.get(key) ?? null,
      setItem(key, value) { storage.set(key, value); postStorage(window, key, value); },
      removeItem(key) { storage.delete(key); postStorage(window, key, null); },
    };
    const cleanup = [], cache = new Map();
    let rendering, cursor;
    const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
    const slot = create => rendering.slots[cursor++] ?? (rendering.slots[cursor - 1] = create());
    const react = {
      Component: class {},
      useEffect(run, deps) {
        if (!rendering) { cleanup.push(run()); return; }
        const hook = slot(() => ({}));
        if (!sameDeps(hook.deps, deps)) rendering.effects.push(() => { hook.off?.(); hook.deps = deps; hook.off = run(); });
      },
      useState(initial) {
        const hook = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
        return [hook.value, next => { hook.value = typeof next === 'function' ? next(hook.value) : next; }];
      },
      useRef: value => slot(() => ({ current: value })),
      useSyncExternalStore: (_listen, snapshot) => snapshot(),
      useMemo(run, deps) {
        if (!rendering) return run();
        const hook = slot(() => ({}));
        if (!sameDeps(hook.deps, deps)) Object.assign(hook, { value: run(), deps });
        return hook.value;
      }, useCallback(fn, deps) {
        const hook = slot(() => ({ fn, deps }));
        if (!sameDeps(hook.deps, deps)) Object.assign(hook, { fn, deps });
        return hook.fn;
      }, memo: fn => fn,
    };
    react.useLayoutEffect = react.useEffect;
    const jsx = (type, props) => ({ type, props });
    const timeOrigin = Date.UTC(2026, 0, 2, 12);
    const performance = { now: () => ms - timeOrigin, timeOrigin };
    window.localStorage = localStorage;
    const context = vm.createContext({ window, document, localStorage, console, TextEncoder, URLSearchParams, AbortController, Date: Clock, performance,
      ResizeObserver: class { observe() {} disconnect() {} }, ...extra.globals });
    vm.runInContext(`Math.random = () => ${++paneId / 100};`, context);
    function mount(run) {
      const hooks = { slots: [], effects: [] };
      const unmount = () => { for (const hook of hooks.slots.splice(0)) hook.off?.(); };
      cleanup.push(unmount);
      return { unmount, render(commitDom) {
        rendering = hooks; cursor = 0;
        let view;
        try { view = run(); } finally { rendering = undefined; }
        commitDom?.(view);
        hooks.effects.splice(0).forEach(effect => effect());
        return view;
      } };
    }
    let rootNode, appAdapter;
    function load(name) {
      if (appAdapter && name === './adapter') return { ...load('adapter'), adapter: appAdapter };
      if (name === 'react-dom') return { createPortal: value => value };
      if (name === 'react-dom/client') return { createRoot: () => ({ render: view => { rootNode = view; } }) };
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: 'fragment' };
      if (name.endsWith('.css')) return {};
      if (/\.(webm|jpg)$/.test(name)) return name;
      const file = source(name.replace(/^\.\//, ""));
      if (cache.has(file)) return cache.get(file);
      if (!compiled.has(file)) compiled.set(file, ts.transpileModule(fs.readFileSync(file, "utf8"), { fileName: file, compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
      } }).outputText);
      const exports = {};
      cache.set(file, exports);
      vm.compileFunction(compiled.get(file), ["exports", "require"], { parsingContext: context, filename: file })(exports, load);
      return exports;
    }
    const sync = load("panel-sync");
    const timer = load("project-timer");
    return { sync, timer, localStorage, load, mount, window, document,
      json(value) { return vm.runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(value))})`, context); },
      mountApp(adapter) { appAdapter = adapter; load('main'); return mount(() => rootNode.props.children.type({ adapter })); },
      visible(value) { document.hidden = !value; document.dispatchEvent(new Event('visibilitychange')); },
      pagehide() { window.dispatchEvent(new Event("pagehide")); },
      close() { cleanup.reverse().forEach(fn => fn?.()); paneTimers.forEach(i => timers.delete(i)); panels.delete(window); } };
  }
  async function advance(delta) {
    await turn();
    const end = ms + delta;
    while (true) {
      const next = [...timers].filter(([, task]) => task.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      const [key, task] = next;
      ms = task.at;
      if (task.repeat) task.at += task.repeat;
      else timers.delete(key);
      task.callback();
      await turn();
    }
    ms = end;
    await turn();
  }
  return { pane, advance, now: () => ms };
}

test('detached panels dismiss the current quick window without closing a newer search', async t => {
  const env = browser(), owner = env.pane(), peer = env.pane();
  t.after(() => { owner.close(); peer.close(); });
  const { shareQuickWindow } = owner.load('quick-effects-transport');
  const { followQuickWindow } = peer.load('quick-effects-transport');
  const stop = followQuickWindow();
  const press = (button = 0) => peer.window.dispatchEvent(Object.assign(new Event('mousedown'), { button }));
  const received = [];
  press();
  const closeFirst = shareQuickWindow(() => received.push(1));
  await turn();
  press(2);
  await turn();
  assert.deepEqual(received, []);
  press();
  await turn();
  assert.deepEqual(received, [1]);
  press();
  closeFirst();
  const closeSecond = shareQuickWindow(() => received.push(2));
  await turn();
  assert.deepEqual(received, [1]);
  press();
  await turn();
  assert.deepEqual(received, [1, 2]);
  closeSecond();
  await turn();
  press();
  stop();
  await turn();
  assert.deepEqual(received, [1, 2]);
});

function workspace(t) {
  const dataRoot = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir(), "cep-ui-regression-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const service = makeWorkspace({ dataRoot, cepRoot: path.resolve(__dirname, "../..") });
  const get = () => service.handle("GET", route);
  // Direct test seeds act like a writer that has read the current authority.
  // Real panel requests below go through unchanged.
  const post = async body => {
    const current = await get(), baseVersions = body.baseVersions ?? current.fieldVersions;
    const baseCommitTokens = Object.fromEntries(Object.keys(baseVersions).map(field => [field, current.fieldCommitTokens[field]]));
    return service.handle("POST", route, plain({ expectedWorkspaceEpoch: current.workspaceEpoch, baseVersions, baseCommitTokens, ...body }));
  };
  const request = (url, method, body) => {
    const [pathname, query] = url.split('?');
    return service.handle(method, pathname, body && plain(body), query);
  };
  return { get, post, dataRoot, request };
}
const deferred = () => { let resolve; const promise = new Promise(ok => { resolve = ok; }); return { promise, resolve }; };

function sample(pane, path, sessionId, includeParameters = false, range = "layer") {
  return { seq: pane.sync.nextSampleSequence(), capturedAt: pane.sync.monotonicWallTime(), priority: 1, nextPollAt: 0, range,
    includeParameters, snapshot: { host: { appId: "AEFT", version: "x", build: "x" }, project: { path, sessionId },
      layers: [], composition: null, effects: includeParameters ? [{ name: "effect", parameters: [{ name: "parameter" }] }] : [] } };
}

test("optimistic subfields survive GET and CSEvent; CAS rebases disjoint edits and drops conflicts", async t => {
  const service = workspace(t), env = browser(), p = env.pane(), other = env.pane();
  t.after(() => { p.close(); other.close(); });
  await service.post({ appearance: { theme: "violet", dim: 28 }, clockPrefs: { skin: "studio", hour12: false }, detachedPages: ["clock"] });
  const firstPost = deferred(), started = deferred(), writes = [];
  const writer = { async request(url, method, patch, options) {
    if (method === "GET") return service.request(url, method);
    assert.equal(url, route);
    assert.equal(options.retryable, true);
    writes.push(plain(patch));
    if (writes.length === 1) { started.resolve(); await firstPost.promise; }
    return service.post(patch);
  } };
  await p.sync.fetchSharedUiState(writer);
  p.sync.pushSharedUiState(writer, { appearancePatch: { theme: "amber", dim: 39 }, clockPrefsPatch: { skin: "neon" },
    detachedPagesOps: { add: ["media"], remove: ["clock"] } });
  const flush = p.sync.flushSharedUiState();
  await started.promise;
  const peer = await service.post({ appearancePatch: { theme: "ice" }, clockPrefsPatch: { hour12: true }, detachedPagesOps: { add: ["curve"] } });
  other.sync.sendPanelEvent("com.aelocalizer.cep.ui-state", { state: peer });
  await p.sync.fetchSharedUiState(writer, true);
  assert.deepEqual(plain(p.sync.readInitialSharedUiState().appearance), { theme: "amber", dim: 39 });
  assert.deepEqual(plain(p.sync.readInitialSharedUiState().clockPrefs), { skin: "neon", hour12: true });
  assert.deepEqual(plain(p.sync.readInitialSharedUiState().detachedPages), ["curve", "media"]);
  firstPost.resolve();
  assert.equal(await flush, true);
  const { requestId, expectedWorkspaceEpoch, clientId, clientRequestSeq, ...rebased } = writes[1];
  assert.notEqual(requestId, writes[0].requestId);
  assert.equal(expectedWorkspaceEpoch, peer.workspaceEpoch);
  assert.deepEqual(writes.map(row => [row.expectedWorkspaceEpoch, row.clientId, row.clientRequestSeq]),
    [[expectedWorkspaceEpoch, p.sync.panelInstanceId, 1], [expectedWorkspaceEpoch, clientId, 2]]);
  assert.equal(clientId, p.sync.panelInstanceId);
  assert.deepEqual(rebased, { baseVersions: { appearance: 2, clockPrefs: 2, detachedPages: 2 },
    baseCommitTokens: Object.fromEntries(['appearance', 'clockPrefs', 'detachedPages'].map(field => [field, peer.fieldCommitTokens[field]])),
    appearancePatch: { dim: 39 },
    clockPrefsPatch: { skin: "neon" }, detachedPagesOps: { add: ["media"], remove: ["clock"] } });
  const disk = await service.get();
  assert.deepEqual(disk.appearance, { theme: "ice", dim: 39 });
  assert.deepEqual(disk.clockPrefs, { skin: "neon", hour12: true });
  assert.deepEqual(disk.detachedPages, ["curve", "media"]);
  other.sync.sendPanelEvent("com.aelocalizer.cep.ui-state", { state: peer });
  await turn();
  assert.deepEqual(plain(p.sync.readInitialSharedUiState().appearance), disk.appearance);
});

test("a lost receipt replays the original CAS, then applies subsequent edits; pagehide hooks run before sending", async t => {
  const env = browser(), pane = env.pane(), service = workspace(t), writes = [];
  const hold = deferred(), started = deferred();
  const writer = { async request(url, method, patch) {
    if (method === "GET") return service.request(url, method);
    writes.push(plain(patch));
    if (writes.length === 1) {
      await service.post(patch); started.resolve(); await hold.promise;
      throw new Error("connection dropped after commit");
    }
    return service.post(patch);
  } };
  await pane.sync.fetchSharedUiState(writer);
  pane.sync.pushSharedUiState(writer, { appearancePatch: { theme: "ice" } });
  const first = pane.sync.flushSharedUiState();
  await started.promise;
  pane.sync.pushSharedUiState(writer, { appearancePatch: { theme: "rose" } });
  hold.resolve();
  assert.equal(await first, false);
  assert.equal(pane.sync.getSharedUiSaveError().fields[0], "appearance");
  pane.sync.registerBeforeFlushHook(final => { if (final) pane.sync.pushSharedUiState(writer, { clockPrefsPatch: { skin: "neon" } }); });
  pane.pagehide();
  assert.equal(await pane.sync.flushSharedUiState(true), true);
  assert.deepEqual(writes[1], writes[0]);
  assert.deepEqual((await service.get()).appearance, { theme: 'rose' });
  assert.deepEqual(writes.at(-1).clockPrefsPatch, { skin: 'neon' });
  assert.equal(pane.sync.getSharedUiSaveError(), null);
  pane.close();
});

test("selection stream rejects an older callback and preserves range and parameter completeness across panels", async () => {
  const env = browser(), a = env.pane(), b = env.pane(), seen = [];
  b.sync.subscribeSelection(update => seen.push(update));
  const old = sample(a, null, "before");
  await env.advance(1);
  const rich = sample(a, "E:/project.aep", "after", true, "workArea");
  assert.equal(a.sync.acceptSelection(rich), true);
  assert.equal(a.sync.acceptSelection(old), false);
  a.sync.sendPanelEvent("com.aelocalizer.cep.selection", old);
  await turn();
  assert.deepEqual(seen.map(x => [x.seq, x.range, x.includeParameters, x.snapshot.project.sessionId]), [[rich.seq, "workArea", true, "after"]]);
  assert.equal(seen[0].snapshot.effects[0].parameters[0].name, "parameter");
  a.close(); b.close();
});

const storageKeys = pane => Array.from({ length: pane.localStorage.length }, (_, i) => pane.localStorage.key(i));
const outboxFiles = root => fs.readdirSync(root).filter(key => key.startsWith('ui-state-pending.') && key.endsWith('.json'));

test('CEP pagehide preserves the in-flight and unsent batches; a sibling recovers the same FIFO IDs after 503', async t => {
  const service = workspace(t), env = browser(service.dataRoot), a = env.pane(), receiving = env.pane();
  const first = deferred(), started = deferred();
  const closed = { async request(url, method, body) {
    if (method === 'GET') return service.get();
    started.resolve(); await first.promise;
    throw Object.assign(new Error('service is draining'), { status: 503, code: 'service_draining' });
  } };
  await a.sync.fetchSharedUiState(closed);
  a.sync.pushSharedUiState(closed, { appearancePatch: { theme: 'amber' } });
  const pending = a.sync.flushSharedUiState();
  await started.promise;
  a.sync.pushSharedUiState(closed, { clockPrefsPatch: { skin: 'neon' } });
  a.pagehide();
  const saved = outboxFiles(service.dataRoot).map(name => JSON.parse(fs.readFileSync(path.join(service.dataRoot, name)))).sort((a, b) => a.order - b.order);
  assert.equal(saved.length, 2);
  assert.equal(saved[1].patch.baseVersions.clockPrefs, 0);
  assert.deepEqual(saved[1].intents.clockPrefs, [{ key: 'skin', value: 'neon', baseline: {
    epoch: saved[1].patch.expectedWorkspaceEpoch, version: 0, token: saved[1].patch.baseCommitTokens.clockPrefs,
  } }]);
  first.resolve();
  assert.equal(await pending, false);
  a.close();
  assert.equal(outboxFiles(service.dataRoot).length, 2);
  const writes = [];
  const adapter = { async request(url, method, body) {
    if (method === 'POST') writes.push(plain(body));
    return service.request(url, method, body);
  } };
  await receiving.sync.fetchSharedUiState(adapter);
  await env.advance(1000);
  assert.deepEqual(writes.map(item => item.requestId), saved.map(item => item.patch.requestId));
  assert.deepEqual(outboxFiles(service.dataRoot), []);
  assert.deepEqual((await service.get()).clockPrefs, { skin: 'neon' });
  receiving.close();
});

test('same-value peer receipt cannot acknowledge an outbox ID or unlock subsequent conflicting intent', async t => {
  const service = workspace(t), env = browser(), pane = env.pane();
  const sent = deferred(), release = deferred();
  let writes = 0;
  const adapter = { async request(url, method, body) {
    if (method === 'POST' && ++writes === 1) { sent.resolve(); return release.promise; }
    return service.request(url, method, body);
  } };
  await pane.sync.fetchSharedUiState(adapter);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'amber' } });
  const running = pane.sync.flushSharedUiState();
  await sent.promise;
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'rose' } });
  const sibling = await service.post({ requestId: 'sibling', appearancePatch: { theme: 'amber' }, baseVersions: { appearance: 0 } });
  release.resolve(sibling);
  assert.equal(await running, false);
  assert.equal(storageKeys(pane).filter(key => key.startsWith('ui-state-pending.')).length, 2);
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.equal(writes, 2, 'the incompatible successor queries its receipt instead of posting');
  assert.deepEqual((await service.get()).appearance, { theme: 'amber' });
  pane.close();
});

test('reset realigns a future cached baseline and discards a late reply from the retired epoch', async t => {
  const old = workspace(t), fresh = workspace(t), env = browser(), pane = env.pane();
  for (const theme of ['violet', 'ice', 'rose']) await old.post({ appearancePatch: { theme } });
  let service = old;
  const started = deferred(), response = deferred(), attempts = [];
  const adapter = { async request(url, method, body) {
    if (method === 'GET') return service.get();
    attempts.push(plain(body));
    if (attempts.length === 1) { const raw = await old.post(body); started.resolve(); await response.promise; return raw; }
    return service.request(url, method, body);
  } };
  await pane.sync.fetchSharedUiState(adapter);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'amber' } });
  const writing = pane.sync.flushSharedUiState();
  await started.promise;
  assert.equal(attempts[0].baseVersions.appearance, 3);
  const rejected = await fresh.post({ requestId: 'future-base', appearancePatch: { theme: 'bad' }, baseVersions: { appearance: 3 } });
  assert.deepEqual(rejected.rejectedFields, ['appearance']);
  service = fresh;
  await pane.sync.fetchSharedUiState(adapter, true);
  response.resolve();
  assert.equal(await writing, false);
  assert.equal(pane.sync.readConfirmedUiState().workspaceEpoch, rejected.workspaceEpoch);
  assert.equal(pane.sync.readConfirmedUiState().revision, 0);
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.equal(attempts[1].baseVersions.appearance, 0);
  assert.deepEqual((await fresh.get()).appearance, { theme: 'amber' });
  pane.close();
});

test('page effects and manual refresh coalesce on the real adapter stamp; the old sample cannot replace a peer', async () => {
  const env = browser(), callbacks = [];
  const a = env.pane({ window: { __adobe_cep__: { evalScript: (_script, callback) => callbacks.push(callback) } } });
  const b = env.pane(), adapter = a.load('adapter').adapter;
  const listeners = {};
  a.window.__adobe_cep__.addEventListener = (type, cb) => { listeners[type] = cb; };
  const seen = [];
  a.sync.subscribeSelection(result => seen.push(result.snapshot.project.sessionId));
  let firstPage = true;
  const schedule = () => ({ priority: 1, nextPollAt: 0 });
  const first = a.sync.samplePanelSelection(adapter, 'layer', false, false, () => firstPage, schedule);
  const abandoned = sample(a, null, 'original');
  firstPage = false;
  await env.advance(2);
  const peer = sample(b, 'E:/new.aep', 'new');
  listeners['com.aelocalizer.cep.selection']({ data: JSON.stringify({ ...peer, senderId: 'other' }) });
  await env.advance(1);
  const second = a.sync.samplePanelSelection(adapter, 'layer', false, false, () => true, schedule);
  assert.equal(callbacks.length, 1);
  callbacks[0](JSON.stringify({ ok: true, data: abandoned.snapshot }));
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.deepEqual(seen, ['new']);
  const background = Promise.allSettled([a.sync.samplePanelSelection(adapter, 'layer', false, false, () => true, schedule)]);
  const manual = a.sync.samplePanelSelection(adapter, 'layer', false, true, () => true, schedule);
  let manualSettled = false;
  void manual.then(() => { manualSettled = true; });
  await env.advance(10001);
  assert.equal(callbacks.length, 2);
  assert.equal(manualSettled, false);
  callbacks[1](JSON.stringify({ ok: true, data: peer.snapshot }));
  assert.equal(await manual, true);
  assert.equal((await background)[0].status, 'rejected');
  a.close(); b.close();
});

test('a sibling receiving the commit marker first keeps the workspace and its receipts', async t => {
  const env = browser(), writer = env.pane(), reader = env.pane();
  t.after(() => { writer.close(); reader.close(); });
  const key = 'aelocalizer-cep-mock-workspace-ui-state-v2';
  const api = reader.load('mock').createMockAdapter();
  const initial = await api.request(route);
  const update = JSON.parse(writer.localStorage.getItem(key));
  update.syncCommit = 'commit-after-tone';
  update.ui.revision++;
  update.ui.appearance = { panelStyle: 'plain', plainTone: 'rose' };
  update.receipts.push({ requestId: 'new-tone', workspaceEpoch: initial.workspaceEpoch,
    revision: update.ui.revision, appliedFields: ['appearance'], rejectedFields: [] });
  writer.localStorage.setItem(key + '-commit', update.syncCommit);
  const reading = api.request(route + '?receipt=new-tone');
  await turn();
  writer.localStorage.setItem(key, JSON.stringify(update));
  const result = await reading;
  assert.equal(result.workspaceEpoch, initial.workspaceEpoch);
  assert.equal(result.appearance.plainTone, 'rose');
  assert.equal(result.receiptLookup.status, 'found');
  assert.equal(result.receiptLookup.receipt.revision, update.ui.revision);
});

test('a durable snapshot rollback changes the mock epoch and invalidates old receipts', async t => {
  const env = browser(), pane = env.pane();
  t.after(() => pane.close());
  const key = 'aelocalizer-cep-mock-workspace-ui-state-v2';
  const api = pane.load('mock').createMockAdapter();
  const initial = await api.request(route);
  const previous = JSON.parse(pane.localStorage.getItem(key));
  previous.receipts.push({ requestId: 'old-tone', workspaceEpoch: initial.workspaceEpoch });
  pane.localStorage.setItem(key, JSON.stringify(previous));
  pane.localStorage.setItem(key + '-commit', 'later-commit');
  const reading = api.request(route);
  await env.advance(16);
  const recovered = await reading;
  assert.notEqual(recovered.workspaceEpoch, initial.workspaceEpoch);
  assert.match(recovered.workspaceEpoch, /^restore:/);
  const result = await api.request(route + '?receipt=old-tone');
  assert.equal(result.receiptLookup.status, 'expired');
});

test('mock receiving pane can locate an effect and a parameter before its own selection read', async () => {
  const env = browser(), a = env.pane(), b = env.pane();
  const mockA = a.load('mock').createMockAdapter(), mockB = b.load('mock').createMockAdapter();
  let shared;
  b.sync.subscribeSelection(event => { shared = event.snapshot; });
  await mockA.selection('layer', true);
  await turn();
  const effect = shared.effects.find(item => item.parameters?.length);
  const parameter = effect.parameters[0];
  assert.equal((await mockB.locateEffect(effect)).selected, true);
  assert.equal((await mockB.locateEffect({ ...effect, parameterPath: parameter.path, parameterMatchName: parameter.matchName })).selected, true);
  a.close(); b.close();
});

test('Mock: the first parameter-rich sibling poll does not invalidate a newly added CC Jaws reference', async t => {
  const env = browser(), a = env.pane(), b = env.pane();
  t.after(() => { a.close(); b.close(); });
  const mockA = a.load('mock').createMockAdapter(), mockB = b.load('mock').createMockAdapter();
  await mockA.selection('layer', false);
  await mockA.request('/localization/effects', 'POST', { action: 'open' });
  await mockA.request('/localization/effects', 'POST', { action: 'add', id: 'CC Jaws' });
  const withJaws = await mockA.selection('layer', false);
  const jaws = withJaws.effects.find(row => row.matchName === 'CC Jaws');
  assert.ok(jaws?.refId);
  assert.equal(jaws.parameters, undefined);
  const polled = await mockB.selection('layer', true);
  const richJaws = polled.effects.find(row => row.matchName === 'CC Jaws');
  assert.equal(polled.selectionToken, withJaws.selectionToken);
  assert.equal(richJaws.refId, jaws.refId);
  assert.ok(polled.effects.some(row => row.parameters?.length), 'sample was enriched even though Mock has no Jaws parameters');
  assert.equal((await mockA.locateEffect(jaws)).selected, true);
});

function timerAdapter(pane, service, view, request = service.request) {
  return { request, async host(method, args, options) {
    assert.equal(method, 'projectIdentity');
    assert.equal(options.timeoutMs, 1800);
    if (view.offline) throw new Error('AE did not answer');
    options.onSample({ seq: pane.sync.nextSampleSequence(), capturedAt: pane.sync.monotonicWallTime() });
    return { project: { path: view.path, sessionId: view.sessionId }, compName: 'Comp' };
  } };
}
const timerState = pane => pane.timer.useProjectTimerSnapshot();

test('same-path reopen is atomic; only confirmed short identity intervals accrue, even with a 12s tutorial gap', async t => {
  const service = workspace(t), env = browser(), a = env.pane();
  t.mock.method(Date, 'now', env.now);
  const view = { path: 'E:/same.aep', sessionId: 'old' };
  a.timer.useProjectTimerTracker(timerAdapter(a, service, view), true);
  await env.advance(1500);
  const previous = timerState(a);
  assert.equal(previous.sessionSeconds, 1.5, JSON.stringify(previous));
  view.offline = true;
  await env.advance(12000);
  assert.equal(timerState(a).currentProjectTotal, previous.currentProjectTotal);
  view.offline = false;
  view.sessionId = 'new';
  await env.advance(1500);
  const reopened = timerState(a);
  assert.equal(reopened.sessionSeconds, 0);
  assert.equal(reopened.currentProjectTotal, previous.currentProjectTotal);
  assert.equal(reopened.identity.sessionId, reopened.sessionId);
  assert.equal(reopened.sessionId, 'new');
  assert.notEqual(reopened.sessionEpoch, previous.sessionEpoch);
  await env.advance(1500);
  assert.equal(timerState(a).sessionId, 'new');
  assert.equal(timerState(a).sessionSeconds, 1.5);
  a.close();
});

test('first save migrates archive key without resetting the session or reminder generation', async t => {
  const service = workspace(t), env = browser(), a = env.pane();
  t.mock.method(Date, 'now', env.now);
  const view = { path: null, sessionId: 'unsaved' };
  a.timer.useProjectTimerTracker(timerAdapter(a, service, view), true);
  await env.advance(1500);
  const before = timerState(a);
  assert.equal(before.currentProjectTotal, 1.5, JSON.stringify(before));
  view.path = 'E:/saved.aep';
  await env.advance(1500);
  const after = timerState(a);
  assert.equal(after.sessionId, before.sessionId);
  assert.equal(after.sessionEpoch, before.sessionEpoch);
  assert.equal(after.ledger.projects['session:unsaved'], undefined);
  assert.equal(after.currentProjectTotal, 3);
  assert.equal(after.sessionSeconds, 3);
  assert.ok(Buffer.byteLength(JSON.stringify((await service.get()).projectTime)) <= 26000);
  a.close();
});

test('checkpoint outbox survives pagehide and the service fences a stale owner at the exact cursor', async t => {
  const service = workspace(t), env = browser(service.dataRoot), a = env.pane(), b = env.pane();
  t.mock.method(Date, 'now', env.now);
  const view = { path: 'E:/work.aep', sessionId: 'one' }, started = deferred(), end = deferred();
  let posts = 0, oldCheckpoint, stale = 0;
  const writeA = async (url, method, body) => {
    if (url.endsWith('timer-checkpoint') && ++posts >= 2) {
      oldCheckpoint = plain(body); started.resolve(); await end.promise;
      throw Object.assign(new Error('service_draining'), { status: 503 });
    }
    return service.request(url, method, body);
  };
  const writeB = async (...args) => {
    try { return await service.request(...args); }
    catch (error) { if (error.code === 'timer_lease_stale') stale++; throw error; }
  };
  a.sync.wireSharedUiState();
  a.timer.useProjectTimerTracker(timerAdapter(a, service, view, writeA), true);
  await env.advance(1500);
  await started.promise;
  a.pagehide();
  assert.ok(fs.readdirSync(service.dataRoot).some(name => name.startsWith('timer-checkpoint-pending.')));
  end.resolve();
  await turn();
  a.close();
  // The other legitimate timer acquired the lease while the first pane's
  // receipt was missing. Its first window cannot include the old interval.
  const takeover = await service.request('/workspace/timer-lease', 'POST', { clientId: 'new-owner', priority: 1 });
  assert.equal(takeover.cursor, oldCheckpoint.expectedCursor);
  await assert.rejects(service.request('/workspace/timer-checkpoint', 'POST', oldCheckpoint), { code: 'timer_lease_stale' });
  b.timer.useProjectTimerTracker(timerAdapter(b, service, view, writeB), true);
  await env.advance(3000);
  assert.ok(stale >= 1);
  assert.equal(timerState(b).cursor, takeover.cursor);
  assert.equal(timerState(b).sessionSeconds, 0);
  assert.ok(!fs.readdirSync(service.dataRoot).some(name => name.startsWith('timer-checkpoint-pending.')));
  await env.advance(4500);
  assert.equal(timerState(b).sessionSeconds, 1.5);
  assert.equal(timerState(b).cursor, takeover.cursor + 1);
  b.close();
});

test('out-of-order resume stays durable while staged, then the service executes pause -> resume', async t => {
  const service = workspace(t), env = browser(), a = env.pane(), b = env.pane();
  t.after(() => { a.close(); b.close(); });
  t.mock.method(Date, 'now', env.now);
  const pause = deferred(), started = deferred(), delivered = [];
  let pausePosts = 0;
  const controlRoute = '/workspace/timer-control';
  const queue = () => storageKeys(a).filter(key => key.startsWith('timer-control-pending.'))
    .map(key => ({ key, ...JSON.parse(a.localStorage.getItem(key)) }));
  const request = async (url, method, body) => {
    if (url === controlRoute && body.action === 'pause') {
      if (++pausePosts > 1) throw new Error('the original renderer already owns this in-flight transport');
      started.resolve(); await pause.promise;
    }
    const raw = await service.request(url, method, body);
    if (url === controlRoute) delivered.push([body.action, raw.status, [...raw.controlAck]]);
    return raw;
  };
  const view = { path: 'E:/x.aep', sessionId: 'work' };
  a.timer.useProjectTimerTracker(timerAdapter(a, service, view, request), true);
  await env.advance(1500);
  const cursor = timerState(a).cursor;
  timerState(a).togglePause();
  await started.promise;
  timerState(a).togglePause();
  const [first, second] = queue();
  assert.deepEqual([first.body.action, second.body.action], ['pause', 'resume']);
  assert.deepEqual([first.body.clientCommandSeq, second.body.clientCommandSeq], [1, 2]);
  assert.equal(first.body.clientId, second.body.clientId);
  assert.equal(first.body.expectedWorkspaceEpoch, (await service.get()).workspaceEpoch);
  // Deliver #2 first, but leave #1 durable while its request is in flight.
  // A sibling must not confuse transport reordering with a lost predecessor.
  a.localStorage.setItem(first.key, JSON.stringify({ ...first, at: second.at + 1 }));
  b.timer.useProjectTimerTracker(timerAdapter(b, service, view, request), true);
  await turn();
  assert.deepEqual(delivered, [['resume', 'staged', []]]);
  assert.deepEqual(queue().map(row => row.id), [first.id, second.id]);
  assert.equal((await service.get()).projectTime.timer.cursor, cursor);
  // Only release the original delivery; close the recovering renderer's copy.
  b.close();
  pause.resolve();
  await env.advance(0);
  assert.deepEqual(delivered.slice(1), [['pause', 'applied', [first.id, second.id]], ['resume', 'applied', [first.id, second.id]]]);
  assert.equal(timerState(a).paused, false);
  assert.equal(timerState(a).cursor, cursor + 2);
  assert.equal((await service.get()).projectTime.timer.paused, false);
  assert.deepEqual(queue(), []);
});

function findNode(tree, predicate) {
  if (!tree || typeof tree !== 'object') return;
  if (Array.isArray(tree)) return tree.map(child => findNode(child, predicate)).find(Boolean);
  return predicate(tree) ? tree : findNode(tree.props?.children, predicate);
}
const byType = (tree, name) => findNode(tree, node => node.type?.name === name);
const label = (tree, value) => findNode(tree, node => node.props?.label === value);
const children = (tree, value) => findNode(tree, node => node.props?.children === value);
const persistentHandoffs = pane => storageKeys(pane).filter(key => key.startsWith('com.aelocalizer.cep.media-handoff.'));

for (const migrate of [false, true]) test(`translation ${migrate ? 'migration' : 'save'} preserves key warnings and reports failed writes`, async t => {
  const pane = browser().pane();
  t.after(() => pane.close());
  const { TranslationSettings } = pane.load('localization-translation');
  const settings = { providers: [], baseUrl: 'https://example.org', model: 'test' };
  const warning = '翻译服务商或服务地址已变化，已停止复用原密钥，请重新配置 API Key。';
  let reply, reads = 0;
  const request = async (url, method, body) => {
    if (method !== 'POST') { reads++; return settings; }
    assert.equal(url, migrate ? '/localization/migration' : '/localization/translation-settings');
    assert.equal(body.action, migrate ? 'translation' : 'save');
    return migrate ? reply : { ...settings, ...reply };
  };
  const panel = pane.mount(() => TranslationSettings({ request }));
  panel.render(); await turn();
  const submit = async result => {
    reply = result;
    if (migrate) byType(panel.render(), 'PathField').props.change('E:/old');
    else findNode(panel.render(), n => n.type === 'input' && n.props.type === 'password').props.onChange({ target: { value: 'new-key' } });
    label(panel.render(), migrate ? '迁入翻译设置' : '保存翻译接口').props.onClick();
    await turn();
    return panel.render();
  };
  assert.ok(children(await submit({ saved: true, message: warning }), warning));
  assert.equal(reads, migrate ? 2 : 1);
  const failed = await submit({ saved: false, error: '写入失败', message: '旧提示' });
  assert.equal(byType(failed, 'InlineError').props.error, '写入失败');
  assert.equal(children(failed, warning), undefined);
  assert.equal(byType(await submit({ saved: false, message: '无法保存' }), 'InlineError').props.error, '无法保存');
  assert.equal(reads, migrate ? 2 : 1);
  assert.ok(children(await submit({ saved: true, message: '   ' }), migrate ? '已迁入翻译设置。' : '翻译设置已保存。'));
});

test('removing a visible tip anchor without pointerout hides the tip and releases the DOM observer', async () => {
  const env = browser();
  let notify;
  class Observer {
    constructor(callback) { this.callback = callback; }
    observe(root, options) { assert.ok(root && options.childList && options.subtree); notify = this.callback; }
    disconnect() { notify = undefined; }
  }
  class Element {
    isConnected = true;
    dataset = { tip: '工具' };
    closest(selector) { return selector === '[data-tip]' ? this : null; }
    hasAttribute(name) { return name === 'data-tip-fast'; }
    getClientRects() { return [{}]; }
  }
  const pane = env.pane({ globals: { Element, PointerEvent: class extends Event {}, MutationObserver: Observer } });
  const view = pane.mount(pane.load('icons').DelayedTips);
  const target = new Element();
  const enter = () => pane.document.dispatchEvent(Object.defineProperty(new Event('focusin'), 'target', { value: target }));
  assert.equal(view.render(), null);
  enter();
  assert.equal(notify, undefined);
  await env.advance(150);
  assert.equal(view.render().props.children, '工具');
  notify();
  assert.ok(view.render());
  target.isConnected = false;
  notify();
  assert.equal(view.render(), null);
  assert.equal(notify, undefined);
  target.isConnected = true;
  enter();
  await env.advance(150);
  assert.ok(view.render());
  pane.close();
  assert.equal(notify, undefined);
});

test('AE instances isolate pending media, library jumps, manual supersession and receipts', async () => {
  const env = browser(), sender = env.pane(), a = env.pane(), b = env.pane();
  const first = '25.1@pid:100', second = '25.1@pid:101';
  const received = [];
  sender.sync.sendMediaHandoff({ jobId: 'job-b', mediaPage: 'matte' }, 'media', second);
  sender.sync.sendLibraryHandoff('folder-b', 'library', second);
  const pending = storageKeys(sender).map(key => [key, sender.localStorage.getItem(key)]);
  const mediaA = a.sync.subscribeMediaHandoffs('media', async msg => { received.push(msg.jobId); return 'done'; }, first);
  const libraryA = a.sync.subscribeLibraryHandoffs('library', folder => received.push(folder), first);
  await turn();
  assert.deepEqual(received, []);
  assert.deepEqual(storageKeys(sender).map(key => [key, sender.localStorage.getItem(key)]), pending);
  mediaA.supersede();
  sender.sync.sendMediaHandoff({ jobId: 'job-a', mediaPage: 'scene' }, 'media', first);
  sender.sync.sendLibraryHandoff('folder-a', 'library', first);
  await turn();
  assert.deepEqual(received, ['job-a', 'folder-a']);
  for (const [key, value] of pending) assert.equal(sender.localStorage.getItem(key), value);
  const records = name => storageKeys(sender).filter(key => key.startsWith(name + '.'))
    .map(key => JSON.parse(sender.localStorage.getItem(key)).hostKey).sort();
  assert.deepEqual(records('media-handoff-receipt'), [first]);
  assert.deepEqual(records('media-handoff-watermark'), [first]);
  const mediaB = b.sync.subscribeMediaHandoffs('media', async msg => { received.push(msg.jobId); return 'done'; }, second);
  const libraryB = b.sync.subscribeLibraryHandoffs('library', folder => received.push(folder), second);
  await turn();
  assert.deepEqual(received, ['job-a', 'folder-a', 'job-b', 'folder-b']);
  assert.deepEqual(records('media-handoff-receipt'), [first, second]);
  assert.deepEqual(records('media-handoff-watermark'), [first, second]);
  assert.equal(persistentHandoffs(b).length, 0);
  mediaA.close(); libraryA.close();
  sender.sync.sendMediaHandoff({ jobId: 'legacy', mediaPage: 'scene' });
  await turn();
  assert.equal(received.at(-1), 'legacy');
  mediaB.close(); libraryB.close();
  a.close(); b.close(); sender.close();
});

test('coverage tile sends suite ID independently from text, and clearing the badge retains text', async () => {
  const pane = browser().pane(), calls = [];
  const { DictionaryWorkspace } = pane.load('localization-dictionary');
  const route = require('../../local/localization-routes.cjs').createRoutes(async input => {
    if (input.command === 'names') calls.push(input);
    return { rows: [] };
  });
  const suite = { id: 'adobe', label: 'Adobe 原生效果', total: 3, translated: 2, coverage: 2 / 3 };
  const request = async url => {
    if (url === '/localization/coverage') return { totalEffects: 3, translatedEffects: 2, suites: [suite] };
    const [pathname, query] = url.split('?');
    return route('GET', pathname, undefined, query);
  };
  const view = pane.mount(() => DictionaryWorkspace({ request }));
  view.render();
  await turn();
  await findNode(view.render(), row => row.props?.className === 'coverage-suite-tile').props.onClick();
  assert.deepEqual(calls.at(-1), { command: 'names', query: '', suite: 'adobe' });
  byType(view.render(), 'SearchBox').props.change('Glow & light');
  await byType(view.render(), 'SearchBox').props.search();
  assert.deepEqual(calls.at(-1), { command: 'names', query: 'Glow & light', suite: 'adobe' });
  const badge = tree => findNode(tree, row => row.props?.className === 'coverage-suite-filter');
  const clear = badge(view.render());
  assert.ok(children(clear, suite.label));
  await clear.props.onClick();
  assert.deepEqual(calls.at(-1), { command: 'names', query: 'Glow & light' });
  assert.equal(badge(view.render()), undefined);
  pane.close();
});

async function bootApp(env, pane, adapter) {
  const app = pane.mountApp(adapter);
  app.render();
  await env.advance(0); // sample selection
  app.render();
  await turn(); // connect
  app.render();
  await env.advance(0); // first runtime poll
  app.render();
  return app;
}

function dragPanel(t, view = 'panel') {
  const env = browser(), calls = [];
  const pane = env.pane({ window: { __adobe_cep__: {
    getExtensionId: () => 'com.aelocalizer.cep.' + view,
    evalScript(script, reply) {
      const { method, args } = JSON.parse(JSON.parse(script.slice(script.indexOf('(') + 1, -1)));
      calls.push({ method, args, reply,
        ok: data => reply(JSON.stringify({ ok: true, data })),
        fail: code => reply(JSON.stringify({ ok: false, error: { code, message: 'AE ' + code } })) });
    },
  } } });
  t.after(() => pane.close());
  const adapter = pane.load('adapter').adapter;
  const snapshot = id => sample(pane, null, id, true).snapshot;
  // Exercise the CEP bridge without starting the local service or its independent polls.
  const mount = () => pane.mountApp({ ...adapter, connect: () => deferred().promise });
  return { env, pane, calls, adapter, snapshot, mount };
}

for (const [view, component, interval = 1000] of [['panel', 'Home'], ['localization', 'Localization'],
  ['media', 'Media'], ['library', 'Library'], ['curve', 'Tools'], ['tools', 'Tools'], ['clock', 'ClockStudio', 4500]]) {
  test('timeline drag holds the cached selection and resumes after release in ' + view, async t => {
    const { env, pane, calls, snapshot, mount } = dragPanel(t, view);
    const app = mount();
    const read = () => {
      const tree = app.render(), props = byType(tree, component).props;
      assert.equal(findNode(tree, n => n.props?.className === 'connection-error'), undefined);
      assert.ok(!props.refreshing);
      return props.selection;
    };
    app.render();
    await env.advance(0);
    assert.equal(calls[0].method, 'selection');
    assert.equal(calls[0].args.includeParameters, component === 'Localization');
    calls[0].ok(snapshot('before'));
    await turn();
    const cached = read();
    assert.equal(cached.project.sessionId, 'before');
    pane.window.dispatchEvent(new Event('focus'));
    await env.advance(0);
    assert.equal(read(), cached);
    await env.advance(10001);
    assert.equal(read(), cached);
    pane.window.dispatchEvent(new Event('focus'));
    await env.advance(20000);
    assert.equal(read(), cached);
    assert.equal(calls.length, 2);
    calls[1].ok(snapshot('expired'));
    await env.advance(0);
    assert.equal(read(), cached);
    assert.equal(calls.length, 3);
    calls[2].ok(snapshot('released'));
    await turn();
    assert.equal(read().project.sessionId, 'released');
    await env.advance(interval - 1);
    assert.equal(calls.length, 3);
    await env.advance(1);
    assert.equal(calls.length, 4);
  });
}

test('repeated busy replies back off across focus events, then success restores the normal interval', async t => {
  const { env, pane, calls, snapshot, mount } = dragPanel(t);
  const app = mount();
  app.render();
  await env.advance(0);
  calls[0].ok(snapshot('original'));
  await env.advance(1000);
  for (const [index, code, delay] of [[1, 'host_read_timeout', 1000], [2, 'host_read_pending', 2000], [3, 'host_read_pending', 4000]]) {
    calls[index].fail(code);
    await turn();
    pane.window.dispatchEvent(new Event('focus'));
    await env.advance(delay - 1);
    assert.equal(calls.length, index + 1);
    const tree = app.render(), props = byType(tree, 'Home').props;
    assert.equal(props.selection.project.sessionId, 'original');
    assert.equal(props.refreshing, false);
    assert.equal(label(tree, '重新连接'), undefined);
    await env.advance(1);
    assert.equal(calls.length, index + 2);
  }
  calls[4].ok(snapshot('next'));
  await env.advance(1000);
  assert.equal(byType(app.render(), 'Home').props.selection.project.sessionId, 'next');
  assert.equal(calls.length, 6);
});

test('late script errors remain visible and only an explicit refresh enters the loading state', async t => {
  const { env, calls, snapshot, mount } = dragPanel(t);
  const app = mount();
  app.render();
  await env.advance(0);
  calls[0].ok(snapshot('cached'));
  await env.advance(11001);
  calls[1].fail('host_error');
  await turn();
  assert.ok(children(app.render(), 'AE host_error'));
  byType(app.render(), 'Home').props.refresh();
  app.render();
  await env.advance(10001);
  assert.equal(byType(app.render(), 'Home').props.refreshing, true);
  calls[2].reply('EvalScript error.');
  await turn();
  assert.ok(children(app.render(), 'AE 脚本未加载或无法执行。'));
  assert.equal(byType(app.render(), 'Home').props.refreshing, false);
  await env.advance(1000);
  calls[3].ok(snapshot('restored'));
  await turn();
  assert.equal(label(app.render(), '重新连接'), undefined);
});

test('a post-write poll stays silent if the late callback is still busy', async t => {
  const { env, calls, adapter, snapshot, mount } = dragPanel(t, 'media');
  const app = mount();
  app.render();
  await env.advance(0);
  calls[0].ok(snapshot('cached'));
  await turn();
  const media = () => byType(app.render(), 'Media').props;
  const write = media().applyMarkers({ id: 'markers', selection: media().selection }, {});
  assert.equal(calls[1].method, 'applyMarkers');
  calls[1].ok({ applied: 1 });
  await write;
  app.render();
  await env.advance(10001);
  assert.equal(media().refreshing, false);
  await assert.rejects(adapter.selection('workArea', false, { timeoutMs: 10000 }), { code: 'host_read_pending' });
  assert.equal(calls.length, 3);
  calls[2].fail('host_read_pending');
  await env.advance(999);
  assert.equal(label(app.render(), '重新连接'), undefined);
  assert.equal(media().selection.project.sessionId, 'cached');
  assert.equal(calls.length, 3);
  await env.advance(1);
  calls[3].ok(snapshot('ready'));
  await turn();
  assert.equal(media().selection.project.sessionId, 'ready');
});

test('curve selection polling updates late targets without loading their curves and preserves errors', async t => {
  const { env, pane, calls, adapter } = dragPanel(t, 'curve');
  const { Tools } = pane.load('tools');
  const panel = pane.mount(() => Tools({ host: adapter.host, curvePage: true }));
  const graph = () => findNode(panel.render(), n => n.props?.onCommit && n.props?.onRead).props;
  const target = x1 => ({ token: 'curve-' + x1, properties: [{ id: 'pos', keys: [1, 2], canEase: true }],
    curve: { x1, x2: .67, y1: 0, y2: 1 } });
  graph();
  await env.advance(120);
  assert.equal(calls[0].args.includeCurve, false);
  calls[0].ok(target(.3));
  await env.advance(800);
  const before = graph();
  assert.equal(before.curve.x1, .33);
  assert.match(before.targetKey, /:curve-0\.3$/);
  await env.advance(15000);
  assert.equal(calls.length, 2);
  assert.equal(graph().curve, before.curve);
  assert.equal(graph().targetKey, before.targetKey);
  assert.equal(byType(panel.render(), 'SelectionBar').props.loading, false);
  assert.equal(findNode(panel.render(), n => n.props?.role === 'status').props.children, '');
  calls[1].ok(target(.4));
  await turn();
  assert.match(graph().targetKey, /:curve-0\.4$/);
  assert.equal(graph().curve, before.curve);
  await env.advance(8801);
  calls[2].fail('host_error');
  await turn();
  assert.ok(children(panel.render(), 'AE host_error'));
  await env.advance(800);
  calls[3].ok(target(.5));
  await turn();
  assert.equal(children(panel.render(), 'AE host_error'), undefined);
  graph().onCommit(target(.6).curve);
  await turn();
  assert.equal(calls[4].method, 'applyCurve');
  calls[4].fail('host_read_timeout');
  await env.advance(120);
  calls[5].ok(target(.5));
  await turn();
  assert.ok(children(panel.render(), 'AE host_read_timeout'));
});

test('timed writes are never coalesced or classified as read backoff', async t => {
  const { env, pane, calls, adapter } = dragPanel(t);
  const write = () => adapter.host('applyLayerTool', { action: 'rename' }, { timeoutMs: 80 });
  const timed = assert.rejects(write(), error => error.code === 'host_write_timeout' &&
    error.outcomeUnknown && !pane.sync.isHostBusyError(error));
  const failed = assert.rejects(write(), { code: 'host_error' });
  assert.equal(calls.length, 2);
  calls[1].fail('host_error');
  await env.advance(80);
  await Promise.all([timed, failed]);
  calls[0].ok({ applied: 1 });
  assert.equal(calls.length, 2);
});

test('project identity skips blocked intervals without blocking controls or hiding late errors', async t => {
  const { env, pane, calls, adapter } = dragPanel(t, 'clock');
  t.mock.method(Date, 'now', env.now);
  const service = workspace(t);
  pane.timer.useProjectTimerTracker({ host: adapter.host, request: service.request }, true);
  await turn();
  assert.equal(calls[0].method, 'projectIdentity');
  const identity = { project: { path: 'E:/test.aep', sessionId: 'test' }, compName: 'Comp' };
  calls[0].ok(identity);
  await env.advance(1500);
  calls[1].ok(identity);
  await env.advance(15000);
  assert.equal(calls.length, 3);
  assert.equal(timerState(pane).sessionSeconds, 1.5);
  assert.equal(timerState(pane).error, '');
  timerState(pane).togglePause();
  await turn();
  assert.equal(timerState(pane).paused, true);
  calls[2].fail('host_error');
  await env.advance(1500);
  assert.equal(timerState(pane).error, 'AE host_error');
  await env.advance(1500);
  calls[3].ok(identity);
  await turn();
  assert.equal(timerState(pane).error, '');
  assert.equal(timerState(pane).sessionSeconds, 1.5);
});

test('localization confirms both switches promptly without polling jobs or reporting success early', async t => {
  const env = browser(), pane = env.pane({ window: { location: { search: '?view=localization' } } });
  t.after(() => pane.close());
  const base = pane.load('mock').createMockAdapter();
  let state = 'stopped', ack, reads = 0, jobs = 0, props;
  const app = await bootApp(env, pane, { ...base,
    async jobs(cursor) { jobs++; return base.jobs(cursor); },
    async localization(action) {
      if (action) {
        assert.equal(action, state === 'stopped' ? 'start' : 'stop');
        await ack.promise;
        state = action === 'start' ? 'starting' : 'stopping';
      } else reads++;
      return { state };
    },
  });
  const view = pane.mount(() => pane.load('localization').Localization(props));
  const render = () => {
    props = byType(app.render(), 'Localization').props;
    return view.render();
  };
  const badge = () => findNode(render(), n => n.props?.role === 'status').props.children;
  const initialJobs = jobs;
  for (const [button, pending, final, text] of [
    ['启用汉化', '正在启用', 'running', '运行中'],
    ['停用并恢复原文', '正在停用', 'stopped', '已停用'],
  ]) {
    ack = deferred();
    const click = label(render(), button).props.onClick();
    assert.equal(badge(), pending);
    ack.resolve();
    await click;
    await env.advance(120);
    assert.equal(badge(), pending);
    state = final;
    await env.advance(40);
    assert.equal(badge(), text);
    const settled = reads;
    await env.advance(500);
    assert.equal(reads, settled);
  }
  assert.equal(jobs, initialJobs);
});

test('localization ignores an older read and pauses confirmation when the panel is hidden', async t => {
  const env = browser(), pane = env.pane({ window: { location: { search: '?view=localization' } } });
  t.after(() => pane.close());
  const stale = deferred(), pending = deferred();
  let reads = 0;
  const app = await bootApp(env, pane, { ...pane.load('mock').createMockAdapter(),
    async localization(action) {
      if (action) return { state: 'starting' };
      reads++;
      if (reads === 1) return { state: 'stopped' };
      if (reads === 2) return stale.promise;
      if (reads === 3) return pending.promise;
      return { state: 'error', message: '引擎未就绪' };
    },
  });
  const props = () => byType(app.render(), 'Localization').props;
  pane.window.dispatchEvent(new Event('focus'));
  await env.advance(0);
  assert.equal(reads, 2);
  await props().updateState('start');
  stale.resolve({ state: 'stopped' });
  await env.advance(500);
  assert.equal(props().state.state, 'starting');
  assert.equal(reads, 3);
  pane.visible(false);
  pending.resolve({ state: 'starting' });
  await env.advance(1000);
  assert.equal(reads, 3);
  pane.visible(true);
  await env.advance(0);
  assert.equal(props().state.message, '引擎未就绪');
  await env.advance(500);
  assert.equal(reads, 4);
});

test('job polling reuses unchanged results, merges progress and drops deleted rows without a deep comparison', async t => {
  const env = browser(), pane = env.pane({ window: { location: { search: '?view=media' } } });
  t.after(() => pane.close());
  const base = pane.load('mock').createMockAdapter(), cursors = [];
  const done = { id: 'audio', kind: 'audio', state: 'completed', options: {}, selection: await base.selection('layer') };
  const live = { ...done, id: 'processing', state: 'running', progress: 0 };
  let visited = 0;
  Object.defineProperty(done, 'results', { enumerable: true, get() { visited++; return []; } });
  const pages = [
    { revision: 2, jobs: [live, done] }, { revision: 2, unchanged: true },
    { revision: 3, order: [live.id, done.id], jobs: [{ ...live, progress: 0.6 }] },
    { revision: 4, order: [live.id], jobs: [] },
  ];
  const app = await bootApp(env, pane, { ...base, async jobs(cursor) {
    cursors.push(plain(cursor));
    return { instance: 'daemon', ...pages.shift() };
  } });
  const media = () => byType(app.render(), 'Media').props;
  const history = media().jobs;
  assert.equal(history[0], done);
  await env.advance(900);
  assert.equal(media().jobs, history);
  await env.advance(900);
  assert.equal(media().jobs, history);
  await env.advance(900);
  assert.equal(media().jobs.length, 0);
  assert.deepEqual(cursors, [{ revision: 0 }, ...[2, 2, 3].map(revision => ({ revision, instance: 'daemon' }))]);
  assert.equal(visited, 0);
});

test('panel reopen checks the original session and source before claiming a persisted delivery exactly once', async t => {
  const env = browser(), events = [], view = { window: { location: { search: '?view=media' } } };
  const sender = env.pane(view), submitting = sender.load('mock').createMockAdapter();
  const app = await bootApp(env, sender, submitting);
  const media = () => byType(app.render(), 'Media').props;
  await media().submit('enhance', {}, { delivery: 'replace' });
  const [job] = await submitting.jobs();
  assert.deepEqual(plain(job.delivery), { mode: 'replace', projectSessionId: job.selection.project.sessionId,
    projectPath: job.selection.project.path });
  sender.close();
  const key = 'aelocalizer-cep-mock-job:' + job.id;
  const result = { ...job, state: 'completed', progress: 1,
    results: [{ layerId: 1, artifacts: [{ mediaType: 'video', path: 'E:/result.mp4' }] }] };
  async function reopen(project, verified = true) {
    const pane = env.pane(view), base = pane.load('mock').createMockAdapter();
    t.after(() => pane.close());
    const adapter = { ...base, async selection(...args) { return { ...await base.selection(...args), project }; },
      async host(method, args, options) {
        if (method === 'verifyMediaSelection') { events.push(['verify', args.selection.composition.id, args.selection.layers[0].id]); return { verified }; }
        if (method === 'applyMediaOutputs') events.push(['write', args.mode]);
        return base.host(method, args, options);
      }, async request(url, ...args) {
        if (url.endsWith('/claim') || url.endsWith('/delivered')) events.push(url.split('/').pop());
        return base.request(url, ...args);
      } };
    const panel = await bootApp(env, pane, adapter);
    await turn(); await env.advance(0); panel.render();
    label(panel.render(), '任务中心').props.onClick();
    const row = byType(panel.render(), 'JobRow');
    return { pane, row: row.props, saved: JSON.parse(pane.localStorage.getItem(key)) };
  }
  sender.localStorage.setItem(key, JSON.stringify(result));
  for (const changed of [{ sessionId: 'different' }, { path: 'E:/other.aep' }, { sessionId: '' }]) {
    const blocked = await reopen({ ...job.selection.project, ...changed });
    assert.match(blocked.row.deliveryError, /原 AE 工程会话/);
    assert.deepEqual(blocked.saved, plain(result));
    assert.deepEqual(events, []);
    blocked.pane.close();
  }
  const stale = await reopen(job.selection.project, false);
  assert.match(stale.row.deliveryError, /来源合成或图层/);
  assert.deepEqual(events.splice(0), [['verify', 1, 1]]);
  assert.deepEqual(stale.saved, plain(result));
  stale.pane.close();
  const restored = await reopen(job.selection.project);
  assert.deepEqual(events.splice(0), [['verify', 1, 1], 'claim', ['write', 'replace'], 'delivered']);
  assert.equal(restored.saved.deliveryCompleted, true);
  restored.pane.close();
  await reopen(job.selection.project);
  assert.deepEqual(events, []);
});

test('restored imports, matte replacement, original captions and split archives retain their own targets', async t => {
  const env = browser();
  for (const mode of ['overlay', 'replaceMatte', 'captions', 'archive']) {
    const pane = env.pane({ window: { location: { search: '?view=media' } } });
    t.after(() => pane.close());
    const base = pane.load('mock').createMockAdapter(), events = [];
    const selection = await base.selection('layer');
    const delivery = { mode, projectSessionId: selection.project.sessionId, projectPath: selection.project.path };
    const matteTarget = { projectSessionId: delivery.projectSessionId, compId: 1, layerId: 1 };
    const splitFolder = { folderName: '转场', sourceAssetId: 'source' };
    const artifact = { path: 'E:/clip.mp4', mediaType: mode === 'replaceMatte' ? 'sequence' : 'video' };
    const job = { id: mode, kind: 'sceneExport', state: 'completed', options: {}, selection, delivery,
      results: [{ layerId: 1, artifacts: [artifact] }] };
    if (mode === 'overlay' || mode === 'archive') {
      job.selection = { ...selection, detached: true, project: { sessionId: 'independent', path: null } };
      if (mode === 'archive') delivery.splitFolder = splitFolder;
    } else if (mode === 'captions') {
      job.kind = 'transcribe';
      delivery.targets = 'original';
      job.results = [{ layerId: 1, captions: [{ start: 0, end: 1, text: '原文' }] }];
    } else {
      job.kind = 'matte';
      job.options.retouch = { jobId: 'source', layerId: 8 };
      delivery.matteTarget = matteTarget;
      job.matteSequence = { path: 'E:/old.png', mediaType: 'sequence' };
    }
    const key = 'aelocalizer-cep-mock-job:' + mode;
    pane.localStorage.setItem(key, JSON.stringify(job));
    const adapter = { ...base, async host(method, args, options) {
      if (method === 'importFiles') events.push([method, args.projectSessionId]);
      if (method === 'replaceMatteLayer') { events.push([method, plain(args.target)]); return { applied: 1, matteReplaced: true }; }
      if (method === 'applySubtitles') events.push([method, args.results[0].cues[0].text]);
      return base.host(method, args, options);
    }, async request(url, method, body, options) {
      if (url === '/library/save-folder') events.push([url, plain(body)]);
      return base.request(url, method, body, options);
    } };
    if (mode === 'replaceMatte') {
      await assert.rejects(pane.load('job-delivery').deliverOnce({ ...adapter,
        selection: async () => ({ ...selection, layers: [{ id: 22 }] }) }, job, async () => events.push('wrong')), /抠图序列图层/);
      assert.equal(JSON.parse(pane.localStorage.getItem(key)).deliveryClaim, undefined);
    }
    const panel = await bootApp(env, pane, adapter);
    await turn(); await env.advance(0); panel.render();
    const expected = { overlay: ['importFiles', delivery.projectSessionId], replaceMatte: ['replaceMatteLayer', matteTarget],
      captions: ['applySubtitles', '原文'], archive: ['/library/save-folder', { paths: [artifact.path], ...splitFolder }] };
    assert.deepEqual(events, [expected[mode]]);
    const saved = JSON.parse(pane.localStorage.getItem(key));
    assert.equal(saved.deliveryCompleted, true);
    assert.equal(saved.deliveredToAe, mode !== 'archive');
    pane.close();
  }
});

test('translation delivery survives the transcription handoff and never replays an unconfirmed AE write', async t => {
  const env = browser(), view = { window: { location: { search: '?view=media' } } };
  const pane = env.pane(view), base = pane.load('mock').createMockAdapter();
  t.after(() => pane.close());
  const app = await bootApp(env, pane, base);
  await byType(app.render(), 'Media').props.translateCaptions({ recognition: 'auto', targets: ['ja', 'en'] });
  const [transcribe] = await base.jobs();
  assert.deepEqual(plain(transcribe.delivery.targets), ['ja', 'en']);
  const record = id => 'aelocalizer-cep-mock-job:' + id;
  const captions = [{ start: 0, end: 1, text: '原文' }];
  const complete = (job, versions) => pane.localStorage.setItem(record(job.id), JSON.stringify({
    ...job, state: 'completed', results: [{ layerId: 1, captions, versions }],
  }));
  complete(transcribe);
  pane.close();
  const second = env.pane(view), translator = second.load('mock').createMockAdapter();
  t.after(() => second.close());
  await bootApp(env, second, translator);
  await turn();
  const tasks = await translator.jobs();
  assert.equal(tasks.find(row => row.id === transcribe.id).deliveryCompleted, true);
  const translated = tasks.find(row => row.kind === 'subtitleTranslation');
  assert.deepEqual(plain(translated.delivery.targets), ['ja', 'en']);
  complete(translated, translated.delivery.targets.map(language => ({ language, captions })));
  second.close();
  const writes = [];
  for (let i = 0; i < 2; i++) {
    const next = env.pane(view), service = next.load('mock').createMockAdapter();
    t.after(() => next.close());
    const panel = await bootApp(env, next, { ...service, async host(method, args, opts) {
      if (method === 'applySubtitles') writes.push(plain(args.results.map(row => row.locale)));
      return service.host(method, args, opts);
    }, async request(url, ...args) {
      if (url.endsWith('/delivered')) throw new Error('回执写入失败');
      return service.request(url, ...args);
    } });
    await turn(); await env.advance(0); panel.render();
    const pending = JSON.parse(next.localStorage.getItem(record(translated.id)));
    assert.ok(pending.deliveryClaim);
    assert.equal(pending.deliveryCompleted, undefined);
    assert.deepEqual(writes, [['ja', 'en']]);
    next.close();
  }
});

test('AE imports mark delivered jobs without waiting for the marker or discarding successful receipts', async t => {
  const env = browser(), pane = env.pane({ window: { location: { search: '?view=media' } } });
  t.after(() => pane.close());
  const base = pane.load('mock').createMockAdapter(), events = [], marker = deferred();
  const warn = t.mock.method(console, 'warn');
  const adapter = { ...base, async host(method, ...args) {
    if (method === 'applyMediaOutputs') { events.push(method); return { applied: 1 }; }
    if (method === 'importFiles') { events.push(method); return { imported: 1 }; }
    return base.host(method, ...args);
  }, async request(url, method, ...args) {
    if (url.endsWith('/delivered')) { events.push([url, method]); return marker.promise; }
    return base.request(url, method, ...args);
  } };
  const app = await bootApp(env, pane, adapter);
  const media = () => byType(app.render(), 'Media').props;
  const results = [{ layerId: 1, artifacts: [{ mediaType: 'video', path: 'E:/result.mp4' }] }];
  for (const detached of [false, true]) {
    const id = (detached ? 'b' : 'a').repeat(32);
    const done = media().importOutputs({ id, selection: { detached } }, results);
    await turn();
    assert.equal(media().working, false);
    await done;
    assert.deepEqual(events.splice(0), [detached ? 'importFiles' : 'applyMediaOutputs', ['/jobs/' + id + '/delivered', 'POST']]);
    assert.equal(media().captionReceipt(id).applied, 1);
  }
  const failure = new Error('marker unavailable');
  marker.resolve(Promise.reject(failure));
  await turn();
  assert.equal(warn.mock.calls.filter(call => call.arguments.includes(failure)).length, 2);
  assert.equal(media().captionReceipt('a'.repeat(32)).applied, 1);
  assert.ok(!media().error);
});

test('finished interpolation and upscale request precomposition with time remapping, excluding previews and ordinary imports', async t => {
  const env = browser(), pane = env.pane({ window: { location: { search: '?view=media' } } });
  t.after(() => pane.close());
  const base = pane.load('mock').createMockAdapter(), calls = [];
  const app = await bootApp(env, pane, { ...base, async host(method, args, options) {
    if (method === 'applyMediaOutputs' || method === 'importFiles') {
      calls.push([method, args.enhanced, args.mode]);
      return { applied: 1, imported: 1, itemIds: [15], timeMapped: args.enhanced ? 1 : undefined };
    }
    return base.host(method, args, options);
  }, async request(url, ...args) {
    if (url.endsWith('/delivered')) return { delivered: true };
    return base.request(url, ...args);
  } });
  const media = () => byType(app.render(), 'Media').props;
  const results = [{ layerId: 1, artifacts: [{ mediaType: 'video', path: 'E:/result.mp4' }] }];
  let index = 0;
  for (const [kind, options, mapped] of [
    ['enhance', { fps: 60 }, true], ['enhance', { scale: 2 }, true],
    ['enhance', { fps: 60, scale: 4 }, true], ['enhance', { deduplicate: 'repair' }, true],
    ['enhance', { fps: 60, preview: true }, undefined], ['enhance', { fps: 0, scale: 0 }, undefined],
    ['audio', { fps: 60 }, undefined], ['matte', { scale: 2 }, undefined],
  ]) {
    for (const detached of [false, true]) {
      const id = (++index).toString(16).padStart(32, '0');
      await media().importOutputs({ id, kind, options, selection: { detached } }, results);
      await turn();
      assert.deepEqual(calls.splice(0), [[detached ? 'importFiles' : 'applyMediaOutputs', mapped, detached ? undefined : 'overlay']]);
      assert.equal(media().captionReceipt(id).timeMapped, mapped ? 1 : undefined);
    }
  }
});

test('media cold start retains job handoff until real location, retries transport errors and acknowledges invalid media', async () => {
  const env = browser(), sender = env.pane(), media = env.pane({ window: { location: { search: '?view=media' } } });
  const base = media.load('mock').createMockAdapter(), link = deferred(), jobResult = deferred();
  const job = { id: 'job-1', kind: 'sceneExport', state: 'completed', progress: 1, options: {}, selection: sample(media, null, 'x').snapshot };
  const probe = { duration: 6, frameRate: 24, hasVideo: true, hasAudio: false };
  let jobReads = 0, probes = 0;
  const adapter = { ...base, connect: () => link.promise, async request(url, method, body) {
    if (url === '/jobs/job-1') { jobReads++; return jobResult.promise; }
    if (url === '/media/probe') {
      if (body.path.endsWith('missing.mp4')) throw Object.assign(new Error('文件不存在'), { code: 'source_missing', status: 404 });
      if (++probes === 1) throw new TypeError('connection reset');
      return probe;
    }
    return base.request(url, method, body);
  } };
  const handoff = payload => sender.sync.sendMediaHandoff(payload);
  handoff({ jobId: job.id, mediaPage: 'scene' });
  const app = await bootApp(env, media, adapter);
  assert.equal(persistentHandoffs(media).length, 1);
  assert.equal(jobReads, 0);
  link.resolve(await base.connect()); await turn(); app.render(); await turn();
  assert.equal(jobReads, 1);
  assert.equal(persistentHandoffs(media).length, 1);
  jobResult.resolve(job); await turn();
  assert.equal(byType(app.render(), 'Media').props.job.id, job.id);
  assert.equal(persistentHandoffs(media).length, 0);
  handoff({ asset: { id: 'a', path: 'E:/retry.mp4', name: 'retry' }, mediaPage: 'scene' });
  await turn();
  assert.equal(persistentHandoffs(media).length, 1);
  assert.equal(probes, 1);
  await env.advance(2000);
  assert.equal(probes, 2);
  assert.equal(byType(app.render(), 'Media').props.selection.layers[0].sourcePath, 'E:/retry.mp4');
  assert.equal(persistentHandoffs(media).length, 0);
  handoff({ asset: { id: 'b', path: 'E:/missing.mp4', name: 'missing' }, mediaPage: 'scene' });
  await turn();
  assert.equal(persistentHandoffs(media).length, 0);
  assert.ok(findNode(app.render(), node => typeof node.props?.children === 'string' && node.props.children.includes('文件不存在')));
  sender.close(); media.close();
});

test('matte reference and submission share the video interval while audio keeps the full file', async () => {
  const env = browser(), media = env.pane({ window: { location: { search: '?view=media' } } });
  const base = media.load('mock').createMockAdapter();
  let submitted;
  const app = await bootApp(env, media, { ...base, async host(method, args, options) {
    if (method === 'pickFiles') return { paths: ['E:/offset.mp4'] };
    return base.host(method, args, options);
  }, async request(url, method, body) {
    if (url === '/media/probe') return {
      duration: 4, videoStartOffset: 1, videoDuration: 3, frameRate: 25,
      hasVideo: true, hasAudio: true, sourceFileSize: 1024,
    };
    if (url === '/jobs' && method === 'POST') {
      submitted = body;
      return { ...body, id: 'reference', state: 'queued' };
    }
    return base.request(url, method, body);
  } });
  const props = () => byType(app.render(), 'Media').props;
  await props().selectFiles();
  props().changePage('matte');
  const view = props().selection, [video] = view.layers;
  assert.deepEqual([video.sourceIn, video.sourceOut, video.rangeEnd, video.outPoint], [1, 3, 2, 2]);
  await props().submit('matte', { mode: 'track', preview: true, pickFrame: true });
  assert.equal(media.load('subtitles').sameSources(view, submitted.selection), true);
  props().changePage('audio');
  const [audio] = props().selection.layers;
  assert.deepEqual([audio.sourceIn, audio.sourceOut, audio.rangeEnd], [0, 4, 4]);
  media.close();
});

test('hot media probes cannot overwrite a manual pick or a manual clear', async () => {
  const env = browser(), sender = env.pane(), media = env.pane({ window: { location: { search: '?view=media' } } });
  const base = media.load('mock').createMockAdapter(), a = deferred(), b = deferred();
  const probed = [];
  const probe = { duration: 6, frameRate: 24, hasVideo: true, hasAudio: true };
  const adapter = { ...base, async host(method, args, options) {
    if (method === 'pickFiles') return { paths: ['E:/manual.mp4'] };
    return base.host(method, args, options);
  }, async request(url, method, body) {
    if (url === '/media/probe') {
      probed.push(body.path);
      return body.path.includes('first') ? a.promise : body.path.includes('second') ? b.promise : probe;
    }
    return base.request(url, method, body);
  } };
  const app = await bootApp(env, media, adapter);
  const props = () => byType(app.render(), 'Media').props;
  sender.sync.sendMediaHandoff({ asset: { id: 'first', path: 'E:/first.mp4', name: 'first' }, mediaPage: 'scene' });
  await turn();
  await props().selectFiles();
  a.resolve(probe); await turn();
  assert.equal(props().selection.layers[0].sourcePath, 'E:/manual.mp4');
  assert.equal(persistentHandoffs(media).length, 0, 'superseded probe is removed, not acknowledged as adoption');
  assert.equal(media.localStorage.getItem('media-handoff-receipt.media'), null);
  assert.equal(JSON.parse(media.localStorage.getItem('media-handoff-watermark.media')).superseded, true);
  sender.sync.sendMediaHandoff({ asset: { id: 'second', path: 'E:/second.mp4', name: 'second' }, mediaPage: 'scene' });
  await turn();
  assert.deepEqual(probed, ['E:/first.mp4', 'E:/manual.mp4', 'E:/second.mp4']);
  props().clearFiles();
  b.resolve(probe); await turn();
  assert.equal(props().detached, false);
  assert.equal(persistentHandoffs(media).length, 0);
  sender.close(); media.close();
});

test('the newest media input and its receipt survive close; superseded probes and delayed older messages are discarded', async () => {
  const env = browser(), sender = env.pane(), config = { window: { location: { search: '?view=media' } } };
  const oldPane = env.pane(config), old = deferred(), paths = [];
  const probe = { duration: 6, frameRate: 24, hasVideo: true, hasAudio: false };
  function adapter(pane) {
    const base = pane.load('mock').createMockAdapter();
    return { ...base, async request(url, method, body) {
      if (url !== '/media/probe') return base.request(url, method, body);
      paths.push(body.path);
      return body.path === 'E:/old.mp4' ? old.promise : probe;
    } };
  }
  const app = await bootApp(env, oldPane, adapter(oldPane));
  const send = name => sender.sync.sendMediaHandoff({ asset: { id: name, path: `E:/${name}.mp4`, name }, mediaPage: 'scene' });
  send('old'); await turn();
  const staleKey = persistentHandoffs(oldPane)[0], staleRecord = oldPane.localStorage.getItem(staleKey);
  await env.advance(1);
  send('new'); await turn();
  assert.equal(byType(app.render(), 'Media').props.selection.layers[0].sourcePath, 'E:/new.mp4');
  old.resolve(probe); await turn();
  assert.deepEqual(paths, ['E:/old.mp4', 'E:/new.mp4']);
  const receipt = JSON.parse(oldPane.localStorage.getItem('media-handoff-receipt.media'));
  const watermark = JSON.parse(oldPane.localStorage.getItem('media-handoff-watermark.media'));
  assert.equal(receipt.result, 'done');
  assert.equal(receipt.handoffId, watermark.handoffId);
  assert.notEqual(receipt.handoffId, JSON.parse(staleRecord).handoffId);
  assert.deepEqual(persistentHandoffs(oldPane), []);
  oldPane.close();
  // Model an older record restored from disk after cleanup/close.
  sender.localStorage.setItem(staleKey, staleRecord);
  const reopened = env.pane(config);
  const nextApp = await bootApp(env, reopened, adapter(reopened));
  assert.equal(byType(nextApp.render(), 'Media').props.detached, false);
  assert.deepEqual(paths, ['E:/old.mp4', 'E:/new.mp4']);
  assert.deepEqual(persistentHandoffs(reopened), []);
  sender.close(); reopened.close();
});

for (const state of ['failed', 'canceled', 'completed']) test(`runtime demotes to 5000 ms after ${state} with no delivery output`, async () => {
  const env = browser(), pane = env.pane({ window: { location: { search: '?view=media' } } });
  const base = pane.load('mock').createMockAdapter();
  const history = [];
  let job;
  const adapter = { ...base, async jobs() { history.push(env.now()); return job ? [job] : []; }, async request(url, method, body) {
    if (url === '/jobs' && method === 'POST') return job = { ...body, id: 'job-1', progress: 0, state: 'running', results: [] };
    return base.request(url, method, body);
  } };
  const app = await bootApp(env, pane, adapter);
  const media = () => byType(app.render(), 'Media').props;
  await media().submit('sceneExport', {}, { delivery: 'overlay', job: { selection: { ...media().selection, detached: true } } });
  app.render();
  await env.advance(0);
  const before = history.length;
  job = { ...job, state };
  await env.advance(900);
  assert.equal(history.length, before + 1);
  app.render(); // apply terminal cleanup; the ref is nonempty in this render
  app.render(); // the reactive pending count recalculates the scheduled delay
  const terminalRead = history.length;
  await env.advance(4999);
  assert.equal(history.length, terminalRead);
  await env.advance(1);
  assert.equal(history.length, terminalRead + 1);
  pane.close();
});

test('expression preset and custom apply carry the displayed token; stale refresh is manual', async () => {
  const pane = browser().pane(), { Tools } = pane.load('tools');
  const calls = [], properties = [{ id: 'one', keys: [], name: 'Scale', canExpress: true }];
  let token = 'expr-1', refreshes = 0, stale = true;
  const host = async (name, args, options) => {
    calls.push({ name, args, options });
    if (name === 'toolSelection') return { token, properties, curve: null };
    if (stale) { stale = false; token = 'expr-2'; throw Object.assign(new Error('stale'), { code: 'stale_selection' }); }
    return { applied: 1 };
  };
  const panel = pane.mount(() => Tools({ host, refresh: () => refreshes++ }));
  children(panel.render(), '表达式').props.onClick();
  label(panel.render(), '读取所选属性').props.onClick(); await turn();
  findNode(panel.render(), node => /^应用.+表达式$/.test(node.props?.label)).props.onClick(); await turn();
  assert.equal(calls[0].options, undefined);
  assert.equal(calls[1].name, 'applyExpression');
  assert.equal(calls[1].args.token, 'expr-1');
  assert.equal(calls[2].name, 'toolSelection');
  assert.equal(calls[2].options, undefined);
  assert.equal(refreshes, 1);
  assert.ok(findNode(panel.render(), node => typeof node.props?.children === 'string' && node.props.children.includes('选区已变化')));
  children(panel.render(), '个人代码片段').props.onClick();
  findNode(panel.render(), node => node.type === 'textarea').props.onChange({ target: { value: 'value * 2' } });
  label(panel.render(), '写入当前代码到所选属性').props.onClick(); await turn();
  assert.equal(calls[3].args.preset, 'custom');
  assert.equal(calls[3].args.token, 'expr-2');
  pane.close();
});

test('matte navigation and selection changes never render an AE solid until the reference button is clicked', async t => {
  const env = browser(), pane = env.pane(), calls = [];
  t.after(() => pane.close());
  const base = pane.load('mock').createMockAdapter();
  let layerId = 7;
  const adapter = { ...base,
    async connect() {
      const caps = await base.connect();
      return { ...caps, media: { ...caps.media, mam2: { available: true }, matteSubjectManual: { available: true } } };
    },
    async selection(...args) {
      const snapshot = await base.selection(...args);
      snapshot.composition.duration = 30;
      snapshot.layers = [{ id: layerId, index: 1, name: '纯色 ' + layerId, startTime: 0, stretch: 100,
        inPoint: 0, outPoint: 30, rangeStart: 0, rangeEnd: 30, sourceIn: null, sourceOut: null, sourcePath: null,
        isStill: true, hasVideo: true, hasAudio: false, eligible: false, mediaMode: 'render' }];
      return snapshot;
    },
    async host(method, body, ...args) {
      if (method === 'prepareMedia') calls.push([method, body.outputs?.[0]?.layerId]);
      return base.host(method, body, ...args);
    },
    async request(url, method, body, ...args) {
      if (url === '/workspace/paths') calls.push([url, body.count]);
      if (url === '/jobs' && method === 'POST') calls.push([url, body.kind, body.options.pickFrame, body.options.preview]);
      return base.request(url, method, body, ...args);
    },
  };
  const app = await bootApp(env, pane, adapter);
  label(app.render(), '媒体（右键拆出为独立面板）').props.onClick();
  const media = () => {
    const view = byType(app.render(), 'Media');
    return view.type(view.props);
  };
  function enterMatte() {
    findNode(media(), node => node.props?.['data-tip'] === 'AI 抠图').props.onClick();
    let view;
    const panel = pane.mount(() => {
      const child = view.type(view.props);
      return child.type(child.props);
    });
    function render() {
      view = byType(media(), 'Processing');
      assert.equal(view.props.selection.layers[0].id, layerId);
      return panel.render();
    }
    assert.equal(children(render(), '自动识别').props['aria-pressed'], true);
    assert.equal(byType(render(), 'MaskEditor'), undefined);
    children(render(), '手选主体').props.onClick();
    assert.equal(children(render(), '手选主体').props['aria-pressed'], true);
    return { render, unmount: panel.unmount };
  }
  const first = enterMatte();
  await env.advance(1000);
  assert.deepEqual(calls, []);
  findNode(media(), node => node.props?.['data-tip'] === '镜头分段').props.onClick();
  first.unmount();
  assert.ok(byType(media(), 'SceneWorkspace'));
  const second = enterMatte();
  await env.advance(1000);
  assert.deepEqual(calls, []);
  layerId = 8;
  await env.advance(1000);
  second.render();
  await env.advance(1000);
  assert.deepEqual(calls, []);
  const { link } = byType(second.render(), 'MaskEditor').props;
  assert.equal(link.view.canRead, true);
  link.act({ type: 'pick' });
  await env.advance(1000);
  assert.deepEqual(calls, [['/workspace/paths', 1], ['prepareMedia', 8], ['/jobs', 'matte', true, true]]);
});

function mattePanel(t) {
  const pane = browser().pane(), { Processing } = pane.load('processing');
  t.after(() => pane.close());
  const selection = { project: { sessionId: 'project' }, composition: { id: 5, frameDuration: 1 / 24 }, range: 'layer',
    layers: [{ id: 7, eligible: true, hasVideo: true, isStill: false, sourcePath: __filename,
      sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1 }] };
  const submissions = [];
  const props = { page: 'matte', working: false, selection, jobs: [], capabilities: { media: { matteTrack: { available: true } } },
    submit: (kind, options) => submissions.push(plain({ kind, options, selection: props.selection })) };
  const panel = pane.mount(() => {
    const view = Processing(props);
    return view.type(view.props);
  });
  const render = () => panel.render();
  const tracking = render();
  assert.ok(children(tracking, '手选主体'));
  assert.equal(byType(tracking, 'MaskEditor').props.link.view.canRead, true);
  assert.equal(submissions.length, 0);
  function pick(frameIndex = 0) {
    props.jobs = [{ kind: 'matte', id: frameIndex.toString(16).padStart(32, '0'), state: 'completed',
      options: { pickFrame: true }, selection: plain(props.selection),
      results: [{ layerId: 7, previewUrl: 'frame.png', frameIndex, totalFrames: 24 }] }];
  }
  pick();
  return { props, pick, render, submissions, frame: () => byType(render(), 'SubjectFrame')?.props,
    generate: () => label(render(), '生成结果文件').props };
}

test('matte shows available actions for the current input and never submits on mode changes', t => {
  const { props, render, submissions, generate } = mattePanel(t);
  const yes = { available: true };
  props.jobs = [];
  props.capabilities.media = { mattePerson: yes, matteVideoFine: yes, matteSubject: yes, matteTrack: yes };
  assert.equal(label(render(), '自动识别').props['aria-pressed'], true);
  assert.equal(byType(render(), 'MaskEditor'), undefined);
  label(render(), '手选主体').props.onClick();
  assert.ok(byType(render(), 'MaskEditor'));
  assert.equal(generate().disabled, true);
  props.selection.layers[0].isStill = true;
  assert.equal(label(render(), '手选主体'), undefined);
  assert.equal(byType(render(), 'MaskEditor'), undefined);
  assert.equal(submissions.length, 0);
  generate().onClick();
  assert.equal(submissions[0].options.mode, 'subject');
  label(render(), '快速人像').props.onClick();
  generate().onClick();
  assert.equal(submissions[1].options.mode, 'person');
  props.capabilities.media = {};
  assert.equal(generate().disabled, true);
  assert.equal(findNode(render(), n => n.type === 'details'), undefined);
  assert.equal(submissions.length, 2);
});

test('matte retouch uses the completed source after selection changes and requests frames only on click', t => {
  const { props, render } = mattePanel(t);
  const original = { id: 'b'.repeat(32), state: 'completed', kind: 'matte', options: { mode: 'track' },
    selection: plain(props.selection), results: [{ layerId: 7, artifacts: [{ path: 'E:/old/frame-00000001.png',
      mediaType: 'sequence', frames: 15 }] }] };
  const calls = [];
  props.submit = (kind, options, context) => calls.push(plain({ kind, options, context }));
  props.job = original;
  props.jobs = [original];
  props.adapter = { assetUrl: path => path };
  props.selection = null;
  children(render(), '指定帧重抠').props.onClick();
  const controls = () => { const v = byType(render(), 'RetouchFields'); return v.type(v.props); };
  const set = value => findNode(controls(), node => node.type === 'input').props.onChange({ target: { value } });
  set('16');
  assert.equal(label(render(), '重抠并生成新序列').props.disabled, true);
  set('8-9，7, 9');
  assert.deepEqual(calls, []);
  label(render(), '读取参考帧').props.onClick();
  const ref = { jobId: original.id, layerId: 7 };
  assert.deepEqual(calls[0].options.retouch, ref);
  assert.equal(calls[0].options.frameIndex, 6);
  assert.equal(calls[0].context.job.id, original.id);
  const seed = { kind: 'matte', id: 'a'.repeat(32), state: 'completed', options: calls[0].options, selection: original.selection,
    results: [{ layerId: 7, previewUrl: 'frame.png', frameIndex: 6, totalFrames: 15 }] };
  props.jobs = [seed, original];
  props.job = seed;
  byType(render(), 'SubjectFrame').props.onBoxChange([0.1, 0.1, 0.8, 0.8]);
  set('7-9, 15');
  assert.equal(label(render(), '重抠并生成新序列').props.disabled, true);
  set('7-9');
  const generate = label(render(), '重抠并生成新序列');
  assert.equal(generate.props.disabled, false);
  generate.props.onClick();
  assert.deepEqual(calls[1].options.retouch, { ...ref, ranges: [[6, 8]] });
  assert.equal(calls[1].options.prompt.frameIndex, 6);
  assert.equal(calls[1].context.job.id, seed.id);
});

test('matte local paint follows the selected sequence and frame without model calls and isolates equal-length edits', t => {
  const { props, render } = mattePanel(t);
  const jobs = ['a', 'b'].map((id, n) => ({
    id: id.repeat(32), kind: 'matte', state: 'completed', selection: plain(props.selection), options: { mode: 'videoFine' },
    results: [{ layerId: 7, artifacts: [{ path: 'E:/已完成/' + id + '/frame-00000001.png',
      mediaType: 'sequence', width: 1920, height: 1080, frames: 15, start: n, frameRate: 25 }] }],
  }));
  const calls = [];
  props.adapter = { assetUrl: value => value, request() { assert.fail('unexpected model call'); } };
  props.jobs = jobs;
  props.job = jobs[0];
  props.capabilities = { media: {} };
  props.submit = (kind, options, context) => calls.push(plain({ kind, options, id: context.job.id }));
  const layer = props.selection.layers[0];
  layer.sourcePath = 'e:\\已完成\\B\\frame-00000001.png';
  layer.sequenceFrame = 6;
  const link = () => byType(render(), 'MaskEditor').props.link;
  assert.equal(link().view.src, 'E:/已完成/b/frame-00000007.png');
  layer.sequenceFrame = 14;
  assert.equal(link().view.index, 14);
  const stroke = { index: 14, size: 8, restore: false, path: [[.2, .5], [.25, .55]] };
  link().act({ type: 'paint', stroke });
  link().act({ type: 'undo' });
  assert.equal(link().view.paint.strokes.length, 0);
  link().act({ type: 'redo' });
  link().act({ type: 'pick', index: 3 });
  assert.equal(link().view.src, 'E:/已完成/b/frame-00000004.png');
  assert.deepEqual(plain(link().view.annotated), [14]);
  assert.deepEqual(calls, []);
  link().act({ type: 'readOriginal' });
  const ref = { jobId: jobs[1].id, layerId: 7 };
  assert.deepEqual(calls[0].options, { mode: 'paint', preview: true, pickFrame: true, frameIndex: 3, retouch: ref });
  layer.sourcePath = jobs[0].results[0].artifacts[0].path;
  assert.deepEqual(plain(link().view.annotated), []);
  assert.equal(label(render(), '修补并生成新序列').props.disabled, true);
  layer.sourcePath = jobs[1].results[0].artifacts[0].path;
  const action = label(render(), '修补并生成新序列');
  assert.equal(action.props.disabled, false);
  action.props.onClick();
  assert.deepEqual(calls[1], { kind: 'matte', id: jobs[1].id, options: { mode: 'paint', retouch: { ...ref, strokes: [stroke] } } });
});

test('跨区域点选在其他帧调整容差，预览和提交共用整段色样', t => {
  const { props, render } = mattePanel(t)
  const path = 'E:/work/alpha/frame-00000001.png'
  const base = { id: 'b'.repeat(32), kind: 'matte', state: 'completed', selection: plain(props.selection),
    options: { mode: 'videoFine' }, results: [{ layerId: 7, artifacts: [{ path, mediaType: 'sequence', frames: 95, width: 1920, height: 1080 }] }] }
  const calls = []
  Object.assign(props, { job: base, jobs: [base], adapter: { assetUrl: p => p, request() { assert.fail('点选不应调用模型') } },
    submit: (kind, options) => calls.push(plain(options)) })
  Object.assign(props.selection.layers[0], { sourcePath: path, sequenceFrame: 15 })
  const link = () => byType(render(), 'MaskEditor').props.link
  const stroke = { index: 15, size: 1, restore: false, path: [[.38, .08]], colorKey: { colors: [[243, 240, 240], [243, 184, 185]], tolerance: 40 } }
  link().act({ type: 'paint', stroke, range: [0, 94] })
  link().act({ type: 'pick', index: 66 })
  const { id } = link().view.paint.selection
  link().act({ type: 'tolerance', value: 33, id })
  const visible = plain(link().view.paint.strokes[0])
  assert.deepEqual(visible, { ...stroke, index: 66, colorKey: { ...stroke.colorKey, tolerance: 33 } })
  const action = label(render(), '修补并生成新序列')
  assert.equal(action.props.disabled, false)
  action.props.onClick()
  assert.deepEqual(calls, [{ mode: 'paint', retouch: { jobId: base.id, layerId: 7,
    strokes: Array.from({ length: 95 }, (_, index) => ({ ...visible, index })) } }])
})

test('智能点选按实际跟踪区间一次写入，取消、撤销和手改后重跟踪保留正确轮廓', async t => {
  const { props, render } = mattePanel(t)
  const path = 'E:/work/alpha/frame-00000001.png'
  const base = { id: 'b'.repeat(32), kind: 'matte', state: 'completed', selection: plain(props.selection),
    options: { mode: 'videoFine' }, results: [{ layerId: 7, artifacts: [{ path, mediaType: 'sequence', frames: 15 }] }] }
  const requests = []
  Object.assign(props, { job: base, jobs: [base], autoApplyVisual: true, adapter: {
    assetUrl: p => p, request(url, method, body, options) {
      assert.equal(url, '/media/matte-assist')
      assert.equal(method, 'POST')
      assert.equal(options.retryable, true)
      const request = deferred()
      requests.push({ ...request, body })
      if (body.command === 'stop') request.resolve({})
      return request.promise
    },
  } })
  Object.assign(props.selection.layers[0], { id: 58, sourcePath: path, sourceId: 57, sequenceFrame: 8 })
  const link = () => byType(render(), 'MaskEditor').props.link
  const click = { type: 'region', point: [.45, .49], range: [0, 14] }
  const frames = Array.from({ length: 14 }, (_, i) => ({ index: i + 1, path: [[.4 + i / 200, .4], [.4, .55], [.49, .53]] }))
  link().act(click)
  assert.equal(link().view.busy, true)
  assert.equal(requests[0].body.index, 8)
  assert.equal(requests[0].body.layerId, 7)
  assert.equal(requests[0].body.tolerance, 40)
  requests[0].resolve({ frames, stops: [{ index: 0, reason: 'empty' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(link().view.annotated), frames.map(f => f.index))
  assert.match(link().view.paint.assist.message, /第 1 帧透明/)
  link().act({ type: 'undo' })
  assert.equal(link().view.annotated.length, 0)
  link().act({ type: 'redo' })
  const { id, stroke } = link().view.paint.selection
  const adjusted = [[.44, .399], ...stroke.path.slice(1)]
  link().act({ type: 'setKey', id, stroke: { ...stroke, path: adjusted } })
  link().act({ type: 'track', id })
  assert.equal(requests[1].body.point, undefined)
  assert.deepEqual(plain(requests[1].body.path), adjusted)
  link().act({ type: 'stopTrack' })
  assert.equal(requests[2].body.command, 'stop')
  assert.equal(requests[2].body.op, requests[1].body.op)
  requests[1].resolve({ frames })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(link().view.paint.selection.stroke.path), adjusted)
  link().act(click)
  requests[3].resolve(Promise.reject(new Error('这里已经透明')))
  await new Promise(resolve => setImmediate(resolve))
  assert.match(link().view.paint.assist.message, /这里已经透明/)
  assert.deepEqual(plain(link().view.paint.selection.stroke.path), adjusted)
  link().act({ type: 'draft', active: true })
  assert.equal(label(render(), '修补并更新图层').props.disabled, true)
  link().act({ type: 'draft', active: false })
  assert.equal(label(render(), '修补并更新图层').props.disabled, false)
})

test('局部修补自动写入只认提交时选中的旧序列图层，保留工程与图层标识', t => {
  const { props, render } = mattePanel(t)
  const path = 'E:/work/alpha/frame-00000001.png'
  const base = { id: 'b'.repeat(32), kind: 'matte', state: 'completed', selection: plain(props.selection),
    options: { mode: 'videoFine' }, results: [{ layerId: 7, artifacts: [{ path, mediaType: 'sequence', frames: 15 }] }] }
  const calls = []
  Object.assign(props, { job: base, jobs: [base], autoApplyVisual: true, adapter: { assetUrl: p => p },
    submit: (kind, options, context) => calls.push(plain(context)) })
  Object.assign(props.selection.layers[0], { id: 58, sourcePath: path, sourceId: 57, sequenceFrame: 2 })
  const link = byType(render(), 'MaskEditor').props.link
  link.act({ type: 'paint', stroke: { index: 2, size: 4, restore: false, path: [[.5,.5]] } })
  const update = label(render(), '修补并更新图层')
  assert.equal(update.props.disabled, false)
  update.props.onClick()
  assert.equal(calls[0].delivery, 'replaceMatte')
  assert.deepEqual(calls[0].matteTarget, { projectSessionId: 'project', compId: 5, layerId: 58, sourceId: 57 })
})

test('matte preview coalesces changes behind warm-up and discards replies from the previous source', async t => {
  const env = browser(), pane = env.pane(), calls = [];
  t.after(() => pane.close());
  const { useLiveMask } = pane.load('matte-editor');
  const adapter = { request(url, method, body) {
    assert.equal(url, '/media/matte-preview');
    assert.equal(method, 'POST');
    const value = deferred();
    calls.push({ ...value, body });
    return value.promise;
  } };
  let mask, seed = 'first';
  const live = pane.mount(() => useLiveMask(adapter, seed, 'videoFine', mask));
  live.render();
  await env.advance(150);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.prompt, undefined);
  mask = { points: [{ x: .3, y: .4, label: 1 }] };
  live.render();
  await env.advance(80);
  mask = { points: [...mask.points, { x: .8, y: .3, label: 0 }] };
  live.render();
  await env.advance(80);
  calls[0].resolve({});
  await turn();
  assert.equal(calls.length, 2);
  assert.deepEqual(plain(calls[1].body.prompt), mask);
  seed = 'second';
  live.render();
  calls[1].resolve({ overlay: 'old' });
  await env.advance(80);
  assert.equal(live.render().overlay, undefined);
  assert.equal(calls[2].body.seedId, 'second');
  calls[2].resolve({ overlay: 'new' });
  await turn();
  assert.equal(live.render().overlay, 'new');
});

test('matte undo and redo operate on a whole stroke without losing the previous box', t => {
  const { frame, render, pick } = mattePanel(t);
  frame().onBoxChange([.1, .1, .7, .7]);
  const stroke = [{ x: .2, y: .3, label: 1 }, { x: .3, y: .4, label: 1 }];
  frame().onBrush(stroke);
  assert.deepEqual(plain(frame().points), stroke);
  label(render(), '撤销本帧上一个选点或框选').props.onClick();
  assert.equal(frame().points.length, 0);
  assert.deepEqual(plain(frame().box), [.1, .1, .7, .7]);
  pick(2);
  assert.equal(label(render(), '重做本帧标注').props.disabled, true);
  pick(0);
  label(render(), '重做本帧标注').props.onClick();
  assert.deepEqual(plain(frame().points), stroke);
  children(render(), '冻结标注').props.onClick();
  assert.equal(frame().disabled, true);
  frame().onAddPoint({ x: .9, y: .6, label: 0 });
  assert.deepEqual(plain(frame().points), stroke);
  children(render(), '解冻').props.onClick();
  assert.equal(frame().disabled, false);
});

test('matte annotations require a current reference from the same project, comp and source interval', t => {
  const { props, pick, frame, generate, render } = mattePanel(t);
  const original = props.selection;
  frame().onAddPoint({ x: .4, y: .5, label: 1 });
  assert.equal(generate().disabled, false);
  for (const change of [{ project: { sessionId: 'other' } }, { composition: { ...original.composition, id: 9 } }, { range: 'workArea' },
    { layers: [{ ...original.layers[0], sourceIn: 1, sourceOut: 2 }] }]) {
    props.selection = { ...original, ...change };
    assert.equal(frame(), undefined);
    assert.equal(generate().disabled, true);
    pick();
    assert.equal(frame().points.length, 0);
    assert.equal(generate().disabled, true);
    props.selection = original;
    pick();
    assert.equal(generate().disabled, false);
  }
  props.jobs = [];
  assert.equal(generate().disabled, true);
  assert.ok(children(render(), '请先读取参考帧'));
  pick();
  props.jobs[0].results = [];
  assert.equal(generate().disabled, true);
  pick(24);
  assert.equal(generate().disabled, true);
  pick();
  frame().onError();
  assert.equal(generate().disabled, true);
  assert.equal(label(render(), '处理预览').props.disabled, true);
  assert.ok(children(render(), '参考帧已失效，请重新读取。'));
});

test('matte annotations follow the same rendered input across frames and expire on a new path or stamp', t => {
  const { props, pick, frame, generate, submissions } = mattePanel(t);
  const point = { x: .4, y: .5, label: 1 };
  function read(index, path, size, mtimeMs) {
    pick(index);
    props.jobs[0].inputs = [{ layerId: 7, path }];
    props.jobs[0].results[0].sourceStamp = { size, mtimeMs };
  }
  read(0, 'a.avi', 100, 10);
  frame().onAddPoint(point);
  read(5, 'a.avi', 100, 10);
  frame().onBoxChange([.1, .2, .8, .9]);
  read(0, 'a.avi', 100, 10);
  assert.deepEqual(plain(frame().points), [point]);
  generate().onClick();
  assert.deepEqual(submissions[0].options.prompt.frames, [
    { points: [point] }, { frameIndex: 5, box: [.1, .2, .8, .9] },
  ]);
  for (const args of [['b.avi', 100, 10], ['b.avi', 100, 11], ['b.avi', 120, 11]]) {
    read(0, ...args);
    assert.equal(frame().points.length, 0);
    assert.equal(generate().disabled, true);
    read(5, ...args);
    assert.equal(frame().box, undefined);
    read(0, ...args);
    frame().onAddPoint(point);
    assert.equal(generate().disabled, false);
  }
});

test('matte annotations keep the first foreground point and respect the media validator at both limits', t => {
  const { validate } = require('../../media/options.cjs');
  const { pick, frame, generate, render, submissions, props } = mattePanel(t);
  const foreground = { x: .4, y: .5, label: 1 }, background = { x: .2, y: .3, label: 0 };
  const add = frame().onAddPoint;
  add(foreground);
  for (let i = 1; i <= 32; i++) add(background);
  assert.equal(frame().points.length, 32);
  assert.deepEqual(plain(frame().points[0]), foreground);
  assert.ok(children(render(), '当前帧最多添加 32 个标注点，请先撤销或清空后再标。'));
  label(render(), '撤销本帧上一个选点或框选').props.onClick();
  assert.equal(frame().points.length, 31);
  frame().onAddPoint(background);
  for (let i = 1; i < 16; i++) { pick(i); frame().onAddPoint(background); }
  pick(16);
  frame().onAddPoint(foreground);
  frame().onBoxChange([.1, .1, .9, .9]);
  assert.equal(frame().points.length, 0);
  assert.equal(frame().box, undefined);
  assert.ok(children(render(), '最多可标注 16 个参考帧，请先清除不再需要的帧标注。'));
  assert.equal(generate().disabled, false);
  generate().onClick();
  const request = submissions[0], { frames } = request.options.prompt;
  assert.equal(frames.length, 16);
  assert.equal(frames[0].points.length, 32);
  assert.deepEqual(validate(request, props.capabilities.media).prompt, request.options.prompt);
  for (const prompt of [
    { frames: [...frames, { frameIndex: 16, points: [foreground] }] },
    { points: [...frames[0].points, background] },
  ]) {
    assert.throws(() => validate({ ...request, options: { ...request.options, prompt } }, props.capabilities.media),
      { code: 'missing_subject' });
  }
  pick(15);
  frame().onBoxChange([.1, .1, .9, .9]);
  assert.ok(frame().box);
  label(render(), '清空本帧遮罩选区').props.onClick();
  pick(16);
  frame().onAddPoint(foreground);
  assert.equal(frame().points.length, 1);
});

test('only manual reads load AE curve values, including 0.001 changes, without a short timeout', async () => {
  const env = browser(), pane = env.pane(), { Tools } = pane.load('tools');
  const calls = [], curve = { x1: .330, x2: .67, y1: 0, y2: 1 };
  const host = async (name, args, options) => {
    calls.push({ name, args, options });
    return name === 'toolSelection' ? { token: 'curve-1', properties: [{ id: 'one', keys: [1, 2], canEase: true }], curve: { ...curve } } : { applied: 2 };
  };
  const panel = pane.mount(() => Tools({ host, curvePage: true }));
  const graph = () => findNode(panel.render(), node => node.props?.onCommit && node.props?.onRead).props;
  graph();
  await env.advance(120);
  assert.equal(calls[0].options.timeoutMs, 8000);
  assert.equal(calls[0].args.includeCurve, false);
  assert.equal(graph().curve.x1, .330);
  curve.x1 = .331;
  await env.advance(800);
  assert.equal(calls.at(-1).args.includeCurve, false);
  assert.equal(graph().curve.x1, .330);
  graph().onRead(); await turn();
  assert.equal(calls.at(-1).options, undefined);
  assert.equal(calls.at(-1).args.includeCurve, true);
  assert.equal(graph().curve.x1, .331);
  graph().onCommit({ ...curve, x1: .4 }); await turn();
  assert.equal(calls.at(-1).args.token, 'curve-1');
  assert.equal(graph().curve.x1, .4);
  curve.x1 = .401;
  await env.advance(120);
  assert.equal(calls.at(-1).args.includeCurve, false);
  assert.equal(graph().curve.x1, .4);
  graph().onRead(); await turn();
  assert.equal(graph().curve.x1, .401);
  pane.close();
});

test('switching selected keys keeps the edited curve and applies a preset to the new selection without reading values', async t => {
  const { env, pane, calls, adapter } = dragPanel(t, 'curve');
  const { Tools } = pane.load('tools');
  const panel = pane.mount(() => Tools({ host: adapter.host, curvePage: true }));
  const graph = () => findNode(panel.render(), n => n.props?.onCommit && n.props?.onRead).props;
  const target = (token, keys, intervals) => ({ token, curve: null,
    properties: [{ id: 'pos', name: '位置', keys, intervals, canEase: true }] });
  const draft = { x1: .19, y1: .1, x2: .87, y2: .9 };
  graph();
  await env.advance(120);
  calls[0].ok(target('first', [1, 2], ['out', 1, 2, 0, 1]));
  await turn();
  graph().change(draft);
  pane.window.dispatchEvent(new Event('focus'));
  await env.advance(120);
  calls[1].ok(target('next', [3], ['in', 2, 3, 1, 2]));
  await turn();
  assert.deepEqual(calls.map(c => c.args.includeCurve), [false, false]);
  assert.equal(graph().curve, draft);
  assert.equal(byType(panel.render(), 'SelectionBar').props.count, 1);
  byType(panel.render(), 'CurvePresetCard').props.apply();
  await turn();
  assert.equal(calls.length, 2);
  assert.equal(graph().curve.x1, .25);
  graph().onCommit(graph().curve);
  await turn();
  assert.equal(calls[2].method, 'applyCurve');
  assert.equal(calls[2].args.token, 'next');
  calls[2].ok({ applied: 1 });
  await turn();
});

test('curve write auto-recovers stale bridge token when selected keys are unchanged and avoids snap-back on flat/projected curves', async () => {
  const env = browser(), pane = env.pane(), { Tools } = pane.load('tools');
  const calls = [];
  let token = 'curve-1', staleOnce = true;
  const linear = { x1: 1 / 3, y1: 1 / 3, x2: 2 / 3, y2: 2 / 3 };
  const host = async (name, args) => {
    calls.push({ name, args });
    if (name === 'toolSelection') {
      return { token, properties: [{ id: 'pos', keys: [1, 2], canEase: true }], curve: { ...linear }, projected: true };
    }
    if (name === 'applyCurve') {
      if (staleOnce) {
        staleOnce = false;
        token = 'curve-2';
        throw Object.assign(new Error('stale'), { code: 'stale_selection' });
      }
      assert.equal(args.token, 'curve-2');
      return { applied: 2, flat: true };
    }
    return { applied: 1 };
  };
  const panel = pane.mount(() => Tools({ host, curvePage: true }));
  const graph = () => findNode(panel.render(), node => node.props?.onCommit && node.props?.onRead).props;
  graph();
  await env.advance(120);
  const edited = { x1: 0.2, y1: 0.9, x2: 0.8, y2: 0.95 };
  graph().onCommit(edited); await turn();
  assert.equal(calls.filter(c => c.name === 'applyCurve').length, 2);
  assert.deepEqual(calls.filter(c => c.name === 'toolSelection').map(c => c.args.includeCurve), [false, false]);
  assert.equal(graph().curve.y1, 0.9);
  await env.advance(120);
  assert.equal(graph().curve.y1, 0.9, 'projected/flat post-write echo must not snap curve back');
  await env.advance(800);
  assert.equal(graph().curve.y1, 0.9, 'subsequent unchanged AE poll must not snap curve back');
  pane.close();
});

test('inserting an unselected key at 1s prevents a stale curve write from retrying on 0–1s', async t => {
  const { env, pane, calls, adapter } = dragPanel(t, 'curve');
  const { Tools } = pane.load('tools');
  const panel = pane.mount(() => Tools({ host: adapter.host, curvePage: true }));
  const graph = () => findNode(panel.render(), node => node.props?.onCommit && node.props?.onRead).props;
  const target = (token, end) => ({
    token, properties: [{ id: 'pos', keys: [1], times: [0], canEase: true, intervals: ['out', 1, 2, 0, end] }],
    curve: { x1: .33, y1: 0, x2: .67, y2: 1 }
  });
  graph();
  await env.advance(120);
  calls[0].ok(target('before', 2));
  await turn();
  graph().onCommit({ x1: .25, y1: .5, x2: .75, y2: 1 });
  await turn();
  assert.equal(calls[1].args.token, 'before');
  calls[1].fail('stale_selection');
  await turn();
  assert.equal(calls[2].args.scope, 'curve');
  calls[2].ok(target('inserted', 1));
  await turn();
  assert.deepEqual(calls.map(call => call.method), ['toolSelection', 'applyCurve', 'toolSelection']);
  assert.ok(children(panel.render(), 'AE 关键帧选区已变化，已刷新，请确认后再应用'));
  assert.match(graph().targetKey, /:inserted$/);
});

test('moving a key without changing its index refreshes the target and requires another click', async t => {
  const { env, pane, calls, adapter } = dragPanel(t, 'curve');
  const { Tools } = pane.load('tools');
  const panel = pane.mount(() => Tools({ host: adapter.host, curvePage: true }));
  const graph = () => findNode(panel.render(), node => node.props?.onCommit && node.props?.onRead).props;
  const target = (token, end) => ({
    token, properties: [{ id: 'pos', keys: [1, 2], times: [0, end], canEase: true }],
    curve: { x1: .33, y1: 0, x2: .67, y2: 1 }
  });
  graph();
  await env.advance(120);
  calls[0].ok(target('before', 1));
  await turn();
  const draft = { x1: .25, y1: .5, x2: .75, y2: 1 };
  graph().onCommit(draft);
  await turn();
  assert.equal(calls[1].args.token, 'before');
  calls[1].fail('stale_selection');
  await turn();
  assert.equal(calls[2].method, 'toolSelection');
  calls[2].ok(target('moved', 1.5));
  await turn();
  assert.deepEqual(calls.map(call => call.method), ['toolSelection', 'applyCurve', 'toolSelection']);
  assert.ok(children(panel.render(), 'AE 关键帧选区已变化，已刷新，请确认后再应用'));
  assert.match(graph().targetKey, /:moved$/);
  assert.deepEqual(plain(graph().curve), draft);
  graph().onCommit(graph().curve);
  await turn();
  assert.equal(calls[3].method, 'applyCurve');
  assert.equal(calls[3].args.token, 'moved');
  calls[3].ok({ applied: 2 });
  await turn();
});

test('wallpaper probes revoke failed replacement and canvas URLs immediately and expose error instead of the old image', () => {
  const images = [], revoked = [], created = [];
  const env = browser(), pane = env.pane({ globals: {
    Image: class { constructor() { images.push(this); } removeAttribute() { this.src = ''; } },
    URL: { createObjectURL() { const url = `blob:test-${created.length + 1}`; created.push(url); return url; }, revokeObjectURL: url => revoked.push(url) },
  }, document: { createElement(tag) {
    assert.equal(tag, 'canvas');
    return { getContext: () => ({ drawImage() {} }), toBlob: callback => callback({}) };
  } } });
  let source = {};
  const { useOptimizedBackdropImage } = pane.load('appearance');
  const draw = pane.mount(() => useOptimizedBackdropImage(source, 'image'));
  assert.equal(draw.render().status, 'loading');
  Object.assign(images[0], { naturalWidth: 800, naturalHeight: 600 }).onload();
  assert.equal(draw.render().url, 'blob:test-1');
  source = {};
  assert.equal(draw.render().status, 'loading');
  images[1].onerror();
  assert.deepEqual(revoked, ['blob:test-2']);
  const failed = draw.render();
  assert.equal(failed.status, 'error');
  assert.equal(failed.url, '');
  assert.deepEqual(revoked, ['blob:test-2', 'blob:test-1']);
  source = {};
  draw.render();
  Object.assign(images[2], { naturalWidth: 4000, naturalHeight: 2400 }).onload();
  assert.deepEqual(created, ['blob:test-1', 'blob:test-2', 'blob:test-3', 'blob:test-4']);
  images[3].onerror();
  assert.equal(revoked.at(-1), 'blob:test-4');
  assert.equal(draw.render().url, 'blob:test-3');
  pane.close();
  assert.deepEqual(revoked, ['blob:test-2', 'blob:test-1', 'blob:test-4', 'blob:test-3']);
});

test('switching to video revokes an image candidate that finished probing but was never committed', () => {
  const probes = [], revoked = [];
  let created = 0;
  const pane = browser().pane({ globals: {
    Image: class { constructor() { probes.push(this); } removeAttribute() {} },
    URL: { createObjectURL: () => `blob:wall-${++created}`, revokeObjectURL: url => revoked.push(url) },
  } });
  const { useOptimizedBackdropImage } = pane.load('appearance');
  let input = {}, kind = 'image';
  const view = pane.mount(() => useOptimizedBackdropImage(input, kind));
  const finish = probe => Object.assign(probe, { naturalWidth: 800, naturalHeight: 600 }).onload();
  view.render(); finish(probes[0]);
  assert.equal(view.render().url, 'blob:wall-1');
  input = {};
  assert.equal(view.render().url, 'blob:wall-1');
  finish(probes[1]); // setState, but React hasn't committed this candidate.
  input = 'replacement.mp4'; kind = 'video';
  const switching = view.render(() => assert.deepEqual(revoked, [], 'old image lives through DOM replacement'));
  assert.equal(switching.url, '');
  assert.deepEqual(revoked, ['blob:wall-2', 'blob:wall-1']);
  assert.equal(view.render().url, 'replacement.mp4');
  pane.close();
});

test('a broken clock image always has a clear button', async () => {
  const env = browser(), images = [], pane = env.pane({ globals: {
    Image: class { constructor() { images.push(this); } removeAttribute() {} },
  } });
  const adapter = pane.load('mock').createMockAdapter();
  const { workspaceEpoch, fieldVersions, fieldCommitTokens } = await adapter.request(route);
  await adapter.request(route, 'POST', pane.json({ expectedWorkspaceEpoch: workspaceEpoch, baseVersions: fieldVersions, baseCommitTokens: fieldCommitTokens,
    appearance: { backdropKind: 'video', backdropSource: 'cep', backdropPath: 'global.mp4' },
    clockPrefs: { bgKind: 'image', bgSource: 'cep', bgPath: 'broken.jpg' } }));
  await pane.sync.fetchSharedUiState(adapter);
  const { ClockStudio } = pane.load('clock');
  const clock = pane.mount(() => ClockStudio({ adapter, selection: null }));
  clock.render();
  images[0].onerror();
  const broken = clock.render();
  assert.ok(label(broken, '清除背景'));
  assert.ok(findNode(broken, node => node.props?.children?.includes?.('无法加载时光背景（文件可能已移动、损坏或格式不受支持）。')));
  label(broken, '清除背景').props.onClick();
  assert.equal(label(clock.render(), '清除背景'), undefined);
  pane.close();
});

test('embedded clock video handles rejection, hidden/paused cancellation and startup timeouts without concurrent playback', async t => {
  const env = browser(), pane = env.pane();
  t.after(() => pane.close());
  const base = pane.load('mock').createMockAdapter();
  const adapter = { ...base, mode: 'cep', host: (name, ...args) => name === 'pickFiles'
    ? Promise.resolve({ paths: ['working.mp4'] }) : base.host(name, ...args) };
  const { workspaceEpoch, fieldVersions, fieldCommitTokens } = await adapter.request(route);
  await adapter.request(route, 'POST', pane.json({ expectedWorkspaceEpoch: workspaceEpoch, baseVersions: fieldVersions, baseCommitTokens: fieldCommitTokens,
    appearance: { backdropKind: 'video', backdropSource: 'cep', backdropPath: 'global.mp4' },
    clockPrefs: { bgKind: 'video', bgSource: 'cep', bgPath: 'broken.mp4' } }));
  await pane.sync.fetchSharedUiState(adapter);
  pane.localStorage.setItem('aelocalizer-cep-last-page-v1', 'clock');
  const app = pane.mountApp(adapter), playing = new Set(), starts = [];
  const home = app.render();
  assert.ok(byType(home, 'Home'));
  byType(home, 'DeskFooter').props.timer();
  const video = name => ({ play() {
    playing.add(name); starts.push(name);
    assert.ok(playing.size <= 1, `concurrent video: ${[...playing]}`);
    return Promise.resolve();
  }, pause() { playing.delete(name); } });
  const attempts = [], clockVideo = Object.assign(new EventTarget(), {
    play() {
      let reject;
      const promise = new Promise((_, fail) => { reject = fail; });
      attempts.push(reject);
      return promise;
    },
    pause() { playing.delete('clock'); },
  }), globalVideo = video('global');
  const bind = element => tree => { const node = findNode(tree, n => n.type === 'video'); if (node) node.props.ref.current = element; };
  let global, globalNode, clockNode;
  function renderParent() {
    const tree = app.render();
    globalNode = byType(tree, 'AppearanceBackdrop');
    clockNode = byType(tree, 'ClockStudio');
    if (!globalNode) { global?.unmount(); global = undefined; }
    else { global ??= pane.mount(() => globalNode.type(globalNode.props)); global.render(bind(globalVideo)); }
  }
  renderParent(); renderParent();
  assert.deepEqual([...playing], ['global']);
  const phases = [];
  const report = state => { phases.push(state.phase); clockNode.props.onVideoState(state); };
  const clock = pane.mount(() => clockNode.type({ ...clockNode.props, onVideoState: report }));
  const renderClock = () => clock.render(bind(clockVideo));
  const settle = () => { renderClock(); renderParent(); renderClock(); renderParent(); };
  const node = () => findNode(renderClock(), n => n.type === 'video');
  renderClock(); renderParent();
  assert.equal(globalNode, undefined, 'pause the bottom layer as soon as the candidate starts loading');
  const firstGeneration = clockNode.props.videoGrant, broken = node();
  assert.deepEqual([...playing], []);
  broken.props.onLoadedData(); settle();
  assert.equal(attempts.length, 1);
  assert.equal(phases.at(-1), 'taking-over', 'loadeddata is not playing');
  attempts[0](new Error('decoder cannot start'));
  await turn(); settle();
  assert.equal(phases.at(-1), 'failed');
  assert.ok(globalNode);
  assert.deepEqual([...playing], ['global']);
  assert.ok(label(renderClock(), '清除背景'));
  assert.equal(pane.sync.readInitialSharedUiState().clockPrefs.bgPath, 'broken.mp4');
  pane.sync.pushSharedUiState(adapter, { clockPrefsPatch: { bgPath: 'working.mp4', bgName: 'working.mp4' } });
  renderClock(); renderParent();
  const good = node();
  const secondGeneration = clockNode.props.videoGrant;
  assert.ok(secondGeneration > firstGeneration);
  broken.props.onLoadedData();
  clockNode.props.onVideoState({ generation: firstGeneration, phase: 'failed' });
  renderClock(); renderParent();
  assert.equal(globalNode, undefined, 'retired callbacks cannot release the current takeover');
  good.props.onLoadedData(); settle();
  const abort = Object.assign(new Error('play was cancelled'), { name: 'AbortError' });
  pane.visible(false);
  attempts.at(-1)(abort);
  await env.advance(9000); settle();
  assert.equal(globalNode, undefined, 'hiding cancels the attempt and its deadline');
  pane.visible(true); settle();
  assert.equal(attempts.length, 3);
  pane.sync.pushSharedUiState(adapter, { clockPrefsPatch: { videoPaused: true } });
  attempts.at(-1)(abort);
  await turn(); settle();
  await env.advance(9000); settle();
  assert.equal(phases.at(-1), 'paused-ready');
  assert.equal(globalNode, undefined);
  pane.sync.pushSharedUiState(adapter, { clockPrefsPatch: { videoPaused: false } });
  settle();
  assert.deepEqual([...playing], []);
  assert.equal(phases.at(-1), 'taking-over');
  playing.add('clock');
  clockVideo.dispatchEvent(new Event('playing'));
  settle();
  assert.deepEqual([...playing], ['clock']);
  assert.equal(phases.at(-1), 'active');
  await env.advance(9000); settle();
  assert.equal(globalNode, undefined, 'playing clears the startup deadline');
  good.props.onError(); settle();
  assert.deepEqual([...playing], ['global']);
  assert.deepEqual(starts, ['global', 'global', 'global']);
  // Selecting the same file starts a new generation. Verify both the loading
  // and the post-loadeddata (no playing event) deadlines.
  for (const ready of [false, true]) {
    label(renderClock(), '添加或更换自定义图片 / 视频背景').props.onClick();
    await turn(); settle();
    assert.equal(globalNode, undefined);
    assert.ok(clockNode.props.videoGrant > secondGeneration);
    if (ready) { node().props.onLoadedData(); settle(); }
    await env.advance(8500); settle();
    assert.equal(phases.at(-1), 'failed');
    assert.deepEqual([...playing], ['global']);
  }
});

test('a saved paused clock video only covers the global wallpaper after its own first frame', async t => {
  const env = browser(), pane = env.pane();
  t.after(() => pane.close());
  const base = pane.load('mock').createMockAdapter(), adapter = { ...base, mode: 'cep' };
  const { workspaceEpoch, fieldVersions, fieldCommitTokens } = await adapter.request(route);
  await adapter.request(route, 'POST', pane.json({ expectedWorkspaceEpoch: workspaceEpoch,
    baseVersions: fieldVersions, baseCommitTokens: fieldCommitTokens,
    appearance: { backdropKind: 'video', backdropSource: 'cep', backdropPath: 'global.mp4' },
    clockPrefs: { bgKind: 'video', bgSource: 'cep', bgPath: 'never-loads.mp4', videoPaused: true } }));
  await pane.sync.fetchSharedUiState(adapter);
  pane.localStorage.setItem('aelocalizer-cep-last-page-v1', 'clock');
  const app = pane.mountApp(adapter);
  const home = app.render();
  assert.ok(byType(home, 'Home'));
  byType(home, 'DeskFooter').props.timer();
  let globalPlaying = false, global, globalNode, clockNode, clockTree, clock;
  const phases = [];
  const globalVideo = { play() { globalPlaying = true; return Promise.resolve(); }, pause() { globalPlaying = false; } };
  const pausedVideo = Object.assign(new EventTarget(), { pause() {}, play() { assert.fail('paused video must not play'); } });
  const bind = element => tree => { const node = findNode(tree, n => n.type === 'video'); if (node) node.props.ref.current = element; };
  const report = state => { phases.push(state.phase); clockNode.props.onVideoState(state); };
  function settle() {
    for (let i = 0; i < 3; ++i) {
      const tree = app.render();
      globalNode = byType(tree, 'AppearanceBackdrop');
      clockNode = byType(tree, 'ClockStudio');
      if (globalNode) {
        global ??= pane.mount(() => globalNode.type(globalNode.props));
        global.render(bind(globalVideo));
      } else { global?.unmount(); global = undefined; }
      clock ??= pane.mount(() => clockNode.type({ ...clockNode.props, onVideoState: report }));
      clockTree = clock.render(bind(pausedVideo));
    }
  }
  const layer = () => findNode(clockTree, node => node.props?.className === 'clock-wallpaper');
  const media = () => findNode(clockTree, node => node.type === 'video');
  settle();
  const oldVideo = media();
  assert.equal(phases.at(-1), 'paused-loading');
  assert.equal(clockNode.props.videoGrant, undefined);
  assert.equal(layer().props.style.visibility, 'hidden');
  assert.ok(globalPlaying);
  await env.advance(7999); settle();
  assert.equal(phases.at(-1), 'paused-loading');
  await env.advance(1); settle();
  assert.equal(phases.at(-1), 'failed');
  assert.equal(media(), undefined);
  assert.ok(globalPlaying, 'no loadeddata or error must not leave a blank clock layer');

  pane.sync.pushSharedUiState(adapter, { clockPrefsPatch: { bgPath: 'ready.mp4' } });
  settle();
  oldVideo.props.onLoadedData(); settle();
  assert.equal(phases.at(-1), 'paused-loading', 'only this source may confirm its frame');
  assert.ok(globalPlaying);
  media().props.onLoadedData(); settle();
  assert.equal(phases.at(-1), 'paused-ready');
  assert.equal(layer().props.style?.visibility, undefined);
  assert.ok(!globalPlaying);
  await env.advance(9000); settle();
  assert.equal(phases.at(-1), 'paused-ready', 'the first-frame deadline was cancelled without starting playback');
});

test('compositor wake invalidates only media leaves, restores original hints and honors hide/unmount', async () => {
  const values = new Map([['will-change', 'filter']]), selectors = [];
  const leaf = { getBoundingClientRect: () => ({ width: 100, height: 100 }), style: {
    getPropertyValue: key => values.get(key), getPropertyPriority: () => '', setProperty: (key, value) => values.set(key, value),
    removeProperty: key => values.delete(key),
  } };
  const env = browser(), pane = env.pane({ globals: { getComputedStyle: () => ({ visibility: 'visible', willChange: values.get('will-change') }) },
    document: { querySelectorAll(selector) { selectors.push(selector); return [leaf]; } } });
  pane.sync.useCompositorWake();
  await env.advance(16);
  assert.equal(values.get('will-change'), 'filter, opacity');
  assert.ok(selectors.every(selector => !selector.includes('workspace-scroll') && selector.split(', ').every(part => / > (img|video)$/.test(part))));
  pane.visible(false);
  assert.equal(values.get('will-change'), 'filter');
  await env.advance(32);
  assert.equal(selectors.length, 1);
  pane.visible(true);
  await env.advance(16);
  pane.close();
  assert.equal(values.get('will-change'), 'filter');
});

test('light quick-effect rows and clock surfaces pair foregrounds with backgrounds at high contrast', () => {
  const css = file => fs.readFileSync(path.resolve(__dirname, '../src', file + '.css'), 'utf8');
  const global = css('styles'), quick = css('quick-effects'), clock = css('clock');
  const rule = (sheet, selector) => sheet.slice(sheet.indexOf(selector)).match(/^[^{]+\{([^}]+)\}/)?.[1];
  const color = (block, key) => block.match(new RegExp(`--${key}: (#[a-fA-F0-9]{6});`))?.[1];
  const dark = rule(global, ':root {'), light = rule(global, ':root[data-color-mode="light"]');
  const wallpaper = rule(clock, '.clock-studio.has-wallpaper {');
  const lum = hex => hex.slice(1).match(/../g).map(v => parseInt(v, 16) / 255)
    .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (fg, bg) => ((Math.max(lum(fg), lum(bg))) + 0.05) / (Math.min(lum(fg), lum(bg)) + 0.05);
  for (const palette of [dark, light]) for (const bg of ['list-surface', 'list-hover', 'list-selected']) {
    for (const ink of ['list-ink', 'list-secondary']) assert.ok(contrast(color(palette, ink), color(palette, bg)) > 7);
  }
  assert.match(rule(quick, '.quick-effect-results {'), /background: var\(--list-surface\)/);
  assert.match(rule(quick, '.quick-effect-results [data-current="true"]'), /background: var\(--list-selected\)/);
  assert.match(rule(quick, '.quick-effect-result > strong'), /color: var\(--list-ink\)/);
  assert.match(rule(clock, '.clock-settings-drawer {'), /color: var\(--text\);\s+background: var\(--card\)/);
  assert.match(rule(clock, '.clock-studio.skin-neon:not(.has-wallpaper)'), /color: var\(--text\)/);
  for (const palette of [light, wallpaper]) assert.ok(contrast(color(palette, 'text'), color(palette, 'card')) > 7);
  assert.ok(contrast(color(light, 'text'), color(light, 'card-bottom')) > 7);
});

test('the native quick-effect open channel syncs light mode and Chromium measures readable clock and dock surfaces', t => {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const candidates = [process.env.AELOC_CEP_TEST_BROWSER,
    ...['msedge', 'chromium', 'chromium-browser', 'google-chrome', 'chrome'].flatMap(name =>
      (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, name + suffix))),
    ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean).flatMap(dir =>
      ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map(file => path.join(dir, file))),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  const chromium = candidates.find(file => file && fs.existsSync(file));
  assert.ok(chromium, 'Install Chromium/Edge or point AELOC_CEP_TEST_BROWSER to its executable');
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir(), 'cep-contrast-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }));
  const fixture = path.join(root, 'index.html');
  const pane = browser().pane(), messages = [], lines = new EventEmitter();
  t.after(() => pane.close());
  const child = Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), {
    writable: true, write(line) { messages.push(JSON.parse(line)); }, end() {},
  }), exitCode: 0 });
  lines.close = () => {};
  const { startEffectShortcut } = pane.load('quick-effects-transport');
  const shortcut = startEffectShortcut({ require: name => name === 'child_process'
    ? { spawn: () => child } : { createInterface: () => lines } }, 'quick-effects.exe', root, root, 1, async () => {});
  for (const [i, colorMode] of ['dark', 'light'].entries()) {
    pane.sync.pushSharedUiState(null, { appearancePatch: { theme: 'ice', colorMode } });
    shortcut.summon();
    lines.emit('line', JSON.stringify({ type: 'opened', session: i + 1 }));
  }
  shortcut.stop();
  const opens = messages.filter(message => message.type === 'open');
  assert.deepEqual(opens.map(message => [message.theme, message.colorMode]), [['ice', 'dark'], ['ice', 'light']]);
  // Use the real WebView receiver and React in Chromium. Only the OS pipe
  // and the WebView2 boundary are substituted by test event targets.
  const { buildSync } = require('esbuild');
  buildSync({ bundle: true, loader: { '.css': 'empty' }, jsx: 'automatic',
    outfile: path.join(root, 'native.js'), define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: path.dirname(source('quick-effects')), contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { NativeQuickEffectWindow } from './quick-effects';
      const view = Object.assign(new EventTarget(), { postMessage() {} });
      const root = createRoot(document.getElementById('native'));
      flushSync(() => root.render(React.createElement(NativeQuickEffectWindow, { view })));
      window.deliverQuickOpen = data => flushSync(() => view.dispatchEvent(new MessageEvent('message', { data })));
      window.showQuickFilters = () => flushSync(() => {
        const input = document.querySelector('#native input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Jaws');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    ` } });
  const css = ['appearance', 'clock', 'quick-effects', 'styles'].map(name => fs.readFileSync(path.resolve(__dirname, `../src/${name}.css`), 'utf8')).join('\n');
  fs.writeFileSync(fixture, `<!doctype html><html data-color-mode="light" data-theme="violet" data-has-bg="true"
    style="--glass-alpha:.80; --glass-well-alpha:.68; --glass-backdrop:blur(16px)"><head><meta charset="utf-8"><style>${css}\n* { transition: none !important; animation: none !important; }</style></head><body>
    <div class="app-backdrop"><img alt=""><div class="app-backdrop-scrim" style="opacity:.58"></div></div>
    <main class="clock-studio has-wallpaper skin-neon">
      <div class="clock-wallpaper"><img alt=""><div class="clock-wallpaper-scrim"></div></div>
      <div class="clock-content"><div class="clock-hero"><div class="clock-digits time">00:26</div><div class="clock-date-row">2026年12月9日</div></div>
      <section class="clock-settings-drawer"><span class="clock-setting-label">时钟风格</span></section></div>
    </main>
    <dialog open class="quick-effect-preview"><div class="quick-effects">
      <label class="quick-effect-input"><input type="search" value="Jaws"></label>
      <ul class="quick-effect-results"><li data-current="true"><button class="quick-effect-result"><strong>CC Jaws</strong></button></li></ul>
      <footer class="quick-effect-dock"><button class="quick-dock-icon" aria-label="效果"><svg stroke="currentColor"></svg></button></footer>
    </div></dialog><div id="native"></div><script src="native.js"></script><script>
      const css = selector => getComputedStyle(document.querySelector(selector));
      function luminance(value) {
        const numbers = value.match(/[\\d.]+/g).map(Number);
        if (numbers.length !== 3) throw new Error('Not an opaque sRGB color: ' + value);
        return numbers.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
          .reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
      }
      function ratio(fg, bg) {
        const background = css(bg);
        if (background.backgroundImage !== 'none') throw new Error('Unexpected competing background: ' + bg);
        const colors = [luminance(css(fg).color), luminance(background.backgroundColor)];
        return (Math.max(...colors) + .05) / (Math.min(...colors) + .05);
      }
      const result = [];
      for (const alpha of ['.46', '.80']) {
        document.documentElement.style.setProperty('--glass-alpha', alpha);
        result.push(ratio('.clock-setting-label', '.clock-settings-drawer'), ratio('.clock-settings-drawer', '.clock-settings-drawer'));
      }
      for (const mode of ['light', 'dark']) {
        document.documentElement.dataset.colorMode = mode;
        result.push(ratio('.quick-dock-icon svg', '.quick-effect-dock'), ratio('.quick-effect-input input', '.quick-effect-input'),
          ratio('.quick-effect-result strong', '.quick-effect-results li'), ratio('.quick-effects', '.quick-effects'));
      }
      const opens = ${JSON.stringify(opens)};
      deliverQuickOpen(opens[0]);
      const dark = document.documentElement.dataset.colorMode;
      deliverQuickOpen(opens[1]);
      const light = document.documentElement.dataset.colorMode;
      showQuickFilters();
      const nativeDock = ratio('#native .quick-effect-tabs .quick-dock-icon svg', '#native .quick-effect-dock');
      deliverQuickOpen({ ...opens[1], colorMode: 'invalid' });
      document.body.dataset.nativeModes = [dark, light, document.documentElement.dataset.colorMode].join(',');
      document.body.dataset.ratios = [...result, nativeDock].join(',');
    </script></body></html>`);
  const dom = execFileSync(chromium, ['--headless=new', '--no-first-run', '--disable-gpu', '--disable-background-networking',
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), `--user-data-dir=${path.join(root, 'profile')}`, '--dump-dom', pathToFileURL(fixture).href],
    { timeout: 20000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const ratios = dom.match(/<body[^>]*\bdata-ratios="([\d.,]+)"/i)?.[1].split(',').map(Number);
  assert.match(dom, /data-native-modes="dark,light,light"/);
  assert.equal(ratios?.length, 13, 'headless browser measured resolved foregrounds and backgrounds');
  assert.ok(ratios.every(value => value >= 4.5), `contrast ratios: ${ratios.join(', ')}`);
});

async function nonzeroBackup(service, sameTheme = false) {
  const v1 = await service.post({ appearancePatch: { theme: 'violet' } });
  const files = ['workspace.json', 'workspace-sync.json'].map(file => path.join(service.dataRoot, file));
  const copies = files.map(file => fs.readFileSync(file));
  const restore = () => files.forEach((file, i) => fs.writeFileSync(file, copies[i]));
  await service.post({ appearancePatch: sameTheme ? { dim: 30 } : { theme: 'ice' } });
  const v3 = await service.post({ appearancePatch: sameTheme ? { dim: 31 } : { theme: 'rose' } });
  return { restore, v1, v3 };
}

test('same-epoch nonzero rollback is confirmed after a CAS rejection; the next attempt uses rev 1, not rev 3', async t => {
  const service = workspace(t), env = browser(), pane = env.pane(), other = env.pane();
  t.after(() => { pane.close(); other.close(); });
  const { restore, v1, v3 } = await nonzeroBackup(service, true);
  const started = deferred(), reply = deferred(), writes = [];
  const adapter = { async request(url, method, body) {
    if (method === 'POST') {
      writes.push(plain(body));
      if (writes.length === 1) { started.resolve(); await reply.promise; }
    }
    return service.request(url, method, body);
  } };
  await pane.sync.fetchSharedUiState(adapter);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'amber' } });
  const writing = pane.sync.flushSharedUiState();
  await started.promise;
  restore();
  assert.equal((await service.get()).revision, 1);
  reply.resolve();
  assert.equal(await writing, false, 'the verification GET fenced even the rejection reply');
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.deepEqual(writes[1], writes[0], 'confirm the exact rejection in the current incarnation before rebasing');
  assert.deepEqual(writes.map(item => item.baseVersions.appearance), [3, 3, 1]);
  assert.deepEqual(writes.map(item => item.baseCommitTokens.appearance),
    [v3.fieldCommitTokens.appearance, v3.fieldCommitTokens.appearance, v1.fieldCommitTokens.appearance]);
  assert.ok(writes.every(item => item.expectedWorkspaceEpoch === v3.workspaceEpoch));
  assert.notEqual(writes[0].requestId, writes[2].requestId);
  other.sync.sendPanelEvent('com.aelocalizer.cep.ui-state', { state: v3 });
  await turn();
  assert.deepEqual(plain(pane.sync.readConfirmedUiState()), await service.get());
  assert.equal(pane.sync.readConfirmedUiState().revision, 2);
  assert.deepEqual(pane.sync.readInitialSharedUiState().appearance.theme, 'amber');
});

test('equal revision after a same-epoch restore does not allow a stale CAS to overwrite a peer', async t => {
  const service = workspace(t), pane = browser().pane(), writes = [];
  t.after(() => pane.close());
  const { restore, v3 } = await nonzeroBackup(service);
  const adapter = { async request(url, method, body) {
    if (method === 'POST') writes.push(plain(body));
    return service.request(url, method, body);
  } };
  await pane.sync.fetchSharedUiState(adapter);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'stale' } });
  restore();
  await service.post({ appearancePatch: { theme: 'peer-1' } });
  const peer = await service.post({ appearancePatch: { theme: 'peer-2' } });
  assert.equal(peer.workspaceEpoch, v3.workspaceEpoch);
  assert.equal(peer.revision, v3.revision);
  assert.deepEqual(peer.fieldVersions, v3.fieldVersions);
  assert.notEqual(peer.fieldCommitTokens.appearance, v3.fieldCommitTokens.appearance);
  await pane.sync.fetchSharedUiState(adapter, true);
  assert.equal(pane.sync.readConfirmedUiState().appearance.theme, 'peer-2');
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.equal(writes.length, 1, 'check the original receipt using its fenced CAS; never rebuild the conflicting intent');
  assert.equal(writes[0].baseCommitTokens.appearance, v3.fieldCommitTokens.appearance);
  assert.equal((await service.post(writes[0])).replayed, true);
  assert.deepEqual((await service.post(writes[0])).rejectedFields, ['appearance']);
  assert.deepEqual(plain(pane.sync.readConfirmedUiState()), await service.get());
  assert.equal((await service.get()).appearance.theme, 'peer-2');
  assert.equal(pane.sync.readInitialSharedUiState().appearance.theme, 'peer-2');
});

test('a new panel verifies a lower same-epoch GET instead of trusting a future boot mirror', async t => {
  const service = workspace(t), pane = browser(service.dataRoot).pane();
  t.after(() => pane.close());
  const { restore, v1 } = await nonzeroBackup(service);
  assert.equal(pane.sync.readConfirmedUiState().revision, 3);
  restore();
  let reads = 0;
  const adapter = { request(...args) { reads++; return service.request(...args); } };
  await pane.sync.fetchSharedUiState(adapter);
  assert.equal(reads, 2);
  assert.deepEqual(plain(pane.sync.readConfirmedUiState()), await service.get());
  assert.equal(pane.sync.readConfirmedUiState().revision, v1.revision);
});

test('a forced rollback read is fenced by a newer confirmed write and fences a retired write in turn', async t => {
  const service = workspace(t), pane = browser().pane();
  t.after(() => pane.close());
  const { restore, v1 } = await nonzeroBackup(service, true);
  const oldRead = deferred(), heldPost = deferred(), posted = deferred();
  let deferGet = false, deferPost = false;
  const adapter = { async request(url, method, body) {
    if (method === 'GET' && deferGet) { deferGet = false; return oldRead.promise; }
    const raw = await service.request(url, method, body);
    if (method === 'POST' && deferPost) { deferPost = false; posted.resolve(raw); await heldPost.promise; }
    return raw;
  } };
  await pane.sync.fetchSharedUiState(adapter);
  deferGet = true;
  const late = pane.sync.fetchSharedUiState(adapter, true);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { dim: 60 } });
  assert.equal(await pane.sync.flushSharedUiState(true), true); // pagehide writes do not wait on a cached GET.
  oldRead.resolve(v1);
  await late;
  assert.equal(pane.sync.readConfirmedUiState().revision, 4);
  pane.window.dispatchEvent(new Event('pageshow'));
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'emerald' } });
  deferPost = true;
  const writing = pane.sync.flushSharedUiState();
  assert.equal((await posted.promise).revision, 5);
  restore();
  await pane.sync.fetchSharedUiState(adapter, true);
  heldPost.resolve();
  assert.equal(await writing, false);
  assert.equal(pane.sync.readConfirmedUiState().revision, 1);
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.equal((await service.get()).appearance.theme, 'emerald');
});

test('a rollback discovered by the receipt verification GET cannot acknowledge that retired success', async t => {
  const service = workspace(t), pane = browser().pane(), writes = [];
  t.after(() => pane.close());
  const v1 = await service.post({ appearancePatch: { theme: 'ice' } });
  const files = ['workspace.json', 'workspace-sync.json'].map(name => path.join(service.dataRoot, name));
  const copies = files.map(file => fs.readFileSync(file));
  const posted = deferred(), release = deferred();
  const adapter = { async request(url, method, body) {
    const raw = await service.request(url, method, body);
    if (method === 'POST' && writes.push(plain(body)) === 1) { posted.resolve(raw); await release.promise; }
    return raw;
  } };
  await pane.sync.fetchSharedUiState(adapter);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'rose' } });
  const flushing = pane.sync.flushSharedUiState();
  const receipt = await posted.promise;
  assert.equal(receipt.revision, 2);
  await pane.sync.fetchSharedUiState(adapter, true);
  assert.equal(pane.sync.readConfirmedUiState().revision, 2);
  files.forEach((file, i) => fs.writeFileSync(file, copies[i]));
  release.resolve();
  assert.equal(await flushing, false);
  assert.equal(pane.sync.readConfirmedUiState().workspaceEpoch, v1.workspaceEpoch);
  assert.equal(pane.sync.readConfirmedUiState().revision, 1);
  assert.equal(pane.sync.readConfirmedUiState().appearance.theme, 'ice');
  assert.equal(pane.sync.readInitialSharedUiState().appearance.theme, 'rose');
  const key = `ui-state-pending.${writes[0].requestId}`;
  assert.deepEqual(JSON.parse(pane.localStorage.getItem(key)).patch, writes[0]);
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.deepEqual(writes, [writes[0], writes[0]], 'verify the original ID, versions and commit tokens');
  assert.equal((await service.get()).appearance.theme, 'rose');
  assert.equal(pane.localStorage.getItem(key), null);
});

// v9 persisted per-key comparisons and predecessor links but no baseline (or format marker).
function round9Appearance(base, id, order, appearancePatch, edits, predecessors = {}) {
  const origin = 'round9-panel';
  return { id, origin, order, attempt: 0, workspaceEpoch: base.workspaceEpoch, deferredCas: false,
    predecessors: { appearance: predecessors }, intents: { appearance: edits }, patch: {
      requestId: id, clientId: origin, clientRequestSeq: order, expectedWorkspaceEpoch: base.workspaceEpoch,
      baseVersions: { appearance: base.fieldVersions.appearance }, baseCommitTokens: { appearance: base.fieldCommitTokens.appearance },
      appearancePatch,
    } };
}

for (const scenario of ['unchanged', 'new commit', 'missing CAS', 'missing epoch', 'wrong group comparison', 'missing atomic edit',
  'missing atomic group', 'wrong target', 'untracked field', 'unverified predecessor']) {
  test(`restores a v9 durable outbox only with its original proven CAS (${scenario})`, async t => {
    const service = workspace(t), env = browser(service.dataRoot), writer = env.pane();
    const oldWallpaper = { backdropKind: 'image', backdropSource: 'cep', backdropPath: 'A.jpg', backdropName: 'A.jpg', backdropAssetId: '' };
    const nextWallpaper = { ...oldWallpaper, backdropPath: 'B.jpg', backdropName: 'B.jpg' };
    const v1 = await service.post({ appearance: { theme: 'ice', ...oldWallpaper } });
    const group = Object.entries(oldWallpaper).map(([key, before]) => ({ key, before }));
    const edits = [{ key: 'theme', before: 'ice', value: 'rose' }, ...group.map(({ key, before }) => ({ key, before, group, value: nextWallpaper[key] }))];
    const legacy = round9Appearance(v1, 'v9-rose', 1, { theme: 'rose', ...nextWallpaper }, edits,
      scenario === 'unverified predecessor' ? { theme: 'unverified-v9-request' } : {});
    if (scenario === 'missing CAS') delete legacy.patch.baseCommitTokens;
    if (scenario === 'missing epoch') delete legacy.patch.expectedWorkspaceEpoch;
    if (scenario === 'wrong group comparison') group.find(member => member.key === 'backdropName').before = 'not-A.jpg';
    if (scenario === 'missing atomic edit') edits.pop();
    if (scenario === 'missing atomic group') edits.splice(1);
    if (scenario === 'wrong target') edits[0].value = 'amber';
    if (scenario === 'untracked field') {
      legacy.patch.detachedPagesOps = { add: ['clock'] };
      legacy.patch.baseVersions.detachedPages = v1.fieldVersions.detachedPages;
      legacy.patch.baseCommitTokens.detachedPages = v1.fieldCommitTokens.detachedPages;
    }
    const file = path.join(service.dataRoot, `ui-state-pending.${legacy.id}.json`), original = JSON.stringify(legacy);
    fs.writeFileSync(file, original); // A pre-dispatch 503 left this record on disk.
    writer.close();
    const recovery = env.pane(), posts = [];
    t.after(() => recovery.close());
    const adapter = { request(url, method, body) {
      if (method === 'POST') {
        posts.push(plain(body));
        const upgraded = JSON.parse(fs.readFileSync(file));
        assert.deepEqual(upgraded.intents.appearance[0].baseline, {
          epoch: v1.workspaceEpoch, version: v1.fieldVersions.appearance, token: v1.fieldCommitTokens.appearance,
        });
      }
      return service.request(url, method, body);
    } };
    await recovery.sync.fetchSharedUiState(adapter, true);
    if (scenario === 'new commit') await service.post({ appearancePatch: { dim: 42 } }); // Values match; the cached CAS is stale.
    const recovered = scenario === 'unchanged';
    assert.equal(await recovery.sync.flushSharedUiState(scenario === 'new commit'), recovered);
    assert.deepEqual(posts, recovered ? [legacy.patch] : []);
    assert.deepEqual((await service.get()).appearance, recovered ? { theme: 'rose', ...nextWallpaper } :
      { theme: 'ice', ...oldWallpaper, ...(scenario === 'new commit' && { dim: 42 }) });
    if (recovered) {
      assert.equal(fs.existsSync(file), false);
      assert.equal(recovery.sync.getSharedUiSaveError(), null);
    } else {
      assert.equal(fs.readFileSync(file, 'utf8'), original);
      assert.equal(recovery.sync.readInitialSharedUiState().appearance.theme, edits[0].value);
      assert.match(recovery.sync.getSharedUiSaveError().text, /未保存.*待写记录已保留/);
    }
  });
}

test('linked v9 records can advance from an independently verified predecessor receipt', async t => {
  const service = workspace(t), pane = browser(service.dataRoot).pane(), posts = [], receipts = [];
  t.after(() => pane.close());
  const v1 = await service.post({ appearance: { theme: 'ice' } });
  const a = round9Appearance(v1, 'v9-a', 1, { theme: 'rose' }, [{ key: 'theme', before: 'ice', value: 'rose' }]);
  const b = round9Appearance(v1, 'v9-b', 2, { theme: 'amber' }, [{ key: 'theme', before: 'ice', value: 'amber' }], { theme: a.id });
  for (const batch of [a, b]) fs.writeFileSync(path.join(service.dataRoot, `ui-state-pending.${batch.id}.json`), JSON.stringify(batch));
  const committed = await service.request(route, 'POST', a.patch); // A committed before the prior panel received its reply.
  const adapter = { async request(url, method, body) {
    if (method === 'POST') posts.push(plain(body));
    const response = await service.request(url, method, body);
    if (response?.receiptLookup) receipts.push(response.receiptLookup);
    return response;
  } };
  await pane.sync.fetchSharedUiState(adapter, true);
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.deepEqual(receipts.map(row => [row.requestId, row.status]), [[a.id, 'found'], [b.id, 'missing']]);
  assert.equal(posts.length, 1);
  assert.notEqual(posts[0].requestId, b.id);
  assert.deepEqual(posts[0].baseVersions, { appearance: committed.fieldVersions.appearance });
  assert.deepEqual(posts[0].baseCommitTokens, { appearance: committed.fieldCommitTokens.appearance });
  assert.equal((await service.get()).appearance.theme, 'amber');
});

for (const scenario of ['found', 'missing', 'expired', 'different commit', 'wrong before', 'rejected field']) {
  test(`recovers the isolated v9 successor only from a matching exact receipt (${scenario})`, async t => {
    const service = workspace(t), pane = browser(service.dataRoot).pane(), requests = [];
    t.after(() => pane.close());
    const v1 = await service.post({ appearance: { theme: 'ice' } });
    const origin = 'mjwtnk00-0cyk5rcyk5ra', predecessor = `${origin}-1`, id = `${origin}-3`;
    if (scenario === 'rejected field') await service.post({ appearancePatch: { theme: 'rose' } });
    const v2 = await service.request(route, 'POST', { requestId: predecessor, clientId: origin, clientRequestSeq: 1,
      expectedWorkspaceEpoch: v1.workspaceEpoch, baseVersions: { appearance: v1.fieldVersions.appearance },
      baseCommitTokens: { appearance: v1.fieldCommitTokens.appearance }, appearancePatch: { theme: 'rose' } });
    const base = scenario === 'different commit' ? await service.post({ appearancePatch: { dim: 23 } }) : v2;
    // Captured from the v9 writer: A was independently acknowledged and
    // dequeued, then B's POST hit a pre-dispatch 503. Parameterize the actual
    // record with the workspace's generated epoch and CAS stamp.
    const b = { id, origin, order: 1767355200000001, attempt: 0, workspaceEpoch: base.workspaceEpoch,
      predecessors: { appearance: { theme: predecessor } },
      intents: { appearance: [{ key: 'theme', value: 'amber', before: scenario === 'wrong before' ? 'ice' : 'rose', linkedBeforeKnown: true }] },
      patch: { requestId: id, expectedWorkspaceEpoch: base.workspaceEpoch, clientId: origin, clientRequestSeq: 2,
        baseVersions: { appearance: base.fieldVersions.appearance }, baseCommitTokens: { appearance: base.fieldCommitTokens.appearance },
        appearancePatch: { theme: 'amber' } },
    };
    const filename = path.join(service.dataRoot, `ui-state-pending.${b.id}.json`), original = JSON.stringify(b);
    fs.writeFileSync(filename, original);
    const hideReceipt = scenario === 'missing' || scenario === 'expired';
    if (hideReceipt) {
      const stateFile = path.join(service.dataRoot, 'workspace.json');
      const state = JSON.parse(fs.readFileSync(stateFile));
      state.uiStateReceipts = state.uiStateReceipts.filter(row => row.requestId !== predecessor);
      if (scenario === 'missing') state.uiStateProcessed = state.uiStateProcessed.filter(id => id !== predecessor);
      fs.writeFileSync(stateFile, JSON.stringify(state));
    }
    const adapter = { async request(url, method, body) {
      const raw = await service.request(url, method, body);
      if (raw.receiptLookup || method === 'POST') requests.push(raw.receiptLookup ?? plain(body));
      return raw;
    } };
    await pane.sync.fetchSharedUiState(adapter, true);
    const saved = scenario === 'found';
    assert.equal(await pane.sync.flushSharedUiState(), saved);
    assert.deepEqual([requests[0].requestId, requests[0].status], [predecessor, hideReceipt ? scenario : 'found']);
    assert.equal((await service.get()).appearance.theme, saved ? 'amber' : 'rose');
    if (saved) {
      assert.deepEqual(requests.slice(1), [b.patch]);
      assert.equal(fs.existsSync(filename), false);
    } else {
      assert.deepEqual(requests.slice(1), [{ requestId: b.id, status: 'missing' }]);
      assert.equal(fs.readFileSync(filename, 'utf8'), original);
      assert.match(pane.sync.getSharedUiSaveError().text, /未保存.*待写记录已保留/);
    }
  });
}

// Records captured by enqueuing through the v9 writer. Only the workspace
// epoch and field CAS stamps are supplied by this run's real local service.
function capturedV9(base, seq, intents, predecessors) {
  const origin = 'mjwtnk00-0cyk5rcyk5ra', id = `${origin}-${2 * seq - 1}`, scoped = Object.keys(intents);
  return { id, origin, order: 1767355200000000 + seq - 1, attempt: 0, workspaceEpoch: base.workspaceEpoch, predecessors, intents, patch: {
    requestId: id, expectedWorkspaceEpoch: base.workspaceEpoch, clientId: origin, clientRequestSeq: seq,
    baseVersions: Object.fromEntries(scoped.map(field => [field, base.fieldVersions[field]])),
    baseCommitTokens: Object.fromEntries(scoped.map(field => [field, base.fieldCommitTokens[field]])),
    ...Object.fromEntries(scoped.map(field => [`${field}Patch`, Object.fromEntries(intents[field].map(({ key, value }) => [key, value]))])),
  } };
}

for (const alreadyVisible of [false, true]) for (const conflict of [false, true]) {
  test(`recovers a mixed v9 successor atomically (GET saw A=${alreadyVisible}, wallpaper conflict=${conflict})`, async t => {
    const service = workspace(t), pane = browser(service.dataRoot).pane(), posts = [];
    t.after(() => pane.close());
    const wallpaper = { backdropKind: 'video', backdropSource: 'cep', backdropPath: 'A.mp4', backdropName: 'A.mp4', backdropAssetId: '' };
    const next = { ...wallpaper, backdropPath: 'B.mp4', backdropName: 'B.mp4' };
    const v1 = await service.post({ appearance: { ...wallpaper, videoPaused: false } });
    const a = capturedV9(v1, 1, { appearance: [{ key: 'videoPaused', value: true, before: false }] }, { appearance: {} });
    if (alreadyVisible) await service.request(route, 'POST', a.patch); // Lost POST reply: A is still queued.
    const observed = alreadyVisible ? await service.get() : v1; // The old panel did GET before B was enqueued.
    assert.equal(observed.appearance.videoPaused, alreadyVisible);
    const group = Object.entries(wallpaper).map(([key, before]) => ({ key, before: conflict && key === 'backdropAssetId' ? 'other-asset' : before }));
    const b = capturedV9(observed, 2, { appearance: [
      { key: 'videoPaused', value: false, before: false, linkedBeforeKnown: true },
      ...group.map(({ key, before }) => ({ key, before, group, value: next[key] })),
    ] }, { appearance: { videoPaused: a.id } });
    const file = id => path.join(service.dataRoot, `ui-state-pending.${id}.json`);
    for (const batch of [a, b]) fs.writeFileSync(file(batch.id), JSON.stringify(batch));
    const adapter = { request(url, method, body) {
      if (method === 'POST') posts.push(plain(body));
      return service.request(url, method, body);
    } };
    await pane.sync.fetchSharedUiState(adapter, true);
    assert.equal(await pane.sync.flushSharedUiState(), !conflict);
    assert.equal(fs.existsSync(file(a.id)), false);
    assert.deepEqual((await service.get()).appearance, { ...(conflict ? wallpaper : next), videoPaused: conflict });
    if (conflict) {
      assert.deepEqual(posts, alreadyVisible ? [] : [a.patch]);
      const { legacyEvidence, ...pending } = JSON.parse(fs.readFileSync(file(b.id), 'utf8'));
      assert.deepEqual(pending, b, 'the independent wallpaper conflict must not rewrite the original record');
      assert.equal(legacyEvidence.appearance[0].committedRequestId, a.id);
      assert.match(pane.sync.getSharedUiSaveError().text, /未保存.*待写记录已保留/);
    } else {
      const receipt = (await service.request(`${route}?receipt=${a.id}`, 'GET')).receiptLookup.receipt;
      assert.equal(posts.length, alreadyVisible ? 1 : 2);
      const saved = posts.at(-1);
      if (alreadyVisible) assert.deepEqual(saved, b.patch, 'only linked comparisons changed, not the original ID or CAS');
      else assert.notEqual(saved.requestId, b.id);
      assert.deepEqual(saved.appearancePatch, b.patch.appearancePatch);
      assert.deepEqual(saved.baseVersions, { appearance: receipt.fieldVersions.appearance });
      assert.deepEqual(saved.baseCommitTokens, { appearance: receipt.fieldCommitTokens.appearance });
      assert.equal(fs.existsSync(file(b.id)), false);
    }
  });
}

for (const scenario of ['original CAS', 'predecessor base CAS', 'new field stamp', 'independent key conflict', 'wallpaper conflict']) {
  test(`recovers the v9 queue after B was persisted but deleting A hit EBUSY (${scenario})`, async t => {
    const service = workspace(t), posts = [], lookups = [];
    const wallpaper = { backdropKind: 'video', backdropSource: 'cep', backdropPath: 'A.mp4', backdropName: 'A.mp4', backdropAssetId: '' };
    const next = { ...wallpaper, backdropPath: 'B.mp4', backdropName: 'B.mp4' };
    const v1 = await service.post({ appearance: { ...wallpaper, videoPaused: false, dim: 20 } });
    const a = capturedV9(v1, 1, { appearance: [{ key: 'videoPaused', value: true, before: false }] }, { appearance: {} });
    const reply = await service.request(route, 'POST', a.patch);
    const observed = await service.get(); // v9 saw the commit on GET before enqueueing B and receiving A's reply.
    assert.equal(observed.appearance.videoPaused, true);
    const group = Object.entries(wallpaper).map(([key, before]) => ({ key, before: scenario === 'wallpaper conflict' && key === 'backdropKind' ? 'image' : before }));
    const b = capturedV9(scenario === 'predecessor base CAS' ? v1 : observed, 2, { appearance: [
      { key: 'videoPaused', value: false, before: false, linkedBeforeKnown: true },
      { key: 'dim', value: 25, before: scenario === 'independent key conflict' ? 15 : 20 },
      ...group.map(({ key, before }) => ({ key, before, group, value: next[key] })),
    ] }, { appearance: { videoPaused: a.id } });
    const file = id => path.join(service.dataRoot, `ui-state-pending.${id}.json`);
    const read = id => JSON.parse(fs.readFileSync(file(id), 'utf8'));
    const persist = batch => fs.writeFileSync(file(batch.id), JSON.stringify(batch));
    for (const batch of [a, b]) persist(batch);

    // Replay v9 acknowledge/rebase's successful receipt path for this pair:
    // advance ONLY comparisons linked to A, persist B, then dequeue A.
    assert.equal(reply.requestId, a.id);
    assert.deepEqual(reply.appliedFields, ['appearance']);
    assert.deepEqual(reply.rejectedFields, []);
    assert.deepEqual([reply.workspaceEpoch, reply.fieldVersions, reply.fieldCommitTokens],
      [observed.workspaceEpoch, observed.fieldVersions, observed.fieldCommitTokens]);
    const unlink = fs.unlinkSync;
    const remove = t.mock.method(fs, 'unlinkSync', pathname => {
      if (pathname !== file(a.id)) return unlink(pathname);
      assert.equal(read(b.id).intents.appearance[0].before, true, 'B must already be persisted');
      assert.deepEqual(read(b.id).patch, b.patch);
      throw Object.assign(new Error('v9 queue record is busy'), { code: 'EBUSY' });
    });
    try {
      const successor = read(b.id), keys = new Set(a.intents.appearance.map(edit => edit.key));
      const advance = member => {
        if (successor.predecessors.appearance[member.key] !== a.id || !keys.has(member.key)) return false;
        member.before = reply.appearance[member.key];
        return true;
      };
      for (const edit of successor.intents.appearance) {
        if (advance(edit)) edit.linkedBeforeKnown = true;
        edit.group?.forEach(advance);
      }
      persist(successor);
      assert.throws(() => fs.unlinkSync(file(a.id)), { code: 'EBUSY' });
    } finally { remove.mock.restore(); }
    assert.deepEqual(read(a.id), a);
    const interrupted = read(b.id);
    if (scenario === 'new field stamp') await service.post({ appearancePatch: { colorMode: 'light' } });

    const restarted = browser(service.dataRoot).pane();
    t.after(() => restarted.close());
    const adapter = { async request(url, method, body) {
      if (method === 'POST') posts.push(plain(body));
      const result = await service.request(url, method, body);
      if (result.receiptLookup) lookups.push([result.receiptLookup.requestId, result.receiptLookup.status]);
      return result;
    } };
    await restarted.sync.fetchSharedUiState(adapter, true);
    const saved = scenario === 'original CAS';
    assert.equal(await restarted.sync.flushSharedUiState(), saved);
    assert.deepEqual(lookups[0], [a.id, 'found']);
    assert.equal(fs.existsSync(file(a.id)), false);
    assert.deepEqual(posts, saved ? [b.patch] : []);
    assert.deepEqual((await service.get()).appearance, saved ? { ...next, videoPaused: false, dim: 25 } :
      { ...wallpaper, videoPaused: true, dim: 20, ...(scenario === 'new field stamp' && { colorMode: 'light' }) });
    if (saved) assert.equal(fs.existsSync(file(b.id)), false);
    else {
      const { legacyEvidence, ...remaining } = read(b.id);
      assert.deepEqual(remaining, interrupted);
      assert.match(restarted.sync.getSharedUiSaveError().text, /未保存.*待写记录已保留/);
    }
  });
}

for (const scenario of ['two predecessor fields', 'rebuilt same-key predecessor', 'missing evidence']) {
  test(`restores a real three-record v9 queue across a second restart (${scenario})`, async t => {
    const service = workspace(t), env = browser(service.dataRoot), pane = env.pane();
    t.after(() => pane.close());
    const v1 = await service.post({ appearance: { theme: 'ice' }, clockPrefs: { hour12: false } });
    const chain = scenario === 'rebuilt same-key predecessor', missing = scenario === 'missing evidence';
    const theme = (value, linked = false) => [{ key: 'theme', value, before: 'ice', ...(linked && { linkedBeforeKnown: true }) }];
    const clock = (value, linked = false) => [{ key: 'hour12', value, before: false, ...(linked && { linkedBeforeKnown: true }) }];
    const a = capturedV9(v1, 1, { appearance: theme('rose') }, { appearance: {} });
    const b = chain ? capturedV9(v1, 2, { appearance: theme('amber', true) }, { appearance: { theme: a.id } }) :
      capturedV9(v1, 2, { clockPrefs: clock(true) }, { clockPrefs: {} });
    const c = chain ? capturedV9(v1, 3, { appearance: theme('violet', true) }, { appearance: { theme: b.id } }) :
      capturedV9(v1, 3, { appearance: theme('amber', true), clockPrefs: clock(false, true) },
        { appearance: { theme: a.id }, clockPrefs: { hour12: b.id } });
    const file = id => path.join(service.dataRoot, `ui-state-pending.${id}.json`);
    const read = id => JSON.parse(fs.readFileSync(file(id), 'utf8'));
    for (const batch of [a, b, c]) fs.writeFileSync(file(batch.id), JSON.stringify(batch));
    const firstPosts = [];
    const initial = { async request(url, method, body) {
      if (method === 'POST' && firstPosts.push(plain(body)) === 2) {
        if (chain) await service.request(url, method, body); // Rebuilt B commits but the reply is lost.
        throw new Error(chain ? 'lost rebuilt B reply' : '503 before dispatching B');
      }
      return service.request(url, method, body);
    } };
    await pane.sync.fetchSharedUiState(initial, true);
    assert.equal(await pane.sync.flushSharedUiState(), false);
    assert.equal(fs.existsSync(file(a.id)), false);
    assert.deepEqual(firstPosts[0], a.patch);
    const rebuiltBId = firstPosts[1].requestId;
    if (chain) {
      assert.notEqual(rebuiltBId, b.id);
      assert.equal(read(b.id).patch.requestId, rebuiltBId);
      assert.equal((await service.get()).appearance.theme, 'amber');
    } else {
      const pending = read(c.id), [proof] = pending.legacyEvidence.appearance;
      assert.deepEqual(pending.patch, c.patch);
      assert.deepEqual(pending.intents, c.intents);
      assert.equal(pending.legacyEvidence.clockPrefs, undefined);
      assert.equal(proof.committedRequestId, a.id);
      assert.equal(proof.cells[0].before, 'ice');
      assert.equal(proof.cells[0].value, 'rose');
      // Even with A's server receipt gone, its verified, exact proof survived
      // in C. Losing that durable proof as well must block the whole batch.
      const stateFile = path.join(service.dataRoot, 'workspace.json');
      const state = JSON.parse(fs.readFileSync(stateFile));
      state.uiStateReceipts = state.uiStateReceipts.filter(row => row.requestId !== a.id);
      fs.writeFileSync(stateFile, JSON.stringify(state));
      if (missing) {
        delete pending.legacyEvidence;
        fs.writeFileSync(file(c.id), JSON.stringify(pending));
      }
    }
    pane.close();
    const recovery = env.pane(), posts = [], lookups = [];
    t.after(() => recovery.close());
    const adapter = { async request(url, method, body) {
      if (method === 'POST') {
        posts.push(plain(body));
        if (body.appearancePatch) {
          assert.equal(fs.existsSync(file(b.id)), false);
          const { legacyEvidence } = read(c.id);
          const proof = (chain ? legacyEvidence.appearance : legacyEvidence.clockPrefs).find(entry => entry.predecessorId === b.id);
          const before = await service.get(), field = chain ? 'appearance' : 'clockPrefs';
          assert.equal(proof.committedRequestId, rebuiltBId);
          assert.deepEqual(proof.commit, { epoch: before.workspaceEpoch, version: before.fieldVersions[field], token: before.fieldCommitTokens[field] });
          assert.equal(body.baseVersions[field], proof.commit.version);
          assert.equal(body.baseCommitTokens[field], proof.commit.token);
        }
      }
      const raw = await service.request(url, method, body);
      if (raw.receiptLookup) lookups.push([raw.receiptLookup.requestId, raw.receiptLookup.status]);
      return raw;
    } };
    await recovery.sync.fetchSharedUiState(adapter, true);
    assert.equal(await recovery.sync.flushSharedUiState(), !missing);
    const saved = await service.get();
    assert.equal(fs.existsSync(file(c.id)), missing);
    assert.equal(saved.appearance.theme, chain ? 'violet' : missing ? 'rose' : 'amber');
    assert.equal(saved.clockPrefs.hour12, missing);
    if (chain) assert.deepEqual(lookups, [[rebuiltBId, 'found'], [c.id, 'missing']]);
    else assert.deepEqual(posts[0], b.patch);
    assert.equal(posts.length, chain || missing ? 1 : 2);
    if (missing) {
      assert.deepEqual(read(c.id).patch, c.patch);
      assert.match(recovery.sync.getSharedUiSaveError().text, /未保存.*待写记录已保留/);
    }
  });
}

for (const branch of ['unseen restore', 'diverged v3', 'diverged wallpaper v3', 'unproven successor', 'descendant v3', 'mismatched receipt']) {
  test(`delayed success is checked against independent authority and original history (${branch})`, async t => {
    const service = workspace(t), pane = browser().pane(), writes = [], lookups = [];
    t.after(() => pane.close());
    const wallpaper = name => ({ backdropKind: 'image', backdropSource: 'cep', backdropPath: `E:/${name}.jpg`, backdropName: `${name}.jpg`, backdropAssetId: '' });
    const testGroup = branch === 'diverged wallpaper v3';
    const appearance = theme => ({ theme, ...(testGroup ? wallpaper(theme) : {}) });
    const v1 = await service.post({ appearancePatch: appearance('ice') });
    const backup = ['workspace.json', 'workspace-sync.json'].map(name => path.join(service.dataRoot, name))
      .map(file => [file, fs.readFileSync(file)]);
    const posted = deferred(), release = deferred();
    const adapter = { async request(url, method, body) {
      const raw = await service.request(url, method, body);
      if (method === 'POST' && writes.push(plain(body)) === 1) { posted.resolve(raw); await release.promise; }
      if (url.includes('?receipt=')) {
        lookups.push(raw.receiptLookup);
        if (branch === 'mismatched receipt') raw.receiptLookup.receipt.fieldCommitTokens.appearance = 'different-token';
      }
      return raw;
    } };
    await pane.sync.fetchSharedUiState(adapter);
    pane.sync.pushSharedUiState(adapter, { appearancePatch: appearance('rose') });
    const flushing = pane.sync.flushSharedUiState();
    const delayed = await posted.promise;
    assert.equal(delayed.fieldVersions.appearance, 2);
    const diverged = testGroup || branch === 'diverged v3' || branch === 'unproven successor';
    if (diverged) {
      await pane.sync.fetchSharedUiState(adapter, true);
      assert.equal(pane.sync.readConfirmedUiState().fieldCommitTokens.appearance, delayed.fieldCommitTokens.appearance);
      assert.equal(pane.sync.readConfirmedUiState().appearance.theme, 'rose');
    }
    pane.sync.pushSharedUiState(adapter, { appearancePatch: appearance('amber') });
    const keys = () => storageKeys(pane).filter(key => key.startsWith('ui-state-pending.'));
    const queue = () => keys().map(key => pane.localStorage.getItem(key));
    if (diverged) {
      const key = keys().find(key => JSON.parse(pane.localStorage.getItem(key)).patch.appearancePatch.theme === 'amber');
      const successor = JSON.parse(pane.localStorage.getItem(key));
      const [edit] = successor.intents.appearance;
      assert.equal(edit.before, 'ice');
      if (testGroup) {
        const atomicEdits = successor.intents.appearance.filter(member => member.group);
        assert.equal(atomicEdits.length, 5);
        for (const { before, key, group } of atomicEdits) {
          assert.equal(before, wallpaper('ice')[key]);
          assert.deepEqual(Object.fromEntries(group.map(member => [member.key, member.before])), wallpaper('ice'));
        }
      }
      assert.equal(successor.patch.baseVersions.appearance, v1.fieldVersions.appearance);
      assert.equal(successor.patch.baseCommitTokens.appearance, v1.fieldCommitTokens.appearance);
      if (branch === 'unproven successor') {
        // Simulate an older durable outbox that recorded the GET result as its
        // baseline but has no proof that the predecessor was acknowledged.
        edit.before = 'rose';
        delete edit.baseline;
        pane.localStorage.setItem(key, JSON.stringify(successor));
      }
    }
    const before = queue();
    assert.equal(before.length, 2);
    const restored = branch === 'unseen restore' || diverged;
    if (restored) for (const [file, content] of backup) fs.writeFileSync(file, content);
    if (diverged) {
      const peerRose = await service.post({ requestId: 'peer-rose', appearancePatch: appearance('rose') });
      assert.notEqual(peerRose.fieldCommitTokens.appearance, delayed.fieldCommitTokens.appearance);
    }
    if (branch !== 'unseen restore') await service.post({ requestId: 'peer-dim', appearancePatch: { dim: 42 } });
    const authority = await service.get();
    assert.equal(authority.workspaceEpoch, v1.workspaceEpoch);
    assert.equal(authority.fieldVersions.appearance, branch === 'unseen restore' ? 1 : 3);
    if (diverged) await pane.sync.fetchSharedUiState(adapter, true);
    else assert.equal(pane.sync.readConfirmedUiState().appearance.theme, 'ice', 'the panel has not read the branch yet');
    release.resolve();
    assert.equal(await flushing, branch === 'descendant v3');
    assert.equal(lookups[0].requestId, delayed.requestId);
    assert.equal(lookups[0].status, restored ? 'missing' : 'found');
    if (branch === 'descendant v3') {
      assert.deepEqual(queue(), []);
      assert.deepEqual((await service.get()).appearance, { theme: 'amber', dim: 42 });
    } else {
      assert.deepEqual(queue(), before, 'retain both original CAS and successor comparisons');
      assert.equal(writes.length, 1);
      assert.deepEqual(plain(pane.sync.readConfirmedUiState()), authority);
      assert.deepEqual(await service.get(), authority);
      if (diverged) {
        assert.equal(await pane.sync.flushSharedUiState(), true);
        assert.deepEqual(writes[1], writes[0]);
        const successor = before.map(JSON.parse).find(batch => batch.patch.appearancePatch.theme === 'amber');
        assert.ok(lookups.some(lookup => lookup.requestId === successor.patch.requestId && lookup.status === 'missing'));
        assert.equal(writes.length, 2, 'do not submit a successor with an incompatible CAS');
        assert.deepEqual(await service.get(), authority);
        assert.deepEqual(authority.appearance, { ...appearance('rose'), dim: 42 });
      }
    }
  });
}

for (const scenario of ['three pending edits', 'linked edit enqueued after sibling GET']) {
  test(`linked UI CAS cannot overwrite sibling authority (${scenario})`, async t => {
    const service = workspace(t), pane = browser().pane();
    t.after(() => pane.close());
    const v1 = await service.post({ appearancePatch: { theme: 'ice' } });
    const posted = deferred(), release = deferred(), writes = [], lookups = [];
    const queue = () => storageKeys(pane).filter(key => key.startsWith('ui-state-pending.'))
      .map(key => JSON.parse(pane.localStorage.getItem(key)));
    const three = scenario === 'three pending edits';
    let bId, peer, inheritedAfterA;
    const adapter = { async request(url, method, patch) {
      const id = method === 'POST' ? patch.requestId : new URLSearchParams(url.split('?')[1]).get('receipt');
      if (three && bId && id === bId && !peer) {
        // A has been independently verified, but B has not yet reached the service.
        inheritedAfterA = queue().find(row => row.patch.appearancePatch.theme === 'violet').intents.appearance[0];
        peer = await service.post({ appearancePatch: { theme: 'ice', dim: 42 } });
      }
      const raw = await service.request(url, method, patch);
      if (method === 'POST' && writes.push(plain(patch)) === 1) { posted.resolve(raw); await release.promise; }
      if (raw?.receiptLookup) lookups.push(raw.receiptLookup);
      return raw;
    } };
    await pane.sync.fetchSharedUiState(adapter);
    pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'rose' } });
    const flushing = pane.sync.flushSharedUiState();
    const v2 = await posted.promise;
    assert.equal(v2.fieldVersions.appearance, 2);
    if (three) pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'amber' } });
    else peer = await service.post({ appearancePatch: { theme: 'violet', dim: 42 } });
    await pane.sync.fetchSharedUiState(adapter, true);
    assert.equal(pane.sync.readConfirmedUiState().fieldVersions.appearance, three ? 2 : 3);
    assert.equal(pane.sync.readInitialSharedUiState().appearance.theme, three ? 'amber' : 'rose');
    pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: three ? 'violet' : 'amber' } });
    const b = queue().find(row => row.patch.appearancePatch.theme === 'amber');
    bId = b.patch.requestId;
    const cId = queue().find(row => row.patch.appearancePatch.theme === 'violet')?.patch.requestId;
    release.resolve();
    assert.equal(await flushing, true);
    assert.equal(await pane.sync.flushSharedUiState(), true);
    assert.equal(b.patch.baseCommitTokens.appearance, v1.fieldCommitTokens.appearance, 'B inherits the stamp with its baseline');
    assert.equal(peer.fieldVersions.appearance, 3);
    assert.deepEqual((await service.get()).appearance, { theme: three ? 'ice' : 'violet', dim: 42 });
    assert.deepEqual(writes.map(patch => patch.appearancePatch.theme), ['rose']);
    assert.ok(lookups.some(row => row.requestId === bId && row.status === 'missing'));
    if (three) {
      assert.ok(lookups.some(row => row.requestId === cId && row.status === 'missing'));
      assert.equal(inheritedAfterA.before, 'rose');
      assert.equal(inheritedAfterA.baseline.token, v2.fieldCommitTokens.appearance);
    }
    assert.deepEqual(queue(), []);
  });
}

test('a guarded retry with a lost response verifies its historical commit without another POST', async t => {
  const service = workspace(t), pane = browser().pane(), posts = [], receipts = [];
  t.after(() => pane.close());
  await service.post({ appearancePatch: { theme: 'ice' } });
  const posted = deferred(), loseB = deferred();
  const adapter = { async request(url, method, body) {
    const raw = await service.request(url, method, body);
    if (raw?.receiptLookup) receipts.push(raw.receiptLookup);
    if (method === 'POST') {
      posts.push(plain(body));
      if (posts.length === 2) { posted.resolve(raw); await loseB.promise; throw new Error('lost B response'); }
    }
    return raw;
  } };
  await pane.sync.fetchSharedUiState(adapter);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'rose' } });
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'amber' } });
  const flushing = pane.sync.flushSharedUiState();
  const b = await posted.promise;
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'violet' } });
  await service.post({ appearancePatch: { dim: 42 } });
  await pane.sync.fetchSharedUiState(adapter, true);
  loseB.resolve();
  assert.equal(await flushing, false);
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.ok(receipts.some(row => row.requestId === b.requestId && row.status === 'found'));
  assert.deepEqual(posts.map(row => row.appearancePatch.theme), ['rose', 'amber', 'violet']);
  assert.deepEqual((await service.get()).appearance, { theme: 'violet', dim: 42 });
});

for (const replacement of ['lower version', 'same version, different token']) {
  test(`a higher global revision cannot hide an appearance rollback (${replacement})`, async t => {
    const service = workspace(t), pane = browser().pane(), writes = [];
    t.after(() => pane.close());
    const v1 = await service.post({ appearancePatch: { theme: 'ice' } });
    const files = ['workspace.json', 'workspace-sync.json'].map(name => path.join(service.dataRoot, name));
    const copies = files.map(file => fs.readFileSync(file));
    const posted = deferred(), release = deferred();
    const adapter = { async request(url, method, body) {
      const raw = await service.request(url, method, body);
      if (method === 'POST' && writes.push(plain(body)) === 1) { posted.resolve(raw); await release.promise; }
      return raw;
    } };
    await pane.sync.fetchSharedUiState(adapter);
    pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'rose' } });
    pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'amber' } });
    const queue = () => Array.from({ length: pane.localStorage.length }, (_, i) => pane.localStorage.key(i))
      .filter(key => key.startsWith('ui-state-pending.')).map(key => JSON.parse(pane.localStorage.getItem(key)));
    const before = queue();
    assert.equal(before.length, 2);
    assert.equal(before[1].intents.appearance[0].before, 'ice');
    const flushing = pane.sync.flushSharedUiState();
    const retired = await posted.promise;
    assert.equal(retired.revision, 2);
    await pane.sync.fetchSharedUiState(adapter, true);
    assert.equal(pane.sync.readConfirmedUiState().revision, retired.revision);
    files.forEach((file, i) => fs.writeFileSync(file, copies[i]));
    if (replacement === 'lower version') {
      await service.post({ clockPrefsPatch: { hour12: true } });
      await service.post({ detachedPages: ['clock'] });
    } else {
      const newRose = await service.post({ appearancePatch: { theme: 'rose' } });
      assert.equal(newRose.fieldVersions.appearance, retired.fieldVersions.appearance);
      assert.notEqual(newRose.fieldCommitTokens.appearance, retired.fieldCommitTokens.appearance);
      await service.post({ clockPrefsPatch: { hour12: true }, detachedPages: ['clock'] });
    }
    release.resolve();
    assert.equal(await flushing, false);
    const authority = pane.sync.readConfirmedUiState();
    assert.equal(authority.workspaceEpoch, v1.workspaceEpoch);
    assert.equal(authority.revision, 3);
    assert.equal(authority.fieldVersions.appearance, replacement === 'lower version' ? 1 : 2);
    assert.deepEqual(queue(), before, 'neither the old receipt nor its successor comparison may be acknowledged');
    assert.deepEqual(writes, [before[0].patch]);
    await pane.sync.flushSharedUiState();
    assert.deepEqual(writes[1], writes[0], 'recheck with the original ID, versions and tokens');
  });
}

for (const recordedRejection of [false, true]) {
  test(`same-epoch tokenless wallpaper outbox verifies the original ID (${recordedRejection ? 'exact rejection' : 'no receipt'})`, async t => {
    const service = workspace(t), env = browser(service.dataRoot), writer = env.pane(), recovery = env.pane();
    t.after(() => { writer.close(); recovery.close(); });
    const wallpaper = { bgKind: 'image', bgSource: 'cep', bgPath: 'A.jpg', bgName: 'A.jpg', bgAssetId: '' };
    const v1 = await service.post({ clockPrefs: wallpaper });
    await writer.sync.fetchSharedUiState(service);
    for (const name of ['B.jpg', 'C.jpg']) writer.sync.pushSharedUiState(service, { clockPrefsPatch: { bgPath: name, bgName: name } });
    const read = file => JSON.parse(fs.readFileSync(file));
    const files = fs.readdirSync(service.dataRoot).filter(name => name.startsWith('ui-state-pending.'))
      .map(name => path.join(service.dataRoot, name)).sort((a, b) => read(a).order - read(b).order);
    const queue = files.map(read);
    assert.equal(queue.length, 2);
    for (const [i, batch] of queue.entries()) {
      delete batch.predecessors;
      delete batch.patch.baseCommitTokens;
      fs.writeFileSync(files[i], JSON.stringify(batch));
    }
    writer.close();
    if (recordedRejection) {
      const rejected = await service.request(route, 'POST', queue[0].patch);
      assert.deepEqual(rejected.rejectedFields, ['clockPrefs']);
    }
    const posts = [], adapter = { request(url, method, body) {
      if (method === 'POST') posts.push(plain(body));
      return service.request(url, method, body);
    } };
    await recovery.sync.fetchSharedUiState(adapter);
    assert.equal(await recovery.sync.flushSharedUiState(), false, 'an unconfirmed legacy ID must remain queued');
    assert.match(recovery.sync.getSharedUiSaveError().text, /未保存.*待写记录已保留/);
    const check = patch => ({ receiptOnly: true, requestId: patch.requestId, expectedWorkspaceEpoch: v1.workspaceEpoch });
    assert.deepEqual(posts[0], check(queue[0].patch));
    if (recordedRejection) {
      assert.equal(posts.length, 3);
      assert.notEqual(posts[1].requestId, queue[0].patch.requestId);
      assert.equal(posts[1].baseCommitTokens.clockPrefs, v1.fieldCommitTokens.clockPrefs);
      assert.deepEqual(posts[2], check(queue[1].patch));
      assert.equal(fs.existsSync(files[0]), false);
    } else {
      assert.equal(posts.length, 1);
      assert.deepEqual(files.map(file => read(file).patch), queue.map(batch => batch.patch));
      assert.equal(read(files[1]).predecessors.clockPrefs.bgPath, queue[0].id);
    }
    assert.deepEqual(read(files[1]).patch, queue[1].patch);
    const state = read(path.join(service.dataRoot, 'workspace.json'));
    assert.ok(!state.uiStateProcessed?.includes(queue[1].patch.requestId));
    assert.equal((await service.get()).clockPrefs.bgPath, recordedRejection ? 'B.jpg' : 'A.jpg');
    assert.equal(recovery.sync.readInitialSharedUiState().clockPrefs.bgPath, 'C.jpg');
  });
}

test('a sibling theme commit cannot interrupt the receipt read of a concurrent writer', async t => {
  const env = browser(), pane = env.pane(), sibling = env.pane(), service = workspace(t);
  t.after(() => { pane.close(); sibling.close(); });
  const checking = deferred(), release = deferred();
  let hold = false;
  const adapter = { async request(url, method, body) {
    const response = await service.request(url, method, body);
    if (hold && method === 'GET') {
      hold = false;
      checking.resolve();
      await release.promise;
    }
    if (method === 'POST') hold = true;
    return response;
  } };
  await pane.sync.fetchSharedUiState(adapter);
  await sibling.sync.fetchSharedUiState(service);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { panelStyle: 'personal' } });
  const saving = pane.sync.flushSharedUiState();
  await checking.promise;
  pane.visible(false);
  pane.visible(true);
  assert.equal(await sibling.sync.flushSharedUiState(), true);
  await turn();
  release.resolve();
  assert.equal(await saving, true);
  await turn();
  assert.equal(pane.sync.getSharedUiSaveError(), null);
  assert.equal((await service.get()).appearance.panelStyle, 'personal');
  assert.equal(pane.sync.readConfirmedUiState().appearance.panelStyle, 'personal');
});

for (const validReceipt of [true, false]) {
  test(`a lost reply after another panel drains the queue requires the exact applied receipt: ${validReceipt}`, async t => {
    const env = browser(), service = workspace(t), pane = env.pane(), sibling = env.pane();
    t.after(() => { pane.close(); sibling.close(); });
    const posted = deferred(), offline = deferred();
    let lookups = 0;
    const adapter = { async request(url, method, patch) {
      if (method === 'POST') {
        posted.resolve();
        await offline.promise;
        throw new Error('lost connection');
      }
      const result = await service.request(url, method, patch);
      if (url.startsWith(route + '?receipt=')) {
        lookups++;
        if (!validReceipt) result.receiptLookup.requestId = 'not-that-edit';
      }
      return result;
    } };
    await pane.sync.fetchSharedUiState(adapter);
    await sibling.sync.fetchSharedUiState(service);
    pane.sync.pushSharedUiState(adapter, { appearancePatch: { plainTone: 'rose' } });
    const saving = pane.sync.flushSharedUiState();
    await posted.promise;
    assert.equal(await sibling.sync.flushSharedUiState(), true);
    offline.resolve();
    assert.equal(await saving, validReceipt);
    assert.equal(lookups, 1);
    assert.equal(pane.sync.getSharedUiSaveError() === null, validReceipt);
    assert.equal((await service.get()).appearance.plainTone, 'rose');
  });
}

test('plain panels suspend personal media without overwriting the saved theme or wallpaper', async t => {
  const shared = workspace(t), reads = [], writes = [];
  const pane = browser().pane({ globals: { Image: class { removeAttribute() {} } } });
  t.after(() => pane.close());
  const { normalizeAppearance, useAppearance } = pane.load('appearance');
  assert.equal(normalizeAppearance(null).panelStyle, 'plain');
  assert.equal(normalizeAppearance(null).plainTone, 'apricot');
  assert.equal(normalizeAppearance({ plainTone: 'silver' }).panelStyle, 'plain');
  assert.equal(normalizeAppearance({ plainTone: 'silver' }).plainTone, 'silver');
  assert.equal(normalizeAppearance({ plainTone: 'rose', panelStyle: 'personal' }).plainTone, 'rose');
  assert.equal(normalizeAppearance({ plainTone: 'unknown' }).plainTone, 'apricot');
  assert.equal(normalizeAppearance({ colorMode: 'light' }).panelStyle, 'plain');
  assert.equal(normalizeAppearance({ theme: 'amber' }).panelStyle, 'personal');
  assert.equal(normalizeAppearance({ backdropKind: 'video' }).panelStyle, 'personal');
  const legacy = { theme: 'ice', colorMode: 'dark', backdropKind: 'image', backdropSource: 'cep',
    backdropPath: 'E:/wall.jpg', backdropName: 'wall.jpg', backdropAssetId: '', blur: 6 };
  await shared.post({ appearance: legacy });
  const picker = deferred();
  const adapter = { mode: 'cep', assetUrl(file) { reads.push(file); return file; },
    host() { return picker.promise; }, request(url, method, body) {
      if (method === 'POST') writes.push(plain(body.appearancePatch));
      return shared.request(url, method, body);
    } };
  await pane.sync.fetchSharedUiState(adapter);
  const view = pane.mount(() => useAppearance(adapter));
  assert.equal(view.render().state.panelStyle, 'personal');
  const pending = view.render().pickCepFile();
  view.render().update({ panelStyle: 'plain' });
  picker.resolve({ paths: ['E:/late.jpg'] });
  await pending;
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.equal(view.render().backdropUrl, '');
  assert.deepEqual((await shared.get()).appearance, { ...legacy, panelStyle: 'plain' });
  assert.equal(normalizeAppearance((await shared.get()).appearance).panelStyle, 'plain');
  assert.deepEqual(reads, ['E:/wall.jpg']);
  view.render().update({ panelStyle: 'personal' });
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.equal(view.render().state.blur, 6);
  assert.deepEqual(reads, ['E:/wall.jpg', 'E:/wall.jpg']);
  assert.deepEqual(writes, [{ panelStyle: 'plain' }, { panelStyle: 'personal' }]);
  assert.deepEqual((await shared.get()).appearance, { ...legacy, panelStyle: 'personal' });
});

test('CEP images A -> B -> C keep both five-field chains when the workspace resets between GET and POST', async t => {
  const old = workspace(t), fresh = workspace(t), pane = browser().pane({ globals: {
    Image: class { removeAttribute() {} },
  } });
  t.after(() => pane.close());
  const appearance = { backdropKind: 'image', backdropSource: 'cep', backdropPath: 'E:/A.jpg', backdropName: 'A.jpg', backdropAssetId: '' };
  const clockPrefs = { bgKind: 'image', bgSource: 'cep', bgPath: 'E:/A.jpg', bgName: 'A.jpg', bgAssetId: '' };
  const cached = await old.post({ appearance, clockPrefs });
  const reset = await fresh.get();
  let service = old, mismatches = 0;
  const writes = [], files = ['E:/B.jpg', 'E:/clock-B.jpg', 'E:/C.jpg', 'E:/clock-C.jpg'];
  const adapter = { mode: 'cep', assetUrl: file => file, async host() { return { paths: [files.shift()] }; }, async request(url, method, body) {
    if (method === 'POST') {
      writes.push(plain(body));
      service = fresh;
    }
    try { return await service.request(url, method, body); }
    catch (error) { if (error.code === 'workspace_epoch_mismatch') { mismatches++; assert.equal(error.status, 409); } throw error; }
  } };
  await pane.sync.fetchSharedUiState(adapter);
  const { useAppearance } = pane.load('appearance'), { ClockStudio } = pane.load('clock');
  const global = pane.mount(() => useAppearance(adapter)), clock = pane.mount(() => ClockStudio({ adapter, selection: null }));
  for (let i = 0; i < 2; i++) {
    await global.render().pickCepFile();
    label(clock.render(), '添加或更换自定义图片 / 视频背景').props.onClick();
    await turn();
  }
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.equal(mismatches, 1);
  assert.equal(writes.length, 5);
  assert.equal(writes[0].expectedWorkspaceEpoch, cached.workspaceEpoch);
  assert.ok(writes.slice(1).every(row => row.expectedWorkspaceEpoch === reset.workspaceEpoch));
  assert.notEqual(writes[0].requestId, writes[1].requestId);
  const b = { ...appearance, backdropPath: 'E:/B.jpg', backdropName: 'B.jpg' };
  const clockB = { ...clockPrefs, bgPath: 'E:/clock-B.jpg', bgName: 'clock-B.jpg' };
  assert.deepEqual(writes[0].appearancePatch, b);
  assert.deepEqual(writes[1].appearancePatch, b);
  assert.deepEqual(writes[2].clockPrefsPatch, clockB);
  const c = { ...b, backdropPath: 'E:/C.jpg', backdropName: 'C.jpg' };
  const clockC = { ...clockB, bgPath: 'E:/clock-C.jpg', bgName: 'clock-C.jpg' };
  assert.deepEqual(writes[3].appearancePatch, c);
  assert.deepEqual(writes[4].clockPrefsPatch, clockC);
  const saved = await fresh.get();
  assert.deepEqual(saved.appearance, c);
  assert.deepEqual(saved.clockPrefs, clockC);
  assert.equal(global.render().state.backdropKind, 'image');
  assert.equal(global.render().state.backdropPath, 'E:/C.jpg');
  assert.ok(label(clock.render(), '清除背景'));
});

for (const variant of ['known', 'peer conflict', 'unknown origin', 'unresolved order', 'unknown group']) {
  test(`restoring legacy wallpaper batches without predecessors: ${variant}`, async t => {
    const old = workspace(t), fresh = workspace(t), env = browser(old.dataRoot);
    const writer = env.pane(), recovery = env.pane();
    t.after(() => { writer.close(); recovery.close(); });
    const wallpaper = { bgKind: 'image', bgSource: 'cep', bgPath: 'A.jpg', bgName: 'A.jpg', bgAssetId: '' };
    await old.post({ clockPrefs: wallpaper });
    await writer.sync.fetchSharedUiState(old);
    for (const name of ['B.jpg', 'C.jpg']) {
      writer.sync.pushSharedUiState(old, { clockPrefsPatch: { bgPath: name, bgName: name } });
    }
    const queue = () => fs.readdirSync(old.dataRoot).filter(name => /^ui-state-pending\..+\.json$/.test(name))
      .map(name => path.join(old.dataRoot, name));
    const read = file => JSON.parse(fs.readFileSync(file));
    const files = queue().sort((a, b) => read(a).order - read(b).order);
    assert.equal(files.length, 2);
    const [first, second] = files.map(read);
    for (const [index, batch] of [first, second].entries()) {
      delete batch.predecessors;
      // Old records can store unchanged wallpaper members in the group only.
      batch.intents.clockPrefs = batch.intents.clockPrefs.filter(edit => ['bgPath', 'bgName'].includes(edit.key));
      if (index === 1) {
        if (variant === 'unknown origin') delete batch.origin;
        if (variant === 'unresolved order') batch.order = first.order;
        if (variant === 'unknown group') batch.intents.clockPrefs.forEach(edit => edit.group.pop());
      }
      fs.writeFileSync(files[index], JSON.stringify(batch));
    }
    writer.close();
    const posted = deferred(), release = deferred(), writes = [];
    const recoverable = variant === 'known' || variant === 'peer conflict';
    const adapter = { async request(url, method, body) {
      const raw = await fresh.request(url, method, body);
      if (method === 'POST' && writes.push(plain(body)) === 1 && recoverable) {
        posted.resolve(raw); await release.promise;
      }
      return raw;
    } };
    await recovery.sync.fetchSharedUiState(adapter, true);
    const flushing = recovery.sync.flushSharedUiState();
    if (!recoverable) {
      assert.equal(await flushing, false);
      assert.match(recovery.sync.getSharedUiSaveError().text, /不明确.*未保存/);
      assert.deepEqual(queue().sort(), [...files].sort());
      assert.deepEqual(writes, []);
      return;
    }
    const ack = await posted.promise;
    const successor = read(files[1]);
    assert.deepEqual(successor.predecessors.clockPrefs, Object.fromEntries(Object.keys(wallpaper).map(key => [key, first.id])));
    assert.deepEqual(successor.patch, second.patch, 'migration does not replace the original CAS');
    assert.equal(successor.intents.clockPrefs.find(edit => edit.key === 'bgPath').before, 'A.jpg');
    assert.equal(ack.requestId, writes[0].requestId);
    if (variant === 'peer conflict') {
      await fresh.post({ clockPrefsPatch: { bgName: 'peer.jpg' } });
      await recovery.sync.fetchSharedUiState(adapter, true);
    }
    release.resolve();
    assert.equal(await flushing, true);
    if (variant === 'peer conflict') {
      assert.equal(writes.length, 1, 'the upgraded successor must still compare every member');
      assert.deepEqual((await fresh.get()).clockPrefs, { ...wallpaper, bgPath: 'B.jpg', bgName: 'peer.jpg' });
    } else {
      assert.deepEqual(writes.map(write => write.clockPrefsPatch), ['B.jpg', 'C.jpg'].map(name => ({ ...wallpaper, bgPath: name, bgName: name })));
      assert.equal(writes[1].baseCommitTokens.clockPrefs, ack.fieldCommitTokens.clockPrefs);
      assert.equal((await fresh.get()).clockPrefs.bgPath, 'C.jpg');
    }
    assert.deepEqual(queue(), []);
  });
}

test('a cross-epoch predecessor receipt still requires every successor wallpaper key to match authority', async t => {
  const old = workspace(t), fresh = workspace(t), pane = browser().pane();
  t.after(() => pane.close());
  const wallpaper = { bgKind: 'image', bgSource: 'cep', bgPath: 'A.jpg', bgName: 'A.jpg', bgAssetId: '' };
  await old.post({ clockPrefs: wallpaper });
  let service = old;
  const writes = [];
  const adapter = { async request(url, method, body) {
    const receipt = await service.request(url, method, body);
    if (method === 'POST') {
      writes.push(plain(body));
      if (writes.length === 1) {
        await service.post({ clockPrefsPatch: { bgName: 'peer.jpg' } });
        await pane.sync.fetchSharedUiState(adapter, true);
      }
    }
    return receipt;
  } };
  await pane.sync.fetchSharedUiState(adapter);
  pane.sync.pushSharedUiState(adapter, { clockPrefsPatch: { bgPath: 'B.jpg', bgName: 'B.jpg' } });
  pane.sync.pushSharedUiState(adapter, { clockPrefsPatch: { bgPath: 'C.jpg', bgName: 'C.jpg' } });
  service = fresh;
  await pane.sync.fetchSharedUiState(adapter, true);
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.equal(writes.length, 1);
  assert.deepEqual((await fresh.get()).clockPrefs, { ...wallpaper, bgPath: 'B.jpg', bgName: 'peer.jpg' });
});

test('a conflicting edit to any wallpaper member discards the whole group, but not other settings', async t => {
  const service = workspace(t), pane = browser().pane();
  t.after(() => pane.close());
  const a = { backdropKind: 'image', backdropSource: 'cep', backdropPath: 'A.jpg', backdropName: 'A.jpg', backdropAssetId: '' };
  await service.post({ appearance: a });
  await pane.sync.fetchSharedUiState(service);
  pane.sync.pushSharedUiState(service, { appearancePatch: { backdropPath: 'B.jpg', backdropName: 'B.jpg', dim: 38 } });
  await service.post({ appearancePatch: { backdropSource: 'blob', backdropAssetId: 'asset-from-peer' } });
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.deepEqual((await service.get()).appearance, { ...a, backdropSource: 'blob', backdropAssetId: 'asset-from-peer', dim: 38 });
});

test('an expired UI receipt can adopt its validated authority without another GET or submission', async t => {
  const service = workspace(t), pane = browser().pane(), requests = [];
  t.after(() => pane.close());
  const adapter = { async request(url, method, body) {
    if (method === 'GET') { requests.push('GET'); return service.get(); }
    requests.push(body.requestId);
    if (requests.length === 2) {
      await service.post(body);
      await service.post({ appearancePatch: { theme: 'peer' } });
      throw new TypeError('receipt was lost');
    }
    if (requests.filter(item => item === body.requestId).length > 1) {
      // Change authority after the pre-POST GET so the payload has newer data.
      await service.post({ appearancePatch: { theme: 'peer-latest' } });
      throw Object.assign(new Error('expired'), { status: 409, code: 'receipt_expired', data: await service.get() });
    }
    return service.request(url, method, body);
  } };
  await pane.sync.fetchSharedUiState(adapter);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'ice' } });
  assert.equal(await pane.sync.flushSharedUiState(), false);
  assert.equal(await pane.sync.flushSharedUiState(), true);
  assert.deepEqual(requests, ['GET', requests[1], 'GET', requests[1]]);
  assert.equal(pane.sync.readInitialSharedUiState().appearance.theme, 'peer-latest');
  assert.equal(pane.sync.getSharedUiSaveError(), null);
  assert.equal(storageKeys(pane).filter(key => key.startsWith('ui-state-pending.')).length, 0);
});

test('a base-100 rejected request checks the expired original ID at rev 64, then retries authority with an empty queue', async t => {
  const service = workspace(t), env = browser(), pane = env.pane(), writes = [];
  t.after(() => pane.close());
  await service.get();
  const files = ['workspace.json', 'workspace-sync.json'].map(file => path.join(service.dataRoot, file));
  const backup = files.map(file => fs.readFileSync(file));
  for (let rev = 1; rev <= 100; rev++) await service.post({ appearancePatch: { theme: `before-${rev}` } });
  let expiry = false, readsAfterExpiry = 0;
  const adapter = { async request(url, method, body) {
    if (method === 'GET') {
      if (expiry && ++readsAfterExpiry === 1) throw new Error('first resync disconnected');
      return service.get();
    }
    writes.push(plain(body));
    if (writes.length === 1) {
      files.forEach((file, i) => fs.writeFileSync(file, backup[i]));
      const receipt = await service.request(url, method, body);
      assert.deepEqual(receipt.rejectedFields, ['appearance']);
      throw new Error('lost rejection receipt');
    }
    try { return await service.request(url, method, body); }
    catch (error) {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'receipt_expired');
      assert.equal(error.data.revision, 64);
      expiry = true;
      // A transport may omit the authority payload; exercise GET recovery.
      throw Object.assign(new Error(error.message), { status: error.status, code: error.code, data: { revision: 64 } });
    }
  } };
  const before = await pane.sync.fetchSharedUiState(adapter);
  pane.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'stale' } });
  assert.equal(await pane.sync.flushSharedUiState(), false);
  for (let rev = 1; rev <= 64; rev++) await service.post({ requestId: `peer-${rev}`, appearancePatch: { theme: `peer-${rev}` } });
  assert.equal(await pane.sync.flushSharedUiState(), false);
  assert.deepEqual(writes, [writes[0], writes[0]]);
  assert.equal(writes[0].expectedWorkspaceEpoch, before.workspaceEpoch);
  assert.equal(writes[0].baseVersions.appearance, 100);
  assert.equal(writes[0].baseCommitTokens.appearance, before.fieldCommitTokens.appearance);
  assert.equal(readsAfterExpiry, 1);
  assert.equal(pane.sync.hasPendingUiField('appearance'), false);
  assert.match(pane.sync.getSharedUiSaveError().text, /重新同步/);
  await env.advance(799);
  assert.equal(readsAfterExpiry, 1);
  await env.advance(1);
  assert.equal(readsAfterExpiry, 2);
  assert.equal(writes.length, 2);
  assert.equal(pane.sync.getSharedUiSaveError(), null);
  assert.equal(pane.sync.readInitialSharedUiState().appearance.theme, 'peer-64');
  assert.deepEqual(plain(pane.sync.readConfirmedUiState()), await service.get());
});

test('receipt expiry drops a sibling’s optimistic overlay and invalidates its authority once resynced', async t => {
  const service = workspace(t), env = browser(), writer = env.pane(), sibling = env.pane();
  t.after(() => { writer.close(); sibling.close(); });
  await service.post({ appearancePatch: { theme: 'ice' } });
  const writes = [], seen = [], invalidations = [], siblingBroadcasts = [];
  const resync = deferred(), resyncStarted = deferred();
  let expired = false, siblingReads = 0;
  const adapter = { async request(url, method, body) {
    if (method === 'GET' && expired) { resyncStarted.resolve(); await resync.promise; }
    if (method === 'POST') writes.push(plain(body));
    try {
      const raw = await service.request(url, method, body);
      if (method === 'POST' && writes.length === 1) throw new Error('lost receipt');
      return raw;
    } catch (error) {
      if (error.code !== 'receipt_expired') throw error;
      assert.equal(error.status, 409);
      expired = true;
      throw Object.assign(new Error(error.message), { code: error.code, status: error.status });
    }
  } };
  const siblingAdapter = { request(url, method, body) {
    assert.equal(method, 'GET', 'invalidation must not create a write');
    if (++siblingReads === 2) return Promise.reject(new Error('temporary sibling GET failure'));
    return service.request(url, method, body);
  } };
  await writer.sync.fetchSharedUiState(adapter);
  await sibling.sync.fetchSharedUiState(siblingAdapter);
  sibling.sync.subscribeSharedUiState(patch => seen.push(patch.appearance?.theme));
  sibling.sync.onPanelEvent('com.aelocalizer.cep.ui-state', payload => invalidations.push(plain(payload)));
  writer.sync.onPanelEvent('com.aelocalizer.cep.ui-state', payload => siblingBroadcasts.push(plain(payload)));
  writer.sync.pushSharedUiState(adapter, { appearancePatch: { theme: 'amber' } });
  await turn();
  assert.equal(writer.sync.readInitialSharedUiState().appearance.theme, 'amber');
  assert.deepEqual(seen, ['amber']);
  assert.equal(await writer.sync.flushSharedUiState(), false);
  for (let i = 0; i < 64; i++) await service.post({ requestId: `peer-${i}`, appearancePatch: { theme: 'rose' } });
  const flushing = writer.sync.flushSharedUiState();
  await resyncStarted.promise;
  await turn();
  assert.equal(expired, true);
  assert.equal(sibling.sync.hasPendingUiField('appearance'), false);
  assert.deepEqual(seen, ['amber', 'ice'], 'discarding the outbox immediately clears the sibling overlay');
  assert.equal(siblingReads, 1, 'wait for validated authority before invalidating');
  resync.resolve();
  assert.equal(await flushing, true);
  await turn();
  assert.equal(writer.sync.readInitialSharedUiState().appearance.theme, 'rose');
  assert.deepEqual(seen, ['amber', 'ice']);
  assert.deepEqual(invalidations, [{ senderId: writer.sync.panelInstanceId }]);
  assert.equal(siblingReads, 2);
  assert.equal(sibling.sync.hasPendingUiField('appearance'), false);
  await env.advance(799);
  assert.equal(siblingReads, 2, 'the sibling independently backs off');
  // Coalesce repeated invalidations during backoff into one read.
  writer.sync.sendPanelEvent('com.aelocalizer.cep.ui-state', {});
  writer.sync.sendPanelEvent('com.aelocalizer.cep.ui-state', {});
  await env.advance(1);
  await env.advance(20000);
  assert.equal(siblingReads, 3);
  assert.deepEqual(seen, ['amber', 'ice', 'rose']);
  assert.equal(sibling.sync.readInitialSharedUiState().appearance.theme, 'rose');
  assert.deepEqual(siblingBroadcasts, []);
  assert.deepEqual(writes, [writes[0], writes[0]]);
});

const legacyKey = 'aelocalizer-cep-project-time-v1';
const archiveKey = 'path:e:/archive.aep';
const oldArchive = { projects: { [archiveKey]: { name: 'archive.aep', path: 'E:/archive.aep', totalSeconds: 100, updatedAt: 1 } }, daily: { '2026-01-01': 100 } };

for (const [existing, legacy] of [['empty', oldArchive], ['empty', { daily: oldArchive.daily, projects: {} }],
  ['projects', oldArchive], ['daily', oldArchive]]) test(`legacy timer migration with ${existing} authority (${Object.keys(legacy.projects).length ? 'full' : 'daily only'})`, async t => {
  const service = workspace(t), env = browser(), a = env.pane(), checkpoints = [];
  const b = env.pane();
  t.after(() => { a.close(); b.close(); });
  t.mock.method(Date, 'now', env.now);
  const seed = existing === 'daily' ? { daily: { '2025-12-01': 42 } }
    : existing === 'projects' ? { projects: { [archiveKey]: { ...oldArchive.projects[archiveKey], totalSeconds: 8 } } } : null;
  if (seed) await service.post({ projectTime: seed });
  a.localStorage.setItem(legacyKey, JSON.stringify(legacy));
  const committed = deferred(), reply = deferred();
  const request = async (url, method, body) => {
    const ack = await service.request(url, method, body);
    if (url.endsWith('timer-checkpoint') && body.projectTime.daily['2026-01-01'] === 100 && !body.projectTime.timer.compName) {
      checkpoints.push(plain(body)); committed.resolve(); await reply.promise;
    }
    return ack;
  };
  const view = { path: null, sessionId: '' };
  a.timer.useProjectTimerTracker(timerAdapter(a, service, view, request), true);
  if (!seed) {
    await committed.promise;
    assert.equal(a.localStorage.getItem(`${legacyKey}.migrated`), null);
    const latest = await service.get();
    assert.equal(checkpoints[0].expectedWorkspaceEpoch, latest.workspaceEpoch);
    assert.deepEqual([checkpoints[0].epoch, checkpoints[0].expectedCursor, checkpoints[0].nextCursor], [1, 0, 1]);
    assert.deepEqual(latest.projectTime.projects, legacy.projects);
    assert.deepEqual(latest.projectTime.daily, legacy.daily);
  }
  reply.resolve(); await turn();
  assert.equal(a.localStorage.getItem(`${legacyKey}.migrated`), seed ? null : '1');
  a.close();
  b.timer.useProjectTimerTracker(timerAdapter(b, service, view, request), true);
  await env.advance(6000);
  const { projectTime } = await service.get();
  assert.deepEqual(projectTime.projects || {}, (seed || legacy).projects || {});
  assert.deepEqual(projectTime.daily || {}, (seed || legacy).daily || {});
  assert.equal(checkpoints.length, seed ? 0 : 1);
});

test('same-epoch timer rollback retires the missing-predecessor stream without stalling lease or sampling', async t => {
  const service = workspace(t), env = browser(), pane = env.pane(), controls = [], resets = [], leases = [];
  t.after(() => pane.close());
  t.mock.method(Date, 'now', env.now);
  const allowReset = deferred();
  const request = async (url, method, body) => {
    if (body.resetCommandStream) { resets.push(plain(body)); await allowReset.promise; }
    const raw = await service.request(url, method, body);
    if (url.endsWith('timer-control')) controls.push([plain(body), raw]);
    if (url.endsWith('timer-lease') && !body.resetCommandStream) leases.push(raw);
    return raw;
  };
  const adapter = timerAdapter(pane, service, { path: 'E:/work.aep', sessionId: 'work' }, request);
  const host = t.mock.method(adapter, 'host');
  pane.timer.useProjectTimerTracker(adapter, true);
  await env.advance(1500);
  const files = ['workspace.json', 'workspace-sync.json'].map(file => path.join(service.dataRoot, file));
  const copies = files.map(file => fs.readFileSync(file));
  const workspaceEpoch = (await service.get()).workspaceEpoch;
  timerState(pane).togglePause();
  await turn();
  assert.equal(timerState(pane).paused, true);
  assert.equal(controls[0][1].nextExpectedSeq, 2);
  assert.ok(!storageKeys(pane).some(key => key.startsWith('timer-control-pending.')));
  files.forEach((file, i) => fs.writeFileSync(file, copies[i]));
  assert.equal((await service.get()).workspaceEpoch, workspaceEpoch);
  const priorHostCalls = host.mock.callCount(), priorLeases = leases.length;
  timerState(pane).togglePause();
  await turn();
  const [broken, staged] = controls[1];
  assert.deepEqual([broken.clientCommandSeq, staged.status, staged.nextExpectedSeq], [2, 'staged', 1]);
  assert.deepEqual(staged.stagedSeqs, [2]);
  assert.deepEqual(resets, [{ clientId: broken.clientId, resetCommandStream: true,
    expectedWorkspaceEpoch: workspaceEpoch, commandStreamEpoch: staged.commandStreamEpoch }]);
  assert.match(timerState(pane).warning, /缺少前序.*已丢弃/);
  assert.equal(timerState(pane).error, '');
  assert.ok(!storageKeys(pane).some(key => key.startsWith('timer-control-pending.')));
  await env.advance(1500);
  assert.ok(host.mock.callCount() > priorHostCalls);
  assert.ok(leases.length > priorLeases);
  assert.ok(timerState(pane).sessionSeconds > 1.5, 'sampled and checkpointed while reset was still in flight');
  assert.equal(controls.length, 2);
  allowReset.resolve();
  await turn();
  const retired = JSON.parse(pane.localStorage.getItem(`timer-control-retired.${broken.clientId}`));
  assert.equal(retired.confirmed, true);
  assert.equal(retired.commandStreamEpoch, staged.commandStreamEpoch);
  await assert.rejects(service.request('/workspace/timer-control', 'POST', broken), { code: 'timer_command_stream_mismatch' });
  timerState(pane).togglePause();
  await turn();
  const [next, applied] = controls[2];
  assert.notEqual(next.clientId, broken.clientId);
  assert.notEqual(next.commandId, broken.commandId);
  assert.equal(next.clientCommandSeq, 1);
  assert.deepEqual(applied.controlAck, [next.commandId]);
  assert.equal(timerState(pane).paused, true);
});

test('library merges reload revisions blocked by a native FFX save and reads afresh after unlock', async t => {
  const pane = browser().pane({ globals: { IntersectionObserver: class { disconnect() {} } } });
  t.after(() => pane.close());
  const { Library } = pane.load('library');
  const saving = deferred(), stale = deferred(), reads = [];
  const newAsset = { id: 'new-clip', kind: 'video', name: 'New clip', path: 'E:/new.mp4', modified: 1, size: 1, tags: [] };
  let reloadRevision = 0;
  const library = items => ({ directories: {}, items });
  const adapter = {
    assetUrl: file => file,
    host(action) { assert.equal(action, 'saveFfxPreset'); return saving.promise; },
    request(url, method, body) {
      assert.deepEqual([url, method, body], ['/library', 'GET', undefined]);
      reads.push(reloadRevision);
      return reads.length === 2 ? stale.promise : Promise.resolve(library(reloadRevision >= 4 ? [newAsset] : []));
    },
  };
  const selection = { layers: [{ id: 1, name: 'Layer' }] };
  const mount = pane.mount(() => Library({ adapter, ready: true, selection, reloadRevision }));
  mount.render(); await turn();
  children(mount.render(), '预设').props.onClick();
  reloadRevision = 1;
  const ffx = '调用 AE 原生另存为 .ffx 动画预设';
  label(mount.render(), ffx).props.onClick();
  for (reloadRevision = 2; reloadRevision <= 4; reloadRevision++) {
    assert.equal(label(mount.render(), ffx).props.disabled, true);
    await turn();
  }
  reloadRevision = 4;
  assert.deepEqual(reads, [0, 1], 'revisions during the lock do not launch reads');
  saving.resolve({ triggered: true }); await turn();
  assert.equal(label(mount.render(), ffx).props.disabled, false);
  await turn();
  assert.deepEqual(reads, [0, 1, 4]);
  stale.resolve(library([])); await turn();
  children(mount.render(), '全部').props.onClick();
  byType(mount.render(), 'FolderCard').props.onOpen();
  assert.equal(byType(mount.render(), 'AssetButton').props.item.id, newAsset.id);
  assert.deepEqual(reads, [0, 1, 4], 'the old read cannot overwrite the new GET');
});

test('a second native FFX save invalidates a notice GET without consuming the notice', async t => {
  const pane = browser().pane({ globals: { IntersectionObserver: class { disconnect() {} } } });
  t.after(() => pane.close());
  const { Library } = pane.load('library');
  const firstSave = deferred(), secondSave = deferred(), invalidatedGet = deferred();
  const asset = { id: 'new-clip', kind: 'video', name: 'New clip', path: 'E:/new.mp4', modified: 1, size: 1, tags: [] };
  const library = items => ({ directories: {}, items });
  const saves = [firstSave, secondSave], reads = [];
  let reloadRevision = 0;
  const adapter = {
    assetUrl: file => file,
    host(action) { assert.equal(action, 'saveFfxPreset'); return saves.shift().promise; },
    request(url, method, body) {
      assert.deepEqual([url, method, body], ['/library', 'GET', undefined]);
      switch (reads.push(reloadRevision)) {
        case 1: return Promise.resolve(library([]));
        case 2: return invalidatedGet.promise;
        case 3: return Promise.resolve(library([asset]));
        default: assert.fail('unexpected extra GET');
      }
    },
  };
  const selection = { layers: [{ id: 1, name: 'Layer' }] };
  const mount = pane.mount(() => Library({ adapter, ready: true, selection, reloadRevision }));
  const ffx = '调用 AE 原生另存为 .ffx 动画预设';
  mount.render(); await turn();
  children(mount.render(), '预设').props.onClick();
  label(mount.render(), ffx).props.onClick();
  reloadRevision = 1;
  assert.ok(label(mount.render(), ffx).props.disabled);
  assert.deepEqual(reads, [0]);
  firstSave.resolve({ triggered: true }); await turn();
  assert.ok(!label(mount.render(), ffx).props.disabled);
  assert.deepEqual(reads, [0, 1]);
  label(mount.render(), ffx).props.onClick();
  assert.ok(label(mount.render(), ffx).props.disabled);
  invalidatedGet.resolve(library([{ ...asset, id: 'discarded-clip' }])); await turn();
  children(mount.render(), '全部').props.onClick();
  assert.equal(byType(mount.render(), 'FolderCard'), undefined);
  assert.deepEqual(reads, [0, 1]);
  secondSave.resolve({ triggered: true }); await turn();
  mount.render(); await turn();
  assert.deepEqual(reads, [0, 1, 1], 'the second unlock issues a fresh GET for the same notice');
  byType(mount.render(), 'FolderCard').props.onOpen();
  assert.equal(byType(mount.render(), 'AssetButton').props.item.id, asset.id);
});

test('FFX notice and an uncertain layer preset image merge into one GET on the second unlock', async t => {
  const pane = browser().pane({ globals: { IntersectionObserver: class { disconnect() {} } } });
  t.after(() => pane.close());
  const { Library } = pane.load('library');
  const ffxSave = deferred(), stale = deferred(), imageSave = Promise.withResolvers(), merged = deferred();
  const preset = { id: 'saved', kind: 'preset', name: 'Saved', path: 'E:/saved.ffx', modified: 1, size: 1, tags: [] };
  const newAsset = { ...preset, id: 'new-ffx', name: 'New animation preset', path: 'E:/new.ffx' };
  const withImage = { ...preset, presetImagePath: 'E:/preview.png' };
  const library = items => ({ directories: {}, items });
  const reads = [], writes = [];
  let reloadRevision = 0;
  const adapter = {
    assetUrl: file => file,
    async host(action, body) {
      if (action === 'saveFfxPreset') return ffxSave.promise;
      if (action === 'captureLayerPreset') return { layerName: 'Saved', effectCount: 1, preset: {} };
      assert.equal(action, 'capturePresetFrame');
      return { path: body.outputPath };
    },
    async request(url, method, body, options) {
      if (url === '/library') {
        assert.equal(method, 'GET');
        assert.equal(options.timeoutMs, 8000);
        reads.push(reloadRevision);
        return [library([]), stale.promise, merged.promise][reads.length - 1];
      }
      if (url === '/workspace/paths') return { paths: ['E:/raw.png'] };
      if (url === '/library/preview') return { kind: 'preset', mediaKind: 'image', path: withImage.presetImagePath };
      writes.push(url);
      if (url === '/library/presets/save') return { library: library([preset]), savedId: preset.id, savedPath: preset.path };
      assert.equal(url, '/library/save-preset-image');
      return imageSave.promise;
    },
  };
  pane.localStorage.setItem('aelocalizer-cep-preset-autopreview-v1', 'frame');
  const selection = { layers: [{ id: 1, name: 'Layer' }] };
  const mount = pane.mount(() => Library({ adapter, ready: true, selection, reloadRevision }));
  mount.render(); await turn();
  children(mount.render(), '预设').props.onClick();
  label(mount.render(), '调用 AE 原生另存为 .ffx 动画预设').props.onClick();
  reloadRevision = 1;
  mount.render(); await turn();
  ffxSave.resolve({ triggered: true }); await turn();
  const form = findNode(mount.render(), node => node.type === 'form' && node.props['aria-label'] === '保存选中图层为预设');
  assert.deepEqual(reads, [0, 1], 'first unlock issues a notice GET that remains pending');
  form.props.onSubmit({ preventDefault() {} });
  await turn();
  assert.deepEqual(writes, ['/library/presets/save', '/library/save-preset-image']);
  imageSave.reject(Object.assign(new Error('image result lost'), { outcomeUnknown: true }));
  await turn(); mount.render(); await turn();
  assert.deepEqual(reads, [0, 1, 1], 'the second unlock must not issue separate verification and notice reads');
  merged.resolve(library([withImage, newAsset])); await turn();
  stale.resolve(library([])); await turn();
  const tree = mount.render();
  const item = id => findNode(tree, node => node.type?.name === 'AssetButton' && node.props.item.id === id)?.props.item;
  assert.equal(item(newAsset.id).name, newAsset.name);
  assert.equal(item(preset.id).presetImagePath, withImage.presetImagePath);
  assert.deepEqual(reads, [0, 1, 1]);
});

test('manual preset previews use the clicked action and refresh the card and detail with the actual media path', async t => {
  const pane = browser().pane({ globals: { IntersectionObserver: class { disconnect() {} } } });
  t.after(() => pane.close());
  const { Library } = pane.load('library');
  let item = { id: 'p', kind: 'preset', path: 'E:/a.ffx', name: 'a.ffx', size: 1, modified: 1, tags: [] };
  const calls = [];
  const adapter = {
    assetUrl: path => path,
    async host(action, body) {
      calls.push([action, body.sampleKind, body.outputPath]);
      return { path: body.outputPath.replace('.avi', '.mov') };
    },
    async request(url, method, body) {
      if (url === '/workspace/paths') return { paths: ['E:/input-1.' + body.extension] };
      if (url === '/library/preview') return { kind: 'preset', mediaKind: item.presetPreviewKind,
        path: item.presetPreviewKind === 'video' ? item.presetVideoPath : item.presetImagePath };
      if (url === '/library/save-preset-image') {
        assert.equal(body.rawPath, 'E:/input-1.png');
        item = { ...item, presetImagePath: 'E:/still.png', presetPreviewKind: 'image' };
      } else if (url === '/library/render-preset-preview') {
        assert.equal(body.rawPath, 'E:/input-1.mov');
        item = { ...item, presetVideoPath: 'E:/loop.webm', presetPreviewKind: 'video' };
      } else assert.equal(url, '/library');
      return { directories: {}, items: [item] };
    },
  };
  const mount = pane.mount(() => Library({ adapter, ready: true, canRenderPresetPreview: true }));
  mount.render(); await turn();
  children(mount.render(), '预设').props.onClick();
  const card = () => byType(mount.render(), 'AssetButton').props;
  card().select();
  const originalLoader = card().loadThumbnail;
  children(mount.render(), '2秒动效').props.onClick();
  children(mount.render(), '截参考图').props.onClick();
  await turn();
  assert.equal(card().item.presetImagePath, 'E:/still.png');
  const imageLoader = card().loadThumbnail;
  assert.notEqual(imageLoader, originalLoader);
  await turn();
  assert.ok(findNode(mount.render(), node => node.type === 'img' && node.props.src === 'E:/still.png'));
  children(mount.render(), '极速参考图').props.onClick();
  children(mount.render(), '渲染动效').props.onClick();
  await turn();
  assert.equal(card().source, 'E:/loop.webm');
  assert.notEqual(card().loadThumbnail, imageLoader);
  await turn();
  assert.ok(findNode(mount.render(), node => node.type === 'video' && node.props.src === 'E:/loop.webm'));
  assert.deepEqual(calls, [['capturePresetFrame', 'text', 'E:/input-1.png'], ['renderPresetPreview', 'text', 'E:/input-1.avi']]);
  children(mount.render(), '截参考图').props.onClick();
  await turn();
  assert.equal(card().item.presetVideoPath, 'E:/loop.webm');
  assert.equal(card().source, 'E:/loop.webm');
  await turn();
  assert.ok(findNode(mount.render(), node => node.type === 'img' && node.props.src === 'E:/still.png'));
  item = { ...item, presetVideoPath: null, presetImagePath: null, presetPreviewKind: undefined };
  pane.window.dispatchEvent(new Event('com.aelocalizer.cep.cache-cleared'));
  mount.render(); await turn();
  assert.equal(card().item.presetImagePath, null);
  assert.equal(card().item.presetVideoPath, null);
  assert.equal(findNode(mount.render(), node => node.type === 'img' && node.props.src === 'E:/still.png'), undefined);
});

async function mountPresetCard(t, media, pendingPreview) {
  const pane = browser().pane({
    window: { matchMedia: query => ({ matches: query === '(prefers-reduced-motion: reduce)' }) },
    globals: {
      HTMLMediaElement: { HAVE_METADATA: 1 },
      IntersectionObserver: class {
        constructor(update) { this.update = update; }
        observe(target) { this.update([{ target, isIntersecting: true }]); }
        unobserve() {}
        disconnect() {}
      },
    },
  });
  t.after(() => pane.close());
  const { Library } = pane.load('library');
  const item = { id: 'p', kind: 'preset', path: 'E:/a.ffx', name: 'a.ffx', size: 1, modified: 1, tags: [], ...media };
  const items = [item];
  if (pendingPreview) items.push({ ...item, id: 'b', path: 'E:/b.ffx', name: 'b.ffx', presetVideoPath: 'E:/b.webm' });
  const adapter = {
    assetUrl: path => 'file:///' + path,
    async request(url) {
      if (url === '/library/thumbnail') return { path: item.presetImagePath || 'E:/cover.png' };
      if (url === '/library/preview' && pendingPreview) return pendingPreview.promise;
      if (url === '/library/preview') return { kind: 'preset', mediaKind: item.presetPreviewKind,
        path: item.presetPreviewKind === 'image' ? item.presetImagePath : item.presetVideoPath };
      assert.equal(url, '/library');
      return { directories: {}, items };
    },
  };
  const library = pane.mount(() => Library({ adapter, ready: true }));
  library.render(); await turn();
  children(library.render(), '预设').props.onClick();
  const card = findNode(library.render(), node => node.type?.name === 'AssetButton' && node.props.item.id === item.id);
  const tile = pane.mount(() => card.type(card.props));
  const video = {
    readyState: 1, currentTime: 0, plays: 0, pauses: 0,
    hasAttribute(name) { return name === 'src' && Boolean(this.src); },
    play() { this.plays++; return Promise.resolve(); },
    pause() { this.pauses++; },
  };
  const button = tree => findNode(tree, node => node.type === 'button').props;
  const player = tree => findNode(tree, node => node.type === 'video');
  tile.render(tree => {
    button(tree).ref.current = {};
    if (player(tree)) player(tree).props.ref.current = video;
  });
  await turn();
  const view = tile.render();
  const subtitle = findNode(view, node => node.props?.className === 'library-asset-format').props.children.join('');
  const zoom = findNode(view, node => node.props?.label === '放大查看 a.ffx').props;
  return { pane, view, tile, library, video, player, button: button(view), zoom, subtitle };
}

const imageFirstPreset = { presetPreviewKind: 'image', presetImagePath: 'E:/still.png', presetVideoPath: 'E:/loop.webm' };
for (const pointerType of ['mouse', 'pen', '']) test(`image-first preset loops on ${pointerType || 'unspecified'} hover with reduced motion`, async t => {
  const { view, tile, video, player, button, zoom, subtitle } = await mountPresetCard(t, imageFirstPreset);
  assert.equal(view.type, 'li');
  assert.equal(view.props.className, 'library-asset');
  assert.equal(subtitle, 'FFX · 动效 · 参考图');
  assert.equal(findNode(view, node => node.type === 'img').props.src, 'file:///E:/still.png');
  assert.equal(button.onPointerLeave, undefined);
  assert.equal(video.src, undefined);
  view.props.onPointerEnter({ pointerType });
  assert.equal(video.src, 'file:///E:/loop.webm');
  assert.deepEqual([video.plays, video.muted, video.loop, video.playsInline], [1, true, true, true]);
  player(view).props.onPlaying();
  assert.equal(tile.render().props['data-playing'], true);
  assert.equal(player(tile.render()).props.className, 'playing');
  video.currentTime = 1.25;
  zoom.onClick();
  assert.deepEqual([video.muted, video.loop, video.currentTime, video.pauses], [true, true, 1.25, 0]);
  view.props.onPointerLeave({ pointerType });
  assert.deepEqual([video.pauses, video.currentTime], [1, 0]);
  player(view).props.onPause();
  assert.equal(tile.render().props['data-playing'], undefined);
});

test('a delayed preset detail cannot take playback from a newer hovered card', async t => {
  const pending = deferred();
  const { pane, library, zoom, player, video } = await mountPresetCard(t, {
    presetPreviewKind: 'video', presetVideoPath: 'E:/a.webm',
  }, pending);
  zoom.onClick();
  const cardB = findNode(library.render(), node => node.type?.name === 'AssetButton' && node.props.item.id === 'b');
  const tile = pane.mount(() => cardB.type(cardB.props));
  const videoB = { ...video, src: '', plays: 0, pauses: 0, currentTime: 0 };
  const view = tile.render(tree => { player(tree).props.ref.current = videoB; });
  view.props.onPointerEnter({ pointerType: 'mouse' });
  assert.equal(video.pauses, 1);
  assert.equal(videoB.src, 'file:///E:/b.webm');
  videoB.currentTime = .75;
  pending.resolve({ kind: 'preset', mediaKind: 'video', path: 'E:/a.webm' });
  await turn();
  const detail = player(library.render()).props;
  assert.equal(detail.autoPlay, false);
  let pauses = 0;
  detail.onPlay({ currentTarget: { pause() { pauses++; } } });
  assert.equal(pauses, 1);
  assert.deepEqual([videoB.plays, videoB.pauses, videoB.currentTime], [1, 0, .75]);
});

test('a delayed preset detail does not autoplay while the panel is hidden', async t => {
  const pending = deferred();
  const { pane, library, zoom, player } = await mountPresetCard(t, {
    presetPreviewKind: 'video', presetVideoPath: 'E:/a.webm',
  }, pending);
  zoom.onClick();
  library.render();
  pane.visible(false);
  pending.resolve({ kind: 'preset', mediaKind: 'video', path: 'E:/a.webm' });
  await turn();
  assert.equal(player(library.render()).props.autoPlay, false);
  pane.visible(true);
  assert.equal(player(library.render()).props.autoPlay, true);
});

for (const kind of ['video', 'audio']) test(`hiding the panel pauses active detail ${kind} and blocks late play events`, async t => {
  const pane = browser().pane({ globals: { IntersectionObserver: class { disconnect() {} } } });
  t.after(() => pane.close());
  const { Library } = pane.load('library');
  const item = { id: 'a', name: 'clip', size: 1, modified: 1, tags: [], ...(kind === 'video'
    ? { kind: 'preset', path: 'E:/a.ffx', presetVideoPath: 'E:/a.webm', presetPreviewKind: 'video' }
    : { kind: 'audio', path: 'E:/a.wav' }) };
  const adapter = {
    assetUrl: path => path,
    async request(url) {
      if (url === '/library/preview') return { kind: 'preset', mediaKind: 'video', path: item.presetVideoPath };
      assert.equal(url, '/library');
      return { directories: {}, items: [item] };
    },
  };
  const library = pane.mount(() => Library({ adapter, ready: true }));
  library.render(); await turn();
  children(library.render(), kind === 'video' ? '预设' : '音频').props.onClick();
  if (kind === 'audio') byType(library.render(), 'FolderCard').props.onOpen();
  byType(library.render(), 'AssetButton').props.select();
  library.render(); await turn();
  const detail = () => findNode(library.render(), node => node.type === kind).props;
  const media = { pauses: 0, pause() { this.pauses++; } };
  const player = detail();
  assert.equal(player.autoPlay, true);
  player.ref(media);
  player.onPlay({ currentTarget: media });
  pane.visible(true);
  assert.equal(media.pauses, 0);
  pane.visible(false);
  assert.equal(media.pauses, 1);
  assert.equal(detail().autoPlay, false);
  player.onPlay({ currentTarget: media });
  assert.equal(media.pauses, 2);
});

test('hover playback resets on window blur, hidden document or pointer cancellation', async t => {
  const { pane, video, view } = await mountPresetCard(t, imageFirstPreset);
  for (const event of ['blur', 'visibilitychange', 'pointercancel']) {
    const before = video.pauses;
    view.props.onPointerEnter({ pointerType: 'mouse' });
    video.currentTime = 1;
    pane.document.hidden = false;
    pane.document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(video.pauses, before);
    if (event === 'blur') pane.window.dispatchEvent(new Event(event));
    else if (event === 'pointercancel') view.props.onPointerCancel();
    else {
      pane.document.hidden = true;
      pane.document.dispatchEvent(new Event(event));
    }
    assert.deepEqual([video.pauses, video.currentTime], [before + 1, 0]);
  }
});

test('touch does not hover a preset and an image-only card has no player', async t => {
  const { view, video } = await mountPresetCard(t, imageFirstPreset);
  view.props.onPointerEnter({ pointerType: 'touch' });
  assert.equal(video.src, undefined);
  assert.equal(video.plays, 0);
  const still = await mountPresetCard(t, { ...imageFirstPreset, presetVideoPath: null });
  assert.equal(still.subtitle, 'FFX · 参考图');
  assert.equal(still.player(still.view), undefined);
  still.view.props.onPointerEnter({ pointerType: 'mouse' });
  still.view.props.onPointerLeave();
  assert.equal(still.video.plays, 0);
});

test('video-only preset zoom clicks loop silently and detail playback stops the card', async t => {
  const { view, library, video, button, zoom, subtitle } = await mountPresetCard(t, {
    presetPreviewKind: 'video', presetVideoPath: 'E:/loop.webm',
  });
  assert.equal(subtitle, 'FFX · 动效预览');
  zoom.onClick();
  assert.deepEqual([video.plays, video.muted, video.loop], [1, true, true]);
  library.render(); await turn();
  const detail = findNode(library.render(), node => node.type === 'video').props;
  let pauses = 0;
  detail.ref({ pause() { pauses++; } });
  detail.onPlay();
  assert.equal(video.pauses, 1);
  view.props.onPointerEnter({ pointerType: 'mouse' });
  assert.equal(pauses, 1);
  button.onBlur();
  assert.equal(video.pauses, 2);
});

test('saving a preset reports undo_required without a second AE capture', async t => {
  const pane = browser().pane({ globals: { IntersectionObserver: class { disconnect() {} } } });
  t.after(() => pane.close());
  const { Library } = pane.load('library');
  pane.localStorage.setItem('aelocalizer-cep-preset-autopreview-v1', 'video');
  const calls = [], toasts = [], library = { items: [], directories: {} };
  const adapter = {
    async host(action) {
      calls.push(action);
      if (action === 'captureLayerPreset') return { layerName: 'A', effectCount: 1, preset: {} };
      throw Object.assign(new Error('渲染失败，请在 AE 中撤销'), { code: 'undo_required' });
    },
    async request(url) {
      if (url === '/library') return library;
      if (url === '/library/presets/save') return { library, savedPath: 'E:/a.aelocpreset', savedId: 'a' };
      assert.equal(url, '/workspace/paths');
      return { paths: ['E:/temp.avi'] };
    },
  };
  const mount = pane.mount(() => Library({ adapter, ready: true, canRenderPresetPreview: true,
    selection: { layers: [{ id: 1, name: 'A' }] }, onToast: message => toasts.push(message) }));
  mount.render(); await turn();
  children(mount.render(), '预设').props.onClick();
  findNode(mount.render(), node => node.type === 'form' && node.props['aria-label'] === '保存选中图层为预设')
    .props.onSubmit({ preventDefault() {} });
  await turn();
  assert.deepEqual(calls, ['captureLayerPreset', 'renderPresetPreview']);
  assert.match(toasts[0], /已保存图层预设.*渲染失败.*撤销/);
});

for (const mode of ['video', 'frame']) test(`preset ${mode} cleanup warnings preserve manual and automatic save success without replay`, async t => {
  const env = browser(), posts = [], hostCalls = [], toasts = [];
  const pane = env.pane({ globals: { IntersectionObserver: class { disconnect() {} } } });
  t.after(() => pane.close());
  const { Library } = pane.load('library');
  const item = { id: 'p1', kind: 'preset', name: 'Preset', path: 'E:/p.ffx', modified: 1, size: 1, tags: [] };
  const warning = 'AE 临时文件正被占用。';
  const savePath = mode === 'video' ? '/library/render-preset-preview' : '/library/save-preset-image';
  const linkedField = mode === 'video' ? 'presetVideoPath' : 'presetImagePath';
  const snapshot = { directories: {}, items: [item] };
  let library = snapshot;
  const adapter = {
    assetUrl: path => path,
    async host(action, body) {
      hostCalls.push(action);
      if (action === 'captureLayerPreset') return { layerName: 'Preset', effectCount: 1, preset: {} };
      assert.equal(action, mode === 'video' ? 'renderPresetPreview' : 'capturePresetFrame');
      return { path: body.outputPath };
    },
    async request(url, method, body) {
      if (url === '/library') return library;
      if (url === '/workspace/paths') return { paths: [`E:/temp.${body.extension}`] };
      if (url === '/library/preview') return { kind: 'preset', mediaKind: mode === 'video' ? 'video' : 'image', path: library.items[0][linkedField] };
      if (url === '/library/presets/save') {
        posts.push(url);
        return { library, savedId: item.id, savedPath: item.path };
      }
      assert.equal(method, 'POST');
      assert.equal(url, savePath);
      posts.push(url);
      library = { ...snapshot, items: [{ ...item, [linkedField]: mode === 'video' ? 'E:/saved.mp4' : 'E:/saved.png' }] };
      return { ...library, cleanupWarning: warning };
    },
  };
  pane.localStorage.setItem('aelocalizer-cep-preset-autopreview-v1', mode);
  const selection = { layers: [{ id: 1, name: 'Layer' }] };
  const mount = pane.mount(() => Library({ adapter, ready: true, selection, canRenderPresetPreview: true,
    onToast: (...args) => toasts.push(args) }));
  mount.render(); await turn();
  children(mount.render(), '预设').props.onClick();
  byType(mount.render(), 'AssetButton').props.select();
  const action = mode === 'video' ? '隔离合成自动渲染 2 秒循环动态预览并保存' : '极速截取静态参考图并保存（无需渲染队列）';
  label(mount.render(), action).props.onClick();
  await turn();
  function assertSuccess(pattern) {
    assert.match(toasts.at(-1)[0], pattern);
    assert.ok(toasts.at(-1)[0].includes(warning));
    assert.ok(!toasts.at(-1)[1]);
    const tree = mount.render();
    assert.ok(findNode(tree, node => node.type?.name === 'Notice' && node.props.children === toasts.at(-1)[0] && !node.props.error));
    assert.ok(!label(tree, action).props.disabled);
  }
  assertSuccess(/保存.*(预览|参考图)/);
  const form = findNode(mount.render(), node => node.type === 'form' && node.props['aria-label'] === '保存选中图层为预设');
  form.props.onSubmit({ preventDefault() {} });
  await turn();
  assertSuccess(/已保存图层预设.*已自动/);
  await env.advance(10000);
  assert.deepEqual(posts, [savePath, '/library/presets/save', savePath]);
  const mediaCall = mode === 'video' ? 'renderPresetPreview' : 'capturePresetFrame';
  assert.deepEqual(hostCalls, [mediaCall, 'captureLayerPreset', mediaCall]);
  assert.equal(toasts.length, 2);
});

for (const [mode, outcome] of [['video', 'unknown'], ['frame', 'unknown'], ['video', 'rejected'], ['video', 'fallback-unknown'], ['video', 'hung-readback']]) {
  test(`automatic preset ${mode} keeps its confirmed preset when media is ${outcome}`, async t => {
    const env = browser(), pane = env.pane({ globals: { IntersectionObserver: class { disconnect() {} } } });
    t.after(() => pane.close());
    const { Library } = pane.load('library');
    const item = { id: 'saved', kind: 'preset', name: 'Preset', path: 'E:/saved.ffx', modified: 1, size: 1, tags: [] };
    const hung = outcome === 'hung-readback';
    const linked = mode === 'video' && (outcome === 'unknown' || hung) ? 'presetVideoPath' : 'presetImagePath';
    const saved = { directories: {}, items: [item] };
    const withMedia = { ...saved, items: [{ ...item, [linked]: 'E:/preview' }] };
    let library = { ...saved, items: [] };
    const toasts = [], operations = [], hostCalls = [];
    const refresh = deferred(), manualRefresh = deferred();
    let libraryReads = 0;
    const adapter = {
      assetUrl: path => path,
      async host(action, body) {
        hostCalls.push(action);
        if (action === 'captureLayerPreset') return { layerName: 'Preset', effectCount: 1, preset: {} };
        return { path: body.outputPath };
      },
      async request(url, method = 'GET', body, options) {
        if (url === '/workspace/paths') return { paths: [`E:/temp.${body.extension}`] };
        if (url === '/library/preview') return { kind: 'preset', mediaKind: linked === 'presetVideoPath' ? 'video' : 'image', path: 'E:/preview' };
        operations.push([method, url]);
        if (url === '/library') {
          assert.equal(options.timeoutMs, 8000);
          if (library !== withMedia) return library;
          if (!hung) return refresh.promise;
          return [refresh.promise, manualRefresh.promise, withMedia][libraryReads++];
        }
        if (url === '/library/presets/save') {
          library = saved;
          return { library, savedPath: item.path, savedId: item.id };
        }
        if (url === '/library/render-preset-preview' && linked === 'presetImagePath') {
          throw Object.assign(new Error('render save rejected'), { committed: false });
        }
        assert.ok(['/library/render-preset-preview', '/library/save-preset-image'].includes(url));
        library = withMedia;
        if (outcome !== 'rejected') throw Object.assign(new Error('media receipt lost'), { outcomeUnknown: true });
        return library;
      },
    };
    pane.localStorage.setItem('aelocalizer-cep-preset-autopreview-v1', mode);
    const selection = { layers: [{ id: 1, name: 'Layer' }] };
    const mount = pane.mount(() => Library({ adapter, ready: true, selection, canRenderPresetPreview: true,
      onToast: (...args) => toasts.push(args) }));
    mount.render(); await turn();
    children(mount.render(), '预设').props.onClick();
    const form = findNode(mount.render(), node => node.type === 'form' && node.props['aria-label'] === '保存选中图层为预设');
    operations.length = 0;
    form.props.onSubmit({ preventDefault() {} });
    await turn();
    const unknown = outcome !== 'rejected';
    mount.render(); await turn(); // Run the shared unlock effect before checking the bounded read.
    assert.equal(toasts.length, 1);
    assert.match(toasts[0][0], unknown ? new RegExp(`已保存图层预设.*但${linked === 'presetVideoPath' ? '预览' : '参考图'}结果待确认.*刷新核对`) : /已保存图层预设.*已自动截取/);
    assert.ok(!toasts[0][1]);
    const displayed = () => byType(mount.render(), 'AssetButton').props.item;
    assert.equal(displayed().id, item.id, 'the confirmed preset is displayed even before readback');
    if (unknown) assert.equal(displayed()[linked], undefined);
    const refreshButton = () => label(mount.render(), '刷新素材库');
    assert.equal(refreshButton().props.disabled, false, 'the automatic read must not hold the save lock');
    if (hung) {
      assert.equal(libraryReads, 1);
      refreshButton().props.onClick();
      assert.equal(libraryReads, 2, 'a manual refresh starts without waiting for the automatic read');
      await env.advance(10000);
      assert.equal(refreshButton().props.disabled, false);
      assert.equal(displayed().id, item.id);
      assert.equal(displayed()[linked], undefined);
      assert.ok(findNode(mount.render(), node => node.type?.name === 'Notice' && node.props.children === toasts[0][0]));
      refreshButton().props.onClick();
      // Neither timed-out read can overwrite the newly reconciled data.
      refresh.resolve({ ...saved, items: [] });
      manualRefresh.resolve({ ...saved, items: [] });
    } else refresh.resolve(withMedia);
    await env.advance(10000);
    assert.equal(displayed()[linked], 'E:/preview');
    assert.deepEqual(operations, [['POST', '/library/presets/save'],
      ...(mode === 'video' ? [['POST', '/library/render-preset-preview']] : []),
      ...(linked === 'presetImagePath' ? [['POST', '/library/save-preset-image']] : []),
      ...(unknown ? [['GET', '/library']] : []), ...(hung ? [['GET', '/library'], ['GET', '/library']] : [])]);
    assert.deepEqual(hostCalls, ['captureLayerPreset', ...(mode === 'video' ? ['renderPresetPreview'] : []),
      ...(linked === 'presetImagePath' ? ['capturePresetFrame'] : [])]);
  });
}

test('a delayed checkpoint cannot overwrite a sibling reset after a same-epoch restore catches up to its cursor', async t => {
  const service = workspace(t), env = browser(service.dataRoot), writer = env.pane(), peer = env.pane();
  t.after(() => { writer.close(); peer.close(); });
  t.mock.method(Date, 'now', env.now);
  const view = { path: 'E:/archive.aep', sessionId: 'work' };
  const held = deferred(), release = deferred(), rejected = deferred(), writes = [];
  const request = async (url, method, body) => {
    if (!url.endsWith('timer-checkpoint')) return service.request(url, method, body);
    writes.push(plain(body));
    if (writes.length === 3) { held.resolve(); await release.promise; }
    try { return await service.request(url, method, body); }
    catch (error) { rejected.resolve(error); throw error; }
  };
  writer.timer.useProjectTimerTracker(timerAdapter(writer, service, view, request), true);
  await turn();
  const files = ['workspace.json', 'workspace-sync.json'].map(name => path.join(service.dataRoot, name));
  const backup = files.map(file => fs.readFileSync(file));
  assert.equal(timerState(writer).cursor, 1);
  await env.advance(1500);
  const old = await service.get();
  await env.advance(1500);
  await held.promise;
  const stale = writes[2];
  assert.equal(stale.expectedCursor, 2);
  assert.equal(stale.expectedProjectTimeCommitToken, old.fieldCommitTokens.projectTime);
  assert.equal(stale.projectTime.timer.sessionSeconds, 3);
  const outbox = path.join(service.dataRoot, `timer-checkpoint-pending.${stale.commandId}.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(outbox)).body, stale);

  files.forEach((file, i) => fs.writeFileSync(file, backup[i]));
  await peer.sync.fetchSharedUiState(service);
  const reset = await timerAdapter(peer, service, view).request('/workspace/timer-control', 'POST', {
    clientId: peer.sync.panelInstanceId, clientCommandSeq: 1, commandId: 'peer-reset', action: 'reset',
    expectedWorkspaceEpoch: peer.sync.readConfirmedUiState().workspaceEpoch,
  });
  assert.deepEqual([reset.workspaceEpoch, reset.ownerId, reset.epoch, reset.cursor],
    [stale.expectedWorkspaceEpoch, stale.clientId, stale.epoch, stale.expectedCursor]);
  assert.notEqual(reset.projectTimeCommitToken, stale.expectedProjectTimeCommitToken);
  assert.equal(reset.projectTime.timer.sessionSeconds, 0);
  release.resolve();
  const conflict = await rejected.promise;
  assert.deepEqual([conflict.status, conflict.code, conflict.data.projectTimeCommitToken], [409, 'timer_lease_stale', reset.projectTimeCommitToken]);
  await turn();
  assert.equal(fs.existsSync(outbox), false);
  assert.equal(timerState(writer).sessionSeconds, 0);
  assert.equal(timerState(writer).sessionEpoch, reset.projectTime.timer.sessionEpoch);
  await env.advance(1500);
  assert.equal(writes.length, 3, 'the first post-reset sample only establishes a fresh baseline');
  assert.equal((await service.get()).projectTime.timer.sessionSeconds, 0);
  await env.advance(1500);
  assert.equal(writes.length, 4);
  assert.notEqual(writes[3].commandId, stale.commandId);
  assert.equal(writes[3].expectedProjectTimeCommitToken, reset.projectTimeCommitToken);
  assert.equal((await service.get()).projectTime.timer.sessionSeconds, 1.5);
});

test('a lease renewal invalidates the sample baseline when only the ledger token changed', async t => {
  const service = workspace(t), env = browser(), pane = env.pane(), writes = [];
  t.after(() => pane.close());
  t.mock.method(Date, 'now', env.now);
  const view = { path: 'E:/same.aep', sessionId: 'same' };
  pane.timer.useProjectTimerTracker(timerAdapter(pane, service, view, async (url, method, body) => {
    if (url.endsWith('timer-checkpoint')) writes.push(plain(body));
    return service.request(url, method, body);
  }), true);
  await turn();
  const files = ['workspace.json', 'workspace-sync.json'].map(name => path.join(service.dataRoot, name));
  const backup = files.map(file => fs.readFileSync(file));
  await env.advance(1500);
  assert.equal(timerState(pane).cursor, 2);
  assert.equal(timerState(pane).sessionSeconds, 1.5);
  const old = await service.get();
  files.forEach((file, i) => fs.writeFileSync(file, backup[i]));
  const reset = await service.request('/workspace/timer-control', 'POST', {
    expectedWorkspaceEpoch: old.workspaceEpoch, action: 'reset', commandId: 'sibling-reset',
  });
  assert.equal(reset.cursor, 2);
  assert.notEqual(reset.projectTimeCommitToken, old.fieldCommitTokens.projectTime);
  await env.advance(1500);
  assert.equal(timerState(pane).sessionSeconds, 0);
  assert.equal(writes.length, 2, 'renewal kept the coordinates but replaced the ledger; do not accrue across the reset');
  await env.advance(1500);
  assert.equal(writes[2].expectedProjectTimeCommitToken, reset.projectTimeCommitToken);
  assert.equal(timerState(pane).sessionSeconds, 1.5);
});

test('a tokenless checkpoint from an older outbox is never sent or rebound', async t => {
  const service = workspace(t), env = browser(), pane = env.pane(), writes = [];
  t.after(() => pane.close());
  t.mock.method(Date, 'now', env.now);
  const lease = await service.request('/workspace/timer-lease', 'POST', { clientId: 'old-renderer' });
  const id = 'old-checkpoint', key = `timer-checkpoint-pending.${id}`;
  pane.localStorage.setItem(key, JSON.stringify({ id, at: env.now(), workspaceEpoch: lease.workspaceEpoch,
    body: { commandId: id, clientId: 'old-renderer', expectedWorkspaceEpoch: lease.workspaceEpoch, epoch: lease.epoch,
      expectedCursor: lease.cursor, nextCursor: lease.cursor + 1, projectTime: oldArchive } }));
  pane.timer.useProjectTimerTracker(timerAdapter(pane, service, { path: null, sessionId: '' }, async (url, method, body) => {
    if (url.endsWith('timer-checkpoint')) writes.push(plain(body));
    return service.request(url, method, body);
  }), true);
  await turn();
  assert.equal(pane.localStorage.getItem(key), null);
  assert.deepEqual(writes, []);
  assert.equal((await service.get()).projectTime, null);
});

test('timer cursor rollover is adopted without counting the rejected interval; the next checkpoint steps to 1', async t => {
  const service = workspace(t), env = browser(), pane = env.pane(), entries = [];
  t.after(() => pane.close());
  t.mock.method(Date, 'now', env.now);
  const cursor = Number.MAX_SAFE_INTEGER - 1000;
  await service.post({ projectTime: { ...oldArchive, timer: { cursor } } });
  const request = async (url, method, body) => {
    const raw = await service.request(url, method, body);
    if (url.endsWith('timer-checkpoint')) entries.push([plain(body), raw]);
    return raw;
  };
  pane.timer.useProjectTimerTracker(timerAdapter(pane, service, { path: 'E:/new.aep', sessionId: 'new' }, request), true);
  await turn();
  assert.equal(entries[0][1].cursorRotated, true);
  assert.equal(entries[0][1].cursor, 0);
  assert.equal(timerState(pane).cursor, 0);
  assert.equal(timerState(pane).error, '');
  await env.advance(1500);
  assert.deepEqual(entries.map(([body, ack]) => [body.expectedCursor, body.nextCursor, ack.cursor]), [[cursor, cursor + 1, 0], [0, 1, 1]]);
  assert.ok(entries[1][0].epoch > entries[0][0].epoch);
  assert.equal(timerState(pane).ledger.projects[archiveKey].totalSeconds, 100);
});

test('timer checkpoint and control from the old workspace are dropped, never rebound to identical new lease coordinates', async t => {
  const old = workspace(t), fresh = workspace(t), env = browser(), pane = env.pane(), conflicts = [];
  t.after(() => pane.close());
  t.mock.method(Date, 'now', env.now);
  let service = old;
  const started = deferred(), resume = deferred();
  const request = async (url, method, body) => {
    if (service === old && url.endsWith('timer-checkpoint') && body.expectedCursor > 0) {
      started.resolve(plain(body)); await resume.promise;
    }
    try { return await service.request(url, method, body); }
    catch (error) { conflicts.push([url, error.code]); throw error; }
  };
  const view = { path: 'E:/archive.aep', sessionId: 'work' };
  pane.timer.useProjectTimerTracker(timerAdapter(pane, old, view, request), true);
  await env.advance(1500);
  const body = await started.promise;
  timerState(pane).togglePause();
  // The restored runtime can have the same lease owner, number and cursor.
  await fresh.post({ projectTime: { timer: { cursor: body.expectedCursor }, ...oldArchive } });
  const lease = await fresh.request('/workspace/timer-lease', 'POST', { clientId: body.clientId });
  assert.deepEqual([lease.epoch, lease.cursor], [body.epoch, body.expectedCursor]);
  service = fresh; resume.resolve(); await env.advance(0);
  assert.deepEqual(conflicts, [['/workspace/timer-checkpoint', 'workspace_epoch_mismatch'], ['/workspace/timer-control', 'workspace_epoch_mismatch']]);
  assert.equal(timerState(pane).paused, false);
  assert.equal(timerState(pane).ledger.projects[archiveKey].totalSeconds, 100);
  assert.ok(!storageKeys(pane).some(key => /^timer-.+-pending\./.test(key)));
  assert.equal((await fresh.get()).projectTime.daily['2026-01-01'], 100);
});

test('an expired timer control performs a live lease sync and is not sent again', async t => {
  const service = workspace(t), env = browser(), pane = env.pane(), requests = [];
  t.after(() => pane.close());
  t.mock.method(Date, 'now', env.now);
  const request = async (url, method, body) => {
    if (url.endsWith('timer-lease')) requests.push('lease');
    if (url.endsWith('timer-control')) {
      requests.push(body.commandId);
      await service.request(url, method, { action: 'pause', commandId: 'sibling', expectedWorkspaceEpoch: body.expectedWorkspaceEpoch });
      throw Object.assign(new Error('expired'), { status: 409, code: 'receipt_expired' });
    }
    return service.request(url, method, body);
  };
  pane.timer.useProjectTimerTracker(timerAdapter(pane, service, { path: null, sessionId: '' }, request), true);
  await turn();
  timerState(pane).resetSession();
  await turn();
  assert.equal(timerState(pane).paused, true);
  assert.equal(requests[0], 'lease');
  assert.equal(requests[2], 'lease');
  await env.advance(5000);
  assert.equal(requests.filter(value => value !== 'lease').length, 1);
  assert.ok(!storageKeys(pane).some(key => key.startsWith('timer-control-pending.')));
});

test('a still-valid durable timer checkpoint is recovered with its original epoch and cursor after close', async t => {
  const service = workspace(t), env = browser(service.dataRoot), a = env.pane();
  t.mock.method(Date, 'now', env.now);
  const view = { path: 'E:/active.aep', sessionId: 'active' };
  const applied = deferred(), hanging = deferred();
  let pending;
  const writer = async (url, method, body) => {
    if (url.endsWith('timer-checkpoint') && body.expectedCursor > 0) { pending = plain(body); applied.resolve(); await hanging.promise; }
    return service.request(url, method, body);
  };
  a.sync.wireSharedUiState();
  a.timer.useProjectTimerTracker(timerAdapter(a, service, view, writer), true);
  await env.advance(1500);
  await applied.promise;
  assert.equal(pending.expectedProjectTimeCommitToken, (await service.get()).fieldCommitTokens.projectTime);
  a.pagehide();
  a.close();
  const b = env.pane(), recovered = [];
  const recover = async (url, method, body) => {
    if (url.endsWith('timer-checkpoint')) recovered.push(plain(body));
    return service.request(url, method, body);
  };
  b.timer.useProjectTimerTracker(timerAdapter(b, service, view, recover), true);
  await turn();
  assert.deepEqual(recovered, [pending]);
  assert.equal(timerState(b).sessionSeconds, 1.5);
  assert.equal(timerState(b).cursor, pending.nextCursor);
  assert.ok(!fs.readdirSync(service.dataRoot).some(name => name.startsWith('timer-checkpoint-pending.')));
  b.close();
});

test('lost selection callback expires, polling resumes and late samples cannot replace the new result', async t => {
  const { env, calls, mount, snapshot } = dragPanel(t);
  const app = mount();
  app.render();
  await env.advance(0);
  await env.advance(44_999);
  assert.equal(calls.length, 1);
  await env.advance(2);
  assert.equal(calls.length, 2);
  calls[1].ok(snapshot('fresh'));
  await turn();
  calls[0].ok(snapshot('lost'));
  await turn();
  assert.equal(byType(app.render(), 'Home').props.selection.project.sessionId, 'fresh');
});

test('a manual curve refresh expires the lost shared read and receives only the new callback', async t => {
  const { env, calls, adapter } = dragPanel(t, 'curve');
  const read = options => adapter.host('toolSelection', { scope: 'curve' }, options);
  const poll = assert.rejects(read({ timeoutMs: 8000 }), { code: 'host_read_timeout' });
  await env.advance(8001);
  await poll;
  const manual = assert.rejects(read(), { code: 'host_read_timeout' });
  assert.equal(calls.length, 1);
  await env.advance(37_000);
  const again = read();
  assert.equal(calls.length, 2);
  await manual;
  calls[0].ok({ token: 'old' });
  calls[1].ok({ token: 'fresh' });
  assert.equal((await again).token, 'fresh');
});

test('manual selection refresh does not restart the lost callback deadline', async t => {
  const { env, calls, mount, snapshot } = dragPanel(t);
  const app = mount();
  const panel = () => byType(app.render(), 'Home').props;
  app.render();
  await env.advance(40_000);
  panel().refresh();
  app.render();
  await env.advance(4_999);
  assert.equal(panel().refreshing, true);
  assert.equal(calls.length, 1);
  await env.advance(1);
  assert.equal(calls.length, 2);
  calls[1].ok(snapshot('fresh'));
  await turn();
  assert.equal(panel().refreshing, false);
  assert.equal(panel().selection.project.sessionId, 'fresh');
});

test('a manual curve read bypasses a stalled selection poll and ignores its late reply', async t => {
  const { env, pane, calls, adapter } = dragPanel(t, 'curve');
  const { Tools } = pane.load('tools');
  const panel = pane.mount(() => Tools({ host: adapter.host, curvePage: true }));
  const graph = () => findNode(panel.render(), node => node.props?.onCommit && node.props?.onRead).props;
  const target = x1 => ({ token: 'curve-' + x1, properties: [{ id: 'pos', keys: [1, 2], canEase: true }],
    curve: { x1, x2: .67, y1: 0, y2: 1 } });
  graph();
  await env.advance(120);
  await env.advance(40_000);
  graph().onRead();
  await turn();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.includeCurve, false);
  assert.equal(calls[1].args.includeCurve, true);
  await env.advance(4_999);
  assert.equal(calls.length, 2);
  calls[1].ok(target(.4));
  await turn();
  calls[0].ok(target(.2));
  await env.advance(1);
  assert.equal(calls.length, 2);
  assert.match(graph().targetKey, /:curve-0\.4$/);
  assert.equal(graph().curve.x1, .4);
});
