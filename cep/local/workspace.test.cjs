"use strict";

const assert = require("node:assert/strict");
const crypto = require("crypto");
const childProcess = require("node:child_process");
const { execFileSync } = childProcess;
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const https = require("node:https");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const vm = require("node:vm");
const { start } = require("./index.cjs");
const { makeWorkspace, routeFor, resolvePhysicalWorkspaceRoot, resolveWorkspaceIdentity, tryMarkerLock } = require("./workspace.cjs");
const { executeCopyBatch, runCopyWorker, snapshotExportDirectory } = require("./copy-worker.cjs");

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

function isAnchorFile(file, parent) {
  if (typeof file !== "string" || path.basename(file) !== "anchor") return false;
  return sameDirectoryEntry(fs.realpathSync.native(path.dirname(file)), path.join(parent, ".aeloc-anchor-"), name => name.startsWith(".aeloc-anchor-"));
}

const exclusiveWrite = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
const requiresDirectoryPublication = { skip: process.platform !== "win32" };
function observeCopyTargets(t, { before, after, write } = {}) {
  const { openSync, closeSync, writeSync } = fs, handles = new Map();
  const opened = t.mock.fn(target => before?.(target));
  t.mock.method(fs, "openSync", (target, flags, ...args) => {
    if (flags !== exclusiveWrite) return openSync(target, flags, ...args);
    opened(target);
    const fd = openSync(target, flags, ...args);
    if (after || write) handles.set(fd, target);
    return fd;
  });
  if (after || write) t.mock.method(fs, "closeSync", fd => {
    closeSync(fd);
    const target = handles.get(fd);
    if (handles.delete(fd)) after?.(target);
  });
  if (write) t.mock.method(fs, "writeSync", (fd, ...args) => handles.has(fd) ? write(handles.get(fd), fd, writeSync, ...args) : writeSync(fd, ...args));
  return opened;
}

const uiStateRoute = "/workspace/ui-state";
const defaultUiState = { revision: 0, fieldVersions: { appearance: 0, detachedPages: 0, clockPrefs: 0, projectTime: 0 },
  appearance: null, detachedPages: [], clockPrefs: null, projectTime: null };

function uiStateFixture(t) {
  const dataRoot = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "ui-state-"));
  const options = { cepRoot: path.resolve(__dirname, ".."), dataRoot };
  let runtime;
  t.after(async () => { await runtime?.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });
  async function send(body, route = uiStateRoute) {
    const response = await fetch(runtime.baseUrl + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${runtime.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, ...await response.json() };
  }
  return {
    dataRoot, send,
    async restart() {
      await runtime?.close();
      runtime = await start(options);
    },
    async patch(body, base) {
      const current = base ?? (await send()).data;
      const baseVersions = body.baseVersions ?? current.fieldVersions;
      const baseCommitTokens = Object.fromEntries(Object.keys(baseVersions).map(field => [field, current.fieldCommitTokens[field]]));
      return send({ expectedWorkspaceEpoch: current.workspaceEpoch, baseVersions, baseCommitTokens, ...body });
    },
    restoreWorkspaceBackup: backup => makeWorkspace(options).restoreWorkspaceBackup(backup),
    readJson: file => JSON.parse(fs.readFileSync(path.join(dataRoot, file), "utf8")),
  };
}

const uiStateOk = (data, appliedFields, rejectedFields = []) => ({ status: 200, ok: true,
  data: appliedFields ? { ...data, appliedFields, rejectedFields } : data });

function verifyUiTokens(saved, previous, changed = []) {
  const tokens = saved.fieldCommitTokens;
  assert.deepEqual(Object.keys(tokens).sort(), Object.keys(defaultUiState.fieldVersions).sort());
  for (const [field, token] of Object.entries(tokens)) {
    assert.match(token, /^[a-f0-9]{32}$/);
    if (!previous) continue;
    if (changed.includes(field)) assert.notEqual(token, previous.fieldCommitTokens[field], field);
    else assert.equal(token, previous.fieldCommitTokens[field], field);
  }
  return tokens;
}
const uiSnapshot = ({ appliedFields, rejectedFields, ...saved }) => saved;
const syncFiles = ["workspace.json", "workspace-sync.json", "ui-state.json"];

test("HTTP UI state defaults, mirrors partial updates, and persists across service restarts", async t => {
  const { restart, send, patch: post, readJson } = uiStateFixture(t);
  assert.deepEqual(routeFor(uiStateRoute), ["GET", "POST"]);
  await restart();
  const initial = (await send()).data;
  assert.match(initial.workspaceEpoch, /^[a-f0-9]{32}$/);
  assert.deepEqual(initial, { ...defaultUiState, workspaceEpoch: initial.workspaceEpoch, fieldCommitTokens: verifyUiTokens(initial) });

  const appearance = { theme: "ice", mode: "dark", wallpaper: "壁纸.png", glass: { opacity: 0.65, blur: 12 } };
  const detachedPages = ["localization", "media", "curve", "library", "tutorials", "tools", "clock"];
  const clockPrefs = { format: "24h" };
  const projectTime = { "项目.aep": { elapsedMs: 1250 } };
  const firstResult = await post({ appearance }), first = uiSnapshot(firstResult.data);
  assert.deepEqual(firstResult, uiStateOk({ ...initial, revision: 1, fieldVersions: { ...initial.fieldVersions, appearance: 1 },
    appearance, fieldCommitTokens: verifyUiTokens(first, initial, ["appearance"]) }, ["appearance"]));
  assert.deepEqual(readJson("ui-state.json"), first);

  const secondResult = await post({ detachedPages: [...detachedPages, "curve"], clockPrefs }), second = uiSnapshot(secondResult.data);
  assert.deepEqual(secondResult, uiStateOk({ ...first, revision: 2,
    fieldVersions: { ...first.fieldVersions, detachedPages: 1, clockPrefs: 1 }, detachedPages, clockPrefs,
    fieldCommitTokens: verifyUiTokens(second, first, ["detachedPages", "clockPrefs"]) }, ["detachedPages", "clockPrefs"]));
  assert.deepEqual(readJson("ui-state.json"), second);

  const thirdResult = await post({ projectTime }), third = uiSnapshot(thirdResult.data);
  assert.deepEqual(thirdResult, uiStateOk({ ...second, revision: 3, fieldVersions: { ...second.fieldVersions, projectTime: 1 }, projectTime,
    fieldCommitTokens: verifyUiTokens(third, second, ["projectTime"]) }, ["projectTime"]));
  assert.deepEqual(readJson("ui-state.json"), third);
  assert.deepEqual(readJson("workspace.json").uiState, third);
  await restart();
  assert.deepEqual(await send(), uiStateOk(third));

  const reset = { appearance: null, detachedPages: [], clockPrefs: null, projectTime: null };
  const fourthResult = await post(reset), fourth = uiSnapshot(fourthResult.data);
  assert.deepEqual(fourthResult, uiStateOk({ ...initial, revision: 4,
    fieldVersions: { appearance: 2, detachedPages: 2, clockPrefs: 2, projectTime: 2 },
    fieldCommitTokens: verifyUiTokens(fourth, third, Object.keys(reset)) }, Object.keys(reset)));
  assert.deepEqual(readJson("ui-state.json"), fourth);
  assert.deepEqual(readJson("workspace.json").uiState, fourth);
});

test("HTTP rejects malformed receipt queries before creating the workspace root", async t => {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "ui-state-query-"));
  const dataRoot = path.join(root, "not-created");
  const runtime = await start({ cepRoot: path.resolve(__dirname, ".."), dataRoot });
  t.after(async () => { await runtime.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const headers = { authorization: `Bearer ${runtime.token}` };
  for (const query of ["?", "??receipt=a", "?receipt=%FF", "?receipt=%E0%A4%A", "?receip%FF=a", "?receipt=a&", "?receipt="]) {
    // Send the raw request target: URL normalization may drop a bare '?'.
    const endpoint = new URL(runtime.baseUrl);
    const { status, committed, body } = await new Promise((resolve, reject) => {
      require("node:http").get({ hostname: endpoint.hostname, port: endpoint.port, headers,
        path: endpoint.pathname + uiStateRoute + query }, async response => {
        try {
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          resolve({ status: response.statusCode, committed: response.headers["x-aeloc-committed"],
            body: JSON.parse(Buffer.concat(chunks)) });
        } catch (error) { reject(error); }
      }).on("error", reject);
    });
    assert.deepEqual([status, committed, body.error.code, body.committed], [400, "false", "invalid_query", false], query);
    assert.ok(!fs.existsSync(dataRoot), query);
  }
  const initial = await fetch(runtime.baseUrl + uiStateRoute, { headers });
  assert.equal(initial.status, 200);
  assert.ok((await initial.json()).data.workspaceEpoch);
  assert.ok(fs.existsSync(dataRoot));
});

test("HTTP receipt lookup is read-only and returns current authority plus the exact original stamps", async t => {
  const { dataRoot, restart, send, patch, restoreWorkspaceBackup, readJson } = uiStateFixture(t);
  const requestId = "original + 试", lookup = (id = requestId) => send(undefined, `${uiStateRoute}?receipt=${encodeURIComponent(id)}`);
  await restart();
  assert.equal((await lookup()).error.code, "ui_state_not_initialized");
  assert.ok(syncFiles.every(file => !fs.existsSync(path.join(dataRoot, file))));
  const initial = (await send()).data;
  const { data: original } = await patch({ requestId, appearancePatch: { theme: "rose" } }, initial);
  await patch({ requestId: "\uFFFD", appearancePatch: { theme: "ice" } });
  const authority = (await send()).data;
  const stamps = ({ revision, fieldVersions, fieldCommitTokens, appliedFields, rejectedFields }) =>
    ({ revision, fieldVersions, fieldCommitTokens, appliedFields, rejectedFields });
  const fingerprints = () => syncFiles.map(name => {
    const file = path.join(dataRoot, name);
    return [fs.readFileSync(file, "utf8"), fs.statSync(file).mtimeMs];
  });
  const before = fingerprints();
  assert.deepEqual(await lookup(), uiStateOk({ ...authority,
    receiptLookup: { requestId, status: "found", receipt: stamps(original) } }));
  assert.deepEqual(await lookup("never-sent"), uiStateOk({ ...authority, receiptLookup: { requestId: "never-sent", status: "missing" } }));
  assert.equal((await lookup("\uFFFD")).data.receiptLookup.status, "found");
  assert.deepEqual(await send(undefined, `${uiStateRoute}?%72eceipt=${encodeURIComponent(requestId)}`), await lookup());
  for (const query of ["receipt=", "receipt=%20", "receipt=" + "x".repeat(129), "receipt=a&receipt=b", "receipt=a&other=b", "other=a",
    "receipt=%FF", "receipt=%ED%A0%80", "receipt=%C0%AF", "receipt=%E0%A4%A", "?receipt=" + encodeURIComponent(requestId)]) {
    const result = await send(undefined, `${uiStateRoute}?${query}`);
    assert.deepEqual([result.status, result.error.code, result.committed], [400, "invalid_query", false], query);
  }
  assert.equal((await send({}, `${uiStateRoute}?receipt=original`)).status, 400);
  assert.deepEqual(fingerprints(), before);
  const restored = await restoreWorkspaceBackup(readJson("workspace.json"));
  assert.deepEqual(await lookup(), uiStateOk({ ...restored, receiptLookup: { requestId, status: "expired" } }));
});

test("concurrent HTTP UI patches wait for the workspace lock and identical patches do not touch disk", async t => {
  const { dataRoot, restart, send, patch: post, readJson } = uiStateFixture(t);
  await restart();
  const initial = (await send()).data;
  const lock = path.join(dataRoot, "workspace.json.lock");
  fs.mkdirSync(lock);
  const activeMarker = path.join(lock, `${process.pid}-0000000000000000`);
  fs.writeFileSync(activeMarker, "");
  const release = setTimeout(() => { fs.unlinkSync(activeMarker); fs.rmdirSync(lock); }, 125);
  t.after(() => clearTimeout(release));
  const fields = { appearance: { theme: "ice", glass: { opacity: 0.5, blur: 8 } }, detachedPages: ["clock"],
    clockPrefs: { format: "24h" }, projectTime: { projects: {} } };
  const writes = await Promise.all(Object.entries(fields).map(([key, value]) => post({ [key]: value }, initial)));
  for (const result of writes) assert.equal(result.status, 200);
  assert.deepEqual(writes.map(result => result.data.revision).sort(), [1, 2, 3, 4]);
  const expected = { workspaceEpoch: initial.workspaceEpoch, revision: 4,
    fieldVersions: { appearance: 1, detachedPages: 1, clockPrefs: 1, projectTime: 1 }, ...fields,
    fieldCommitTokens: verifyUiTokens(writes.find(result => result.data.revision === 4).data, initial, Object.keys(fields)) };
  const files = ["workspace.json", "ui-state.json"];
  const mtimes = files.map(file => {
    const fullPath = path.join(dataRoot, file);
    fs.utimesSync(fullPath, new Date(0), new Date(0));
    return fs.statSync(fullPath).mtimeMs;
  });
  assert.deepEqual(await post({ detachedPages: ["clock", "clock"], appearance: { glass: { blur: 8, opacity: 0.5 }, theme: "ice" } }), uiStateOk(expected, ["detachedPages", "appearance"]));
  assert.deepEqual(await post({}), uiStateOk(expected, []));
  assert.deepEqual(files.map(file => fs.statSync(path.join(dataRoot, file)).mtimeMs), mtimes);
  assert.deepEqual(readJson("workspace.json").uiState, expected);
  assert.deepEqual(readJson("ui-state.json"), expected);
});

test("HTTP UI state enforces UTF-8 size limits and rejects invalid patches without saving", async t => {
  const { restart, send, patch: post, readJson } = uiStateFixture(t);
  await restart();
  const fields = [["appearance", 16_384], ["clockPrefs", 16_384], ["projectTime", 65_536]];
  const overhead = Buffer.byteLength(JSON.stringify({ text: "" }));
  const exact = Object.fromEntries(fields.map(([field, limit]) => {
    const bytes = limit - overhead;
    return [field, { text: "界".repeat(Math.floor(bytes / 3)) + "x".repeat(bytes % 3) }];
  }));
  const initial = (await send()).data;
  const accepted = await post(exact, initial);
  const expected = { ...initial, ...exact, revision: 1, fieldVersions: { appearance: 1, clockPrefs: 1, projectTime: 1, detachedPages: 0 },
    fieldCommitTokens: verifyUiTokens(accepted.data, initial, Object.keys(exact)) };
  assert.deepEqual(accepted, uiStateOk(expected, Object.keys(exact)));

  const invalid = [null, [], "state", { revision: 999 }, { detachedPages: "clock" }, { detachedPages: null },
    { appearance: null, detachedPages: ["clock", "unknown"] }, { detachedPages: [3] },
    { appearancePatch: null }, { clockPrefsPatch: [] }, { detachedPages: [], detachedPagesOps: {} },
    { baseVersions: { appearance: -1 } }, { baseVersions: { revision: 1 } }, { detachedPagesOps: { other: [] } },
    { baseVersions: {}, baseCommitTokens: { appearance: initial.fieldCommitTokens.appearance } },
    { baseVersions: { appearance: 0 }, baseCommitTokens: { appearance: '' } },
    { appearancePatch: { extra: "x" } }]; // The merged appearance would exceed its limit.
  for (const [field] of fields) invalid.push(
    { [field]: [] }, { [field]: 42 }, { [field]: { text: exact[field].text + "x" } },
  );
  for (const body of invalid) {
    const { status, ok, error, committed } = await (body && !Array.isArray(body) && typeof body === "object" ? post(body) : send(body));
    assert.equal(status, 400);
    assert.equal(ok, false);
    assert.equal(committed, false);
    assert.match(error.code, /^(invalid_ui_state|invalid_json)$/);
  }
  assert.deepEqual(await send(), uiStateOk(expected));
  assert.deepEqual(readJson("workspace.json").uiState, expected);
  assert.deepEqual(readJson("ui-state.json"), expected);
});

test("UI state normalizes stored fields and keeps workspace persistence when the boot mirror fails", async t => {
  const { dataRoot, restart, send, patch, readJson } = uiStateFixture(t);
  fs.writeFileSync(path.join(dataRoot, "workspace.json"), JSON.stringify({ paths: [], metadata: {}, tutorials: {},
    uiState: { revision: 3, appearance: [], detachedPages: ["clock", "clock", "unknown"], extra: true },
  }));
  const mirror = path.join(dataRoot, "ui-state.json");
  fs.mkdirSync(mirror);
  await restart();
  const normalized = (await send()).data;
  assert.deepEqual(normalized, { ...defaultUiState, workspaceEpoch: normalized.workspaceEpoch, revision: 3, detachedPages: ["clock"],
    fieldCommitTokens: verifyUiTokens(normalized) });
  const clockPrefs = { format: "12h" };
  const receipt = await patch({ clockPrefs }, normalized);
  const saved = { ...normalized, revision: 4, fieldVersions: { ...normalized.fieldVersions, clockPrefs: 1 }, clockPrefs,
    fieldCommitTokens: verifyUiTokens(receipt.data, normalized, ["clockPrefs"]) };
  assert.deepEqual(receipt, uiStateOk(saved, ["clockPrefs"]));
  assert.deepEqual(readJson("workspace.json").uiState, saved);
  assert.deepEqual(fs.readdirSync(dataRoot).sort(), ["ui-state.json", "workspace-sync.json", "workspace.json"]);
  await restart();
  assert.deepEqual(await send(), uiStateOk(saved));
});

test("UI state CAS rejects only stale fields and disjoint concurrent increments merge under the lock", async t => {
  const { restart, send, patch: post, readJson } = uiStateFixture(t);
  await restart();
  const initial = (await send()).data;
  const first = await post({ appearancePatch: { theme: "ice" } }, initial);
  assert.deepEqual(first.data.fieldVersions, { ...defaultUiState.fieldVersions, appearance: 1 });
  const stale = await post({ appearancePatch: { theme: "amber" } }, initial);
  assert.deepEqual(stale, { ...first, data: { ...first.data, appliedFields: [], rejectedFields: ["appearance"] } });
  assert.deepEqual(readJson("workspace.json").uiState.appearance, { theme: "ice" });
  assert.equal(readJson("workspace.json").uiState.fieldVersions.appearance, 1);
  const mixed = await post({ appearance: null, clockPrefsPatch: { format: "12h" }, baseVersions: { appearance: 0, clockPrefs: 0 } });
  assert.deepEqual(mixed.data.appliedFields, ["clockPrefs"]);
  assert.deepEqual(mixed.data.rejectedFields, ["appearance"]);
  assert.equal(mixed.data.revision, 2);
  await Promise.all([
    post({ appearancePatch: { dim: 0.5 }, detachedPagesOps: { add: ["clock"] } }, mixed.data),
    post({ clockPrefsPatch: { seconds: true } }, mixed.data),
  ]);
  await post({ appearancePatch: { blur: 8 }, clockPrefsPatch: { sound: false }, detachedPagesOps: { add: ["curve"] } });
  const merged = (await send()).data;
  assert.deepEqual(merged.appearance, { theme: "ice", dim: 0.5, blur: 8 });
  assert.deepEqual(merged.clockPrefs, { format: "12h", seconds: true, sound: false });
  assert.deepEqual(merged.detachedPages.slice().sort(), ["clock", "curve"]);
  assert.deepEqual(merged.fieldVersions, { appearance: 3, clockPrefs: 3, detachedPages: 2, projectTime: 0 });
  const remaining = (await post({ detachedPagesOps: { add: ["curve"], remove: ["clock", "clock"] } })).data;
  assert.deepEqual(remaining.detachedPages, ["curve"]);
});

test("UI receipts freeze both rejected future baselines and accepted commits across process restarts", async t => {
  const { dataRoot, restart, send, patch, readJson } = uiStateFixture(t);
  await restart();
  const initial = (await send()).data, expectedWorkspaceEpoch = initial.workspaceEpoch;
  const cas = { baseCommitTokens: { appearance: initial.fieldCommitTokens.appearance } };
  const future = { expectedWorkspaceEpoch, requestId: "future", appearance: { theme: "future" }, baseVersions: { appearance: 29 }, ...cas };
  const rejected = (await send(future)).data;
  assert.deepEqual([rejected.requestId, rejected.revision, rejected.appearance, rejected.appliedFields, rejected.rejectedFields],
    ["future", 0, null, [], ["appearance"]]);
  assert.equal(readJson("workspace.json").uiState.appearance, null);
  const original = { expectedWorkspaceEpoch, requestId: "original", appearance: { theme: "ice" }, baseVersions: { appearance: 0 }, ...cas };
  const receipt = (await send(original)).data;
  assert.deepEqual([receipt.requestId, receipt.revision, receipt.appliedFields], ["original", 1, ["appearance"]]);
  const sibling = (await send({ ...original, requestId: "sibling" })).data;
  assert.deepEqual([sibling.requestId, sibling.replayed, sibling.appliedFields, sibling.rejectedFields],
    ["sibling", undefined, [], ["appearance"]]);
  for (let version = 1; version < 29; version++) {
    assert.equal((await patch({ appearance: { theme: String(version) }, baseVersions: { appearance: version } })).data.revision, version + 1);
  }
  await restart();
  const current = (await send()).data;
  assert.equal(current.fieldVersions.appearance, 29);
  assert.deepEqual((await send(future)).data, { ...rejected, replayed: true });
  assert.deepEqual((await send({ expectedWorkspaceEpoch, requestId: original.requestId })).data, { ...receipt, replayed: true });
  assert.deepEqual((await send()).data, current);
  assert.deepEqual(readJson("ui-state.json"), current, "replaying an older receipt must not roll back the mirror");
  for (const requestId of ["", " ", "x".repeat(129), 1, null]) {
    assert.equal((await send({ expectedWorkspaceEpoch, requestId })).error.code, "invalid_ui_state");
  }
  fs.unlinkSync(path.join(dataRoot, "workspace.json"));
  const reset = (await send()).data;
  assert.notEqual(reset.workspaceEpoch, current.workspaceEpoch);
  assert.equal(reset.revision, 0);
  assert.deepEqual(readJson("ui-state.json"), reset);
});

test("timer leases fence writers by owner, epoch, expiry and cursor; commands ACK independently", async t => {
  const { restart, send, readJson } = uiStateFixture(t);
  await restart();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { workspaceEpoch: expectedWorkspaceEpoch } = (await send()).data;
  const lease = (clientId, priority) => send({ clientId, priority }, "/workspace/timer-lease");
  const control = (commandId, action, projectKey) => send({ expectedWorkspaceEpoch, commandId, action, projectKey }, "/workspace/timer-control");
  const checkpoint = (writer, overrides) => send({ expectedWorkspaceEpoch: writer.workspaceEpoch, clientId: writer.ownerId, epoch: writer.epoch,
    expectedCursor: writer.cursor, nextCursor: writer.cursor + 1, expectedProjectTimeCommitToken: writer.projectTimeCommitToken,
    projectTime: { timer: { sessionSeconds: 12 }, daily: {}, projects: Object.fromEntries(Array.from({ length: 47 }, (_, i) =>
      [`p${i}`, { updatedAt: i, name: "x".repeat(100) }])) }, ...overrides }, "/workspace/timer-checkpoint");
  const a = (await lease("aux", 1)).data;
  assert.equal(a.ownerId, "aux");
  assert.equal(a.expiresAt, now + 5000);
  assert.deepEqual((await lease("sibling", 1)).data, a);
  now += 500;
  assert.equal((await lease("aux", 1)).data.epoch, a.epoch);
  const b = (await lease("main", 2)).data;
  assert.equal(b.epoch, a.epoch + 1);
  for (const [writer, overrides] of [[a, {}], [b, { epoch: a.epoch }], [b, { expectedCursor: 1, nextCursor: 2 }]]) {
    const stale = await checkpoint(writer, overrides);
    assert.equal(stale.status, 409);
    assert.equal(stale.error.code, "timer_lease_stale");
    assert.deepEqual(stale.data, b);
  }
  const fork = await Promise.all([checkpoint(b), checkpoint(b)]);
  const accepted = fork.find(result => result.ok).data;
  assert.deepEqual(fork.map(result => result.status).sort(), [200, 409]);
  assert.deepEqual(fork.find(result => !result.ok).data, accepted);
  assert.equal(Object.keys(accepted.projectTime.projects).length, 40);
  assert.equal(accepted.projectTime.projects.p0, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(accepted.projectTime)) <= 26_000);
  assert.deepEqual(readJson("ui-state.json").projectTime, accepted.projectTime);
  assert.deepEqual((await send({ expectedWorkspaceEpoch, projectTime: null })).data.rejectedFields, ["projectTime"], "legacy ledger must not bypass lease");

  const pause = (await control("older-pause", "pause")).data;
  const reset = (await control("later-reset", "reset")).data;
  assert.equal(reset.commandId, "later-reset");
  assert.equal(reset.paused, true);
  assert.equal(reset.projectTime.timer.sessionSeconds, 0);
  assert.deepEqual(reset.controlAck, ["older-pause", "later-reset"]);
  assert.equal(reset.cursor, pause.cursor + 1);
  assert.equal((await checkpoint(accepted)).status, 409, "control fenced the already computed checkpoint");
  assert.deepEqual((await control("older-pause", "resume")).data, { ...reset, commandId: pause.commandId },
    "replay confirms the same command without rerunning it, but reports the live ledger and token");
  const newerFirst = (await control("newer-reset", "reset")).data;
  assert.equal(newerFirst.controlAck.includes("delayed-pause"), false);
  assert.deepEqual((await control("delayed-pause", "pause")).data.controlAck.slice(-2), ["newer-reset", "delayed-pause"]);
  assert.equal((await control("resume", "resume")).data.paused, false);
  const removed = (await control("remove", "removeProject", "p46")).data;
  assert.ok(!Object.hasOwn(removed.projectTime.projects, "p46"));
  await restart();
  now += 5000;
  assert.equal((await checkpoint(removed)).status, 409, "expired owner cannot commit even without a successor");
  const handoff = (await lease("aux", 1)).data;
  assert.equal(handoff.epoch, b.epoch + 1);
  assert.equal(handoff.cursor, removed.cursor);
  assert.deepEqual(handoff.controlAck, removed.controlAck);
  assert.deepEqual(handoff.projectTime, readJson("ui-state.json").projectTime);
});

const timerLeaseRoute = "/workspace/timer-lease", timerControlRoute = "/workspace/timer-control";
const timerCheckpointRoute = "/workspace/timer-checkpoint";

test("evicted UI and timer receipts cannot replay an accepted write or a formerly rejected CAS after restart", async t => {
  const { restart, send, patch, readJson } = uiStateFixture(t);
  await restart();
  const initial = (await send()).data, expectedWorkspaceEpoch = initial.workspaceEpoch;
  const future = { expectedWorkspaceEpoch, requestId: "future-base", appearancePatch: { theme: "old" },
    baseVersions: { appearance: 65 }, baseCommitTokens: { appearance: initial.fieldCommitTokens.appearance } };
  const oldUi = { expectedWorkspaceEpoch, requestId: "old-ui", appearance: { theme: "old" } };
  const oldPause = { expectedWorkspaceEpoch, commandId: "old-pause", action: "pause" };
  assert.deepEqual((await send(future)).data.rejectedFields, ["appearance"]);
  assert.equal((await patch(oldUi, initial)).data.revision, 1);
  assert.equal((await send(oldPause, timerControlRoute)).data.paused, true);
  for (let i = 1; i <= 64; i++) {
    const updated = await patch({ expectedWorkspaceEpoch, requestId: `ui-${i}`, clientId: "ui", clientRequestSeq: i,
      appearance: { theme: `new-${i}` } });
    assert.equal(updated.data.fieldVersions.appearance, i + 1);
    assert.equal((await send({ expectedWorkspaceEpoch, commandId: `resume-${i}`, action: "resume" }, timerControlRoute)).data.paused, false);
  }
  await restart();
  const current = (await send()).data;
  assert.equal(current.fieldVersions.appearance, future.baseVersions.appearance);
  const before = readJson("workspace.json");
  for (const old of [future, oldUi]) {
    const refused = await send(old);
    assert.equal(refused.status, 409);
    assert.equal(refused.error.code, "receipt_expired");
    assert.deepEqual(refused.data, current);
  }
  const refused = await send(oldPause, timerControlRoute);
  assert.equal(refused.status, 409);
  assert.equal(refused.error.code, "receipt_expired");
  assert.deepEqual([refused.data.cursor, refused.data.paused], [65, false]);
  assert.deepEqual(readJson("workspace.json"), before);
});

test("timer controls stage missing predecessors, persist the queue and execute a contiguous ordered batch", async t => {
  const { restart, send, readJson } = uiStateFixture(t);
  await restart();
  const expectedWorkspaceEpoch = (await send()).data.workspaceEpoch;
  const command = (clientCommandSeq, action, commandId = `cmd-${clientCommandSeq}`) =>
    send({ expectedWorkspaceEpoch, clientId: "panel-A", clientCommandSeq, commandId, action }, timerControlRoute);
  const resume = (await command(2, "resume")).data;
  assert.deepEqual([resume.status, resume.cursor, resume.paused, resume.controlAck, resume.projectTime], ["staged", 0, false, [], null]);
  assert.ok(resume.commandStreamEpoch);
  assert.deepEqual([resume.nextExpectedSeq, resume.stagedSeqs], [1, [2]]);
  const reader = (await send({ clientId: "panel-A" }, timerLeaseRoute)).data;
  assert.deepEqual([reader.commandStreamEpoch, reader.nextExpectedSeq, reader.stagedSeqs], [resume.commandStreamEpoch, 1, [2]]);
  assert.equal((await command(2, "resume")).data.status, "staged");
  assert.equal((await command(2, "pause", "other-id")).error.code, "timer_command_conflict");
  assert.deepEqual((await command(3, "reset")).data.controlAck, []);
  await restart();
  const pause = (await command(1, "pause")).data;
  assert.deepEqual([pause.status, pause.cursor, pause.paused, pause.controlAck], ["applied", 3, false, ["cmd-1", "cmd-2", "cmd-3"]]);
  assert.equal(pause.projectTime.timer.sessionEpoch, 3);
  const resumed = (await command(2, "resume")).data;
  assert.deepEqual(resumed, { ...pause, commandId: "cmd-2" });
  assert.deepEqual([resumed.commandStreamEpoch, resumed.nextExpectedSeq, resumed.stagedSeqs], [resume.commandStreamEpoch, 4, []]);
  assert.deepEqual((await command(1, "pause")).data, pause);
  assert.equal((await command(1, "pause", "forged-old-seq")).error.code, "receipt_expired");
  for (let seq = 5; seq <= 36; seq++) assert.equal((await command(seq, "resume")).data.status, "staged");
  assert.equal((await command(37, "resume")).error.code, "timer_queue_full");
  assert.equal(readJson("workspace.json").timerAuthority.cursor, 3);
  const gap = (await command(4, "pause")).data;
  assert.deepEqual([gap.cursor, gap.paused], [36, false]);
});

