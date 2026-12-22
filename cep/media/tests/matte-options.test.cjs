"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { createMedia } = require("../jobs.cjs");
const { validate } = require("../options.cjs");

const ready = { available: true };
const features = {
  mattePerson: ready, matteSubject: ready, matteTrack: ready, matteVideoFine: ready,
  modnet: ready, birefnet: ready, birefnetHr: ready, mam2: ready, matanyone: ready
};
const prompt = { x: 0.4, y: 0.5 };

function request(options) {
  const selection = {
    composition: { frameDuration: 1 / 24 },
    layers: [{ id: 1, eligible: true, hasVideo: true, isStill: options.mode === "subject",
      sourcePath: __filename, sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1 }]
  };
  return { kind: "matte", selection, options };
}

function matte(options, caps = features) {
  return validate(request(options), caps);
}

test("media jobs expose every installed matte engine independently of the default providers", t => {
  const scratch = process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || require("node:os").tmpdir();
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, "matte-options-"));
  const services = [];
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function put(name, data = name) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return crypto.createHash("sha256").update(data).digest("hex");
  }
  const executable = "python.exe", config = "config.yaml", runtimeManifest = "inventory.json";
  const runtime = JSON.stringify({ files: { "torch.dll": put("torch.dll") } });
  const entry = (weight, extra = []) => ({
    executable, weight, config, runtimeManifest, source: "fixture", license: "fixture", version: "1",
    files: { ...Object.fromEntries([executable, config, weight, ...extra].map(name => [name, put(name)])),
      [runtimeManifest]: put(runtimeManifest, runtime) }
  });
  const video = "matte-v2/matanyone/", hr = "matte-v2/birefnet-hr/";
  const matanyone = entry(video + "matanyone.pth", ["matanyone/inference/inference_core.py",
    "matanyone/model/matanyone.py", "matanyone/config/eval_matanyone_config.yaml",
    "matanyone/config/model/base.yaml", "imageio/__init__.py"].map(name => video + name));
  const birefnetHr = entry(hr + "model.safetensors", ["birefnet.py", "BiRefNet_config.py", "kornia/__init__.py"]
    .map(name => hr + name));
  const matteWeight = "mam2_matter.pth";
  const mam2 = { ...entry("mam2_main.pt", [matteWeight]), matteWeight };
  put("models.lock.json", JSON.stringify({ models: {
    modnet: entry("person.onnx"), birefnet: entry("subject.onnx"), sam2: entry("sam2.pt")
  } }));
  put("models.matte.lock.json", JSON.stringify({ schemaVersion: 1, preferred: "mam2", models: { mam2 } }));
  put("models.matte-v2.lock.json", JSON.stringify({ schemaVersion: 1, models: { matanyone, birefnetHr } }));
  function discover(ffprobe = process.execPath) {
    const service = createMedia({ cepRoot: root, dataRoot: path.join(root, "data"), modelsRoot: root,
      ffmpeg: process.execPath, ffprobe });
    services.push(service);
    return service;
  }
  const media = discover();
  const providers = { matanyone: "MatAnyone", mam2: "Matting Anything 2", birefnetHr: "BiRefNet-HR",
    birefnet: "BiRefNet-matting", modnet: "MODNet" };
  for (const [matteModel, provider] of Object.entries(providers)) {
    assert.deepEqual(media.features[matteModel], { available: true, provider, version: "1" });
    assert.equal(matte({ mode: "subject", matteModel }, media.features).matteModel, matteModel);
  }
  for (const matteModel of ["auto", "matanyone", "mam2"]) {
    assert.equal(matte({ mode: "videoFine", matteModel }, media.features).matteModel, matteModel);
  }
  assert.deepEqual(media.features.mattePerson, media.features.modnet);
  assert.deepEqual(media.features.matteSubject, media.features.birefnetHr);
  assert.deepEqual(media.features.matteVideoFineManual, media.features.matanyone);
  assert.deepEqual(media.features.matteSubjectManual, media.features.mam2);
  assert.equal(media.features.matteTrack.provider, "SAM 2.1");
  assert.deepEqual(media.features.matteVideoFine, media.features.matanyone);

  const noProbe = discover(path.join(root, "missing-ffprobe.exe"));
  for (const key of Object.keys(providers)) {
    assert.deepEqual(noProbe.features[key], { available: false, reason: noProbe.reason });
  }

  fs.unlinkSync(path.join(root, "subject.onnx"));
  const hrOnly = discover();
  assert.equal(hrOnly.features.birefnet.available, false);
  assert.deepEqual(hrOnly.features.matteSubject, hrOnly.features.birefnetHr);
  for (const matteModel of [undefined, "auto", "birefnetHr"]) {
    assert.equal(matte({ mode: "subject", matteModel }, hrOnly.features).mode, "subject");
  }
  put("subject.onnx");
  fs.unlinkSync(path.join(root, matteWeight));
  fs.unlinkSync(path.join(root, birefnetHr.weight));
  const partial = discover();
  assert.equal(partial.features.matteVideoFine.provider, "MatAnyone");
  assert.deepEqual(partial.features.matteSubject, partial.features.birefnet);
  for (const mode of ["subject", "videoFine"]) {
    assert.equal(partial.features[mode === "subject" ? "matteSubjectManual" : "matteVideoFineManual"].available, false);
    for (const matteModel of [undefined, "auto", "matanyone", "mam2"]) {
      for (const options of [{ preview: true, pickFrame: true }, { prompt }, { preview: true, prompt }]) {
        assert.throws(() => partial.handle("POST", "/jobs", request({ mode, matteModel, ...options })),
          { code: "media_unavailable", status: 503, committed: false });
      }
    }
    assert.equal(matte({ mode }, partial.features).mode, mode);
  }
  for (const matteModel of ["mam2", "birefnetHr"]) {
    const feature = partial.features[matteModel];
    assert.equal(feature.available, false);
    assert.throws(() => partial.handle("POST", "/jobs", request({ mode: "subject", matteModel })),
      { code: "media_unavailable", status: 503, message: feature.reason, committed: false });
  }
});

