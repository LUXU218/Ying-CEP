"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { on, once } = require("node:events");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { failure, probe } = require("./ffmpeg.cjs");
const { createMedia } = require("./jobs.cjs");
const { createModels } = require("./models.cjs");
const { validate } = require("./options.cjs");
const { transcribe } = require("./subtitles.cjs");
const { enhance } = require("./visual.cjs");
const { makeWorkspace } = require("../local/workspace.cjs");

const scratch = process.env.AELOC_CEP_TEST_ROOT;
const fixtures = process.env.AELOC_CEP_FIXTURES;

const argument = (args, key) => args[args.indexOf(key) + 1];

test("FFmpeg probes run asynchronously, share pending work and invalidate on file replacement", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "ffmpeg-probes-"));
  const tool = path.join(root, "ffmpeg.exe");
  fs.writeFileSync(tool, "first");
  const pending = [];
  const instances = [];
  const open = () => {
    const media = createMedia({ dataRoot: root, cepRoot: root, ffmpeg: tool, ffprobe: tool });
    instances.push(media);
    return media;
  };
  t.after(async () => {
    await Promise.all(instances.map(media => media.close()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const exec = t.mock.method(require("node:child_process"), "execFile", (file, args, options, cb) => {
    assert.equal(file, tool);
    pending.push({ flag: args[1], cb });
  });
  const first = open(), second = open();
  assert.deepEqual(pending.map(p => p.flag), ["-filters", "-encoders"]);
  assert.equal(first.features.ffmpegInterpolation.available, false);
  const filters = "minterpolate palettegen paletteuse";
  const encoders = ["libx264", "aac", "png", "gif", "libvpx-vp9", "libopus", "prores_ks", "pcm_s16le"]
    .map(name => " V..... " + name + " encoder\n").join("");
  pending.shift().cb(null, filters);
  pending.shift().cb(null, encoders);
  await Promise.all([first.ready, second.ready]);
  assert.equal(first.features.ffmpegInterpolation.available, true);
  assert.equal(second.mediaModels.interpolation.find(m => m.id === "ffmpeg").available, true);
  assert.deepEqual(open().features.quickExport, { available: true });
  assert.equal(exec.mock.callCount(), 2);
  fs.writeFileSync(tool, "replacement");
  const replaced = open();
  assert.equal(exec.mock.callCount(), 4);
  const request = { kind: "quickExport", options: { format: "mp4_hq" },
    selection: { composition: { frameDuration: 1 / 24 }, layers: [
      { id: 8, eligible: true, sourcePath: path.join(root, "clip.mp4"), sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1 }
    ] } };
  const early = replaced.handle("POST", "/jobs", request);
  assert.equal(early.state, "queued");
  pending.shift().cb(null, "paletteuse");
  pending.shift().cb(null, encoders);
  await replaced.ready;
  assert.equal(replaced.features.ffmpegInterpolation.available, false);
  assert.equal(replaced.features.quickExport.available, false);
  assert.equal(replaced.features.deduplicate.available, true);
  await new Promise(setImmediate);
  assert.equal(early.state, "failed");
  assert.equal(early.error.code, "media_unavailable");
  assert.throws(() => replaced.handle("POST", "/jobs", request), { code: "media_unavailable", committed: false });
});

function submitSubtitle(media) {
  return media.handle("POST", "/jobs", {
    kind: "subtitleExport",
    selection: { composition: { frameDuration: 1 / 24 }, layers: [
      { id: 8, name: "字幕", eligible: false, sourceIn: 0, sourceOut: 2, rangeStart: 0, rangeEnd: 2 }
    ] },
    options: { language: "zh", captionsByLayer: { 8: [{ start: 0.25, end: 1.75, text: "可恢复字幕" }] } }
  });
}

for (const code of ["EBUSY", "ENOSPC"]) {
  test("terminal " + code + " preserves output paths and publishes one consistent receipt", async t => {
    const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "terminal-store-"));
    const config = { dataRoot: root, cepRoot: root, ffmpeg: path.join(root, "missing") };
    const media = createMedia(config), peer = createMedia(config);
    t.after(async () => {
      await Promise.all([media.close(), peer.close()]);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const job = submitSubtitle(media);
    const record = path.join(root, "jobs", job.id, "job.json");
    const rename = fs.renameSync;
    const attempts = [];
    t.mock.method(fs, "renameSync", (src, dst) => {
      if (dst === record) {
        const state = JSON.parse(fs.readFileSync(src, "utf8")).state;
        if (state !== "running") {
          attempts.push(state);
          if (attempts.length === 1) throw Object.assign(new Error("test " + code), { code });
        }
      }
      return rename(src, dst);
    });
    const deadline = Date.now() + 3000;
    while (["queued", "running"].includes(job.state) && Date.now() < deadline) await delay(10);
    const expected = code === "EBUSY" ? "completed" : "failed";
    assert.equal(job.state, expected, JSON.stringify(job.error));
    assert.deepEqual(attempts, ["completed", expected]);
    if (expected === "failed") assert.equal(job.error.code, "job_store_failed");
    const disk = JSON.parse(fs.readFileSync(record, "utf8"));
    assert.deepEqual(disk, JSON.parse(JSON.stringify(job)));
    assert.deepEqual(peer.handle("GET", "/jobs/" + job.id), disk);
    const output = disk.results[0].artifacts[0].path;
    if (expected === "failed") assert.equal((await peer.clearCache()).preservedOutputJobs, 1);
    assert.match(fs.readFileSync(output, "utf8"), /可恢复字幕/);
  });
}

function runTool(bin, args, onLine = () => {}) {
  const result = spawnSync(bin, args, { encoding: "utf8", windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  for (const stream of ["stdout", "stderr"]) {
    for (const line of result[stream].trimEnd().split(/\r?\n/)) onLine(line, stream);
  }
}

function modelEntry(root, executable, weight, related = [], extras = {}) {
  return {
    version: "fixture", source: "fixture", license: "fixture", executable, weight, ...extras,
    files: Object.fromEntries([executable, weight, ...related].map(file => {
      const full = path.join(root, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, file);
      return [file, crypto.createHash("sha256").update(file).digest("hex")];
    })),
  };
}

test("shared model directories are inspected once and replacement files are reverified", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "model-discovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const modnet = modelEntry(root, "runtime/model.exe", "runtime/person.bin");
  const birefnet = modelEntry(root, "runtime/model.exe", "runtime/subject.bin");
  fs.writeFileSync(path.join(root, "models.lock.json"), JSON.stringify({ models: { modnet, birefnet } }));
  const weight = path.join(root, modnet.weight);
  const timestamp = new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(weight, timestamp, timestamp);
  const listings = t.mock.method(fs, "readdirSync");
  const models = createModels(root);
  assert.equal(models.features.modnet.available, true);
  assert.equal(models.features.birefnet.available, true);
  assert.equal(listings.mock.calls.filter(call => call.arguments[0] === path.dirname(weight)).length, 1);
  const run = t.mock.fn();
  await models.matte(run, root, root, "person", () => {});
  assert.equal(run.mock.callCount(), 1);
  fs.writeFileSync(weight + ".new", "x".repeat(modnet.weight.length));
  fs.utimesSync(weight + ".new", timestamp, timestamp);
  fs.renameSync(weight + ".new", weight);
  await assert.rejects(models.matte(run, root, root, "person", () => {}), { code: "model_integrity" });
  assert.equal(run.mock.callCount(), 1);
  fs.unlinkSync(weight);
  assert.equal(createModels(root).features.modnet.available, false);
});

function choiceModels(root) {
  const entry = (...args) => modelEntry(root, ...args);
  const lock = {
    rife: entry("rife.exe", "rife-v4.6/model.param", ["rife-v4.6/model.bin"]),
    esrganGeneral: entry("esrgan.exe", "realesrgan-x4plus.param", ["realesrgan-x4plus.bin"]),
    esrganAnime: entry("esrgan.exe", "realesr-animevideov3-x4.param", [
      "realesr-animevideov3-x4.bin", "realesr-animevideov3-x2.param", "realesr-animevideov3-x2.bin",
    ]),
    whisper: entry("whisper.exe", "whisper.bin"),
  };
  const svfi = {
    pg104: entry("fortuna.exe", "pg104/weight.pth", ["pg104/source.py", "inventory.json"],
      { config: "pg104/source.py", runtimeManifest: "inventory.json" }),
    rife426: entry("rife426.exe", "rife426/flownet.pkl"),
    cuganAnime2x: entry("cugan.exe", "up2x-conservative.param", ["up2x-conservative.bin"]),
  };
  const config = "qwen3-forced-aligner-0.6b-q8_0.gguf";
  const qwen3Asr = entry("qwen.exe", "qwen3-asr-0.6b-q8_0.gguf", [config], { config });
  fs.writeFileSync(path.join(root, "models.lock.json"), JSON.stringify({ models: lock }));
  fs.writeFileSync(path.join(root, "models.svfi.lock.json"), JSON.stringify({ models: svfi }));
  fs.writeFileSync(path.join(root, "models.asr.lock.json"),
    JSON.stringify({ schemaVersion: 1, preferred: "qwen3Asr", models: { qwen3Asr } }));
  return createModels(root);
}

test("revocation stops old cancellation retries before the live successor restores the record", { timeout: 10_000 }, async t => {
  const dataRoot = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "media-handoff-"));
  const options = { dataRoot, cepRoot: path.resolve(__dirname, ".."), ffmpeg: process.execPath, ffprobe: process.execPath };
  const script = `
    const fs = require('node:fs'), path = require('node:path');
    const [modulePath, encoded] = process.argv.slice(1);
    const options = JSON.parse(encoded), media = require(modulePath).createMedia(options);
    const job = media.handle('POST', '/jobs', { kind: 'sceneDetection', selection: {
      composition: { id: 1, frameDuration: 1/24 }, layers: [{ id: 2, name: 'source', eligible: true,
        sourcePath: path.join(options.dataRoot, 'source.mp4'), sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1 }],
    } });
    const record = path.join(options.dataRoot, 'jobs', job.id, 'job.json'), rename = fs.renameSync;
    const read = fs.readFileSync;
    let reads = 0, attempts = 0, retryTimers = 0, clearedRetries = 0;
    fs.readFileSync = (file, ...args) => {
      if (file === record) ++reads;
      return read(file, ...args);
    };
    fs.renameSync = (from, to) => {
      if (to !== record || ++attempts > 1) return rename(from, to);
      throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
    };
    const schedule = setTimeout, cancel = clearTimeout, timers = new Set();
    global.setTimeout = (callback, ms, ...args) => {
      const timer = schedule(callback, ms, ...args);
      if (ms === 50) { timers.add(timer); ++retryTimers; }
      return timer;
    };
    global.clearTimeout = timer => {
      if (timers.delete(timer)) ++clearedRetries;
      return cancel(timer);
    };
    const registration = path.join(options.dataRoot, 'active-instances', media.runtimeInstanceId);
    const unlink = fs.promises.unlink;
    let unlinkAttempts = 0;
    fs.promises.unlink = async file => {
      if (file !== registration) return unlink(file);
      ++unlinkAttempts;
      throw Object.assign(new Error('cannot delete legacy registration'), { code: 'EACCES' });
    };
    console.warn = () => {};
    // The OS process outlives its media runtime. Give any abandoned retry
    // ample time to fire after the successor has read the revoked job.
    process.on('message', () => schedule(() => process.send({ reads, attempts, retryTimers, clearedRetries }), 200));
    media.close();
    media.confirmedExit.then(() => process.send({ job, attempts, unlinkAttempts }));
  `;
  const child = spawn(process.execPath, ["-e", script, require.resolve("./jobs.cjs"), JSON.stringify(options)],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
  const exited = once(child, "exit");
  let successor;
  t.after(async () => {
    child.kill();
    await exited;
    await successor?.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });
  const messages = on(child, "message", { close: ["exit"] });
  const [{ job, attempts, unlinkAttempts }] = (await messages.next()).value;
  assert.equal(job.ownerPid, child.pid);
  const registry = path.join(dataRoot, "active-instances");
  assert.equal(unlinkAttempts, 1);
  assert.ok(fs.existsSync(path.join(registry, job.ownerInstanceId)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(registry, `revoked-${job.ownerInstanceId}.json`), "utf8")),
    { instanceId: job.ownerInstanceId });
  assert.notEqual(job.ownerPid, process.pid);
  assert.equal(attempts, 1, "exit confirmation does not wait for the remaining attempts");
  assert.equal(process.kill(child.pid, 0), true);
  const record = path.join(dataRoot, "jobs", job.id, "job.json");
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).state, "queued");
  successor = createMedia(options);
  const retried = successor.handle("POST", `/jobs/${job.id}/retry`);
  assert.notEqual(retried.id, job.id);
  assert.equal(retried.ownerInstanceId, successor.runtimeInstanceId);
  assert.equal(successor.handle("GET", `/jobs/${job.id}`).error.code, "interrupted");
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).state, "failed");
  successor.handle("POST", `/jobs/${retried.id}/cancel`);
  child.send("inspect old writer");
  const [oldWriter] = (await messages.next()).value;
  assert.deepEqual(oldWriter, { reads: 1, attempts: 1, retryTimers: 1, clearedRetries: 1 });
  await messages.return();
  const restored = JSON.parse(fs.readFileSync(record, "utf8"));
  assert.equal(restored.state, "failed");
  assert.equal(restored.error.code, "interrupted");
});

