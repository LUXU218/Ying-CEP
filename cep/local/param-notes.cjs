"use strict";

const { execFile } = require("child_process");
const { promisify } = require("util");
const { URL } = require("url");
const fs = require("fs").promises;
const http = require("http");
const https = require("https");
const path = require("path");

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const run = promisify(execFile);
const modelUnavailable = "未启用随包本地模型，也未配置翻译服务。";
const localUnavailable = "当前已选择本地模型，但本地模型未就绪或启动失败，未调用远程服务";
const maxSummaryLength = 50;

const failure = (status, code, message) => Object.assign(new Error(message), { status, code });
const text = value => typeof value === "string" ? value.trim() : "";

function providerEndpoint(config) {
  if (!text(config?.baseUrl) || !text(config.model)) return;
  let url;
  try {
    url = new URL(config.baseUrl);
  } catch (error) {
    if (error.code !== "ERR_INVALID_URL" && !(error instanceof TypeError)) throw error;
    console.warn("AeLocalizer ignored an invalid parameter notes service URL");
    return;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
  url.pathname = url.pathname.replace(/\/+$/, "") + "/chat/completions";
  return { url, model: config.model };
}

function configuredProvider(config) {
  if (!config || config.bundledSelected === true) return;
  if (config.hasKey || config.providers?.find(p => p.key === config.provider)?.needsKey === false) {
    return providerEndpoint(config);
  }
}

// 子进程错误可能携带明文密钥，日志只记录错误类型。
async function optional(action, load) {
  try { return await load(); }
  catch (error) { console.warn("AeLocalizer cannot " + action, error.code || error.name); }
}

async function readTranslationKey(dataRoot) {
  // Rust 写出的 LXK1 文件使用当前用户的 DPAPI 凭据。解密结果只经私有管道传回。
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes = [IO.File]::ReadAllBytes($env:AELOC_CEP_TRANSLATION_KEY_FILE)",
    "if ($bytes.Length -le 4 -or [Text.Encoding]::ASCII.GetString($bytes, 0, 4) -ne 'LXK1') { exit 1 }",
    "$clear = [Security.Cryptography.ProtectedData]::Unprotect($bytes[4..($bytes.Length - 1)], $null, 'CurrentUser')",
    "try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [Console]::Write([Text.Encoding]::UTF8.GetString($clear)) }",
    "finally { [Array]::Clear($clear, 0, $clear.Length) }",
  ].join("\n");
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, AELOC_CEP_TRANSLATION_KEY_FILE: path.join(dataRoot, "ai_key.dat") },
    encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024,
  });
  return stdout.trim();
}

function generate(endpoint, details, known) {
  const body = JSON.stringify({
    model: endpoint.model,
    messages: [
      { role: "system", content: "用简体中文为 After Effects 初学者解释效果参数。只返回一个 JSON 对象，包含 translation（简体中文参数名）和 summary（最多50字）。用白话说明它控制什么视觉变化、调大或调小分别怎样。开关或选项说明不同选择的效果。无法确定时说明不确定，不编造功能。" },
      { role: "user", content: JSON.stringify({ ...details, translation: known?.translation }) },
    ],
    stream: false, temperature: 0.1, max_tokens: 512,
  });
  const headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) };
  if (endpoint.apiKey) headers.Authorization = "Bearer " + endpoint.apiKey;
  const transport = endpoint.url.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    const fail = () => reject(failure(502, "explain_generation_failed", "参数说明生成失败，请重试。"));
    const request = transport.request(endpoint.url, { method: "POST", headers }, async response => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy();
        return fail();
      }
      try {
        let output = "";
        for await (const chunk of response.setEncoding("utf8")) {
          output += chunk;
          if (output.length > 64 * 1024) return fail();
        }
        const choice = JSON.parse(output).choices[0];
        const content = text(choice.message?.content ?? choice.text)
          .replace(/^<think>[\s\S]*?<\/think>\s*/i, "")
          .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
        const note = JSON.parse(content);
        const translation = known?.translation || text(note.translation);
        const summary = [...text(note.summary).replace(/\s+/g, " ")].slice(0, maxSummaryLength).join("");
        if (!translation || !/\p{Script=Han}/u.test(summary)) return fail();
        resolve({ original: known?.original || details.parameterName, translation, summary });
      } catch (error) {
        console.warn("AeLocalizer invalid parameter notes response", error.code || error.name);
        fail();
      }
    });
    const timeout = setTimeout(() => request.destroy(new Error("Parameter notes timeout")), 60_000);
    request.once("close", () => clearTimeout(timeout));
    request.once("error", fail);
    request.end(body);
  });
}

function cachedNote(note) {
  if (text(note?.original) && text(note.translation) && text(note.summary) && [...note.summary].length <= maxSummaryLength) {
    return { cached: true, original: note.original, translation: note.translation, summary: note.summary };
  }
}

