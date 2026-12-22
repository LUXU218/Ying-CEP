"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { failure } = require("./ffmpeg.cjs");
const { createModels } = require("./models.cjs");

const scratch = process.env.AELOC_CEP_TEST_ROOT;

test("Video fine matte uses the whole first-frame BiRefNet seed and leaves SAM 2.1 independent", { skip: !scratch }, async t => {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(path.resolve(scratch), "mam2-route-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (name, bytes = name) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return crypto.createHash("sha256").update(bytes).digest("hex");
  };
  const entry = (executable, weight, additional = {}) => ({
    version: "fixture", source: "fixture", license: "fixture", executable, weight,
    files: { [executable]: put(executable), [weight]: put(weight), ...additional }
  });
  const legacy = { models: {
    sam2: entry("sam/python.exe", "sam/sam2.pt"),
    birefnet: entry("image/python.exe", "image/birefnet.onnx")
  } };
  const config = "matte/source/configs/inference.yaml";
  const matteWeight = "matte/weights/mam2_matter.pth";
  const runtimeManifest = "upstream-interpolation.inventory.json";
  const runtime = JSON.stringify({ files: { "svfi/support/runtime.dll": put("svfi/support/runtime.dll") } });
  const mam2 = { ...entry("svfi/python.exe", "matte/weights/mam2_main.pt", {
    [config]: put(config), [matteWeight]: put(matteWeight), [runtimeManifest]: put(runtimeManifest, runtime)
  }), config, matteWeight, runtimeManifest };
  put("models.lock.json", JSON.stringify(legacy));
  put("models.matte.lock.json", JSON.stringify({ schemaVersion: 1, models: { mam2 } }));
  assert.equal(createModels(root).features.matteVideoFine.available, false);
  put("models.matte.lock.json", JSON.stringify({ schemaVersion: 1, preferred: "mam2", models: { mam2 } }));
  const models = createModels(root);
  assert.equal(models.features.matteTrack.provider, "SAM 2.1");
  assert.equal(models.features.matteVideoFine.provider, "Matting Anything 2");

  const first = "frame-00000001.png";
  const input = path.join(root, "in");
  const output = path.join(root, "out");
  put("in/" + first, "first source");
  put("in/frame-00000002.png", "second source");
  fs.mkdirSync(output);
  const calls = [];
  const progress = [];
  const seedHash = "a".repeat(64);
  const expectedOutput = path.join(output, first);
  let rejectMAM2;
  const run = async (_binary, args, line) => {
    const script = args.find(arg => arg.endsWith(".py"));
    calls.push(path.basename(script));
    if (script.endsWith("matte_onnx.py")) {
      assert.equal(args[2], "birefnet");
      assert.deepEqual(fs.readdirSync(args[4]), [first]);
      assert.equal(fs.readFileSync(path.join(args[4], first), "utf8"), "first source");
      fs.writeFileSync(path.join(args[5], first), "subject alpha");
    } else if (script.endsWith("track_subject_mam2.py")) {
      assert.equal(args.length, 10);
      assert.equal(fs.readFileSync(args.at(-1), "utf8"), "subject alpha");
      fs.writeFileSync(expectedOutput, "mam2");
      if (rejectMAM2) {
        if (rejectMAM2 === "canceled") throw failure("canceled", "Canceled");
        line("matte_backend_unavailable=memory", "stderr");
        throw failure("media_process_failed", "No memory");
      }
      line("matte_seed=" + seedHash + " 42", "stdout");
      line("progress=2/2", "stdout");
    } else {
      assert.ok(!fs.existsSync(expectedOutput));
      fs.writeFileSync(expectedOutput, "sam2");
    }
  };
  const submit = () => models.matteVideoFine(run, input, output,
    () => progress.push("seed"), frames => progress.push(frames));
  const actual = await submit();
  assert.equal(actual.matteModel.provider, "Matting Anything 2");
  assert.deepEqual(actual.matteSeed, { sha256: seedHash, pixels: 42, threshold: 0.5 });
  assert.deepEqual(progress, ["seed", { done: 2, total: 2 }]);
  assert.deepEqual(calls, ["matte_onnx.py", "track_subject_mam2.py"]);
  assert.ok(!fs.readdirSync(root).some(name => name.startsWith("matte-seed-")));

  fs.unlinkSync(expectedOutput);
  calls.length = 0;
  rejectMAM2 = "memory";
  await assert.rejects(submit, { code: "matte_backend_unavailable" });
  assert.deepEqual(calls, ["matte_onnx.py", "track_subject_mam2.py"]);
  assert.ok(!fs.existsSync(expectedOutput));

  calls.length = 0;
  const legacyResult = await models.track(run, input, output, { x: 0.3, y: 0.4 }, () => {});
  assert.equal(legacyResult.matteModel.provider, "SAM 2.1");
  assert.deepEqual(calls, ["track_subject.py"]);
  assert.equal(fs.readFileSync(expectedOutput, "utf8"), "sam2");

  fs.unlinkSync(expectedOutput);
  calls.length = 0;
  rejectMAM2 = "canceled";
  await assert.rejects(submit, { code: "canceled" });
  assert.deepEqual(calls, ["matte_onnx.py", "track_subject_mam2.py"]);
  assert.ok(!fs.existsSync(expectedOutput));
  assert.ok(!fs.readdirSync(root).some(name => name.startsWith("matte-seed-")));
});