test("an idle runtime cannot revoke ownership when the durable record cannot be published", { timeout: 10_000 }, async t => {
  const dataRoot = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "media-revocation-denied-"));
  const options = { dataRoot, cepRoot: path.resolve(__dirname, ".."), ffmpeg: process.execPath, ffprobe: process.execPath };
  const media = createMedia(options), successor = createMedia(options);
  t.after(async () => { await successor.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });
  const id = "ab".repeat(16), folder = path.join(dataRoot, "jobs", id);
  fs.mkdirSync(folder);
  const job = { id, kind: "sceneDetection", state: "queued", ownerPid: process.pid,
    ownerInstanceId: media.runtimeInstanceId, ownerRegistered: true };
  fs.writeFileSync(path.join(folder, "job.json"), JSON.stringify(job));
  const registry = path.join(dataRoot, "active-instances"), revoked = path.join(registry, `revoked-${media.runtimeInstanceId}.json`);
  const { rename } = fs.promises;
  let attempts = 0;
  t.mock.method(fs.promises, "rename", async (from, to) => {
    if (to !== revoked) return rename(from, to);
    ++attempts;
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  });
  const failure = error => error.code === "media_revocation_failed" && error.cause?.code === "EACCES";
  await assert.rejects(media.close(), failure);
  await assert.rejects(media.confirmedExit, failure);
  assert.equal(attempts, 3);
  assert.ok(fs.existsSync(path.join(registry, media.runtimeInstanceId)));
  assert.ok(!fs.existsSync(revoked));
  assert.equal(successor.handle("GET", `/jobs/${id}`).state, "queued");
  assert.throws(() => successor.handle("POST", `/jobs/${id}/retry`), { code: "job_active" });
  await delay(250);
  assert.equal(attempts, 3);
});

test("history polling reuses only unchanged terminal records and detects replacement, deletion and owner exit", async t => {
  const dataRoot = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "media-history-"));
  const options = { dataRoot, cepRoot: dataRoot, ffmpeg: path.join(dataRoot, "none") };
  const reader = createMedia(options), writer = createMedia(options);
  t.after(async () => {
    await Promise.all([reader.close(), writer.close()]);
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });
  const done = "a".repeat(32), live = "b".repeat(32);
  const folder = id => path.join(dataRoot, "jobs", id);
  const record = id => path.join(folder(id), "job.json");
  function publish(id, state, name) {
    const file = record(id);
    fs.mkdirSync(folder(id), { recursive: true });
    fs.writeFileSync(file + ".tmp", JSON.stringify({
      id, kind: "audio", state, name, ownerRegistered: true, ownerPid: process.pid,
      ownerInstanceId: writer.runtimeInstanceId, createdAt: id === done ? "2026-01-01" : "2026-02-01",
    }));
    fs.renameSync(file + ".tmp", file);
  }
  publish(done, "completed", "first");
  const reads = t.mock.method(fs, "readFileSync");
  const countReads = id => reads.mock.calls.filter(call => call.arguments[0] === record(id)).length;
  const list = () => reader.handle("GET", "/jobs");
  assert.equal(list()[0].name, "first");
  assert.equal(list()[0].name, "first");
  assert.equal(countReads(done), 1);
  publish(done, "completed", "other");
  publish(live, "running", "live");
  assert.deepEqual(list().map(row => row.name), ["live", "other"]);
  assert.equal(countReads(done), 2);
  assert.equal(list()[0].state, "running");
  await writer.close();
  assert.equal(list()[0].error.code, "interrupted");
  fs.rmSync(folder(done), { recursive: true });
  assert.deepEqual(list().map(row => row.id), [live]);
  assert.equal(countReads(done), 2);
});

test("job cursors omit unchanged payloads, keep strokes in details and invalidate on disk and queue changes", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "job-cursor-"));
  const media = createMedia({ dataRoot: root, cepRoot: root, ffmpeg: path.join(root, "none") });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const id = "a".repeat(32), dir = path.join(root, "jobs", id), file = path.join(dir, "job.json");
  const strokes = [{ index: 2, path: Array(5000).fill([0.1, 0.9]) }];
  const original = { id, state: "completed", kind: "matte", options: { retouch: { jobId: "b".repeat(32), layerId: 10, strokes } },
    results: [{ layerId: 10, artifacts: [{ mediaType: "sequence", frames: 5 }] }] };
  fs.mkdirSync(dir);
  fs.writeFileSync(file, JSON.stringify(original));
  const watcher = t.mock.method(fs, "watch");
  const poll = (since, delta) => media.handle("GET", "/jobs", undefined, { since, delta });
  const first = poll(0);
  assert.equal(first.jobs[0].options.retouch.strokeCount, 1);
  assert.equal(first.jobs[0].options.retouch.strokes, undefined);
  assert.deepEqual(first.jobs[0].results, original.results);
  const full = media.handle("GET", "/jobs/" + id);
  assert.deepEqual(full.options.retouch.strokes, strokes);
  assert.deepEqual(media.handle("GET", "/jobs"), [original]);
  let visits = 0;
  Object.defineProperty(full, "options", { get() { visits++; return original.options; } });
  const { revision, instance } = first;
  assert.deepEqual(JSON.parse(JSON.stringify(poll(revision, instance))), { revision, instance, unchanged: true });
  assert.equal(visits, 0, "unchanged records must not be projected or serialized");
  const queued = submitSubtitle(media);
  const added = poll(revision, instance);
  assert.ok(added.revision > revision);
  assert.deepEqual(added.order, [queued.id, id]);
  assert.deepEqual(added.jobs.map(job => job.id), [queued.id]);
  assert.equal(visits, 0);
  media.handle("POST", "/jobs/" + queued.id + "/cancel");
  const canceled = poll(added.revision);
  assert.ok(canceled.revision > added.revision);
  assert.equal(canceled.jobs[0].state, "canceled");
  assert.equal(poll(canceled.revision).unchanged, true);
  assert.equal(poll(canceled.revision, "different-instance").jobs.length, 2);
  assert.equal((await media.clearCache()).removedJobs, 1);
  const removed = poll(canceled.revision, instance);
  assert.deepEqual(removed.order, [id]);
  assert.ok(removed.revision > canceled.revision);
  const changed = once(watcher.mock.calls[0].result.ref(), "change");
  fs.writeFileSync(file, JSON.stringify({ ...original, state: "failed" }));
  await changed;
  const updated = poll(removed.revision);
  assert.ok(updated.revision > removed.revision);
  assert.equal(updated.jobs[0].state, "failed");
  assert.equal(updated.jobs[0].options.retouch.strokeCount, 1);
  assert.equal(poll(updated.revision).unchanged, true);
});

test("job cursors advance during execution, between layers and at the final receipt", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "job-progress-"));
  const media = createMedia({ dataRoot: root, cepRoot: root, ffmpeg: path.join(root, "none") });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const layers = [8, 9].map(id => ({ id, name: "字幕" + id, eligible: false, sourceIn: 0,
    sourceOut: 2, rangeStart: 0, rangeEnd: 2 }));
  const captions = [{ start: 0, end: 1, text: "字幕" }];
  const submitted = media.handle("POST", "/jobs", { kind: "subtitleExport",
    selection: { composition: { frameDuration: 1 / 24 }, layers },
    options: { language: "zh", captionsByLayer: { 8: captions, 9: captions } } });
  const states = [];
  let cursor = { since: 0 };
  function sample() {
    const page = media.handle("GET", "/jobs", undefined, cursor);
    assert.ok(page.revision > cursor.since);
    cursor = { since: page.revision, delta: page.instance };
    const [row] = page.jobs;
    states.push([row.state, row.progress]);
    assert.equal(media.handle("GET", "/jobs", undefined, cursor).unchanged, true);
  }
  sample();
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (String(file).endsWith(".srt")) sample();
    return write(file, ...args);
  });
  await finishJob(media, submitted);
  sample();
  assert.deepEqual(states, [["queued", 0], ["running", 0], ["running", 0.5], ["completed", 1]]);
});

