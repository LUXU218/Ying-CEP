"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { createModels } = require("../models.cjs");
const { matte, mattePreviewWindow } = require("../visual.cjs");

function fixture(t) {
  const scratch = process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || require("node:os").tmpdir();
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, "matte-v2-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (name, body = name) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return crypto.createHash("sha256").update(body).digest("hex");
  };
  const executable = "python/python.exe", config = "matte/source/configs/inference.yaml";
  const runtimeManifest = "inventory.json";
  const entry = (weight, other) => ({
    executable, weight, config, runtimeManifest, version: "one", license: "fixture", source: "fixture",
    files: { ...Object.fromEntries([executable, weight, config, ...other].map(name => [name, put(name)])),
      [runtimeManifest]: put(runtimeManifest, JSON.stringify({ files: { "torch.dll": put("torch.dll") } })) }
  });
  const video = "matte-v2/matanyone/", hr = "matte-v2/birefnet-hr/";
  const matanyone = entry(video + "matanyone.pth", ["matanyone/inference/inference_core.py",
    "matanyone/model/matanyone.py", "matanyone/config/eval_matanyone_config.yaml",
    "matanyone/config/model/base.yaml", "imageio/__init__.py"].map(name => video + name));
  const birefnetHr = entry(hr + "model.safetensors", ["birefnet.py", "BiRefNet_config.py", "kornia/__init__.py"].map(name => hr + name));
  const matteWeight = "matte/weights/mam2_matter.pth";
  const mam2 = { ...entry("matte/weights/mam2_main.pt", [matteWeight]), matteWeight };
  put("models.lock.json", JSON.stringify({ models: { birefnet: entry("lite.onnx", []) } }));
  put("models.matte.lock.json", JSON.stringify({ schemaVersion: 1, preferred: "mam2", models: { mam2 } }));
  const lock = models => put("models.matte-v2.lock.json", JSON.stringify({ schemaVersion: 1, models }));
  lock({ matanyone, birefnetHr });
  const name = "frame-00000001.png";
  put("in/" + name);
  const input = path.join(root, "in"), output = path.join(root, "out");
  fs.mkdirSync(output);
  return { root, name, input, output, put, lock, matanyone, birefnetHr };
}

test("V2 verifies both source and runtime before launch and never falls back on corruption", async t => {
  const { root, input, output, put, matanyone, birefnetHr, lock } = fixture(t);
  const models = createModels(root);
  let calls = 0;
  const submit = () => models.matteVideoFine(async () => { calls++; }, input, output, () => {}, () => {});
  for (const file of [matanyone.weight, birefnetHr.weight, "matte-v2/birefnet-hr/birefnet.py", "torch.dll"]) {
    put(file, "damaged");
    await assert.rejects(submit, { code: "model_integrity" });
    put(file);
  }
  assert.equal(calls, 0);
  delete matanyone.files["matte-v2/matanyone/matanyone/inference/inference_core.py"];
  lock({ matanyone, birefnetHr });
  assert.equal(createModels(root).features.matanyone.available, false);
});