test("timer stream reset is fenced, survives restart, and never rebinds old command IDs", async t => {
  const { restart, send, readJson } = uiStateFixture(t);
  await restart();
  const clientId = "reset-panel";
  const lease = (await send({ clientId }, timerLeaseRoute)).data;
  const expectedWorkspaceEpoch = lease.workspaceEpoch;
  const old = { clientId, expectedWorkspaceEpoch, commandStreamEpoch: lease.commandStreamEpoch, action: "pause" };
  const confirmed = { ...old, commandId: "confirmed-old", clientCommandSeq: 1 };
  const staged = { ...old, commandId: "staged-old", clientCommandSeq: 3 };
  assert.equal((await send(confirmed, timerControlRoute)).data.nextExpectedSeq, 2);
  assert.deepEqual((await send(staged, timerControlRoute)).data.stagedSeqs, [3]);
  const reset = { clientId, expectedWorkspaceEpoch, commandStreamEpoch: lease.commandStreamEpoch, resetCommandStream: true };
  const fresh = (await send(reset, timerLeaseRoute)).data;
  assert.notEqual(fresh.commandStreamEpoch, old.commandStreamEpoch);
  assert.deepEqual([fresh.nextExpectedSeq, fresh.stagedSeqs, fresh.epoch, fresh.cursor], [1, [], lease.epoch, 1]);
  await restart();
  const before = readJson("workspace.json");
  for (const [route, body] of [[timerLeaseRoute, reset], [timerControlRoute, confirmed], [timerControlRoute, staged],
    [timerControlRoute, { ...old, commandStreamEpoch: undefined, commandId: "late-legacy", clientCommandSeq: 1 }]]) {
    const response = await send(body, route);
    assert.deepEqual([response.status, response.error.code, response.committed], [409, "timer_command_stream_mismatch", false]);
    assert.deepEqual(response.data, fresh);
  }
  for (const { commandId } of [confirmed, staged]) {
    const response = await send({ ...old, commandStreamEpoch: fresh.commandStreamEpoch, clientCommandSeq: 1, commandId }, timerControlRoute);
    assert.equal(response.error.code, "receipt_expired");
  }
  assert.deepEqual(readJson("workspace.json"), before);
  const applied = (await send({ ...old, commandStreamEpoch: fresh.commandStreamEpoch, clientCommandSeq: 1, commandId: "new", action: "resume" },
    timerControlRoute)).data;
  assert.deepEqual([applied.status, applied.nextExpectedSeq, applied.stagedSeqs, applied.controlAck, applied.paused],
    ["applied", 2, [], ["confirmed-old", "new"], false]);
});

test("unfenced writes cannot initialize a fresh workspace on disk", async t => {
  const { dataRoot, restart, send } = uiStateFixture(t);
  await restart();
  for (const route of [uiStateRoute, timerCheckpointRoute, timerControlRoute]) {
    const rejected = await send({}, route);
    assert.deepEqual([rejected.status, rejected.error.code, rejected.committed], [409, "workspace_epoch_mismatch", false]);
    assert.match(rejected.data.workspaceEpoch, /^[a-f0-9]{32}$/);
    assert.deepEqual(fs.readdirSync(dataRoot), []);
  }
});

test("all protected writes check missing, invalid and foreign workspace epochs inside the lock without persisting", async t => {
  const a = uiStateFixture(t), b = uiStateFixture(t);
  await Promise.all([a.restart(), b.restart()]);
  const old = (await a.send()).data, current = (await b.send()).data;
  assert.notEqual(old.workspaceEpoch, current.workspaceEpoch);
  assert.equal(old.fieldVersions.appearance, current.fieldVersions.appearance);
  const lease = { clientId: "same-panel" };
  const first = (await a.send(lease, timerLeaseRoute)).data, second = (await b.send(lease, timerLeaseRoute)).data;
  assert.deepEqual([first.epoch, first.cursor], [second.epoch, second.cursor]);
  const files = syncFiles.map(file => path.join(b.dataRoot, file));
  const before = files.map(file => fs.readFileSync(file, "utf8"));
  const requests = [
    [uiStateRoute, { requestId: "old-ui", appearance: { theme: "foreign" }, baseVersions: { appearance: 0 } }, current],
    [timerCheckpointRoute, { ...lease, epoch: first.epoch, expectedCursor: first.cursor, nextCursor: first.cursor + 1, projectTime: {} }, second],
    [timerControlRoute, { commandId: "old-control", action: "pause", ...lease, clientCommandSeq: 1 }, second],
  ];
  const lock = path.join(b.dataRoot, "workspace.json.lock");
  fs.mkdirSync(lock);
  const marker = path.join(lock, `${process.pid}-1111111111111111`);
  fs.writeFileSync(marker, "");
  let answered = false;
  const absent = requests.map(async ([route, body]) => {
    const result = await b.send(body, route);
    answered = true;
    return result;
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.equal(answered, false, "epoch checks must wait for the workspace lock");
  } finally { fs.unlinkSync(marker); fs.rmdirSync(lock); }
  for (const [i, [route, body, authority]] of requests.entries()) {
    for (const mismatch of [await absent[i], ...await Promise.all([null, 1, "", "   ", old.workspaceEpoch]
      .map(expectedWorkspaceEpoch => b.send({ ...body, expectedWorkspaceEpoch }, route)))]) {
      assert.deepEqual([mismatch.status, mismatch.error.code, mismatch.committed], [409, "workspace_epoch_mismatch", false]);
      assert.deepEqual(mismatch.data, authority);
    }
  }
  assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), before);
});

test("restoring a full directory cannot make an old field token current again at the same revision", async t => {
  const { dataRoot, restart, send, patch: post } = uiStateFixture(t);
  await restart();
  const { workspaceEpoch: expectedWorkspaceEpoch } = (await send()).data;
  await post({ appearance: { theme: "base" } });
  const snapshot = () => syncFiles.map(file => fs.readFileSync(path.join(dataRoot, file)));
  const backup = snapshot();
  await post({ appearance: { theme: "old-2" } });
  const old = (await post({ appearance: { theme: "old-3" } })).data;
  syncFiles.forEach((file, i) => fs.writeFileSync(path.join(dataRoot, file), backup[i]));
  await restart();
  assert.equal((await send()).data.revision, 1);
  await post({ appearance: { theme: "new-2" } });
  const current = (await post({ appearance: { theme: "new-3" } })).data;
  assert.deepEqual([current.workspaceEpoch, current.revision, current.fieldVersions], [old.workspaceEpoch, 3, old.fieldVersions]);
  verifyUiTokens(current, old, ["appearance"]);
  const stale = { appearance: { theme: "stale" }, baseVersions: { appearance: 3 },
    baseCommitTokens: { appearance: old.fieldCommitTokens.appearance } };
  const before = snapshot();
  const { baseCommitTokens, ...versionOnly } = stale;
  for (const cas of [stale, versionOnly, { ...stale, baseVersions: {} }, { ...stale, baseVersions: [] },
    { ...stale, baseCommitTokens: null }, { ...stale, baseCommitTokens: { appearance: '' } },
    { ...stale, baseVersions: { appearance: -1 } },
    { ...stale, baseVersions: { appearance: 2 }, baseCommitTokens: { appearance: current.fieldCommitTokens.appearance } }]) {
    assert.deepEqual((await send({ expectedWorkspaceEpoch, ...cas })).data, { ...current, appliedFields: [], rejectedFields: ["appearance"] });
    assert.deepEqual(snapshot(), before);
  }
  const corrected = await post({ ...stale, baseCommitTokens: { appearance: current.fieldCommitTokens.appearance } });
  assert.deepEqual([corrected.data.revision, corrected.data.appliedFields], [4, ["appearance"]]);
});

test("same-epoch rollback and a sibling reset fence a delayed timer checkpoint at identical lease coordinates", async t => {
  const { dataRoot, restart, send } = uiStateFixture(t);
  await restart();
  const snapshot = () => syncFiles.map(file => fs.readFileSync(path.join(dataRoot, file)));
  const clientId = "writer";
  const lease = (await send({ clientId }, timerLeaseRoute)).data;
  const proposal = (authority, sessionSeconds) => ({ clientId, expectedWorkspaceEpoch: authority.workspaceEpoch,
    epoch: authority.epoch, expectedCursor: authority.cursor, nextCursor: authority.cursor + 1,
    expectedProjectTimeCommitToken: authority.projectTimeCommitToken,
    projectTime: { timer: { sessionSeconds }, daily: { seconds: sessionSeconds }, projects: {} } });
  assert.equal(lease.projectTimeCommitToken, (await send()).data.fieldCommitTokens.projectTime);
  const base = (await send(proposal(lease, 1), timerCheckpointRoute)).data;
  const backup = snapshot();
  const oldBranch = (await send(proposal(base, 2), timerCheckpointRoute)).data;
  const delayed = proposal(oldBranch, 3);
  syncFiles.forEach((file, i) => fs.writeFileSync(path.join(dataRoot, file), backup[i]));
  const reset = (await send({ expectedWorkspaceEpoch: base.workspaceEpoch, clientId: "other-panel",
    commandId: "new-branch-reset", action: "reset" }, timerControlRoute)).data;
  assert.deepEqual([reset.workspaceEpoch, reset.ownerId, reset.epoch, reset.cursor],
    [oldBranch.workspaceEpoch, oldBranch.ownerId, oldBranch.epoch, oldBranch.cursor]);
  assert.equal(reset.projectTime.timer.sessionSeconds, 0);
  assert.notEqual(reset.projectTimeCommitToken, oldBranch.projectTimeCommitToken);
  assert.notEqual(reset.projectTimeCommitToken, base.projectTimeCommitToken);
  const current = (await send({ clientId }, timerLeaseRoute)).data;
  assert.equal(current.projectTimeCommitToken, reset.projectTimeCommitToken);
  assert.equal(current.projectTimeCommitToken, (await send()).data.fieldCommitTokens.projectTime);
  const before = snapshot();
  for (const body of [delayed, { ...delayed, expectedProjectTimeCommitToken: undefined }]) {
    const refused = await send(body, timerCheckpointRoute);
    assert.deepEqual([refused.status, refused.committed, refused.error.code, refused.data], [409, false, "timer_lease_stale", current]);
    assert.deepEqual(snapshot(), before);
  }
});

test("explicit workspace restore issues a new epoch and revokes leases, staged commands and cached receipts", async t => {
  const { dataRoot, restart, send, patch, readJson, restoreWorkspaceBackup } = uiStateFixture(t);
  await restart();
  const clientId = "previous-owner";
  const lease = (await send({ clientId }, timerLeaseRoute)).data;
  const expectedWorkspaceEpoch = lease.workspaceEpoch;
  const ui = { expectedWorkspaceEpoch, appearance: { theme: "saved" }, requestId: "old-ui" };
  await patch(ui);
  const control = { expectedWorkspaceEpoch, clientId, action: "pause", commandId: "stale-gap", clientCommandSeq: 3 };
  await send({ ...control, commandId: "old-ack", clientCommandSeq: 1 }, timerControlRoute);
  assert.equal((await send(control, timerControlRoute)).data.status, "staged");
  const backup = readJson("workspace.json");
  await patch({ ...ui, requestId: "after-backup", appearance: { theme: "newer" } });
  const restored = await restoreWorkspaceBackup(backup);
  assert.notEqual(restored.workspaceEpoch, expectedWorkspaceEpoch);
  verifyUiTokens(restored, backup.uiState, Object.keys(defaultUiState.fieldVersions));
  assert.deepEqual(restored.appearance, ui.appearance);
  assert.deepEqual((await send()).data, restored);
  const { timerAuthority, uiStateReceipts } = readJson("workspace.json");
  assert.deepEqual([timerAuthority.ownerId, timerAuthority.expiresAt, timerAuthority.controlAck,
    timerAuthority.commandClients, timerAuthority.controlReceipts, uiStateReceipts], [null, 0, [], undefined, undefined, undefined]);
  const disk = () => syncFiles.map(file => fs.readFileSync(path.join(dataRoot, file)));
  const before = disk();
  const checkpoint = { expectedWorkspaceEpoch, clientId, epoch: lease.epoch, expectedCursor: 1, nextCursor: 2, projectTime: {} };
  for (const [route, body] of [[uiStateRoute, ui], [timerCheckpointRoute, checkpoint], [timerControlRoute, control]]) {
    const denied = await send(body, route);
    assert.deepEqual([denied.status, denied.error.code, denied.committed, denied.data.workspaceEpoch],
      [409, "workspace_epoch_mismatch", false, restored.workspaceEpoch]);
  }
  assert.deepEqual(disk(), before);
  const next = (await send({ clientId }, timerLeaseRoute)).data;
  assert.deepEqual([next.nextExpectedSeq, next.stagedSeqs, next.controlAck], [1, [], []]);
  assert.notEqual(next.commandStreamEpoch, lease.commandStreamEpoch);
  assert.equal((await send({ ...control, expectedWorkspaceEpoch: next.workspaceEpoch, clientCommandSeq: 1 }, timerControlRoute)).error.code, "receipt_expired");
  assert.equal((await send({ ...ui, expectedWorkspaceEpoch: next.workspaceEpoch })).error.code, "receipt_expired");
});

test("restoring a non-empty same-epoch workspace backup automatically reissues its incarnation", async t => {
  const { dataRoot, restart, send, patch } = uiStateFixture(t);
  await restart();
  const { workspaceEpoch: expectedWorkspaceEpoch } = (await send()).data;
  const first = (await patch({ expectedWorkspaceEpoch, requestId: "first", appearance: { theme: "old" } })).data;
  const stateFile = path.join(dataRoot, "workspace.json");
  const backup = fs.readFileSync(stateFile, "utf8");
  const latest = (await patch({ expectedWorkspaceEpoch, appearance: { theme: "new" } })).data;
  assert.equal(latest.workspaceEpoch, first.workspaceEpoch);
  fs.writeFileSync(stateFile, backup);
  await restart();
  const rejected = await send({ expectedWorkspaceEpoch: latest.workspaceEpoch, requestId: "stale", appearance: { theme: "stale" } });
  assert.equal(rejected.error.code, "workspace_epoch_mismatch");
  assert.equal(fs.readFileSync(stateFile, "utf8"), backup, "mismatching POST must not persist even the migration");
  const restored = (await send()).data;
  assert.equal(restored.revision, 1);
  assert.notEqual(restored.workspaceEpoch, first.workspaceEpoch);
  assert.deepEqual(restored, rejected.data);
  assert.deepEqual(restored.appearance, first.appearance);
  assert.equal((await send({ expectedWorkspaceEpoch: restored.workspaceEpoch, requestId: "first", appearance: { theme: "replay" } })).error.code, "receipt_expired");
  await restart();
  assert.deepEqual((await send()).data, restored);
  for (const name of ["workspace.json", "workspace-sync.json", "ui-state.json"]) fs.unlinkSync(path.join(dataRoot, name));
  const cleared = (await send()).data;
  assert.equal(cleared.revision, 0);
  assert.notEqual(cleared.workspaceEpoch, restored.workspaceEpoch, "a full reset at the same path must reissue the epoch");
  fs.unlinkSync(stateFile);
  fs.unlinkSync(path.join(dataRoot, "workspace-sync.json"));
  const empty = (await send()).data;
  assert.notEqual(empty.workspaceEpoch, cleared.workspaceEpoch, "even successive empty workspaces have distinct epochs");
});

test("timer cursors reject jumps and checkpoint/control rollover preserves historical ledger and pause", async t => {
  const { dataRoot, restart, send, readJson } = uiStateFixture(t);
  await restart();
  const clientId = "writer";
  const initial = (await send({ clientId }, timerLeaseRoute)).data;
  const checkpoint = { clientId, epoch: initial.epoch, expectedCursor: 0, projectTime: {}, expectedWorkspaceEpoch: initial.workspaceEpoch,
    expectedProjectTimeCommitToken: initial.projectTimeCommitToken };
  const before = readJson("workspace.json");
  const rejected = await send({ ...checkpoint, nextCursor: Number.MAX_SAFE_INTEGER - 1 }, timerCheckpointRoute);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.error.code, "invalid_timer_cursor");
  assert.deepEqual(readJson("workspace.json"), before);
  const cursor = Number.MAX_SAFE_INTEGER - 1000;
  const ledger = { timer: { cursor, paused: true, sessionSeconds: 55 }, daily: { seconds: 77 }, projects: { p: { total: 157 } } };
  const file = path.join(dataRoot, "workspace.json");
  for (const method of [timerCheckpointRoute, timerControlRoute]) {
    fs.writeFileSync(file, JSON.stringify({ ...before, uiState: { ...before.uiState, projectTime: ledger },
      timerAuthority: { ...before.timerAuthority, cursor, paused: true, expiresAt: Date.now() + 5000 } }));
    const request = method === timerCheckpointRoute ? { ...checkpoint, expectedCursor: cursor, nextCursor: cursor + 1, paused: false } :
      { expectedWorkspaceEpoch: initial.workspaceEpoch, action: "pause", commandId: "boundary" };
    const rolled = await send(request, method);
    assert.equal(rolled.status, 200);
    assert.deepEqual([rolled.data.epoch, rolled.data.cursor, rolled.data.paused], [initial.epoch + 1, 0, true]);
    assert.deepEqual(rolled.data.projectTime, { ...ledger, timer: { ...ledger.timer, cursor: 0 } });
    assert.deepEqual(readJson("workspace.json").uiState.projectTime, rolled.data.projectTime);
    if (method === timerCheckpointRoute) assert.equal(rolled.data.cursorRotated, true);
    const fresh = await send({ ...checkpoint, epoch: rolled.data.epoch, nextCursor: 1,
      projectTime: rolled.data.projectTime, expectedProjectTimeCommitToken: rolled.data.projectTimeCommitToken }, timerCheckpointRoute);
    assert.equal(fresh.data.cursor, 1);
    // Re-seed only authority data, keeping the current freshness witness for this fault injection.
    before.syncCommit = readJson("workspace.json").syncCommit;
  }
});

test("no-op UI patches heal missing, corrupt and stale mirrors without touching workspace.json", async t => {
  const { dataRoot, restart, patch, readJson } = uiStateFixture(t);
  await restart();
  const body = { appearancePatch: { theme: "ice" } };
  await patch(body);
  const authority = readJson("workspace.json").uiState;
  const stateFile = path.join(dataRoot, "workspace.json"), mirror = path.join(dataRoot, "ui-state.json");
  fs.utimesSync(stateFile, new Date(0), new Date(0));
  const mtime = fs.statSync(stateFile).mtimeMs;
  for (const damage of [() => fs.unlinkSync(mirror), () => fs.writeFileSync(mirror, "bad json"),
    () => fs.writeFileSync(mirror, JSON.stringify(defaultUiState))]) {
    damage();
    assert.deepEqual(await patch(body, authority), uiStateOk(authority, ["appearance"]));
    assert.deepEqual(readJson("ui-state.json"), authority);
    assert.equal(fs.statSync(stateFile).mtimeMs, mtime);
  }
});

test("workspace locks remove only dead markers and never steal an old live lock", async t => {
  const { dataRoot, restart, send } = uiStateFixture(t);
  await restart();
  const lock = path.join(dataRoot, "workspace.json.lock");
  const initial = (await send()).data;
  const body = { expectedWorkspaceEpoch: initial.workspaceEpoch, appearancePatch: { theme: "ice" },
    baseVersions: initial.fieldVersions, baseCommitTokens: initial.fieldCommitTokens };
  const live = `${process.pid}-1111111111111111`, dead = "123456-2222222222222222";
  const kill = process.kill;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === 123456 && signal === 0) throw Object.assign(new Error("exited"), { code: "ESRCH" });
    return kill.call(process, pid, signal);
  });
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, live), "");
  fs.writeFileSync(path.join(lock, dead), "");
  fs.utimesSync(lock, new Date(0), new Date(0));
  const busy = await send(body);
  assert.equal(busy.status, 409);
  assert.equal(busy.committed, false);
  assert.equal(busy.error.code, "workspace_busy");
  assert.deepEqual(fs.readdirSync(lock), [live]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataRoot, "workspace.json"))).uiState, initial);
  fs.unlinkSync(path.join(lock, live));
  fs.writeFileSync(path.join(lock, dead), "");
  assert.equal((await send(body)).status, 200);
  assert.equal(fs.existsSync(lock), false);
});

test("workspace retries transient rename conflicts and does not mask commit or validation errors on unlock", async t => {
  const { dataRoot, restart, patch: post, readJson } = uiStateFixture(t);
  await restart();
  const file = path.join(dataRoot, "workspace.json");
  await post({ appearancePatch: { theme: "ice" } });
  const rename = fs.renameSync;
  let conflicts = 0, denied = 0, denyRename = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (!sameDirectoryEntry(to, file)) return rename(from, to);
    if (denyRename) { denied++; throw Object.assign(new Error("denied"), { code: "EACCES" }); }
    if (conflicts < 2) {
      assert.equal(readJson("workspace.json").uiState.revision, 1);
      throw Object.assign(new Error("sharing violation"), { code: ["EBUSY", "EPERM"][conflicts++] });
    }
    return rename(from, to);
  });
  const rmdir = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", directory => {
    if (sameDirectoryEntry(directory, file + ".lock")) throw Object.assign(new Error("blocked"), { code: "EACCES" });
    return rmdir(directory);
  });
  const warning = t.mock.method(console, "warn", () => {}), schedule = global.setTimeout, retries = [];
  t.mock.method(global, "setTimeout", (callback, ...args) => {
    if (callback.name !== "retryReleasedMarker") return schedule(callback, ...args);
    return { unref() { retries.push(callback); } };
  });
  function exhaustCleanup(previousWarnings) {
    for (let n = 0; n < 8; n++) {
      assert.equal(warning.mock.callCount(), previousWarnings);
      assert.equal(retries.length, 1);
      retries.shift()();
    }
    assert.equal(retries.length, 0);
    assert.equal(warning.mock.callCount(), previousWarnings + 1);
    assert.match(warning.mock.calls[previousWarnings].arguments[0], /directory cleanup retry budget exhausted/);
    assert.deepEqual(fs.readdirSync(file + ".lock"), []);
    rmdir(file + ".lock");
  }
  const receipt = await post({ appearancePatch: { theme: "rose" } });
  assert.equal(receipt.status, 200);
  assert.equal(conflicts, 2);
  assert.equal(readJson("workspace.json").uiState.appearance.theme, "rose");
  exhaustCleanup(0);
  const tooBigAfterMerge = await post({ appearancePatch: { more: "x".repeat(16360) } });
  assert.equal(tooBigAfterMerge.error.code, "invalid_ui_state");
  exhaustCleanup(1);
  denyRename = true;
  assert.equal((await post({ appearancePatch: { theme: "ice" } })).status, 500);
  assert.equal(denied, 1);
  assert.equal(readJson("workspace.json").uiState.revision, 2);
  exhaustCleanup(2);
});

test("transient workspace marker unlink and acquisition conflicts do not strand a live lock", async t => {
  const { dataRoot, restart, send, patch } = uiStateFixture(t);
  await restart();
  const lock = path.join(dataRoot, "workspace.json.lock"), { unlinkSync, mkdtempSync } = fs;
  await send();
  let conflicts = 0, acquire = 0;
  t.mock.method(fs, "unlinkSync", file => {
    if (conflicts < 8 && sameMarker(file, lock)) {
      throw Object.assign(new Error("shared marker"), { code: ++conflicts % 2 ? "EBUSY" : "EPERM" });
    }
    return unlinkSync(file);
  });
  t.mock.method(fs, "mkdtempSync", prefix => {
    if (acquire < 2 && sameDirectoryEntry(prefix, lock + "-")) {
      acquire++;
      throw Object.assign(new Error("shared directory"), { code: "EPERM" });
    }
    return mkdtempSync(prefix);
  });
  const warn = t.mock.method(console, "warn", () => {});
  assert.equal((await patch({ appearance: { theme: "ice" } })).data.revision, 1);
  assert.ok(fs.existsSync(lock), "commit should not wait for delayed marker cleanup");
  assert.equal((await patch({ appearance: { theme: "rose" } })).data.revision, 2);
  assert.deepEqual([conflicts, acquire], [8, 2]);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(fs.existsSync(lock), false);
});

function expectedReleaseReceipt(statSync, directory, marker, record, releasedAt, join = path.join) {
  const slot = statSync(directory, { bigint: true }), identity = statSync(join(directory, marker), { bigint: true });
  assert.ok(Number.isFinite(releasedAt));
  return { ...record, releasedAt, directoryId: `${slot.dev}:${slot.ino}`,
    markerIdentity: { dev: String(identity.dev), ino: String(identity.ino), birthtimeNs: String(identity.birthtimeNs) } };
}

test("released marker recovery verifies its token and cannot remove a live replacement", async t => {
  const parent = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "released-marker-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const lock = path.join(parent, "marker.lock");
  const release = tryMarkerLock(lock);
  const [marker] = fs.readdirSync(lock);
  const target = path.join(lock, marker);
  const { lockToken } = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(marker, `${process.pid}-${lockToken}`);
  const { unlinkSync } = fs;
  let denied = 0;
  const acl = t.mock.method(fs, "unlinkSync", file => {
    if (sameDirectoryEntry(file, target)) { denied++; throw Object.assign(new Error("ACL"), { code: "EACCES" }); }
    return unlinkSync(file);
  });
  release();
  assert.equal(denied, 3, "short synchronous retries leave a queued token if deletion is still denied");
  acl.mock.restore();
  // A record no longer containing our token is not safe to remove, even if it
  // carries the same PID and marker filename.
  fs.writeFileSync(target, JSON.stringify({ pid: process.pid, lockToken: "a-different-token" }));
  assert.equal(tryMarkerLock(lock), null);
  assert.ok(fs.existsSync(target));
  fs.unlinkSync(target); // The next acquisition also removes the orphaned receipt.
  const releaseNext = tryMarkerLock(lock);
  assert.ok(releaseNext);
  const [current] = fs.readdirSync(lock);
  assert.notEqual(current, marker);
  release(); // The old release must be idempotent as well.
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(fs.readdirSync(lock), [current]);
  releaseNext();
  assert.equal(fs.existsSync(lock), false);
});

for (const unlinkError of [undefined, "EACCES", "EIO"]) {
  const failOpen = !!unlinkError, moveParent = unlinkError === "EACCES" && process.platform === "linux";
  test(`published marker handoff ${failOpen ? `leaves a reclaimable receipt after rollback ${unlinkError}` : "keeps the parent anchored until the marker is open"}`, t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "marker-handoff-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const parent = path.join(root, "parent"), moved = path.join(root, "moved"), lock = path.join(parent, "marker.lock");
    fs.mkdirSync(parent);
    const { openSync, renameSync, unlinkSync } = fs;
    let published = false, checked = false, denials = 0;
    const publish = t.mock.method(fs, "renameSync", (from, to) => {
      renameSync(from, to);
      if (sameDirectoryEntry(to, lock)) published = true;
    });
    const openGuard = t.mock.method(fs, "openSync", (file, flags, ...args) => {
      if (checked || flags !== "r" || !sameMarker(file, lock)) return openSync(file, flags, ...args);
      assert.equal(published, true);
      assert.equal(fs.statSync(file).size > 0, true);
      const anchors = fs.readdirSync(parent).filter(name => name.startsWith(".aeloc-anchor-"));
      assert.equal(anchors.length, 1);
      const privateDir = path.join(parent, anchors[0]);
      assert.deepEqual(fs.readdirSync(privateDir), ["anchor"]);
      assert.equal(fs.statSync(path.join(privateDir, "anchor")).size, 0);
      if (process.platform !== "win32") assert.equal(fs.statSync(privateDir).mode & 0o777, 0o700);
      checked = true;
      if (process.platform === "win32") {
        execFileSync(process.execPath, ["-e", `
          const assert = require('node:assert/strict'), fs = require('node:fs');
          for (const directory of ${JSON.stringify([privateDir, parent])}) {
            assert.throws(() => fs.renameSync(directory, ${JSON.stringify(moved)}), { code: /^(?:EPERM|EACCES|EBUSY)$/ });
          }
        `], { windowsHide: true, timeout: 5000 });
      }
      if (moveParent) renameSync(parent, moved);
      else if (failOpen) throw Object.assign(new Error("marker path disappeared before open"), { code: "ENOENT" });
      return openSync(file, flags, ...args);
    });
    const actualParent = moveParent ? moved : parent;
    const actualLock = path.join(actualParent, path.basename(lock));
    const unlinkGuard = t.mock.method(fs, "unlinkSync", file => {
      if (failOpen && (unlinkError !== "EIO" || !denials) && sameMarker(file, actualLock)) {
        denials++;
        throw Object.assign(new Error("marker unlink failed"), { code: unlinkError });
      }
      return unlinkSync(file);
    });
    if (failOpen) {
      assert.throws(() => tryMarkerLock(lock), { code: moveParent ? "session_file_conflict" : "ENOENT" });
      assert.equal(denials, unlinkError === "EIO" ? 1 : 3);
      const entries = fs.readdirSync(actualLock);
      const marker = entries.find(name => name.startsWith(`${process.pid}-`) && !name.includes(".released-"));
      const receipt = entries.find(name => name.startsWith(`${marker}.released-`));
      assert.equal(entries.length, 2);
      const proof = name => JSON.parse(fs.readFileSync(path.join(actualLock, name), "utf8"));
      const issued = proof(receipt);
      assert.deepEqual(issued, expectedReleaseReceipt(fs.lstatSync, actualLock, marker, proof(marker), issued.releasedAt));
      assert.deepEqual(fs.readdirSync(actualParent), [path.basename(lock)]);
    } else {
      const release = tryMarkerLock(lock);
      assert.ok(release);
      try { assert.deepEqual(fs.readdirSync(parent), [path.basename(lock)], "the parent anchor is gone after handoff"); }
      finally { release(); }
    }
    assert.equal(checked, true);
    openGuard.mock.restore();
    unlinkGuard.mock.restore();
    publish.mock.restore();
    execFileSync(process.execPath, ["-e", `
      const assert = require('node:assert/strict');
      assert.notEqual(process.pid, ${process.pid});
      process.kill(${process.pid}, 0);
      const release = require(${JSON.stringify(require.resolve("./workspace.cjs"))}).tryMarkerLock(${JSON.stringify(actualLock)});
      assert.ok(release, 'foreign process must acquire the slot immediately');
      release();
    `], { windowsHide: true, timeout: 5000 });
    assert.deepEqual(fs.readdirSync(actualParent), []);
  });
}

