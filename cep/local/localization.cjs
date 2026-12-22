"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { AsyncLocalStorage } = require("async_hooks");
// CEP 的页面计时器可能返回数字。服务使用 Node 计时器才能在启动确认后解除事件循环引用。
const timers = require("timers");
const rustPipe = require("./rust-pipe.cjs");
const { createRoutes, routeFor, allowsQuery } = require("./localization-routes.cjs");
const { createParameterNotes } = require("./param-notes.cjs");

// Polling can finalize native work, so only pure reads are exempt from write tracking.
const readOnlyCommands = new Set(["translation-settings", "plugin-groups", "picker-catalog"]);

function statusFromEngine(engine, build) {
  const { session, available, error } = engine;
  if (!session || typeof available !== "boolean") throw new Error("汉化服务状态格式不受支持。");
  const { stopping, stopError, guardLost, hostLost, startError, running, busy, confirmed } = session;
  if (stopping) return { state: "stopping", build };
  if (stopError || guardLost || hostLost) {
    const message = stopError || (hostLost ? "当前 AE 已退出，请重新打开 CEP 面板。" : "汉化引擎已退出，未确认恢复原文。");
    return { state: "error", build, message, ...(guardLost || stopError ? { restored: false } : {}) };
  }
  if (startError) return { state: "error", build, message: startError };
  if (!available) return { state: "unavailable", build, message: "随包的 Rust 汉化引擎缺失。" };
  // The title agent has no session until the initial AE profile check finishes.
  const checking = running && busy && !confirmed && error === "production-profile: adapter-checking-current-ae; title-session-lost";
  if (error && !checking) return { state: "error", build, message: error, restored: false };
  if (confirmed) return { state: "running", build };
  if (session.starting || busy || running) return { state: "starting", build };
  return { state: "stopped", build, ...(session.restored === true ? { restored: true } : {}) };
}

function profileRoot(packageDirectory, dataRoot) {
  const override = (dataRoot ?? process.env.AELOC_DATA_ROOT)?.trim();
  if (override) return path.resolve(packageDirectory, override);
  // Match the Rust service's profile so saved translation credentials and notes use the same data root.
  const resources = path.join(packageDirectory, "resources");
  const profile = fs.existsSync(path.join(resources, "rust-portable")) ? "AeLocalizer-Rust" :
    fs.existsSync(path.join(resources, "rust-preview")) ? "AeLocalizer-RustPreview" : "AeLocalizer";
  return path.join(process.env.LOCALAPPDATA || os.homedir(), profile);
}

async function features(reason, notes) {
  const dictionary = reason ? { available: false, reason } : { available: true };
  return { resolveTerms: dictionary, explain: await notes.capability(), audit: dictionary, coverage: dictionary };
}

function unavailable(build, reason, notes) {
  const state = async () => ({ state: "unavailable", build, message: reason });
  const dictionary = async () => {
    throw Object.assign(new Error(reason), { code: "localization_unavailable", status: 503, committed: false });
  };
  return {
    state, dictionary,
    capability: () => ({ localization: false, localizationReason: reason }),
    features: () => features(reason, notes),
    async handle(method, pathname, body) {
      if (!routeFor(pathname).includes(method)) return;
      if (pathname === "/localization/status") return state();
      if (pathname === "/localization/explain") return notes.explain(body);
      return dictionary();
    },
    close: async () => {},
  };
}

function menuProject(value, build) {
  if (build === "25.5.0.4" && typeof value?.session === "string" &&
      /^\d{10,16}-\d{1,24}$/.test(value.session) && Number.isSafeInteger(value.revision) && value.revision > 0) {
    return { session: value.session, revision: value.revision };
  }
}

