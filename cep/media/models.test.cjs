"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { enhance, matte } = require("./visual.cjs");
const { linkOrCopyFile, vulkanOptions } = require("./models.cjs");

const ffmpeg = process.env.AELOC_CEP_FFMPEG || "ffmpeg";
const ffprobe = process.env.AELOC_CEP_FFPROBE || "ffprobe";
const pattern = "frame-%08d.png";
const name = i => "frame-" + String(i + 1).padStart(8, "0") + ".png";

function run(bin, args, onLine) {
  const result = spawnSync(bin, args, { windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  if (onLine) for (const stream of ["stdout", "stderr"]) {
    for (const line of result[stream].toString().split(/\r?\n/)) onLine(line, stream);
  }
  return result.stdout;
}

function clip(t, options) {
  const directory = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "media-frames-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, "two-shots.mkv");
  run(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=black:s=64x48:r=10:d=1",
    "-f", "lavfi", "-i", "color=white:s=64x48:r=10:d=1", "-filter_complex", "concat=n=2:v=1:a=0",
    "-c:v", "ffv1", sourcePath]);
  return {
    directory, ffmpeg, ffprobe, run, job: { options: { deduplicate: "off", mute: true, ...options } },
    layer: { id: 1, sourcePath, sourceIn: 0, sourceOut: 2, rangeStart: 0, rangeEnd: 2 },
    stage() {}, progress() {}
  };
}

function checkLiveFrame(job) {
  const frame = job.enhancementFrame;
  assert.ok(fs.statSync(frame.originalPath).size);
  assert.ok(fs.statSync(frame.enhancedPath).size);
}

test("combined enhancement retires each sequence after validation and keeps the same input for a model retry", async t => {
  const ctx = clip(t, { scale: 2, fps: 20 });
  const work = path.join(ctx.directory, "work");
  const input = path.join(work, "upscaled-2x");
  const attempts = [];
  let checkedEncode = false;
  ctx.run = (bin, args, onLine) => {
    if (args.includes("scale=iw/2:ih/2:flags=lanczos")) {
      assert.ok(!fs.existsSync(path.join(work, "source-frames")));
      checkLiveFrame(ctx.job);
    }
    if (bin === ffprobe && path.basename(args.at(-1)) === "enhanced.mp4") {
      assert.ok(!fs.existsSync(path.join(work, "rife426", "interpolated")));
      checkLiveFrame(ctx.job);
      checkedEncode = true;
    }
    run(bin, args, onLine);
  };
  ctx.models = {
    features: { esrganGeneral: {}, pg104: {}, rife426: {} },
    interpolationKeys: () => ["pg104", "rife426"],
    upscaleKey: () => "esrganGeneral",
    async upscale(run, source, dest, scale, profile, progress) {
      run(ffmpeg, ["-v", "error", "-i", path.join(source, pattern), "-vf", "scale=iw*4:ih*4",
        "-pix_fmt", "rgb24", "-compression_level", "1", path.join(dest, pattern)]);
      progress(1, 19);
      checkLiveFrame(ctx.job);
      assert.equal(ctx.job.enhancementFrame.frameIndex, 19);
      assert.equal(ctx.job.enhancementFrame.compositionTime, 1.9);
    },
    async interpolateSpans(run, directory, spans, progress, key) {
      attempts.push(key);
      checkLiveFrame(ctx.job);
      if (attempts.length === 1) {
        const frame = ctx.job.enhancementFrame;
        assert.equal(frame.compositionTime, 1.9);
        assert.equal(path.basename(frame.enhancedPath), name(19));
      }
      assert.ok(!fs.existsSync(path.join(work, "upscaled")));
      assert.equal(fs.readdirSync(input).length, 20);
      assert.ok(spans.length >= 2);
      let done = 0;
      for (const span of spans) {
        assert.equal(span.input, input);
        assert.equal(span.inputCount, span.span.end - span.sourceStart);
        for (let i = 0; i < span.count; i++) {
          const frame = span.sourceStart + Math.floor(i * span.inputCount / span.count);
          fs.linkSync(path.join(input, name(frame)), path.join(span.output, name(i)));
          progress(++done);
          if (key === "pg104") return;
        }
      }
      assert.ok(!fs.existsSync(path.join(work, "pg104")));
      return { provider: key };
    }
  };
  ctx.stage = stage => {
    if (stage !== "encoding") return;
    assert.ok(!fs.existsSync(input));
    checkLiveFrame(ctx.job);
  };
  const result = await enhance(ctx);
  assert.deepEqual(attempts, ["pg104", "rife426"]);
  assert.match(result.interpolationFallback, /完整性/);
  assert.equal(result.interpolationModel.provider, "rife426");
  assert.ok(checkedEncode);
  assert.ok(fs.statSync(result.originalPreviewPath).size && fs.statSync(result.previewPath).size);
  assert.ok(!fs.existsSync(work));
});

test("live time follows the source after duplicate removal including a nonzero layer start", async t => {
  const ctx = clip(t, { scale: 2, deduplicate: "remove" });
  ctx.layer.rangeStart = 8;
  ctx.layer.rangeEnd = 10;
  let sample;
  let analyzed;
  ctx.onFrame = () => {
    const frame = ctx.job.enhancementFrame;
    if (frame?.originalPath.endsWith(".bmp")) {
      analyzed = frame.compositionTime;
      assert.equal(fs.readFileSync(frame.originalPath).toString("ascii", 0, 2), "BM");
    }
  };
  ctx.models = {
    features: { esrganGeneral: {} },
    upscaleKey: () => "esrganGeneral",
    async upscale(run, source, dest, scale, profile, progress) {
      const count = fs.readdirSync(source).length;
      assert.ok(count > 1 && count < 20);
      run(ffmpeg, ["-v", "error", "-i", path.join(source, pattern), "-vf", "scale=iw*4:ih*4",
        "-pix_fmt", "rgb24", "-compression_level", "1", path.join(dest, pattern)]);
      progress(1, count - 1);
      sample = { ...ctx.job.enhancementFrame };
      checkLiveFrame(ctx.job);
    }
  };
  const result = await enhance(ctx);
  const remaining = Array.from({ length: 20 }, (_, i) => 8 + i / 10)
    .filter(time => !result.removedRuns.some(run => time >= run.start && time < run.end));
  assert.equal(analyzed, 9.9);
  assert.equal(sample.compositionTime, remaining.at(-1));
  assert.ok(sample.compositionTime > 8 + sample.frameIndex / 10);
  assert.equal(ctx.job.enhancementFrame, undefined);
});

test("FFmpeg fallback reads original shot ranges, never interpolates through a cut and releases them before encoding", async t => {
  const ctx = clip(t, { fps: 20 });
  const source = path.join(ctx.directory, "work", "source-frames");
  ctx.ffmpegInterpolation = true;
  ctx.models = {
    features: { pg104: {} }, interpolationKeys: () => ["pg104"],
    async interpolateSpans() { throw Object.assign(new Error("GPU memory"), { code: "interpolation_unavailable" }); }
  };
  const starts = [];
  ctx.run = (bin, args, onLine) => {
    if (args.includes("-start_number_range")) {
      starts.push(Number(args[args.indexOf("-start_number") + 1]));
      assert.equal(args[args.indexOf("-i") + 1], path.join(source, pattern));
      assert.equal(fs.readdirSync(source).length, 20);
      assert.equal(args[args.indexOf("-compression_level") + 1], "1");
    }
    run(bin, args, onLine);
  };
  ctx.stage = stage => {
    if (stage !== "encoding") return;
    assert.ok(!fs.existsSync(source));
    checkLiveFrame(ctx.job);
  };
  const result = await enhance(ctx);
  assert.equal(result.interpolationModel.provider, "FFmpeg");
  assert.deepEqual(starts, [1, 11]);
  const pixels = run(ffmpeg, ["-v", "error", "-i", result.artifacts[0].path,
    "-vf", "scale=1:1", "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"]);
  assert.equal(pixels.length, 40);
  assert.ok(pixels.subarray(0, 20).every(x => x === 0));
  assert.ok(pixels.subarray(20).every(x => x === 255));
});

test("matte frees source PNGs before probing alpha and keeps only deliverable sequences", async t => {
  for (const preview of [true, false]) {
    const ctx = clip(t, { mode: "person", preview });
    const source = path.join(ctx.directory, "source-frames");
    const alpha = path.join(ctx.directory, "alpha");
    ctx.run = (bin, args, onLine) => {
      if (args.at(-1) === path.join(source, pattern)) assert.equal(args[args.indexOf("-compression_level") + 1], "1");
      if (bin === ffprobe && args.includes(path.join(alpha, name(0)))) assert.ok(!fs.existsSync(source));
      run(bin, args, onLine);
    };
    ctx.models = { async matte(run, input, output) {
      run(ffmpeg, ["-v", "error", "-i", path.join(input, pattern), "-pix_fmt", "rgba",
        "-compression_level", "1", path.join(output, pattern)]);
    } };
    const result = await matte(ctx);
    assert.ok(fs.statSync(result.previewPath).size);
    assert.equal(fs.existsSync(alpha), !preview);
    if (!preview) assert.equal(result.artifacts[0].frames, 20);
  }
});

test("frame linking only falls back for unsupported links, never for disk errors or existing targets", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  let code = "EXDEV";
  t.mock.method(fs.promises, "link", async () => { throw Object.assign(new Error(code), { code }); });
  const copy = t.mock.method(fs.promises, "copyFile", async () => {});
  await linkOrCopyFile("source", "target");
  assert.equal(copy.mock.callCount(), 1);
  assert.equal(warn.mock.callCount(), 1);
  for (code of ["ENOSPC", "ENOENT", "EIO", "EEXIST"]) {
    await assert.rejects(linkOrCopyFile("source", "target"), { code });
  }
  assert.equal(copy.mock.callCount(), 1);
});

