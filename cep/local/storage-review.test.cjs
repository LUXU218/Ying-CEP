"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { makeWorkspace } = require("./workspace.cjs");
const { createMedia } = require("../media/jobs.cjs");
const { connectOrStartMediaDaemon, daemonFiles } = require("./media-client.cjs");
const storage = require("./storage.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "review-storage-"));
  const workspaceRoot = path.join(root, "workspace"), mediaCacheRoot = path.join(root, "media");
  const mediaModelsRoot = path.join(root, "models"), cepRoot = path.join(root, "cep");
  const workspace = makeWorkspace({ cepRoot, dataRoot: workspaceRoot, mediaRoot: mediaCacheRoot });
  const media = createMedia({ cepRoot, dataRoot: mediaCacheRoot, modelsRoot: mediaModelsRoot });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function write(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  }
  const render = (folder, name, size) => write(path.join(workspaceRoot, "renders", folder, name), Buffer.alloc(size));
  function job(letter, state, file, properties) {
    const id = letter.repeat(32);
    const content = JSON.stringify({ id, kind: "enhance", state, inputs: [{ path: file }], ...properties });
    write(path.join(mediaCacheRoot, "jobs", id, "job.json"), content);
    return Buffer.byteLength(content);
  }
  const info = () => storage.getStorageInfo({ cepRoot, configFile: path.join(root, "paths.json"), env: {},
    workspaceRoot, mediaCacheRoot, modelsRoot: path.join(root, "llm"), mediaModelsRoot, workspace, media });
  return { root, workspaceRoot, mediaCacheRoot, mediaModelsRoot, workspace, media, write, job, render, info };
}

test("temporary, old, referenced and delivered files are counted separately and only reviewed ids are removed", async t => {
  const store = fixture(t);
  const { render, job, workspaceRoot, info, write, workspace } = store;
  const avi = render("ae-AbC123", "input-1.avi", 321);
  const still = render("ae-Def456", "input-1-still-00001.tif", 654);
  const history = render("ae-ABCxyz", "input-1.avi", 400);
  const inUse = render("ae-xyZ123", "input-2.mov", 500);
  const other = render("ae-NNN000", "material.avi", 128);
  const outside = render("imports", "input-1.avi", 12);
  const linked = render("ae-sAVed1", "input-2.avi", 18);
  write(path.join(workspaceRoot, "workspace.json"), JSON.stringify({ paths: [linked], metadata: {} }));
  const preset = write(path.join(workspaceRoot, "previews", "preset-ref.png"), Buffer.alloc(85));
  write(path.join(workspaceRoot, "thumbnails", "demo.png"), Buffer.alloc(53));
  const published = job("e", "completed", history, { deliveredToAe: true });
  const pending = job("a", "running", inUse, { ownerPid: process.pid });
  const failed = job("c", "failed", "", {});
  const { breakdown, usage } = await info();
  assert.equal(breakdown.temporaryBytes, 53 + failed);
  assert.equal(breakdown.legacyBytes, 975);
  assert.equal(breakdown.retainedBytes, 400 + 500 + 128 + 12 + pending + published);
  assert.equal(usage.cacheBytes, breakdown.temporaryBytes + breakdown.legacyBytes + breakdown.retainedBytes);
  assert.deepEqual(breakdown.jobs.map(row => row.reason).sort(), ["active", "output", "temporary"]);
  assert.deepEqual(breakdown.renders.map(row => row.reason), ["legacy", "active", "referenced", "legacy", "unknown"]);
  const result = await storage.clearStorageCache(store);
  assert.equal(result.freedBytes, 53 + failed);
  assert.equal((await info()).breakdown.temporaryBytes, 0);
  const id = breakdown.renders.find(row => row.name === path.basename(still)).id;
  const wrong = breakdown.renders.find(row => row.reason === "referenced").id;
  await assert.rejects(workspace.removeLegacyRenders({ ids: [id] }), { code: "render_confirmation" });
  await assert.rejects(workspace.removeLegacyRenders({ ids: [path.resolve(still)], confirm: true }), { code: "render_confirmation" });
  await assert.rejects(workspace.removeLegacyRenders({ ids: [id, wrong], confirm: true }), { code: "render_changed" });
  assert.equal(fs.existsSync(still), true);
  assert.equal((await workspace.removeLegacyRenders({ ids: [id], confirm: true })).freedBytes, 654);
  assert.equal(fs.existsSync(still), false);
  for (const file of [avi, history, inUse, other, outside, linked, preset]) assert.equal(fs.existsSync(file), true, file);
  const after = await info();
  assert.equal(after.breakdown.legacyBytes, 321);
  assert.equal(after.usage.cacheBytes, usage.cacheBytes - 654 - 53 - failed);
});