test("V2 selection preserves explicit models, automatic backend fallback, and manual prompts", async t => {
  const { root, input, output, name, lock, matanyone } = fixture(t);
  const models = createModels(root);
  assert.equal(models.features.matteVideoFine.provider, "MatAnyone");
  assert.equal(models.catalog(false).matte.find(v => v.id === "subject").model, "BiRefNet-HR");
  const calls = [];
  let fail = false;
  const run = async (exe, args, line) => {
    const script = path.basename(args.find(a => a.endsWith(".py")));
    calls.push(script);
    if (script === "matte_onnx.py") {
      fs.writeFileSync(path.join(args[5], name), "alpha");
      line("seed_pixels=80 seed_peak=240", "stdout");
    } else if (script === "track_subject_matanyone.py") {
      if (fail) {
        fs.writeFileSync(path.join(output, name), "partial");
        line("matte_backend_unavailable=memory", "stderr");
        throw new Error("memory");
      }
      if (args.includes("--prompt-json")) {
        assert.ok(args.includes("--sam-weight"));
        assert.equal(JSON.parse(fs.readFileSync(args[args.indexOf("--prompt-json")+1])).frames.length, 2);
      } else assert.ok(args.includes("--hr-weight") || args.includes("--seed-alpha"));
      if (args.includes("--video-weight")) {
        line("matte_seed=" + "a".repeat(64) + " 80", "stdout");
        line("matte_anchor=0", "stdout");
      } else line("matte_hr=2048 ms=200", "stdout");
      line("progress=1/1", "stdout");
    } else assert.ok(!fs.existsSync(path.join(output, name)));
  };
  const video = (key, prompt) => models.matteVideoFine(run, input, output, () => {}, () => {}, undefined, prompt, undefined, key);
  assert.equal((await models.matteImageFine(run, input, output, undefined, () => {})).matteModel.provider, "BiRefNet-HR");
  assert.equal((await video()).matteSeed.pixels, 80);
  assert.equal((await video("matanyone", { frames: [{ x: .4, y: .3 }, { frameIndex: 2, x: .3, y: .7 }] })).matteModel.provider, "MatAnyone");
  const shifted = await models.matteVideoFine(run, input, output, () => {}, () => {}, undefined,
    { frames: [{ frameIndex: 0, x: .4, y: .3 }, { frameIndex: 2, x: .3, y: .7 }] },
    { previewStartFrame: 170 }, "matanyone");
  assert.match(shifted.matteModel.backend, /第 171 帧/);
  assert.equal((await video("mam2")).matteModel.provider, "Matting Anything 2");
  await assert.rejects(video("unknown"), { code: "invalid_options" });
  fail = true;
  await assert.rejects(video("matanyone"), { code: "matte_backend_unavailable" });
  assert.match((await video()).matteFallback, /显存/);
  assert.deepEqual(calls.slice(-3), ["track_subject_matanyone.py", "matte_onnx.py", "track_subject_mam2.py"]);
  assert.ok(!fs.readdirSync(root).some(n => n.startsWith("matte-v2-")));
  fail = false;
  lock({ matanyone });
  await createModels(root).matteVideoFine(run, input, output, () => {}, () => {});
  assert.deepEqual(calls.slice(-2), ["matte_onnx.py", "track_subject_matanyone.py"]);
});

test("visual forwards the explicit engine, frame progress and provider to the job", async t => {
  const { root, name } = fixture(t);
  const models = createModels(root);
  const stages = [];
  let selected;
  models.matteVideoFine = async (run, input, output, seed, frames, signal, prompt, post, key) => {
    selected = key;
    seed("Matting Anything 2");
    frames({ done: 1, total: 1 });
    fs.copyFileSync(path.join(input, name), path.join(output, name));
    return { matteModel: { provider: "Matting Anything 2" } };
  };
  const run = async (exe, args, line) => {
    if (exe === "probe") {
      line(JSON.stringify({ streams: [{ codec_type: "video", width: 12, height: 12, avg_frame_rate: "1/1", pix_fmt: "rgba" }],
        format: { format_name: "mov", duration: "1" } }), "stdout");
    } else fs.writeFileSync(args.at(-1).replace("%08d", "00000001"), "frame");
  };
  const progress = [];
  const result = await matte({ job: { options: { mode: "videoFine", matteModel: "mam2" } },
    layer: { sourcePath: path.join(root, "in", name), sourceIn: 0, sourceOut: 1, rangeStart: 0 },
    directory: root, models, run, ffmpeg: "ff", ffprobe: "probe", stage: (...a) => stages.push(a),
    progress: value => progress.push(value) });
  assert.equal(selected, "mam2");
  assert.equal(result.artifacts[0].frames, 1);
  assert.equal(stages.at(-1)[2], "Matting Anything 2");
  assert.equal(progress.at(-1), .4 + .55);
});


