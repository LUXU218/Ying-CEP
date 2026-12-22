"use strict";

const { spawn } = require("child_process");

const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const SHUTDOWN_MS = 65_000;
const abortError = () => Object.assign(new Error("已取消连接汉化服务。"), { code: "aborted", status: 503 });
function checkAbort(signal) { if (signal?.aborted) throw abortError(); }

class RustPipe {
  constructor(child, shutdownMs = SHUTDOWN_MS) {
    this.shutdownMs = shutdownMs;
    this.child = child;
    this.pid = child.pid;
    this.tail = Promise.resolve();
    this.confirmedExit = new Promise(resolve => {
      const exited = code => {
        if (this.exited) return;
        this.exited = true;
        clearInterval(this.killRetry);
        this.fail(new Error("汉化服务已退出。"));
        resolve(code);
      };
      child.once("exit", exited);
      if (!child.pid) child.once("close", exited); // Failed spawn has no exit event.
    });
    child.on("error", () => this.fail(new Error("无法启动随包的 Rust 汉化服务。")));
    child.stdin.on("error", () => this.fail(new Error("汉化服务无法接收命令。")));
    child.stdout.on("error", error => this.fail(error));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => this.onData(chunk));
  }

  onData(chunk) {
    if (this.failure) return;
    const pending = this.pending;
    const bytes = (pending?.bytes ?? 0) + Buffer.byteLength(chunk);
    if (bytes > MAX_REPLY_BYTES) return this.fail(new Error("汉化服务响应超过 8 MiB。"));
    // stdout decodes split UTF-8 characters. Each command accepts exactly one JSON line.
    const newline = chunk.indexOf("\n");
    if (!pending || newline >= 0 && newline !== chunk.length - 1) return this.fail(new Error("汉化服务响应顺序异常。"));
    pending.bytes = bytes;
    pending.chunks.push(chunk);
    if (newline < 0) return;
    let reply;
    try { reply = JSON.parse(pending.chunks.length === 1 ? chunk : pending.chunks.join("")); }
    catch { return this.fail(new Error("汉化服务返回了无效 JSON。")); }
    if (typeof reply?.ok !== "boolean") return this.fail(new Error("汉化服务响应格式不受支持。"));
    this.pending = undefined;
    clearTimeout(pending.timer);
    if (reply.ok) pending.resolve(reply.data);
    else pending.reject(new Error(typeof reply.error === "string" ? reply.error : "汉化服务执行失败。"));
  }

  request(command, timeout = 45_000, signal, onDispatch, deadline) {
    const dispatch = () => new Promise((resolve, reject) => {
      checkAbort(signal);
      if (this.failure) {
        throw Object.assign(new Error(this.failure.message || "汉化服务正在退出。"), { cause: this.failure, committed: false });
      }
      const line = JSON.stringify(command) + "\n";
      // Queue time is independent of the native response timeout.
      if (deadline !== undefined && (!Number.isSafeInteger(deadline) || Date.now() >= deadline)) {
        throw Object.assign(new Error("快找请求已过期，未执行。"), { code: "quick_expired", status: 409, committed: false });
      }
      const timer = setTimeout(() => this.fail(new Error("汉化服务响应超时。")), timeout);
      this.pending = { resolve, reject, timer, bytes: 0, chunks: [] };
      // From this point a failed write/exit cannot prove that Rust saw no bytes.
      onDispatch?.();
      try { this.child.stdin.write(line); }
      catch (error) { this.fail(error); }
    });
    // A rejected command still releases the queue. Its caller receives the rejection.
    this.tail = this.tail.then(dispatch, dispatch);
    return this.tail;
  }

  fail(error) {
    if (this.failure) return;
    this.failure = error;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = undefined;
    }
    this.child.stdin.end();
  }

  forceExit() {
    if (this.exited || this.killRetry) return;
    const kill = () => {
      try { this.child.kill("SIGKILL"); }
      catch (error) { console.warn("AeLocalizer could not stop the localization service", error.message); }
    };
    this.killRetry = setInterval(kill, 1000);
    this.killRetry.unref?.();
    kill();
  }

  abort() {
    this.fail(abortError());
    this.forceExit();
  }

  close() {
    if (this.closing) return this.closing;
    this.fail(new Error("汉化服务正在退出。"));
    this.closing = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.forceExit();
        reject(Object.assign(new Error("汉化服务退出超时，仍在等待退出确认。"), { code: "native_exit_timeout" }));
      }, this.shutdownMs);
      this.confirmedExit.then((code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error("汉化服务退出时未确认恢复原文。"));
      });
    });
    return this.closing;
  }
}

function open(executable, build, dataRoot, signal) {
  checkAbort(signal);
  const env = { ...process.env };
  if (dataRoot !== undefined) env.AELOC_DATA_ROOT = dataRoot;
  return new RustPipe(spawn(executable, ["--serve", "--cep-host", build], {
    cwd: require("path").dirname(executable),
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  }));
}

module.exports = { open, RustPipe, checkAbort };