test("delivery persists through retry and restart and two runtimes cannot both claim a completed job", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "job-delivery-"));
  const options = { dataRoot: root, cepRoot: root, ffmpeg: process.env.AELOC_CEP_FFMPEG || process.execPath,
    ffprobe: process.env.AELOC_CEP_FFPROBE || process.execPath };
  const media = createMedia(options), peer = createMedia(options);
  t.after(async () => {
    await Promise.all([media.close(), peer.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const delivery = { mode: "archive", projectSessionId: "original", projectPath: "E:/test.aep",
    splitFolder: { folderName: "镜头", sourceAssetId: "asset1" } };
  const request = { kind: "sceneExport", delivery,
    selection: { detached: true, composition: { id: 0, frameDuration: 1 / 24 }, layers: [
      { id: 7, eligible: true, sourcePath: __filename, sourceIn: 0, sourceOut: 2, rangeStart: 0, rangeEnd: 2 }
    ] } };
  assert.throws(() => media.handle("POST", "/jobs", { ...request, delivery: { ...delivery, projectSessionId: "" } }),
    { code: "invalid_delivery", committed: false });
  const created = media.handle("POST", "/jobs", request);
  const route = "/jobs/" + created.id;
  const record = path.join(root, "jobs", created.id, "job.json");
  const read = () => JSON.parse(fs.readFileSync(record, "utf8"));
  assert.deepEqual(read().delivery, delivery);
  media.handle("POST", route + "/cancel");
  const retry = peer.handle("POST", route + "/retry");
  assert.deepEqual(retry.delivery, delivery);
  peer.handle("POST", "/jobs/" + retry.id + "/cancel");
  fs.writeFileSync(record, JSON.stringify({ ...read(), state: "completed", results: [{ artifacts: [{ mediaType: "video" }] }] }));
  const first = peer.handle("GET", "/jobs", undefined, { since: 0 });
  const claim = media.handle("POST", route + "/claim", {});
  assert.equal(claim.claimed, true);
  assert.equal(read().deliveryClaim, claim.claim);
  assert.deepEqual(peer.handle("POST", route + "/claim", {}), { claimed: false });
  assert.throws(() => peer.handle("POST", route + "/delivered", { claim: "stale" }), { code: "delivery_conflict" });
  assert.ok(peer.handle("GET", "/jobs", undefined, { since: first.revision }).revision > first.revision);
  await media.close();
  assert.deepEqual(peer.handle("POST", route + "/claim", {}), { claimed: false });
  const resumed = peer.handle("POST", route + "/claim", { previousClaim: claim.claim });
  assert.notEqual(resumed.claim, claim.claim);
  peer.handle("POST", route + "/delivered", { claim: resumed.claim });
  assert.equal(read().deliveryCompleted, true);
  assert.equal(read().deliveredToAe, false);
  assert.equal(read().deliveryClaim, undefined);
  assert.deepEqual(peer.handle("POST", route + "/claim", {}), { claimed: false });
});

test("polling a history larger than the byte limit retains cached entries", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "large-history-"));
  const media = createMedia({ dataRoot: root, cepRoot: root, ffmpeg: path.join(root, "none") });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const text = "a".repeat(3 * 1024 * 1024);
  for (const key of ["a", "b", "c"]) {
    const id = key.repeat(32), folder = path.join(root, "jobs", id);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "job.json"), JSON.stringify({
      id, kind: "audio", state: "completed", createdAt: key, results: [{ text }],
    }));
  }
  const reads = t.mock.method(fs, "readFileSync");
  const count = () => reads.mock.calls.filter(call => String(call.arguments[0]).endsWith("job.json")).length;
  const list = () => media.handle("GET", "/jobs").map(row => row.createdAt);
  assert.deepEqual(list(), ["c", "b", "a"]);
  assert.equal(count(), 3);
  assert.deepEqual(list(), ["c", "b", "a"]);
  assert.equal(count(), 4);
});

test("cache cleanup keeps completed deliverables and AE imports but removes intermediate and failed jobs", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "protected-outputs-"));
  const media = createMedia({ dataRoot: root, cepRoot: root, ffmpeg: path.join(root, "none") });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const retained = [], removed = [];
  function record(kind, list, fields = {}) {
    const id = crypto.randomBytes(16).toString("hex"), dir = path.join(root, "jobs", id);
    fs.mkdirSync(dir);
    const output = path.join(dir, "output");
    fs.writeFileSync(output, id);
    const job = { id, kind, state: "completed", options: {}, results: [
      { artifacts: [{ mediaType: "srt" }] }, { artifacts: [{ mediaType: "video", path: output }] },
    ], ...fields };
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job));
    list.push({ dir, id, output });
    return id;
  }
  for (const kind of ["matte", "enhance", "audio", "quickExport", "sceneExport"]) record(kind, retained);
  record("sceneExport", retained, { deliveredToAe: true, results: [] });
  const delivered = record("matte", retained, { options: { preview: true } });
  const route = "/jobs/" + delivered;
  assert.deepEqual(media.handle("POST", route + "/delivered"), { id: delivered, deliveredToAe: true });
  assert.equal(media.handle("GET", route).deliveredToAe, true);
  for (const options of [{ preview: true }, { pickFrame: true }, { deduplicate: "review" }]) record("matte", removed, { options });
  for (const kind of ["transcribe", "sceneDetection", "beatMarkers", "subtitleTranslation"]) record(kind, removed);
  for (const results of [[], [{ artifacts: [{ mediaType: "srt" }] }], [{ artifacts: [null, []] }]]) {
    record("audio", removed, { results });
  }
  for (const state of ["failed", "canceled"]) {
    const id = record("quickExport", removed, { state, deliveredToAe: true });
    assert.throws(() => media.handle("POST", "/jobs/" + id + "/delivered"), { code: "job_not_completed" });
  }
  const result = await media.clearCache();
  assert.equal(result.preservedOutputJobs, retained.length);
  assert.equal(result.removedJobs, removed.length);
  assert.equal(result.skippedJobs, 0);
  for (const { dir, id, output } of retained) {
    assert.equal(fs.readFileSync(output, "utf8"), id);
    const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
    assert.equal(job.id, id);
    if (id === delivered) assert.equal(job.deliveredToAe, true);
  }
  for (const { dir } of removed) assert.equal(fs.existsSync(dir), false);
});

test("cache cleanup preserves a job replaced while measuring its output", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "replaced-job-"));
  const media = createMedia({ dataRoot: root, cepRoot: root, ffmpeg: path.join(root, "none") });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const id = "a".repeat(32), dir = path.join(root, "jobs", id);
  fs.mkdirSync(dir);
  const record = path.join(dir, "job.json");
  const job = { id, kind: "audio", state: "completed" };
  fs.writeFileSync(record, JSON.stringify(job));
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, "readdir", async (folder, ...args) => {
    const entries = await readdir(folder, ...args);
    if (folder === dir) {
      fs.writeFileSync(record + ".tmp", JSON.stringify({ ...job, state: "running" }));
      fs.renameSync(record + ".tmp", record);
    }
    return entries;
  });
  const result = await media.clearCache();
  assert.equal(result.removedJobs, 0);
  assert.equal(result.skippedJobs, 1);
  assert.equal(JSON.parse(fs.readFileSync(record, "utf8")).state, "running");
});

test("accepts direct audio-only selections for subtitles and audio extraction", () => {
  const layer = {
    id: 8, eligible: false, mediaMode: "direct", hasAudio: true, hasVideo: false,
    sourcePath: path.resolve("english.wav"), sourceIn: 0, sourceOut: 2,
    rangeStart: 2.5, rangeEnd: 4.5
  };
  const selection = { composition: { frameDuration: 1 / 24 }, layers: [layer] };
  const available = { available: true };
  const features = { transcribe: available, audioExtract: available, sceneDetection: available };
  assert.deepEqual(validate({ kind: "transcribe", selection, options: { language: "en" } }, features), { language: "en" });
  assert.deepEqual(validate({ kind: "audio", selection }, features), { mode: "extract" });
  assert.throws(() => validate({ kind: "sceneDetection", selection }, features), { code: "unsupported_layer" });
  assert.throws(() => validate({
    kind: "transcribe", selection: { ...selection, layers: [{ ...layer, mediaMode: "render" }] }
  }, features), { code: "unsupported_layer" });
});

test("validates model IDs and checks availability for the exact operation selected", () => {
  const selection = { composition: { frameDuration: 1 / 24 }, layers: [{
    id: 8, eligible: true, sourcePath: path.resolve("source.mp4"), sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1
  }] };
  const available = { available: true };
  const missing = { available: false, reason: "fixture missing" };
  const features = {
    enhancement: available, interpolation: missing, interpolationAnime: available,
    upscaleGeneral: missing, upscaleGeneral2x: missing,
    pg104: available, rife426: missing, rife: available, ffmpegInterpolation: missing,
    cuganAnime: available, cuganAnime2x: available, cuganAnime4x: missing, esrganGeneral: available, esrganAnime: missing,
    transcribe: missing, qwen3Asr: available, whisper: missing,
  };
  const enhanceOptions = options => validate({ kind: "enhance", selection, options }, features);
  const transcriptOptions = options => validate({ kind: "transcribe", selection, options }, features);
  for (const value of ["unknown", 1, null]) {
    assert.throws(() => enhanceOptions({ interpolationModel: value }), { status: 400, code: "invalid_options" });
    assert.throws(() => enhanceOptions({ upscaleModel: value }), { status: 400, code: "invalid_options" });
    assert.throws(() => transcriptOptions({ asrModel: value }), { status: 400, code: "invalid_options" });
  }
  for (const options of [
    { fps: 48 }, { fps: 48, interpolationModel: "rife426" }, { fps: 48, interpolationModel: "ffmpeg" },
    { scale: 2 }, { scale: 4, upscaleModel: "cuganAnime" }, { upscaleModel: "esrganAnime" }
  ]) {
    assert.throws(() => enhanceOptions(options), { status: 503, code: "media_unavailable", message: missing.reason });
  }
  assert.throws(() => transcriptOptions({ asrModel: "whisper" }), { status: 503, code: "media_unavailable" });
  assert.equal(enhanceOptions({ model: "anime", fps: 48, interpolationModel: "auto" }).interpolationModel, "auto");
  assert.equal(enhanceOptions({ fps: 48, interpolationModel: "pg104" }).interpolationModel, "pg104");
  assert.equal(enhanceOptions({ scale: 2, upscaleModel: "cuganAnime" }).upscaleModel, "cuganAnime");
  assert.equal(enhanceOptions({ scale: 2, upscaleModel: "esrganGeneral" }).upscaleModel, "esrganGeneral");
  for (const asrModel of ["qwen3Asr:vulkan", "qwen3Asr:cpu"]) {
    assert.equal(transcriptOptions({ asrModel }).asrModel, asrModel);
  }
});

