"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { retouchSource, retouchOptions, retouchSequence } = require("./matte-retouch.cjs");
const { matte } = require("./visual.cjs");
const { paintPixels } = require("./matte-paint.cjs");

test("retouch bounds copies, waits for outstanding writes on abort and rejects empty frames", async t => {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || require("node:os").tmpdir(), "retouch-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const name = n => `frame-${String(n + 1).padStart(8, "0")}.png`;
  for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(root, name(i)), "frame" + i);
  const controller = new AbortController();
  const job = { options: { retouch: { ranges: [[20, 20]] } },
    matteSequence: { path: path.join(root, name(0)), frames: 21 } };
  const run = signal => retouchSequence({ job, signal, directory: root }, () => assert.fail("rendered after failure"), name);
  const copy = fs.promises.copyFile;
  let active = 0, maximum = 0, started = 0;
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const copies = t.mock.method(fs.promises, "copyFile", async (...args) => {
    started++;
    maximum = Math.max(maximum, ++active);
    if (active === 8) {
      controller.abort();
      unblock();
    }
    await gate;
    await copy(...args);
    active--;
  });
  await assert.rejects(run(controller.signal), { code: "canceled" });
  assert.equal(active, 0);
  assert.equal(maximum, 8);
  assert.equal(started, 8);
  assert.equal(fs.existsSync(path.join(root, "retouch")), false);
  copies.mock.restore();
  fs.truncateSync(path.join(root, name(4)));
  await assert.rejects(run(new AbortController().signal), { code: "missing_matte_sequence", message: /第 5 帧/ });
  assert.equal(fs.existsSync(path.join(root, "retouch")), false);
});

test("CEP 混合上下文为预览和序列写入提供相同的多边形覆盖率", () => {
  const vm = require("node:vm");
  const context = { window: {}, module: { exports: {} } };
  vm.runInNewContext(fs.readFileSync(require.resolve("./matte-coverage.cjs"), "utf8"), context);
  const preview = context.window.aelocPolygonCoverage;
  assert.equal(typeof preview, "function");
  assert.equal(context.module.exports.polygonCoverage, preview);
  const pixels = Buffer.alloc(8 * 8 * 4, 255);
  const path = [[.25, .25], [.75, .25], [.25, .75]];
  const expected = Buffer.from(pixels);
  preview(8, 8, path, (x, y, alpha) => { expected[(y * 8 + x) * 4 + 3] = alpha; });
  paintPixels(pixels, undefined, 8, 8, [{ path, polygon: true, restore: false, size: 1, index: 0 }]);
  assert.deepEqual(pixels, expected);
  assert.equal(pixels[(2 * 8 + 2) * 4 + 3], 0);
  assert.equal(pixels[(2 * 8 + 5) * 4 + 3], 128);
  assert.equal(pixels[(2 * 8 + 6) * 4 + 3], 255);
});

test("跨区域点选随画面重新计算，混合上下文的预览和写帧保持相同的透明度", () => {
  const context = { window: {}, module: { exports: {} } };
  require("node:vm").runInNewContext(fs.readFileSync(require.resolve("./matte-coverage.cjs"), "utf8"), context);
  const { sampleColors, removeColors } = context.window.aelocColorPick;
  assert.equal(context.module.exports.removeColors, removeColors);
  const frame = x => {
    const bytes = Buffer.alloc(40 * 8 * 4);
    for (let i = 0; i < 40 * 8; i++) {
      const column = i % 40;
      bytes.set(column === x ? [43, 20, 31, 143] : column < 20 ? [249, 210, 210, 255] : [246, 213, 210, 178], i * 4);
    }
    bytes[3] = 0;
    return bytes;
  };
  const point = [.25, .5], base = frame(20);
  assert.equal(sampleColors(base, 40, 8, [0, 0]).length, 0);
  const colors = sampleColors(base, 40, 8, point);
  for (const tolerance of [0, 40, 100]) {
    const colorKey = { colors, tolerance };
    const strokes = [0, 1].map(index => ({ index, size: 1, restore: false, path: [point], colorKey }));
    const request = retouchOptions({ strokes }, { mode: "paint" }, 2);
    assert.deepEqual(request.ranges, [[0, 0], [1, 1]]);
    for (const [index, x] of [20, 10].entries()) {
      const original = frame(x), saved = Buffer.from(original);
      const preview = new Uint8ClampedArray(original);
      removeColors(preview, 40, 8, colorKey);
      paintPixels(saved, undefined, 40, 8, [request.strokes[index]]);
      assert.deepEqual(saved, Buffer.from(preview));
      for (let i = 0; i < 40 * 8; i++) {
        const j = i * 4;
        assert.deepEqual(saved.subarray(j, j + 3), original.subarray(j, j + 3));
        const keep = i % 40 === x || (tolerance === 0 && i % 40 >= 20);
        assert.equal(saved[j + 3], keep ? original[j + 3] : 0);
      }
    }
  }
});