for (const drift of [true, false]) {
  test(`direct marker acquisition ${drift ? "reports a parent change" : "preserves ENOENT with a stable parent"} at failed promotion`, t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "marker-promotion-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const parent = path.join(root, "parent"), other = path.join(root, "other"), alias = path.join(root, "alias");
    for (const directory of [parent, other]) fs.mkdirSync(directory);
    fs.symlinkSync(parent, alias, "junction");
    const lock = path.join(alias, "marker.lock"), { renameSync } = fs;
    const io = Object.assign(new Error("promotion interrupted"), { code: "ENOENT" });
    let failures = 0;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (!sameDirectoryEntry(to, path.join(parent, path.basename(lock)))) return renameSync(from, to);
      failures++;
      if (drift) {
        fs.rmSync(alias, { recursive: true });
        fs.symlinkSync(other, alias, "junction");
      }
      throw io;
    });
    assert.throws(() => tryMarkerLock(lock), error => drift ? error.code === "session_file_conflict" : error === io);
    assert.equal(failures, 1);
    assert.deepEqual([fs.readdirSync(parent), fs.readdirSync(other)], [[], []]);
  });
}

for (const scenario of ["moved", "replaced", "stable I/O error", "initially missing"]) {
  test(`direct marker parent resolution: ${scenario}`, t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "marker-parent-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const parent = path.join(root, "parent"), moved = parent + "-moved";
    if (scenario !== "initially missing") fs.mkdirSync(parent);
    const { lstatSync, realpathSync } = fs, native = realpathSync.native;
    const io = Object.assign(new Error("realpath I/O failed"), { code: "EIO" });
    let observed = 0, injected = 0;
    t.mock.method(fs, "lstatSync", (file, ...args) => {
      const stat = lstatSync(file, ...args);
      if (sameDirectoryEntry(file, parent)) observed++;
      return stat;
    });
    t.mock.method(realpathSync, "native", (file, ...args) => {
      if (sameDirectoryEntry(file, parent)) {
        injected++;
        assert.ok(observed > 0, "lstat verified the original parent before realpath");
        if (scenario === "stable I/O error") throw io;
        fs.renameSync(parent, moved);
        if (scenario === "replaced") fs.mkdirSync(parent);
      }
      return native(file, ...args);
    });
    const expected = scenario === "initially missing" ? "ENOENT" : "session_file_conflict";
    assert.throws(() => tryMarkerLock(path.join(parent, "marker.lock")),
      error => scenario === "stable I/O error" ? error === io : error.code === expected);
    assert.equal(injected, scenario === "initially missing" ? 0 : 1);
    for (const directory of [parent, moved]) if (fs.existsSync(directory)) assert.deepEqual(fs.readdirSync(directory), []);
  });
}

for (const scenario of ["removed", "replaced", "replaced with same target", "target vanished after stat",
  "stable dangling ENOENT", "stable dangling ENOTDIR", "stable stat EIO", "stable realpath EIO"]) {
  test(`direct marker junction parent resolution: ${scenario}`, t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "marker-junction-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const parent = path.join(root, "parent"), other = path.join(root, "other"), alias = path.join(root, "alias");
    const dangling = scenario.includes("dangling");
    for (const directory of [parent, other]) fs.mkdirSync(directory);
    fs.symlinkSync(dangling ? path.join(root, "not-created") : parent, alias, "junction");
    const { lstatSync, statSync, realpathSync } = fs, native = realpathSync.native;
    const io = Object.assign(new Error("target I/O failed"), { code: "EIO" });
    let observations = 0, injected = 0;
    t.mock.method(fs, "lstatSync", (file, ...args) => {
      const stat = lstatSync(file, ...args);
      if (file === alias && ++observations === 1) {
        assert.equal(args[0]?.bigint, true);
        assert.equal(stat.isSymbolicLink(), true);
        if (scenario === "removed" || scenario.startsWith("replaced")) {
          fs.renameSync(alias, alias + "-old"); // Keep the old inode alive while replacing the link.
          if (scenario.startsWith("replaced")) fs.symlinkSync(scenario.endsWith("same target") ? parent : other, alias, "junction");
          injected++;
        }
      }
      return stat;
    });
    t.mock.method(fs, "statSync", (file, ...args) => {
      if (file === alias && scenario === "stable stat EIO") { assert.ok(observations); injected++; throw io; }
      if (file === alias && scenario === "stable dangling ENOTDIR") {
        injected++;
        throw Object.assign(new Error("target's ancestor is not a directory"), { code: "ENOTDIR" });
      }
      return statSync(file, ...args);
    });
    t.mock.method(realpathSync, "native", (file, ...args) => {
      if (file === alias && scenario === "stable realpath EIO") { assert.ok(observations); injected++; throw io; }
      if (file === alias && scenario === "target vanished after stat") { fs.renameSync(parent, parent + "-moved"); injected++; }
      return native(file, ...args);
    });
    assert.throws(() => tryMarkerLock(path.join(alias, "marker.lock")),
      error => dangling ? error.code === scenario.split(" ").at(-1) : scenario.startsWith("stable") ? error === io : error.code === "session_file_conflict");
    assert.equal(injected, scenario === "stable dangling ENOENT" ? 0 : 1);
    if (scenario.startsWith("stable")) assert.equal(observations, 2);
    assert.deepEqual([fs.readdirSync(fs.existsSync(parent) ? parent : parent + "-moved"), fs.readdirSync(other)], [[], []]);
  });
}

for (const [reason, sharedFailures] of [["anchor", 1], ["anchor", 3], ["staging", 3]]) {
  test(`${reason} cleanup recovers ${sharedFailures} sharing conflicts without blocking the lock handoff`, t => {
    const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "marker-cleanup-")));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const lock = path.join(parent, "marker.lock"), { unlinkSync, renameSync } = fs;
    const schedule = global.setTimeout, queued = [];
    let conflicts = 0;
    t.mock.method(global, "setTimeout", (callback, ...args) => {
      if (callback.name !== "retryAnchoredCleanup") return schedule(callback, ...args);
      const timer = { callback, referenced: true, unref() { this.referenced = false; } };
      queued.push(timer);
      return timer;
    });
    t.mock.method(fs, "unlinkSync", file => {
      const candidate = reason === "anchor" ? isAnchorFile(file, parent) :
        /^[1-9]\d*-[a-f0-9]{16}$/.test(path.basename(file)) &&
        sameDirectoryEntry(fs.realpathSync.native(path.dirname(file)), lock + "-", (name, prefix) => name.startsWith(prefix));
      if (candidate && conflicts < sharedFailures) {
        conflicts++;
        throw Object.assign(new Error("temporary sharing conflict"), { code: "EBUSY" });
      }
      return unlinkSync(file);
    });
    if (reason === "anchor") {
      const unlock = tryMarkerLock(lock);
      assert.ok(unlock);
      try {
        const entries = fs.readdirSync(parent);
        assert.ok(entries.includes(path.basename(lock)));
        assert.equal(entries.length, sharedFailures === 1 ? 1 : 2);
      } finally { unlock(); }
    } else {
      const io = Object.assign(new Error("promotion I/O failed"), { code: "EIO" });
      t.mock.method(fs, "renameSync", (from, to) => {
        if (sameDirectoryEntry(to, lock)) throw io;
        return renameSync(from, to);
      });
      assert.throws(() => tryMarkerLock(lock), error => error === io);
      assert.match(fs.readdirSync(parent).join(), /^marker\.lock-[^,]+$/);
    }
    assert.equal(conflicts, sharedFailures);
    if (sharedFailures === 3) {
      assert.equal(queued.length, 1);
      const { callback, referenced } = queued.shift();
      assert.equal(referenced, false);
      callback();
    }
    assert.deepEqual(queued, []);
    assert.deepEqual(fs.readdirSync(parent), []);
  });
}

for (const handle of ["anchor", ...(process.platform === "linux" ? ["directory"] : []), "marker verification"]) {
  test(`${handle} failure does not strand a published marker or its handle`, t => {
    const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "marker-close-")));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const lock = path.join(parent, "marker.lock"), { openSync, closeSync, fstatSync } = fs;
    const io = Object.assign(new Error("injected handle I/O failure"), { code: "EIO" });
    let failingFd, markerFd, injected = 0, markerClosed = false;
    t.mock.method(fs, "openSync", (file, flags, ...args) => {
      const fd = openSync(file, flags, ...args);
      if ((handle === "anchor" && flags === "wx" && isAnchorFile(file, parent)) ||
          (handle === "directory" && typeof flags === "number" && sameDirectoryEntry(file, parent))) failingFd = fd;
      if (flags === "r" && sameMarker(file, lock)) markerFd = fd;
      return fd;
    });
    t.mock.method(fs, "closeSync", fd => {
      closeSync(fd);
      if (fd === markerFd) markerClosed = true;
      if (fd === failingFd) { injected++; throw io; }
    });
    t.mock.method(fs, "fstatSync", (fd, ...args) => {
      if (handle === "marker verification" && fd === markerFd) { injected++; throw io; }
      return fstatSync(fd, ...args);
    });
    const warn = t.mock.method(console, "warn", () => {});
    if (handle === "marker verification") {
      assert.throws(() => tryMarkerLock(lock), error => error === io);
      assert.equal(warn.mock.callCount(), 0);
    } else {
      const unlock = tryMarkerLock(lock);
      assert.equal(typeof unlock, "function");
      assert.equal(markerClosed, false);
      assert.equal(warn.mock.callCount(), 1);
      unlock();
    }
    assert.equal(injected, 1);
    assert.equal(markerClosed, true);
    assert.deepEqual(fs.readdirSync(parent), []);
  });
}

test("parent anchor with failed fstat is closed but not blindly unlinked", t => {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "unknown-anchor-")));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const { openSync, closeSync, fstatSync } = fs;
  const io = Object.assign(new Error("cannot obtain anchor stat"), { code: "EIO" });
  let anchorFd, anchorFile, closed = false;
  t.mock.method(fs, "openSync", (file, flags, ...args) => {
    const fd = openSync(file, flags, ...args);
    if (flags === "wx" && isAnchorFile(file, parent)) {
      anchorFd = fd;
      anchorFile = path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
    }
    return fd;
  });
  t.mock.method(fs, "fstatSync", (fd, ...args) => {
    if (fd === anchorFd) throw io;
    return fstatSync(fd, ...args);
  });
  t.mock.method(fs, "closeSync", fd => {
    closeSync(fd);
    if (fd === anchorFd) closed = true;
  });
  const warn = t.mock.method(console, "warn", () => {});
  assert.throws(() => tryMarkerLock(path.join(parent, "marker.lock")), error => error === io);
  assert.equal(closed, true);
  assert.deepEqual(fs.readdirSync(parent), [path.basename(path.dirname(anchorFile))]);
  assert.equal(fs.statSync(anchorFile).size, 0);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /anchor identity unavailable/);
});

for (const failures of [1, 3]) {
  test(`parent anchor directory identity tolerates ${failures} short EBUSY failures without blind cleanup`, t => {
    const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "anchor-dir-id-")));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const lock = path.join(parent, "marker.lock");
    const { openSync, fstatSync, lstatSync, closeSync, unlinkSync } = fs;
    const busy = Object.assign(new Error("parent identity busy"), { code: "EBUSY" });
    let directoryFd, anchorFd, anchorName, verified = false, denials = 0, removed = 0;
    const closed = new Set();
    t.mock.method(fs, "openSync", (file, flags, ...args) => {
      const fd = openSync(file, flags, ...args);
      if (typeof flags === "number" && sameDirectoryEntry(file, parent)) directoryFd = fd;
      if (flags === "wx" && isAnchorFile(file, parent)) {
        anchorFd = fd;
        anchorName = path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
      }
      return fd;
    });
    function failParentStat() {
      if (verified && denials < failures) { denials++; throw busy; }
    }
    t.mock.method(fs, "fstatSync", (fd, ...args) => {
      if (fd === directoryFd) failParentStat();
      const stat = fstatSync(fd, ...args);
      if (fd === anchorFd) verified = stat.isFile() && !!stat.ino;
      return stat;
    });
    t.mock.method(fs, "lstatSync", (file, ...args) => {
      if (directoryFd === undefined && sameDirectoryEntry(file, parent)) failParentStat();
      return lstatSync(file, ...args);
    });
    t.mock.method(fs, "closeSync", fd => { closed.add(fd); closeSync(fd); });
    t.mock.method(fs, "unlinkSync", file => {
      if (anchorName && sameDirectoryEntry(file, anchorName)) removed++;
      return unlinkSync(file);
    });
    if (failures === 1) {
      const release = tryMarkerLock(lock);
      assert.ok(release);
      release();
      assert.deepEqual(fs.readdirSync(parent), []);
    } else {
      assert.throws(() => tryMarkerLock(lock), error => error === busy);
      assert.deepEqual(fs.readdirSync(parent), [], "the independently verified stage still permits cleanup");
    }
    assert.ok(verified && closed.has(anchorFd));
    if (directoryFd !== undefined) assert.ok(closed.has(directoryFd));
    assert.deepEqual([denials, removed], [failures, 1]);
  });
}

for (const change of ["new birth time", "nonzero content", "unknown birth time"]) {
  test(`deferred anchor cleanup keeps an unverified generation: ${change}`, t => {
    const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "anchor-generation-")));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const lock = path.join(parent, "marker.lock"), { unlinkSync, lstatSync } = fs;
    const schedule = global.setTimeout, timers = [];
    let file, identity, denied = 0, observed = 0;
    t.mock.method(global, "setTimeout", (callback, ...args) => {
      if (callback.name !== "retryAnchoredCleanup") return schedule(callback, ...args);
      const timer = { callback, unref() { this.unreferenced = true; } };
      timers.push(timer);
      return timer;
    });
    t.mock.method(fs, "unlinkSync", candidate => {
      if (!isAnchorFile(candidate, parent)) return unlinkSync(candidate);
      assert.ok(denied++ < 3, "never unlink the replacement generation");
      file = path.join(fs.realpathSync.native(path.dirname(candidate)), "anchor");
      identity = lstatSync(file, { bigint: true });
      throw Object.assign(new Error("anchor sharing conflict"), { code: "EBUSY" });
    });
    const release = tryMarkerLock(lock);
    assert.ok(release);
    release();
    assert.equal(denied, 3);
    const replacement = change === "nonzero content" ? "new owner" : "";
    if (change !== "unknown birth time") {
      unlinkSync(file);
      fs.writeFileSync(file, replacement);
    }
    t.mock.method(fs, "lstatSync", (candidate, options) => {
      const stat = lstatSync(candidate, options);
      if (options?.bigint && isAnchorFile(candidate, parent)) {
        observed++;
        if (change === "unknown birth time") {
          assert.equal(stat.ino, identity.ino, "the same empty file is present but its birth time is unavailable");
          stat.birthtimeNs = 0n;
        } else if (process.platform !== "linux") Object.assign(stat, { ino: identity.ino, dev: identity.dev,
          birthtimeNs: identity.birthtimeNs + BigInt(change === "new birth time") });
        else assert.notEqual(stat.ino, identity.ino, "the open anchor handle prevents real inode reuse");
      }
      return stat;
    });
    assert.equal(timers.length, 1);
    const { callback, unreferenced } = timers.shift();
    const warn = t.mock.method(console, "warn", () => {});
    assert.equal(unreferenced, true);
    callback();
    assert.ok(observed > 0);
    assert.deepEqual(timers, []);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /anchor identity unavailable/);
    assert.equal(fs.readFileSync(file, "utf8"), replacement);
  });
}

function virtualLockDisk({ linux = false } = {}) {
  // Model case preservation, plus Linux directory descriptors when requested.
  const ioPath = linux ? path.posix : path;
  const root = ioPath.resolve(linux ? "/virtual-lock-volume" : "virtual-lock-volume"), entries = new Map(), timers = [];
  let stages = 0, nextInode = 0, nextFd = 0, deniedMarker, denyReceipt = false, unlinkDenials = 0;
  const anchors = new Map();
  const receiptUnlinkDenials = new Set();
  function fail(code) { throw Object.assign(new Error(code), { code }); }
  function key(file) {
    const proc = linux && /^\/proc\/self\/fd\/(\d+)(?:\/(.*))?$/.exec(file);
    if (proc) file = ioPath.join(anchors.get(Number(proc[1]))?.file ?? fail("EBADF"), proc[2] ?? "");
    return ioPath.resolve(file).toLowerCase();
  }
  function entry(file) { return entries.get(key(file)) ?? fail("ENOENT"); }
  function put(file, data, directory = false) {
    const name = file === root ? root : ioPath.join(entry(ioPath.dirname(file)).file, ioPath.basename(file));
    entries.set(key(file), { file: name, data, directory, ino: ++nextInode });
  }
  const stat = row => ({ dev: 1n, ino: BigInt(row.ino), birthtimeNs: BigInt(row.ino), size: BigInt(row.data?.length ?? 0),
    nlink: BigInt(entries.get(key(row.file)) === row), isDirectory: () => row.directory,
    isFile: () => !row.directory, isSymbolicLink: () => false });
  function children(directory) {
    entry(directory);
    return [...entries.values()].filter(row => key(ioPath.dirname(row.file)) === key(directory));
  }
  put(root, undefined, true);
  const disk = {
    mkdtempSync(prefix) { const file = prefix + ++stages; put(file, undefined, true); return file; },
    writeFileSync(file, data) {
      if (typeof file === "number") { anchors.get(file).data = data; return; }
      if (denyReceipt && file.includes(".released-")) fail("EACCES");
      put(file, data);
    },
    readFileSync(file) { return entry(file).data; },
    renameSync(from, to) {
      if (entries.has(key(to))) fail("EEXIST");
      const old = entry(from).file, target = ioPath.join(entry(ioPath.dirname(to)).file, ioPath.basename(to));
      const moving = [...entries.values()].filter(row => row.file === old || row.file.startsWith(old + ioPath.sep));
      for (const row of moving) {
        entries.delete(key(row.file));
        row.file = target + row.file.slice(old.length);
        entries.set(key(row.file), row);
      }
    },
    constants: fs.constants,
    existsSync: file => (linux && file === "/proc/self/fd") || entries.has(key(file)),
    readlinkSync: file => anchors.get(Number(ioPath.basename(file)))?.file ?? fail("EBADF"),
    openSync(file, mode) {
      if (mode === "wx") {
        if (entries.has(key(file))) fail("EEXIST");
        put(file, "");
      } else assert.ok(mode === "r" || (linux && typeof mode === "number"));
      const row = entry(file), fd = ++nextFd;
      assert.equal(row.directory, typeof mode === "number");
      anchors.set(fd, row);
      return fd;
    },
    closeSync(fd) { assert.equal(anchors.delete(fd), true); },
    statSync: file => stat(entry(file)),
    lstatSync: file => stat(entry(file)),
    fstatSync: fd => stat(anchors.get(fd)),
    realpathSync: { native: file => entry(file).file },
    readdirSync: directory => children(directory).map(({ file }) => ioPath.basename(file)),
    unlinkSync(file) {
      if (key(file) === deniedMarker) { unlinkDenials++; fail("EACCES"); }
      if (receiptUnlinkDenials.delete(key(file))) fail("EBUSY");
      if (!entries.delete(key(file))) fail("ENOENT");
    },
    rmdirSync(directory) {
      if (children(directory).length) fail("ENOTEMPTY");
      entries.delete(key(directory));
    },
  };
  const source = require.resolve("./workspace.cjs"), localRequire = createRequire(source);
  function observe(pid) {
    const module = { exports: {} };
    const indexes = vm.runInNewContext(`${fs.readFileSync(source, "utf8")}\n({ pending: pendingStaleLockTokens, byDirectoryId: pendingStaleLockTokensByDirectoryId });`, { module, console,
      require: name => name === "fs" ? disk : name === "path" ? ioPath : localRequire(name),
      process: { platform: linux ? "linux" : process.platform, pid, kill: (owner, signal) => {
        assert.ok([201, 202].includes(owner) && signal === 0, "both virtual renderers stay alive");
      } },
      setTimeout(callback) {
        const timer = { callback, referenced: true, unref() { this.referenced = false; } };
        timers.push(timer);
        return timer;
      },
    }, { filename: source });
    return { ...indexes, ...module.exports, acquire: module.exports.tryMarkerLock };
  }
  return { root, disk, timers, observe, renderer: pid => observe(pid).acquire,
    get openHandles() { return anchors.size; }, get unlinkDenials() { return unlinkDenials; },
    denyReceiptUnlinkOnce(file) { receiptUnlinkDenials.add(key(file)); }, deny(marker, receipt) {
    deniedMarker = marker && key(marker);
    denyReceipt = receipt;
  } };
}

for (const linux of [false, true]) {
  test(`zero creation time preserves scrubbed staging and anchor files (${linux ? "pinned" : "unpinned"})`, t => {
    const fixture = virtualLockDisk({ linux }), { root, disk, timers } = fixture;
    const { openParentAnchor, cleanupPrivateFile } = fixture.observe(201);
    const { openSync, fstatSync, unlinkSync } = disk, unknownBirthtime = new Set();
    const warn = t.mock.method(console, "warn", () => {});
    let unlinks = 0;
    disk.openSync = (file, mode) => {
      const fd = openSync(file, mode);
      if (mode === "wx") unknownBirthtime.add(fd);
      return fd;
    };
    disk.fstatSync = fd => {
      const stat = fstatSync(fd);
      if (unknownBirthtime.has(fd)) stat.birthtimeNs = 0n;
      return stat;
    };
    disk.unlinkSync = file => { unlinks++; return unlinkSync(file); };
    const anchor = openParentAnchor(root, ".aeloc-stage-");
    assert.equal(anchor.stage.pinned, linux);
    const directory = disk.realpathSync.native(anchor.stage.root);
    const file = `${directory}/payload.tmp`, fd = disk.openSync(file, "wx");
    disk.writeFileSync(fd, "session token");
    const identity = disk.fstatSync(fd);
    assert.equal(identity.birthtimeNs, 0n);
    let closed = false;
    cleanupPrivateFile(anchor.stage, "payload.tmp", identity, "session staging", {
      prepare: () => disk.writeFileSync(fd, ""),
      close() { if (!closed) disk.closeSync(fd); closed = true; },
    });
    anchor.close();
    assert.deepEqual([unlinks, timers.length, fixture.openHandles, closed], [0, 0, 0, true]);
    assert.deepEqual(disk.readdirSync(directory).sort(), ["anchor", "payload.tmp"]);
    assert.equal(disk.readFileSync(file), "");
    assert.equal(disk.readFileSync(`${directory}/anchor`), "");
    assert.deepEqual(warn.mock.calls.map(call => call.arguments[0].match(/AeLocalizer (.+) identity unavailable/)?.[1]),
      ["session staging", "parent anchor"]);
  });
}

test("published rollback keeps the Linux slot handle when resolution returns an already moved path", t => {
  // Exercise the Linux /proc semantics deterministically on Windows too.
  const fixture = virtualLockDisk({ linux: true }), { root, disk, timers } = fixture;
  const acquire = fixture.renderer(201), parent = disk.mkdtempSync(root + "/parent-");
  const lock = parent + "/marker.lock", moved = parent + "-moved", movedAgain = parent + "-again", final = parent + "-final";
  const { openSync, unlinkSync, readlinkSync } = disk;
  const hasSlotHandle = file => /^\/proc\/self\/fd\/\d+\/201-[\da-f]{16}$/.test(file);
  const error = code => Object.assign(new Error(code), { code });
  let rolledBack, unlinks = 0, stalePath, reread = 0;
  disk.openSync = (file, mode) => {
    if (mode === "r" && file.startsWith(lock + "/")) {
      rolledBack = path.posix.basename(file);
      disk.renameSync(parent, moved);
      throw error("ENOENT");
    }
    return openSync(file, mode);
  };
  disk.unlinkSync = file => {
    if (path.posix.basename(file) === rolledBack) {
      assert.ok(hasSlotHandle(file), "rollback must never unlink a marker using a resolved pathname");
      if (++unlinks === 1) {
        disk.renameSync(moved, movedAgain);
        throw error("EIO"); // The first rollback must leave a durable release proof.
      }
    }
    return unlinkSync(file);
  };
  disk.readlinkSync = file => {
    const resolved = readlinkSync(file);
    if (resolved === movedAgain + "/marker.lock") {
      stalePath = resolved;
      disk.renameSync(movedAgain, final);
    } else if (resolved === final + "/marker.lock") reread++;
    return resolved;
  };
  assert.throws(() => acquire(lock), { code: "session_file_conflict" });
  const slot = movedAgain + "/marker.lock", [marker, receipt] = disk.readdirSync(slot).sort();
  const proof = JSON.parse(disk.readFileSync(`${slot}/${receipt}`));
  assert.equal(marker, rolledBack);
  assert.deepEqual(proof, expectedReleaseReceipt(disk.lstatSync, slot, marker,
    JSON.parse(disk.readFileSync(`${slot}/${marker}`)), proof.releasedAt, path.posix.join));
  assert.deepEqual(disk.readdirSync(movedAgain), ["marker.lock"], "the private anchor did not leave residue");
  assert.equal(fixture.openHandles, 1, "the retry retains only the published slot handle");
  assert.equal(timers.length, 1);
  const { callback, referenced } = timers.shift();
  assert.equal(referenced, false);
  callback();
  assert.equal(stalePath, slot);
  assert.equal(reread, 1, "ENOENT at the resolved spelling did not invalidate the open slot");
  assert.equal(unlinks, 2);
  assert.deepEqual(disk.readdirSync(final), []);
  assert.deepEqual(timers, []);
  assert.equal(fixture.openHandles, 0);
});

test("moved published rollback warns after exhausting retries without a receipt and reclaims by slot identity", t => {
  const fixture = virtualLockDisk({ linux: true }), { root, disk, timers } = fixture;
  const { acquire, pending, byDirectoryId } = fixture.observe(201);
  const parent = disk.mkdtempSync(root + "/parent-"), lock = parent + "/marker.lock", moved = parent + "-moved";
  const { openSync, unlinkSync, writeFileSync } = disk;
  const error = code => Object.assign(new Error(code), { code });
  const warn = t.mock.method(console, "warn", () => {});
  let marker, denied = true, unlinks = 0, receiptWrites = 0;
  disk.openSync = (file, mode) => {
    if (!marker && mode === "r" && file.startsWith(lock + "/")) {
      marker = path.posix.basename(file);
      disk.renameSync(parent, moved);
      throw error("ENOENT");
    }
    return openSync(file, mode);
  };
  disk.unlinkSync = file => {
    if (denied && file.endsWith("/" + marker)) { unlinks++; throw error("EACCES"); }
    return unlinkSync(file);
  };
  disk.writeFileSync = (file, data) => {
    if (denied && typeof file === "string" && file.includes(`/${marker}.released-`)) { receiptWrites++; throw error("EIO"); }
    return writeFileSync(file, data);
  };
  assert.throws(() => acquire(lock), { code: "session_file_conflict" });
  const movedLock = moved + "/marker.lock", { dev, ino } = disk.lstatSync(movedLock);
  assert.equal(pending.get(lock).get(marker), byDirectoryId.get(`${dev}:${ino}`).get(marker));
  for (let n = 0; n < 8; n++) {
    assert.equal(timers.length, 1);
    const { callback, referenced } = timers.shift();
    assert.equal(referenced, false);
    assert.equal(warn.mock.callCount(), 0);
    callback();
  }
  assert.deepEqual([timers.length, fixture.openHandles, unlinks, receiptWrites], [0, 0, 11, 9]);
  assert.deepEqual(disk.readdirSync(movedLock), [marker]);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /budget exhausted; marker removal unconfirmed; no on-disk release receipt confirmed/);
  assert.deepEqual([pending.size, byDirectoryId.size], [1, 1]);
  denied = false;
  const decoy = disk.mkdtempSync(root + "/replacement-");
  writeFileSync(decoy + "/" + marker, disk.readFileSync(movedLock + "/" + marker));
  assert.equal(acquire(decoy), null, "identical marker contents do not authorize cleanup in a different slot");
  assert.deepEqual(disk.readdirSync(decoy), [marker]);
  const next = acquire(movedLock);
  assert.ok(next, "the original slot is reclaimable at its new spelling without a disk receipt");
  assert.notEqual(disk.readdirSync(movedLock)[0], marker);
  assert.deepEqual([pending.size, byDirectoryId.size], [0, 0]);
  next();
  assert.throws(() => disk.lstatSync(movedLock), { code: "ENOENT" });
  assert.equal(fixture.openHandles, 0);
});

for (const exhaust of [false, true]) {
  test(`empty moved slot cleanup ${exhaust ? "warns and closes on the shared retry limit" : "succeeds on the fourth resolution without touching the marker again"}`, t => {
    const fixture = virtualLockDisk({ linux: true }), { root, disk, timers } = fixture;
    const { acquire, pending, byDirectoryId } = fixture.observe(201);
    const lock = root + "/marker.lock", decoys = [];
    const { openSync, unlinkSync, readFileSync, readlinkSync } = disk;
    const warn = t.mock.method(console, "warn", () => {});
    const error = code => Object.assign(new Error(code), { code });
    let marker, resolutions = 0, unlinks = 0, reads = 0, current = root + "/moved";
    disk.openSync = (file, mode) => {
      if (mode === "r" && file.startsWith(lock + "/")) {
        marker = path.posix.basename(file);
        disk.renameSync(lock, current);
        throw error("ENOENT");
      }
      return openSync(file, mode);
    };
    disk.unlinkSync = file => {
      if (file.endsWith("/" + marker) && ++unlinks === 1) throw error("EIO");
      return unlinkSync(file);
    };
    disk.readFileSync = file => {
      if (file.endsWith("/" + marker)) reads++;
      return readFileSync(file);
    };
    disk.readlinkSync = file => {
      const candidate = readlinkSync(file);
      if (candidate !== current) return candidate;
      if (++resolutions <= 3 || exhaust) {
        current = root + "/moved-" + resolutions;
        disk.renameSync(candidate, current);
        disk.renameSync(disk.mkdtempSync(root + "/replacement-"), candidate);
        decoys.push(candidate);
      }
      return candidate;
    };
    assert.throws(() => acquire(lock), { code: "ENOENT" });
    assert.equal(fixture.openHandles, 1);
    let readsAfterRemoval;
    for (let n = 0; n < (exhaust ? 8 : 2); n++) {
      assert.equal(timers.length, 1);
      const { callback, referenced } = timers.shift();
      assert.equal(referenced, false);
      callback();
      if (n === 0) {
        readsAfterRemoval = reads;
        assert.equal(resolutions, 3);
        assert.deepEqual(disk.readdirSync(current), [], "only the empty slot remains after marker and receipt cleanup");
        assert.equal(fixture.openHandles, 1, "the still-valid directory handle is retained");
        assert.deepEqual([pending.size, byDirectoryId.size], [0, 0]);
      }
      assert.equal(reads, readsAfterRemoval, "directory retries never read marker contents again");
      assert.equal(unlinks, 2, "marker was deleted only once after the initial failure");
    }
    assert.deepEqual([resolutions, timers.length, fixture.openHandles], [exhaust ? 24 : 4, 0, 0]);
    for (const decoy of decoys) assert.deepEqual(disk.readdirSync(decoy), [], "never remove a replacement at a stale spelling");
    assert.equal(warn.mock.callCount(), Number(exhaust));
    if (exhaust) {
      assert.match(warn.mock.calls[0].arguments[0], /directory cleanup retry budget exhausted; empty directory removal unconfirmed/);
      assert.deepEqual(disk.readdirSync(current), []);
    } else assert.throws(() => disk.lstatSync(current), { code: "ENOENT" });
  });
}