test("validates CPU and CUDA separation choices and routes auto to an installed model", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "roformer-models-"));
  const live = [];
  t.after(async () => {
    await Promise.all(live.map(media => media.close()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cpu = "upstream-separation/python/python.exe";
  const cuda = "svfi/upstream-interpolation/python/python.exe";
  const config = "upstream-separation/roformer.yaml";
  const manifest = "upstream-interpolation.inventory.json";
  const shared = "upstream-separation/python-deps-mdxc/audio_separator/__init__.py";
  const cpuTorch = "upstream-separation/python-deps-mdxc/torch/lib/torch_cpu.dll";
  const cudaTorch = "svfi/upstream-interpolation/support/torch/lib/torch_cuda.dll";
  const separation = modelEntry(root, cpu, "upstream-separation/roformer.ckpt", [config, cpuTorch, shared], { config });
  fs.writeFileSync(path.join(root, "models.lock.json"), JSON.stringify({ models: { separation } }));

  const selection = { composition: { frameDuration: 1 / 24 }, layers: [{
    id: 8, eligible: true, sourcePath: path.join(root, "source.wav"), sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1,
  }] };
  const open = name => {
    const media = createMedia({ cepRoot: path.join(__dirname, ".."), dataRoot: path.join(root, name),
      modelsRoot: root, ffmpeg: process.execPath, ffprobe: process.execPath });
    live.push(media);
    return media;
  };
  const submit = (media, separationModel) =>
    media.handle("POST", "/jobs", { kind: "audio", selection, options: { mode: "separate", separationModel } });
  const accept = (media, id, stored = id) => {
    const job = submit(media, id);
    assert.equal(job.options.separationModel, stored);
    assert.equal(media.handle("POST", `/jobs/${job.id}/cancel`).state, "canceled");
  };
  const choices = media => media.mediaModels.audioSeparate.map(({ id, available }) => [id, available]);
  const cpuMedia = open("cpu-only");
  assert.deepEqual(choices(cpuMedia), [["auto", true], ["roformer:cuda", false], ["roformer:cpu", true]]);
  assert.ok(cpuMedia.features.audioSeparate.available);
  assert.equal(cpuMedia.features.audioSeparateCpu.backend, "CPU");
  assert.equal(cpuMedia.features.audioSeparateCuda.available, false);
  for (const invalid of ["roformer", "GPU", 1, null]) {
    assert.throws(() => submit(cpuMedia, invalid), { code: "invalid_options", status: 400 });
  }
  assert.throws(() => submit(cpuMedia, "roformer:cuda"), { code: "media_unavailable", status: 503 });
  accept(cpuMedia, undefined, "auto");
  accept(cpuMedia, "roformer:cpu");

  const cudaRuntime = modelEntry(root, cuda, "svfi/pg104.pt", [manifest, "svfi/pg104.py"],
    { config: "svfi/pg104.py", runtimeManifest: manifest });
  const runtime = modelEntry(root, cuda, cudaTorch);
  const inventory = JSON.stringify({ files: { [cudaTorch]: runtime.files[cudaTorch] } });
  fs.writeFileSync(path.join(root, manifest), inventory);
  cudaRuntime.files[manifest] = crypto.createHash("sha256").update(inventory).digest("hex");
  fs.writeFileSync(path.join(root, "models.svfi.lock.json"), JSON.stringify({ models: { pg104: cudaRuntime } }));
  const both = open("both");
  assert.deepEqual(choices(both), [["auto", true], ["roformer:cuda", true], ["roformer:cpu", true]]);
  assert.equal(both.features.audioSeparateCuda.backend, "CUDA");
  accept(both, "roformer:cuda");
  accept(both, "roformer:cpu");

  const output = path.join(root, "stems");
  fs.mkdirSync(output);
  const bothModels = createModels(root);
  function route(models, requested, expected) {
    let device;
    const run = async (binary, args, onLine) => {
      assert.equal(binary, path.join(root, expected === "CPU" ? cpu : cuda));
      assert.equal(argument(args, "--device"), expected.toLowerCase());
      onLine("separation_model=" + JSON.stringify({ backend: expected }), "stdout");
    };
    return models.separate(run, path.join(root, "audio.wav"), output, model => { device = model.backend; },
      () => {}, undefined, requested).then(({ separationModel }) => {
      assert.equal(device, expected);
      assert.equal(separationModel.backend, expected);
    });
  }
  await route(bothModels, "auto", "CUDA");
  await route(bothModels, "roformer:cpu", "CPU");
  const stems = ["vocals", "background"].map(stem => path.join(output, stem + ".wav"));
  const attempts = [];
  let cudaError = "media_process_failed";
  const retry = async (binary, args, onLine) => {
    const device = argument(args, "--device");
    attempts.push(device);
    assert.equal(binary, path.join(root, device === "cuda" ? cuda : cpu));
    assert.ok(stems.every(file => !fs.existsSync(file)));
    if (device === "cuda") {
      for (const file of stems) fs.writeFileSync(file, "incomplete stem");
      onLine("separation_cuda_unavailable=device", "stderr");
      throw failure(cudaError, "CUDA device unavailable", 422);
    }
    for (const file of stems) fs.writeFileSync(file, "CPU stem");
    onLine('separation_model={"backend":"CPU"}', "stdout");
  };
  const separate = preferred => bothModels.separate(retry, "audio.wav", output, () => {}, () => {}, undefined, preferred);
  await assert.rejects(separate("roformer:cuda"),
    { code: "separation_cuda_unavailable", status: 422 });
  assert.deepEqual(attempts.splice(0), ["cuda"]);
  assert.ok(stems.every(file => !fs.existsSync(file)));
  cudaError = "canceled";
  await assert.rejects(separate("auto"), { code: "canceled" });
  assert.deepEqual(attempts.splice(0), ["cuda"]);
  assert.ok(stems.every(file => !fs.existsSync(file)));
  cudaError = "media_process_failed";
  const recovered = await separate("auto");
  assert.deepEqual(attempts, ["cuda", "cpu"]);
  assert.equal(recovered.separationModel.backend, "CPU");
  assert.deepEqual([recovered.vocals, recovered.background].map(file => fs.readFileSync(file, "utf8")), ["CPU stem", "CPU stem"]);

  fs.unlinkSync(path.join(root, cpu));
  const cudaMedia = open("cuda-only");
  assert.deepEqual(choices(cudaMedia), [["auto", true], ["roformer:cuda", true], ["roformer:cpu", false]]);
  assert.throws(() => submit(cudaMedia, "roformer:cpu"), { code: "media_unavailable", status: 503 });
  fs.writeFileSync(path.join(root, cpu), cpu);
  fs.unlinkSync(path.join(root, cudaTorch));
  await assert.rejects(route(bothModels, "roformer:cuda", "CUDA"), { code: "model_integrity", status: 503 });
  await route(createModels(root), "auto", "CPU");
});

test("catalog exposes only 4x when that is the only installed Real-CUGAN scale", t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "cugan-4x-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cuganAnime4x = modelEntry(root, "cugan.exe", "up4x-conservative.param", ["up4x-conservative.bin"]);
  fs.writeFileSync(path.join(root, "models.svfi.lock.json"), JSON.stringify({ models: { cuganAnime4x } }));
  const models = createModels(root);
  const { upscale } = models.catalog(false);
  assert.deepEqual(Object.fromEntries(upscale.map(item => [item.id, item.scales])), {
    auto: [4], esrganGeneral: [], cuganAnime: [4], esrganAnime: []
  });
  assert.equal(upscale.find(item => item.id === "auto").available, true);
  const cugan = upscale.find(item => item.id === "cuganAnime");
  assert.equal(cugan.available, true);
  assert.match(cugan.reason, /2×/);
  assert.equal(models.upscaleKey("anime", 4), "cuganAnime4x");
  assert.equal(models.upscaleKey("general", 4), "cuganAnime4x");
  assert.equal(models.features[models.upscaleKey("anime", 2)].available, false);
  assert.equal(models.features[models.upscaleKey("general", 2)].available, false);
});

test("an unpreferred Qwen-only install can submit explicit ASR but not auto", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "qwen-only-"));
  let media;
  t.after(async () => {
    await media?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const config = "qwen3-forced-aligner-0.6b-q8_0.gguf";
  const qwen3Asr = modelEntry(root, "qwen.exe", "qwen3-asr-0.6b-q8_0.gguf", [config], { config });
  fs.writeFileSync(path.join(root, "models.asr.lock.json"),
    JSON.stringify({ schemaVersion: 1, models: { qwen3Asr } }));
  // This test only submits and cancels queued jobs. Model executables and FFmpeg do not process media.
  media = createMedia({ cepRoot: path.join(__dirname, ".."), dataRoot: path.join(root, "jobs"),
    modelsRoot: root, ffmpeg: process.execPath, ffprobe: process.execPath });
  const { transcribe } = media.mediaModels;
  const auto = transcribe.find(item => item.id === "auto");
  assert.equal(auto.available, false);
  assert.equal(auto.reason, media.features.transcribe.reason);
  const selection = { composition: { frameDuration: 1 / 24 }, layers: [{
    id: 8, eligible: true, sourcePath: path.join(root, "source.wav"), sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1
  }] };
  const submit = options => media.handle("POST", "/jobs", { kind: "transcribe", selection, options });
  for (const options of [{}, { asrModel: "auto" }]) {
    assert.throws(() => submit(options), { status: 503, code: "media_unavailable", message: auto.reason });
  }
  for (const asrModel of ["qwen3Asr:cpu", "qwen3Asr:vulkan"]) {
    assert.equal(transcribe.find(item => item.id === asrModel).available, true);
    const job = submit({ asrModel });
    assert.equal(job.state, "queued");
    assert.equal(job.options.asrModel, asrModel);
    assert.equal(media.handle("POST", `/jobs/${job.id}/cancel`).state, "canceled");
  }
});

