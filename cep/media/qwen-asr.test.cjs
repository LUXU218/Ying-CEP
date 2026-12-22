"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");
const { failure } = require("./ffmpeg.cjs");
const { createModels } = require("./models.cjs");
const { alignedCues } = require("./qwen-asr.cjs");

const words = (...rows) => JSON.stringify(rows.map(([word, start_sample, end_sample]) => ({ word, start_sample, end_sample })));
const scratch = process.env.AELOC_CEP_TEST_ROOT;

test("keeps the CJK transcript and uses sample offsets within the selected clip", () => {
  assert.deepEqual(alignedCues("没人在意骑士的故事。", words(
    ["没人", 48640, 60000], ["在意", 60000, 72000], ["骑士", 72000, 85000], ["的故事", 85000, 112000]
  ), 12), [{ start: 3.04, end: 7, text: "没人在意骑士的故事。" }]);
});

test("keeps punctuation and merges touching alignment decisions without moving their timestamps", () => {
  assert.deepEqual(alignedCues("Café. Don’t stop!", words(
    ["Cafe\u0301", 0, 10400], ["Don't", 9600, 16000], ["stop", 16000, 22400]
  ), 1.4), [{ start: 0, end: 1.4, text: "Café. Don’t stop!" }]);
  assert.deepEqual(alignedCues("First. Second!", words(
    ["First", 0, 8000], ["Second", 16000, 22400]
  ), 1.4), [{ start: 0, end: 0.5, text: "First." }, { start: 1, end: 1.4, text: "Second!" }]);
});

test("separates no speech from invalid or incomplete timestamps", () => {
  assert.deepEqual(alignedCues("\uFEFF\r\n", "[]", 1), []);
  for (const value of ["[]", "{", "{}", "[null]", words(["Silence", -1, 8000]), words(["Silence", 8, 2]),
    words(["Silence", 2, 16007]), words(["Silence", 8000, 8000]), words(["Speech", 0, 8000])]) {
    assert.throws(() => alignedCues("Silence", value, 1), { code: "invalid_alignment" });
  }
  assert.throws(() => alignedCues("One two", words(["One", 8000, 10400], ["two", 7000, 14400]), 1),
    { code: "invalid_alignment" });
});

test("requires the preferred lock and retries CPU only after a failed Vulkan process", { skip: !scratch }, async t => {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(path.resolve(scratch), "qwen-asr-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [executable, weight, config] = ["asr/audiocpp_cli.exe", "asr/qwen3-asr-0.6b-q8_0.gguf",
    "asr/qwen3-forced-aligner-0.6b-q8_0.gguf"];
  fs.mkdirSync(path.join(root, "asr"));
  const files = {};
  for (const name of [executable, weight, config]) {
    fs.writeFileSync(path.join(root, name), name);
    files[name] = crypto.createHash("sha256").update(name).digest("hex");
  }
  const asr = { version: "local test", source: "fixture", license: "Apache-2.0", executable, weight, config, files };
  const lock = {
    schemaVersion: 1, models: { qwen3Asr: asr }
  };
  const name = path.join(root, "models.asr.lock.json");
  fs.writeFileSync(name, JSON.stringify(lock));
  const output = path.join(root, "字幕");
  const inactive = createModels(root);
  const unexpected = () => assert.fail("The unsigned preference fixture must not launch Qwen.");
  assert.equal(await inactive.transcribeAligned(unexpected, output + ".wav", output, "en", 1, () => {}), undefined);

  fs.writeFileSync(name, JSON.stringify({ ...lock, preferred: "qwen3Asr" }));
  const active = createModels(root);
  const request = (run, signal) => active.transcribeAligned(run, output + ".wav", output, "en", 1, () => {}, signal);
  const backends = [];
  const arg = (args, key) => args[args.indexOf(key) + 1];
  const result = await request(async (bin, args) => {
    assert.equal(bin, path.join(root, executable));
    assert.equal(arg(args, "--audio"), output + ".wav");
    assert.equal(arg(args, "--audio-chunk-mode"), "fixed");
    assert.equal(arg(args, "--language"), "en");
    const backend = arg(args, "--backend");
    backends.push(backend);
    if (backend === "vulkan") {
      fs.writeFileSync(arg(args, "--words-out"), "incomplete");
      throw failure("media_process_failed", "Vulkan unavailable");
    }
    assert.ok(!fs.existsSync(arg(args, "--words-out")));
    fs.writeFileSync(arg(args, "--text-out"), "Hello.");
    fs.writeFileSync(arg(args, "--words-out"), words(["Hello", 1000, 8000]));
  });
  assert.deepEqual(backends, ["vulkan", "cpu"]);
  assert.deepEqual(result.captions, [{ start: 0.0625, end: 0.5, text: "Hello." }]);
  assert.equal(result.recognitionModel.backend, "cpu");

  let canceled = 0;
  await assert.rejects(request(async () => {
    canceled++;
    throw failure("canceled", "Canceled during recognition");
  }), { code: "canceled" });
  assert.equal(canceled, 1);
});

test("retries a malformed subtitle translation batch cue by cue", async t => {
  const batches = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const data of request) raw += data;
    const payload = JSON.parse(raw);
    const input = JSON.parse(payload.messages[1].content);
    const batch = Array.isArray(input) ? input : input.subtitles;
    if (!Array.isArray(input)) assert.deepEqual(input.context, ["One", "Two"]);
    batches.push(batch);
    const translations = batch.length > 1 ? ["ひとつ", ""] :
      [batch[0] === "One" ? "ひとつ" : "ふたつ"];
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ translations }) } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const model = createModels(__dirname, { url: "http://127.0.0.1:" + server.address().port, model: "fixture" });
  const result = await model.translate("Japanese", ["One", "Two"]);
  assert.deepEqual(result, ["ひとつ", "ふたつ"]);
  assert.deepEqual(batches, [["One", "Two"], ["One"], ["Two"]]);
});
