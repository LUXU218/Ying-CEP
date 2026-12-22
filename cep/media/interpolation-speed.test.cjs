"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Readable, Writable } = require("node:stream");
const { withH264, videoCodec, failure } = require("./ffmpeg.cjs");
const { vulkanOptions } = require("./models.cjs");
const { exportRetainedStream, repairRuns } = require("./visual.cjs");

const hd = { width: 1919, height: 1079, frames: 300, rate: 30 };

test("hardware encoding probes one real frame, caches the result and retries libx264 on a device error", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const probes = [];
  const encodes = [];
  const run = async (ffmpeg, args) => { probes.push(args); };
  const encode = async codec => {
    encodes.push(codec[1]);
    if (encodes.length === 2) throw failure("media_process_failed", "NVENC session lost");
    return "encoded";
  };
  for (let i = 0; i < 3; i++) assert.equal(await withH264(run, "device", hd, encode), "encoded");
  assert.equal(probes.length, 1);
  const probe = probes[0];
  assert.equal(probe[probe.indexOf("-frames:v") + 1], "1");
  assert.equal(probe[probe.indexOf("-c:v") + 1], "h264_nvenc");
  assert.equal(probe[probe.indexOf("-pix_fmt") + 1], "yuv420p");
  assert.deepEqual(probe.slice(-3), ["-f", "null", "-"]);
  assert.deepEqual(encodes, ["h264_nvenc", "h264_nvenc", "libx264", "libx264"]);
  assert.match(warn.mock.calls[0].arguments.join(" "), /session lost/);
});

test("preview probes QSV and AMF if earlier devices fail, short jobs do not pay device startup", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const devices = [];
  const run = async (ffmpeg, args) => {
    const codec = args[args.indexOf("-c:v") + 1];
    devices.push(codec);
    if (codec !== "h264_amf") throw failure("media_process_failed", "no device");
  };
  const encode = codec => codec[1];
  assert.equal(await withH264(run, "preview", { ...hd, frames: 3 }, encode), "libx264");
  assert.deepEqual(devices, []);
  for (let i = 0; i < 2; i++) {
    assert.equal(await withH264(run, "preview", { ...hd, preview: true }, encode), "h264_amf");
  }
  assert.deepEqual(devices, ["h264_nvenc", "h264_qsv", "h264_amf"]);
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(await withH264(run, "preview", hd, encode), "libx264");
});

test("cancel and filesystem failures never trigger another encode or poison the probe", async () => {
  let probes = 0;
  let encodes = 0;
  const run = async () => { probes++; };
  for (const error of [failure("canceled", "cancel"), failure("media_process_failed", "No space left on device"),
    failure("ENOSPC", "write failed"), failure("model_integrity", "hash mismatch")]) {
    await assert.rejects(withH264(run, "cancel", hd, () => { encodes++; throw error; }), e => e === error);
  }
  assert.equal(probes, 1);
  assert.equal(encodes, 4);
  const ac = new AbortController();
  await assert.rejects(withH264(async () => ac.abort(), "aborted", { ...hd, signal: ac.signal },
    () => assert.fail("cannot encode after abort")), { code: "canceled" });
  assert.deepEqual(videoCodec, ["-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p"]);
});

test("NCNN tuning leaves tiling to Vulkan for unknown heaps and never adds a tile flag to RIFE", () => {
  const size = { width: 1280, height: 720, frames: 60 };
  assert.deepEqual(vulkanOptions("rife", size, 8192, 20), ["-j", "3:2:4"]);
  assert.deepEqual(vulkanOptions("rife", hd, 2048, 4), ["-j", "1:1:1"]);
  const low = vulkanOptions("cuganAnime2x", size, 800, 4);
  const high = vulkanOptions("cuganAnime2x", size, 12000, 20);
  assert.equal(low[1], "1:1:1");
  assert.ok(Number(high[3]) > Number(low[3]));
  assert.equal(vulkanOptions("esrganGeneral", hd, undefined, 20)[3], "0");
  assert.equal(vulkanOptions("esrganGeneral", hd, 8192, 20)[1].split(":")[1], "1");
  assert.equal(vulkanOptions("esrganAnime", { ...size, frames: 1 }, 8192, 20)[1], "1:1:1");
});