async function connect({ cepRoot, host, dataRoot, model, signal, openNative, sampleMenuProject }) {
  rustPipe.checkAbort(signal);
  const build = host && host.build;
  const localizationDirectory = path.resolve(cepRoot, "runtime", "localization");
  let pipe, current, channels, hostPid, statusPoll, startProgress;
  const requests = new AsyncLocalStorage();
  const notes = createParameterNotes({
    dataRoot: profileRoot(localizationDirectory, dataRoot), model,
    translationSettings: async () => pipe?.request({ command: "translation-settings" }),
  });
  const offline = reason => unavailable(build, reason, notes);
  if (host?.appId !== "AEFT" || typeof build !== "string" || !/^(17|18|2[2-7])\.\d+\.\d+\.\d+$/.test(build)) {
    return offline("无法确认当前 AE 2020–2027 的完整构建号。");
  }
  if (process.platform !== "win32") return offline("Rust 汉化服务仅支持 Windows。");
  // The guard compares physical paths even when the CEP installation is linked.
  const missing = "随包的 Rust 汉化服务缺失。";
  let executable;
  try { executable = path.join(fs.realpathSync.native(localizationDirectory), "AeLocalizerService.exe"); }
  catch { return offline(missing); }
  if (!fs.existsSync(executable)) return offline(missing);

  pipe = openNative ? await openNative(dataRoot) : rustPipe.open(executable, build, dataRoot, signal);
  const cancel = () => pipe.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  async function handshake(command) {
    rustPipe.checkAbort(signal);
    const request = { command };
    const project = menuProject(host.menuProject, build);
    if (command === "cep-host" && project) request.project = project;
    const result = await pipe.request(request, 8_000, signal);
    rustPipe.checkAbort(signal);
    return result;
  }
  try {
    const nativeHost = await handshake("cep-host");
    if (nativeHost?.build !== build || !Number.isSafeInteger(nativeHost.pid) || nativeHost.pid <= 0) {
      throw new Error("CEP 与本机服务报告的 AE 实例不一致。");
    }
    hostPid = nativeHost.pid;
    readStatus(await handshake("engine-state"));
  } catch (error) {
    if (signal?.aborted) cancel();
    // A rejected close only describes the wait/restoration. Startup still owns the fence until exit.
    const closing = pipe.close();
    if (pipe.confirmedExit) {
      void closing.catch(failure => console.warn("AeLocalizer startup cleanup failed", failure.message));
      await pipe.confirmedExit;
    } else await closing;
    pipe = undefined;
    rustPipe.checkAbort(signal);
    return offline(error.message);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }

  function readStatus(engine) {
    current = statusFromEngine(engine, build);
    const session = engine.session;
    // Rust submits the prepared start job on its next engine-state command.
    // A visible panel drives this itself. Keep it moving if the panel loses focus.
    timers.clearTimeout(startProgress);
    if (session.starting && current.state === "starting" && !pipe.closing) {
      startProgress = requests.exit(() => timers.setTimeout(() => {
        if (pipe.closing || pipe.failure) return;
        void pollStatus().catch(error => console.warn("AeLocalizer startup status failed", error.message));
      }, 64));
      startProgress.unref();
    }
    channels = {
      effect: { requested: Boolean(session.effectRequested), status: session.effectStatus || "" },
      language: { requested: Boolean(session.languageRequested), status: session.languageStatus || "" },
    };
  }

  function commandError(error) {
    const stopped = pipe.failure || pipe.closing;
    return Object.assign(new Error(error.message), {
      cause: error, code: stopped ? "localization_unavailable" : "localization_command_failed", status: stopped ? 503 : 400,
    });
  }
  async function requestNative(command, onDispatch, deadline) {
    if (!readOnlyCommands.has(command.command)) {
      // A poll queued after a possible mutation must observe the new state.
      if (command.command !== "engine-state") statusPoll = undefined;
      const operation = requests.getStore();
      if (operation && !onDispatch) onDispatch = () => { operation.writeDispatched = true; };
    }
    try {
      return await pipe.request(command, undefined, undefined, onDispatch, deadline);
    } catch (error) {
      if (error.code === "quick_expired") throw error;
      throw commandError(error);
    }
  }

  async function pollStatus() {
    if (!statusPoll) {
      const poll = { dispatched: false };
      statusPoll = poll;
      poll.result = queryStatus(undefined, () => { poll.dispatched = true; })
        .finally(() => { if (statusPoll === poll) statusPoll = undefined; });
    }
    const poll = statusPoll, operation = requests.getStore();
    try { return await poll.result; }
    finally {
      if (operation) operation.sharedWriteDispatched ||= poll.dispatched;
    }
  }

  async function queryStatus(action, onDispatch, project) {
    const command = action ? `engine-${action}-async` : "engine-state";
    try {
      const tracked = action && menuProject(project, build);
      readStatus(await requestNative(tracked ? {
        command: "cep-toggle", enabled: action === "start",
        project: tracked,
      } : { command }, onDispatch));
    } catch (error) {
      // A lost start/stop acknowledgement must reach the caller, even with cached state.
      if (action && error.status === 503) throw error;
      const maybeActive = ["running", "starting", "stopping"].includes(current.state) || current.restored === false;
      current = { state: "error", build, message: error.message, ...(maybeActive ? { restored: false } : {}) };
    }
    return current;
  }

  let refreshing = false, autoTranslation;
  const timer = setInterval(async () => {
    if (refreshing || pipe.failure) return;
    refreshing = true;
    try {
      const status = await pollStatus();
      if (status.state === "running") {
        if (sampleMenuProject && build === "25.5.0.4") {
          try {
            const project = menuProject(await sampleMenuProject(), build);
            if (project && !pipe.closing && current.state === "running") {
              await requestNative({ command: "cep-observe", project });
            }
          } catch (error) { console.warn("汉化工程采样失败，保留后台核对", error.message); }
        }
        const capture = await requestNative({ command: "capture-poll", history: false });
        autoTranslation = capture.enabled ? capture.status || "已启用" : "未启用";
      } else autoTranslation = undefined;
    } catch {
      autoTranslation = "无法读取自动补译状态。";
    } finally {
      refreshing = false;
    }
  }, 2_000);
  timer.unref();

  async function state(action, project) {
    const status = action ? await queryStatus(action, undefined, project) : await pollStatus();
    return { ...status, channels, ...(status.state === "running" && autoTranslation ? { autoTranslation } : {}) };
  }

  const route = createRoutes(requestNative, state, model && (() => {
    // Don't start a model on behalf of a new attempt when the pipe is offline.
    if (pipe.failure || pipe.closing) throw commandError(pipe.failure ?? new Error("汉化服务正在退出。"));
    return model();
  }), notes, task => requests.exit(task));
  async function handle(method, pathname, body, query) {
    const operation = { writeDispatched: false, sharedWriteDispatched: false };
    try { return await requests.run(operation, route, method, pathname, body, query, operation); }
    catch (error) {
      const { status, code, message } = error;
      if (status === 503 && (code === "localization_unavailable" || code === "bundled_translation_unavailable") &&
          !operation.writeDispatched && !operation.sharedWriteDispatched) {
        throw Object.assign(new Error(message), { cause: error, status, code, committed: false });
      }
      throw error;
    }
  }

  return {
    hostPid, nativePid: pipe.pid, confirmedExit: pipe.confirmedExit,
    capability: () => {
      const reason = pipe.failure?.message || (current.state === "unavailable" && current.message);
      return reason ? { localization: false, localizationReason: reason } : { localization: true };
    },
    features: () => features(pipe.failure?.message, notes),
    state, handle,
    dictionary: (query) => handle("GET", "/dictionary", undefined, new URLSearchParams({ q: query })),
    async close() {
      clearInterval(timer);
      timers.clearTimeout(startProgress);
      await pipe.close();
    },
  };
}

module.exports = { connect, statusFromEngine, routeFor, allowsQuery };
