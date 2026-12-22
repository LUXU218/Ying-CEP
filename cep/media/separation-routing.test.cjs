"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { failure } = require("./ffmpeg.cjs");
const { createModels } = require("./models.cjs");

const scratch = process.env.AELOC_CEP_TEST_ROOT;

test("RoFormer supports a locked CPU runtime and verifies CUDA files when using CUDA", { skip: !scratch }, async t => {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, "separation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function put(name, content = name) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return crypto.createHash("sha256").update(content).digest("hex");
  }
  function entry(executable, weight, config, extra = {}) {
    return { executable, weight, config, version: "fixture", source: "fixture", license: "fixture",
      files: { [executable]: put(executable), [weight]: put(weight), [config]: put(config), ...extra } };
  }
  const cuda = "svfi/upstream-interpolation/python/python.exe";
  const cpu = "upstream-separation/python/python.exe";
  const runtimeManifest = "upstream-interpolation.inventory.json";
  const dll = "svfi/upstream-interpolation/support/torch/lib/torch_cuda.dll";
  const inventory = put(runtimeManifest, JSON.stringify({ files: { [dll]: put(dll) } }));
  const pg104 = { ...entry(cuda, "pg104.pt", "pg104.py", { [runtimeManifest]: inventory }), runtimeManifest };
  const cpuTorch = "upstream-separation/python-deps-mdxc/torch/lib/torch_cpu.dll";
  const sharedAudio = "upstream-separation/python-deps-mdxc/audio_separator/__init__.py";
  const separation = entry(cpu, "roformer.ckpt", "roformer.yaml", { [cpuTorch]: put(cpuTorch), [sharedAudio]: put(sharedAudio) });
  put("models.lock.json", JSON.stringify({ models: { separation } }));
  const cpuFeatures = createModels(root).features;
  assert.equal(cpuFeatures.separation.available, true);
  assert.equal(cpuFeatures.separationCpu.available, true);
  assert.equal(cpuFeatures.separationCuda.available, false);
  put("models.svfi.lock.json", JSON.stringify({ models: { pg104 } }));
  fs.unlinkSync(path.join(root, cpu));
  fs.unlinkSync(path.join(root, cpuTorch));
  const models = createModels(root);
  assert.equal(models.features.separation.available, true);
  const output = path.join(root, "output");
  fs.mkdirSync(output);
  const input = path.join(root, "audio.wav");
  const used = [];
  const progress = [];
  const started = [];
  let rejectCuda;
  const run = async (binary, args, line) => {
    used.push(path.relative(root, binary).split(path.sep).join("/"));
    assert.equal(binary, path.join(root, cuda));
    assert.ok(!args.includes("--cuda"));
    if (rejectCuda) {
      fs.writeFileSync(path.join(output, "vocals.wav"), "partial");
      line("separation_cuda_unavailable=memory", "stderr");
      throw failure(rejectCuda, "GPU failed");
    }
    assert.ok(!fs.existsSync(path.join(output, "vocals.wav")));
    line('separation_model=' + JSON.stringify({ backend: "CUDA", torch: "test" }), "stdout");
    line("progress=1/2", "stdout");
  };
  const submit = () => models.separate(run, input, output, model => started.push(model.backend),
    counts => progress.push(counts));
  assert.equal((await submit()).separationModel.backend, "CUDA");
  assert.deepEqual(used, [cuda]);
  assert.deepEqual(started, ["CUDA"]);
  assert.deepEqual(progress, [{ done: 1, total: 2 }]);

  rejectCuda = "media_process_failed";
  await assert.rejects(submit, { code: "separation_cuda_unavailable" });
  assert.ok(!fs.existsSync(path.join(output, "vocals.wav")));
  rejectCuda = "canceled";
  await assert.rejects(submit, { code: "canceled" });
  assert.deepEqual(used, [cuda, cuda, cuda]);
  put(sharedAudio, "modified shared dependency");
  await assert.rejects(submit, { code: "model_integrity" });
  put(sharedAudio);
  fs.unlinkSync(path.join(root, dll));
  await assert.rejects(submit, { code: "model_integrity" });
  assert.deepEqual(used, [cuda, cuda, cuda]);
});
