"use strict";

const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { resolveInstallPaths } = require("./install-paths.cjs");

const name = "Qwen3-4B-Instruct-2507";
const loopback = "127.0.0.1";

function availabilityError(message) {
  return Object.assign(new Error(message), { status: 503, code: "translation_unavailable" });
}

function endpoint(port, model, apiKey, prefix = "/v1") {
  const baseUrl = "http://" + loopback + ":" + port + prefix;
  return { baseUrl, url: baseUrl + "/chat/completions", model, apiKey };
}

function configuredEndpoint() {
  const { AELOC_CEP_LLAMA_URL: address, AELOC_CEP_LLAMA_MODEL: model, AELOC_CEP_LLAMA_API_KEY: key } = process.env;
  if (!address) return;
  try {
    const url = new URL(address);
    if (["localhost", loopback].includes(url.hostname) && url.protocol === "http:" && url.port &&
        !url.username && !url.password && !url.search && !url.hash) {
      const prefix = url.pathname.replace(/\/chat\/completions\/*$/, "").replace(/\/+$/, "") || "/v1";
      return endpoint(url.port, model || name, key || "", prefix);
    }
  } catch (error) {
    if (error.code !== "ERR_INVALID_URL") throw error;
  }
  // URL 解析错误中可能带有凭证，日志只说明地址要求。
  console.warn("AeLocalizer ignored an invalid model endpoint. Expected a local HTTP address with a port.");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, loopback, () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function isReady(base, signal) {
  return new Promise(resolve => {
    // llama.cpp 在权重加载完成前就会列出模型，等健康检查成功后再接收请求。
    const request = http.get(base + "/health", { timeout: 500, signal }, response => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on("error", () => resolve(false));
    request.on("timeout", () => { request.destroy(); resolve(false); });
  });
}

function createModelProcess(executable, weights, vulkanBackend) {
  let child, opening, closing;
  const stop = new AbortController();

  async function launch(signal) {
    const [port, binary, model, backend] = await Promise.all([
      freePort(), fs.promises.realpath(executable), fs.promises.realpath(weights),
      vulkanBackend && fs.promises.realpath(vulkanBackend),
    ]);
    if (closing) throw availabilityError("本地推理服务已退出。");
    const key = crypto.randomBytes(20).toString("hex");
    const api = endpoint(port, name, key);
    const cwd = path.dirname(binary);
    // Windows 跨盘时 path.relative 会返回目标绝对路径。
    const args = ["-m", path.relative(cwd, model), "--alias", name, "--host", loopback, "--port", String(port),
      "--api-key", key, "-c", "4096", "-np", "1", "--no-warmup", "--n-gpu-layers", backend ? "99" : "0"];
    const options = { cwd, windowsHide: true, stdio: "ignore" };
    if (backend) {
      args.push("--device", "Vulkan0", "-fa", "on");
      options.env = { ...process.env, GGML_BACKEND_PATH: path.relative(cwd, backend) };
    }

    const running = child = spawn(binary, args, options);
    running.on("error", error => console.warn("AeLocalizer model process failed", error.code || error.name));
    running.once("close", () => {
      if (child === running) child = opening = undefined;
    });
    const deadline = Date.now() + (backend ? 20_000 : 90_000);
    while (child === running && !signal.aborted && Date.now() < deadline) {
      const ready = await isReady(api.baseUrl, signal);
      if (child !== running || signal.aborted) break;
      if (ready) return api;
      await new Promise(resolve => {
        const timer = setTimeout(finish, 100);
        function finish() {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        }
        signal.addEventListener("abort", finish, { once: true });
      });
    }
    if (child === running && !closing) running.kill();
    throw availabilityError("本地 Qwen 推理服务无法启动，请检查模型与运行时。");
  }

  async function start() {
    if (closing) throw availabilityError("本地推理服务已退出。");
    const pending = opening ??= launch(stop.signal);
    try { return await pending; }
    catch (error) {
      if (opening === pending) opening = undefined;
      throw error;
    }
  }

  function close() {
    stop.abort();
    return closing ??= child ? new Promise((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
      if (!child.killed) child.kill();
    }) : Promise.resolve();
  }

  return { start, close, waiting: 0, vulkan: Boolean(vulkanBackend) };
}

function createModelRuntime(cepRoot, options = {}) {
  const { modelsRoot, sources } = resolveInstallPaths({ cepRoot, llmModelsRoot: options.modelsRoot });
  const bundled = path.resolve(cepRoot, "runtime", "models");
  const useBundled = sources.modelsRoot === "config" && path.relative(modelsRoot, bundled) !== "";
  function select(override, ...parts) {
    const primary = override || path.join(modelsRoot, ...parts);
    const candidates = !override && useBundled ? [primary, path.join(bundled, ...parts)] : [primary];
    for (const file of candidates) {
      let stat;
      try { stat = fs.statSync(file, { throwIfNoEntry: false }); }
      catch (error) {
        if (!error.syscall) throw error;
        console.warn("AeLocalizer cannot inspect model file", path.basename(file), error.code);
        continue;
      }
      if (!stat) continue;
      if (file !== primary) console.info("AeLocalizer using bundled model file", path.basename(file));
      return [file, stat.isFile() && stat.size > 0];
    }
    return [primary, false];
  }

  const override = process.env.AELOC_CEP_LLAMA_EXE;
  const [executable, hasServer] = select(override, "llama", "llama-server.exe");
  const [weights, hasWeights] = select(process.env.AELOC_CEP_QWEN_MODEL, name + "-Q4_K_M.gguf");
  const [vulkanBackend, hasBackend] = select(undefined, "llama-vulkan", "ggml-vulkan.dll");
  const external = configuredEndpoint();
  const available = Boolean(external || (hasServer && hasWeights));
  let localizationCpu;
  let useVulkan = !external && available && !override && hasBackend;
  let closed = false, subtitles, timer, releasing;

  async function start() {
    if (closed) throw availabilityError("本地推理服务已退出。");
    if (!available) throw availabilityError("未找到本地翻译模型或 llama.cpp 运行时，请通过 AeLocalizer 模型管理器按需下载。");
    if (external) return external;
    // 汉化服务会继续使用已配置的端点。接管字幕启动的 CPU 实例后，由服务关闭负责释放。
    localizationCpu ??= subtitles && !subtitles.vulkan ? subtitles : createModelProcess(executable, weights);
    return localizationCpu.start();
  }

  async function startSubtitles(signal) {
    if (releasing) await releasing;
    if (signal?.aborted) throw availabilityError("字幕翻译任务已取消。");
    clearTimeout(timer);
    if (closed || !available || external) return start();
    const model = subtitles ??= useVulkan ? createModelProcess(executable, weights, vulkanBackend)
      : localizationCpu || createModelProcess(executable, weights);
    let abort;
    model.waiting++;
    try {
      const pending = model.start();
      if (!signal) return await pending;
      return await Promise.race([pending, new Promise((_, reject) => {
        abort = () => reject(availabilityError("字幕翻译任务已取消。"));
        signal.addEventListener("abort", abort, { once: true });
      })]);
    } catch (error) {
      if (closed || signal?.aborted || !model.vulkan) throw error;
      if (subtitles === model) {
        console.warn("AeLocalizer Vulkan inference unavailable, switching to CPU", error.code || error.name);
        useVulkan = false;
        releaseSubtitles();
      } else if (useVulkan) throw error;
      await releasing;
      if (signal?.aborted) throw availabilityError("字幕翻译任务已取消。");
      return startSubtitles(signal);
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
      // 最后一个等待者取消时中断健康检查和轮询延迟，保留其他请求仍在等待的进程。
      if (--model.waiting === 0 && signal?.aborted && subtitles === model) {
        releaseSubtitles()?.catch(cause => console.warn("取消字幕模型启动后释放失败", cause));
      }
    }
  }

  function releaseSubtitles() {
    clearTimeout(timer);
    // 空闲回收与服务关闭可能同时发生，二者都需等到同一进程退出。
    if (subtitles && subtitles !== localizationCpu) releasing = subtitles.close();
    subtitles = undefined;
    return releasing;
  }

  function scheduleSubtitleIdleRelease(idleMs = 60_000) {
    clearTimeout(timer);
    if (!subtitles || subtitles.waiting || closed) return;
    timer = setTimeout(() => {
      releaseSubtitles()?.catch(error => console.warn("AeLocalizer subtitle release failed", error.code));
    }, idleMs);
    timer.unref?.();
  }

  async function close() {
    closed = true;
    await Promise.all([localizationCpu?.close(), releaseSubtitles()]);
  }

  return {
    start, startSubtitles, releaseSubtitles, scheduleSubtitleIdleRelease, close, available,
    paths: { modelsRoot, executable, weights, vulkanBackend, source: sources.modelsRoot },
  };
}

module.exports = { createModelRuntime };
