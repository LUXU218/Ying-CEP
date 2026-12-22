"use strict";

const { spawn } = require("child_process");
const { createInterface } = require("readline");
const { failure } = require("./ffmpeg.cjs");

function canceled() {
  return failure("canceled", "任务已取消。");
}

function createModelWorker({ environment, done, name, busyCode, idleMs = 60_000, stallMs = 300_000,
  spawnChild = spawn, terminateChild = child => child.kill("SIGKILL") }) {
  let current, starting = false;

  function stop(worker) {
    clearTimeout(worker.timer);
    if (!worker.stopping && !worker.exited) {
      worker.stopping = true;
      worker.child.stdin.destroy();
      if (!worker.exiting) terminateChild(worker.child);
    }
    return worker.closed;
  }

  function watch(worker, stage) {
    const request = worker.request;
    request.stage = stage;
    clearTimeout(worker.timer);
    worker.timer = setTimeout(() => {
      worker.error = failure("media_worker_stalled",
        name + "在" + request.stage + "阶段超过 " + Math.ceil(stallMs / 1000) + " 秒没有进度或心跳，已停止进程。", 504);
      void stop(worker);
    }, stallMs);
    worker.timer.unref();
  }

  function start(executable, args, key) {
    const child = spawnChild(executable, args, {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: environment
    });
    const worker = { child, key, used: false, stopping: false, tail: "" };
    let closed;
    worker.closed = new Promise(resolve => { closed = resolve; });
    function finish(code) {
      if (worker.exited) return;
      worker.exited = true;
      clearTimeout(worker.timer);
      if (current === worker) current = undefined;
      const request = worker.request;
      if (request) {
        request.signal?.removeEventListener("abort", request.abort);
        request.reject(request.signal?.aborted ? canceled() : worker.error ||
          failure("media_process_failed", worker.tail.trim() || name + "进程退出（" + code + "）。", 422));
      }
      closed();
    }
    // exit can precede the last stderr line that selects the CPU fallback.
    child.once("exit", () => { worker.exiting = true; });
    child.once("close", finish);
    function abortOnError(error) {
      worker.error ||= error;
      if (!child.pid) return finish();
      void stop(worker);
    }
    child.on("error", abortOnError);
    child.stdin.on("error", abortOnError);
    for (const stream of ["stdout", "stderr"]) {
      const reader = createInterface({ input: child[stream], crlfDelay: Infinity });
      reader.on("error", abortOnError);
      reader.on("line", line => {
        const request = worker.request;
        // A broken stdin can arrive before the backend diagnostic on stderr.
        if (!request || (worker.stopping && (stream !== "stderr" || request.signal?.aborted))) return;
        if (stream === "stderr") worker.tail = (worker.tail + "\n" + line).slice(-1500);
        if (stream === "stdout" && line === done) {
          clearTimeout(worker.timer);
          worker.request = undefined;
          request.signal?.removeEventListener("abort", request.abort);
          const reused = worker.used;
          worker.used = true;
          worker.timer = setTimeout(() => { void stop(worker); }, idleMs);
          worker.timer.unref();
          request.resolve({ reused, workerPid: child.pid });
        } else {
          try {
            if (stream === "stdout") {
              if (line.startsWith("separation_model=")) watch(worker, "推理");
              else if (line.startsWith("separation_metrics=")) watch(worker, "输出");
              else if (/^progress=\d+\/\d+$/.test(line) && request.progress !== line) {
                request.progress = line;
                watch(worker, "推理 " + line.slice(9));
              } else if (/^heartbeat(?:=|$)/.test(line)) watch(worker, request.stage);
            }
            request.onLine(line, stream);
          } catch (error) {
            abortOnError(error);
          }
        }
      });
    }
    return worker;
  }

  async function run(executable, args, fields, onLine, signal, verify) {
    if (signal?.aborted) throw canceled();
    const key = JSON.stringify([executable, ...args]);
    if (starting || current?.request) throw failure(busyCode, name + "任务仍在运行。", 409);
    const payload = JSON.stringify(fields) + "\n";
    let worker;
    starting = true;
    try {
      if (current && (current.stopping || current.exiting || current.key !== key)) await stop(current);
      if (signal?.aborted) throw canceled();
      if (!current && verify) await verify();
      if (signal?.aborted) throw canceled();
      worker = current ||= start(executable, args, key);
    } finally {
      starting = false;
    }
    clearTimeout(worker.timer);
    worker.timer = undefined;
    worker.tail = "";
    return new Promise((resolve, reject) => {
      const abort = () => { void stop(worker); };
      worker.request = { onLine, signal, abort, resolve, reject };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else {
        watch(worker, worker.used ? "推理" : "加载模型");
        worker.child.stdin.write(payload, "utf8", error => {
          if (error && worker.request?.abort === abort && !worker.exited) {
            worker.error ||= error;
            void stop(worker);
          }
        });
      }
    });
  }

  async function release() {
    if (current) await stop(current);
  }

  return { run, release };
}

function createSeparationWorker(options) {
  return createModelWorker({ ...options, done: "separation_done", name: "音频分离", busyCode: "separation_busy" });
}

module.exports = { createSeparationWorker, createModelWorker };