test("old render confirmation expires after a file replacement or a new task reference", async t => {
  const { workspace, write, info, render, job } = fixture(t);
  const file = render("ae-Ppqq12", "input-7.avi", 55);
  const review = async () => ({ confirm: true, ids: (await info()).breakdown.renders.map(r => r.id) });
  const first = await review();
  fs.renameSync(file, file + ".saved");
  write(file, Buffer.alloc(55, 1));
  await assert.rejects(workspace.removeLegacyRenders(first), { code: "render_changed" });
  const second = await review();
  job("b", "queued", file);
  await assert.rejects(workspace.removeLegacyRenders(second), { code: "render_changed" });
  assert.equal(fs.statSync(file).size, 55);
  assert.equal((await info()).breakdown.legacyBytes, 0);
});

test("directory links stay outside renderer cleanup and media mounts report their separate location", async t => {
  const { root, workspaceRoot, mediaModelsRoot, workspace, write, info } = fixture(t);
  const dir = path.join(root, "linked");
  const original = write(path.join(dir, "input-1.avi"), Buffer.alloc(700));
  fs.mkdirSync(path.join(workspaceRoot, "renders"), { recursive: true });
  fs.mkdirSync(mediaModelsRoot, { recursive: true });
  fs.symlinkSync(dir, path.join(workspaceRoot, "renders", "ae-LINK12"), "junction");
  fs.symlinkSync(dir, path.join(mediaModelsRoot, "svfi"), "junction");
  const report = await info();
  assert.equal(report.breakdown.legacyBytes, 0);
  assert.equal(report.usage.cacheBytes, 0);
  assert.equal(report.usage.mediaModelsBytes, 0);
  if (process.platform === "win32") {
    assert.deepEqual(report.breakdown.linked.map(r => [r.id, r.bytes, r.path]), [["svfi", 700, fs.realpathSync(dir)]]);
  }
  await workspace.clearCaches();
  assert.equal(fs.existsSync(original), true);
  await assert.rejects(storage.openStorageDirectory("render:../linked", { workspaceRoot }), { code: "invalid_storage_target" });
  await assert.rejects(storage.openStorageDirectory("mount:../linked", { mediaModelsRoot }), { code: "invalid_storage_target" });
});

test("the independent media process reports the same tools, filenames and cache policy it uses to clean", async t => {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "daemon-storage-"));
  const dataRoot = path.join(root, "cache");
  const config = { cepRoot: path.join(root, "cep"), runtimeRoot: root, dataRoot,
    hostKey: "storage", nodeExecutable: process.execPath, idleGraceMs: 500 };
  fs.mkdirSync(config.cepRoot, { recursive: true });
  const { descriptorFile } = daemonFiles(config);
  const media = await connectOrStartMediaDaemon(config);
  t.after(async () => {
    await media.close();
    const deadline = Date.now() + 8000;
    while (fs.existsSync(descriptorFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(fs.existsSync(descriptorFile), false);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ids = ["a".repeat(32), "b".repeat(32), "c".repeat(32)];
  for (const id of ids) {
    const dir = path.join(dataRoot, "jobs", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({
      id, kind: "enhance", state: "completed", deliveredToAe: id === ids[0],
      selection: { layers: [{ name: "镜头 02" }] }, createdAt: "2026-10-03T20:20:00Z",
    }));
  }
  const protect = file => path.basename(file) === ids[1];
  const rows = await media.inspectCacheJobs(ids, protect);
  assert.deepEqual(rows.map(row => row.reason), ["output", "output", "temporary"]);
  assert.equal(rows[0].kind, "enhance");
  assert.equal(rows[0].name, "镜头 02");
  assert.equal(rows[0].createdAt, "2026-10-03T20:20:00Z");
  const result = await media.clearCache(protect);
  assert.equal(result.preservedOutputJobs, 2);
  assert.equal(result.removedJobs, 1);
  assert.deepEqual(fs.readdirSync(path.join(dataRoot, "jobs")).sort(), ids.slice(0, 2));
});