test("long previews translate sparse edits by the same integer offset, preserving the original job", () => {
  const input = { start: 3.25, duration: 10 };
  const box = [.1, .1, .9, .9];
  const points = [{ x: .4, y: .5, label: 0 }];
  const prompt = { frames: [{ frameIndex: 170, box }, { frameIndex: 190, points }] };
  const preview = mattePreviewWindow(input, 24, prompt);
  assert.equal(preview.input.start, 3.25 + 110 / 24);
  assert.equal(preview.input.duration, 5);
  assert.deepEqual(preview.info, { previewStartFrame: 110, previewEndFrame: 229, skippedFrameIndices: [] });
  assert.deepEqual(preview.prompt.frames, [{ frameIndex: 60, box }, { frameIndex: 80, points }]);
  assert.deepEqual(prompt.frames.map(frame => frame.frameIndex), [170, 190]);
  assert.deepEqual(input, { start: 3.25, duration: 10 });
  const last = mattePreviewWindow(input, 24, { frameIndex: 239, box });
  assert.equal(last.input.start, 8.25);
  assert.equal(last.prompt.frameIndex, 119);
  const short = mattePreviewWindow({ start: 2, duration: 3 }, 24, { frameIndex: 71, box });
  assert.equal(short.prompt.frameIndex, 71);
  assert.deepEqual(short.input, { start: 2, duration: 3 });
  assert.equal(mattePreviewWindow(input, 24).input.start, input.start);
  assert.throws(() => mattePreviewWindow(input, 24, { frameIndex: 240, box }), { code: "invalid_range" });
  assert.throws(() => mattePreviewWindow(input, 24, { frameIndex: 40, points }), { code: "missing_subject" });
});

test("preview favors the foreground box and maximizes included edits before reporting omissions", () => {
  const frames = [0, 20, 80, 120, 198, 199].map(frameIndex => frameIndex === 120
    ? { frameIndex, box: [.1, .1, .9, .9] }
    : { frameIndex, points: [{ x: .3, y: .4, label: frameIndex === 20 ? 1 : 0 }] });
  const preview = mattePreviewWindow({ start: 0, duration: 10 }, 24, { frames });
  assert.deepEqual(preview.prompt.frames.map(frame => frame.frameIndex), [0, 40, 118, 119]);
  assert.deepEqual(preview.info.skippedFrameIndices, [0, 20]);
  assert.match(preview.info.issue.message, /1、21/);
  const points = mattePreviewWindow({ start: 0, duration: 10 }, 24, {
    frames: [frames[0], { frameIndex: 205, points: [{ x: .5, y: .5, label: 1 }] }] });
  assert.deepEqual(points.info.skippedFrameIndices, [0]);
  assert.equal(points.prompt.frames[0].frameIndex, 85);
});

test("manual guidance needs no automatic seed and HR-only images use HR for auto and explicit selection", async t => {
  const { root, input, output, matanyone, lock } = fixture(t);
  fs.unlinkSync(path.join(root, "lite.onnx"));
  const hr = createModels(root);
  const run = async (exe, args, line) => {
    assert.ok(args.includes("--hr-weight"));
    line("matte_hr=2048", "stdout");
  };
  for (const key of ["auto", "birefnetHr"]) {
    const result = await hr.matteImageFine(run, input, output, undefined, () => {}, undefined, undefined, key);
    assert.equal(result.matteModel.provider, "BiRefNet-HR");
  }
  await assert.rejects(hr.matteImageFine(async (exe, args, line) => {
    line("matte_backend_unavailable=cuda", "stderr");
    throw new Error("no CUDA");
  }, input, output, undefined, () => {}), { code: "matte_backend_unavailable", message: /BiRefNet-HR/ });
  lock({ matanyone });
  const manual = createModels(root);
  assert.equal(manual.features.matteVideoFine.available, false);
  assert.equal(manual.features.matteVideoFineManual.provider, "MatAnyone");
  assert.equal(manual.features.matteSubjectManual.provider, "Matting Anything 2");
  const result = await manual.matteVideoFine(async (exe, args, line) => {
    assert.ok(args.includes("--sam-weight"));
    assert.ok(args.includes("--prompt-json"));
    assert.ok(!args.includes("--hr-weight"));
    line("matte_seed=" + "a".repeat(64) + " 60", "stdout");
    line("matte_anchor=0", "stdout");
  }, input, output, () => {}, () => {}, undefined, { x: .5, y: .5 });
  assert.equal(result.matteModel.provider, "MatAnyone");
});