test("detects, previews and reopens cuts for the cropped composition range", {
  skip: !scratch || !fixtures
}, async () => {
  fs.mkdirSync(scratch, { recursive: true });
  const settings = {
    cepRoot: path.join(__dirname, ".."),
    dataRoot: fs.mkdtempSync(path.join(scratch, "scene-"))
  };
  const media = createMedia(settings);
  assert.equal(media.available, true, media.reason);
  const selection = {
    composition: { id: 15, frameDuration: 1 / 24 },
    layers: [{
      id: 8, name: "已裁剪视频", eligible: true, sourcePath: path.join(fixtures, "scene-source.mp4"),
      sourceIn: 1.25, sourceOut: 5.25, rangeStart: 3.5, rangeEnd: 7.5
    }]
  };
  const input = { kind: "sceneDetection", selection, options: { threshold: 0.32 } };
  assert.throws(() => media.handle("POST", "/jobs", { ...input, options: { threshold: 1 } }),
    { code: "invalid_threshold" });
  const canceled = media.handle("POST", "/jobs", input);
  assert.equal(media.handle("POST", `/jobs/${canceled.id}/cancel`).state, "canceled");
  const retry = media.handle("POST", `/jobs/${canceled.id}/retry`);
  assert.notEqual(retry.id, canceled.id);
  const endpoint = `/jobs/${retry.id}`;
  const otherPanel = createMedia(settings);
  assert.equal(otherPanel.handle("GET", endpoint).state, "queued");
  assert.throws(() => otherPanel.handle("POST", endpoint + "/cancel"), { code: "job_owned_elsewhere" });
  const deadline = Date.now() + 20_000;
  let job = media.handle("GET", endpoint);
  while (["queued", "running"].includes(job.state) && Date.now() < deadline) {
    await delay(150);
    job = media.handle("GET", endpoint);
  }
  assert.equal(job.state, "completed", JSON.stringify(job.error));
  assert.equal(job.progress, 1);
  assert.deepEqual(job.selection, selection);
  const [result] = job.results;
  assert.equal(result.layerId, 8);
  assert.deepEqual(result.cuts, [4.25, 6.25]);
  assert.deepEqual(result.thumbnails.map(({ time }) => time), result.cuts);
  assert.ok(result.thumbnails.every(image => fs.statSync(image.path).size > 0));
  assert.equal(result.previewDuration, 4);
  assert.ok(fs.statSync(result.previewPath).size > 0);
  assert.deepEqual(otherPanel.handle("GET", endpoint), job);

  const noCuts = await finishJob(media, media.handle("POST", "/jobs", {
    ...input,
    selection: { ...selection, layers: [{ ...selection.layers[0], sourceIn: 0, sourceOut: 1, rangeEnd: 4.5 }] }
  }));
  assert.deepEqual(noCuts.results[0].cuts, []);
  assert.deepEqual(noCuts.results[0].thumbnails, []);
  assert.ok(fs.statSync(noCuts.results[0].previewPath).size > 0);

  const stale = media.handle("POST", "/jobs", {
    ...input,
    selection: { ...selection, layers: [{ ...selection.layers[0], sourceFileSize: 1 }] }
  });
  while (["queued", "running"].includes(stale.state) && Date.now() < deadline) await delay(50);
  assert.equal(stale.state, "failed");
  assert.equal(stale.error.code, "source_changed");
  const queued = media.handle("POST", "/jobs", input);
  await media.close();
  assert.equal(queued.state, "canceled");
});

function fixtureMedia(modelsRoot) {
  fs.mkdirSync(scratch, { recursive: true });
  return createMedia({
    cepRoot: path.join(__dirname, ".."),
    dataRoot: fs.mkdtempSync(path.join(scratch, "modules-")), modelsRoot,
  });
}

function croppedLayer() {
  return {
    id: 8, name: "已裁剪视频", eligible: true, sourcePath: path.join(fixtures, "scene-source.mp4"),
    sourceIn: 1.25, sourceOut: 5.25, rangeStart: 3.5, rangeEnd: 7.5
  };
}

async function finishJob(media, submitted, timeout = 25_000) {
  const endpoint = "/jobs/" + submitted.id;
  const deadline = Date.now() + timeout;
  let job = media.handle("GET", endpoint);
  while (["queued", "running"].includes(job.state) && Date.now() < deadline) {
    await delay(40);
    job = media.handle("GET", endpoint);
  }
  assert.equal(job.state, "completed", JSON.stringify(job.error));
  return job;
}

const trackingFixture = process.env.AELOC_CEP_TRACKING_FIXTURE;

test("matte requests alpha decoding and reads tagged VP9 with libvpx before the input", async t => {
  const directory = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "matte-vp9-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, "source.webm");
  fs.writeFileSync(sourcePath, "");
  const ffmpeg = require("./ffmpeg.cjs");
  const inspect = t.mock.method(ffmpeg, "inspect");
  const visualPath = require.resolve("./visual.cjs");
  const cached = require.cache[visualPath];
  let matte;
  try {
    delete require.cache[visualPath];
    ({ matte } = require(visualPath));
  } finally {
    require.cache[visualPath] = cached;
  }
  const inputs = [];
  function run(bin, args, onLine) {
    if (bin === "ffprobe") {
      onLine(JSON.stringify({ streams: [{ codec_type: "video", codec_name: "vp9", tags: { alpha_mode: "1" },
        avg_frame_rate: "24/1", duration: "1" }] }), "stdout");
      return;
    }
    assert.equal(bin, "ffmpeg");
    const index = args.indexOf("-i");
    inputs.push(args.slice(index - 2, index + 2));
    fs.writeFileSync(args.at(-1).replace("%08d", "00000001"), "");
  }
  for (const mode of ["person", "videoFine"]) {
    await matte({ run, ffmpeg: "ffmpeg", ffprobe: "ffprobe", directory, progress() {},
      job: { options: { mode, pickFrame: true, frameIndex: 0 } }, layer: { sourcePath, sourceIn: 0, sourceOut: 1 } });
  }
  assert.deepEqual(inspect.mock.calls.map(call => [call.arguments[3], call.arguments[4].decodeAlpha]),
    [["picture", true], ["video", true]]);
  assert.deepEqual(inputs, Array(2).fill(["-c:v", "libvpx-vp9", "-i", fs.realpathSync(sourcePath)]));
});

test("tracks a selected subject from the cropped first frame and keeps the source timing", {
  skip: !scratch || !trackingFixture,
  timeout: 180_000
}, async () => {
  const media = fixtureMedia(process.env.AELOC_CEP_TRACKING_MODELS_ROOT);
  try {
    assert.equal(media.features.matteTrack.available, true, media.features.matteTrack.reason);
    const selection = {
      composition: { id: 15, frameDuration: 1 / 24 },
      layers: [{ id: 8, name: "选中的视频", eligible: true, hasVideo: true, isStill: false,
        sourcePath: trackingFixture, sourceIn: 0.25, sourceOut: 2.25, rangeStart: 3.5, rangeEnd: 5.5 }]
    };
    const request = { kind: "matte", selection };
    assert.throws(() => media.handle("POST", "/jobs", { ...request, options: { mode: "track" } }),
      { code: "missing_subject" });
    const seed = await finishJob(media, media.handle("POST", "/jobs", {
      ...request, options: { mode: "track", preview: true, pickFrame: true }
    }));
    assert.ok(fs.statSync(seed.results[0].previewPath).size > 0);
    assert.deepEqual(seed.results[0].artifacts, []);
    const options = { mode: "track", seedId: seed.id, prompt: { x: 0.36, y: 0.51 } };
    assert.throws(() => media.handle("POST", "/jobs", { ...request, options: { ...options, prompt: { x: -1, y: 0 } } }),
      { code: "missing_subject" });
    const tracked = await finishJob(media, media.handle("POST", "/jobs", { ...request, options }), 160_000);
    assert.deepEqual(tracked.selection, selection);
    const [artifact] = tracked.results[0].artifacts;
    assert.equal(artifact.mediaType, "sequence");
    assert.equal(artifact.start, 3.5);
    assert.equal(artifact.duration, 2);
    assert.equal(artifact.frames, 8);
    assert.equal(artifact.frameRate, 4);
    const info = await media.handle("POST", "/media/probe", { path: artifact.path });
    assert.equal(info.pixelFormat, "rgba");
    assert.equal(info.width, 480);
    assert.equal(info.height, 270);
  } finally {
    await media.close();
  }
});

test("exports edited sections and WAV against the captured time of a different baked input", {
  skip: !scratch || !fixtures
}, async t => {
  const media = fixtureMedia();
  t.after(() => media.close());
  const original = { ...croppedLayer(), eligible: false, sourcePath: undefined };
  const selection = { composition: { id: 15, frameDuration: 1 / 24 }, layers: [original] };
  const inputs = [{ layerId: 8, path: path.join(fixtures, "scene-source.mp4"), sourceIn: 1.25, sourceOut: 5.25 }];
  const fixed = await finishJob(media, media.handle("POST", "/jobs", {
    kind: "sceneDetection", selection, inputs, options: { mode: "fixed", seconds: 1.5 }
  }));
  assert.deepEqual(fixed.selection, selection);
  assert.deepEqual(fixed.inputs, inputs);
  assert.deepEqual(fixed.results[0].cuts, [5, 6.5]);
  assert.deepEqual(fixed.results[0].thumbnails.map(item => item.time), [5, 6.5]);
  const clips = await finishJob(media, media.handle("POST", "/jobs", {
    kind: "sceneExport", selection, inputs, options: { cutsByLayer: { 8: [6.5, 4.5, 4.5] } }
  }));
  assert.deepEqual(clips.results[0].artifacts.map(({ start, duration }) => [start, duration]), [[3.5, 1], [4.5, 2], [6.5, 1]]);
  for (const item of clips.results[0].artifacts) {
    const probe = await media.handle("POST", "/media/probe", { path: item.path });
    assert.ok(Math.abs(probe.duration - item.duration) <= 0.05, JSON.stringify(probe));
    assert.ok(probe.hasAudio);
  }
  const audio = await finishJob(media, media.handle("POST", "/jobs", {
    kind: "audio", selection, inputs
  }));
  const [mix] = audio.results[0].artifacts;
  assert.equal(mix.role, "mix");
  assert.equal(mix.start, 3.5);
  const probe = await media.handle("POST", "/media/probe", { path: mix.path });
  assert.equal(probe.hasVideo, false);
  assert.equal(probe.hasAudio, true);
  assert.equal(probe.duration, 4);
  assert.equal((await media.handle("POST", "/media/probe", { path: path.join(fixtures, "alpha.png") })).isImage, true);
});