test("局部修补拒绝损坏的色样和混用的笔迹", () => {
  const stroke = { index: 0, size: 1, restore: false, path: [[.25, .5]], colorKey: { colors: [[1, 2, 3]], tolerance: 40 } };
  const check = patch => assert.throws(() => retouchOptions({ strokes: [{ ...stroke, ...patch }] }, { mode: "paint" }, 1),
    { code: "invalid_options" });
  for (const colors of [null, [], [[256, 0, 0]], [[-1, 3, 4]], [[1.5, 2, 3]], [[0, 0]], Array(7).fill([1, 2, 3])]) {
    check({ colorKey: { colors, tolerance: 40 } });
  }
  for (const tolerance of [-1, .5, 101]) check({ colorKey: { ...stroke.colorKey, tolerance } });
  check({ colorKey: null });
  check({ restore: true });
  check({ size: 2 });
  check({ path: [[.4, .5], [.5, .8]] });
  check({ polygon: true, path: [[.1, .2], [.4, .5], [.5, .8]] });
});

test("matte local paint touches only the marked pixels, including on wide images with partial alpha", () => {
  const width = 31, height = 11;
  const previous = Buffer.alloc(width * height * 4, 127);
  const original = Buffer.alloc(width * height * 4, 241);
  const edited = Buffer.from(previous);
  const path = [[.5, .5], [20.5 / width, .5]];
  const erase = { size: 3, index: 4, path, restore: false };
  const restore = { size: 1, index: 4, path: [path[0]], restore: true };
  paintPixels(edited, original, width, height, [erase, restore]);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (y * width + x) * 4;
    if (x === 15 && y === 5) assert.equal(edited.readUInt32LE(offset), original.readUInt32LE(offset));
    else if (x >= 15 && x <= 20 && y === 5) assert.equal(edited[offset + 3], 0);
    else if (Math.hypot(x - Math.max(15, Math.min(20, x)), y - 5) >= 2) {
      assert.equal(edited.readUInt32LE(offset), previous.readUInt32LE(offset));
    }
  }
  const opts = strokes => retouchOptions({ strokes }, { mode: "paint" }, 15);
  assert.deepEqual(opts([erase, restore, { ...erase, index: 2 }]).ranges, [[2, 2], [4, 4]]);
  for (const invalid of [{ size: 0 }, { index: 15 }, { path: [[-1, 1]] }, { path: [[NaN, 0]] }, { path: [] }]) {
    assert.throws(() => opts([{ ...erase, ...invalid }]), { code: "invalid_options" });
  }
});

const ref = { jobId: "1".repeat(32), layerId: 8 };
const box = [0.2, 0.1, 0.8, 0.7];
const ranges = [[1, 1], [6, 8], [14, 14]];
const prompt = { frames: [{ frameIndex: 1, box }, { frameIndex: 7, box }, { frameIndex: 14, box }] };

test("retouch requires ordered ranges and one local subject per independent run", () => {
  for (const invalid of [[], [[-1, 0]], [[3, 2]], [[14, 15]], [[1, 3], [2, 7]], [[2.5, 3]]]) {
    assert.throws(() => retouchOptions({ ...ref, ranges: invalid }, {}, 15), { code: "invalid_range" });
  }
  assert.throws(() => retouchOptions(ref, { pickFrame: true, frameIndex: 15 }, 15), { code: "invalid_range" });
  assert.throws(() => retouchOptions({ ...ref, ranges }, { prompt: { frameIndex: 1, box } }, 15), { code: "missing_subject" });
  assert.throws(() => retouchOptions({ ...ref, ranges }, { prompt: { frameIndex: 4, box } }, 15), { code: "invalid_range" });
  assert.throws(() => retouchSource(ref, () => ({ kind: "audio" })), { code: "missing_matte_sequence" });
});