test("visual uses one shifted input for the original preview and model without mutating final export", async t => {
  const { root, input, name } = fixture(t);
  const prompt = { frames: [
    { frameIndex: 170, box: [.2, .2, .7, .7] },
    { frameIndex: 190, points: [{ x: .5, y: .5, label: 0 }] }
  ] };
  const seeks = [];
  const run = async (exe, args, line) => {
    if (exe === "probe") {
      line(JSON.stringify({ streams: [{ codec_type: "video", width: 64, height: 64,
        avg_frame_rate: "24/1", pix_fmt: "rgba" }], format: { format_name: "mov", duration: "15" } }), "stdout");
      return;
    }
    if (args.includes("-ss")) {
      seeks.push([Number(args[args.indexOf("-ss")+1]), Number(args[args.indexOf("-t")+1])]);
    }
    if (args.at(-1).endsWith(".png")) {
      const count = 24 * Number(args[args.indexOf("-t")+1]);
      for (let i = 1; i <= count; i++) {
        fs.writeFileSync(args.at(-1).replace("%08d", String(i).padStart(8, "0")), "frame");
      }
    }
  };
  for (const preview of [true, false]) {
    const models = { features: {}, async matteVideoFine(run, src, out, seed, frames, signal, mapped, post) {
      assert.equal(post.previewStartFrame, preview ? 110 : undefined);
      assert.deepEqual(mapped.frames.map(f => f.frameIndex), preview ? [60, 80] : [170, 190]);
      for (const file of fs.readdirSync(src)) fs.copyFileSync(path.join(src, file), path.join(out, file));
    } };
    const result = await matte({ job: { options: { mode: "videoFine", prompt, preview } },
      layer: { sourcePath: path.join(input, name), sourceIn: 2, sourceOut: 12, rangeStart: 0 },
      directory: fs.mkdtempSync(path.join(root, "render-")), ffmpeg: "ff", ffprobe: "probe",
      run, models, stage() {}, progress() {} });
    assert.equal(result.duration, preview ? 5 : 10);
  }
  const offset = 2 + 110 / 24;
  assert.deepEqual(seeks, [[Number(offset.toFixed(6)), 5], [Number(offset.toFixed(8)), 5], [2, 10]]);
});

test("V2 reports selected HR resolution and forwards explicit auto anchorFrame for preview-export consistency", async t => {
  const { root, input, output, name } = fixture(t);
  const models = createModels(root);
  const seenArgs = [];
  const run = async (exe, args, line) => {
    seenArgs.push(args);
    line("matte_hr=1024 ms=120", "stdout");
    line("matte_hr=2048 ms=540", "stdout");
    line("matte_hr=1024 ms=110", "stdout");
    line("matte_shot_meta=shot:0 range:0-11 anchor:6 hr:2048 score:0.950 fg:15.20% dark_lifted:0 pruned:1 purity:0.92", "stdout");
    line("matte_shot_meta=shot:1 range:12-23 anchor:16 hr:2048 score:0.910 fg:13.00% dark_lifted:0 pruned:0 purity:0.95", "stdout");
    line("matte_hr_selected=2048", "stdout");
    line("matte_seed_select=shot:0 candidates:5 anchor:6 score:0.950 fg:15.20% dark_lifted:0 pruned:1 purity:0.92", "stdout");
    line("matte_seed=" + "b".repeat(64) + " 120", "stdout");
    line("matte_anchor=6", "stdout");
    line("progress=1/1", "stdout");
  };
  const res = await models.matteVideoFine(run, input, output, () => {}, () => {}, undefined, undefined, { anchorFrame: 6 }, "matanyone");
  assert.ok(seenArgs[0].includes("--anchor-frame"));
  assert.equal(seenArgs[0][seenArgs[0].indexOf("--anchor-frame") + 1], "6");
  assert.match(res.matteModel.backend, /BiRefNet-HR 2048/);
  assert.match(res.matteModel.backend, /第 7 帧/);
  assert.equal(res.matteSeed.anchorFrame, 6);
  assert.match(res.matteSeed.selectMeta, /pruned:1/);
  assert.equal(res.matteSeed.shots.length, 2);
});