for (const fault of ["readlink EIO", "rmdir EBUSY (pinned)", "rmdir EBUSY (unpinned)",
  "identity unavailable (pinned)", "identity unavailable (unpinned)", "persistent rmdir EACCES (unpinned)"]) {
  test(`empty slot cleanup handles ${fault} on the original release budget`, t => {
    const linux = fault.startsWith("readlink") || fault.endsWith("(pinned)"), fixture = virtualLockDisk({ linux });
    const { root, disk, timers } = fixture, { acquire, pending, byDirectoryId } = fixture.observe(201);
    const ioPath = linux ? path.posix : path, lock = ioPath.join(root, "marker.lock"), moved = lock + "-moved";
    const release = acquire(lock);
    assert.ok(release);
    const [marker] = disk.readdirSync(lock), markerPath = ioPath.join(lock, marker);
    const originalIdentity = disk.lstatSync(lock), { fstatSync, readlinkSync, rmdirSync, unlinkSync, readFileSync } = disk;
    const warn = t.mock.method(console, "warn", () => {});
    const fail = code => { throw Object.assign(new Error(code), { code }); };
    let unlinked = false, unlinks = 0, failures = 0, lostIdentity = false;
    disk.unlinkSync = file => {
      if (ioPath.basename(file) !== marker) return unlinkSync(file);
      assert.equal(unlinked, false, "never unlink the marker again during directory cleanup");
      if (++unlinks === 1) fail("EIO"); // Queue one timer before marker removal, so the directory shares its budget.
      unlinkSync(file);
      unlinked = true;
    };
    disk.readFileSync = file => {
      if (ioPath.basename(file) === marker) assert.equal(unlinked, false, "directory retries must not read the marker");
      return readFileSync(file);
    };
    if (fault.startsWith("readlink")) {
      disk.renameSync(lock, moved);
      disk.readlinkSync = file => {
        const actual = readlinkSync(file);
        if (actual === moved && failures++ === 0) fail("EIO");
        return actual;
      };
    } else if (fault.startsWith("identity") && linux) {
      disk.fstatSync = fd => {
        const stat = fstatSync(fd);
        if (lostIdentity && stat.ino === originalIdentity.ino) stat.ino = 0n;
        return stat;
      };
    }
    if (!fault.startsWith("readlink")) disk.rmdirSync = directory => {
      if (directory !== lock) return rmdirSync(directory);
      assert.equal(lostIdentity, false, "never remove a directory whose identity cannot be verified");
      if (failures++ === 0 || fault.startsWith("persistent")) fail(fault.startsWith("persistent") ? "EACCES" : "EBUSY");
      return rmdirSync(directory);
    };
    release();
    const runRetry = () => {
      assert.equal(timers.length, 1);
      const { callback, referenced } = timers.shift();
      assert.equal(referenced, false);
      callback();
    };
    runRetry();
    assert.equal(unlinked, true);
    assert.equal(failures, 1);
    assert.deepEqual([pending.size, byDirectoryId.size, fixture.openHandles], [0, 0, Number(linux)]);
    assert.deepEqual(disk.readdirSync(fault.startsWith("readlink") ? moved : lock), []);
    assert.equal(warn.mock.callCount(), 0);
    if (fault.startsWith("identity")) {
      lostIdentity = true;
      if (!linux) {
        disk.renameSync(lock, moved);
        disk.renameSync(disk.mkdtempSync(ioPath.join(root, "replacement-")), lock);
      }
    }
    runRetry();
    if (fault.startsWith("persistent")) {
      for (let n = 2; n < 8; n++) runRetry();
      assert.equal(failures, 8, "empty slot retries must not start a fresh budget");
      assert.deepEqual(disk.readdirSync(lock), []);
      assert.equal(warn.mock.callCount(), 1);
      assert.match(warn.mock.calls[0].arguments[0], /directory cleanup retry budget exhausted/);
    } else if (lostIdentity) {
      assert.deepEqual(disk.readdirSync(lock), []);
      if (!linux) assert.equal(disk.lstatSync(moved).ino, originalIdentity.ino);
      assert.equal(warn.mock.callCount(), 1);
      assert.match(warn.mock.calls[0].arguments[0], /directory identity unavailable/);
    } else {
      assert.throws(() => disk.lstatSync(fault.startsWith("readlink") ? moved : lock), { code: "ENOENT" });
      assert.equal(warn.mock.callCount(), 0);
    }
    assert.equal(disk.existsSync(markerPath), false);
    assert.deepEqual([unlinks, timers.length, fixture.openHandles], [2, 0, 0]);
  });
}

for (const crossProcess of [true, false]) {
  test(`spent marker retries heal immediately via ${crossProcess ? "a live foreign PID's receipt" : "physical identity without a receipt"}`, t => {
    const fixture = virtualLockDisk(), { disk, root, timers } = fixture;
    const acquire = fixture.renderer(201), reconnect = crossProcess ? fixture.renderer(202) : acquire;
    const lock = path.join(root, "MixedCase.lock"), alias = path.join(root, "mixedcase.LOCK");
    const release = acquire(lock);
    assert.ok(release);
    const [marker] = disk.readdirSync(lock), markerPath = path.join(lock, marker);
    const { pid, lockToken } = JSON.parse(disk.readFileSync(markerPath));
    const receipt = `${markerPath}.released-${crypto.createHash("sha256").update(lockToken).digest("hex").slice(0, 16)}`;
    assert.equal(reconnect(alias), null, "a live active marker must not be stolen");
    fixture.deny(markerPath, true);
    const exhausted = t.mock.method(console, "warn", () => {});
    release();
    assert.throws(() => disk.readFileSync(receipt), { code: "ENOENT" });
    for (let n = 0; n < 8; n++) {
      if (crossProcess && n === 3) fixture.deny(markerPath, false); // Receipt becomes writable before the marker is deletable.
      assert.equal(timers.length, 1);
      const { callback, referenced } = timers.shift();
      assert.equal(referenced, false);
      callback();
      if (crossProcess && n === 3) {
        assert.deepEqual(JSON.parse(disk.readFileSync(markerPath)), { pid, lockToken });
        assert.equal(JSON.parse(disk.readFileSync(receipt)).lockToken, lockToken,
          "the first writable background retry must leave a receipt even with the marker still locked");
      }
    }
    assert.equal(fixture.unlinkDenials, 11);
    assert.deepEqual(timers, []);
    assert.equal(exhausted.mock.callCount(), 1);
    assert.match(exhausted.mock.calls[0].arguments[0], crossProcess ? /on-disk release receipt confirmed for other processes/ : /no on-disk release receipt confirmed/);
    exhausted.mock.restore();
    fixture.deny(undefined, false);
    const warn = t.mock.method(console, "warn", () => {});
    if (crossProcess) {
      const proof = JSON.parse(disk.readFileSync(receipt));
      assert.deepEqual(proof, expectedReleaseReceipt(disk.lstatSync, lock, marker, { pid, lockToken }, proof.releasedAt));
      for (const mismatch of [{ pid: 202 }, { lockToken: "other" }, { directoryId: "1:0" }, { markerIdentity: undefined },
        { markerIdentity: { ...proof.markerIdentity, ino: Number(proof.markerIdentity.ino) } },
        { markerIdentity: { ...proof.markerIdentity, birthtimeNs: "0x123" } }]) {
        disk.writeFileSync(receipt, JSON.stringify({ ...proof, ...mismatch }));
        assert.equal(reconnect(alias), null);
        assert.equal(disk.lstatSync(markerPath).isFile(), true);
      }
      disk.writeFileSync(receipt, JSON.stringify(proof));
      fixture.denyReceiptUnlinkOnce(receipt);
    } else assert.throws(() => disk.readFileSync(receipt), { code: "ENOENT" });
    const next = reconnect(alias);
    assert.ok(next, "reclamation and acquisition should happen in the same attempt");
    assert.equal(warn.mock.callCount(), crossProcess ? 1 : 0, "a transient orphan is swept after marker reclamation");
    const [current] = disk.readdirSync(lock);
    assert.notEqual(current, marker);
    assert.match(current, crossProcess ? /^202-/ : /^201-/);
    assert.throws(() => disk.lstatSync(receipt), { code: "ENOENT" });
    next();
    assert.throws(() => disk.lstatSync(lock), { code: "ENOENT" });
  });
}

for (const linux of [false, true]) {
  test(`a receipted slot stays reclaimable after the budget and a same-parent rename (${linux ? "pinned" : "unpinned"})`, t => {
    const fixture = virtualLockDisk({ linux }), { disk, root, timers } = fixture;
    const { acquire, pending, byDirectoryId, resolveWorkspaceIdentity } = fixture.observe(201), ioPath = linux ? path.posix : path;
    const lock = ioPath.join(root, "marker.lock"), moved = lock + "-renamed", release = acquire(lock);
    const key = resolveWorkspaceIdentity(lock, undefined, undefined, { forElection: false }).key;
    assert.ok(release);
    const [marker] = disk.readdirSync(lock), markerPath = ioPath.join(lock, marker);
    const { dev, ino } = disk.lstatSync(lock), directoryId = `${dev}:${ino}`;
    const warn = t.mock.method(console, "warn", () => {});
    fixture.deny(markerPath, false);
    release();
    const receipt = disk.readdirSync(lock).find(name => name.startsWith(`${marker}.released-`));
    assert.equal(JSON.parse(disk.readFileSync(ioPath.join(lock, receipt))).directoryId, directoryId);
    for (let n = 0; n < 8; n++) {
      assert.equal(timers.length, 1);
      const { callback, referenced } = timers.shift();
      assert.equal(referenced, false);
      callback();
    }
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /on-disk release receipt confirmed for other processes/);
    assert.deepEqual([fixture.openHandles, timers.length], [0, 0]);
    const original = byDirectoryId.get(directoryId).get(marker);
    assert.equal(pending.get(key).get(marker), original);
    fixture.deny(undefined, false);
    disk.renameSync(lock, moved);
    const { readFileSync } = disk;
    disk.readFileSync = file => {
      if (ioPath.basename(file) === receipt) throw Object.assign(new Error("temporary receipt ACL"), { code: "EACCES" });
      return readFileSync(file);
    };
    assert.throws(() => disk.readFileSync(ioPath.join(moved, receipt)), { code: "EACCES" });
    if (!linux) {
      // An old-path sweep that runs before acquisition at the new spelling must also keep the identity index.
      const other = acquire(lock);
      assert.ok(other);
      other();
      assert.equal(byDirectoryId.get(directoryId)?.get(marker), original);
    }
    const next = acquire(moved);
    assert.ok(next, "one acquisition must reclaim the renamed slot without reading the disk receipt");
    assert.equal(disk.existsSync(ioPath.join(moved, marker)), false);
    assert.equal(disk.existsSync(ioPath.join(moved, receipt)), false);
    assert.deepEqual([pending.size, byDirectoryId.size], [0, 0]);
    next();
    assert.deepEqual(disk.readdirSync(root), []);
    assert.deepEqual([warn.mock.callCount(), fixture.openHandles, timers.length], [1, 0, 0]);
  });
}

for (const generation of ["different inode", "same inode but different birth time"]) {
  test(`release evidence never authorizes a same-token replacement with ${generation}`, t => {
    const fixture = virtualLockDisk(), { root, disk, timers } = fixture;
    const { acquire, pending, byDirectoryId } = fixture.observe(201), foreign = fixture.renderer(202);
    const lock = path.join(root, "marker.lock"), release = acquire(lock);
    assert.ok(release);
    const [marker] = disk.readdirSync(lock), file = path.join(lock, marker), body = disk.readFileSync(file);
    const original = disk.lstatSync(file), warn = t.mock.method(console, "warn", () => {});
    fixture.deny(file, false);
    release();
    for (let n = 0; n < 8; n++) {
      assert.equal(timers.length, 1);
      const { callback, referenced } = timers.shift();
      assert.equal(referenced, false);
      callback();
    }
    assert.equal(warn.mock.callCount(), 1);
    fixture.deny(undefined, false);
    const receipt = disk.readdirSync(lock).find(name => name.startsWith(`${marker}.released-`)), receiptPath = path.join(lock, receipt);
    const issued = disk.readFileSync(receiptPath), { unlinkSync, lstatSync } = disk;
    assert.deepEqual(JSON.parse(issued).markerIdentity,
      { dev: String(original.dev), ino: String(original.ino), birthtimeNs: String(original.birthtimeNs) });
    // Keep the original inode alive under a different name so the replacement has a distinct generation.
    disk.renameSync(file, path.join(root, "original-marker"));
    disk.writeFileSync(file, body);
    assert.notEqual(disk.lstatSync(file).ino, original.ino);
    if (generation.startsWith("same")) disk.lstatSync = candidate => {
      const stat = lstatSync(candidate);
      if (candidate === file) stat.ino = original.ino;
      return stat;
    };
    const replacement = disk.lstatSync(file);
    disk.unlinkSync = candidate => {
      assert.notEqual(candidate, file, "must not even attempt to unlink the unverified marker");
      return unlinkSync(candidate);
    };
    for (const contend of [acquire, acquire, foreign, foreign]) {
      assert.equal(contend(lock), null);
      assert.equal(disk.readFileSync(file), body);
      assert.deepEqual(disk.lstatSync(file).ino, replacement.ino);
      assert.notEqual(disk.lstatSync(file).birthtimeNs, original.birthtimeNs);
      assert.equal(disk.readFileSync(receiptPath), issued);
      assert.deepEqual([pending.size, byDirectoryId.size], [1, 1]);
    }
    assert.deepEqual([timers.length, fixture.openHandles, warn.mock.callCount()], [0, 0, 1]);
  });
}

function observePendingLocks() {
  // No production export for private state; each scenario gets a fresh map.
  const source = require.resolve("./workspace.cjs"), isolated = { exports: {} };
  const indexes = vm.compileFunction(`${fs.readFileSync(source, "utf8")}\nreturn { pending: pendingStaleLockTokens, byDirectoryId: pendingStaleLockTokensByDirectoryId };`,
    ["module", "require", "__filename", "__dirname"], { filename: source })(isolated, createRequire(source), source, __dirname);
  return { ...indexes, acquire: isolated.exports.tryMarkerLock };
}

for (const phase of ["replacement empty slot", "moved during marker ENOENT", "temporarily absent slot"]) {
  test(`released marker evidence survives a ${phase}`, t => {
    const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "replaced-lock-")));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const lock = path.join(parent, "marker.lock"), moved = lock + "-moved", { pending, byDirectoryId, acquire } = observePendingLocks();
    const release = acquire(lock);
    assert.ok(release);
    const [marker] = fs.readdirSync(lock), file = path.join(lock, marker);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, process.pid);
    const { unlinkSync, writeFileSync, lstatSync } = fs, schedule = global.setTimeout, timers = [];
    const deny = () => Object.assign(new Error("ACL"), { code: "EACCES" });
    const unlink = t.mock.method(fs, "unlinkSync", target => { if (sameDirectoryEntry(target, file)) throw deny(); return unlinkSync(target); });
    const write = t.mock.method(fs, "writeFileSync", (target, ...args) => {
      if (sameDirectoryEntry(target, file + ".released-", (name, prefix) => name.startsWith(prefix))) throw deny();
      return writeFileSync(target, ...args);
    });
    t.mock.method(global, "setTimeout", (callback, ...args) => {
      if (callback.name !== "retryReleasedMarker") return schedule(callback, ...args);
      return { unref() { timers.push(callback); } };
    });
    release();
    for (let n = 0; n < 8; n++) { assert.equal(timers.length, 1); timers.shift()(); }
    assert.deepEqual(timers, []);
    assert.deepEqual(fs.readdirSync(lock), [marker], "no disk receipt could be written");
    assert.equal(pending.size, 1);
    unlink.mock.restore();
    write.mock.restore();
    function moveOriginal() {
      fs.renameSync(lock, moved);
      if (phase !== "temporarily absent slot") fs.mkdirSync(lock);
    }
    let movedDuringQuery = false;
    if (phase === "moved during marker ENOENT") {
      t.mock.method(fs, "lstatSync", (target, ...args) => {
        if (!movedDuringQuery && target === file) { movedDuringQuery = true; moveOriginal(); }
        return lstatSync(target, ...args);
      });
    } else moveOriginal();
    const replacement = acquire(lock);
    assert.equal(movedDuringQuery, phase === "moved during marker ENOENT");
    assert.ok(replacement);
    replacement();
    assert.deepEqual(fs.readdirSync(moved), [marker]);
    assert.equal(pending.size, 1, "an unrelated or absent slot is not evidence that the original marker was consumed");
    fs.renameSync(moved, lock);
    const next = acquire(lock);
    assert.ok(next, "the restored original slot can reclaim its live-PID marker using the retained evidence");
    assert.notEqual(fs.readdirSync(lock)[0], marker);
    next();
    assert.deepEqual([pending.size, byDirectoryId.size], [0, 0]);
    assert.deepEqual(fs.readdirSync(parent), []);
  });
}

for (const readError of [undefined, "EACCES", "EIO"]) test(`a background receipt lets a foreign PID reclaim a live renderer's released ${readError ? `unreadable (${readError})` : "undeletable"} lock`, t => {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "foreign-lock-")));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const { pending, byDirectoryId, acquire } = observePendingLocks(), lock = path.join(parent, "marker.lock");
  const release = acquire(lock);
  const slot = resolveWorkspaceIdentity(lock, undefined, undefined, { forElection: false }).key;
  const [marker] = fs.readdirSync(lock), markerPath = path.join(lock, marker);
  const { pid, lockToken } = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  const receipt = `${markerPath}.released-${crypto.createHash("sha256").update(lockToken).digest("hex").slice(0, 16)}`;
  const { readFileSync, unlinkSync, writeFileSync } = fs, schedule = global.setTimeout, retries = [];
  const denied = () => Object.assign(new Error("ACL"), { code: "EACCES" });
  let writable = false, markerDenials = 0, readDenials = 0, receiptDenials = 0;
  const readGuard = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (readError && sameDirectoryEntry(file, markerPath)) {
      readDenials++;
      throw Object.assign(new Error("marker read failed"), { code: readError });
    }
    return readFileSync(file, ...args);
  });
  const guard = t.mock.method(fs, "unlinkSync", file => {
    if (sameDirectoryEntry(file, markerPath)) { markerDenials++; throw denied(); }
    return unlinkSync(file);
  });
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (!writable && sameDirectoryEntry(file, receipt)) { receiptDenials++; throw denied(); }
    return writeFileSync(file, ...args);
  });
  t.mock.method(global, "setTimeout", (callback, ...args) => {
    if (callback.name !== "retryReleasedMarker") return schedule(callback, ...args);
    const timer = { callback, referenced: true, unref() { this.referenced = false; } };
    retries.push(timer);
    return timer;
  });
  release();
  assert.equal(fs.existsSync(receipt), false);
  const readsAtRelease = readDenials;
  for (let n = 0; n < 8; n++) {
    if (n === 3) writable = true;
    assert.equal(retries.length, 1);
    const { callback, referenced } = retries.shift();
    assert.equal(referenced, false);
    callback();
    if (n === 3) assert.equal(JSON.parse(fs.readFileSync(receipt, "utf8")).lockToken, lockToken);
  }
  assert.deepEqual(retries, []);
  assert.equal(markerDenials, readError ? 0 : 11, "never attempt to unlink an unreadable marker");
  assert.ok(readError ? readsAtRelease > 0 && readDenials - readsAtRelease >= 8 : readDenials === 0);
  assert.equal(receiptDenials, 4);
  assert.ok(fs.existsSync(markerPath));
  assert.deepEqual(JSON.parse(readFileSync(markerPath, "utf8")), { pid, lockToken });
  const proof = JSON.parse(readFileSync(receipt, "utf8"));
  assert.deepEqual(proof, expectedReleaseReceipt(fs.lstatSync, lock, marker, { pid, lockToken }, proof.releasedAt));
  assert.deepEqual([...pending.get(slot).keys()], [marker]);
  if (readError) {
    const { lstatSync } = fs;
    const statGuard = t.mock.method(fs, "lstatSync", (file, ...args) => {
      if (sameDirectoryEntry(file, markerPath)) throw Object.assign(new Error("marker stat failed"), { code: readError });
      return lstatSync(file, ...args);
    });
    assert.equal(acquire(lock), null, "unreadable does not mean released marker is gone");
    assert.deepEqual([...pending.get(slot).keys()], [marker]);
    statGuard.mock.restore();
  }
  readGuard.mock.restore();
  guard.mock.restore();
  execFileSync(process.execPath, ["-e", `
    const assert = require('node:assert/strict'), fs = require('node:fs');
    const lock = ${JSON.stringify(lock)};
    assert.notEqual(process.pid, ${pid});
    process.kill(${pid}, 0);
    const release = require(${JSON.stringify(require.resolve("./workspace.cjs"))}).tryMarkerLock(lock);
    assert.ok(release, 'one acquisition must reclaim the released marker from a living PID');
    assert.equal(fs.existsSync(${JSON.stringify(receipt)}), false);
    const [marker] = fs.readdirSync(lock);
    assert.ok(marker.startsWith(process.pid + '-'));
    release();
  `], { timeout: 5000, windowsHide: true });
  assert.equal(fs.existsSync(lock), false);
  assert.equal(pending.get(slot)?.size, 1, "the original process has exhausted its background retries");
  const reacquired = acquire(lock);
  assert.ok(reacquired);
  reacquired();
  assert.equal(pending.has(slot), false, "acquisition discarded the expired token and its slot key");
  assert.deepEqual([pending.size, byDirectoryId.size], [0, 0]);
});

test("a released EPERM marker heals in the background without another acquisition", async t => {
  const parent = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "background-marker-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const lock = path.join(parent, "marker.lock"), { unlinkSync } = fs;
  const release = tryMarkerLock(lock);
  let denials = 0;
  const acl = t.mock.method(fs, "unlinkSync", file => {
    if (sameMarker(file, lock)) { denials++; throw Object.assign(new Error("ACL"), { code: "EPERM" }); }
    return unlinkSync(file);
  });
  release();
  assert.equal(denials, 3);
  assert.ok(fs.existsSync(lock));
  acl.mock.restore();
  for (let attempt = 0; attempt < 30 && fs.existsSync(lock); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(fs.existsSync(lock), false);
  const next = tryMarkerLock(lock);
  assert.ok(next);
  next();
});

test("groups scanned and manually added assets by their actual folders", async t => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "library-folders-")));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const workspace = makeWorkspace({ cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(fixture, "workspace") });
  const root = path.join(fixture, "视频素材");
  const nested = path.join(root, "镜头", "航拍");
  const manual = path.join(fixture, "单独素材");
  for (const dir of [nested, manual, path.join(root, "空文件夹")]) fs.mkdirSync(dir, { recursive: true });
  const rootVideo = path.join(root, "片头.mp4");
  const nestedVideo = path.join(nested, "样片.mp4");
  const nestedImage = path.join(nested, "封面.png");
  const manualAudio = path.join(manual, "音轨.wav");
  for (const file of [rootVideo, nestedVideo, nestedImage, manualAudio]) fs.writeFileSync(file, "fixture");
  await workspace.handle("POST", "/library/root", { category: "video", path: root });
  await workspace.handle("POST", "/library/add", { paths: [nestedVideo, nestedImage, manualAudio] });
  const { items, folders } = await workspace.handle("GET", "/library");
  const fields = new Map(items.map(({ path: file, folderPath, folder, folderName }) =>
    [file, { folderPath, folder, folderName }]));
  assert.equal(items.length, 4);
  assert.deepEqual(fields.get(rootVideo), { folderPath: root, folder: "", folderName: "视频素材" });
  assert.deepEqual(fields.get(nestedVideo), { folderPath: nested, folder: "镜头/航拍", folderName: "镜头/航拍" });
  assert.deepEqual(fields.get(nestedImage), fields.get(nestedVideo));
  assert.deepEqual(fields.get(manualAudio), { folderPath: manual, folder: "单独素材", folderName: "单独素材" });
  const expected = [
    { path: manual, name: "单独素材", count: 1, kinds: ["audio"] },
    { path: nested, name: "镜头/航拍", count: 2, kinds: ["video", "image"] },
    { path: root, name: "视频素材", count: 1, kinds: ["video"] },
  ].sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
  assert.deepEqual(folders, expected);
});

function localWorkspaceFixture(t, extra = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "local-service-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, "workspace"), mediaRoot = path.join(root, "media");
  fs.mkdirSync(dataRoot);
  const options = { cepRoot: root, dataRoot, mediaRoot, ...extra };
  return { root, options, workspace: makeWorkspace(options), state: path.join(dataRoot, "workspace.json") };
}

test("32 thumbnail lookups parse one workspace and limit different encoders to two", async t => {
  const { root, workspace, state, options } = localWorkspaceFixture(t);
  const files = Array.from({ length: 32 }, (_, i) => path.join(root, i + ".png"));
  for (const file of files) fs.writeFileSync(file, tinyPng);
  const metadata = Object.fromEntries(Array.from({ length: 8192 }, (_, i) => ["row" + i, { tags: ["x".repeat(100)] }]));
  const json = JSON.stringify({ paths: files, metadata, tutorials: {} });
  fs.writeFileSync(state, json);
  const parse = JSON.parse;
  let parses = 0, running = 0, peak = 0;
  t.mock.method(JSON, "parse", (text, ...args) => {
    if (text === json) parses++;
    return parse(text, ...args);
  });
  const launch = t.mock.method(childProcess, "spawn", (_file, args) => {
    const child = new EventEmitter();
    peak = Math.max(++running, peak);
    setTimeout(() => {
      fs.writeFileSync(args.at(-1), "thumbnail");
      running--;
      child.emit("close", 0);
    }, 5);
    return child;
  });
  const id = file => crypto.createHash("sha256").update(process.platform === "win32" ? file.toLowerCase() : file).digest("hex");
  const lookup = file => workspace.handle("POST", "/library/thumbnail", { id: id(file), path: file });
  const generated = await Promise.all(files.map(lookup));
  assert.equal(launch.mock.callCount(), 32);
  assert.equal(peak, 2);
  assert.equal(parses, 1);
  t.diagnostic("32 thumbnails, workspace parses=" + parses + ", encoder peak=" + peak);
  const reopened = makeWorkspace(options);
  parses = 0;
  const cached = await Promise.all(Array.from({ length: 32 }, () =>
    reopened.handle("POST", "/library/thumbnail", { id: id(files[0]), path: files[0] })));
  assert.equal(parses, 1);
  assert.ok(cached.every(row => row.path === generated[0].path));
  assert.equal(launch.mock.callCount(), 32);
  fs.truncateSync(generated[0].path);
  await Promise.all([lookup(files[0]), lookup(files[0])]);
  assert.equal(launch.mock.callCount(), 33);
  assert.ok(fs.statSync(generated[0].path).size);
  const other = state + ".new";
  fs.writeFileSync(other, JSON.stringify({ paths: files.slice(1), metadata, tutorials: {} }));
  fs.renameSync(other, state);
  await assert.rejects(lookup(files[0]), { code: "asset_missing" });
  await workspace.handle("POST", "/snippets/save", { name: "x", code: "value" });
  assert.equal((await workspace.handle("GET", "/snippets"))[0].code, "value");
  assert.equal((await reopened.handle("GET", "/snippets"))[0].code, "value");
});

test("four overlapping library queries perform one scan of 1000 files with 16 shared slots across roots", async t => {
  const { root, workspace, state } = localWorkspaceFixture(t);
  const dirs = ["one", "two"].map(name => path.join(root, name));
  for (const dir of dirs) {
    fs.mkdirSync(dir);
    for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(dir, i + ".mp4"), "");
  }
  fs.writeFileSync(state, JSON.stringify({ paths: [], metadata: {}, folderLists: { all: [...dirs, dirs[0]] } }));
  const counts = { opendir: 0, realpath: 0, stat: 0 };
  let running = 0, peak = 0;
  for (const method of Object.keys(counts)) {
    const real = fs.promises[method];
    t.mock.method(fs.promises, method, async (file, ...args) => {
      if (file === state) return real(file, ...args);
      counts[method]++;
      peak = Math.max(++running, peak);
      try { return await real(file, ...args); }
      finally { running--; }
    });
  }
  const results = await Promise.all(Array.from({ length: 4 }, () => workspace.handle("GET", "/library")));
  assert.ok(results.every(result => result.items.length === 1000));
  assert.deepEqual(counts, { opendir: 2, realpath: 1000, stat: 1000 });
  assert.ok(peak <= 16);
  t.diagnostic("4 scans, realpath=" + counts.realpath + ", stat=" + counts.stat + ", metadata peak=" + peak);
});