test("quick export encodes five formats and exports their artifacts through the existing workspace", {
  skip: !scratch || !fixtures
}, async t => {
  const media = fixtureMedia();
  t.after(async () => {
    await media.close();
    fs.rmSync(media.dataRoot, { recursive: true, force: true });
  });
  assert.deepEqual(media.features.quickExport, { available: true });
  const ffmpeg = process.env.AELOC_CEP_FFMPEG;
  const ffprobe = process.env.AELOC_CEP_FFPROBE;
  const composition = { id: 15, frameDuration: 1 / 24 };
  const layer = { ...croppedLayer(), sourceOut: 2.25, rangeEnd: 4.5 };
  const image = { ...layer, sourcePath: path.join(fixtures, "alpha.png"), sourceIn: 0, sourceOut: 1,
    eligible: false, hasVideo: true, isStill: true, mediaMode: "direct" };
  const video = { composition, layers: [layer] };
  const baked = { composition, layers: [] };
  const inputs = [{ layerId: layer.id, path: layer.sourcePath, sourceIn: 0, sourceOut: 1 }];
  const still = { composition, layers: [image] };
  const submit = (selection, options, inputs) => media.handle("POST", "/jobs", { kind: "quickExport", selection, options, inputs });
  for (const options of [{}, { format: "mp4" }, { format: "gif", fps: 0 }, { format: "mp4_light", maxWidth: 1 }]) {
    assert.throws(() => submit(video, options), { code: "invalid_options" });
  }

  function cli(bin, args, encoding) {
    const result = spawnSync(bin, ["-v", "error", ...args], { encoding, windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout;
  }
  const paths = [];
  for (const [format, selection, extension, codec, options, overrides] of [
    ["mp4_hq", baked, ".mp4", "h264", {}, inputs],
    ["mp4_light", video, ".mp4", "h264", { maxWidth: 319, fps: 12 }],
    ["gif", video, ".gif", "gif", {}],
    ["alpha_webm", still, ".webm", "vp9", {}],
    ["alpha_mov", still, ".mov", "prores", {}]
  ]) {
    const job = await finishJob(media, submit(selection, { format, ...options }, overrides));
    assert.deepEqual(job.selection, selection);
    const [result] = job.results, [artifact] = result.artifacts;
    assert.equal(result.layerId, layer.id);
    assert.equal(artifact.mediaType, format === "gif" ? "image" : "video");
    assert.equal(path.extname(artifact.path), extension);
    assert.equal(artifact.start, overrides ? 0 : 3.5);
    assert.equal(artifact.duration, 1);
    paths.push(artifact.path);
    const details = JSON.parse(cli(ffprobe, [...(format === "gif" ? ["-count_frames"] : []), "-show_entries",
      "format=duration:stream=codec_name,width,height,pix_fmt,avg_frame_rate,nb_read_frames,profile:stream_tags=alpha_mode",
      "-of", "json", artifact.path], "utf8"));
    const [picture, sound] = details.streams;
    assert.equal(picture.codec_name, codec);
    assert.ok(Math.abs(Number(details.format.duration) - 1) <= 0.08, JSON.stringify(details));
    if (format.startsWith("mp4")) {
      assert.equal(picture.pix_fmt, "yuv420p");
      assert.equal(sound.codec_name, "aac");
      const mp4 = fs.readFileSync(artifact.path);
      assert.ok(mp4.indexOf("moov") > 0 && mp4.indexOf("moov") < mp4.indexOf("mdat"));
    }
    if (format === "mp4_light") {
      assert.equal(picture.width, 318);
      assert.equal(picture.avg_frame_rate, "12/1");
    }
    if (format === "gif") {
      assert.equal(Number(picture.nb_read_frames), 15);
      assert.ok(picture.width <= 640);
      assert.equal(sound, undefined);
      assert.ok(!fs.existsSync(path.join(path.dirname(artifact.path), "palette.png")));
      assert.ok((await media.handle("POST", "/media/probe", { path: artifact.path })).hasVideo);
    }
    if (format === "alpha_webm") {
      assert.equal(picture.tags.alpha_mode, "1");
      const frames = JSON.parse(cli(ffprobe, ["-c:v", "libvpx-vp9", "-select_streams", "v:0", "-read_intervals", "%+#1",
        "-show_frames", "-show_entries", "frame=pix_fmt", "-of", "json", artifact.path], "utf8"));
      assert.equal(frames.frames[0].pix_fmt, "yuva420p");
    }
    if (format === "alpha_mov") {
      assert.equal(picture.profile, "4444");
      // The ProRes decoder can expose the 10-bit encoder input in a 12-bit frame.
      assert.match(picture.pix_fmt, /^yuva444p(?:10|12)le$/);
      t.diagnostic("FFprobe ProRes 4444: " + picture.pix_fmt);
    }
    if (format.startsWith("alpha")) {
      const decoder = format === "alpha_webm" ? ["-c:v", "libvpx-vp9"] : [];
      const alpha = cli(ffmpeg, [...decoder, "-i", artifact.path, "-vf", "alphaextract,format=gray",
        "-frames:v", "1", "-f", "rawvideo", "pipe:1"]);
      assert.ok(alpha.some(value => value < 8));
      assert.ok(alpha.some(value => value > 247));
    }
  }
  const directory = path.join(media.dataRoot, "exported");
  fs.mkdirSync(directory);
  const workspace = makeWorkspace({ cepRoot: path.join(__dirname, ".."), dataRoot: path.join(media.dataRoot, "workspace"),
    mediaRoot: media.dataRoot });
  const exported = await workspace.handle("POST", "/workspace/export", { paths, directory });
  assert.equal(exported.paths.length, 5);
  for (const [index, file] of exported.paths.entries()) assert.deepEqual(fs.readFileSync(file), fs.readFileSync(paths[index]));
  const library = await workspace.handle("POST", "/library/save", { paths });
  assert.deepEqual(library.items.map(item => item.kind).sort(), ["image", "video", "video", "video", "video"]);
});

test("reviews and preserves intentional holds, trims video and audio together, and upsamples motion", {
  skip: !scratch || !fixtures
}, async t => {
  const media = fixtureMedia();
  t.after(() => media.close());
  const selection = { composition: { id: 15, frameDuration: 1 / 24 }, layers: [croppedLayer()] };
  const submit = options => finishJob(media, media.handle("POST", "/jobs", { kind: "enhance", selection, options }));
  const review = (await submit({ deduplicate: "review" })).results[0];
  assert.ok(review.duplicateRuns.length >= 2, JSON.stringify(review.duplicateRuns));
  assert.ok(fs.statSync(review.previewPath).size > 0);
  const keep = review.duplicateRuns[0];
  const trim = (await submit({ deduplicate: "remove", keepByLayer: { 8: [keep.start] } })).results[0];
  assert.ok(trim.duration < 3 && trim.duration > 1.5, JSON.stringify(trim));
  assert.ok(trim.removedRuns.every(run => run.start !== keep.start));
  const data = await media.handle("POST", "/media/probe", { path: trim.artifacts[0].path });
  assert.ok(data.hasAudio);
  assert.ok(Math.abs(data.videoDuration - data.audioDuration) <= 1 / 24);
  assert.ok(Math.abs(data.duration - trim.duration) <= 1 / 24);
  const up = (await submit({ fps: 48, preview: true })).results[0];
  assert.equal(up.frameRate, 48);
  assert.equal(up.duration, 4);
  assert.ok(fs.statSync(up.originalPreviewPath).size > 0);
  assert.ok(fs.statSync(up.previewPath).size > 0);
});

test("explicit Real-ESRGAN and RIFE choices override the anime profile and preserve RGB24 2x frames", { skip: !scratch }, async t => {
  fs.mkdirSync(scratch, { recursive: true });
  const directory = fs.mkdtempSync(path.join(path.resolve(scratch), "rife-rgb-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runtime = path.join(__dirname, "..", "runtime", "media");
  const ffmpeg = process.env.AELOC_CEP_FFMPEG || path.join(runtime, "ffmpeg.exe");
  const ffprobe = process.env.AELOC_CEP_FFPROBE || path.join(runtime, "ffprobe.exe");
  const models = choiceModels(path.join(directory, "models"));
  const catalog = models.catalog(false);
  assert.deepEqual(models.interpolationKeys("anime"), ["pg104", "rife"]);
  assert.deepEqual(models.interpolationKeys("general"), ["rife426", "rife"]);
  assert.deepEqual(models.interpolationKeys("general", "pg104"), ["pg104"]);
  assert.deepEqual(models.interpolationKeys("anime", "rife426"), ["rife426"]);
  assert.deepEqual(models.interpolationKeys("anime", "ffmpeg"), []);
  assert.equal(models.upscaleKey("anime", 2), "cuganAnime2x");
  assert.equal(models.upscaleKey("general", 2, "cuganAnime"), "cuganAnime2x");
  assert.equal(models.upscaleKey("general", 4, "cuganAnime"), "cuganAnime4x");
  assert.equal(models.upscaleKey("general", 4, "esrganAnime"), "esrganAnime");
  assert.equal(catalog.upscale.find(item => item.id === "cuganAnime").available, true);
  assert.equal(catalog.interpolation.find(item => item.id === "ffmpeg").available, false);
  assert.ok(catalog.interpolation.find(item => item.id === "ffmpeg").reason);

  const sourcePath = path.join(directory, "baked.avi");
  runTool(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x48:rate=8:duration=0.5",
    "-c:v", "rawvideo", "-threads:v", "1", "-pix_fmt", "bgra", sourcePath]);
  assert.equal((await probe(runTool, ffprobe, sourcePath)).pixelFormat, "bgra");

  let checkedFrames = 0;
  const stages = [];
  const updates = [];
  let currentStage;
  async function run(bin, args, onLine) {
    if (bin === ffmpeg || bin === ffprobe) return runTool(bin, args, onLine);
    const input = argument(args, "-i");
    const output = argument(args, "-o");
    const frames = fs.readdirSync(input).sort();
    if (path.basename(bin) === "rife.exe") {
      for (const frame of frames) {
        const info = await probe(runTool, ffprobe, path.join(input, frame));
        assert.equal(info.pixelFormat, "rgb24", frame);
        assert.deepEqual([info.width, info.height], [128, 96], frame);
        checkedFrames++;
      }
      const count = Number(argument(args, "-n"));
      for (let index = 0; index < count; index++) {
        const name = "frame-" + String(index + 1).padStart(8, "0") + ".png";
        fs.copyFileSync(path.join(input, frames[index % frames.length]), path.join(output, name));
        onLine("input -> " + path.join(output, name) + " done", "stderr");
      }
      return;
    }
    assert.equal(path.basename(bin), "esrgan.exe");
    assert.equal(frames.length, 4);
    assert.deepEqual([argument(args, "-s"), argument(args, "-n")], ["4", "realesrgan-x4plus"]);
    // GPU 可先写完后面的帧。进度为 1/4 时，两侧都必须是已完成的第四帧。
    for (const name of frames.slice().reverse()) {
      const source = path.join(input, name);
      const info = await probe(runTool, ffprobe, source);
      assert.deepEqual([info.width, info.height, info.pixelFormat], [64, 48, "rgb24"], name);
      runTool(ffmpeg, ["-v", "error", "-i", source, "-vf", "scale=iw*4:ih*4", "-pix_fmt", "rgb24",
        "-frames:v", "1", "-threads:v", "1", path.join(output, name)]);
      onLine("input -> " + path.join(output, name) + " done", "stderr");
    }
  }
  const layer = { name: "Baked video", sourcePath, sourceIn: 0, sourceOut: 0.5, rangeStart: 0, rangeEnd: 0.5 };
  const job = { options: { fps: 16, scale: 2, model: "anime", deduplicate: "off",
    interpolationModel: "rife", upscaleModel: "esrganGeneral" } };
  const result = await enhance({ run, ffmpeg, ffprobe, directory, models, layer, job,
    stage(name) { currentStage = name; stages.push(name); },
    progress(fraction, frames) {
      const sample = job.enhancementFrame;
      if (currentStage === "upscaling" && frames?.done === 1) {
        assert.equal(sample.frameIndex, 3);
        assert.equal(path.basename(sample.originalPath), "frame-00000004.png");
        assert.equal(path.basename(sample.enhancedPath), "frame-00000004.png");
        assert.ok(fs.statSync(sample.originalPath).size && fs.statSync(sample.enhancedPath).size);
      }
      updates.push({ stage: currentStage, fraction, frames });
    } });
  assert.equal(checkedFrames, 4);
  assert.equal(job.enhancementFrame, undefined);
  assert.equal((await probe(runTool, ffprobe, result.originalPreviewPath)).width, 64);
  assert.equal((await probe(runTool, ffprobe, result.previewPath)).width, 128);
  assert.equal(fs.existsSync(path.join(directory, "work")), false);
  assert.equal(result.upscaleModel.provider, "Real-ESRGAN");
  assert.equal(result.interpolationModel.provider, "RIFE / NCNN");
  assert.equal(result.artifacts[0].frameRate, 16);
  assert.deepEqual([result.width, result.height], [128, 96]);
  assert.deepEqual(stages, ["analyzing", "preparingFrames", "upscaling", "interpolating", "encoding"]);
  const upscale = updates.filter(update => update.stage === "upscaling" && update.frames);
  assert.deepEqual(upscale[0].frames, { done: 1, total: 4 });
  assert.ok(upscale[0].fraction < upscale.at(-1).fraction);
  assert.deepEqual(upscale.at(-1).frames, { done: 4, total: 4 });
  const interpolate = updates.filter(update => update.stage === "interpolating" && update.frames);
  assert.deepEqual(interpolate.at(-1).frames, { done: 8, total: 8 });
  assert.ok(updates.every((update, index) => !index || update.fraction >= updates[index - 1].fraction));

  const cpuOutput = path.join(directory, "ffmpeg-only");
  fs.mkdirSync(cpuOutput);
  const cpu = await enhance({ run: runTool, ffmpeg, ffprobe, directory: cpuOutput, models, layer,
    job: { options: { fps: 16, model: "anime", deduplicate: "off", interpolationModel: "ffmpeg" } },
    stage() {}, progress() {} });
  assert.equal(cpu.frameRate, 16);
  assert.equal(cpu.interpolationModel.provider, "FFmpeg");
});

test("explicit ASR choices launch only the selected backend", { skip: !scratch || !fixtures }, async t => {
  const directory = fs.mkdtempSync(path.join(scratch, "asr-choice-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const models = choiceModels(path.join(directory, "models"));
  const runtime = path.join(__dirname, "..", "runtime", "media");
  const ffmpeg = process.env.AELOC_CEP_FFMPEG || path.join(runtime, "ffmpeg.exe");
  const ffprobe = process.env.AELOC_CEP_FFPROBE || path.join(runtime, "ffprobe.exe");
  assert.ok(models.catalog(true).transcribe.every(item => item.available));
  const runs = [];
  let rejectVulkan = false;
  const run = (bin, args, onLine, cwd) => {
    if (bin === ffmpeg || bin === ffprobe) return runTool(bin, args, onLine);
    if (path.basename(bin) === "qwen.exe") {
      const backend = argument(args, "--backend");
      runs.push("qwen3Asr:" + backend);
      if (rejectVulkan && backend === "vulkan") throw failure("media_process_failed", "Vulkan unavailable");
      fs.writeFileSync(argument(args, "--text-out"), "Hello.");
      fs.writeFileSync(argument(args, "--words-out"), JSON.stringify([{ word: "Hello", start_sample: 2000, end_sample: 8000 }]));
    } else {
      assert.equal(path.basename(bin), "whisper.exe");
      runs.push("whisper");
      fs.writeFileSync(path.resolve(cwd || directory, argument(args, "-of") + ".srt"),
        "1\n00:00:00,125 --> 00:00:00,500\nHello.\n");
    }
  };
  const recognize = asrModel => transcribe({ run, ffmpeg, ffprobe, layer: croppedLayer(), directory, models,
    job: { options: { language: "en", asrModel } }, stage() {}, progress() {} });
  for (const [asrModel, backend] of [["qwen3Asr:vulkan", "vulkan"], ["qwen3Asr:cpu", "cpu"], ["whisper", undefined]]) {
    const result = await recognize(asrModel);
    assert.equal(result.recognitionModel.backend, backend);
    assert.equal(result.recognitionModel.provider, backend ? "Qwen3-ASR-0.6B" : "whisper.cpp");
    assert.deepEqual(result.captions, [{ start: 0.125, end: 0.5, text: "Hello." }]);
  }
  rejectVulkan = true;
  await assert.rejects(recognize("qwen3Asr:vulkan"), { code: "media_process_failed", message: "Vulkan unavailable" });
  assert.deepEqual(runs, ["qwen3Asr:vulkan", "qwen3Asr:cpu", "whisper", "qwen3Asr:vulkan"]);
});

test("exports manually corrected subtitle text with layer-relative SRT timecodes after the source is unavailable", {
  skip: !scratch || !fixtures
}, async t => {
  const media = fixtureMedia();
  t.after(() => media.close());
  const layer = { ...croppedLayer(), eligible: false, sourcePath: undefined };
  const selection = { composition: { frameDuration: 1 / 24 }, layers: [layer] };
  const captions = [{ start: 0.375, end: 1.8, text: "修订后的字幕\n第二行" }];
  const result = (await finishJob(media, media.handle("POST", "/jobs", {
    kind: "subtitleExport", selection, options: { language: "zh", captionsByLayer: { 8: captions } }
  }))).results[0];
  const [srt] = result.artifacts;
  assert.equal(srt.mediaType, "srt");
  assert.equal(srt.name, "简体中文字幕");
  assert.deepEqual(result.captions, captions);
  assert.match(fs.readFileSync(srt.path, "utf8"), /00:00:00,375 --> 00:00:01,800\n修订后的字幕\n第二行/);
  assert.throws(() => media.handle("POST", "/jobs", {
    kind: "subtitleExport", selection, options: { captionsByLayer: { 8: [{ ...captions[0], end: 6 }] } }
  }), { code: "invalid_captions" });
});

test("keeps the edited SRT clock across all translated versions through the loopback model interface", {
  skip: !scratch || !fixtures
}, async t => {
  const http = require("node:http");
  const media = fixtureMedia();
  const calls = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk.toString("utf8");
    const payload = JSON.parse(raw);
    calls.push({ path: request.url, authorization: request.headers.authorization, payload });
    const lines = JSON.parse(payload.messages[1].content);
    const content = JSON.stringify({ translations: lines.map(text => "translated " + text) });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await media.close();
    await new Promise(resolve => server.close(resolve));
  });
  media.setTranslationProvider(async () => ({
    url: "http://127.0.0.1:" + server.address().port + "/v1/chat/completions",
    model: "subtitles-fixture", apiKey: "fixture-key"
  }));
  assert.equal(media.features.subtitleTranslation.available, true);
  const layer = { ...croppedLayer(), eligible: false, sourcePath: undefined };
  const selection = { composition: { frameDuration: 1 / 24 }, layers: [layer] };
  const captions = [{ start: 0.375, end: 1.8, text: "First line" }, { start: 2, end: 2.4, text: "Second line" }];
  const languages = ["zh", "en", "ja", "ko"];
  const result = (await finishJob(media, media.handle("POST", "/jobs", {
    kind: "subtitleTranslation", selection, options: { languages: [...languages, "zh"], captionsByLayer: { 8: captions } }
  }))).results[0];
  assert.deepEqual(result.captions, captions);
  assert.deepEqual(result.versions.map(item => item.language), languages);
  for (const { captions: translated } of result.versions) {
    assert.deepEqual(translated.map(({ start, end }) => [start, end]), [[0.375, 1.8], [2, 2.4]]);
    assert.equal(translated[0].text, "translated First line");
  }
  assert.equal(result.artifacts.length, languages.length);
  assert.equal(calls.length, languages.length);
  assert.ok(calls.every(call => call.path === "/v1/chat/completions" && call.authorization === "Bearer fixture-key"));
  assert.match(calls[0].payload.messages[0].content, /Simplified Chinese \(简体中文\)/);
  const chinese = result.artifacts.find(item => item.language === "zh");
  assert.equal(path.basename(chinese.path), "captions.zh.srt");
  assert.equal(chinese.name, "简体中文字幕");
  assert.match(fs.readFileSync(chinese.path, "utf8"), /00:00:00,375 --> 00:00:01,800\ntranslated First line/);
});

test("Chinese subtitle detection respects explicit source language and traditional editing terms", () => {
  const { isTargetLanguage } = require("./subtitles.cjs");
  assert.equal(isTargetLanguage("圖層", "zh", "zh"), false);
  assert.equal(isTargetLanguage("檔案", "zh", "auto"), false);
  for (const text of ["大丈夫", "手紙", "切手", "勉強", "先生", "昨日"]) {
    assert.equal(isTargetLanguage(text, "zh", "ja"), false, text);
  }
  for (const source of ["ko", "en"]) assert.equal(isTargetLanguage("先生", "zh", source), false);
  for (const ch of "圖層檔幀預覽顯設錄導頻聲體實時數處檢選擇編輯輸執視鍵標籤組動濾鏡陰漸變縮軌語譯") {
    assert.equal(isTargetLanguage(ch, "zh", "auto"), false, ch);
  }
  assert.equal(isTargetLanguage("把图层移动到合成中央", "zh", "zh"), true);
  assert.equal(isTargetLanguage("在窗口预览关键帧，导出视频和音频", "zh", "auto"), true);
});

test("no GB2312 Han character alone triggers Traditional Chinese translation", () => {
  const { isTargetLanguage } = require("./subtitles.cjs");
  // The two GB2312 Han blocks occupy B0A1-D7F9 and D8A1-F7FE within GBK.
  const bytes = [];
  for (let high = 0xb0; high <= 0xf7; high++) {
    const end = high === 0xd7 ? 0xf9 : 0xfe;
    for (let low = 0xa1; low <= end; low++) bytes.push(high, low);
  }
  const han = new TextDecoder("gbk", { fatal: true }).decode(Uint8Array.from(bytes));
  assert.equal(han.length, 6763);
  for (const ch of han) assert.equal(isTargetLanguage(ch, "zh", "zh"), true, ch);
});

test("detects non-GB2312 Traditional/Japanese Han characters and ambiguous Japanese Kanji phrases", () => {
  const { isTargetLanguage } = require("./subtitles.cjs");
  for (const text of ["故鄉", "這是我的故鄉", "这是我的故鄉", "東京駅", "出発", "讀書"]) {
    assert.equal(isTargetLanguage(text, "zh", "auto"), false, text);
    assert.equal(isTargetLanguage(text, "zh", "zh"), false, text);
  }
  assert.equal(isTargetLanguage("明日天気", "zh", "auto"), false);
  assert.equal(isTargetLanguage("明日天気", "zh", "ja"), false);
  assert.equal(isTargetLanguage("好的", "zh", "auto"), true);
  assert.equal(isTargetLanguage("今天天气真好", "zh", "auto"), true);
});

test("skips LLM calls when subtitles are already in the target language while still translating Traditional Chinese and other languages", async t => {
  const { subtitleTranslation, isTargetLanguage } = require("./subtitles.cjs");
  assert.equal(isTargetLanguage("只有相信自己，做的事有意义。", "zh"), true);
  assert.equal(isTargetLanguage("才能继续下去。", "zh"), true);
  assert.equal(isTargetLanguage("在 AE 里用 Qwen3 做抠图", "zh"), true);
  assert.equal(isTargetLanguage("只有相信自己，做的事才有意義。", "zh"), false); // Traditional Chinese still translates
  assert.equal(isTargetLanguage("こんにちは世界", "zh"), false);
  assert.equal(isTargetLanguage("こんにちは世界", "ja"), true);
  assert.equal(isTargetLanguage("안녕하세요", "ko"), true);
  assert.equal(isTargetLanguage("Only believe in yourself", "zh"), false);
  assert.equal(isTargetLanguage("Only believe in yourself", "en", "en"), true);
  assert.equal(isTargetLanguage("Bonjour le monde", "en", "auto"), false);

  const dir = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "sub-skip-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const models = {
    async translate(targetLabel, lines) {
      calls.push({ targetLabel, lines });
      return lines.map(text => "[tr:" + targetLabel.slice(0, 2) + "] " + text);
    }
  };
  const cues = [
    { start: 0, end: 1.5, text: "只有相信自己，做的事有意义。" },
    { start: 1.5, end: 2.8, text: "才能继续下去。" }
  ];
  const sameOnly = await subtitleTranslation({
    job: { options: { languages: ["zh"], captionsByLayer: { 1: cues } } },
    layer: { id: 1 }, directory: dir, progress: () => {}, stage: () => {}, models, signal: undefined, sourceLanguage: "zh"
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(sameOnly.versions[0].captions, cues);

  const zhAndEn = await subtitleTranslation({
    job: { options: { languages: ["zh", "en"], captionsByLayer: { 1: cues } } },
    layer: { id: 1 }, directory: dir, progress: () => {}, stage: () => {}, models, signal: undefined, sourceLanguage: "auto"
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].targetLabel, "English");
  assert.deepEqual(zhAndEn.versions[0].captions, cues);
  assert.equal(zhAndEn.versions[1].captions[0].text, "[tr:En] 只有相信自己，做的事有意义。");

  // P2-02: auto 模式下日语纯汉字短句及含假名批次里的纯汉字句均不得被误判为简体中文跳过
  for (const jaWord of ["大丈夫", "手紙", "勉強", "受付", "切手", "彼女"]) {
    assert.equal(isTargetLanguage(jaWord, "zh", "auto"), false, jaWord);
  }
  const jaCalls = [];
  const jaModels = {
    async translate(targetLabel, lines) {
      jaCalls.push({ targetLabel, lines });
      return lines.map(text => "[zh] " + text);
    }
  };
  const jaCues = [
    { start: 0, end: 1, text: "こんにちは" },
    { start: 1, end: 2, text: "緊急事態宣言発令" },
    { start: 2, end: 3, text: "大丈夫" }
  ];
  const jaTranslated = await subtitleTranslation({
    job: { options: { languages: ["zh"], captionsByLayer: { 1: jaCues } } },
    layer: { id: 1 }, directory: dir, progress: () => {}, stage: () => {}, models: jaModels, signal: undefined, sourceLanguage: "auto"
  });
  assert.equal(jaCalls.length, 1);
  assert.deepEqual(jaCalls[0].lines, ["こんにちは", "緊急事態宣言発令", "大丈夫"]);
  assert.equal(jaTranslated.versions[0].captions[2].text, "[zh] 大丈夫");
});

test("polling 10 MiB of ordinary receipts only reads changed files and notices removed directories", { timeout: 10_000 }, async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "indexed-jobs-"));
  const media = createMedia({ dataRoot: root, cepRoot: root, ffmpeg: path.join(root, "none") });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = path.join(root, "jobs");
  const list = () => media.handle("GET", "/jobs");
  const payload = "x".repeat(40 * 1024);
  function publish(n, name) {
    const id = n.toString(16).padStart(32, "0");
    const dir = path.join(store, id);
    fs.mkdirSync(dir, { recursive: true });
    const createdAt = new Date(1700000000000 + n).toISOString();
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({
      id, kind: "audio", state: "completed", createdAt, name, results: [{ payload }]
    }));
    return dir;
  }
  const dirs = Array.from({ length: 256 }, (_, n) => publish(n, "first"));
  const watch = t.mock.method(fs, "watch");
  const first = list();
  assert.equal(first.length, 256);
  const expected = first.map(job => job.id);
  assert.deepEqual(expected, dirs.map(dir => path.basename(dir)).reverse());
  first.pop();

  const scans = t.mock.method(fs, "readdirSync");
  const stats = t.mock.method(fs, "lstatSync");
  const reads = t.mock.method(fs, "readFileSync");
  const records = spy => spy.mock.calls.map(call => call.arguments[0]).filter(file => file.endsWith("job.json"));
  for (let i = 0; i < 4; i++) assert.deepEqual(list().map(job => job.id), expected);
  assert.equal(scans.mock.calls.filter(call => call.arguments[0] === store).length, 0);
  assert.deepEqual(records(stats), []);
  assert.deepEqual(records(reads), []);

  // A same-size rewrite leaves the parent store's directory entries intact.
  const changed = once(watch.mock.calls[0].result.ref(), "change");
  publish(100, "other");
  await changed;
  assert.equal(list()[155].name, "other");
  assert.deepEqual(records(reads), [path.join(dirs[100], "job.json")]);
  fs.rmSync(dirs[15], { recursive: true });
  const added = publish(256, "new");
  const rows = list();
  assert.equal(rows.length, 256);
  assert.equal(rows[0].name, "new");
  assert.equal(rows.some(row => row.id === path.basename(dirs[15])), false);
  assert.deepEqual(records(reads), [path.join(dirs[100], "job.json"), path.join(added, "job.json")]);
});