test("omitting matteModel preserves legacy settings and explicit auto uses the mode capability", () => {
  const caps = { matteSubject: ready };
  assert.deepEqual(matte({ mode: "subject" }, caps), { mode: "subject", preview: false });
  assert.deepEqual(matte({ mode: "subject", matteModel: "auto" }, caps),
    { mode: "subject", preview: false, matteModel: "auto" });
});

test("explicit matte engines survive validation with preview, edge settings and manual prompts", () => {
  for (const matteModel of ["matanyone", "mam2", "birefnetHr", "birefnet", "modnet"]) {
    const options = { mode: "subject", matteModel, preview: true, feather: 1, edgeShift: -1 };
    assert.deepEqual(matte(options), options);
  }
  for (const mode of ["videoFine", "subject"]) {
    for (const matteModel of ["matanyone", "mam2"]) {
      const options = { mode, matteModel, preview: false, prompt, seedId: "a".repeat(32) };
      assert.deepEqual(matte(options), options);
    }
  }
});

test("unknown engines and incompatible matte options fail before dispatch", () => {
  const invalid = { code: "invalid_options", status: 400 };
  for (const matteModel of [null, 0, false, {}, ["mam2"], "", "constructor", "MAM2", "sam2"]) {
    assert.throws(() => matte({ mode: "subject", matteModel }), invalid);
  }
  for (const matteModel of ["birefnetHr", "birefnet", "modnet"]) {
    assert.throws(() => matte({ mode: "videoFine", matteModel }), invalid);
    assert.throws(() => matte({ mode: "subject", matteModel, prompt }), invalid);
  }
  for (const mode of ["track", "person"]) {
    assert.throws(() => matte({ mode, matteModel: "matanyone" }), invalid);
  }
});