test("a late library scan cannot supersede a different panel's new binding", async t => {
  const { root, workspace, state } = localWorkspaceFixture(t);
  const old = path.join(root, "old"), current = path.join(root, "current");
  for (const dir of [old, current]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "video.mp4"), "video");
  }
  const bind = directory => fs.writeFileSync(state, JSON.stringify({ directory, metadata: {}, paths: [] }));
  bind(old);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const { opendir } = fs.promises;
  t.mock.method(fs.promises, "opendir", async dir => {
    if (dir === old) { started.resolve(); await release.promise; }
    return opendir(dir);
  });
  const pending = workspace.handle("GET", "/library");
  await started.promise;
  bind(current);
  const fresh = await workspace.handle("GET", "/library");
  release.resolve();
  assert.deepEqual(await pending, fresh);
  assert.equal(fresh.items[0].path, path.join(current, "video.mp4"));
  assert.equal((await workspace.videoAsset(fresh.items[0].id)).path, fresh.items[0].path);
});

test("compatible video conversion serializes full transcodes and stops on permanent cleanup errors with a signal", async t => {
  const { root, workspace } = localWorkspaceFixture(t);
  const ffmpeg = process.env.AELOC_CEP_FFMPEG || path.join(root, "runtime", "media", "ffmpeg.exe");
  const { existsSync } = fs;
  t.mock.method(fs, "existsSync", file => file === ffmpeg || existsSync(file));
  let active = 0, peak = 0, fail = false;
  const controller = new AbortController();
  t.mock.method(childProcess, "spawn", (_file, args) => {
    const child = new EventEmitter();
    peak = Math.max(++active, peak);
    fs.writeFileSync(args.at(-1), "video");
    setImmediate(() => { active--; child.emit("close", fail ? 1 : 0); });
    return child;
  });
  const convert = id => workspace.compatibleVideo({ id, path: path.join(root, id + ".mp4") }, true, run => run(controller.signal));
  await Promise.all([1, 2, 3, 4].map(convert));
  assert.equal(peak, 1);
  fail = true;
  const { rm } = fs.promises;
  let attempts = 0, residual;
  t.mock.method(fs.promises, "rm", async (file, ...args) => {
    if (file.endsWith(".webm")) {
      attempts++;
      residual = file;
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return rm(file, ...args);
  });
  const warning = t.mock.method(console, "warn", () => {});
  await assert.rejects(convert(5), { code: "EACCES" });
  assert.equal(attempts, 1);
  assert.ok(fs.existsSync(residual));
  assert.ok(warning.mock.calls.some(call => call.arguments.includes(residual) && call.arguments.includes("EACCES")));
  t.diagnostic("full transcode peak=" + peak + ", permanent EACCES attempts=" + attempts);
});

test("encoder probes are asynchronous, coalesced and invalidated by executable replacement", async t => {
  const { root, options } = localWorkspaceFixture(t);
  const executable = path.join(root, "ffmpeg.exe"), previous = process.env.AELOC_CEP_FFMPEG;
  fs.writeFileSync(executable, "binary");
  process.env.AELOC_CEP_FFMPEG = executable;
  t.after(() => {
    if (previous === undefined) delete process.env.AELOC_CEP_FFMPEG;
    else process.env.AELOC_CEP_FFMPEG = previous;
  });
  const workspace = makeWorkspace(options);
  let invocations = 0;
  const probe = t.mock.method(childProcess, "execFile", (file, args, options, done) => {
    assert.equal(file, executable);
    assert.deepEqual(args, ["-hide_banner", "-encoders"]);
    assert.equal(options.timeout, 5000);
    setImmediate(done, null, ++invocations === 1 ? " V....D libvpx-vp9 VP9\n" : "");
  });
  const results = await Promise.all(Array.from({ length: 8 }, () => workspace.presetPreviewCapability()));
  assert.ok(results.every(result => result.available));
  assert.equal(probe.mock.callCount(), 1);
  fs.renameSync(executable, executable + ".old");
  fs.writeFileSync(executable, "binary");
  assert.equal((await workspace.presetPreviewCapability()).available, false);
  assert.equal(probe.mock.callCount(), 2);
});

test("a truncated, growing or rewritten source is never reported as successfully copied", async t => {
  const { root, options, workspace } = localWorkspaceFixture(t, { copyExecutor: executeCopyBatch });
  const job = path.join(options.mediaRoot, "jobs", "demo"), target = path.join(root, "export");
  fs.mkdirSync(job, { recursive: true });
  fs.mkdirSync(target);
  const size = 1024 * 1024 + 8192;
  const files = ["truncate", "grow", "overwrite"].map(name => path.join(job, name + ".mp4"));
  const changed = new Set();
  observeCopyTargets(t, { write(file, fd, write, ...args) {
    const bytes = write(fd, ...args);
    if (changed.has(file)) return bytes;
    changed.add(file);
    const source = path.join(job, path.basename(file));
    if (source === files[0]) fs.truncateSync(source, 1024 * 1024);
    else if (source === files[1]) fs.appendFileSync(source, "!");
    else {
      fs.writeFileSync(source, Buffer.alloc(size, 2));
      fs.utimesSync(source, 1, 1);
    }
    return bytes;
  } });
  for (const source of files) {
    fs.writeFileSync(source, Buffer.alloc(size, 1));
    const output = path.join(target, path.basename(source));
    await assert.rejects(workspace.handle("POST", "/workspace/export", { paths: [source], directory: target }), err => {
      assert.equal(err.code, "export_write_failed");
      assert.equal(err.committed, "partial");
      assert.deepEqual(err.data.writtenPaths, []);
      assert.equal(err.data.reason, "export_source_rejected");
      assert.equal(err.data.failedPath, output);
      assert.deepEqual(err.data.incomplete, { path: output, bytesWritten: fs.statSync(output).size, expectedBytes: size });
      return true;
    });
  }
  assert.equal(fs.statSync(path.join(target, "truncate.mp4")).size, 1024 * 1024);
  assert.equal(changed.size, 3);
});

test("listed assets are revalidated individually after changes in another panel", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "library-lookup-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { cepRoot: root, dataRoot: path.join(root, "state") };
  const first = makeWorkspace(options), second = makeWorkspace(options);
  const folder = path.join(root, "media");
  fs.mkdirSync(folder);
  const audio = path.join(folder, "voice.wav"), video = path.join(folder, "cut.mp4");
  fs.writeFileSync(audio, "audio");
  fs.writeFileSync(video, "cut");
  const { items } = await first.handle("POST", "/library/folders/add", { path: folder });
  const audioId = items.find(row => row.path === audio).id;
  const videoId = items.find(row => row.path === video).id;
  const preview = () => first.handle("POST", "/library/preview", { id: audioId });
  const scan = t.mock.method(fs.promises, "opendir");
  assert.deepEqual(await preview(), { path: audio, kind: "audio" });
  fs.appendFileSync(video, "2");
  assert.equal((await first.videoAsset(videoId)).size, 4);
  assert.equal(scan.mock.callCount(), 0);
  assert.equal((await second.videoAsset(videoId)).path, video);
  await second.handle("POST", "/library/update", { id: videoId, favorite: true });
  assert.equal((await first.videoAsset(videoId)).favorite, true);
  fs.renameSync(audio, path.join(folder, "renamed.wav"));
  await assert.rejects(preview(), { code: "asset_missing" });
  await second.handle("POST", "/library/folders/remove", { path: folder });
  await assert.rejects(first.videoAsset(videoId), { code: "asset_missing" });
});

test("merges old and new folder bindings, scans each category, and removes legacy entries without deleting files", async t => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "multi-folders-")));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const options = { cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(fixture, "workspace") };
  const workspace = makeWorkspace(options);
  const [shared, first, second, legacy, missing] = ["共享", "视频一", "视频二", "旧视频", "未创建"].map(name => path.join(fixture, name));
  for (const directory of [shared, first, second, legacy]) fs.mkdirSync(directory);
  const images = [path.join(shared, "共享.png"), path.join(second, "分类外.png")];
  const fromShared = path.join(shared, "共享.mp4");
  const fromFirst = path.join(first, "视频一.mp4"), fromSecond = path.join(second, "视频二.mp4"), fromLegacy = path.join(legacy, "旧视频.mp4");
  for (const file of [...images, fromShared, fromFirst, fromSecond, fromLegacy]) fs.writeFileSync(file, "media");
  fs.mkdirSync(options.dataRoot);
  const state = path.join(options.dataRoot, "workspace.json");
  fs.writeFileSync(state, JSON.stringify({ paths: [], metadata: {}, tutorials: {}, directory: shared,
    directories: { video: legacy, all: shared }, folderLists: { all: [shared], video: [first] } }));
  const add = (folder, category) => workspace.handle("POST", "/library/folders/add", { path: folder, category });
  const remove = (folder, category) => workspace.handle("POST", "/library/folders/remove", { path: folder, category });
  await assert.rejects(add(missing), { code: "directory_missing", status: 404 });
  await assert.rejects(add(first, "other"), { code: "library_category_required" });
  const expanded = await add(second, "video");
  assert.deepEqual(expanded.folderLists, { all: [shared], video: [first, legacy, second], image: [], audio: [], preset: [] });
  assert.deepEqual(expanded.directories, { video: first, image: shared, audio: shared, preset: shared });
  assert.deepEqual(new Set(expanded.items.map(item => item.path)), new Set([images[0], fromShared, fromFirst, fromSecond, fromLegacy]));
  assert.deepEqual(await add(path.join(second, "."), "video"), expanded);
  assert.equal((await add(second)).items.length, 6);
  assert.equal((await remove(second)).items.length, 5);
  const id = expanded.items.find(item => item.path === fromLegacy).id;
  assert.equal((await remove(legacy, "video")).items.some(item => item.id === id), false);
  await assert.rejects(workspace.handle("POST", "/library/thumbnail", { id, path: fromLegacy }), { code: "asset_missing" });
  assert.equal(fs.readFileSync(fromLegacy, "utf8"), "media");
  const unbound = await remove(shared);
  assert.deepEqual(unbound.items.map(item => item.path).sort(), [fromFirst, fromSecond].sort());
  const saved = JSON.parse(fs.readFileSync(state, "utf8"));
  assert.equal(saved.directory, undefined);
  assert.deepEqual(saved.directories, {});
  assert.deepEqual(await makeWorkspace(options).handle("GET", "/library"), unbound);
  const switched = await workspace.handle("POST", "/library/root", { category: "video", path: legacy });
  assert.deepEqual(switched.folderLists.video, [legacy]);
  assert.deepEqual(switched.items.map(item => item.path), [fromLegacy]);
  fs.renameSync(legacy, legacy + "-moved");
  assert.deepEqual((await remove(legacy, "video")).folderLists.video, []);
});

test("saves and reads standalone layer presets, allocates unique names, and honors folder membership", async t => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "layer-presets-")));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const options = { cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(fixture, "workspace") };
  let workspace = makeWorkspace(options);
  const post = (endpoint, body) => workspace.handle("POST", "/library/" + endpoint, body);
  const preset = { version: 1, effects: [{ matchName: "ADBE Fill", name: "填充", enabled: true }], transforms: [] };
  const save = (name, value = preset) => post("presets/save", { name, preset: value });
  const read = ({ savedPath, savedId }) => post("presets/read", { path: savedPath, id: savedId });
  const first = await save(" 色彩:/效果 .aelocpreset");
  assert.equal(first.savedPath, path.join(options.dataRoot, "presets", "色彩__效果.aelocpreset"));
  assert.equal(first.library.items.find(item => item.id === first.savedId).kind, "preset");
  const second = await save("色彩:/效果");
  assert.equal(path.basename(second.savedPath), "色彩__效果-2.aelocpreset");
  workspace = makeWorkspace(options);
  assert.deepEqual(await read(first), { preset });
  await assert.rejects(read({ ...first, savedId: second.savedId }), { code: "asset_missing" });
  await assert.rejects(save("无效", []), { code: "preset_invalid" });
  await assert.rejects(save("过大", { expression: "影".repeat(740_000) }), { status: 413, code: "preset_too_large" });

  const presetFolder = path.join(fixture, "独立预设库");
  fs.mkdirSync(presetFolder);
  await post("folders/add", { path: presetFolder, category: "preset" });
  const external = await save("CON.txt");
  assert.equal(external.savedPath, path.join(presetFolder, "_CON.txt.aelocpreset"));
  assert.deepEqual(await read(external), { preset });
  const ffx = path.join(presetFolder, "AE 预设.ffx");
  fs.writeFileSync(ffx, "ffx");
  const library = await workspace.handle("GET", "/library");
  await assert.rejects(read({ savedPath: ffx, savedId: library.items.find(item => item.path === ffx).id }), { code: "preset_invalid" });
  fs.writeFileSync(external.savedPath, "{");
  await assert.rejects(read(external), { status: 422, code: "preset_invalid" });
  await post("folders/remove", { path: presetFolder, category: "preset" });
  await assert.rejects(read(external), { code: "asset_missing" });
  assert.ok(fs.existsSync(external.savedPath));
});

test("video thumbnail v3 selects nonblack JPEGs after seeking and retries short videos from the start", {
  skip: !process.env.AELOC_CEP_FFMPEG,
}, async t => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "video-thumbnails-")));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const dataRoot = path.join(fixture, "workspace");
  const workspace = makeWorkspace({ cepRoot: path.resolve(__dirname, ".."), dataRoot });
  const long = path.join(fixture, "片头.mp4"), short = path.join(fixture, "短片.mp4");
  const ffmpeg = process.env.AELOC_CEP_FFMPEG;
  const run = args => execFileSync(ffmpeg, ["-v", "error", "-nostdin", ...args], { windowsHide: true });
  for (const [file, dark] of [[long, 2.35], [short, 0.85]]) {
    run(["-f", "lavfi", "-i", `color=black:s=160x90:r=24:d=${dark}[a];color=red:s=160x90:r=24:d=0.4[b];[a][b]concat=n=2:v=1:a=0`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
  }
  const { items } = await workspace.handle("POST", "/library/add", { paths: [long, short] });
  const thumbnail = (item, version) => {
    const key = crypto.createHash("sha256")
      .update(JSON.stringify([version, item.id, item.size, item.modified, 128, false]), "utf8").digest("hex");
    return path.join(dataRoot, "thumbnails", key + (version === 3 ? ".jpg" : ".png"));
  };
  fs.mkdirSync(path.dirname(thumbnail(items[0], 2)));
  fs.writeFileSync(thumbnail(items[0], 2), "stale v2");
  const { spawn } = childProcess;
  const calls = t.mock.method(childProcess, "spawn", (file, args, options) => spawn(file, args, options));
  for (const item of items) {
    const before = calls.mock.callCount();
    const request = { id: item.id, path: item.path, maxWidth: 128 };
    const result = await workspace.handle("POST", "/library/thumbnail", request);
    assert.equal(result.path, thumbnail(item, 3));
    const args = calls.mock.calls.slice(before).map(call => call.arguments[1]);
    assert.equal(args.length, item.path === long ? 1 : 2);
    assert.ok(args[0].indexOf("-ss") < args[0].indexOf("-i"));
    assert.equal(args[0][args[0].indexOf("-ss") + 1], "2");
    if (args.length === 2) assert.equal(args[1].includes("-ss"), false);
    assert.ok(args.every(call => call[call.indexOf("-vf") + 1].includes("thumbnail=24,scale=")));
    const [r, g, b] = run(["-i", result.path, "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
    assert.ok(r > 200 && g < 40 && b < 40, `Unexpected thumbnail RGB: ${r},${g},${b}`);
    assert.deepEqual(await workspace.handle("POST", "/library/thumbnail", request), result);
    assert.equal(calls.mock.callCount(), before + args.length);
  }
});

test("uses the drive letter for media directly under a drive root", { skip: process.platform !== "win32" }, async t => {
  const dataRoot = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "drive-root-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const root = "D:\\";
  const file = path.join(root, "source.mp4");
  t.mock.method(fs.promises, "realpath", async name => {
    assert.ok(name === root || name === file);
    return name;
  });
  t.mock.method(fs.promises, "stat", async name => ({
    isDirectory: () => name === root, isFile: () => name === file, size: 10, mtimeMs: 0
  }));
  t.mock.method(fs.promises, "opendir", async name => {
    assert.equal(name, root);
    return [{ name: "source.mp4", isDirectory: () => false, isFile: () => true }];
  });
  const workspace = makeWorkspace({ cepRoot: path.resolve(__dirname, ".."), dataRoot });
  const { items, folders } = await workspace.handle("POST", "/library/root", { category: "video", path: root });
  assert.equal(items.length, 1);
  assert.equal(items[0].folderPath, root);
  assert.equal(items[0].folder, "");
  assert.equal(items[0].folderName, "D:");
  assert.deepEqual(folders, [{ path: root, name: "D:", count: 1, kinds: ["video"] }]);
});

test("snippet routes create, edit, and remove UTF-8 expressions across workspace restarts", async t => {
  const dataRoot = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "snippets-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const settings = { cepRoot: path.join(__dirname, ".."), dataRoot };
  let workspace = makeWorkspace(settings);
  assert.deepEqual(routeFor("/snippets"), ["GET"]);
  assert.deepEqual(routeFor("/snippets/save"), ["POST"]);
  assert.deepEqual(routeFor("/snippets/remove"), ["POST"]);
  const list = () => workspace.handle("GET", "/snippets");
  const save = fields => workspace.handle("POST", "/snippets/save", fields);
  const remove = id => workspace.handle("POST", "/snippets/remove", { id });
  assert.deepEqual(await list(), []);
  const firstCode = "  // 数值\r\nvalue + 1;";
  const [created] = await save({ name: " 弹性缩放 ", code: firstCode });
  assert.deepEqual(Object.keys(created).sort(), ["code", "id", "name", "updatedAt"]);
  assert.match(created.id, /^sn_/);
  assert.equal(created.name, "弹性缩放");
  assert.equal(created.code, firstCode);
  assert.equal(new Date(created.updatedAt).toISOString(), created.updatedAt);

  workspace = makeWorkspace(settings);
  assert.deepEqual(await list(), [created]);
  const name = "🎬".repeat(60), code = "🎬".repeat(4096);
  const [updated] = await save({ id: created.id, name, code });
  assert.deepEqual(updated, { id: created.id, name, code, updatedAt: updated.updatedAt });
  assert.ok(updated.updatedAt >= created.updatedAt);
  await assert.rejects(save({ id: "missing", name: "已删除", code }), { code: "snippet_missing" });
  for (const fields of [{ name: name + "字", code }, { name, code: code + "x" }, { name, code: "  " },
    { name: "", code }, { name, code, id: 1 }]) {
    await assert.rejects(save(fields), { code: "invalid_snippet" });
  }
  await assert.rejects(remove(null), { code: "invalid_snippet" });
  assert.deepEqual(await list(), [updated]);

  for (let i = 0; i < 99; i++) await save({ name: "片段 " + i, code: String(i) });
  await assert.rejects(save({ name: "第 101 条", code: "value;" }), { code: "snippet_limit" });
  assert.equal((await save({ id: created.id, name: "改名", code: "value;" })).length, 100);
  const remaining = await remove(created.id);
  assert.equal(remaining.length, 99);
  assert.ok(remaining.every(row => row.id !== created.id));
  workspace = makeWorkspace(settings);
  assert.deepEqual(await list(), remaining);
});

test("each existing FFX retains and replaces its linked video when the workspace reopens", async t => {
  const fixtureRoot = fs.realpathSync(process.env.AELOC_CEP_TEST_ROOT || __dirname);
  const fixture = fs.mkdtempSync(path.join(fixtureRoot, "preset-video-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const options = { cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(fixture, "workspace") };
  const sources = [ "淡入.ffx", "动感.ffx", "我的预览.mp4", "更换预览.webm", "封面.png" ]
    .map(name => path.join(fixture, name));
  const [preset, otherPreset, firstVideo, replacement, image] = sources;
  for (const source of sources) fs.writeFileSync(source, path.basename(source));

  const workspace = makeWorkspace(options);
  let library = await workspace.handle("POST", "/library/add", { paths: [preset, otherPreset, image] });
  const id = library.items.find(item => item.path === preset).id;
  const otherId = library.items.find(item => item.path === otherPreset).id;
  const imageId = library.items.find(item => item.path === image).id;

  // Older workspaces may have tags and favorites without a preview association.
  const stateFile = path.join(options.dataRoot, "workspace.json");
  const legacy = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  legacy.metadata[id] = { favorite: true, tags: ["文字"] };
  fs.writeFileSync(stateFile, JSON.stringify(legacy));
  library = await workspace.handle("GET", "/library");
  assert.equal(library.items.find(item => item.id === id).presetVideoPath, null);
  await assert.rejects(workspace.handle("POST", "/library/preview", { id }), { code: "preset_video_unset" });

  await workspace.handle("POST", "/library/update", { id, presetVideoPath: firstVideo });
  const reopened = makeWorkspace(options);
  const current = (await reopened.handle("GET", "/library")).items.find(item => item.id === id);
  assert.equal(current.presetVideoPath, firstVideo);
  assert.equal(current.favorite, true);
  assert.deepEqual(current.tags, ["文字"]);
  assert.deepEqual(await reopened.handle("POST", "/library/preview", { id }), { kind: "preset", mediaKind: "video", path: firstVideo });
  await assert.rejects(reopened.handle("POST", "/library/preview", { id: otherId }), { code: "preset_video_unset" });

  await assert.rejects(reopened.handle("POST", "/library/update", { id, presetVideoPath: image }),
    { code: "preset_video_invalid" });
  await assert.rejects(reopened.handle("POST", "/library/update", { id: imageId, presetVideoPath: firstVideo }),
    { code: "preset_video_invalid" });
  assert.deepEqual(await reopened.handle("POST", "/library/preview", { id }), { kind: "preset", mediaKind: "video", path: firstVideo });
  await reopened.handle("POST", "/library/update", { id, presetVideoPath: replacement });
  assert.equal(fs.readFileSync(firstVideo, "utf8"), path.basename(firstVideo));
  assert.equal(fs.readFileSync(preset, "utf8"), path.basename(preset));

  const updated = makeWorkspace(options);
  assert.deepEqual(await updated.handle("POST", "/library/preview", { id }), { kind: "preset", mediaKind: "video", path: replacement });
  fs.renameSync(replacement, replacement + ".moved");
  await assert.rejects(updated.handle("POST", "/library/preview", { id }), { code: "preset_video_missing" });
  library = await updated.handle("GET", "/library");
  assert.equal(library.items.find(item => item.id === id).presetVideoPath, replacement);
  assert.equal(library.items.length, 3);
  assert.deepEqual(routeFor("/library/preview/render"), []);
  assert.deepEqual(routeFor("/library/preview/encode"), []);
  assert.deepEqual(routeFor("/library/preview/discard"), []);
});

test("image thumbnails validate size, resize an 8K PNG with alpha, and reuse per-size caches", {
  skip: !(process.env.AELOC_CEP_FFMPEG && process.env.AELOC_CEP_FFPROBE),
}, async t => {
  const fixture = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "image-thumbnails-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const settings = { cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(fixture, "workspace") };
  const png = path.join(fixture, "8K透明素材.png");
  const jpeg = path.join(fixture, "小图.JPEG");
  const jpg = path.join(fixture, "小图.jpg");
  const corrupt = path.join(fixture, "损坏的素材.webp");
  const ffmpeg = process.env.AELOC_CEP_FFMPEG;
  const runFfmpeg = args => execFileSync(ffmpeg, ["-v", "error", "-nostdin", ...args], { windowsHide: true });
  const probe = file => JSON.parse(execFileSync(process.env.AELOC_CEP_FFPROBE, ["-v", "error", "-show_entries",
    "stream=width,height,pix_fmt,codec_name", "-of", "json", file], { windowsHide: true, encoding: "utf8" })).streams[0];
  runFfmpeg(["-f", "lavfi", "-i", "color=red@0.5:s=7680x4320,format=rgba", "-frames:v", "1",
    "-threads", "1", "-update", "1", png]);
  runFfmpeg(["-f", "lavfi", "-i", "color=blue:s=40x24", "-frames:v", "1", "-threads", "1", "-update", "1", jpeg]);
  fs.copyFileSync(jpeg, jpg);
  fs.writeFileSync(corrupt, "invalid WebP");

  const workspace = makeWorkspace(settings);
  const { items } = await workspace.handle("POST", "/library/add", { paths: [png, jpeg, jpg, corrupt] });
  const thumbnail = (file, maxWidth, from = workspace) =>
    from.handle("POST", "/library/thumbnail", { id: items.find(item => item.path === file).id, path: file, maxWidth });
  const { spawn } = childProcess;
  const calls = t.mock.method(childProcess, "spawn", (executable, args, options) => spawn(executable, args, options));

  for (const value of [null, 63, 1921, 360.1, "360", true, NaN, Infinity]) {
    await assert.rejects(thumbnail(png, value), { status: 400, code: "invalid_thumbnail_size" });
  }
  assert.equal(calls.mock.callCount(), 0);
  const [grid, explicitGrid] = await Promise.all([thumbnail(png), thumbnail(png, 360)]);
  assert.deepEqual(explicitGrid, grid);
  assert.equal(path.extname(grid.path), ".png");
  assert.deepEqual(probe(grid.path), { codec_name: "png", width: 360, height: 203, pix_fmt: "rgba" });
  const pixel = runFfmpeg(["-i", grid.path, "-vf", "crop=1:1", "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1"]);
  assert.ok(pixel[3] > 0 && pixel[3] < 255);
  assert.equal(calls.mock.callCount(), 1);
  assert.deepEqual(await thumbnail(png, undefined, makeWorkspace(settings)), grid);
  assert.equal(calls.mock.callCount(), 1);

  const detail = await thumbnail(png, 960);
  assert.notEqual(detail.path, grid.path);
  assert.deepEqual(probe(detail.path), { codec_name: "png", width: 960, height: 540, pix_fmt: "rgba" });
  for (const [call, width, height] of [[0, 360, 240], [1, 960, 640]]) {
    const [executable, args] = calls.mock.calls[call].arguments;
    assert.equal(executable, ffmpeg);
    assert.equal(args[args.indexOf("-i") + 1], png);
    assert.equal(args[args.indexOf("-vf") + 1],
      `scale='min(${width},iw)':'min(${height},ih)':force_original_aspect_ratio=decrease,setsar=1`);
  }
  for (const [file, width] of [[jpeg, 64], [jpg, 1920]]) {
    const cached = await thumbnail(file, width);
    assert.equal(path.extname(cached.path), ".jpg");
    const { codec_name, width: actualWidth, height } = probe(cached.path);
    assert.deepEqual([codec_name, actualWidth, height], ["mjpeg", 40, 24]);
    const [, args] = calls.mock.calls.at(-1).arguments;
    assert.equal(args[args.indexOf("-q:v") + 1], "4");
  }
  assert.deepEqual(await thumbnail(corrupt), { path: null });
  assert.deepEqual(fs.readdirSync(path.dirname(grid.path)).sort().map(name => /^\w{64}\.(jpg|png)$/.test(name)),
    [true, true, true, true]);
});

test("HTTP preset previews publish a silent 480p24 WebM and consume only the reserved AE output", {
  skip: !(process.env.AELOC_CEP_TEST_ROOT && process.env.AELOC_CEP_FFMPEG && process.env.AELOC_CEP_FFPROBE),
}, async t => {
  const scratch = fs.realpathSync(process.env.AELOC_CEP_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(scratch, "preset-preview-"));
  const options = { cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(root, "workspace") };
  let runtime;
  t.after(async () => {
    await runtime?.close();
    assert.equal(path.dirname(fs.realpathSync(root)), scratch);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const preset = path.join(root, "文字动效.ffx");
  const manual = path.join(root, "用户原预览.avi");
  fs.writeFileSync(preset, "preset");
  fs.writeFileSync(manual, "user video");
  runtime = await start(options);
  async function send(route, body, token = runtime.token) {
    const response = await fetch(runtime.baseUrl + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", origin: "null" },
      body: JSON.stringify(body),
    });
    return { status: response.status, commitHeader: response.headers.get("X-AeLoc-Committed"), ...await response.json() };
  }
  const route = "/library/render-preset-preview";
  assert.deepEqual(routeFor(route), ["POST"]);
  assert.deepEqual((await send("/capabilities")).data.library.renderPresetPreview, { available: true });
  const { data: initial } = await send("/library/add", { paths: [preset, manual] });
  const [{ id }, { id: videoId }] = initial.items;
  const metadata = { tags: ["文字"], favorite: true, presetVideoPath: manual };
  await send("/library/update", { id, ...metadata });

  const { data: { paths: [badPng] } } = await send("/workspace/paths", { extension: "png" });
  fs.writeFileSync(badPng, "invalid PNG");
  const invalidImage = await send("/library/save-preset-image", { id, rawPath: badPng });
  assert.deepEqual([invalidImage.status, invalidImage.error.code, invalidImage.committed, invalidImage.commitHeader],
    [422, "preset_image_invalid", false, "false"]);
  assert.ok(!fs.existsSync(path.join(options.dataRoot, "preset-media")), "reject the raw PNG before creating staged outputs");
  assert.ok(fs.existsSync(badPng));

  const { data: { paths: [rawPath] } } = await send("/workspace/paths", { count: 1 });
  execFileSync(process.env.AELOC_CEP_FFMPEG, ["-hide_banner", "-loglevel", "error", "-nostdin",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-f", "lavfi", "-i", "sine=frequency=330",
    "-t", "2", "-c:v", "rawvideo", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", rawPath], { windowsHide: true });
  assert.equal((await send(route, { id, rawPath }, "invalid")).status, 401);
  assert.equal((await send(route, { id: "missing", rawPath })).error.code, "asset_missing");
  assert.equal((await send(route, { id: videoId, rawPath })).error.code, "preset_video_invalid");
  assert.equal((await send(route, { id, rawPath: manual })).error.code, "render_path_rejected");
  assert.ok(fs.existsSync(rawPath));

  const result = await send(route, { id, rawPath });
  assert.equal(result.status, 200, JSON.stringify(result));
  const stored = result.data.items.find(item => item.id === id);
  assert.deepEqual(result.data, (await send("/library")).data);
  assert.deepEqual([stored.favorite, stored.tags], [true, ["文字"]]);
  assert.equal(fs.existsSync(rawPath), false);
  assert.equal(fs.readFileSync(manual, "utf8"), "user video");
  assert.equal(path.dirname(stored.presetVideoPath), path.join(options.dataRoot, "preset-media"));
  assert.equal(path.extname(stored.presetVideoPath), ".webm");
  const bytes = fs.statSync(stored.presetVideoPath).size;
  assert.ok(bytes > 0 && bytes <= 2_000_000);
  const { streams, format } = JSON.parse(execFileSync(process.env.AELOC_CEP_FFPROBE, ["-v", "error",
    "-show_entries", "stream=codec_name,codec_type,height,avg_frame_rate:format=duration,format_name", "-of", "json",
    stored.presetVideoPath], { windowsHide: true, encoding: "utf8" }));
  assert.deepEqual(streams, [{ codec_name: "vp9", codec_type: "video", height: 480, avg_frame_rate: "24/1" }]);
  assert.match(format.format_name, /\bwebm\b/);
  assert.equal(Number(format.duration), 2);
  const reopened = makeWorkspace(options);
  assert.deepEqual(await reopened.handle("GET", "/library"), result.data);
  assert.deepEqual(await reopened.handle("POST", "/library/preview", { id }),
    { kind: "preset", mediaKind: "video", path: stored.presetVideoPath });

  const { paths: [broken] } = await reopened.handle("POST", "/workspace/paths", { count: 1 });
  fs.writeFileSync(broken, "incomplete render");
  const failedVideo = await send(route, { id, rawPath: broken });
  assert.deepEqual([failedVideo.status, failedVideo.error.code, failedVideo.committed, failedVideo.commitHeader],
    [422, "preset_preview_failed", false, "false"]);
  const { spawn } = childProcess;
  let staged;
  t.mock.method(childProcess, "spawn", (file, args, spawnOptions) => {
    if (args[args.indexOf("-i") + 1] !== fs.realpathSync(broken)) return spawn(file, args, spawnOptions);
    staged = args.at(-1);
    fs.writeFileSync(staged, "partial transcoded file");
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 1));
    return child;
  });
  const failedStaging = await send(route, { id, rawPath: broken });
  assert.deepEqual([failedStaging.status, failedStaging.error.code, failedStaging.committed, failedStaging.commitHeader],
    [422, "preset_preview_failed", false, "false"]);
  assert.ok(staged && !fs.existsSync(staged), "truncated staged output must be cleaned before returning false");
  assert.deepEqual((await send("/library")).data, result.data);
  assert.ok(fs.existsSync(broken));
  assert.deepEqual(fs.readdirSync(path.dirname(stored.presetVideoPath)), [path.basename(stored.presetVideoPath)]);
});

test("FFmpeg scales preset PNGs, falls back to H.264 for MOV renders, and serves full compatible videos", {
  skip: !(process.env.AELOC_CEP_FFMPEG && process.env.AELOC_CEP_FFPROBE),
}, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "compat-previews-")));
  const ffmpeg = process.env.AELOC_CEP_FFMPEG;
  const { execFile } = childProcess;
  const encoderProbe = t.mock.method(childProcess, "execFile", (file, args, options, done) => file === ffmpeg && args.includes("-encoders")
    ? setImmediate(done, null, " V....D libx264  H.264 / AVC\n") : execFile(file, args, options, done));
  const local = await start({ cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(root, "workspace") });
  t.after(async () => { await local.close(); fs.rmSync(root, { recursive: true, force: true }); });
  async function send(route, body) {
    const response = await fetch(local.baseUrl + route, {
      method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${local.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const envelope = await response.json();
    assert.equal(response.status, 200, JSON.stringify(envelope));
    return envelope.data;
  }
  const reserve = async extension => (await send("/workspace/paths", { extension })).paths[0];
  const generate = args => execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", ...args], { windowsHide: true });
  const probe = file => JSON.parse(execFileSync(process.env.AELOC_CEP_FFPROBE, ["-v", "error", "-show_entries",
    "stream=codec_name,width,height:format=duration", "-of", "json", file], { windowsHide: true, encoding: "utf8" }));
  assert.deepEqual((await send("/capabilities")).library.renderPresetPreview, { available: true });
  const { savedId: id, savedPath } = await send("/library/presets/save", { name: "色阶", preset: { version: 1, effects: [], transforms: [] } });
  const rawImage = await reserve("png");
  generate(["-f", "lavfi", "-i", "color=red:s=1280x720", "-frames:v", "1", "-threads", "1", "-update", "1", rawImage]);
  const { items: [{ presetImagePath }] } = await send("/library/save-preset-image", { id, rawPath: rawImage });
  assert.equal(fs.existsSync(rawImage), false);
  assert.deepEqual(probe(presetImagePath).streams, [{ codec_name: "png", width: 640, height: 360 }]);
  assert.equal(path.extname((await send("/library/thumbnail", { id, path: savedPath })).path), ".png");

  const rawVideo = await reserve("mov");
  assert.equal(path.basename(rawVideo), "input-1.mov");
  generate(["-f", "lavfi", "-i", "color=red:s=160x90:d=1", "-c:v", "mpeg4", rawVideo]);
  const { items: [preset] } = await send("/library/render-preset-preview", { id, rawPath: rawVideo });
  assert.equal(fs.existsSync(rawVideo), false);
  assert.equal(preset.presetImagePath, presetImagePath);
  assert.equal(path.extname(preset.presetVideoPath), ".mp4");
  assert.ok(fs.statSync(preset.presetVideoPath).size <= 2_000_000);
  assert.equal(probe(preset.presetVideoPath).streams[0].codec_name, "h264");
  assert.equal(encoderProbe.mock.calls.filter(call => call.arguments[1].includes("-encoders")).length, 1);
  assert.equal(path.extname((await send("/library/thumbnail", { id, path: savedPath })).path), ".jpg");

  const source = path.join(root, "整段.mov");
  generate(["-f", "lavfi", "-i", "color=blue:s=80x48:r=4:d=16", "-c:v", "mpeg4", source]);
  const { items } = await send("/library/add", { paths: [source] });
  const { mediaUrl } = await send("/library/float-player-url", { id: items.find(row => row.path === source).id });
  const compatUrl = mediaUrl + "&compatible=1";
  const [encoded, slice] = await Promise.all([fetch(compatUrl), fetch(compatUrl, { headers: { Range: "bytes=0-15" } })]);
  assert.equal(encoded.status, 200);
  assert.equal(encoded.headers.get("content-type"), "video/webm");
  const data = Buffer.from(await encoded.arrayBuffer());
  assert.equal(slice.status, 206);
  assert.equal(slice.headers.get("content-range"), `bytes 0-15/${data.length}`);
  assert.deepEqual(Buffer.from(await slice.arrayBuffer()), data.subarray(0, 16));
  const converted = path.join(root, "compatible.webm");
  fs.writeFileSync(converted, data);
  assert.equal(Number(probe(converted).format.duration), 16);
});

test("saves ordered clips next to a bound source or in the workspace, with safe names and reveal checks", requiresDirectoryPublication, async t => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "clip-folders-")));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const options = { cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(fixture, "workspace"), mediaRoot: path.join(fixture, "media") };
  const workspace = makeWorkspace(options);
  const post = (route, body) => workspace.handle("POST", "/library/" + route, body);
  const bound = path.join(fixture, "素材库"), nested = path.join(bound, "镜头"), empty = path.join(bound, "空目录");
  const source = path.join(nested, "原素材, 版本.mp4"), unrelated = path.join(nested, "文档.txt");
  const job = path.join(options.mediaRoot, "jobs", "fixture");
  const paths = [path.join(job, "片段二.MOV"), path.join(job, "片段一.mp4")];
  for (const dir of [nested, empty, job]) fs.mkdirSync(dir, { recursive: true });
  for (const file of [source, unrelated, ...paths]) fs.writeFileSync(file, path.basename(file));
  const { items } = await post("folders/add", { category: "video", path: bound });
  const sourceAssetId = items[0].id;
  const save = overrides => post("save-folder", { paths, folderName: " ..CON .片段. ", sourceAssetId, ...overrides });
  await assert.rejects(save({ paths: [paths[0], source] }), { code: "export_path_rejected" });
  await assert.rejects(save({ folderName: "..." }), { code: "folder_name_required" });
  await assert.rejects(save({ category: "invalid" }), { code: "library_category_required" });
  assert.deepEqual(fs.readdirSync(nested).sort(), [path.basename(source), path.basename(unrelated)].sort());
  const first = await save();
  const second = await save();
  assert.deepEqual([first.folderPath, first.folderName, first.count], [path.join(nested, "_CON .片段"), "_CON .片段", 2]);
  assert.equal(second.folderName, "_CON .片段-2");
  assert.deepEqual(second.library.folderLists.video, [bound]);
  assert.equal(second.library.folders.find(folder => folder.path === first.folderPath).count, 2);
  const [one, two] = fs.readdirSync(first.folderPath).sort();
  assert.deepEqual([one, two], ["_CON .片段_001.MOV", "_CON .片段_002.mp4"]);
  assert.deepEqual([one, two].map(file => fs.readFileSync(path.join(first.folderPath, file), "utf8")), paths.map(file => path.basename(file)));
  const fallback = await save({ sourceAssetId: undefined, folderName: "片段:/输出" });
  assert.equal(fallback.folderPath, path.join(options.dataRoot, "assets", "clips", "片段__输出"));
  assert.deepEqual(fallback.library.folderLists.video, [bound, fallback.folderPath]);
  assert.deepEqual(await makeWorkspace(options).handle("GET", "/library"), fallback.library);

  const injected = makeWorkspace({ ...options, copyExecutor: executeCopyBatch });
  const partial = path.join(nested, "部分保存");
  let failedCopies = 0;
  observeCopyTargets(t, { before(target) {
    if (sameDirectoryEntry(target, path.join(partial, "部分保存_002.mp4"))) {
      failedCopies++;
      throw Object.assign(new Error("模拟复制失败"), { code: "EIO" });
    }
  } });
  const published = path.join(partial, "部分保存_001.MOV");
  await assert.rejects(injected.handle("POST", "/library/save-folder", { paths, folderName: "部分保存", sourceAssetId }), {
    code: "export_write_failed", committed: "partial",
    data: { writtenPaths: [published], failedPath: path.join(partial, "部分保存_002.mp4"), createdDirectories: [partial], reason: "EIO" },
  });
  assert.equal(failedCopies, 1);
  assert.equal(fs.readFileSync(published, "utf8"), path.basename(paths[0]));
  for (const file of [empty, unrelated, paths[0], fixture]) await assert.rejects(post("reveal", { path: file }), { code: "asset_missing" });
  const open = t.mock.method(childProcess, "spawn", () => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  for (const file of [bound, source, first.folderPath]) assert.deepEqual(await post("reveal", { path: file }), { revealed: true });
  assert.deepEqual(open.mock.calls.map(({ arguments: [command, args, options] }) =>
    [path.basename(command), args, options.shell, options.windowsVerbatimArguments]), [
    ["explorer.exe", [bound], undefined, undefined], ["explorer.exe", [`/select,"${source}"`], undefined, true],
    ["explorer.exe", [first.folderPath], undefined, undefined],
  ]);
});

const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4i0AAAAASUVORK5CYII=", "base64");

test("异步预设参考图等待 PNG 写完，只读工作区分配的文件", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "frame-ready-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = makeWorkspace({ cepRoot: root, dataRoot: path.join(root, "workspace") });
  const { paths: [rawPath] } = await workspace.handle("POST", "/workspace/paths", { extension: "png" });
  const ready = rawPath => workspace.handle("POST", "/workspace/preset-frame", { rawPath });
  await assert.rejects(ready(path.join(root, "outside.png")), { code: "render_path_rejected" });
  let done = false;
  const result = ready(rawPath).then(row => { done = true; return row; });
  fs.writeFileSync(rawPath, tinyPng.subarray(0, -12));
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.equal(done, false);
  fs.appendFileSync(rawPath, tinyPng.subarray(-12));
  assert.deepEqual(await result, { path: rawPath });
  assert.deepEqual(await ready(rawPath), { path: rawPath });
  assert.deepEqual(fs.readFileSync(rawPath), tinyPng);
});

