"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const { RustPipe } = require("./rust-pipe.cjs");

function createPipe(onRequest) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.once("finish", () => child.emit("exit", 0));
  child.stdin.on("data", () => onRequest(child.stdout));
  return { child, pipe: new RustPipe(child) };
}

test("queued writes recheck expiry and cancellation before dispatch without breaking subsequent commands", async t => {
  const writes = t.mock.fn(), dispatched = t.mock.fn();
  const { child, pipe } = createPipe(writes);
  t.after(() => pipe.close());
  const first = pipe.request({ command: "engine-state" });
  const clock = t.mock.method(Date, "now", () => 100);
  const expired = pipe.request({ command: "picker-add" }, undefined, undefined, dispatched, 130);
  const controller = new AbortController();
  const cancelled = pipe.request({ command: "picker-remove" }, undefined, controller.signal, dispatched, 200);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.mock.callCount(), 1);
  clock.mock.mockImplementation(() => 130);
  controller.abort();
  child.stdout.write('{"ok":true}\n');
  await first;
  await assert.rejects(expired, { code: "quick_expired", status: 409, committed: false });
  await assert.rejects(cancelled, { code: "aborted" });
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(dispatched.mock.callCount(), 0);
  assert.equal(pipe.pending, undefined);
  const next = pipe.request({ command: "picker-add" }, undefined, undefined, dispatched, 150);
  await new Promise(resolve => setImmediate(resolve));
  child.stdout.write('{"ok":true,"data":"sent"}\n');
  assert.equal(await next, "sent");
  assert.equal(dispatched.mock.callCount(), 1);
});

test("the Rust pipe accepts exactly 8 MiB across chunks splitting UTF-8 characters", async () => {
  const empty = Buffer.from('{"ok":true,"data":""}\r\n');
  const bytes = 8 * 1024 * 1024 - empty.length;
  const data = "汉化💡".repeat(Math.floor(bytes / 10)) + "x".repeat(bytes % 10);
  const encoded = Buffer.from(JSON.stringify({ ok: true, data }) + "\r\n");
  assert.equal(encoded.length, 8 * 1024 * 1024);
  let calls = 0;
  const { pipe } = createPipe(stdout => {
    if (calls++) return stdout.write('{"ok":true,"data":"next"}\n');
    for (let i = 0; i < encoded.length; i += 8191) stdout.write(encoded.subarray(i, i + 8191));
  });
  assert.equal(await pipe.request({ command: "large" }), data);
  assert.equal(await pipe.request({ command: "small" }), "next");
  await pipe.close();
});

test("the reply cap counts UTF-8 bytes before a newline arrives", async () => {
  const { pipe } = createPipe(stdout => {
    const text = "汉".repeat(32768);
    for (let count = 0; count < 86; count++) stdout.write(text);
  });
  await assert.rejects(pipe.request({ command: "oversized" }), /超过 8 MiB/);
  await pipe.close();
});

test("unsolicited fragments and extra replies cannot be used by another request", async () => {
  const { pipe, child } = createPipe(() => assert.fail("unexpected write"));
  child.stdout.write('{"ok":');
  await assert.rejects(pipe.request({ command: "late" }), /响应顺序异常/);
  await pipe.close();

  const next = createPipe(stdout => stdout.write('{"ok":true}\n{"ok":true}\n')).pipe;
  await assert.rejects(next.request({ command: "single" }), /响应顺序异常/);
  await next.close();
});