// 原子重命名会更新 ctime，但文件标识和内容修改时间保持不变。
async function versionOf(file) {
  const { ino, size, mtimeNs } = await fs.stat(file, { bigint: true });
  return [ino, size, mtimeNs].join(":");
}

function createParameterNotes({ dataRoot, model, translationSettings }) {
  const file = path.join(dataRoot, "param_notes_cache.json");
  const pendingFile = file + ".tmp";
  const pending = new Map();
  let snapshot, reading;
  let writing = Promise.resolve();

  async function capability() {
    if (model) return { available: true };
    const config = await optional("read translation settings", translationSettings);
    if (configuredProvider(config)) return { available: true };
    return { available: false, reason: config?.bundledSelected === true ? localUnavailable : modelUnavailable };
  }

  async function provider() {
    const config = await optional("read translation settings", translationSettings);
    const remote = configuredProvider(config);
    if (remote) {
      if (!config.hasKey) return remote;
      const apiKey = await optional("read the translation key", () => readTranslationKey(dataRoot));
      if (apiKey) return { ...remote, apiKey };
    }
    if (model) {
      const local = await optional("start the parameter notes model", model);
      const endpoint = providerEndpoint(local);
      if (endpoint && ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.url.hostname)) {
        return { ...endpoint, apiKey: local.apiKey };
      }
      if (local) console.warn("AeLocalizer received an invalid local model endpoint");
    }
    const bundled = config?.bundledSelected === true;
    throw failure(bundled ? 503 : 400, "explain_model_unavailable", bundled ? localUnavailable : modelUnavailable);
  }

  async function read() {
    try {
      const version = await versionOf(file);
      if (snapshot?.version === version) return snapshot.notes;
      const notes = JSON.parse(await fs.readFile(file, "utf8"));
      if (notes && typeof notes === "object" && !Array.isArray(notes)) {
        snapshot = { version, notes };
        return notes;
      }
    } catch (error) {
      if (error.code === "ENOENT") return {};
      if (!(error instanceof SyntaxError)) throw error;
    }
    console.warn("AeLocalizer parameter notes cache has an invalid format");
    return {};
  }

  async function save(key, note) {
    await fs.mkdir(dataRoot, { recursive: true });
    // 临时文件同时用作进程间写锁，拿到锁后再合并其他进程刚写入的条目。
    let handle;
    for (let attempt = 0; !handle; attempt++) {
      try {
        handle = await fs.open(pendingFile, "wx");
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const stat = await fs.stat(pendingFile).catch(e => { if (e.code !== "ENOENT") throw e; });
        if (stat && Date.now() - stat.mtimeMs > 30_000) await fs.rm(pendingFile, { force: true });
        if (attempt === 20) throw failure(409, "explain_cache_busy", "参数说明缓存正在保存，请重试。");
        await delay(25);
      }
    }
    let notes, saved = false;
    try {
      try {
        const current = await read();
        const existing = cachedNote(current[key]);
        if (existing) return existing;
        notes = { ...current, [key]: note };
        await handle.writeFile(JSON.stringify(notes));
      } finally {
        await handle.close();
      }
      const version = await versionOf(pendingFile);
      await fs.rename(pendingFile, file);
      snapshot = { version, notes };
      saved = true;
      return { cached: false, ...note };
    } finally {
      if (!saved) await fs.rm(pendingFile, { force: true });
    }
  }

  async function getNote(key, details, lookup) {
    reading ??= read().finally(() => { reading = undefined; });
    const cached = cachedNote((await reading)[key]);
    if (cached) return cached;
    const endpoint = await provider();
    const known = lookup && await optional("look up the parameter translation", () => lookup(details));
    const note = await generate(endpoint, details, known);
    // 同一进程的写入顺序执行，避免批量请求相互争抢文件锁。
    const write = () => save(key, note);
    writing = writing.then(write, write);
    return writing;
  }

  async function explain(body, lookup) {
    const details = {
      effectName: text(body?.effectName), effectMatchName: text(body?.effectMatchName),
      parameterName: text(body?.parameterName), parameterMatchName: text(body?.parameterMatchName),
    };
    if (!details.effectName || !details.parameterName) {
      throw failure(400, "invalid_localization_request", "请提供效果名称和参数名称。");
    }
    const key = details.effectMatchName && details.parameterMatchName
      ? details.effectMatchName + "::" + details.parameterMatchName : details.effectName + "::" + details.parameterName;
    const existing = pending.get(key);
    if (existing) return { ...await existing, cached: true };
    const operation = getNote(key, details, lookup).finally(() => pending.delete(key));
    pending.set(key, operation);
    return operation;
  }

  return { explain, capability };
}

module.exports = { createParameterNotes };
