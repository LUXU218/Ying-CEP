"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { validate } = require("./options.cjs");
const { probe } = require("./ffmpeg.cjs");
const { enhance } = require("./visual.cjs");
const { detectCuts } = require("./scene.cjs");

const ffmpeg = process.env.AELOC_CEP_FFMPEG || "ffmpeg";
const ffprobe = process.env.AELOC_CEP_FFPROBE || "ffprobe";
const available = { available: true };

function run(bin, args, onLine, input) {
  const result = spawnSync(bin, args, { encoding: "utf8", windowsHide: true, input });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  if (onLine) for (const stream of ["stdout", "stderr"]) {
    for (const line of result[stream].split(/\r?\n/)) onLine(line, stream);
  }
}

function fixture(t, colors) {
  const directory = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "enhance-scene-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "video.mkv");
  const input = Buffer.concat(colors.map(rgb => Buffer.alloc(64 * 48 * 3, Buffer.from(rgb))));
  run(ffmpeg, ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "64x48", "-r", "10",
    "-i", "pipe:0", "-c:v", "ffv1", file], undefined, input);
  const duration = colors.length / 10;
  const layer = { id: 8, name: "样片", eligible: true, sourcePath: file, sourceIn: 0, sourceOut: duration,
    rangeStart: 3, rangeEnd: 3 + duration };
  return { layer, directory, source: { file, start: 0, duration } };
}

const repeat = (rgb, n) => Array(n).fill(rgb);

test("a single flash returns to the original scene but a near-isoluminant cut persists", async t => {
  const red = [255, 0, 0];
  const { layer, directory, source } = fixture(t, [...repeat(red, 6), [255, 255, 255], ...repeat(red, 7),
    ...repeat([0, 130, 0], 7)]);
  const thumbs = path.join(directory, "cuts");
  const result = await detectCuts(run, ffmpeg, source, layer, 0.1, 0.32, thumbs, () => {});
  assert.deepEqual(result.cuts, [4.4]);
  assert.deepEqual(result.thumbnails.map(row => row.time), result.cuts);
  assert.ok(fs.statSync(result.thumbnails[0].path).size > 0);
  assert.equal(fs.readdirSync(thumbs).length, 1);
});

test("local motion suppresses repeated changes and the configured threshold still controls quiet cuts", async t => {
  const ramp = [0, 35, 70, 105, 140, 175, 210].map(v => [v, v, v]);
  const { layer, directory, source } = fixture(t, [...ramp, ...repeat([210, 210, 210], 8), ...repeat([180, 180, 180], 8)]);
  const detect = threshold => detectCuts(run, ffmpeg, source, layer, 0.1, threshold,
    path.join(directory, String(threshold)), () => {});
  assert.deepEqual((await detect(0.32)).cuts, [4.5]);
  assert.deepEqual((await detect(0.8)).cuts, []);
});

test("custom fps is validated against AE and preview renders the actual trimmed and interpolated video", async t => {
  const { layer, directory } = fixture(t, [...repeat([0, 0, 0], 5), ...repeat([255, 255, 255], 5)]);
  const selection = { composition: { frameDuration: 0.1 }, layers: [layer] };
  const options = fps => validate({ kind: "enhance", selection, options: { fps, deduplicate: "remove",
    interpolationModel: "ffmpeg", preview: true } }, { enhancement: available, deduplicate: available, ffmpegInterpolation: available });
  for (const fps of [0, "", Infinity, 999.1]) assert.throws(() => options(fps), { code: "invalid_options" });
  for (const fps of [59.94, 300.25, 999]) assert.equal(options(fps).fps, fps);
  const updates = [];
  const render = fps => enhance({ layer, directory, ffmpeg, ffprobe, run, job: { selection, options: options(fps) },
    models: { interpolationKeys: () => [] }, stage() {}, progress: value => updates.push(value) });
  await assert.rejects(render(10), { code: "invalid_target_fps" });
  const result = await render(999);
  assert.equal(result.frameRate, 999);
  assert.equal(result.duplicateRuns.length, 2);
  assert.ok(Math.abs(result.duration - 0.2) < 0.001);
  assert.notDeepEqual(fs.readFileSync(result.previewPath), fs.readFileSync(result.originalPreviewPath));
  assert.deepEqual(result.artifacts, []);
  const before = await probe(run, ffprobe, result.originalPreviewPath);
  assert.ok(Math.abs(before.duration - result.duration) < 0.001, "去重后按保留帧对齐对比视频");
  assert.ok(updates.some(value => value > 0 && value < 0.06));
  assert.ok(updates.every((value, i) => !i || value >= updates[i - 1]));
  assert.deepEqual(fs.readdirSync(directory).sort(), ["original.webm", "preview.webm", "video.mkv"]);
});