test("an available mode cannot substitute for a missing explicit engine or its mask model", () => {
  const unavailable = { code: "media_unavailable", status: 503 };
  const missing = { available: false, reason: "模型未配置" };
  for (const matteModel of ["matanyone", "mam2", "birefnetHr", "birefnet", "modnet"]) {
    assert.throws(() => matte({ mode: "subject", matteModel }, { ...features, [matteModel]: missing }),
      { ...unavailable, message: missing.reason });
  }
  assert.throws(() => matte({ mode: "videoFine", matteModel: "mam2" }, { matteVideoFine: ready }), unavailable);
  assert.throws(() => matte({ mode: "videoFine", matteModel: "matanyone", prompt },
    { ...features, mam2: missing }), unavailable);
  assert.throws(() => matte({ mode: "videoFine", matteModel: "mam2" },
    { ...features, birefnet: missing }), unavailable);
  assert.throws(() => matte({ mode: "videoFine", matteModel: "matanyone" },
    { ...features, birefnet: missing, birefnetHr: missing }), unavailable);
});

test("mode-only capabilities confirm the named provider, never the other fine engine", () => {
  const caps = { mattePerson: ready, matteSubject: ready };
  for (const matteModel of ["modnet", "birefnet"]) {
    assert.equal(matte({ mode: "subject", matteModel }, caps).matteModel, matteModel);
  }
  assert.throws(() => matte({ mode: "subject", matteModel: "birefnetHr" }, caps),
    { code: "media_unavailable", status: 503 });
  for (const [provider, matteModel, other] of [
    ["MatAnyone", "matanyone", "mam2"], ["Matting Anything 2", "mam2", "matanyone"]
  ]) {
    const active = { ...caps, matteVideoFine: { available: true, provider } };
    assert.equal(matte({ mode: "videoFine", matteModel }, active).matteModel, matteModel);
    assert.throws(() => matte({ mode: "videoFine", matteModel: other }, active),
      { code: "media_unavailable", status: 503 });
  }
});

test("HR-only capabilities override a stale legacy mode flag without exposing manual selection", () => {
  const missing = { available: false, reason: "缺少旧模型" };
  const caps = { matteSubject: missing, birefnetHr: ready, birefnet: missing, mam2: missing,
    matanyone: ready, matteVideoFine: ready, matteTrack: ready };
  for (const matteModel of [undefined, "auto", "birefnetHr"]) {
    assert.equal(matte({ mode: "subject", matteModel }, caps).mode, "subject");
  }
  for (const mode of ["subject", "videoFine"]) {
    for (const options of [{ prompt }, { preview: true, pickFrame: true }]) {
      assert.throws(() => matte({ mode, ...options }, caps), { code: "media_unavailable", status: 503 });
      assert.throws(() => matte({ mode, ...options }, { matteVideoFine: ready, matteSubject: ready }),
        { code: "media_unavailable", status: 503 });
      assert.equal(matte({ mode, ...options }, { ...caps, mam2: ready, matteVideoFine: missing }).mode, mode);
    }
  }
  assert.equal(matte({ mode: "track", preview: true, pickFrame: true }, caps).pickFrame, true);
});

test("auto videoFine accepts non-negative integer anchorFrame and rejects invalid combinations", () => {
  assert.equal(matte({ mode: "videoFine", anchorFrame: 12 }).anchorFrame, 12);
  assert.equal(matte({ mode: "videoFine", preview: true, anchorFrame: 0 }).anchorFrame, 0);
  const invalid = { code: "invalid_options", status: 400 };
  for (const bad of [-1, 1.5, "12", null, Number.NaN]) {
    assert.throws(() => matte({ mode: "videoFine", anchorFrame: bad }), invalid);
  }
  assert.throws(() => matte({ mode: "videoFine", prompt, anchorFrame: 4 }), invalid);
  assert.throws(() => matte({ mode: "videoFine", matteModel: "mam2", anchorFrame: 4 }), invalid);
  assert.throws(() => matte({ mode: "subject", anchorFrame: 0 }), invalid);
});