test("fragmented stream reuses at most two buffers and leaves pending bytes intact until write completes", async () => {
  const total = 61;
  const frameBytes = 16 * 16 * 3 / 2;
  const raw = Buffer.concat(Array.from({ length: total }, (_, i) => Buffer.alloc(frameBytes, i)));
  const chunks = [];
  for (let pos = 0; pos < raw.length; pos += 119) chunks.push(raw.subarray(pos, pos + 119));
  const dec = new EventEmitter();
  const enc = new EventEmitter();
  dec.stderr = new EventEmitter();
  enc.stderr = new EventEmitter();
  dec.stdout = Readable.from(chunks);
  dec.stdout.once("end", () => dec.emit("close", 0));
  const seen = [];
  const buffers = new Set();
  enc.stdin = new Writable({
    highWaterMark: 128,
    write(buf, encoding, done) {
      buffers.add(buf);
      const before = Buffer.from(buf);
      setImmediate(() => {
        assert.deepEqual(buf, before);
        seen.push(buf[0]);
        done();
      });
    }
  });
  enc.stdin.once("finish", () => enc.emit("close", 0));
  const ranges = [[0, 28], [30, 60]];
  await exportRetainedStream(undefined, "ffmpeg", undefined, (_, args) => args.includes("pipe:0") ? enc : dec,
    { file: "frames", start: 0, duration: total / 24, displayWidth: 15, displayHeight: 15 },
    ranges, total, total - 1, 24, [], [], "out", () => {});
  assert.deepEqual(seen, Array.from({ length: total }, (_, i) => i).filter(i => i !== 29));
  assert.ok(buffers.size <= 2, "received " + buffers.size + " distinct assembly buffers");
});

test("NCNN repairs shared references together, ignores held tail copies and never spans a blocked edge", async t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const frames = Array.from({ length: 13 }, (_, i) => "frame-" + String(i + 1).padStart(8, "0") + ".png");
  const items = [{ from: 1, to: 2 }, { from: 3, to: 4 }, { from: 5, to: 6 },
    { from: 7, to: 9 }, { from: 10, to: 11 }];
  const dir = path.join("work", "source-frames");
  const inputs = [], replaced = [], batches = [], singles = [];
  const fileIndex = file => frames.indexOf(path.basename(file));
  t.mock.method(fs, "mkdirSync", () => {});
  t.mock.method(fs.promises, "link", async (from, to) => inputs.push([fileIndex(from), fileIndex(to)]));
  t.mock.method(fs.promises, "rm", async () => {});
  t.mock.method(fs.promises, "readdir", async () => frames.slice(0, batches.at(-1)));
  t.mock.method(fs.promises, "stat", async () => ({ isFile: () => true, size: 128 }));
  t.mock.method(fs.promises, "open", async () => ({
    async read(buf) { return { bytesRead: Buffer.from("89504e470d0a1a0a", "hex").copy(buf) }; },
    async close() {}
  }));
  t.mock.method(fs.promises, "rename", async (from, to) => replaced.push([fileIndex(from), fileIndex(to)]));
  const models = {
    async repairBatch(_, input, output, count) { batches.push(count); },
    async repair(_, left, right, output, time) { singles.push([fileIndex(left), fileIndex(right), time]); }
  };
  const done = await repairRuns({ models }, dir, frames, items, new Set([5]), 24, () => {});
  assert.deepEqual(done, [items[0], items[1], items[3], items[4]]);
  assert.deepEqual(inputs, [[0, 0], [2, 1], [4, 2], [6, 0], [9, 1]]);
  assert.deepEqual(batches, [6, 6]);
  assert.deepEqual(replaced, [[1, 1], [3, 3], [1, 7], [2, 8], [-1, 10]]);
  assert.deepEqual(singles, [[9, 11, 0.5]]);
});