test("transparent stills send RGB to the model and keep the scaled source alpha in the comparison", async t => {
  const directory = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "enhance-alpha-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, "alpha.png");
  const pixels = Buffer.concat([0, 128, 255].map(a => Buffer.alloc(8 * 4, Buffer.from([220, 120, 45, a]))));
  run(ffmpeg, ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "24x1", "-i", "pipe:0",
    "-frames:v", "1", "-update", "1", sourcePath], undefined, pixels);
  const layer = { id: 2, sourcePath, sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1 };
  const job = { options: { deduplicate: "off", scale: 2, preview: true } };
  const models = {
    upscaleKey: () => "esrganAnime",
    features: { esrganAnime: { provider: "fixture" } },
    async upscale(run, input, output) {
      const name = "frame-00000001.png";
      const rgb = path.join(input, name);
      assert.equal((await probe(run, ffprobe, rgb)).pixelFormat, "rgb24");
      run(ffmpeg, ["-v", "error", "-i", rgb, "-vf", "scale=2*iw:2*ih", "-update", "1", path.join(output, name)]);
      return this.features.esrganAnime;
    }
  };
  const result = await enhance({ layer, job, directory, ffmpeg, ffprobe, run, models, stage() {}, progress() {} });
  assert.equal((await probe(run, ffprobe, result.originalPreviewPath)).width, 24);
  const image = await probe(run, ffprobe, result.previewPath);
  assert.deepEqual([image.width, image.height, image.pixelFormat], [48, 2, "rgba"]);
  const output = spawnSync(ffmpeg, ["-v", "error", "-i", result.previewPath, "-vf", "alphaextract",
    "-f", "rawvideo", "pipe:1"], { windowsHide: true });
  assert.equal(output.status, 0, output.stderr.toString());
  assert.deepEqual([output.stdout[3], output.stdout[24], output.stdout[43]], [0, 128, 255]);
  const full = path.join(directory, "full");
  fs.mkdirSync(full);
  const final = await enhance({ layer, job: { options: { ...job.options, preview: false } },
    directory: full, ffmpeg, ffprobe, run, models, stage() {}, progress() {} });
  assert.equal((await probe(run, ffprobe, final.originalPreviewPath)).width, 24);
  assert.equal((await probe(run, ffprobe, final.artifacts[0].path)).width, 48);
});

test("remove publishes the validated MP4 once, preserving a delayed video start, audio and mute", async t => {
  const { layer, directory } = fixture(t, [
    ...repeat([25, 50, 80], 5), ...repeat([180, 60, 30], 5), ...repeat([50, 200, 120], 5)
  ]);
  const delayed = path.join(directory, "delayed.mkv");
  run(ffmpeg, ["-v", "error", "-itsoffset", "0.2", "-i", layer.sourcePath, "-f", "lavfi", "-i",
    "sine=frequency=660:sample_rate=48000:duration=1.7", "-map", "0:v", "-map", "1:a", "-c:v", "copy",
    "-c:a", "pcm_s16le", delayed]);
  const input = { ...layer, sourcePath: delayed, sourceOut: 1.7, rangeEnd: layer.rangeStart + 1.7 };
  assert.equal((await probe(run, ffprobe, delayed)).videoStartOffset, 0.2);
  for (const mute of [false, true]) {
    const out = path.join(directory, mute ? "silent" : "audio");
    fs.mkdirSync(out);
    let trimmed;
    let encodes = 0;
    const observed = (bin, args, onLine) => {
      run(bin, args, onLine);
      if (bin === ffmpeg && args.at(-1).endsWith(".mp4")) {
        encodes++;
        if (path.basename(args.at(-1)) === "trimmed.mp4") trimmed = fs.readFileSync(args.at(-1));
      }
    };
    const result = await enhance({ layer: input, directory: out, run: observed, ffmpeg, ffprobe, models: {},
      job: { options: { deduplicate: "remove", mute } }, stage() {}, progress() {} });
    assert.equal(encodes, 1);
    const video = result.artifacts[0];
    assert.equal(video.start, 3.2);
    assert.equal(path.basename(video.path), "enhanced.mp4");
    assert.deepEqual(fs.readFileSync(video.path), trimmed);
    const info = await probe(run, ffprobe, video.path);
    assert.deepEqual([info.width, info.height, info.frameRate, info.hasAudio], [64, 48, 10, !mute]);
    assert.equal(info.videoStartOffset, 0);
    if (!mute) {
      assert.equal(info.audioStartOffset, 0);
      assert.ok(Math.abs(info.audioDuration - result.duration) < 0.025);
    }
    assert.ok(Math.abs(info.videoDuration - result.duration) < 0.001);
    assert.deepEqual(fs.readdirSync(out).sort(), ["comparison.png", "enhanced.mp4", "original.png"]);
  }
});

test("FFmpeg interpolation muxes audio without encoding the video again", async t => {
  const { layer, directory } = fixture(t, [...repeat([0, 0, 0], 6), ...repeat([255, 255, 255], 6)]);
  const video = path.join(directory, "audio.mkv");
  run(ffmpeg, ["-v", "error", "-i", layer.sourcePath, "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
    "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "pcm_s16le", video]);
  const codecs = [];
  const observed = (bin, args, onLine) => {
    if (bin === ffmpeg && args.at(-1).endsWith(".mp4")) codecs.push(args[args.indexOf("-c:v") + 1]);
    run(bin, args, onLine);
  };
  const result = await enhance({ layer: { ...layer, sourcePath: video }, directory, run: observed, ffmpeg, ffprobe,
    models: { interpolationKeys: () => [] }, job: { options: { deduplicate: "off", fps: 25, interpolationModel: "ffmpeg" } },
    stage() {}, progress() {} });
  assert.deepEqual(codecs, ["libx264", "copy"]);
  const info = await probe(run, ffprobe, result.artifacts[0].path);
  assert.equal(info.frameRate, 25);
  assert.equal(info.hasAudio, true);
  assert.ok(Math.abs(info.audioDuration - 1.2) < 0.025);
  assert.equal(info.videoDuration, 1.2);
});

test("cancellation after trim validation cannot publish a partial result", async t => {
  const { layer, directory } = fixture(t, [...repeat([0, 0, 0], 5), ...repeat([255, 255, 255], 5)]);
  const controller = new AbortController();
  await assert.rejects(enhance({ layer, directory, run, ffmpeg, ffprobe, models: {}, signal: controller.signal,
    job: { options: { deduplicate: "remove" } }, stage(name) { if (name === "encoding") controller.abort(); },
    progress() {} }), { code: "canceled" });
  assert.deepEqual(fs.readdirSync(directory), ["video.mkv"]);
});
