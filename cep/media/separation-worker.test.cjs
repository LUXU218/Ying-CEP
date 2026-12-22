"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { setTimeout: delay } = require("node:timers/promises");
const { createSeparationWorker } = require("./separation-worker.cjs");

const childScript = `
  const lines = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", line => {
    const { input, output } = JSON.parse(line);
    console.log(input + ":" + output);
    if (input !== "pause") console.log("separation_done");
  });
`;
const command = [process.execPath, ["-e", childScript]];

function simulatedChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1234, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  });
  child.kill = () => {
    child.emit("exit", 1);
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => child.emit("close", 1));
  };
  return child;
}

test("late CUDA diagnostics reach the fallback selector before the request is rejected", async () => {
  for (const late of [true, false]) {
    const child = simulatedChild();
    const worker = createSeparationWorker({ spawnChild: () => child });
    const lines = [];
    const pending = worker.run(...command, {}, (line, stream) => lines.push([stream, line]))
      .catch(error => ({ error, lines: lines.slice() }));
    if (late) {
      child.emit("exit", 1);
      await new Promise(setImmediate);
    }
    child.stderr.end("separation_cuda_unavailable=memory");
    child.stdout.end();
    if (!late) child.emit("exit", 1);
    await new Promise(setImmediate);
    child.emit("close", 1);
    const result = await pending;
    assert.deepEqual(result.lines, [["stderr", "separation_cuda_unavailable=memory"]]);
    assert.equal(result.error.message, "separation_cuda_unavailable=memory");
  }
});

test("a closed stdin does not discard the final model diagnostic", async () => {
  const child = simulatedChild();
  const worker = createSeparationWorker({ spawnChild: () => child });
  const lines = [];
  const pending = worker.run(...command, {}, (line, stream) => lines.push([stream, line]));
  child.emit("exit", 1);
  child.stdin.emit("error", Object.assign(new Error("closed pipe"), { code: "EPIPE" }));
  child.stderr.end("separation_cuda_unavailable=runtime");
  child.stdout.end();
  await new Promise(setImmediate);
  child.emit("close", 1);
  await assert.rejects(pending, { code: "EPIPE" });
  assert.deepEqual(lines, [["stderr", "separation_cuda_unavailable=runtime"]]);
});

test("progress and heartbeats extend the stall deadline, repeated counts and logs do not", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = simulatedChild();
  const worker = createSeparationWorker({ spawnChild: () => child, stallMs: 1000 });
  const task = worker.run(...command, {}, () => {});
  for (const line of ["separation_model={}", "progress=1/3", "heartbeat=1", "progress=2/3"]) {
    t.mock.timers.tick(800);
    child.stdout.write(line + "\n");
    assert.equal(child.stdin.destroyed, false);
  }
  t.mock.timers.tick(800);
  child.stdout.write("progress=2/3\n");
  child.stderr.write("warning\n");
  t.mock.timers.tick(200);
  assert.equal(child.stdin.destroyed, true);
  await assert.rejects(task, { code: "media_worker_stalled", message: /推理 2\/3/ });
});

test("a silent worker is stopped and closed before the next process can run", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let child;
  const worker = createSeparationWorker({ spawnChild: () => (child = simulatedChild()), stallMs: 1000 });
  const run = () => worker.run(...command, {}, () => {});
  const pending = run();
  const first = child;
  t.mock.timers.tick(1000);
  await assert.rejects(run(), { code: "separation_busy" });
  await assert.rejects(pending, { code: "media_worker_stalled", message: /加载模型/ });
  const next = run();
  assert.notEqual(first, child);
  child.stdout.write("separation_done\n");
  assert.equal((await next).reused, false);
  await worker.release();
});

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

test("keeps one RoFormer process for sequential requests and waits for release", { timeout: 5000 }, async t => {
  const worker = createSeparationWorker({ environment: process.env, idleMs: 1000 });
  t.after(() => worker.release());
  const lines = [];
  const run = (input, output) => worker.run(...command, { input, output }, line => lines.push(line));
  const first = await run("片段一", "output1");
  await delay(25);
  const second = await run("片段二", "output2");
  assert.deepEqual(lines, ["片段一:output1", "片段二:output2"]);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(second.workerPid, first.workerPid);
  await worker.release();
  assert.equal(isAlive(second.workerPid), false);
  assert.equal((await run("third", "output3")).reused, false);
});

test("aborting a running request stops the process before the next request", { timeout: 5000 }, async t => {
  const worker = createSeparationWorker({ environment: process.env, idleMs: 1000 });
  t.after(() => worker.release());
  const initial = await worker.run(...command, { input: "ready", output: "1" }, () => {});
  const controller = new AbortController();
  const paused = worker.run(...command, { input: "pause", output: "2" }, () => controller.abort(), controller.signal);
  await assert.rejects(paused, { code: "canceled" });
  assert.equal(isAlive(initial.workerPid), false);
  const next = await worker.run(...command, { input: "next", output: "3" }, () => {});
  assert.equal(next.reused, false);
});

test("idle timeout releases GPU worker without requiring another job", { timeout: 5000 }, async t => {
  const worker = createSeparationWorker({ environment: process.env, idleMs: 40 });
  t.after(() => worker.release());
  const { workerPid } = await worker.run(...command, { input: "ready", output: "1" }, () => {});
  const deadline = Date.now() + 1500;
  while (isAlive(workerPid) && Date.now() < deadline) await delay(20);
  assert.equal(isAlive(workerPid), false);
});