test("preset image persistence validates AE PNG paths, enforces the fallback byte limit and prefers video", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "preset-images-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { existsSync } = fs;
  const ffmpeg = process.env.AELOC_CEP_FFMPEG || path.join(root, "runtime", "media", "ffmpeg.exe");
  t.mock.method(fs, "existsSync", file => file !== ffmpeg && existsSync(file));
  const options = { cepRoot: root, dataRoot: path.join(root, "workspace") };
  const workspace = makeWorkspace(options);
  const post = (route, body) => workspace.handle("POST", route, body);
  const { savedId: id, savedPath } = await post("/library/presets/save", { name: "暗角", preset: { version: 1, effects: [], transforms: [] } });
  const [outside, video] = [path.join(root, "原图.png"), path.join(root, "预览.mp4")];
  fs.writeFileSync(outside, tinyPng);
  fs.writeFileSync(video, "video");
  const save = rawPath => post("/library/save-preset-image", { id, rawPath });
  await assert.rejects(save(outside), { code: "render_path_rejected" });
  const { paths: [raw, oversized, broken] } = await post("/workspace/paths", { extension: "png", count: 3 });
  assert.equal(path.basename(raw), "input-1.png");
  fs.writeFileSync(raw, tinyPng);
  fs.writeFileSync(oversized, Buffer.concat([tinyPng.subarray(0, -12), Buffer.alloc(4_000_000), tinyPng.subarray(-12)]));
  fs.writeFileSync(broken, "not png");
  await assert.rejects(save(oversized), { code: "preset_image_too_large", committed: false });
  await assert.rejects(save(broken), { code: "preset_image_invalid", committed: false });
  assert.ok(!fs.existsSync(path.join(options.dataRoot, "preset-media")));
  const { paths: [aliasPath] } = await post("/workspace/paths", { extension: "png" });
  fs.rmdirSync(path.dirname(aliasPath));
  fs.symlinkSync(path.dirname(raw), path.dirname(aliasPath), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(save(aliasPath), { code: "render_path_rejected" });
  fs.unlinkSync(path.dirname(aliasPath));
  const result = await save(raw);
  const image = result.items.find(row => row.id === id).presetImagePath;
  assert.match(path.basename(image), new RegExp(`^preset-img-${id}-[a-f0-9]+\\.png$`));
  assert.equal(fs.existsSync(raw), false);
  assert.deepEqual(fs.readFileSync(image), tinyPng);
  assert.deepEqual(await makeWorkspace(options).handle("GET", "/library"), result);
  assert.deepEqual(await post("/library/preview", { id }), { kind: "preset", mediaKind: "image", path: image });
  assert.deepEqual(await post("/library/thumbnail", { id, path: savedPath }), { path: image });
  await post("/library/update", { id, presetVideoPath: video });
  assert.deepEqual(await post("/library/preview", { id }), { kind: "preset", mediaKind: "video", path: video });
  fs.unlinkSync(video);
  assert.deepEqual(await post("/library/preview", { id }), { kind: "preset", mediaKind: "image", path: image });
});

test("HTTP preset media reports committed metadata even when the temporary AE render is locked", async t => {
  const { dataRoot, restart, send, readJson } = uiStateFixture(t);
  await restart();
  const preset = path.join(dataRoot, "test.ffx");
  fs.writeFileSync(preset, "preset");
  const { data: { items: [{ id }] } } = await send({ paths: [preset] }, "/library/add");
  const { data: { paths: [rawPath] } } = await send({ extension: "png" }, "/workspace/paths");
  fs.writeFileSync(rawPath, tinyPng);
  const { unlink } = fs.promises;
  let denials = 0;
  t.mock.method(fs.promises, "unlink", async file => {
    if (!sameDirectoryEntry(file, rawPath)) return unlink(file);
    denials++;
    assert.ok(readJson("workspace.json").metadata[id].presetImagePath, "metadata must commit before cleanup");
    throw Object.assign(new Error("AE is still using the render"), { code: "EBUSY" });
  });
  const warn = t.mock.method(console, "warn", () => {});
  const result = await send({ id, rawPath }, "/library/save-preset-image");
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.ok, true);
  assert.match(result.data.cleanupWarning, /已保存.*未能清理/);
  assert.equal(denials, 1);
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(fs.existsSync(rawPath));
  const image = result.data.items.find(row => row.id === id).presetImagePath;
  assert.equal(image, readJson("workspace.json").metadata[id].presetImagePath);
  assert.ok(fs.statSync(image).size > 0);
  assert.equal((await send(undefined, "/library")).data.items.find(row => row.id === id).presetImagePath, image);
});

test("batch sequence export identifies the failed frame without deleting a competing target", requiresDirectoryPublication, async t => {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "export-frames-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mediaRoot = path.join(root, "media"), source = path.join(mediaRoot, "jobs", "demo", "alpha");
  const directory = path.join(root, "export");
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(directory);
  const frames = [1, 2].map(i => path.join(source, `frame-0000000${i}.png`));
  frames.forEach(file => fs.writeFileSync(file, path.basename(file)));
  const workspace = makeWorkspace({ cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(root, "workspace"), mediaRoot,
    copyExecutor: executeCopyBatch });
  const folder = path.join(fs.realpathSync(directory), "alpha-demo");
  const [first, second] = frames.map(file => path.join(folder, path.basename(file)));
  let collisions = 0;
  observeCopyTargets(t, { before(target) {
    if (sameDirectoryEntry(target, second)) {
      collisions++;
      fs.writeFileSync(target, "other writer", { flag: "wx" });
    }
  } });
  await assert.rejects(workspace.handle("POST", "/workspace/export", { directory, paths: [frames[0]], sequences: [frames[0]] }), {
    status: 500, code: "export_write_failed", committed: "partial",
    data: { writtenPaths: [first], failedPath: second, createdDirectories: [folder], reason: "EEXIST" },
  });
  assert.equal(fs.readFileSync(first, "utf8"), path.basename(first));
  assert.equal(collisions, 1);
  assert.equal(fs.readFileSync(second, "utf8"), "other writer");
});

test("sequence export detects a replaced ancestor before copying the next frame", requiresDirectoryPublication, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "export-ancestor-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mediaRoot = path.join(root, "media"), source = path.join(mediaRoot, "jobs", "demo", "alpha");
  const directory = path.join(root, "export"), outside = path.join(root, "outside"), moved = path.join(root, "original");
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(directory);
  fs.mkdirSync(path.join(outside, "alpha-demo"), { recursive: true });
  const frames = [1, 2].map(i => path.join(source, `frame-0000000${i}.png`));
  frames.forEach(file => fs.writeFileSync(file, path.basename(file)));
  const workspace = makeWorkspace({ cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(root, "workspace"), mediaRoot,
    copyExecutor: executeCopyBatch });
  const folder = path.join(directory, "alpha-demo");
  const [first, second] = frames.map(frame => path.join(folder, path.basename(frame)));
  const copies = observeCopyTargets(t, { after(target) {
    if (!sameDirectoryEntry(target, first)) return;
    fs.renameSync(directory, moved);
    fs.symlinkSync(outside, directory, process.platform === "win32" ? "junction" : "dir");
  } });
  await assert.rejects(workspace.handle("POST", "/workspace/export", { directory, paths: [frames[0]], sequences: [frames[0]] }), {
    code: "export_write_failed", committed: "partial",
    data: { writtenPaths: [first], failedPath: second, createdDirectories: [folder], reason: "export_path_rejected" },
  });
  assert.equal(copies.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(path.join(outside, "alpha-demo")), []);
  assert.equal(fs.readFileSync(path.join(moved, "alpha-demo", path.basename(first)), "utf8"), path.basename(first));
});

for (const scenario of ["same-path inode swap during verification", "pre-copy validation", "sequence mkdir validation"]) {
  test(`workspace export reports ${scenario} without writing into the replacement`, {
    skip: scenario === "sequence mkdir validation" && process.platform !== "win32",
  }, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "export-recheck-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const mediaRoot = path.join(root, "media"), source = path.join(mediaRoot, "jobs", "demo");
    const directory = path.join(root, "export"), moved = path.join(root, "original");
    const frame = path.join(source, "alpha", "frame-00000001.png");
    const sources = [path.join(source, "first.mp4"), path.join(source, "second.mp4"), frame];
    fs.mkdirSync(path.dirname(frame), { recursive: true });
    fs.mkdirSync(directory);
    sources.forEach(file => fs.writeFileSync(file, path.basename(file)));
    const workspace = makeWorkspace({ cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(root, "workspace"), mediaRoot,
      copyExecutor: executeCopyBatch });
    const first = path.join(directory, "first.mp4"), second = path.join(directory, "second.mp4");
    const sequence = path.join(directory, "alpha-demo");
    const beforeCopy = scenario === "pre-copy validation", mixed = scenario === "sequence mkdir validation";
    const realpath = fs.realpathSync.native, mkdir = fs.mkdirSync;
    let swapped = false;
    const replace = () => {
      const ino = fs.lstatSync(directory, { bigint: true }).ino;
      fs.renameSync(directory, moved);
      mkdir(directory);
      assert.notEqual(fs.lstatSync(directory, { bigint: true }).ino, ino);
      assert.equal(realpath(directory), directory, "the physical path string is unchanged");
      swapped = true;
    };
    let firstClosed = false;
    const copied = observeCopyTargets(t, { after(target) {
      if (!sameDirectoryEntry(target, first)) return;
      firstClosed = true;
      if (mixed) replace();
    } });
    if (beforeCopy) {
      const lstat = fs.promises.lstat;
      t.mock.method(fs.promises, "lstat", async (file, ...args) => {
        if (!swapped && sameDirectoryEntry(file, first)) replace(); // After the preflight directory snapshot.
        return lstat(file, ...args);
      });
    } else if (!mixed) {
      t.mock.method(fs.realpathSync, "native", file => {
        if (firstClosed && !swapped && sameDirectoryEntry(file, directory)) replace();
        return realpath(file); // Old lstat passed; the post-realpath lstat must reject.
      });
    }
    const made = t.mock.method(fs, "mkdirSync");
    await assert.rejects(workspace.handle("POST", "/workspace/export", {
      directory, paths: beforeCopy ? [sources[0]] : [sources[0], mixed ? frame : sources[1]], sequences: mixed ? [frame] : [],
    }), { code: "export_write_failed", committed: beforeCopy ? false : "partial", data: {
      writtenPaths: beforeCopy ? [] : [first], createdDirectories: [],
      failedPath: beforeCopy ? first : mixed ? path.join(sequence, path.basename(frame)) : second,
      ...(mixed && { failedDirectory: sequence }), reason: "export_path_rejected",
    } });
    assert.ok(swapped);
    assert.equal(copied.mock.callCount(), beforeCopy ? 0 : 1);
    assert.equal(made.mock.calls.some(({ arguments: [target] }) => target === sequence), false);
    assert.deepEqual(fs.readdirSync(directory), []);
    assert.deepEqual(fs.readdirSync(moved), beforeCopy ? [] : [path.basename(first)]);
  });
}

for (const scenario of ["first target", "after a completed copy", "target handle on a different device"]) {
  test(`workspace export rechecks the parent and target handle before writing (${scenario})`, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "export-open-race-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const mediaRoot = path.join(root, "media"), source = path.join(mediaRoot, "jobs", "demo");
    const directory = path.join(root, "export"), moved = path.join(root, "verified-parent");
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(directory);
    const partial = scenario === "after a completed copy", wrongDevice = scenario === "target handle on a different device";
    const names = partial ? ["first.mp4", "second.mp4"] : ["first.mp4"];
    const paths = names.map(name => path.join(source, name));
    paths.forEach(file => fs.writeFileSync(file, "source"));
    const [first, failedPath] = [path.join(directory, names[0]), path.join(directory, names.at(-1))];
    const parent = fs.lstatSync(directory, { bigint: true });
    const written = [], closed = [];
    let swapped = false, openedTarget, deviceMismatches = 0;
    const fstatSync = fs.fstatSync;
    t.mock.method(fs, "fstatSync", (fd, options) => {
      const stat = fstatSync(fd, options);
      if (!wrongDevice || fd !== openedTarget) return stat;
      deviceMismatches++;
      return { ...stat, dev: stat.dev + 1n };
    });
    observeCopyTargets(t, {
      before(target) {
        if (wrongDevice || !sameDirectoryEntry(target, failedPath)) return;
        // The worker has just verified the old parent and is about to open.
        fs.renameSync(directory, moved);
        fs.mkdirSync(directory);
        assert.notEqual(fs.lstatSync(directory, { bigint: true }).ino, parent.ino);
        swapped = true;
      },
      after: target => closed.push(target),
      write(target, fd, writeSync, ...args) { written.push(target); return writeSync(fd, ...args); },
    });
    const openSync = fs.openSync;
    t.mock.method(fs, "openSync", (target, flags, ...args) => {
      const fd = openSync(target, flags, ...args);
      if (flags === exclusiveWrite && sameDirectoryEntry(target, failedPath)) openedTarget = fd;
      return fd;
    });
    const workspace = makeWorkspace({ cepRoot: root, dataRoot: path.join(root, "workspace"), mediaRoot, copyExecutor: executeCopyBatch });
    await assert.rejects(workspace.handle("POST", "/workspace/export", { directory, paths }), {
      code: "export_write_failed", committed: partial ? "partial" : "unknown",
      data: { writtenPaths: partial ? [first] : [], createdDirectories: [], failedPath, reason: "export_path_rejected" },
    });
    assert.equal(swapped, !wrongDevice);
    assert.equal(deviceMismatches, wrongDevice ? 1 : 0);
    assert.deepEqual(closed, partial ? [first, failedPath] : [failedPath]);
    assert.deepEqual(written, partial ? [first] : []);
    assert.deepEqual(fs.readdirSync(directory), [path.basename(failedPath)]);
    assert.equal(fs.statSync(failedPath).size, 0, "leave an empty unconfirmed entry, never copied bytes");
    if (partial) assert.equal(fs.readFileSync(path.join(moved, names[0]), "utf8"), "source");
  });
}

for (const [route, committed] of [["/workspace/export", "partial"], ["/library/save", "unknown"],
  ["/library/save", "partial"], ["/library/save-folder", "partial"]]) {
  test(`${route} reports a truncated first copy separately (${committed})`, committed === "unknown" ? {} : requiresDirectoryPublication, async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "failed-copy-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const mediaRoot = path.join(root, "media"), dataRoot = path.join(root, "workspace");
    const source = path.join(mediaRoot, "jobs", "demo", "alpha"), directory = path.join(root, "export");
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(directory);
    const frame = path.join(source, "frame-00000001.png"), video = path.join(source, "clip.mp4");
    for (const file of [frame, video]) fs.writeFileSync(file, "complete source");
    const workspace = makeWorkspace({ cepRoot: path.resolve(__dirname, ".."), dataRoot, mediaRoot, copyExecutor: executeCopyBatch });
    const assets = path.join(dataRoot, "assets"), videos = path.join(assets, "video");
    fs.mkdirSync(committed === "unknown" ? videos : dataRoot, { recursive: true });
    const exportSequence = route === "/workspace/export", saveFolder = route === "/library/save-folder";
    const clips = path.join(assets, "clips", "Scenes"), sequence = path.join(directory, "alpha-demo");
    const target = exportSequence ? path.join(sequence, path.basename(frame)) :
      saveFolder ? path.join(clips, "Scenes_001.mp4") : path.join(videos, path.basename(video));
    const body = exportSequence ? { directory, paths: [frame], sequences: [frame] } : { paths: [video], folderName: "Scenes" };
    const copyFile = observeCopyTargets(t, { write(dest, fd, writeSync) {
      assert.ok(sameDirectoryEntry(dest, target));
      writeSync(fd, "truncated");
      throw Object.assign(new Error("disk write failed"), { code: "EIO" });
    } });
    const createdDirectories = exportSequence ? [sequence] : saveFolder ? [assets, path.dirname(clips), clips] :
      committed === "partial" ? [assets, videos] : [];
    await assert.rejects(workspace.handle("POST", route, body), {
      status: 500, code: "export_write_failed", committed,
      data: { writtenPaths: [], failedPath: target, createdDirectories, reason: "EIO" },
    });
    assert.equal(copyFile.mock.callCount(), 1);
    assert.equal(fs.readFileSync(target, "utf8"), "truncated", "do not remove an unconfirmed target");
    for (const created of createdDirectories) assert.ok(fs.statSync(created).isDirectory());
  });
}

for (const route of ["/library/save", "/library/save-folder"]) {
  function exportFixture(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "library-partial-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const mediaRoot = path.join(root, "media"), dataRoot = path.join(root, "workspace");
    const source = path.join(mediaRoot, "jobs", "demo");
    fs.mkdirSync(source, { recursive: true });
    const paths = ["first.mp4", "second.mp4"].map(file => path.join(source, file));
    paths.forEach(file => fs.writeFileSync(file, "source"));
    const workspace = makeWorkspace({ cepRoot: path.resolve(__dirname, ".."), dataRoot, mediaRoot, copyExecutor: executeCopyBatch });
    fs.mkdirSync(dataRoot); // These cases isolate writes below an existing workspace root.
    const assets = path.join(dataRoot, "assets"), parent = path.join(assets, route.endsWith("folder") ? "clips" : "video");
    const directory = route.endsWith("folder") ? path.join(parent, "Scenes") : parent;
    const targets = paths.map((file, i) => path.join(directory, route.endsWith("folder") ? `Scenes_00${i + 1}.mp4` : path.basename(file)));
    return { root, assets, parent, directory, targets, save: () => workspace.handle("POST", route, { paths, folderName: "Scenes" }) };
  }

  test(`${route} never rolls back an already published path replaced by another writer`, requiresDirectoryPublication, async t => {
    const { assets, parent, directory, targets: [first, failedPath], save } = exportFixture(t);
    let faults = 0;
    observeCopyTargets(t, { before(target) {
      if (!sameDirectoryEntry(target, failedPath)) return;
      faults++;
      fs.renameSync(first, first + ".moved");
      fs.writeFileSync(first, "external replacement", { flag: "wx" });
      throw Object.assign(new Error("copy failed"), { code: "EIO" });
    } });
    const createdDirectories = parent === directory ? [assets, parent] : [assets, parent, directory];
    await assert.rejects(save(), { code: "export_write_failed", committed: "partial",
      data: { writtenPaths: [first], failedPath, createdDirectories, reason: "EIO" } });
    assert.equal(faults, 1);
    assert.equal(fs.readFileSync(first, "utf8"), "external replacement");
    assert.equal(fs.readFileSync(first + ".moved", "utf8"), "source");
  });

  for (const replacement of ["directory link", "different inode"]) {
    test(`${route} stops a batch after a ${replacement} replaces the destination`, requiresDirectoryPublication, async t => {
      const { root, assets, parent, directory, targets: [first, failedPath], save } = exportFixture(t);
      const outside = path.join(root, "outside"), moved = path.join(root, "original");
      fs.mkdirSync(outside);
      const copies = observeCopyTargets(t, { after(target) {
        if (!sameDirectoryEntry(target, first)) return;
        fs.renameSync(directory, moved);
        if (replacement === "directory link") fs.symlinkSync(outside, directory, process.platform === "win32" ? "junction" : "dir");
        else fs.mkdirSync(directory);
      } });
      const createdDirectories = parent === directory ? [assets, parent] : [assets, parent, directory];
      await assert.rejects(save(), { code: "export_write_failed", committed: "partial",
        data: { writtenPaths: [first], failedPath, createdDirectories, reason: "export_path_rejected" } });
      assert.equal(copies.mock.callCount(), 1);
      assert.deepEqual(fs.readdirSync(outside), []);
      assert.deepEqual(fs.readdirSync(directory), []);
      assert.equal(fs.readFileSync(path.join(moved, path.basename(first)), "utf8"), "source");
    });
  }

  test(`${route} reports each created parent when a later mkdir runs out of space`, requiresDirectoryPublication, async t => {
    const { assets, parent, save } = exportFixture(t);
    const created = [], full = () => Object.assign(new Error("no space"), { code: "ENOSPC" });
    const mkdtemp = fs.mkdtempSync, rename = fs.renameSync;
    let denied = 0;
    t.mock.method(fs, "mkdtempSync", (prefix, ...options) => {
      if (sameDirectoryEntry(prefix, path.join(assets, ".aeloc-dir-"))) { denied++; throw full(); }
      return mkdtemp(prefix, ...options);
    });
    t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      created.push(to);
    });
    await assert.rejects(save(), { code: "export_write_failed", committed: "partial",
      data: { writtenPaths: [], createdDirectories: [assets], reason: "ENOSPC" } });
    assert.equal(denied, 1);
    assert.deepEqual(created, [assets]);
    assert.ok(fs.statSync(assets).isDirectory());
    assert.ok(!fs.existsSync(parent));
  });
}

