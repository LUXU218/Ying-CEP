"use strict";

const { EventEmitter } = require("events");
const { PassThrough, Writable } = require("stream");
const { RustPipe } = require("./rust-pipe.cjs");
const { connectOrStart } = require("./index.cjs");
const { resolveCurrentAeHost } = require("./scripts.cjs");
const { connectOrStartMediaDaemon } = require("./media-client.cjs");
const { createMedia } = require("../media/jobs.cjs");

const cepRoot = require("path").dirname(__dirname);
const stop = new AbortController();
const calls = new Map();
let seq = 0, native, startup, closing;

function report(error) {
  if (error) console.warn("旧版面板通信失败", error.message);
}

function call(method, arg) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    calls.set(id, { resolve, reject });
    process.send({ type: "call", method, arg, id }, error => {
      if (error) reject(error);
    });
  }).finally(() => calls.delete(id));
}

// 旧版 CEP 必须直接启动 Rust 进程。等待 IPC 写入回执，让管道按面板接收速度发送命令。
async function openNative(root) {
  const stream = native = new EventEmitter();
  stream.stdout = new PassThrough();
  stream.stdin = new Writable({
    decodeStrings: false,
    write(line, encoding, done) { process.send({ type: "native-in", line }, done); },
    final(done) { if (process.connected) process.send({ type: "native-end" }, done); else done(); },
  });
  stream.kill = () => { if (process.connected) process.send({ type: "native-kill" }, report); };
  const pipe = new RustPipe(stream);
  stream.pid = pipe.pid = await call("native", root);
  return pipe;
}

async function close() {
  stop.abort();
  try { await (await startup)?.close({ deferWhileActive: true }); }
  catch (error) {
    console.error("关闭旧版面板服务", error);
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
}

process.once("disconnect", () => {
  for (const { reject } of calls.values()) reject(new Error("AE 面板已断开。"));
  calls.clear();
  native?.emit("exit", null);
  closing ??= close();
});

process.on("message", msg => {
  switch (msg.type) {
    case "start":
      if (startup || closing) return;
      startup = (async () => {
        let host = msg.host;
        if (process.platform === "win32" && host?.appId === "AEFT" && !host.pid) {
          const ae = await resolveCurrentAeHost();
          if (ae?.pid) host = { ...host, pid: ae.pid, created: ae.created || undefined };
        }
        return connectOrStart({
          cepRoot, host, signal: stop.signal, openNative, trackClient: true,
          deferCloseWhileActive: true,
          media: async ({ hostKey, hostPid, runtimeRoot }) => {
            try {
              return await connectOrStartMediaDaemon({
                cepRoot, hostKey, hostPid, runtimeRoot, nodeExecutable: process.execPath, signal: stop.signal,
              });
            } catch (error) {
              if (error?.code === "aborted") throw error;
              console.warn("旧版面板独立媒体守护进程启动失败，回退至进程内媒体引擎", error?.message || error);
              return createMedia({ cepRoot });
            }
          },
          quickEffects: {
            summon: () => call("summon"), editing: active => call("editing", active).catch(report),
            outside: pressedAt => call("outside", pressedAt),
            directories: () => call("directories"), effectIds: () => call("effectIds"),
          },
        });
      })();
      startup.then(({ baseUrl, healthUrl, token, hostPid, shared }) => {
        if (!closing) process.send({ type: "ready", service: { baseUrl, healthUrl, token, hostPid, shared } }, report);
      }, error => { if (!closing) process.send({ type: "failed", message: error.message }, report); });
      break;
    case "reply": {
      const wait = calls.get(msg.id);
      if (msg.error) wait?.reject(new Error(msg.error));
      else wait?.resolve(msg.value);
      break;
    }
    case "native-out": native.stdout.write(msg.line); break;
    case "native-error": native.emit("error", new Error(msg.message)); break;
    case "native-exit": native.emit("exit", msg.code); break;
    case "close": closing ??= close(); break;
  }
});