test("NCNN bounds its PNG threads by available memory and actual frame count", () => {
  const size = { width: 640, height: 360, frames: 300 };
  assert.equal(vulkanOptions("cuganAnime2x", size, 1600, 20)[1], "2:1:2");
  assert.equal(vulkanOptions("esrganGeneral", { width: 1920, height: 1080 }, 8192, 16)[1], "1:1:1");
  assert.deepEqual(vulkanOptions("rife", { ...size, frames: 2 }, 8192, 20), ["-j", "2:2:2"]);
});

test("MODNet releases a confirmed frame while inference continues and rejects a skipped commit", async t => {
  const ctx = clip(t, { mode: "person" });
  const source = path.join(ctx.directory, "source-frames");
  const output = path.join(ctx.directory, "alpha");
  const files = {};
  for (const file of ["python.exe", "modnet.onnx"]) {
    fs.writeFileSync(path.join(ctx.directory, file), file);
    files[file] = require("node:crypto").createHash("sha256").update(file).digest("hex");
  }
  const modnet = { version: "fixture", source: "fixture", license: "fixture", executable: "python.exe",
    weight: "modnet.onnx", files };
  fs.writeFileSync(path.join(ctx.directory, "models.lock.json"), JSON.stringify({ models: { modnet } }));
  ctx.models = require("./models.cjs").createModels(ctx.directory);
  const remove = fs.promises.rm;
  let pending;
  t.mock.method(fs.promises, "rm", (target, options) => {
    const result = remove(target, options);
    if (target === path.join(source, name(0))) pending = result;
    return result;
  });
  ctx.run = async (bin, args, onLine) => {
    if (bin === ffmpeg || bin === ffprobe) return run(bin, args, onLine);
    assert.ok(args[1].endsWith("matte_onnx.py"));
    assert.equal(args[2], "modnet");
    fs.writeFileSync(path.join(output, name(0)), "committed");
    onLine("progress=1/20", "stderr");
    assert.equal(pending, undefined);
    onLine("progress=1/20", "stdout");
    assert.ok(pending);
    await pending;
    assert.ok(!fs.existsSync(path.join(source, name(0))));
    assert.equal(fs.readdirSync(source).length, 19);
    onLine("progress=3/20", "stdout");
  };
  await assert.rejects(matte(ctx), { code: "incomplete_frames", message: /序号/ });
  assert.ok(!fs.existsSync(source));
  assert.ok(!fs.existsSync(output));
});

