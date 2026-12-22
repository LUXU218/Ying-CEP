"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const https = require("node:https");
const http = require("node:http");
const { createParameterNotes } = require("./param-notes.cjs");

const details = { effectName: "Blur", parameterName: "Radius" };
const message = "当前已选择本地模型，但本地模型未就绪或启动失败，未调用远程服务";

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir(), "notes-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("本地模型缺失、启动失败或端点无效时不读取旧远程配置、不请求网络", async t => {
  const dataRoot = sandbox(t);
  const remote = t.mock.fn(() => true);
  const translationSettings = async () => ({ bundledSelected: true, baseUrl: "https://example.invalid", model: "old",
    get hasKey() { return remote(); } });
  const requests = [http, https].map(transport => t.mock.method(transport, "request", () => assert.fail("禁止请求网络")));
  for (const model of [undefined, async () => undefined, async () => { throw new Error("启动失败"); },
    async () => ({ baseUrl: "https://example.invalid", model: "wrong" })]) {
    const notes = createParameterNotes({ dataRoot, translationSettings, model });
    if (!model) assert.deepEqual(await notes.capability(), { available: false, reason: message });
    await assert.rejects(notes.explain(details), { status: 503, code: "explain_model_unavailable", message });
  }
  assert.equal(remote.mock.callCount(), 0);
  for (const request of requests) assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(dataRoot), []);
});

test("本地模型可用时只请求本机端点，生成后可读缓存", async t => {
  let calls = 0;
  const server = http.createServer((req, res) => {
    calls++;
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer local");
    req.resume();
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ translation: "半径", summary: "控制模糊范围" }) } }] }));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const notes = createParameterNotes({ dataRoot: sandbox(t),
    translationSettings: async () => ({ bundledSelected: true, hasKey: true, model: "old", baseUrl: "https://example.invalid" }),
    model: async () => ({ baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", model: "local", apiKey: "local" }) });
  assert.equal((await notes.explain(details)).summary, "控制模糊范围");
  assert.equal((await notes.explain(details)).cached, true);
  assert.equal(calls, 1);
});

test("并发读取和再次命中共用缓存，其他进程替换同长度文件后刷新", async t => {
  const dataRoot = sandbox(t);
  const file = path.join(dataRoot, "param_notes_cache.json");
  const content = summary => JSON.stringify({
    "Blur::Radius": { original: "Radius", translation: "半径", summary },
    "Blur::Angle": { original: "Angle", translation: "角度", summary: "控制模糊方向" },
  });
  fs.writeFileSync(file, content("首次写入"));
  const reads = t.mock.method(fs.promises, "readFile");
  const notes = createParameterNotes({ dataRoot });
  const results = await Promise.all([notes.explain(details), notes.explain({ ...details, parameterName: "Angle" })]);
  assert.deepEqual(results.map(n => n.summary), ["首次写入", "控制模糊方向"]);
  assert.equal((await notes.explain(details)).cached, true);
  assert.equal(reads.mock.callCount(), 1);
  fs.writeFileSync(file + ".new", content("外部更新"));
  fs.renameSync(file + ".new", file);
  assert.equal((await notes.explain(details)).summary, "外部更新");
  assert.equal(reads.mock.callCount(), 2);
});

test("超长模型响应后允许重试，重复请求只生成一次，不同参数合并保存", async t => {
  const dataRoot = sandbox(t);
  let calls = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    if (++calls === 1) return res.end("x".repeat(65537));
    res.end(JSON.stringify({ choices: [{ text: JSON.stringify({ translation: "半径", summary: "控制模糊范围" }) }] }));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const notes = createParameterNotes({ dataRoot, translationSettings: async () => ({ bundledSelected: true }),
    model: async () => ({ baseUrl: "http://127.0.0.1:" + server.address().port, model: "local" }) });
  await assert.rejects(notes.explain(details), { status: 502, code: "explain_generation_failed" });
  assert.deepEqual(fs.readdirSync(dataRoot), []);
  const reads = t.mock.method(fs.promises, "readFile");
  const results = await Promise.all([notes.explain(details), notes.explain(details),
    notes.explain({ ...details, effectName: "Glow" })]);
  assert.deepEqual(results.map(n => n.cached), [false, true, false]);
  assert.equal((await notes.explain(details)).cached, true);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(calls, 3);
  const cache = JSON.parse(fs.readFileSync(path.join(dataRoot, "param_notes_cache.json"), "utf8"));
  assert.deepEqual(Object.keys(cache).sort(), ["Blur::Radius", "Glow::Radius"]);
});