test("Video fine matte auto-skips blank first frame and supports manual box + positive/negative point prompts", { skip: !scratch }, async t => {
  const { validate } = require("./options.cjs");
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(path.resolve(scratch), "mam2-manual-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (name, bytes = name) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return crypto.createHash("sha256").update(bytes).digest("hex");
  };
  const entry = (executable, weight, additional = {}) => ({
    version: "fixture", source: "fixture", license: "fixture", executable, weight,
    files: { [executable]: put(executable), [weight]: put(weight), ...additional }
  });
  put("models.lock.json", JSON.stringify({ models: {
    sam2: entry("sam/python.exe", "sam/sam2.pt"),
    birefnet: entry("image/python.exe", "image/birefnet.onnx")
  } }));
  const config = "matte/source/configs/inference.yaml";
  const matteWeight = "matte/weights/mam2_matter.pth";
  const runtimeManifest = "upstream-interpolation.inventory.json";
  const runtime = JSON.stringify({ files: { "svfi/support/runtime.dll": put("svfi/support/runtime.dll") } });
  const mam2 = { ...entry("svfi/python.exe", "matte/weights/mam2_main.pt", {
    [config]: put(config), [matteWeight]: put(matteWeight), [runtimeManifest]: put(runtimeManifest, runtime)
  }), config, matteWeight, runtimeManifest };
  put("models.matte.lock.json", JSON.stringify({ schemaVersion: 1, preferred: "mam2", models: { mam2 } }));
  const models = createModels(root);

  const input = path.join(root, "in");
  const output = path.join(root, "out");
  put("in/frame-00000001.png", "blank");
  put("in/frame-00000002.png", "visible");
  fs.mkdirSync(output);

  // 1) Auto blank-frame-0 fallback picks frame index 1 (--frame-index 1)
  const seenSeedFrames = [];
  let mam2FrameArg;
  const runAutoFallback = async (_bin, args, onLine) => {
    const script = args.find(a => a.endsWith(".py"));
    if (script.endsWith("matte_onnx.py")) {
      const frame = fs.readdirSync(args[4])[0];
      seenSeedFrames.push(frame);
      fs.writeFileSync(path.join(args[5], frame), "alpha");
      if (frame === "frame-00000001.png") onLine("seed_pixels=0 seed_peak=0", "stdout");
      else onLine("seed_pixels=500 seed_peak=255", "stdout");
    } else if (script.endsWith("track_subject_mam2.py")) {
      const idxPos = args.indexOf("--frame-index");
      mam2FrameArg = idxPos >= 0 ? args[idxPos + 1] : "0";
      fs.writeFileSync(path.join(output, "frame-00000001.png"), "ok");
    }
  };
  const autoRes = await models.matteVideoFine(runAutoFallback, input, output, () => {}, () => {});
  assert.deepEqual(seenSeedFrames, ["frame-00000001.png", "frame-00000002.png"]);
  assert.equal(mam2FrameArg, "1");
  assert.match(autoRes.matteModel.backend, /第 2 帧/);

  // 1b) Multi-frame blank intro batches remaining candidates in one --seed-candidates ONNX session
  const multiIn = path.join(root, "in-multi");
  const multiOut = path.join(root, "out-multi");
  for (let i = 1; i <= 8; i++) put(`in-multi/frame-${String(i).padStart(8, "0")}.png`, `f${i}`);
  fs.mkdirSync(multiOut);
  let multiOnnxLaunches = 0;
  let multiMam2Frame;
  const runBatchFallback = async (_bin, args, onLine) => {
    const script = args.find(a => a.endsWith(".py"));
    if (script.endsWith("matte_onnx.py")) {
      multiOnnxLaunches++;
      const candPos = args.indexOf("--seed-candidates");
      if (candPos < 0) {
        const f = fs.readdirSync(args[4])[0];
        fs.writeFileSync(path.join(args[5], f), "alpha");
        onLine("seed_pixels=0 seed_peak=0", "stdout");
      } else {
        const all = fs.readdirSync(args[4]).sort();
        for (const idx of args[candPos + 1].split(",").map(Number)) {
          fs.writeFileSync(path.join(args[5], all[idx]), "alpha");
          onLine(`seed_candidate=${idx}`, "stdout");
          onLine(idx < 3 ? "seed_pixels=0 seed_peak=0" : "seed_pixels=640 seed_peak=255", "stdout");
        }
      }
    } else if (script.endsWith("track_subject_mam2.py")) {
      const idxPos = args.indexOf("--frame-index");
      multiMam2Frame = idxPos >= 0 ? args[idxPos + 1] : "0";
      fs.writeFileSync(path.join(multiOut, "frame-00000001.png"), "ok");
    }
  };
  const batchRes = await models.matteVideoFine(runBatchFallback, multiIn, multiOut, () => {}, () => {});
  assert.equal(multiOnnxLaunches, 2);
  assert.equal(multiMam2Frame, "3");
  assert.match(batchRes.matteModel.backend, /第 4 帧/);

  // 2) Manual box + include/exclude points skips BiRefNet and passes --prompt-json
  let manualPromptPayload;
  const manualCalls = [];
  const runManual = async (_bin, args) => {
    const script = args.find(a => a.endsWith(".py"));
    manualCalls.push(path.basename(script));
    const jsonIdx = args.indexOf("--prompt-json");
    assert.ok(jsonIdx >= 0);
    manualPromptPayload = JSON.parse(fs.readFileSync(args[jsonIdx + 1], "utf8"));
  };
  const manualRes = await models.matteVideoFine(runManual, input, output, () => {}, () => {}, undefined, {
    frameIndex: 1,
    box: [0.1, 0.2, 0.8, 0.9],
    points: [{ x: 0.4, y: 0.5, label: 1 }, { x: 0.05, y: 0.05, label: 0 }]
  });
  assert.deepEqual(manualCalls, ["track_subject_mam2.py"]);
  assert.deepEqual(manualPromptPayload, {
    frame_index: 1,
    box: [0.1, 0.2, 0.8, 0.9],
    points: [[0.4, 0.5], [0.05, 0.05]],
    labels: [1, 0]
  });
  assert.equal(manualRes.matteModel.backend, "CUDA · 手动选区");

  // 3) SAM 2.1 track with box + points passes --prompt-json
  manualCalls.length = 0;
  manualPromptPayload = null;
  await models.track(runManual, input, output, {
    frameIndex: 1,
    box: [0.2, 0.2, 0.7, 0.8],
    points: [{ x: 0.9, y: 0.9, label: 0 }]
  }, () => {});
  assert.deepEqual(manualCalls, ["track_subject.py"]);
  assert.deepEqual(manualPromptPayload, {
    frame_index: 1,
    box: [0.2, 0.2, 0.7, 0.8],
    points: [[0.9, 0.9]],
    labels: [0]
  });

  // 4) options.cjs accepts pickFrame + frameIndex + box/points on videoFine and rejects exclude-only prompts
  const features = { matteTrack: { available: true }, matteVideoFine: { available: true }, mam2: { available: true } };
  const selection = {
    composition: { id: 1, frameDuration: 0.04 },
    layers: [{ id: 2, name: "clip.mp4", eligible: true, hasVideo: true, isStill: false,
      sourcePath: path.join(root, "clip.mp4"), sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1 }]
  };
  const seedId = "a".repeat(32);
  const picked = validate({ kind: "matte", selection, options: { mode: "videoFine", preview: true, pickFrame: true, frameIndex: 2, seedId } }, features);
  assert.deepEqual(picked, { mode: "videoFine", preview: true, pickFrame: true, frameIndex: 2, seedId });
  const fineManual = validate({ kind: "matte", selection, options: {
    mode: "videoFine", seedId, prompt: { box: [0.1, 0.1, 0.8, 0.8], points: [{ x: 0.9, y: 0.9, label: 0 }], frameIndex: 1 }
  } }, features);
  assert.equal(fineManual.prompt.frameIndex, 1);
  assert.deepEqual(fineManual.prompt.box, [0.1, 0.1, 0.8, 0.8]);
  assert.throws(() => validate({ kind: "matte", selection, options: {
    mode: "videoFine", seedId, prompt: { points: [{ x: 0.5, y: 0.5, label: 0 }] }
  } }, features), { code: "missing_subject" });

  // 5) Multi-frame prompts + quality postprocess options + still image pickFrame/prompt + matteImageFine fallback
  const stillSelection = {
    composition: { id: 1, frameDuration: 0.04 },
    layers: [{ id: 3, name: "art.png", eligible: false, mediaMode: "direct", hasVideo: true, isStill: true,
      sourcePath: path.join(root, "art.png"), sourceIn: 0, sourceOut: 10, rangeStart: 0, rangeEnd: 10 }]
  };
  const imgFeatures = { ...features, matteSubject: { available: true } };
  const imgPicked = validate({ kind: "matte", selection: stillSelection, options: { mode: "subject", preview: true, pickFrame: true } }, imgFeatures);
  assert.deepEqual(imgPicked, { mode: "subject", preview: true, pickFrame: true });
  const multiValidated = validate({ kind: "matte", selection, options: {
    mode: "videoFine", seedId, decontaminate: false, edgeShift: -1.5, feather: 2,
    prompt: { frames: [
      { frameIndex: 0, box: [0.1, 0.1, 0.8, 0.8] },
      { frameIndex: 5, points: [{ x: 0.2, y: 0.2, label: 0 }] }
    ] }
  } }, imgFeatures);
  assert.equal(multiValidated.decontaminate, false);
  assert.equal(multiValidated.edgeShift, -1.5);
  assert.equal(multiValidated.feather, 2);
  assert.equal(multiValidated.prompt.frames.length, 2);

  let seenFlags = [];
  let multiPayload = null;
  const runMulti = async (_bin, args) => {
    seenFlags = args;
    const j = args.indexOf("--prompt-json");
    if (j >= 0) multiPayload = JSON.parse(fs.readFileSync(args[j + 1], "utf8"));
  };
  const multiRes = await models.matteVideoFine(runMulti, input, output, () => {}, () => {}, undefined, multiValidated.prompt, {
    decontaminate: false, edgeShift: -1.5, feather: 2
  });
  assert.equal(multiRes.matteModel.backend, "CUDA · 2 帧联合选区");
  assert.ok(seenFlags.includes("--no-decontaminate"));
  assert.ok(seenFlags.includes("--edge-shift") && seenFlags[seenFlags.indexOf("--edge-shift") + 1] === "-1.5");
  assert.ok(seenFlags.includes("--feather") && seenFlags[seenFlags.indexOf("--feather") + 1] === "2");
  assert.equal(multiPayload.frames.length, 2);

  // 6) matteImageFine falls back seamlessly to BiRefNet ONNX when CUDA is unavailable
  const fallbackCalls = [];
  const runImgFallback = async (_bin, args, onLine) => {
    const script = args.find(a => a.endsWith(".py"));
    fallbackCalls.push(path.basename(script));
    if (script.endsWith("matte_onnx.py")) {
      const f = fs.readdirSync(args[4])[0];
      fs.writeFileSync(path.join(args[5], f), "alpha");
      onLine("seed_pixels=500 seed_peak=255", "stdout");
    } else if (script.endsWith("track_subject_mam2.py")) {
      onLine("matte_backend_unavailable=cuda", "stderr");
      throw failure("media_process_failed", "no cuda");
    }
  };
  const fbRes = await models.matteImageFine(runImgFallback, input, output, undefined, () => {});
  assert.deepEqual(fallbackCalls, ["matte_onnx.py", "track_subject_mam2.py", "matte_onnx.py"]);
  assert.match(fbRes.matteFallback, /CUDA/);
});