test("a canceled interpolation cannot start a fallback or leave partial frames", async t => {
  const ctx = clip(t, { fps: 20 });
  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.ffmpegInterpolation = true;
  let calls = 0;
  ctx.models = {
    features: { pg104: {}, rife426: {} }, interpolationKeys: () => ["pg104", "rife426"],
    async interpolateSpans(run, dir, spans) {
      calls++;
      assert.ok(fs.existsSync(path.join(spans[0].input, name(0))));
      controller.abort();
      throw Object.assign(new Error("stopped"), { code: "interpolation_unavailable" });
    }
  };
  await assert.rejects(enhance(ctx), { code: "canceled" });
  assert.equal(calls, 1);
  assert.equal(ctx.job.enhancementFrame, undefined);
  assert.deepEqual(fs.readdirSync(ctx.directory), ["two-shots.mkv"]);
});

test("a truncated 2x sequence cannot enter interpolation or encoding", async t => {
  const ctx = clip(t, { scale: 2, fps: 20 });
  ctx.models = {
    features: { esrganGeneral: {} }, upscaleKey: () => "esrganGeneral", interpolationKeys: () => [],
    async upscale(run, input, output) {
      for (const frame of fs.readdirSync(input)) fs.linkSync(path.join(input, frame), path.join(output, frame));
    }
  };
  ctx.run = (bin, args, onLine) => {
    run(bin, args, onLine);
    if (args.includes("scale=iw/2:ih/2:flags=lanczos")) {
      const work = path.join(ctx.directory, "work");
      fs.unlinkSync(path.join(work, "upscaled-2x", name(8)));
      assert.equal(fs.readdirSync(path.join(work, "upscaled")).length, 20);
    }
  };
  ctx.stage = stage => assert.ok(!["interpolating", "encoding"].includes(stage));
  await assert.rejects(enhance(ctx), { code: "incomplete_frames", message: /缩放/ });
  assert.ok(!fs.existsSync(path.join(ctx.directory, "work")));
});