for (const scenario of ["reuse", "replaced", "external insertion"]) {
  test(`/library/save verifies shared assets across video and image subplans (${scenario})`, requiresDirectoryPublication, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "mixed-save-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const mediaRoot = path.join(root, "media"), dataRoot = path.join(root, "workspace");
    const source = path.join(mediaRoot, "jobs", "demo"), assets = path.join(dataRoot, "assets");
    const [video, image] = ["video", "image"].map(kind => path.join(assets, kind));
    const paths = ["first.mp4", "second.png"].map(file => path.join(source, file));
    fs.mkdirSync(source, { recursive: true });
    paths.forEach(file => fs.writeFileSync(file, "source"));
    if (scenario !== "reuse") fs.mkdirSync(dataRoot); // Reuse also exercises safe publication of a missing root.
    const workspace = makeWorkspace({ cepRoot: root, dataRoot, mediaRoot,
      copyExecutor: scenario === "reuse" ? undefined : executeCopyBatch });
    const save = () => workspace.handle("POST", "/library/save", { paths });
    if (scenario === "reuse") {
      assert.deepEqual((await save()).items.map(({ path }) => path).sort(),
        [path.join(video, "first.mp4"), path.join(image, "second.png")].sort());
      return;
    }
    const mkdir = fs.mkdirSync, rename = fs.renameSync, realpath = fs.realpathSync.native, moved = path.join(root, "original-assets");
    let inserted = 0, videoChecks = 0;
    if (scenario === "external insertion") {
      t.mock.method(fs, "renameSync", (from, to) => {
        if (sameDirectoryEntry(to, assets)) { inserted++; mkdir(to); } // After the absence check, before publication.
        return rename(from, to);
      });
    }
    t.mock.method(fs.realpathSync, "native", directory => {
      // The first check captures the newly made video; the next check of the
      // shared parent (before image) is intercepted just after that capture.
      if (sameDirectoryEntry(directory, video)) videoChecks++;
      if (scenario === "replaced" && sameDirectoryEntry(directory, assets) && videoChecks === 1) {
        fs.renameSync(assets, moved);
        mkdir(assets);
        videoChecks++;
      }
      return realpath(directory);
    });
    const replaced = scenario === "replaced";
    await assert.rejects(save(), failure => {
      assert.equal(failure.code, "export_write_failed");
      assert.equal(failure.committed, replaced ? "partial" : false);
      assert.deepEqual(failure.data.writtenPaths, []);
      assert.deepEqual(failure.data.createdDirectories, replaced ? [assets, video] : []);
      assert.ok((replaced ? ["export_path_rejected"] : ["EEXIST", "EPERM"]).includes(failure.data.reason));
      return true;
    });
    assert.deepEqual(fs.readdirSync(assets), []);
    assert.deepEqual(fs.readdirSync(dataRoot), ["assets"], "failed publication must leave no scratch directory");
    if (replaced) assert.deepEqual(fs.readdirSync(moved), ["video"]);
    else assert.equal(inserted, 1);
  });
}

for (const window of ["first preflight lstat", "directory publication"]) {
  test(`/library/save rejects a same-path parent replacement at ${window}`, window === "directory publication" ? requiresDirectoryPublication : {}, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "save-parent-race-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const mediaRoot = path.join(root, "media"), dataRoot = path.join(root, "workspace");
    const job = path.join(mediaRoot, "jobs", "demo"), assets = path.join(dataRoot, "assets"), moved = path.join(root, "renamed-assets");
    const paths = ["video.mp4", "image.png"].map(name => path.join(job, name));
    fs.mkdirSync(job, { recursive: true });
    paths.forEach(file => fs.writeFileSync(file, "source"));
    const copyExecutor = t.mock.fn(executeCopyBatch);
    const workspace = makeWorkspace({ cepRoot: root, dataRoot, mediaRoot, copyExecutor });
    fs.mkdirSync(dataRoot);
    const rename = fs.renameSync;
    let swaps = 0;
    const swap = () => {
      swaps++;
      const first = fs.lstatSync(assets, { bigint: true });
      rename(assets, moved);
      fs.mkdirSync(assets);
      assert.notEqual(fs.lstatSync(assets, { bigint: true }).ino, first.ino);
    };
    if (window === "first preflight lstat") {
      fs.mkdirSync(assets);
      const lstat = fs.promises.lstat;
      t.mock.method(fs.promises, "lstat", async (file, ...options) => {
        const first = await lstat(file, ...options);
        if (!swaps && sameDirectoryEntry(file, assets)) {
          assert.equal(typeof first.ino, "bigint");
          swap();
        }
        return first;
      });
      await assert.rejects(workspace.handle("POST", "/library/save", { paths }), { code: "export_path_rejected", committed: false });
      assert.equal(copyExecutor.mock.callCount(), 0);
    } else {
      t.mock.method(fs, "renameSync", (from, to) => {
        rename(from, to);
        if (sameDirectoryEntry(to, assets)) swap(); // Before the first lstat under the public name.
      });
      await assert.rejects(workspace.handle("POST", "/library/save", { paths }), {
        code: "export_write_failed", committed: "partial",
        data: { writtenPaths: [], createdDirectories: [assets], reason: "export_path_rejected" },
      });
      assert.equal(copyExecutor.mock.callCount(), 1);
    }
    assert.equal(swaps, 1);
    assert.deepEqual(fs.readdirSync(assets), []);
    assert.deepEqual(fs.readdirSync(moved), []);
    assert.deepEqual(fs.readdirSync(dataRoot), ["assets"]);
  });
}

test("/library/save rejects a source retargeted outside the jobs boundary during metadata resolution", async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "save-source-race-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, "workspace"), mediaRoot = path.join(root, "media");
  const job = path.join(mediaRoot, "jobs", "demo"), outside = path.join(root, "outside");
  const file = path.join(job, "clip.mp4");
  fs.mkdirSync(job, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(file, "artifact");
  fs.writeFileSync(path.join(outside, "clip.mp4"), "not an artifact");
  const copyExecutor = t.mock.fn(executeCopyBatch);
  const workspace = makeWorkspace({ cepRoot: root, dataRoot, mediaRoot, copyExecutor });
  const realpath = fs.promises.realpath;
  let lookups = 0;
  t.mock.method(fs.promises, "realpath", async (entry, ...options) => {
    if (sameDirectoryEntry(entry, file) && ++lookups === 2) {
      fs.renameSync(job, job + "-old");
      fs.symlinkSync(outside, job, process.platform === "win32" ? "junction" : "dir");
      assert.equal(await realpath(file), path.join(outside, "clip.mp4"));
    }
    return realpath(entry, ...options);
  });
  await assert.rejects(workspace.handle("POST", "/library/save", { paths: [file] }), { code: "export_path_rejected", committed: false });
  assert.equal(lookups, 2);
  assert.equal(copyExecutor.mock.callCount(), 0);
  assert.equal(fs.existsSync(dataRoot), false);
});

for (const window of ["second stat", "after metadata stat", "worker source open", "after verified open"]) {
  test(`/library/save pins the media artifact at ${window}`, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "save-source-identity-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataRoot = path.join(root, "workspace"), mediaRoot = path.join(root, "media");
    const job = path.join(mediaRoot, "jobs", "demo"), dest = path.join(dataRoot, "assets", "video");
    const file = path.join(job, "clip.mp4"), target = path.join(dest, "clip.mp4");
    fs.mkdirSync(job, { recursive: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(file, "verified original");
    const copyExecutor = t.mock.fn(executeCopyBatch);
    const workspace = makeWorkspace({ cepRoot: root, dataRoot, mediaRoot, copyExecutor });
    const { realpath, stat } = fs.promises;
    const { openSync, closeSync } = fs;
    let resolutions = 0, stats = 0, sourceFd, replacements = 0;
    const closed = t.mock.fn();
    function replace() {
      replacements++;
      assert.ok(resolutions >= 2, "both source realpaths already returned the canonical path");
      fs.renameSync(file, file + ".old"); // Same canonical pathname, different file identity.
      fs.writeFileSync(file, "replacement must not be copied");
    }
    t.mock.method(fs.promises, "realpath", async (entry, ...args) => {
      const resolved = await realpath(entry, ...args);
      if (sameDirectoryEntry(entry, file)) { assert.equal(resolved, file); resolutions++; }
      return resolved;
    });
    t.mock.method(fs.promises, "stat", async (entry, ...args) => {
      const second = sameDirectoryEntry(entry, file) && ++stats === 2;
      if (second && window === "second stat") replace();
      const info = await stat(entry, ...args);
      if (second && window === "after metadata stat") replace();
      return info;
    });
    t.mock.method(fs, "openSync", (entry, flags, ...args) => {
      if (flags === (fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0)) && sameDirectoryEntry(entry, file)) {
        if (window === "worker source open") replace(); // After the worker's source realpath too.
        return sourceFd = openSync(entry, flags, ...args);
      }
      if (window === "after verified open" && flags === exclusiveWrite && sameDirectoryEntry(entry, target)) replace();
      return openSync(entry, flags, ...args);
    });
    t.mock.method(fs, "closeSync", fd => {
      if (fd === sourceFd) { closed(); sourceFd = undefined; }
      closeSync(fd);
    });
    const pending = workspace.handle("POST", "/library/save", { paths: [file] });
    if (window === "after verified open") {
      await pending;
      assert.equal(fs.readFileSync(target, "utf8"), "verified original");
    } else {
      await assert.rejects(pending, window === "worker source open" ? {
        code: "export_write_failed", committed: false,
        data: { writtenPaths: [], createdDirectories: [], failedPath: target, reason: "export_source_rejected" },
      } : { code: "export_source_rejected", committed: false });
      assert.deepEqual(fs.readdirSync(dest), []);
    }
    assert.equal(stats, 2);
    assert.equal(replacements, 1);
    assert.equal(copyExecutor.mock.callCount(), window.includes("stat") ? 0 : 1);
    assert.equal(closed.mock.callCount(), window.includes("stat") ? 0 : 1);
  });
}

for (const phase of ["preflight", "worker"]) {
  test(`source open uses nonblocking flags and closes a non-regular handle (${phase})`, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "source-fifo-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const mediaRoot = path.join(root, "media"), job = path.join(mediaRoot, "jobs", "demo"), directory = path.join(root, "export");
    fs.mkdirSync(job, { recursive: true });
    fs.mkdirSync(directory);
    const file = path.join(job, "clip.mp4"), target = path.join(directory, "clip.mp4");
    fs.writeFileSync(file, "source");
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
    const { openSync, closeSync, fstatSync } = fs, open = fs.promises.open;
    const inspected = t.mock.fn(), closed = t.mock.fn(), worker = phase === "worker";
    let sourceFd;
    // Model a FIFO arriving at open: path checks saw a regular file, while
    // fstat on the opened handle reports a non-file (also runnable on Windows).
    t.mock.method(fs.promises, "open", async (entry, flags, ...args) => {
      if (!sameDirectoryEntry(entry, file)) return open(entry, flags, ...args);
      assert.equal(flags, openFlags);
      const handle = await open(entry, flags, ...args);
      if (!worker) {
        sourceFd = handle.fd;
        const close = handle.close;
        t.mock.method(handle, "close", async () => { await close(); closed(); });
      }
      return handle;
    });
    t.mock.method(fs, "openSync", (entry, flags, ...args) => {
      if (!sameDirectoryEntry(entry, file)) return openSync(entry, flags, ...args);
      assert.equal(flags, openFlags);
      return sourceFd = openSync(entry, flags, ...args);
    });
    t.mock.method(fs, "fstatSync", (fd, options) => {
      const stat = fstatSync(fd, options);
      if (fd !== sourceFd) return stat;
      assert.deepEqual(options, { bigint: true });
      inspected();
      return { ...stat, isFile: () => false, isFIFO: () => true };
    });
    t.mock.method(fs, "closeSync", fd => {
      closeSync(fd);
      if (worker && fd === sourceFd) closed();
    });
    const copyExecutor = t.mock.fn(executeCopyBatch);
    const workspace = makeWorkspace({ cepRoot: root, dataRoot: path.join(root, "workspace"), mediaRoot, copyExecutor });
    await assert.rejects(workspace.handle("POST", "/workspace/export", { directory, paths: [file] }), worker ? {
      code: "export_write_failed", committed: false,
      data: { writtenPaths: [], createdDirectories: [], failedPath: target, reason: "export_source_rejected" },
    } : { code: "export_source_rejected", committed: false });
    assert.equal(inspected.mock.callCount(), 1);
    assert.equal(closed.mock.callCount(), 1);
    assert.equal(copyExecutor.mock.callCount(), worker ? 1 : 0);
    assert.deepEqual(fs.readdirSync(directory), []);
  });
}

test("copy drain discards a late read-only open and still closes its handle", { timeout: 5000 }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "drain-open-")));
  const mediaRoot = path.join(root, "media"), job = path.join(mediaRoot, "jobs", "demo");
  const file = path.join(job, "clip.mp4"), dataRoot = path.join(root, "workspace");
  fs.mkdirSync(job, { recursive: true });
  fs.writeFileSync(file, "source");
  const controller = new AbortController(), worker = t.mock.fn();
  const entered = Promise.withResolvers(), opened = Promise.withResolvers();
  const closed = Promise.withResolvers(), close = t.mock.fn(closed.resolve);
  const { open } = fs.promises;
  t.mock.method(fs.promises, "open", (target, ...args) => {
    if (!sameDirectoryEntry(target, file)) return open(target, ...args);
    entered.resolve();
    return opened.promise;
  });
  const handle = { close, get fd() { assert.fail("an open completed after drain must not inspect the file"); } };
  t.after(() => { opened.resolve(handle); fs.rmSync(root, { recursive: true, force: true }); });
  const workspace = makeWorkspace({ cepRoot: root, dataRoot, mediaRoot, copyExecutor: worker, drainSignal: controller.signal });
  const request = workspace.handle("POST", "/library/save", { paths: [file] });
  const rejected = assert.rejects(request, { status: 503, code: "service_draining", committed: false });
  await Promise.race([entered.promise, rejected.then(() => assert.fail("expected a pending open"))]);
  controller.abort();
  await Promise.all([rejected, workspace.beginCopyDrain()]);
  assert.equal(close.mock.callCount(), 0);
  opened.resolve(handle);
  await closed.promise;
  assert.equal(close.mock.callCount(), 1);
  assert.equal(worker.mock.callCount(), 0);
  assert.equal(fs.existsSync(dataRoot), false);
});

test("case probing skips an existing numeric or Chinese-only child without skipping its descendants", t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "case-probe-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const parent = path.join(root, "目录");
  const child = path.join(parent, "子目录-123");
  const mixed = path.join(child, "MixedCase");
  fs.mkdirSync(mixed, { recursive: true });
  const { spawnSync } = childProcess;
  const probe = t.mock.method(childProcess, "spawnSync", (file, args, options) => spawnSync(file, args, options));
  const result = resolveWorkspaceIdentity(mixed);
  assert.equal(result.root, mixed);
  assert.equal(resolveWorkspaceIdentity(child).key, path.dirname(result.key));
  assert.ok(!probe.mock.calls.some(({ arguments: [, args] }) =>
    args[1] === "queryCaseSensitiveInfo" && sameDirectoryEntry(args[2], parent)));
});

test("Windows identity applies each parent's rule before and after creation without changing I/O spelling", {
  skip: process.platform !== "win32",
}, t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "path-key-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const parent = path.join(root, "PhysicalParent"), child = path.join(parent, "CaseProfile");
  fs.mkdirSync(parent);
  // Model a sensitive parent and newly created children that inherit its rule.
  const { readdirSync } = fs, { spawnSync } = childProcess;
  let childSensitive = true, deniedListings = 0;
  const rule = directory => sameDirectoryEntry(directory, parent) ? true : sameDirectoryEntry(directory, child) ? childSensitive : undefined;
  t.mock.method(fs, "readdirSync", (directory, ...args) => {
    if (rule(directory) !== undefined) { deniedListings++; throw Object.assign(new Error("not listable"), { code: "EPERM" }); }
    return readdirSync(directory, ...args);
  });
  t.mock.method(childProcess, "spawnSync", (file, args, options) => {
    const directory = args[2], sensitive = rule(directory);
    if (args[1] !== "queryCaseSensitiveInfo" || sensitive === undefined) return spawnSync(file, args, options);
    return { status: 0, stdout: Buffer.from(`Case sensitive attribute on directory ${directory} is ${sensitive ? "enabled" : "disabled"}.`) };
  });
  const requested = path.join(child, "TasKs"), parentKey = resolveWorkspaceIdentity(parent).key;
  assert.match(parentKey, /^[a-z]:.*[\\/]physicalparent$/);
  const before = resolveWorkspaceIdentity(path.toNamespacedPath(requested));
  assert.deepEqual(before, { root: requested, key: path.join(parentKey, "CaseProfile", "TasKs") });
  assert.notEqual(resolveWorkspaceIdentity(path.join(parent, "caseprofile", "TasKs")).key, before.key);
  fs.mkdirSync(requested, { recursive: true });
  assert.deepEqual(resolveWorkspaceIdentity(requested), before);

  // An existing child can have a different rule from its own parent.
  childSensitive = false;
  assert.deepEqual(resolveWorkspaceIdentity(requested), { root: requested, key: path.join(parentKey, "CaseProfile", "tasKs") });
  assert.notEqual(resolveWorkspaceIdentity(path.join(child, "Tasks")).key, resolveWorkspaceIdentity(requested).key);
  assert.ok(deniedListings > 0);
});

test("Windows identity queries a non-listable parent once and rejects ambiguous missing election paths", {
  skip: process.platform !== "win32",
}, t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "path-acl-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requested = path.join(root, "MixedCase"), alias = path.join(root, "mixedcase");
  const { readdirSync } = fs, { spawnSync } = childProcess;
  let confirmed = true;
  t.mock.method(fs, "readdirSync", (directory, ...args) => {
    if (sameDirectoryEntry(directory, root)) throw Object.assign(new Error("not listable"), { code: "EACCES" });
    return readdirSync(directory, ...args);
  });
  const query = t.mock.fn(() => confirmed ? {
    status: 0, stdout: Buffer.from(`Case sensitive attribute on directory ${root} is disabled.`),
  } : { status: 1 });
  t.mock.method(childProcess, "spawnSync", (file, args, options) => args[1] === "queryCaseSensitiveInfo" && sameDirectoryEntry(args[2], root)
    ? query() : spawnSync(file, args, options));
  const cache = new Map();
  const before = resolveWorkspaceIdentity(requested, undefined, cache);
  assert.equal(before.root, requested);
  assert.deepEqual(resolveWorkspaceIdentity(alias, undefined, cache), { root: alias, key: before.key });
  assert.equal(query.mock.callCount(), 1);
  assert.equal(fs.existsSync(requested), false);
  fs.mkdirSync(requested);
  assert.deepEqual(resolveWorkspaceIdentity(alias), before);
  const cjk = path.join(root, "工作区", "子目录-123");
  const cjkBefore = resolveWorkspaceIdentity(cjk);
  for (const insensitive of [true, false]) {
    confirmed = insensitive; // false means the query failed, not a sensitive directory.
    for (const segment of ["\u0376", "\u0377", "é", "É", "TasKs"]) {
      // The second form is nested below a missing parent that inherits the rule.
      for (const file of [path.join(root, segment), path.join(root, "工作区", segment)]) {
        assert.throws(() => resolveWorkspaceIdentity(file), {
          status: 503, code: "workspace_directory_unavailable", committed: false, message: /请先创建该目录/,
        });
      }
    }
    for (const segment of ["PROGRA~1", "FOOBAR~2.DIR", "!-~9.X_9", "Trimmed.", "Trimmed "]) {
      assert.throws(() => resolveWorkspaceIdentity(path.join(root, "工作区", segment)), {
        status: 503, code: "workspace_directory_unavailable", committed: false, message: /Windows 短名称或含尾部点号、空格/,
      });
    }
    if (insensitive) {
      const parentKey = resolveWorkspaceIdentity(root).key;
      for (const segment of ["RenderCache~2026", "ABCDEF~12", "FOOBAR~2.DATA", "A.B~1.DIR", "A ~1", "A+~1",
        "FOO~1.A+B", "LEGACY", "Profile", "missing"]) {
        const file = path.join(root, segment);
        assert.deepEqual(resolveWorkspaceIdentity(file), { root: file, key: path.join(parentKey, segment.toLowerCase()) });
        assert.equal(fs.existsSync(file), false);
      }
    }
    const compareKey = (...segments) => resolveWorkspaceIdentity(path.join(root, ...segments), undefined,
      undefined, { forElection: false }).key;
    const mixed = compareKey("Équipe", "FOOBAR~2.DIR", "Trimmed. ");
    const folded = compareKey("Équipe", "foobar~2.dir", "trimmed. ");
    assert.equal(mixed === folded, insensitive, "fold ASCII only when the parent's rule is known");
    assert.notEqual(mixed, compareKey("équipe", "FOOBAR~2.DIR", "Trimmed. "), "preserve the non-ASCII spelling");
    assert.deepEqual(resolveWorkspaceIdentity(cjk), cjkBefore);
  }
  fs.mkdirSync(cjk, { recursive: true });
  assert.deepEqual(resolveWorkspaceIdentity(cjk), cjkBefore);
  for (const spelling of [requested, alias]) {
    assert.throws(() => resolveWorkspaceIdentity(spelling), { status: 503, code: "workspace_directory_unavailable", committed: false });
  }
});

test("workspace identity re-resolves a late junction ancestor and keeps the entire missing suffix", async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "path-ancestor-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const junction = path.join(root, "Alias"), physical = path.join(root, "Physical");
  const requested = path.join(junction, "Nested", "Workspace"), expected = path.join(physical, "Nested", "Workspace");
  assert.equal(resolveWorkspaceIdentity(requested).root, requested);
  fs.mkdirSync(physical);
  fs.symlinkSync(physical, junction, "junction");
  for (const suffix of [[], ["Nested"], ["Nested", "Workspace"]]) {
    if (suffix.length) fs.mkdirSync(path.join(physical, ...suffix));
    const resolved = resolveWorkspaceIdentity(path.toNamespacedPath(requested));
    assert.equal(resolved.root, expected);
    assert.deepEqual(resolved, resolveWorkspaceIdentity(expected));
    assert.equal(fs.existsSync(expected), suffix.length === 2);
  }
});

test("an unavailable workspace volume bounds read-only ancestor lookup and lets draining win", async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "offline-volume-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mediaRoot = path.join(root, "media"), job = path.join(mediaRoot, "jobs", "demo");
  const file = path.join(job, "clip.mp4"), volume = process.platform === "win32" ? "Z:\\" : path.parse(root).root;
  const parent = path.join(volume, "aeloc-offline-volume"), dataRoot = path.join(parent, "workspace");
  fs.mkdirSync(job, { recursive: true });
  fs.writeFileSync(file, "source");
  const ancestors = [dataRoot, parent, volume], visited = [];
  let draining = false, drainOnLookup = false;
  const missing = () => Object.assign(new Error("unavailable volume"), { code: "ENOENT" });
  function miss(entry) {
    assert.ok(!visited.includes(entry), `ancestor checked twice: ${entry}`);
    visited.push(entry);
    if (drainOnLookup) draining = true;
    throw missing();
  }
  const { lstatSync, mkdirSync } = fs, { lstat, mkdir, readFile } = fs.promises;
  t.mock.method(fs, "lstatSync", (entry, ...args) => ancestors.includes(entry) ? miss(entry) : lstatSync(entry, ...args));
  t.mock.method(fs.promises, "lstat", async (entry, ...args) => ancestors.includes(entry) ? miss(entry) : lstat(entry, ...args));
  t.mock.method(fs.promises, "readFile", async (entry, ...args) => {
    if (entry === path.join(dataRoot, "workspace.json")) throw missing();
    return readFile(entry, ...args);
  });
  const writes = t.mock.fn();
  t.mock.method(fs, "mkdirSync", (...args) => { writes(); return mkdirSync(...args); });
  t.mock.method(fs.promises, "mkdir", (...args) => { writes(); return mkdir(...args); });
  const worker = t.mock.fn();
  const isDraining = () => draining;
  const workspace = makeWorkspace({ cepRoot: root, dataRoot, mediaRoot, copyExecutor: worker, isDraining });
  const save = () => workspace.handle("POST", "/library/save", { paths: [file] });
  for (const drain of [false, true]) {
    drainOnLookup = drain;
    const expected = { status: 503, code: drain ? "service_draining" : "workspace_directory_unavailable", committed: false };
    const traversal = drain ? [dataRoot] : ancestors;
    assert.throws(() => resolvePhysicalWorkspaceRoot(dataRoot, isDraining), expected);
    assert.deepEqual(visited.splice(0), traversal);
    draining = false;
    await assert.rejects(save(), expected);
    assert.deepEqual(visited.splice(0), traversal);
    draining = false;
  }
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(worker.mock.callCount(), 0);
  await workspace.beginCopyDrain();
});

test("without no-replace rename, missing directories are refused but existing directories allow copies", async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "export-no-publish-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, "workspace"), mediaRoot = path.join(root, "media");
  const job = path.join(mediaRoot, "jobs", "demo"), assets = path.join(dataRoot, "assets");
  const competing = path.join(root, "external"), file = path.join(job, "clip.mp4");
  const frame = path.join(job, "alpha", "frame-00000001.png");
  for (const dir of [dataRoot, path.dirname(frame), competing]) fs.mkdirSync(dir, { recursive: true });
  for (const source of [file, frame]) fs.writeFileSync(source, "source");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const made = t.mock.method(fs, "mkdirSync"), temp = t.mock.method(fs, "mkdtempSync"), copies = observeCopyTargets(t);
  const copyExecutor = t.mock.fn(executeCopyBatch);
  const workspace = makeWorkspace({ cepRoot: root, dataRoot, mediaRoot, copyExecutor });
  const target = path.join(competing, "clip.mp4"), sequence = path.join(competing, "alpha-demo");
  const firstFrame = path.join(sequence, path.basename(frame));
  const reason = "export_directory_publish_unsupported";
  const snapshot = await snapshotExportDirectory(competing);
  const { dev, ino } = fs.lstatSync(file, { bigint: true });
  if (process.platform === "win32") Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  try {
    for (const [route, body, failedPath, failedDirectory] of [
      ["/library/save", { paths: [file] }, assets, assets],
      ["/library/save-folder", { paths: [file], folderName: "Clips" }, assets, assets],
      ["/workspace/export", { directory: competing, paths: [file, frame], sequences: [frame] }, firstFrame, sequence],
    ]) {
      await assert.rejects(workspace.handle("POST", route, body), {
        code: "export_write_failed", committed: false,
        data: { reason, writtenPaths: [], createdDirectories: [], failedPath, failedDirectory },
      });
    }
    assert.equal(copyExecutor.mock.callCount(), 0, "unsupported plans never reach the worker");
    // The worker must independently refuse the same mixed batch even when
    // called without workspace admission. The first copy is fully valid.
    const { failure, progress } = executeCopyBatch({ snapshots: [snapshot], steps: [
      { kind: "copy", target, source: { path: file, realpath: file, dev, ino } },
      { kind: "mkdir", target: sequence, failedPath: firstFrame, failedDirectory: sequence },
    ] });
    assert.equal(failure.code, reason);
    assert.deepEqual(progress, { writtenPaths: [], createdDirectories: [], outcomeUncertain: false,
      failedPath: firstFrame, failedDirectory: sequence });
  } finally { Object.defineProperty(process, "platform", platform); }
  assert.equal(made.mock.callCount(), 0);
  assert.equal(temp.mock.callCount(), 0);
  assert.equal(copies.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(dataRoot), []);
  assert.deepEqual(fs.readdirSync(competing), []);
  assert.deepEqual(await workspace.handle("POST", "/workspace/export", { directory: competing, paths: [file] }), { paths: [target] });
  assert.equal(fs.readFileSync(target, "utf8"), "source");
  assert.equal(made.mock.callCount(), 0);
  assert.equal(temp.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(dataRoot), []);
});

test("CEP without SharedArrayBuffer can load the copy module and export without overwriting files", async t => {
  const file = require.resolve("./copy-worker.cjs");
  const module = { exports: {} };
  const load = t.mock.fn(name => {
    if (name === "worker_threads") throw new TypeError("SharedArrayBuffer is not a constructor");
    return require(name);
  });
  const warn = t.mock.fn();
  vm.runInNewContext(fs.readFileSync(file, "utf8"), {
    module, require: load, process, Buffer, setImmediate, SharedArrayBuffer: undefined, console: { warn },
  }, { filename: file });
  assert.equal(load.mock.calls.some(call => call.arguments[0] === "worker_threads"), false);
  assert.equal(warn.mock.callCount(), 1);

  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "cep-copy-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, "source.bin"), target = path.join(directory, "export.bin");
  const bytes = crypto.randomBytes(1024 * 1024 + 17);
  fs.writeFileSync(source, bytes);
  const { dev, ino } = fs.statSync(source, { bigint: true });
  const batch = {
    snapshots: [await snapshotExportDirectory(directory)],
    steps: [{ kind: "copy", target, source: { path: source, realpath: source, dev, ino } }],
  };
  const copied = await module.exports.runCopyWorker(batch);
  assert.equal(copied.failure, undefined);
  assert.deepEqual([...copied.progress.writtenPaths], [target]);
  assert.deepEqual(fs.readFileSync(target), bytes);
  fs.writeFileSync(target, "other writer");
  const collision = await module.exports.runCopyWorker(batch);
  assert.equal(collision.failure.code, "EEXIST");
  assert.equal(collision.progress.writtenPaths.length, 0);
  assert.equal(fs.readFileSync(target, "utf8"), "other writer");
});