test("indexed jobs follow late publication, peer progress, delivery, local cancellation and cleanup", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "job-updates-"));
  const options = { dataRoot: root, cepRoot: root, ffmpeg: path.join(root, "none") };
  const reader = createMedia(options), writer = createMedia(options);
  t.after(async () => {
    await Promise.all([reader.close(), writer.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const list = () => reader.handle("GET", "/jobs");
  const id = "a".repeat(32), dir = path.join(root, "jobs", id);
  const job = { id, kind: "audio", createdAt: "2025-01-01", ownerPid: process.pid,
    ownerRegistered: true, ownerInstanceId: writer.runtimeInstanceId };
  function publish(state, progress) {
    const file = path.join(dir, "job.json");
    fs.writeFileSync(file + ".tmp", JSON.stringify({ ...job, state, progress }));
    fs.renameSync(file + ".tmp", file);
  }
  fs.mkdirSync(dir);
  assert.deepEqual(list(), []);
  publish("running", 0.1);
  assert.equal(list()[0].progress, 0.1);
  assert.equal(reader.hasActiveJobs(), false);
  publish("running", 0.9);
  assert.equal(list()[0].progress, 0.9);
  publish("completed", 1);
  assert.equal(list()[0].state, "completed");
  writer.handle("POST", "/jobs/" + id + "/delivered");
  assert.equal(list()[0].deliveredToAe, true);
  assert.equal(writer.handle("GET", "/jobs")[0].deliveredToAe, true);
  const queued = submitSubtitle(reader);
  assert.equal(reader.hasActiveJobs(), true);
  assert.equal(list()[0].id, queued.id);
  reader.handle("POST", "/jobs/" + queued.id + "/cancel");
  assert.equal(list()[0].state, "canceled");
  assert.equal(reader.hasActiveJobs(), false);
  assert.equal((await reader.clearCache()).removedJobs, 1);
  assert.deepEqual(list().map(row => row.id), [id]);
});

test("back-to-back creates, peer delivery and deletes are visible before watch callbacks run", async t => {
  const root = fs.mkdtempSync(path.join(scratch || os.tmpdir(), "job-clock-"));
  const options = { dataRoot: root, cepRoot: root, ffmpeg: path.join(root, "none") };
  const reader = createMedia(options), writer = createMedia(options);
  t.after(async () => {
    await Promise.all([reader.close(), writer.close()]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const list = () => reader.handle("GET", "/jobs");
  assert.deepEqual(list(), []);
  for (let i = 0; i < 32; i++) {
    const id = i.toString(16).padStart(32, "0");
    const dir = path.join(root, "jobs", id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({
      id, kind: "audio", state: "completed", createdAt: "2026-01-01"
    }));
    assert.deepEqual(list().map(job => job.id), [id]);
    writer.handle("POST", "/jobs/" + id + "/delivered");
    assert.equal(list()[0].deliveredToAe, true);
    fs.rmSync(dir, { recursive: true });
    assert.deepEqual(list(), []);
  }
});