test("15-frame retouch sends only requested frames to the model, rebases prompts and preserves all other bytes", async t => {
  const work = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || require("node:os").tmpdir(), "retouch-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const name = n => "frame-" + String(n).padStart(8, "0") + ".png";
  const layer = { id: 8, sourcePath: path.join(work, "source.mkv"), sourceIn: 1.2, sourceOut: 2.2, rangeStart: 3.5 };
  fs.writeFileSync(layer.sourcePath, "original movie");
  const sequence = { path: path.join(work, name(1)), frames: 15, frameRate: 15, mediaType: "sequence",
    width: 320, height: 192, start: 3.5, duration: 1 };
  const base = { kind: "matte", state: "completed", selection: { layers: [{ id: 9 }, layer] },
    inputs: [{ layerId: 9, path: "unused" }], results: [{ layerId: 8, artifacts: [sequence] }] };
  const source = retouchSource(ref, id => id === ref.jobId && base);
  assert.deepEqual(source.selection.layers, [layer]);
  assert.deepEqual(source.inputs, []);
  const numbers = Array.from({ length: 15 }, (_, i) => i + 1);
  for (const n of numbers) fs.writeFileSync(path.join(work, name(n)), "old-" + n);
  const calls = [];
  const job = { options: { mode: "track", prompt, retouch: retouchOptions({ ...ref, ranges }, { prompt }, 15) },
    matteSequence: source.sequence };
  const context = { job, directory: work, layer, ffmpeg: "ffmpeg", ffprobe: "ffprobe", progress() {},
    signal: new AbortController().signal,
    run(bin, args, line) {
      if (bin === "ffprobe") {
        line(JSON.stringify({ streams: [{ codec_type: "video", duration: "3", avg_frame_rate: "15/1",
          width: 320, height: 192, pix_fmt: "rgba" }] }), "stdout");
        return;
      }
      assert.equal(args[args.indexOf("-i") + 1], fs.realpathSync(layer.sourcePath));
      assert.equal(args[args.indexOf("-ss") + 1], "1.20000000");
      const trim = /^fps=15,trim=start_frame=(\d+):end_frame=(\d+),setpts=PTS-STARTPTS$/.exec(args[args.indexOf("-vf") + 1]);
      const start = Number(trim[1]), end = Number(trim[2]);
      for (let i = start; i < end; i++) {
        fs.writeFileSync(path.join(path.dirname(args.at(-1)), name(i - start + 1)), "new-" + (i + 1));
      }
    },
    models: { track(run, input, output, local) {
      const files = fs.readdirSync(input).sort();
      calls.push([files.length, local.frameIndex]);
      for (const file of files) fs.copyFileSync(path.join(input, file), path.join(output, file));
    } }
  };
  const result = await matte(context);
  assert.deepEqual(calls, [[1, 0], [3, 1], [1, 0]]);
  const [file] = result.artifacts;
  assert.deepEqual({ ...file, name: undefined, path: sequence.path }, { ...sequence, name: undefined });
  assert.notEqual(file.path, sequence.path);
  assert.equal(result.previewPath, path.join(path.dirname(file.path), name(2)));
  for (const n of numbers) {
    assert.equal(fs.readFileSync(path.join(work, name(n)), "utf8"), "old-" + n);
    const value = fs.readFileSync(path.join(path.dirname(file.path), name(n)), "utf8");
    assert.equal(value, ([2, 7, 8, 9, 15].includes(n) ? "new-" : "old-") + n);
  }
  const failed = path.join(work, "failed");
  fs.writeFileSync(path.join(path.dirname(file.path), name(1)), "edited output");
  assert.equal(fs.readFileSync(path.join(work, name(1)), "utf8"), "old-1");
  fs.mkdirSync(failed);
  fs.unlinkSync(path.join(work, name(3)));
  await assert.rejects(matte({ ...context, directory: failed }), { code: "missing_matte_sequence" });
  assert.deepEqual(fs.readdirSync(failed), []);
});