for (const index of [0, 1]) {
  test(`exclusive export collision on item ${index + 1} confirms that copy did not write`, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "exclusive-copy-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const mediaRoot = path.join(root, "media"), source = path.join(mediaRoot, "jobs", "demo"), directory = path.join(root, "export");
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(directory);
    const names = ["first.mp4", "second.mp4"], paths = names.map(name => path.join(source, name));
    paths.forEach(file => fs.writeFileSync(file, "source"));
    const [first, failedPath] = [path.join(directory, names[0]), path.join(directory, names[index])];
    const workspace = makeWorkspace({ cepRoot: root, dataRoot: path.join(root, "workspace"), mediaRoot,
      copyExecutor(batch) {
        fs.writeFileSync(failedPath, "other writer", { flag: "wx" }); // After preflight, before the worker sees the collision.
        return runCopyWorker(batch);
      },
    });
    await assert.rejects(workspace.handle("POST", "/workspace/export", { directory, paths }), {
      code: "export_write_failed", committed: index ? "partial" : false,
      data: { writtenPaths: index ? [first] : [], createdDirectories: [], failedPath, reason: "EEXIST" },
    });
    assert.equal(fs.readFileSync(failedPath, "utf8"), "other writer");
    if (index) assert.equal(fs.readFileSync(first, "utf8"), "source");
    else assert.deepEqual(fs.readdirSync(directory), [names[0]]);
  });
}

const curatedId = "https://www.bilibili.com/video/BV16g411H7AX/";
const historyId = "https://www.bilibili.com/video/av123/";
const suggestedCover = "https://i0.hdslb.com/bfs/archive/suggested.jpg";
const fetchedCover = "https://i0.hdslb.com/bfs/archive/fetched.jpg";

function tutorialWorkspace(t, tutorials = {}) {
  const root = fs.realpathSync(process.env.AELOC_CEP_TEST_ROOT || __dirname);
  const dataRoot = fs.mkdtempSync(path.join(root, "tutorials-"));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dataRoot, "workspace.json"), JSON.stringify({ paths: [], metadata: {}, tutorials }));
  return () => makeWorkspace({ cepRoot: path.resolve(__dirname, ".."), dataRoot });
}

function metadataResponse(callback, data) {
  callback(Object.assign(Readable.from([JSON.stringify(data)]), { statusCode: 200 }));
}

test("adding a tutorial fills missing metadata and preserves explicit and suggested fields", async t => {
  const openWorkspace = tutorialWorkspace(t);
  const workspace = openWorkspace();
  const success = { code: 0, data: { title: "官方标题", pic: fetchedCover, duration: 1840 } };
  const responses = [success, success, { code: -404 }];
  const get = t.mock.method(https, "get", (_url, _options, callback) => {
    queueMicrotask(() => metadataResponse(callback, responses.shift()));
    return new EventEmitter();
  });

  const added = await workspace.handle("POST", "/tutorials/add", { url: historyId, title: " 我的教程 " });
  assert.deepEqual(Object.keys(added).sort(), ["items", "selectedId"]);
  assert.equal(added.selectedId, historyId);
  const lesson = added.items.find(item => item.id === added.selectedId);
  assert.equal(lesson.title, "我的教程");
  assert.equal(lesson.cover, fetchedCover);
  assert.equal(lesson.duration, 1840);
  assert.deepEqual(lesson.notes, []);

  const second = await workspace.handle("POST", "/tutorials/add", {
    url: "https://www.bilibili.com/video/av456/", suggestedCover,
  });
  const platform = second.items.find(item => item.id === second.selectedId);
  assert.equal(platform.title, "官方标题");
  assert.equal(platform.cover, suggestedCover);
  assert.equal(platform.duration, 1840);

  const offline = await workspace.handle("POST", "/tutorials/add", {
    url: "https://www.bilibili.com/video/av789/", suggestedTitle: "站内标题",
  });
  const fallback = offline.items.find(item => item.id === offline.selectedId);
  assert.equal(fallback.title, "站内标题");
  assert.equal(fallback.cover, undefined);
  assert.equal(fallback.duration, undefined);

  const complete = await workspace.handle("POST", "/tutorials/add", {
    url: historyId, title: "重命名", suggestedCover,
  });
  assert.equal(get.mock.callCount(), 3);
  const reopened = (await openWorkspace().handle("GET", "/tutorials"))
    .find(item => item.id === complete.selectedId);
  assert.equal(reopened.title, "重命名");
  assert.equal(reopened.cover, suggestedCover);
  assert.equal(reopened.duration, 1840);
});

test("保存抖音链接和补全封面不加载站点，播放前保留片单信息", async t => {
  const workspace = tutorialWorkspace(t)();
  const get = t.mock.method(https, "get", () => { throw new Error("不应请求网页"); });
  const request = t.mock.method(https, "request", () => { throw new Error("不应请求短链"); });
  for (const url of ["https://www.douyin.com/video/7245678991234567890", "https://v.douyin.com/abcd/"]) {
    const added = await workspace.handle("POST", "/tutorials/add", { url, title: "本地片单" });
    assert.equal(added.items.find(item => item.id === added.selectedId).title, "本地片单");
    await workspace.handle("POST", "/tutorials/metadata", { ids: [added.selectedId] });
  }
  assert.equal(get.mock.callCount(), 0);
  assert.equal(request.mock.callCount(), 0);
});

test("tutorial notes are validated, ordered by time and persisted across restarts", async t => {
  const openWorkspace = tutorialWorkspace(t);
  let workspace = openWorkspace();
  const update = fields => workspace.handle("POST", "/tutorials/update", { id: curatedId, ...fields });
  const lesson = rows => rows.find(item => item.id === curatedId);
  assert.deepEqual(lesson(await workspace.handle("GET", "/tutorials")).notes, []);
  let current = lesson(await update({
    addNote: { time: 85.5, text: " 辉光阈值调到 65% " }, opened: true, favorite: true, progress: 85.5,
  }));
  const [first] = current.notes;
  assert.deepEqual(Object.keys(first).sort(), ["createdAt", "id", "text", "time"]);
  assert.equal(typeof first.id, "string");
  assert.ok(first.id);
  assert.equal(first.createdAt, new Date(first.createdAt).toISOString());
  assert.equal(first.text, "辉光阈值调到 65%");
  assert.equal(first.time, 85.5);
  assert.equal(current.progress, 85);
  assert.equal(current.favorite, true);
  assert.ok(current.lastOpenedAt);

  const boundaryText = "图".repeat(200);
  current = lesson(await update({ addNote: { time: 0, text: boundaryText } }));
  assert.deepEqual(current.notes.map(note => note.time), [0, 85.5]);
  assert.equal(current.notes[0].text, boundaryText);
  assert.notEqual(current.notes[0].id, first.id);

  for (const addNote of [
    { time: -1, text: "有效文字" }, { time: Infinity, text: "有效文字" },
    { time: "85", text: "有效文字" }, { time: 85, text: " \t " },
    { time: 85, text: "图".repeat(201) }, { time: 85, text: 2 }, null,
  ]) {
    await assert.rejects(update({ addNote, progress: 10 }), { status: 400, code: "tutorial_note_invalid" });
  }
  await assert.rejects(update({ removeNoteId: 123 }), { status: 400, code: "tutorial_note_invalid" });

  workspace = openWorkspace();
  assert.deepEqual(lesson(await workspace.handle("GET", "/tutorials")), current);
  const removed = lesson(await update({ removeNoteId: first.id }));
  assert.deepEqual(removed.notes, [current.notes[0]]);
  assert.deepEqual(lesson(await openWorkspace().handle("GET", "/tutorials")), removed);
});

test("metadata refresh backfills requested curated and historical rows and merges with concurrent edits", async t => {
  const history = { id: historyId, url: historyId, title: "历史教程", vendor: "bilibili", progress: 17 };
  const otherId = "https://www.bilibili.com/video/av999/";
  const covered = { ...history, id: otherId, url: otherId, cover: suggestedCover };
  const openWorkspace = tutorialWorkspace(t, { [historyId]: history, [otherId]: covered });
  const workspace = openWorkspace();
  const refresh = body => workspace.handle("POST", "/tutorials/metadata", body);
  assert.deepEqual(routeFor("/tutorials/metadata"), ["POST"]);
  for (const body of [{}, { id: 3 }, { id: curatedId, ids: [historyId] }, { ids: [curatedId, null] },
    { ids: Array(9).fill(curatedId) }]) {
    await assert.rejects(refresh(body), { status: 400, code: "tutorial_metadata_invalid" });
  }

  const responses = [];
  const get = t.mock.method(https, "get", (address, _options, callback) => {
    responses.push(() => {
      const video = new URL(address).searchParams;
      const code = video.get("bvid") || video.get("aid");
      metadataResponse(callback, {
        code: 0, data: { pic: "https://i0.hdslb.com/bfs/archive/" + code + ".jpg", duration: video.has("bvid") ? 1840 : 93 },
      });
    });
    return new EventEmitter();
  });
  const pending = refresh({ ids: [curatedId, historyId, curatedId, otherId, "missing"] });
  assert.equal(get.mock.callCount(), 2);
  const edited = (await workspace.handle("POST", "/tutorials/update", {
    id: historyId, favorite: true, progress: 31, addNote: { time: 17, text: "稍后复习" },
  })).find(item => item.id === historyId);
  for (const send of responses) send();
  const rows = await pending;
  assert.deepEqual(rows.find(item => item.id === historyId), {
    ...edited, cover: "https://i0.hdslb.com/bfs/archive/123.jpg", duration: 93,
  });
  const featured = rows.find(item => item.id === curatedId);
  assert.equal(featured.curated, true);
  assert.equal(featured.topic, "基础");
  assert.equal(featured.cover, "https://i0.hdslb.com/bfs/archive/BV16g411H7AX.jpg");
  assert.equal(featured.duration, 1840);
  assert.deepEqual(rows.find(item => item.id === otherId), { ...covered, notes: [] });
  assert.deepEqual(rows, await openWorkspace().handle("GET", "/tutorials"));
  assert.deepEqual(await refresh({ id: curatedId }), rows);
  assert.equal(get.mock.callCount(), 2);
});

test("the delivered HTTP route persists protection before a storage cleanup", async t => {
  const { createMedia } = require("../media/jobs.cjs");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "delivery-route-")));
  const cepRoot = path.resolve(__dirname, ".."), dataRoot = path.join(root, "workspace");
  const media = createMedia({ cepRoot, dataRoot: path.join(root, "media"), ffmpeg: path.join(root, "none") });
  let runtime;
  t.after(async () => {
    if (runtime) await runtime.close();
    else await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  runtime = await start({ cepRoot, dataRoot, media });
  const id = "e".repeat(32), dir = path.join(media.dataRoot, "jobs", id);
  fs.mkdirSync(dir, { recursive: true });
  const record = path.join(dir, "job.json");
  fs.writeFileSync(record, JSON.stringify({ id, kind: "sceneExport", state: "completed" }));
  async function post(route) {
    const response = await fetch(runtime.baseUrl + route, { method: "POST", body: "{}",
      headers: { authorization: `Bearer ${runtime.token}`, "content-type": "application/json" } });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result.data;
  }
  assert.deepEqual(await post("/jobs/" + id + "/delivered"), { id, deliveredToAe: true });
  assert.equal((await post("/storage/clear-cache")).preservedOutputJobs, 1);
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).deliveredToAe, true);
});

test("render cleanup preserves personal directories, active slots and replaced files across panels", async t => {
  const { workspace, options } = localWorkspaceFixture(t);
  const other = makeWorkspace(options), reserve = count => workspace.handle("POST", "/workspace/paths", { count });
  const { paths: [first, second] } = await reserve(2);
  const personal = path.join(options.dataRoot, "renders", "ae-abc123");
  fs.mkdirSync(path.join(personal, "sub"), { recursive: true });
  const untouched = [path.join(personal, "personal.txt"), path.join(personal, "sub", "other.png"),
    path.join(personal, "input-1.avi"), path.join(path.dirname(first), "personal.txt")];
  for (const file of [...untouched, first, second]) fs.writeFileSync(file, "user");
  assert.equal((await other.clearCaches()).removedFiles, 0);
  await workspace.releaseRenders([first]);
  assert.equal((await other.clearCaches()).removedFiles, 0);
  await Promise.all([workspace.releaseRenders([second]), other.clearCaches()]);
  await other.clearCaches();
  assert.ok(!fs.existsSync(first) && !fs.existsSync(second));
  const { paths: [changed] } = await reserve(1);
  const { paths: [moved] } = await reserve(1);
  for (const file of [changed, moved]) fs.writeFileSync(file, "render");
  await workspace.releaseRenders([changed, moved]);
  fs.renameSync(changed, changed + ".old");
  fs.renameSync(path.dirname(moved), path.dirname(moved) + "-old");
  fs.mkdirSync(path.dirname(moved));
  for (const file of [changed, moved]) fs.writeFileSync(file, "user");
  const result = await makeWorkspace(options).clearCaches();
  assert.equal(result.removedFiles, 0);
  assert.ok(result.skippedFiles >= 3);
  for (const file of [...untouched, changed, moved]) assert.equal(fs.readFileSync(file, "utf8"), "user");
});

test("HTTP job submission transfers a reserved render to the media job only on success", async t => {
  const { options, workspace } = localWorkspaceFixture(t);
  const job = path.join(options.mediaRoot, "jobs", "a".repeat(32)), record = path.join(job, "job.json");
  fs.mkdirSync(job, { recursive: true });
  let accept = false;
  const runtime = await start({ ...options, media: {
    dataRoot: options.mediaRoot,
    handle(_method, _route, body) {
      if (!accept) throw Object.assign(new Error("rejected"), { status: 400, code: "invalid_job" });
      const result = { id: path.basename(job), state: "running", inputs: body.inputs };
      fs.writeFileSync(record, JSON.stringify(result));
      return result;
    },
  } });
  t.after(() => runtime.close());
  const post = (route, body) => fetch(runtime.baseUrl + route, { method: "POST", body: JSON.stringify(body),
    headers: { authorization: "Bearer " + runtime.token, "content-type": "application/json" } });
  const { data } = await (await post("/workspace/paths", { count: 1 })).json();
  const file = data.paths[0].replace(/\.avi$/, "-still-00000.tif");
  fs.writeFileSync(file, "render");
  const body = { inputs: [{ layerId: 1, path: file }] };
  assert.equal((await post("/jobs", body)).status, 400);
  fs.rmdirSync(job);
  assert.equal((await workspace.clearCaches()).removedFiles, 0);
  fs.mkdirSync(job);
  accept = true;
  assert.equal((await post("/jobs", body)).status, 200);
  assert.equal((await workspace.clearCaches()).removedFiles, 0);
  fs.writeFileSync(record, JSON.stringify({ ...body, state: "completed" }));
  assert.equal((await workspace.clearCaches()).removedFiles, 1);
  assert.equal(fs.existsSync(file), false);
});

test("render cache accounting and cleanup respect active inputs, reference frames, links and unrelated directories", async t => {
  const { getStorageInfo, clearStorageCache } = require("./storage.cjs");
  const { createMedia } = require("../media/jobs.cjs");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "render-cache-")));
  const dataRoot = path.join(root, "workspace"), mediaRoot = path.join(root, "media");
  const workspace = makeWorkspace({ cepRoot: root, dataRoot, mediaRoot });
  const media = createMedia({ cepRoot: root, dataRoot: mediaRoot, ffmpeg: path.join(root, "none") });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const reserve = async () => (await workspace.handle("POST", "/workspace/paths", {})).paths[0];
  const stale = await reserve(), active = await reserve(), reference = await reserve();
  const renders = path.join(dataRoot, "renders");
  fs.writeFileSync(stale, "stale");
  fs.writeFileSync(active, "live");
  fs.writeFileSync(reference, "seed");
  fs.writeFileSync(path.join(dataRoot, "saved"), "data");
  const other = path.join(renders, "ae-custom-folder");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "keep"), "own");
  const external = path.join(root, "external"), link = path.join(renders, "ae-abc123");
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, "keep"), "external");
  fs.symlinkSync(external, link, process.platform === "win32" ? "junction" : "dir");
  const usage = async () => (await getStorageInfo({ cepRoot: root, explicitDataRoot: root, workspaceRoot: dataRoot,
    mediaCacheRoot: mediaRoot, modelsRoot: path.join(root, "models"), mediaModelsRoot: path.join(root, "models") })).usage;
  const before = await usage();
  const records = path.join(dataRoot, "render-reservations");
  const names = fs.readdirSync(records);
  assert.equal(names.length, 3);
  const recordBytes = names.reduce((total, file) => total + fs.statSync(path.join(records, file)).size, 0);
  assert.equal(before.rendersBytes, 16);
  assert.equal(before.cacheBytes, 16);
  assert.equal(before.workspaceDataBytes, 4 + recordBytes);
  assert.equal(before.totalBytes, 20 + recordBytes);
  function record(id, state, file, options = {}) {
    const dir = path.join(mediaRoot, "jobs", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ id, kind: "matte", state, options,
      inputs: [{ layerId: 7, path: file }] }));
  }
  record("a".repeat(32), "running", active);
  record("b".repeat(32), "completed", reference, { pickFrame: true });
  await workspace.releaseRenders([stale, active, reference]);
  record("c".repeat(32), "completed", active, { preview: true });
  const linkedId = "d".repeat(32);
  record(linkedId, "completed", active, { preview: true });
  const linked = path.join(mediaRoot, "jobs", linkedId, "linked.mp4");
  fs.writeFileSync(linked, "preview");
  const { savedId: id } = await workspace.handle("POST", "/library/presets/save", {
    name: "动效", preset: { version: 1, effects: [], transforms: [] },
  });
  await workspace.handle("POST", "/library/update", { id, presetVideoPath: linked });
  const result = await workspace.clearCaches();
  assert.equal(result.freedBytes, 5);
  assert.equal(result.removedFiles, 1);
  assert.equal(fs.existsSync(path.dirname(stale)), false);
  assert.equal(fs.readFileSync(reference, "utf8"), "seed");
  const cleared = await clearStorageCache({ workspace, media });
  assert.equal(cleared.removedJobs, 2);
  assert.equal(cleared.preservedOutputJobs, 1);
  assert.equal(fs.readFileSync(linked, "utf8"), "preview");
  assert.equal(cleared.skippedActiveJobs, 1);
  assert.equal(fs.existsSync(path.dirname(reference)), false);
  assert.equal(fs.readFileSync(active, "utf8"), "live");
  assert.equal(fs.readFileSync(path.join(other, "keep"), "utf8"), "own");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(external, "keep"), "utf8"), "external");
  assert.equal((await usage()).rendersBytes, 7);
});

test("clearing caches during preset encoding leaves both the raw AE render and staged output intact", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "busy-encoding-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ffmpeg = process.env.AELOC_CEP_FFMPEG || path.join(root, "runtime", "media", "ffmpeg.exe");
  const { existsSync, promises: { copyFile } } = fs;
  t.mock.method(fs, "existsSync", file => file !== ffmpeg && existsSync(file));
  const workspace = makeWorkspace({ cepRoot: root, dataRoot: path.join(root, "workspace"), mediaRoot: path.join(root, "media") });
  const post = (route, body) => workspace.handle("POST", route, body);
  const { savedId: id } = await post("/library/presets/save", { name: "预设", preset: { version: 1, effects: [], transforms: [] } });
  const { paths: [rawPath] } = await post("/workspace/paths", { extension: "png" });
  fs.writeFileSync(rawPath, tinyPng);
  let checked = false;
  t.mock.method(fs.promises, "copyFile", async (source, output, flags) => {
    await copyFile(source, output, flags);
    if (!sameDirectoryEntry(source, rawPath)) return;
    await workspace.clearCaches();
    assert.deepEqual(fs.readFileSync(rawPath), tinyPng);
    assert.deepEqual(fs.readFileSync(output), tinyPng);
    checked = true;
  });
  const saved = await post("/library/save-preset-image", { id, rawPath });
  assert.ok(checked);
  assert.ok(fs.existsSync(saved.items[0].presetImagePath));
  assert.equal(fs.existsSync(rawPath), false);
  await workspace.clearCaches();
  assert.equal(fs.existsSync(path.dirname(rawPath)), false);
});

test("effect and preset previews persist source replacements without modifying imported media or presets", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "visual-effects-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { cepRoot: root, dataRoot: path.join(root, "workspace"), mediaRoot: path.join(root, "jobs") };
  let workspace = makeWorkspace(options);
  const post = (route, body) => workspace.handle("POST", route, body);
  const preset = path.join(root, "Blur.ffx"), samplePath = path.join(root, "clip.mp4"), backgroundPath = path.join(root, "image.png");
  fs.writeFileSync(preset, "original preset");
  fs.writeFileSync(samplePath, "original clip");
  fs.writeFileSync(backgroundPath, tinyPng);
  const { items: [{ id }] } = await post("/library/add", { paths: [preset] });
  const effectMatch = "ADBE Gaussian Blur 2";
  const read = () => post("/library/effects", { matches: [effectMatch, effectMatch] });
  const [asset] = await read();
  const effect = { id: asset.id, effectMatch };
  assert.notEqual(id, effect.id);
  await assert.rejects(post("/library/update", { ...effect, id, favorite: true }), { code: "invalid_effect" });
  await post("/library/update", { ...effect, favorite: true, tags: ["光"] });
  const source = { sampleKind: "video", samplePath, backgroundPath };
  assert.deepEqual(await post("/library/preview-source", source), source);
  await assert.rejects(post("/library/preview-source", { ...source, backgroundPath: samplePath }), { code: "invalid_sample" });
  const { paths } = await post("/workspace/paths", { count: 3, extension: "png" });
  for (const file of paths) fs.writeFileSync(file, tinyPng);
  await assert.rejects(post("/library/preview-source", { ...source, samplePath: paths[0] }), { code: "temporary_sample" });
  const save = (target, rawPath, source) => post("/library/save-preset-image", { ...target, rawPath, source, compact: true });
  const old = (await save(effect, paths[0], source)).item;
  const ffx = (await save({ id }, paths[1], source)).item;
  assert.notEqual(ffx.presetImagePath, old.presetImagePath);
  assert.equal((await post("/library/preview", effect)).path, old.presetImagePath);
  const thumbnail = (await post("/library/thumbnail", effect)).path;
  if (process.env.AELOC_CEP_FFMPEG && fs.existsSync(process.env.AELOC_CEP_FFMPEG)) {
    assert.equal(path.dirname(thumbnail), path.join(options.dataRoot, "thumbnails"));
    assert.match(path.basename(thumbnail), /^[0-9a-f]{64}\.png$/);
    assert.deepEqual(fs.readFileSync(thumbnail).subarray(0, 24), tinyPng.subarray(0, 24));
  } else {
    assert.equal(thumbnail, old.presetImagePath);
  }
  const fresh = (await save(effect, paths[2], { sampleKind: "video", samplePath: backgroundPath })).item;
  assert.equal(fs.existsSync(old.presetImagePath), false);
  await workspace.clearCaches();
  workspace = makeWorkspace(options);
  const effects = await read();
  assert.equal(effects.length, 1);
  assert.deepEqual(effects[0], fresh);
  assert.equal(fresh.favorite, true);
  assert.equal(fresh.samplePath, backgroundPath);
  assert.equal(fresh.backgroundPath, undefined);
  assert.equal((await post("/library/preview", effect)).path, fresh.presetImagePath);
  const library = await workspace.handle("GET", "/library");
  assert.equal(library.items.length, 1);
  assert.equal(library.items[0].samplePath, samplePath);
  assert.equal(library.items[0].backgroundPath, backgroundPath);
  assert.ok(fs.existsSync(ffx.presetImagePath));
  assert.equal(fs.readFileSync(preset, "utf8"), "original preset");
  assert.equal(fs.readFileSync(samplePath, "utf8"), "original clip");
  assert.deepEqual(fs.readFileSync(backgroundPath), tinyPng);
});

test("preset PNG tail retry, media priority, replacement and cache cleanup preserve external links", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir(), "preset-cache-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { existsSync } = fs;
  const ffmpeg = process.env.AELOC_CEP_FFMPEG || path.join(root, "runtime", "media", "ffmpeg.exe");
  t.mock.method(fs, "existsSync", file => file !== ffmpeg && existsSync(file));
  const options = { cepRoot: root, dataRoot: path.join(root, "workspace") };
  const workspace = makeWorkspace(options);
  const post = (route, body) => workspace.handle("POST", route, body);
  const { savedId: id } = await post("/library/presets/save", { name: "参考", preset: { version: 1, effects: [], transforms: [] } });
  const video = path.join(root, "external.mp4");
  fs.writeFileSync(video, "video");
  await post("/library/update", { id, presetVideoPath: video, favorite: true });
  const { paths: [first, second] } = await post("/workspace/paths", { extension: "png", count: 2 });
  fs.writeFileSync(first, tinyPng.subarray(0, -12));
  const { open } = fs.promises;
  let reads = 0;
  t.mock.method(fs.promises, "open", async (file, ...args) => {
    if (file === first && ++reads === 2) fs.appendFileSync(first, tinyPng.subarray(-12));
    return open(file, ...args);
  });
  const save = rawPath => post("/library/save-preset-image", { id, rawPath });
  const old = (await save(first)).items[0].presetImagePath;
  assert.equal(reads, 2);
  assert.deepEqual(await post("/library/preview", { id }), { kind: "preset", mediaKind: "image", path: old });
  fs.writeFileSync(second, tinyPng);
  const row = (await save(second)).items[0];
  assert.equal(row.presetPreviewKind, "image");
  assert.equal(row.presetVideoPath, video);
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.existsSync(row.presetImagePath));
  await workspace.clearCaches();
  assert.equal(path.dirname(row.presetImagePath), path.join(options.dataRoot, "preset-media"));
  assert.deepEqual(fs.readFileSync(row.presetImagePath), tinyPng);
  const reopened = makeWorkspace(options);
  const [clean] = (await reopened.handle("GET", "/library")).items;
  assert.equal(clean.presetImagePath, row.presetImagePath);
  assert.equal(clean.favorite, true);
  assert.equal(clean.presetPreviewKind, "image");
  assert.equal(clean.presetVideoPath, video);
  assert.deepEqual(await reopened.handle("POST", "/library/preview", { id }), { kind: "preset", mediaKind: "image", path: row.presetImagePath });
  assert.equal(fs.readFileSync(video, "utf8"), "video");
});

test("replacement removes unshared generated media and cache cleanup retains legacy shared previews", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir(), "shared-preview-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, "workspace");
  const workspace = makeWorkspace({ dataRoot, cepRoot: root });
  const post = (route, body) => workspace.handle("POST", route, body);
  const items = [];
  for (const name of ["A", "B"]) {
    const { savedId: id } = await post("/library/presets/save", { name, preset: { version: 1, effects: [], transforms: [] } });
    items.push(id);
  }
  const [a, b] = items;
  const cache = path.join(dataRoot, "previews");
  fs.mkdirSync(cache, { recursive: true });
  const shared = path.join(cache, "preset-" + a + "-000000000001.webm");
  const orphan = path.join(cache, "preset-" + a + "-000000000002.mp4");
  const external = path.join(root, "preset-" + a + "-000000000003.mp4");
  for (const file of [shared, orphan, external]) fs.writeFileSync(file, "video");
  const link = (id, presetVideoPath) => post("/library/update", { id, presetVideoPath });
  await link(a, shared);
  await link(b, shared);
  await link(a, orphan);
  assert.ok(fs.existsSync(shared));
  await link(a, external);
  assert.equal(fs.existsSync(orphan), false);
  await link(a, shared);
  assert.ok(fs.existsSync(external));
  const transcode = path.join(cache, "temporary", "video.webm");
  fs.mkdirSync(path.dirname(transcode));
  fs.writeFileSync(transcode, "cache");
  const receipt = await workspace.clearCaches();
  assert.equal(receipt.freedBytes, 5);
  assert.equal(fs.existsSync(transcode), false);
  const rows = (await workspace.handle("GET", "/library")).items;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.presetVideoPath === shared && row.presetPreviewKind === "video"));
  assert.equal(fs.readFileSync(shared, "utf8"), "video");
  assert.equal(fs.readFileSync(external, "utf8"), "video");
});

test("preset export bundles the registered preset, still and motion without overwriting earlier exports", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "preset-export-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, "workspace");
  const workspace = makeWorkspace({ dataRoot, cepRoot: root });
  const post = (route, body) => workspace.handle("POST", route, body);
  const preset = { version: 1, effects: [], transforms: [] };
  const { savedId: id } = await post("/library/presets/save", { name: "平移", preset });
  const video = path.join(root, "clip.mp4");
  fs.writeFileSync(video, "motion");
  await post("/library/update", { id, presetVideoPath: video });
  const { paths: [rawPath] } = await post("/workspace/paths", { extension: "png" });
  fs.writeFileSync(rawPath, tinyPng);
  const { items: [item] } = await post("/library/save-preset-image", { id, rawPath });
  const bundle = () => post("/library/presets/export", { id, directory: root });
  const { folder, paths } = await bundle();
  assert.equal(folder, path.join(root, "平移"));
  assert.equal(paths.length, 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder, "平移.aelocpreset"))), preset);
  assert.deepEqual(fs.readFileSync(path.join(folder, "平移-参考图.png")), fs.readFileSync(item.presetImagePath));
  assert.equal(fs.readFileSync(path.join(folder, "平移-动效.mp4"), "utf8"), "motion");
  assert.equal((await bundle()).folder, path.join(root, "平移-2"));
  fs.unlinkSync(video);
  await assert.rejects(bundle(), { code: "file_missing", committed: false });
  assert.equal(fs.existsSync(path.join(root, "平移-3")), false);
  assert.equal(fs.readFileSync(path.join(folder, "平移-动效.mp4"), "utf8"), "motion");
});
