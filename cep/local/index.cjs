"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { pipeline: streamPipeline } = require("stream");
const { isDeepStrictEqual, promisify } = require("util");
const localizationModule = require("./localization.cjs");
const { scanScripts, fallbackDirectories, findEditor, searchKeys } = require("./scripts.cjs");
const workspaceModule = require("./workspace.cjs");
const storageModule = require("./storage.cjs");
const { createModelRuntime } = require("./model.cjs");
const { createProjectTools } = require("./project-tools-routes.cjs");

const pipeline = promisify(streamPipeline);
const LOOPBACK = "127.0.0.1";
const GET = ["GET"], POST = ["POST"];
const defaultBody = { maxBytes: 256 * 1024, message: "请求数据超过 256 KiB。" };
const auditBody = { maxBytes: 8 * 1024 * 1024, message: "工程清单超过 8 MiB。" };
const largeBodies = {
  "/localization/audit": auditBody, "/project-tools/package": auditBody,
  "/jobs": { maxBytes: 2 * 1024 * 1024, message: "任务请求数据超过 2 MiB。" },
  "/library/presets/save": { maxBytes: workspaceModule.presetSizeLimit + defaultBody.maxBytes, message: "图层预设请求数据过大。" },
};
const MAX_URL_BYTES = 2048;
const MAX_QUEUED_REQUESTS = 48;
const MAX_LARGE_REQUESTS = 4;
const WRITE_DRAIN_MS = 5_000;
const RESOURCE_CLOSE_WAIT_MS = 70_000;
const SESSION_WAIT_MS = 90_000; // Native shutdown can take up to 65 seconds.
const playerThemes = new Set(["violet", "amber", "ice", "emerald", "rose", "graphite"]);
const mediaTypes = {
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".m4v": "video/x-m4v", ".mxf": "application/mxf",
  ".avi": "video/x-msvideo", ".mkv": "video/x-matroska", ".webm": "video/webm", ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg", ".mts": "video/mp2t", ".m2ts": "video/mp2t", ".wmv": "video/x-ms-wmv",
};
const mediaHeaders = {
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const playerTheme = value => playerThemes.has(value) ? value : "violet";
const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = value => value.replace(/[&<>"']/g, char => entities[char]);

// Requests rejected before dispatch have not committed a write.
const failure = (status, code, message) => Object.assign(new Error(message), { status, code, committed: false });
const notFound = () => failure(404, "not_found", "本机服务没有此接口。");
const busy = () => failure(429, "too_many_requests", "本机服务繁忙，请稍后重试。");

function reply(response, status, envelope) {
  const body = JSON.stringify(envelope);
  if (envelope.committed !== undefined) response.setHeader("X-AeLoc-Committed", String(envelope.committed));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  }).end(body);
}

function rejectRequest(request, response, error) {
  if (response.headersSent || response.destroyed) return;
  // Content-Length 可能在上传结束前就触发 413。此时强制关闭会让 Windows 重置连接，面板收不到未提交回执。
  if (error?.status !== 413 || request.complete) response.setHeader("Connection", "close");
  request.resume();
  const { status, code, message, data, committed } = error ?? {};
  const known = Number.isInteger(status) && status >= 400 && status < 600 && typeof code === "string";
  // A status or filesystem code alone says nothing about a dispatched write.
  reply(response, known ? status : 500, {
    ok: false, error: known ? { code, message } : { code: "internal_error", message: "本机服务处理请求失败。" },
    data, committed: [false, "partial", "unknown"].includes(committed) ? committed : undefined,
  });
}

function readBody(request, { maxBytes, message }) {
  const tooLarge = () => failure(413, "body_too_large", message);
  if (Number(request.headers["content-length"]) > maxBytes) throw tooLarge();
  const type = request.headers["content-type"];
  if (type && !/^application\/json(?:\s*;|$)/i.test(type)) throw failure(415, "unsupported_content_type", "请求应使用 JSON。");

  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    const timer = setTimeout(() => finish(failure(408, "body_timeout", "读取请求超时。")), 5_000);
    const aborted = () => finish(failure(400, "body_aborted", "请求传输已中断。"));
    function append(chunk) {
      bytes += chunk.length;
      if (bytes > maxBytes) return finish(tooLarge());
      chunks.push(chunk);
    }
    function finish(error) {
      clearTimeout(timer);
      request.off("data", append).off("end", finish).off("aborted", aborted);
      if (error) return reject(error);
      if (!bytes) return resolve({});
      const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes);
      try {
        const body = JSON.parse(buffer.toString("utf8"));
        if (body && typeof body === "object" && !Array.isArray(body)) return resolve(body);
      } catch (cause) {
        if (!(cause instanceof SyntaxError)) return reject(cause);
      }
      reject(failure(400, "invalid_json", "请求数据应为 JSON 对象。"));
    }
    request.on("data", append).once("end", finish).once("aborted", aborted);
  });
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || !size || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

async function streamMedia(request, response, source) {
  const file = await fs.promises.open(source, "r").catch(error => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw failure(404, "file_missing", "找不到此视频文件。");
    throw error;
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw failure(404, "file_missing", "找不到此视频文件。");
    const { size } = info;
    const headers = { ...mediaHeaders, "Accept-Ranges": "bytes",
      "Content-Type": mediaTypes[path.extname(source).toLowerCase()] || "application/octet-stream" };
    const range = request.headers.range;
    const part = range === undefined ? null : byteRange(range, size);
    if (range !== undefined && !part) {
      return response.writeHead(416, { ...headers, "Content-Range": `bytes */${size}`, "Content-Length": 0 }).end();
    }
    if (part) headers["Content-Range"] = `bytes ${part.start}-${part.end}/${size}`;
    headers["Content-Length"] = part ? part.end - part.start + 1 : size;
    response.writeHead(part ? 206 : 200, headers);
    if (size === 0) response.end();
    else await pipeline(fs.createReadStream(source, { fd: file, ...(part || { start: 0, end: size - 1 }) }), response);
  } finally {
    await file.close();
  }
}

function playerPage(item, theme, source, nonce) {
  const name = escapeHtml(item.name);
  const folderName = escapeHtml(path.parse(item.name).name + "_片段");
  return `<!doctype html>
<html lang="zh-CN" data-theme="${theme}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name} · AeLocalizer 影棚</title>
<style nonce="${nonce}">
:root{color-scheme:dark;--accent:#bc9dff;--surface:#211b2b;font:13px/1.4 system-ui,sans-serif}
[data-theme=amber]{--accent:#ffc471;--surface:#292017}[data-theme=ice]{--accent:#93d9ff;--surface:#18232e}
[data-theme=emerald]{--accent:#79e1ad;--surface:#162820}[data-theme=rose]{--accent:#ffa5bb;--surface:#2d1c25}
[data-theme=graphite]{--accent:#d2d8e1;--surface:#21242a}
*{box-sizing:border-box}body{margin:0;height:100vh;display:grid;grid-template-rows:auto minmax(0,1fr) auto;background:#101116;color:#e8e8f0}
header,footer,form{background:var(--surface);padding:10px 14px;border:1px solid #ffffff18}
header,.tools,footer,.controls,form{display:flex;align-items:center;flex-wrap:wrap;gap:7px}
header{justify-content:space-between}header div:first-child{min-width:0;max-width:100%}h1{font-size:13px;margin:1px 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.eyebrow{color:var(--accent);font-size:10px;font-weight:700;letter-spacing:.14em}.tools{justify-content:flex-end}
button,select,input:not([type=range]){font:inherit;color:inherit;padding:5px 8px;border-radius:6px;border:1px solid #ffffff24;background:#090a1166}
button,select,input[type=range]{cursor:pointer}button:hover,button[aria-pressed=true]{border-color:var(--accent);color:var(--accent)}
button.primary{background:var(--accent);color:#141019;border-color:transparent;font-weight:650}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}input[type=range]{accent-color:var(--accent);min-width:0}
main{min-height:0;position:relative;background:#050507}video{display:block;width:100%;height:100%;object-fit:contain}
#status,#split{position:absolute;z-index:1}#status{left:12px;bottom:10px;margin:0;padding:6px 9px;border-radius:6px;background:#101116e8}
#split{top:8px;right:12px;max-width:calc(100% - 24px);border-radius:8px;box-shadow:0 8px 36px #0009}
[hidden]{display:none!important}#seconds{width:6ch}#folder{max-width:30vw}#feedback{min-height:1.4em;color:var(--accent)}
footer{display:grid;gap:4px}#seek{width:100%;margin:0}#volume{width:64px}output{font:12px ui-monospace,monospace;margin-left:auto;color:var(--accent);white-space:nowrap}
</style></head>
<body data-id="${item.id}">
<header><div><span class="eyebrow">AELOCALIZER · 影棚</span><h1>${name}</h1></div>
<div class="tools"><button id="import" class="primary">加到时间轴</button>
<button id="split-toggle" aria-controls="split" aria-expanded="false">自动分割并建文件夹</button>
<button id="scene">去媒体页精调</button></div></header>
<main><video id="video" data-source="${escapeHtml(source)}" preload="metadata" playsinline></video>
<p id="status" role="status" hidden></p>
<form id="split" hidden><label>方式 <select id="mode"><option value="scene">镜头切换（0.32）</option><option value="fixed">固定时长（秒）</option></select></label>
<label id="fixed" hidden>秒 <input id="seconds" type="number" min="0.000001" step="any" value="5" required disabled></label>
<label>文件夹 <input id="folder" value="${folderName}" maxlength="160" required></label>
<button class="primary">确认发送</button><span id="feedback" role="status"></span></form></main>
<footer><input id="seek" type="range" min="0" max="1" value="0" step="any" aria-label="播放进度" disabled>
<div class="controls"><button id="play" title="Space">播放</button><button id="back" title="←">上一帧</button><button id="next" title="→">下一帧</button>
<select id="rate" aria-label="播放倍速"><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="1.5">1.5×</option><option value="2">2×</option></select>
<button id="loop" aria-pressed="false">循环</button><button id="mute" aria-pressed="false">静音</button>
<input id="volume" type="range" min="0" max="1" step="0.01" value="1" aria-label="音量"><output id="time"></output></div></footer>
<script nonce="${nonce}">
const get = id => document.getElementById(id);
const video = get('video'), seek = get('seek');
const assetId = document.body.dataset.id;
let compatible = false, retry = null;
function status(text) { get('status').textContent = text; get('status').hidden = !text; }
function fallback() {
  if (compatible) { status('无法播放此视频或生成兼容版本。'); return; }
  compatible = true;
  retry = { time: video.currentTime, playing: !video.paused };
  status('正在转码兼容版本，请稍候…');
  video.src = video.dataset.source + '&compatible=1';
}
function play() {
  video.play().catch(error => { if (error.name === 'NotSupportedError' && !video.error) fallback(); });
}
function timeline() {
  const ready = Number.isFinite(video.duration) && video.duration > 0;
  seek.disabled = !ready;
  seek.max = ready ? video.duration : 1;
  seek.value = video.currentTime;
  const timecode = seconds => {
    const frames = Math.floor((Number.isFinite(seconds) ? seconds : 0) * 24 + 0.00001);
    return [Math.floor(frames / 86400), Math.floor(frames / 1440) % 60, Math.floor(frames / 24) % 60, frames % 24]
      .map(value => String(value).padStart(2, '0')).join(':');
  };
  get('time').textContent = timecode(video.currentTime) + ' / ' + timecode(video.duration);
}
video.addEventListener('loadedmetadata', () => {
  if (!video.videoWidth) { fallback(); return; }
  if (retry) {
    video.currentTime = Math.min(retry.time, video.duration || retry.time);
    video.playbackRate = Number(get('rate').value);
    if (retry.playing) play();
    retry = null;
  }
  status(compatible ? '兼容版本 · 已就绪' : '');
  timeline();
});
video.addEventListener('error', fallback);
for (const event of ['timeupdate', 'durationchange']) video.addEventListener(event, timeline);
for (const event of ['play', 'pause', 'ended']) {
  video.addEventListener(event, () => { get('play').textContent = video.paused ? '播放' : '暂停'; });
}
function toggle() { if (video.paused) play(); else video.pause(); }
function step(direction) {
  if (seek.disabled) return;
  video.pause();
  video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + direction / 24));
}
seek.oninput = () => { video.currentTime = Number(seek.value); };
get('play').onclick = video.onclick = toggle;
get('back').onclick = () => step(-1);
get('next').onclick = () => step(1);
get('rate').onchange = event => { video.playbackRate = Number(event.target.value); };
get('loop').onclick = event => { video.loop = !video.loop; event.currentTarget.setAttribute('aria-pressed', video.loop); };
get('mute').onclick = () => { video.muted = !video.muted; };
get('volume').oninput = event => { video.volume = Number(event.target.value); video.muted = false; };
video.onvolumechange = () => { get('mute').setAttribute('aria-pressed', video.muted); };
document.addEventListener('keydown', event => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.target.closest('input,select')) return;
  if (event.code === 'Space' && !event.target.closest('button')) { event.preventDefault(); if (!event.repeat) toggle(); }
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); step(event.key === 'ArrowLeft' ? -1 : 1); }
});
function send(action, fields, report) {
  const bridge = window.chrome?.webview;
  try {
    if (!bridge?.postMessage) { report('请在 AeLocalizer 原生浮窗中使用此操作。'); return; }
    bridge.postMessage({ action, assetId, ...fields });
    report('已发送到 AE 面板。');
  } catch { report('发送失败，请重试。'); }
}
get('import').onclick = () => send('import-timeline', {}, status);
get('scene').onclick = () => send('open-media-scene', {}, status);
const split = get('split');
get('split-toggle').onclick = event => { split.hidden = !split.hidden; event.currentTarget.setAttribute('aria-expanded', !split.hidden); };
get('mode').onchange = event => { get('fixed').hidden = get('seconds').disabled = event.target.value !== 'fixed'; };
split.onsubmit = event => {
  event.preventDefault();
  const feedback = text => { get('feedback').textContent = text; };
  const folderName = get('folder').value.trim();
  if (!folderName) { feedback('请输入文件夹名称。'); return; }
  send('auto-split', { mode: get('mode').value, threshold: 0.32, seconds: Number(get('seconds').value), folderName }, feedback);
};
timeline();
video.src = video.dataset.source;
</script></body></html>`;
}

function preflight({ headers }, response, methods) {
  const allowed = ["authorization", "content-type"];
  const requested = (headers["access-control-request-headers"] || "").toLowerCase().split(",").map(name => name.trim());
  if (!headers.origin || !methods.includes(headers["access-control-request-method"]) ||
      requested.some(name => name && !allowed.includes(name))) throw failure(403, "preflight_rejected", "此跨域请求未获准。");
  response.setHeader("Access-Control-Allow-Methods", methods.join(", "));
  response.setHeader("Access-Control-Allow-Headers", allowed.join(", "));
  if (headers["access-control-request-private-network"] === "true") response.setHeader("Access-Control-Allow-Private-Network", "true");
  response.writeHead(204).end();
}

function closeResource(resource) {
  const reported = Promise.resolve().then(() => resource?.close?.());
  // Media and Rust may report an error before the process actually exits.
  return { reported, confirmed: resource?.confirmedExit ?? reported };
}

function warnClose(error) {
  console.warn("AeLocalizer resource close failed", error?.code ?? error?.name);
}

const CLIENT_LEASE_TTL_MS = 35_000;
const CLIENT_SWEEP_MS = 5_000;

function resolveHostKey(host) {
  const base = String(host?.build || host?.version || "default");
  if (validPid(host?.pid)) {
    const created = typeof host.created === "string" && host.created.trim()
      ? `:${host.created.trim()}` : "";
    return `${base}@pid:${host.pid}${created}`;
  }
  return base;
}

function sendSessionControl(baseUrl, token, pathname, payload, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(baseUrl.replace(/\/$/, "") + pathname); }
    catch (error) { return reject(error); }
    const encoded = JSON.stringify(payload || {});
    const request = http.request({
      host: parsed.hostname, port: Number(parsed.port), path: parsed.pathname,
      method: "POST", agent: false,
      headers: {
        Host: parsed.host,
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(encoded),
      },
    }, response => {
      response.resume();
      response.once("end", () => response.statusCode === 200 ? resolve() :
        reject(new Error(pathname + " HTTP " + response.statusCode)));
      response.once("error", reject);
    });
    const timer = setTimeout(() => request.destroy(new Error(pathname + " 请求超时")), timeoutMs);
    request.once("error", error => { clearTimeout(timer); reject(error); });
    request.once("close", () => clearTimeout(timer));
    request.write(encoded);
    request.end();
  });
}

async function startRuntime(options, workspaceRoot, localizationDataRoot,
  { token = crypto.randomBytes(32).toString("hex"), startupStopped, hostKey: explicitHostKey, runtimeRoot } = {}) {
  const { cepRoot, dataRoot, host, signal, copyExecutor, quickEffects, openNative } = options;
  const hostKey = explicitHostKey || resolveHostKey(host);
  const expectedAuthorization = Buffer.from("Bearer " + token);
  const mediaToken = crypto.randomBytes(32).toString("hex");
  const expectedMediaToken = Buffer.from(mediaToken);
  const drainController = new AbortController(), transcodeAbort = new AbortController();
  const activeWrites = new Set(), activeResponses = new Set();
  const attachedClients = new Map();
  let onActivityChange;
  let { media } = options;
  let model, localization, hostPid, workspace, editingPanel;
  let inFlight = 0, largeInFlight = 0, mediaInFlight = 0;
  let draining = false, shutdown, port, healthPort;

  function pruneAttachedClients() {
    const now = Date.now();
    let changed = false;
    for (const [id, entry] of attachedClients) {
      if ((entry.pid && exited(entry.pid)) || now - entry.lastSeen > CLIENT_LEASE_TTL_MS) {
        attachedClients.delete(id);
        changed = true;
      }
    }
    if (changed) onActivityChange?.();
    return attachedClients.size;
  }

  async function hasActivePeersOrJobs() {
    if (pruneAttachedClients() > 0) return true;
    if (typeof media?.hasActiveJobs === "function") {
      try { return Boolean(await media.hasActiveJobs()) || pruneAttachedClients() > 0; }
      catch (error) { console.warn("无法确认活动任务，暂缓关闭本机服务", error); return true; }
    }
    return false;
  }

  // 独立媒体服务没有进程内空闲回调，主面板退出后仍需定期复查。
  const clientSweep = setInterval(() => {
    if (onActivityChange) onActivityChange();
    else pruneAttachedClients();
  }, CLIENT_SWEEP_MS);
  clientSweep.unref?.();

  function closeResources(mediaExit = closeResource(media)) {
    const waits = [closeResource(localization), mediaExit, closeResource(model)];
    return { reported: Promise.all(waits.map(w => w.reported)), confirmed: Promise.all(waits.map(w => w.confirmed)) };
  }

  function checkWriting() {
    if (draining) throw failure(503, "service_draining", "本机服务正在关闭。");
  }

  async function trackWrite(operation) {
    checkWriting();
    const pending = Promise.resolve().then(() => {
      checkWriting(); // Shutdown may have started since this microtask was queued.
      return operation();
    });
    activeWrites.add(pending);
    try { return await pending; }
    finally { activeWrites.delete(pending); }
  }

  function localWorkspace() {
    // Construction and read-only routes don't initialize the filesystem.
    return workspace ??= workspaceModule.makeWorkspace({ cepRoot, dataRoot: workspaceRoot, mediaRoot: media?.dataRoot,
      copyExecutor, isDraining: () => draining, drainSignal: drainController.signal });
  }

  const mediaQuery = id => new URLSearchParams({ token: mediaToken, id });
  async function playerUrl({ body }) {
    const { id } = await localWorkspace().videoAsset(body.id);
    const base = `http://${LOOPBACK}:${port}/v1`, query = mediaQuery(id);
    const mediaUrl = `${base}/local-media?${query}`;
    query.set("theme", playerTheme(body.theme));
    return { url: `${base}/local-player?${query}`, mediaUrl };
  }

  async function serveMedia(request, response, pathname, query) {
    const item = await localWorkspace().videoAsset(query.get("id"));
    if (response.destroyed) return;
    if (pathname === "/local-media") {
      const source = query.get("compatible") === "1" ? await localWorkspace().compatibleVideo(item, true,
        operation => trackWrite(() => operation(transcodeAbort.signal))) : item.path;
      if (!response.destroyed) await streamMedia(request, response, source);
      return;
    }
    const nonce = crypto.randomBytes(16).toString("base64");
    const html = playerPage(item, playerTheme(query.get("theme")), `/v1/local-media?${mediaQuery(item.id)}`, nonce);
    response.writeHead(200, { ...mediaHeaders, "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(html), "Content-Security-Policy":
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; media-src 'self'; ` +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
    response.end(html);
  }

  const storageOptions = () => ({
    cepRoot, explicitDataRoot: dataRoot, workspaceRoot, mediaCacheRoot: media?.dataRoot,
    mediaModelsRoot: media?.modelsRoot, mediaFeatures: media?.features,
    modelsRoot: model?.paths?.modelsRoot, modelAvailable: model?.available,
  });
  const storageInfo = () => storageModule.getStorageInfo({ ...storageOptions(), workspace: localWorkspace(), media });
  async function clearOldRenders({ body }) {
    const cleaned = await localWorkspace().removeLegacyRenders(body);
    return { ...cleaned, storage: await storageInfo() };
  }
  async function clearCache() {
    const cleaned = await storageModule.clearStorageCache({ workspace: localWorkspace(), media });
    return { ...cleaned, storage: await storageInfo() };
  }
  function openStorage({ body }) {
    return storageModule.openStorageDirectory(body.target, storageModule.resolveStoragePaths(storageOptions()).paths);
  }

  function quick(action) {
    return async ({ body }) => {
      if (!quickEffects) throw failure(503, "quick_unavailable", "当前会话没有快找服务，请重新打开映面板。");
      try { return await action(body); }
      catch (error) { throw failure(503, "quick_failed", error.message); }
    };
  }
  function editing({ panel, active }) {
    if (typeof panel !== "string" || typeof active !== "boolean") throw new Error("面板输入状态无效。");
    if (active || editingPanel === panel) {
      editingPanel = active ? panel : undefined;
      quickEffects.editing(active);
    }
    return {};
  }
  async function scripts() {
    let dirs;
    try { dirs = await quickEffects.directories(); }
    catch (error) {
      console.warn("Cannot read AE script folders, checking the bound process", error.message);
      dirs = await fallbackDirectories(hostPid, host.version);
    }
    return scanScripts(dirs);
  }
  async function resolveScript({ id }) {
    // Re-scan so a replaced junction cannot redirect a previously listed script.
    const entry = (await scripts()).find(item => item.id === id);
    if (!entry) throw new Error("脚本已移动或不在当前 AE 的脚本目录中。");
    return { path: entry.path, menuUnique: entry.menuUnique === true };
  }
  async function catalog({ selected, effects }) {
    // CEP 已取得本实例的完整效果名。此处只查词典和插件选择，不再启动 AE 读取选层。
    if (effects !== undefined) {
      if (!Array.isArray(effects) || effects.some(row => typeof row?.match !== "string" || !row.match ||
          typeof row.en !== "string" || !row.en)) throw new Error("无法读取快找效果名称。");
      const titles = await localization.handle("POST", "/localization/effects", { action: "catalog", effects });
      if (titles.length !== effects.length) throw new Error("快找译名数量与效果清单不一致。");
      return titles.map((title, i) => {
        if (title.match !== effects[i].match) throw new Error("快找译名与效果标识不一致。");
        return { ...title, ...searchKeys(title.zh || effects[i].en) };
      });
    }
    const ids = [...new Set(await quickEffects.effectIds())], rows = [];
    // The picker accepts at most 100 recent IDs per request.
    for (let i = 0; i < ids.length; i += 100) {
      const view = await localization.handle("POST", "/localization/effects", {
        action: "view", selected: selected === true, recent: ids.slice(i, i + 100),
      });
      if (view.busy || view.error) throw new Error(view.status);
      for (const { match, en, zh, detail } of view.results) rows.push({ match, en, zh, detail, ...searchKeys(zh || en) });
    }
    return rows;
  }

  async function capabilities() {
    const capability = localization.capability();
    const [renderPresetPreview, localizationFeatures] = await Promise.all([
      localWorkspace().presetPreviewCapability(), localization.features(), media?.refreshMeta?.(),
    ]);
    return {
      version: 1, ...capability, sceneDetection: Boolean(media?.available),
      sceneDetectionReason: media?.reason || undefined, media: media?.features || undefined,
      mediaModels: media?.mediaModels || undefined,
      tutorials: { metadata: { available: true }, notes: { available: true }, discover: { available: true } },
      library: { renderPresetPreview }, localizationFeatures, mode: "cep",
    };
  }

  async function localize({ method, pathname, body, query }) {
    if (pathname === "/localization/effects" && ["add", "remove"].includes(body?.action) &&
        body.deadline !== undefined && (!Number.isSafeInteger(body.deadline) || Date.now() >= body.deadline)) {
      throw failure(409, "quick_expired", "快找请求已过期，未执行。");
    }
    try { return await localization.handle(method, pathname, body, query); }
    catch (error) {
      if (error?.code === "invalid_localization_request" && error.status === 400) error.committed = false;
      throw error;
    }
  }

  async function mediaRequest({ method, pathname, body, query }) {
    if (!media) throw notFound();
    let cursor;
    if (query) {
      const match = /^since=(\d{1,16})(?:&delta=(\d+-[0-9a-f]{32}))?$/.exec(query);
      if (!match || !Number.isSafeInteger(Number(match[1]))) throw failure(400, "unexpected_input", "任务列表版本参数无效。");
      cursor = { since: Number(match[1]), delta: match[2] };
    }
    const result = await media.handle(method, pathname, body, cursor);
    if (result === undefined) throw notFound();
    if (method === "POST" && pathname === "/jobs" && result?.id && Array.isArray(result.inputs)) {
      // Submission already committed. Keep reservations active on failure and never retry the job.
      try { await localWorkspace().releaseRenders(result.inputs.map(input => input.path)); }
      catch (error) { console.warn("AeLocalizer retained render reservation", result.id, error.message); }
    }
    return result;
  }

  const projectTools = createProjectTools();
  const tools = ({ pathname, body }) => projectTools(pathname, body);
  const workspaceRequest = ({ method, pathname, body }) => localWorkspace().handle(method, pathname, body);
  const playerRoute = [GET, serveMedia];
  const routes = {
    "/health": [GET], "/capabilities": [GET, capabilities],
    "/session/attach": [POST, ({ body }) => {
      const id = typeof body?.clientId === "string" && body.clientId.trim() ? body.clientId.trim() : crypto.randomBytes(8).toString("hex");
      const clientPid = validPid(body?.pid) ? body.pid : null;
      attachedClients.set(id, { pid: clientPid, lastSeen: Date.now() });
      return { attached: true, clientId: id, count: attachedClients.size };
    }],
    "/session/detach": [POST, ({ body }) => {
      if (typeof body?.clientId === "string") attachedClients.delete(body.clientId);
      const count = pruneAttachedClients();
      setImmediate(() => { onActivityChange?.(); });
      return { detached: true, count };
    }],
    "/local-player": playerRoute, "/local-media": playerRoute,
    "/library/float-player-url": [POST, playerUrl],
    "/quick-effects/summon": [POST, quick(async () => { await quickEffects.summon(); return { opened: true }; })],
    "/quick-effects/outside": [POST, quick(async ({ pressedAt }) => {
      if (!Number.isSafeInteger(pressedAt) || pressedAt <= 0 || pressedAt > Date.now()) throw new Error("无效的面板点击时间。");
      await quickEffects.outside(pressedAt);
      return { received: true };
    })],
    "/quick-effects/editing": [POST, quick(editing)], "/quick-effects/catalog": [POST, quick(catalog)],
    "/quick-effects/scripts": [GET, quick(scripts)], "/quick-effects/resolve-script": [POST, quick(resolveScript)],
    "/project-tools/versions": [GET, tools], "/project-tools/inspect": [POST, tools],
    "/project-tools/downgrade": [POST, tools], "/project-tools/package": [POST, tools], "/project-tools/reveal": [POST, tools],
    "/storage/info": [GET, storageInfo], "/storage/clear-cache": [POST, clearCache], "/storage/open-dir": [POST, openStorage],
    "/storage/clear-old-renders": [POST, clearOldRenders],
    "/storage/launch-manager": [POST, ({ body }) => {
      const args = [body?.page === "models" ? "--models" : "--manage"];
      const version = String(host?.version || host?.build || "");
      if (/^\d+(?:\.\d+)*$/.test(version)) args.push("--ae-version", version);
      return storageModule.launchInstallerManager({ cepRoot, args });
    }],
    "/media/probe": [POST, mediaRequest], "/media/matte-preview": [POST, mediaRequest],
    "/media/matte-assist": [POST, mediaRequest], "/jobs": [["GET", "POST"], mediaRequest],
  };
  function routeFor(pathname) {
    const job = /^\/jobs\/[0-9a-f]{32}(\/(?:cancel|retry|claim|delivered))?$/.exec(pathname);
    if (job) return [job[1] ? POST : GET, mediaRequest];
    const methods = workspaceModule.routeFor(pathname);
    return methods.length ? [methods, workspaceRequest] : [localizationModule.routeFor(pathname), localize];
  }

  async function handle(request, response, healthOnly) {
    const { method, headers, url } = request;
    const separator = url.indexOf("?"), hasQuery = separator >= 0;
    const pathname = url.startsWith("/v1/") ? url.slice(3, hasQuery ? separator : undefined) : "";
    const direct = routes[pathname];
    const mediaGet = !healthOnly && method === "GET" && direct === playerRoute;
    const { origin } = headers;
    if (headers.host !== `${LOOPBACK}:${healthOnly ? healthPort : port}` ||
        (!mediaGet && origin !== undefined && origin !== "null" && origin !== "file://")) {
      throw failure(403, "origin_rejected", "此请求来源未获准。");
    }
    if (!mediaGet && origin !== undefined) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
      response.setHeader("Access-Control-Expose-Headers", "X-AeLoc-Committed");
    }
    if (Buffer.byteLength(url) > MAX_URL_BYTES) throw failure(414, "url_too_long", "请求地址过长。");
    if (healthOnly && pathname !== "/health") throw notFound();
    const [methods, run] = direct ?? routeFor(pathname);
    if (!methods.length) throw notFound();
    if (method === "OPTIONS") return preflight(request, response, methods);

    const query = hasQuery ? url.slice(separator + 1) : "";
    const params = mediaGet ? new URLSearchParams(query) : null;
    const authorization = Buffer.from((mediaGet ? params.get("token") : headers.authorization) || "");
    const expected = mediaGet ? expectedMediaToken : expectedAuthorization;
    if (authorization.length !== expected.length || !crypto.timingSafeEqual(authorization, expected) ||
        (mediaGet && params.getAll("token").length !== 1)) {
      throw failure(401, "unauthorized", "本机服务访问令牌无效。");
    }
    if (!methods.includes(method)) {
      response.setHeader("Allow", methods.join(", "));
      throw failure(405, "method_not_allowed", "此接口不支持该请求方式。");
    }
    const uiStateGet = method === "GET" && pathname === "/workspace/ui-state";
    const jobsGet = method === "GET" && pathname === "/jobs" && query.length > 0;
    if ((hasQuery && !uiStateGet && !jobsGet && !mediaGet && !localizationModule.allowsQuery(pathname)) ||
        (method === "GET" && (Number(headers["content-length"]) > 0 || headers["transfer-encoding"]))) {
      throw failure(400, "unexpected_input", "此接口不接受附加请求数据。");
    }
    if (pathname === "/health") {
      if (draining) response.setHeader("Connection", "close");
      return reply(response, 200, { ok: true, data: { version: 1, pid: process.pid, draining } });
    }
    if (mediaGet) {
      if (pathname === "/local-media" && params.get("compatible") === "1") checkWriting();
      if (mediaInFlight >= 8) throw busy();
      mediaInFlight++;
      try { return await serveMedia(request, response, pathname, params); }
      finally { mediaInFlight--; }
    }

    // Receipt lookups never initialize a workspace. The ordinary GET may persist a new epoch.
    const receiptId = uiStateGet && hasQuery ? workspaceModule.parseUiReceiptQuery(query) : undefined;
    const post = method === "POST", write = post || (uiStateGet && !hasQuery);
    if (write) checkWriting();
    const limit = largeBodies[pathname] ?? defaultBody;
    const large = post && limit !== defaultBody;
    if (inFlight >= MAX_QUEUED_REQUESTS || (large && largeInFlight >= MAX_LARGE_REQUESTS)) throw busy();
    inFlight++;
    if (large) largeInFlight++;
    try {
      const body = post ? await readBody(request, limit) : undefined;
      const operation = async () => {
        const data = receiptId === undefined ? await run({ method, pathname, body, query })
          : await localWorkspace().lookupUiStateReceipt(receiptId);
        reply(response, 200, { ok: true, data });
      };
      if (write) await trackWrite(operation);
      else await operation();
    } finally {
      inFlight--;
      if (large) largeInFlight--;
    }
  }

  function createListener(healthOnly) {
    const connections = new Set();
    const server = http.createServer({ maxHeaderSize: 8 * 1024 }, (request, response) => {
      if (!healthOnly && request.socket) {
        // Pipelined replies can still be buffered behind another write.
        activeResponses.add(response);
        const release = () => activeResponses.delete(response);
        response.once("finish", release).once("close", release);
      }
      request.on("error", error => {
        if (!request.aborted) console.warn("AeLocalizer HTTP request failed", error.code);
      });
      handle(request, response, healthOnly).catch(error => rejectRequest(request, response, error));
    });
    server.maxConnections = healthOnly ? 16 : 64;
    server.headersTimeout = 5_000;
    server.keepAliveTimeout = 2_000;
    server.on("connection", socket => {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
    server.on("checkContinue", (request, response) =>
      rejectRequest(request, response, failure(417, "expectation_failed", "请直接发送 JSON 请求。")));
    function listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, LOOPBACK, () => {
          server.off("error", reject);
          resolve(server.address().port);
        });
      });
    }
    function stop() {
      if (!server.listening) return;
      const stopped = new Promise(resolve => server.close(resolve));
      for (const socket of connections) socket.destroy();
      return stopped;
    }
    return { listen, stop };
  }

  let health, server;
  let unbindIdle;
  try {
    checkCancelled(options);
    model = createModelRuntime(cepRoot);
    localization = await localizationModule.connect({ cepRoot, host, dataRoot: localizationDataRoot, signal, openNative,
      sampleMenuProject: options.sampleMenuProject,
      model: model.available ? model.start : undefined });
    hostPid = localization.hostPid;
    if (validPid(host?.pid)) {
      if (validPid(hostPid) && hostPid !== host.pid) {
        throw failure(409, "host_pid_mismatch", "本机汉化服务所属 AE 进程与当前面板不一致。");
      }
      if (!hostPid) hostPid = host.pid;
    }
    if (quickEffects && !hostPid && process.platform === "win32") {
      try { hostPid = (await findEditor()).pid; }
      catch (error) { console.warn("Cannot identify AE for quick effects", error.message); }
    }
    checkCancelled(options);
    if (typeof media === "function") media = await media({ hostKey, hostPid, runtimeRoot });
    checkCancelled(options);
    media?.setTranslationProvider?.(model.startSubtitles, model.available, model.releaseSubtitles, model.scheduleSubtitleIdleRelease);
    if (typeof media?.onIdle === "function") unbindIdle = media.onIdle(() => { onActivityChange?.(); });
    checkCancelled(options);
    health = createListener(true);
    server = createListener(false);
    healthPort = await health.listen();
    port = await server.listen();
  } catch (error) {
    clearInterval(clientSweep);
    unbindIdle?.();
    const { reported, confirmed } = closeResources();
    void reported.catch(warnClose);
    await Promise.all([server?.stop(), health?.stop(), confirmed]);
    startupStopped?.();
    throw error;
  }

  async function flushResponses() {
    if (!activeResponses.size) return;
    const flushed = [...activeResponses].map(response =>
      new Promise(resolve => response.once("finish", resolve).once("close", resolve)));
    let timer;
    await Promise.race([Promise.all(flushed), new Promise(resolve => { timer = setTimeout(resolve, 250); })]);
    clearTimeout(timer);
  }

  function beginClose() {
    if (shutdown) return shutdown;
    draining = true;
    clearInterval(clientSweep);
    unbindIdle?.();
    drainController.abort();
    const copies = workspace?.beginCopyDrain();
    transcodeAbort.abort();
    // A running media probe is itself an admitted write. Cancel it before waiting for writes.
    const mediaExit = media?.confirmedExit ? closeResource(media) : undefined;
    if (mediaExit) void Promise.all([mediaExit.reported, mediaExit.confirmed]).catch(warnClose);
    const writes = Promise.all([Promise.allSettled([...activeWrites]), copies]);
    const resources = writes.then(async () => {
      await flushResponses();
      const stopped = server.stop();
      return { ...closeResources(mediaExit), stopped };
    });
    const confirmed = resources.then(({ confirmed, stopped }) => Promise.all([confirmed, stopped]).finally(health.stop));
    const done = Promise.all([confirmed, resources.then(({ reported }) => reported)]);
    shutdown = { writes, done, confirmed };
    return shutdown;
  }

  return {
    baseUrl: `http://${LOOPBACK}:${port}/v1`, healthUrl: `http://${LOOPBACK}:${healthPort}/v1/health`,
    token, hostPid, nativePid: localization.nativePid, mediaInstanceId: media?.runtimeInstanceId,
    fenceWrites() { draining = true; }, beginClose,
    hasActivePeersOrJobs, setActivityListener(fn) { onActivityChange = fn; },
  };
}

function boundedClose({ writes, done }) {
  let timer, finished = false;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(failure(503, "write_drain_timeout", "等待本机写操作完成超时，服务仍在排空。")), WRITE_DRAIN_MS);
    writes.then(() => {
      if (finished) return;
      clearTimeout(timer);
      timer = setTimeout(() => reject(failure(503, "resource_close_timeout", "本机资源尚未确认退出，服务仍在关闭。")), RESOURCE_CLOSE_WAIT_MS);
    }, reject);
  });
  // A timeout bounds the caller's wait. Only confirmed exit releases ownership.
  return Promise.race([done, timeout]).finally(() => { finished = true; clearTimeout(timer); });
}

function workspaceIdentityResolver(isDraining, defaults) {
  // A missing directory can acquire its own case rule after mkdir.
  const cache = new Map();
  return (root, options = defaults) => workspaceModule.resolveWorkspaceIdentity(root, isDraining, cache, options);
}

function localizationOverride({ cepRoot, dataRoot, localizationDataRoot }, requestedRoot, workspace, resolveIdentity) {
  if (localizationDataRoot == null && dataRoot) {
    // A custom legacy dataRoot configures both roots. Standalone startup can verify existing aliases without probes.
    const defaultRoot = workspaceModule.resolveWorkspaceRoot({ cepRoot });
    let isDefault = defaultRoot === requestedRoot;
    if (!isDefault && !workspace) {
      const actual = workspaceModule.existingWorkspaceRealpath(requestedRoot);
      isDefault = actual !== undefined && actual === workspaceModule.existingWorkspaceRealpath(defaultRoot);
    }
    if (!isDefault) {
      try {
        const actual = workspace ?? resolveIdentity(requestedRoot);
        // A junction may cross volumes. Skip per-directory case probes only after resolving both physical roots.
        if (workspace && process.platform === "win32") {
          const volume = path.parse(actual.key).root;
          if (path.parse(defaultRoot).root.toLowerCase() !== volume) {
            const physical = resolveIdentity(defaultRoot, { forElection: false });
            if (path.parse(physical.key).root !== volume) return workspace.root;
          }
        }
        isDefault = resolveIdentity(defaultRoot).key === actual.key;
      } catch (error) {
        // Offline roots cannot be assumed to alias each other.
        if (error.code !== "workspace_directory_unavailable") throw error;
      }
    }
    if (!isDefault) return workspace?.root ?? requestedRoot;
  }
  const override = (localizationDataRoot ?? process.env.AELOC_DATA_ROOT)?.trim();
  return override ? path.resolve(cepRoot, "runtime", "localization", override) : override;
}

function localizationConfig(options, requestedRoot, workspace, resolveIdentity) {
  const override = localizationOverride(options, requestedRoot, workspace, resolveIdentity);
  if (override) {
    const { root, key } = resolveIdentity(override);
    return { localizationArgument: root, localizationDataRoot: root, localizationKey: `override:${key}` };
  }
  // Keep the service's default (including native portable-profile migration).
  // Match the profile selection in localization.cjs when fencing attachments.
  const resources = path.resolve(options.cepRoot, "runtime", "localization", "resources");
  const profile = fs.existsSync(path.join(resources, "rust-portable")) ? "AeLocalizer-Rust" :
    fs.existsSync(path.join(resources, "rust-preview")) ? "AeLocalizer-RustPreview" : "AeLocalizer";
  const { root, key } = resolveIdentity(path.resolve(process.env.LOCALAPPDATA || os.homedir(), profile));
  return { localizationArgument: override, localizationDataRoot: root, localizationKey: `default:${key}` };
}

async function start(options) {
  checkCancelled(options);
  const workspaceRoot = workspaceModule.resolveWorkspaceRoot(options);
  const compareIdentity = workspaceIdentityResolver(options.isDraining, { forElection: false });
  const override = localizationOverride(options, workspaceRoot, undefined, compareIdentity);
  checkCancelled(options);
  const { beginClose, fenceWrites, ...instance } = await startRuntime(options, workspaceRoot, override);
  let closing;
  return { ...instance, close: () => closing ??= boundedClose(beginClose()) };
}

const aborted = () => failure(503, "aborted", "已取消连接本机服务。");
const sessionBusy = () => failure(503, "session_busy", "等待共享本机服务超时。");
const identityChanged = () => failure(503, "session_incompatible", "工作区或汉化数据身份已变更，请重试。");
const registryUnreadable = cause =>
  Object.assign(failure(503, "session_registry_unreadable", "无法核验本机服务登记，未启动替代服务。"), { cause });
const registryCorrupt = () =>
  Object.assign(failure(503, "session_registry_corrupt", "本机服务登记损坏或缺失，无法确认所有者，未启动替代服务。"), { statusCode: 503 });
const sessionFileConflict = () => failure(400, "session_file_conflict", "显式 sessionFile 不能与受管运行时目录重叠。请选择独立的文件路径。");
const workspaceRuntimeConflict = () => failure(503, "workspace_directory_unavailable", "工作区与运行时目录或会话文件重叠。请选择独立且稳定的路径。");
const sessionStorageDrift = cause =>
  Object.assign(failure(503, "session_file_conflict", "选主期间运行时目录或会话存储路径已变更，已停止发布。"), { cause });
const validPid = pid => Number.isSafeInteger(pid) && pid > 0;
const validToken = token => typeof token === "string" && /^[\da-f]+$/i.test(token);
const validId = id => typeof id === "string" && /^(?:[0-9a-f]{24}|[0-9a-f]{64})$/.test(id);

function checkCancelled({ signal, isCancelled }) {
  if (signal?.aborted || isCancelled?.()) throw aborted();
}

function exited(pid) {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code === "ESRCH"; }
  return false;
}

function ownerExitStatus(session, indexed = session) {
  if (!exited(session.pid) || (indexed.pid !== session.pid && !exited(indexed.pid))) return undefined;
  for (const pid of new Set([session.nativePid, indexed.nativePid])) {
    if (validPid(pid) && !exited(pid)) return "draining";
  }
  return "absent";
}

function loopbackUrl(value, health = false) {
  const match = typeof value === "string" && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1(\/health)?$/.exec(value);
  return !!match && Boolean(match[2]) === health && Number(match[1]) <= 65535;
}

function probeSession(session, options, deadline, indexed) {
  checkCancelled(options);
  const url = session.healthUrl ?? session.baseUrl + "/health";
  if (!loopbackUrl(url, true)) return "unresponsive";
  const { signal, isCancelled } = options;
  return new Promise((resolve, reject) => {
    const offline = () => finish("unresponsive"), cancel = () => finish();
    const headers = { Authorization: "Bearer " + session.token };
    const request = http.get(url, { agent: false, headers }, response => {
      if (response.statusCode !== 200) return offline();
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        body += chunk;
        if (body.length > 1024) offline();
      });
      response.once("error", offline);
      response.once("end", () => {
        let result;
        try { result = JSON.parse(body); } catch { return offline(); }
        const data = result?.data;
        if (result?.ok !== true || data?.version !== 1 || data.pid !== session.pid ||
            typeof data.draining !== "boolean") return offline();
        finish(data.draining ? "draining" : "ready");
      });
    });
    const timer = setTimeout(offline, Math.min(1500, Math.max(1, deadline - Date.now())));
    const interval = isCancelled && setInterval(() => { if (isCancelled()) cancel(); }, 50);
    let finished = false;
    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(interval);
      signal?.removeEventListener("abort", cancel);
      if (result) resolve(ownerExitStatus(session, indexed) ?? result);
      else reject(aborted());
      request.destroy();
    }
    request.once("error", offline).once("close", offline);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted || isCancelled?.()) cancel();
  });
}

function wait(ms, { signal }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() { clearTimeout(timer); reject(aborted()); }
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
  });
}

async function sessionLock(tryLock, options = {}, deadline = Date.now() + SESSION_WAIT_MS) {
  while (Date.now() < deadline) {
    checkCancelled(options);
    try {
      const unlock = tryLock();
      if (unlock) return unlock;
    } catch (error) { if (error.code !== "EACCES" && !workspaceModule.sharedConflict(error)) throw error; }
    if (Date.now() < deadline) await wait(Math.min(50, Math.max(0, deadline - Date.now())), options);
  }
  checkCancelled(options);
  throw sessionBusy();
}

function preferSessionStorageDrift(error, verify) {
  if (error.code !== "session_file_conflict") {
    try { verify(); }
    catch (drift) { if (drift.code === "session_file_conflict") return drift; }
  }
  return error;
}

function writeSession(file, record, beforePublish) {
  const tempName = "payload.tmp";
  const { openParentAnchor, ownsFile, cleanupPrivateFile } = workspaceModule;
  let anchor, fd, identity, scrubbed = false;
  function closeTemp() {
    if (fd === undefined) return;
    const open = fd;
    fd = undefined;
    try { fs.closeSync(open); }
    catch (cause) { console.warn("AeLocalizer session staging close failed", cause.message); }
  }
  try {
    const verifiedDir = beforePublish();
    if (verifiedDir !== path.dirname(file)) throw sessionStorageDrift();
    anchor = openParentAnchor(verifiedDir, ".aeloc-stage-");
    const anchoredTemp = path.join(anchor.stage.root, tempName);
    const anchoredFile = path.join(anchor.root, path.basename(file));
    function verify() {
      if (beforePublish() !== verifiedDir || !anchor.matches() ||
          (fd !== undefined && !ownsFile(anchoredTemp, identity))) throw sessionStorageDrift();
    }
    verify();
    fd = fs.openSync(anchoredTemp, "wx", 0o600);
    identity = fs.fstatSync(fd, { bigint: true });
    verify();
    fs.writeFileSync(fd, JSON.stringify(record));
    verify();
    // Keep the writable handle until rename so rollback can scrub the original inode.
    fs.renameSync(anchoredTemp, anchoredFile);
    closeTemp();
  } catch (failure) {
    const error = preferSessionStorageDrift(failure, beforePublish);
    if (fd !== undefined) {
      try {
        cleanupPrivateFile(anchor.stage, tempName, identity, "session staging", {
          findMoved: true, close: closeTemp,
          prepare() {
            if (scrubbed) return;
            fs.ftruncateSync(fd, 0);
            scrubbed = true;
          },
        });
      } catch (cause) {
        const message = "Could not fully roll back session staging";
        error.rollbackError = typeof AggregateError === "function" ? new AggregateError([cause], message)
          : Object.assign(new Error(message), { errors: [cause] });
        console.warn("AeLocalizer session staging rollback failed", file, error.rollbackError);
      }
    }
    throw error;
  } finally { anchor?.close(); }
}

const absolutePath = value => typeof value === "string" && path.isAbsolute(value);
const validDescriptor = record => validPid(record?.pid) && validToken(record.token) &&
  (record.state === "starting" ? record.baseUrl === null && record.healthUrl === null : loopbackUrl(record.baseUrl));
const immutableSessionFields = ["id", "pid", "token", "hostKey", "workspaceRoot", "workspaceKey", "localizationKey", "localizationDataRoot"];
const indexedSessionFields = [...immutableSessionFields, "baseUrl", "healthUrl", "state", "drainingSince", "nativePid"];

function indexableSession(record, id, hostKey) {
  return validDescriptor(record) && record.hostKey === hostKey && record.id === id && absolutePath(record.workspaceRoot) &&
    absolutePath(record.workspaceKey) && absolutePath(record.localizationDataRoot) &&
    typeof record.localizationKey === "string" && /^(?:default|override):.+/.test(record.localizationKey) &&
    (record.nativePid === undefined || validPid(record.nativePid)) &&
    (record.state === "starting" || (loopbackUrl(record.healthUrl, true) &&
      (record.state === "ready" || (record.state === "draining" && Number.isFinite(record.drainingSince)))));
}

function resolveManagedRuntimeDir({ runtimeRoot }) {
  return path.resolve(runtimeRoot || path.join(process.env.LOCALAPPDATA || os.homedir(), "AeLocalizer-CEP", "runtime"));
}

const atOrBelow = (parent, target) => target === parent || target.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
const overlaps = (a, b) => atOrBelow(a, b) || atOrBelow(b, a);
const tokenDigest = token => crypto.createHash("sha256").update(token).digest("hex");

function sessionLocation({ runtimeRoot, sessionFile }, workspace, hostKey, resolveIdentity) {
  const existingAncestors = [];
  const resolve = (file, allowFile) => {
    const resolved = resolveIdentity(file, { allowFile, withDirectoryId: !allowFile });
    if (resolved.existingAncestor) existingAncestors.push(resolved.existingAncestor);
    return resolved;
  };
  const managed = resolve(runtimeRoot);
  if (overlaps(workspace.key, managed.key)) throw workspaceRuntimeConflict();
  if (sessionFile == null) {
    const namespace = tokenDigest(hostKey).slice(0, 24);
    function resolveArtifact(file) {
      for (let attempt = 0; ; attempt++) {
        try { return resolve(file, true); }
        catch (error) {
          if (error.code !== "session_file_conflict" || attempt >= 4 ||
              (managed.directoryId && !workspaceModule.ownsDirectory(managed))) throw error;
        }
      }
    }
    const lockDirectory = path.join(managed.root, `runtime-host-${namespace}.lock`);
    const lock = resolveArtifact(lockDirectory);
    const index = resolveArtifact(path.join(managed.root, `runtime-registry-${namespace}.json`));
    if ([lock, index].some(({ key }) => overlaps(workspace.key, key) || !atOrBelow(managed.key, key))) {
      throw workspaceRuntimeConflict();
    }
    return { directory: managed.root, namespace, lockDirectory, slotKey: managed.key,
      storageKeys: [managed.key, lock.key, index.key], directoryIds: [managed.directoryId], existingAncestors };
  }
  const parent = resolve(path.dirname(sessionFile));
  if (atOrBelow(managed.key, parent.key)) throw sessionFileConflict();
  if (atOrBelow(workspace.key, parent.key)) throw workspaceRuntimeConflict();
  const target = resolve(sessionFile, true), lockDirectory = target.root + ".lock";
  const lock = resolve(lockDirectory, true);
  const requestedLock = sessionFile === target.root ? lock : resolve(sessionFile + ".lock", true);
  const keys = [target.key, lock.key, requestedLock.key];
  if (keys.some(key => overlaps(managed.key, key))) throw sessionFileConflict();
  if (keys.some(key => overlaps(workspace.key, key))) throw workspaceRuntimeConflict();
  const directory = path.dirname(target.root), destination = resolve(directory);
  return { fixedFile: target.root, directory, lockDirectory, slotKey: target.key,
    storageKeys: [managed.key, parent.key, destination.key, ...keys],
    directoryIds: [managed.directoryId, parent.directoryId, destination.directoryId], existingAncestors };
}

function preflightArtifactLinks({ directory, fixedFile, namespace, lockDirectory }) {
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT") return;
    if (fixedFile && permissionConflict(error)) return; // A known explicit slot does not require list permission.
    throw registryUnreadable(error);
  }
  const nameKey = fixedFile ? workspaceModule.directoryEntryKey(directory) : name => name;
  const lock = nameKey(path.basename(lockDirectory));
  const prefixes = fixedFile ? [nameKey(`${path.basename(fixedFile)}.revoked-`)] :
    [`runtime-session-${namespace}-`, `runtime-revoked-${namespace}-`];
  for (const entry of entries) {
    if (!entry.isSymbolicLink?.()) continue;
    const name = nameKey(entry.name);
    if (name === lock || (!fixedFile && name === `runtime-registry-${namespace}.json`) ||
        prefixes.some(prefix => name.startsWith(prefix))) throw workspaceRuntimeConflict();
  }
}

const confirmedRevokedSessions = new Map();
const sameSession = (a, b) => !!a && a.token === b.token && a.pid === b.pid && a.id === b.id && a.hostKey === b.hostKey;
const permissionConflict = error => ["EACCES", "EPERM", "EBUSY"].includes((error.cause ?? error).code);

// Session descriptors and receipts can contain tokens. Report failed cleanup
// without exposing the path, contents or unfiltered OS message.
function warnRevocation(action, error, receiptError) {
  const code = error?.code ?? error?.name ?? "unknown";
  const detail = receiptError ? `receipt also failed (${receiptError})` : "cleanup pending";
  console.warn("AeLocalizer session cleanup deferred", action, `${code}: ${detail}`);
}

function sessionRegistry({ directory, namespace, fixedFile, slotKey }, hostKey) {
  const prefix = `runtime-session-${namespace}-`;
  const registryFile = path.join(directory, `runtime-registry-${namespace}.json`);
  const descriptorFile = id => fixedFile ?? path.join(directory, `${prefix}${id}.json`);
  const receiptPrefix = fixedFile ? `${path.basename(fixedFile)}.revoked-` : `runtime-revoked-${namespace}-`;
  const receiptName = token => `${receiptPrefix}${tokenDigest(token).slice(0, 16)}.json`;
  const receiptFile = token => path.join(directory, receiptName(token));
  const receiptKey = record => JSON.stringify([slotKey, record.hostKey, record.token, record.pid, record.id]);
  // A linked receipt could supply proof from a different directory or slot.
  function verifyFile(file) {
    try { if (fs.lstatSync(file).isSymbolicLink()) throw registryCorrupt(); }
    catch (error) {
      if (["EACCES", "EPERM"].includes(error.code)) throw registryUnreadable(error);
      if (error.code !== "ENOENT") throw error;
    }
  }
  function read(file) {
    verifyFile(file);
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return undefined;
      if (error instanceof SyntaxError) return null;
      if (["EACCES", "EPERM"].includes(error.code)) throw registryUnreadable(error);
      throw error;
    }
  }
  function saveFile(file, value, fence) {
    writeSession(file, value, () => {
      const verified = fence();
      verifyFile(file);
      return verified;
    });
  }
  function remove(file, fence) {
    fence?.();
    verifyFile(file);
    try { fs.unlinkSync(file); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  // Only a missing index starts empty. A corrupt index cannot prove absence.
  function load() {
    const saved = fixedFile ? undefined : read(registryFile), sessions = new Map();
    if (saved === undefined) return sessions;
    if (saved?.version !== 1 || saved.hostKey !== hostKey || !Array.isArray(saved.sessions)) return null;
    for (const record of saved.sessions) {
      if (!validId(record?.id) || sessions.has(record.id) || !indexableSession(record, record.id, hostKey)) return null;
      sessions.set(record.id, record);
    }
    return sessions;
  }
  function save(records, fence) {
    if (!records.size) return remove(registryFile, fence);
    saveFile(registryFile, { version: 1, hostKey, sessions: [...records.values()] }, fence);
  }
  function remember(records, id, record) {
    if (!indexableSession(record, id, hostKey)) return;
    const indexed = {};
    for (const key of indexedSessionFields) if (record[key] !== undefined) indexed[key] = record[key];
    records.set(id, indexed);
  }

  function hasReceipt(record) {
    const proof = read(receiptFile(record.token));
    return proof?.descriptorId === record.id && proof?.token === record.token && proof.pid === record.pid &&
      proof.hostKey === record.hostKey && proof.workspaceRoot === record.workspaceRoot && Number.isFinite(proof.revokedAt);
  }
  function isRevoked(record) {
    return validId(record.id) && (confirmedRevokedSessions.has(receiptKey(record)) || hasReceipt(record));
  }
  function recordRevocation(record, fence) {
    fence();
    if (hasReceipt(record)) return;
    const { pid, token, id: descriptorId, hostKey, workspaceRoot } = record;
    saveFile(receiptFile(token), { pid, token, descriptorId, hostKey, workspaceRoot, revokedAt: Date.now() }, fence);
  }
  function sweepRevocations(names, receipts, fence) {
    if (!names) {
      // An explicit slot may be usable without permission to list its parent.
      try { names = fs.readdirSync(directory); }
      catch (error) { warnRevocation("list receipts", error); names = []; }
    }
    const confirmations = [];
    for (const [key, confirmation] of confirmedRevokedSessions) {
      const { record } = confirmation;
      if (key !== receiptKey(record) || (!fixedFile && record.hostKey !== hostKey)) continue;
      confirmations.push(confirmation);
      receipts.add(receiptName(record.token));
    }
    const nameKey = fixedFile ? workspaceModule.directoryEntryKey(directory) : name => name;
    const prefixKey = nameKey(receiptPrefix), diskNames = new Map();
    for (const name of receipts) diskNames.set(nameKey(name), name);
    for (const name of names) {
      const key = nameKey(name);
      if (key.startsWith(prefixKey) && /^[0-9a-f]{16}\.json$/.test(key.slice(prefixKey.length))) diskNames.set(key, name);
    }
    if (!diskNames.size) return;

    // Check the committed index and descriptor again before deleting a receipt.
    let indexed;
    try { indexed = load(); }
    catch (error) { warnRevocation("load index", error); return; }
    if (!indexed) return;
    function absent(id, token) {
      if (indexed.get(id)?.token === token) return false;
      const descriptor = read(descriptorFile(id));
      return descriptor === undefined || (validDescriptor(descriptor) && descriptor.token !== token);
    }
    for (const [key, name] of diskNames) {
      const file = path.join(directory, name);
      try {
        const proof = read(file);
        if (!validPid(proof?.pid) || !validToken(proof.token) || !validId(proof.descriptorId) ||
            typeof proof.hostKey !== "string" || !proof.hostKey || (!fixedFile && proof.hostKey !== hostKey) ||
            !absolutePath(proof.workspaceRoot) || !Number.isFinite(proof.revokedAt) || key !== nameKey(receiptName(proof.token)) ||
            !absent(proof.descriptorId, proof.token)) continue;
      } catch (error) { warnRevocation("check receipt", error); continue; }
      fence();
      try { remove(file); }
      catch (error) { warnRevocation("remove receipt", error); }
    }
    for (const { record, forget } of confirmations) {
      try {
        if (read(receiptFile(record.token)) !== undefined || !absent(record.id, record.token)) continue;
      } catch (error) { warnRevocation("confirm removal", error); continue; }
      fence();
      forget();
    }
  }

  function scan(matchesWorkspace) {
    const matches = [], removals = [];
    let indexed, next, names;
    function inspectDescriptor(id) {
      const file = descriptorFile(id), known = indexed?.get(id);
      const unrelated = known && matchesWorkspace(known) === false;
      // Preserve unrelated live owners, including index-only or inaccessible descriptors.
      if (unrelated && ownerExitStatus(known) !== "absent") return next.set(id, known);
      let record;
      try { record = read(file); }
      catch (error) {
        if (!unrelated) throw error;
        return next.set(id, known);
      }
      if (!validDescriptor(record)) {
        const revoked = known && isRevoked(known) ? known : undefined;
        if (!revoked && (!known || ownerExitStatus(known) !== "absent")) throw registryCorrupt();
        removals.push({ file: record === undefined ? undefined : file, unrelated, known, revoked });
        return;
      }
      // Missing host metadata cannot establish that a descriptor belongs to a foreign host.
      if (!known && typeof record.hostKey === "string" && record.hostKey && record.hostKey !== hostKey) return;
      if (record.hostKey !== hostKey || (record.id !== undefined && record.id !== id) ||
          (known && immutableSessionFields.some(key => record[key] !== known[key]))) throw registryCorrupt();
      const revoked = isRevoked(record) ? record : undefined;
      if (revoked || ownerExitStatus(record, known) === "absent") {
        removals.push({ file, unrelated, known, revoked });
        return;
      }
      const matching = matchesWorkspace(record);
      if (matching === undefined) throw registryUnreadable();
      if (matching) matches.push({ record, known });
      // Preserve a live native PID even when the descriptor lost or replaced it.
      remember(next, id, known?.nativePid && !exited(known.nativePid) ? { ...record, nativePid: known.nativePid } : record);
    }

    if (fixedFile) {
      const record = read(fixedFile);
      if (record === null) throw registryCorrupt();
      if (validDescriptor(record)) {
        const exit = ownerExitStatus(record);
        if (isRevoked(record)) removals.push({ file: fixedFile, revoked: record });
        // Other hosts may replace a ready explicit slot only outside startup or drain.
        else if (exit !== "absent" && (record.hostKey === hostKey ||
            ["starting", "draining"].includes(record.state) || exit === "draining")) matches.push({ record });
      }
    } else {
      indexed = load();
      next = new Map();
      try { names = fs.readdirSync(directory); }
      catch (error) { throw registryUnreadable(error); }
      const ids = new Set(indexed?.keys());
      for (const name of names) {
        if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
        const id = name.slice(prefix.length, -5);
        if (validId(id)) ids.add(id);
      }
      for (const id of ids) inspectDescriptor(id);
      if (!indexed && !matches.length) throw registryCorrupt();
    }

    // Repair only after the caller accepts the scan. A readable descriptor alone
    // cannot prove that rebuilding a corrupt index would preserve every owner.
    function commit(fence) {
      if (!fixedFile && !indexed) return;
      const receipts = new Set();
      try {
        for (const { file, unrelated, known, revoked } of removals) {
          try { if (file !== undefined) remove(file, fence); }
          catch (error) {
            if (!unrelated || !permissionConflict(error)) throw error;
            next.set(known.id, known);
            continue;
          }
          if (revoked) receipts.add(receiptName(revoked.token));
        }
        if (next && !isDeepStrictEqual(next, indexed)) save(next, fence);
      } catch (error) {
        if (permissionConflict(error)) for (const { revoked } of removals) {
          if (!revoked) continue;
          try { recordRevocation(revoked, fence); }
          catch (failure) { warnRevocation("save receipt", failure); }
        }
        throw error;
      }
      sweepRevocations(names, receipts, fence);
    }
    return { matches, commit };
  }

  function publish(record, fence, owned = false, descriptorPublished) {
    const file = descriptorFile(record.id);
    if (owned && !sameSession(read(file), record)) return false;
    const records = load();
    if (!records || (!owned && !fixedFile && (records.has(record.id) || read(file) !== undefined))) throw registryCorrupt();
    // Publishing the descriptor first allows recovery if saving the index fails.
    saveFile(file, record, fence);
    descriptorPublished?.();
    if (!fixedFile) {
      remember(records, record.id, record);
      save(records, fence);
    }
    return true;
  }
  function withdraw(confirmed, fence) {
    fence();
    const file = descriptorFile(confirmed.id), record = read(file), records = load();
    if (!records) throw registryCorrupt();
    const indexed = sameSession(records.get(confirmed.id), confirmed);
    if (sameSession(record, confirmed) || (indexed && record !== undefined && !validDescriptor(record))) remove(file, fence);
    else if (record === null) throw registryCorrupt();
    if (indexed) {
      records.delete(confirmed.id);
      save(records, fence);
    }
    if (hasReceipt(confirmed)) {
      remove(receiptFile(confirmed.token), fence);
      confirmedRevokedSessions.get(receiptKey(confirmed))?.forget();
    }
  }
  return { scan, publish, withdraw, recordRevocation, receiptKey };
}

function onExit() {
  for (const { attempt } of confirmedRevokedSessions.values()) {
    try { attempt(); }
    catch (error) { warnRevocation("process exit", error); }
  }
}

function withdrawConfirmedSession(registry, tryLock, fence, record, initialRelease) {
  const key = registry.receiptKey(record);
  if (confirmedRevokedSessions.has(key)) return;
  let held = initialRelease, receiptError;
  function attempt() {
    let release;
    try {
      release = held ?? tryLock();
      if (release) {
        held = release; // The synchronous process-exit cleanup can reenter this attempt.
        registry.withdraw(record, fence);
        forget();
        return true;
      }
    } catch (error) {
      // A token-specific exit receipt is valid even without the shared host lock.
      if (permissionConflict(error) || workspaceModule.sharedConflict(error) ||
          ["EEXIST", "ENOTEMPTY", "session_busy", "session_registry_corrupt"].includes(error.code)) {
        try { registry.recordRevocation(record, fence); receiptError = undefined; }
        catch (failure) { receiptError = failure.code ?? failure.name; }
      }
      throw error;
    } finally { held = undefined; release?.(); }
    registry.recordRevocation(record, fence);
    return false;
  }
  function forget() {
    confirmedRevokedSessions.delete(key);
    if (!confirmedRevokedSessions.size) process.removeListener("exit", onExit);
  }
  function retry(count) {
    if (!confirmedRevokedSessions.has(key)) return;
    let cause;
    try { if (attempt()) return; }
    catch (error) { cause = error; }
    if (count === 8) return warnRevocation("withdraw session", cause ?? { code: "lock busy" }, receiptError);
    setTimeout(function retryWithdrawal() { retry(count + 1); }, Math.min(500, 25 * 2 ** count)).unref();
  }
  if (!confirmedRevokedSessions.size) process.once("exit", onExit);
  confirmedRevokedSessions.set(key, { record, attempt, forget });
  retry(0);
}

async function connectOrStart(options) {
  checkCancelled(options);
  const hostKey = resolveHostKey(options.host);
  const requestedRoot = workspaceModule.resolveWorkspaceRoot(options);
  // Pin the configured spelling so another panel's environment cannot retarget cleanup.
  const storage = { runtimeRoot: resolveManagedRuntimeDir(options),
    sessionFile: options.sessionFile == null ? undefined : path.resolve(options.sessionFile) };
  function resolveConfig(cleanup = false, recheck = false) {
    const resolveIdentity = workspaceIdentityResolver(cleanup ? undefined : options.isDraining);
    const workspace = resolveIdentity(requestedRoot);
    const localization = cleanup ? {} : localizationConfig(options, requestedRoot, workspace, resolveIdentity);
    let location;
    try { location = sessionLocation(storage, workspace, hostKey, resolveIdentity); }
    catch (error) {
      if (recheck && error.code === "workspace_directory_unavailable" &&
          (!error.cause || ["ENOENT", "ENOTDIR"].includes(error.cause.code))) throw sessionStorageDrift(error);
      throw error;
    }
    return { workspace, resolveIdentity, ...localization, location };
  }
  let initial;
  try { initial = resolveConfig(); } // Reject unsafe paths before any mkdir or lock.
  catch (error) {
    const cause = error.code === "workspace_directory_unavailable" && error.cause;
    if (cause?.code && !["ENOENT", "ENOTDIR", "EINVAL", "ENODEV", "ENXIO", "ELOOP", "ENAMETOOLONG"].includes(cause.code)) throw cause;
    throw error;
  }
  const { location } = initial;
  const { directory, lockDirectory } = location;
  let anchoredIds = location.directoryIds;
  function checkAncestors({ existingAncestors }) {
    // The original ancestor must still exist even if mkdir created a closer one.
    if (!existingAncestors.every(workspaceModule.ownsDirectory)) throw sessionStorageDrift();
  }
  function checkedConfig(cleanup = false) {
    if (!cleanup) checkCancelled(options);
    checkAncestors(location);
    let current;
    try { current = resolveConfig(cleanup, true); }
    catch (error) { throw preferSessionStorageDrift(error, () => checkAncestors(location)); }
    checkAncestors(location);
    if (current.location.storageKeys.some((key, index) => key !== location.storageKeys[index]) ||
        anchoredIds.some((id, index) => id !== undefined && id !== current.location.directoryIds[index])) throw sessionStorageDrift();
    return current;
  }
  function sameDirectories(current, expected) {
    checkAncestors(expected.location);
    if (current.location.directoryIds.some((id, index) => id !== expected.location.directoryIds[index])) throw sessionStorageDrift();
  }
  function sameConfig(current, expected) {
    sameDirectories(current, expected);
    checkWorkspaceConfig(current, expected);
    return current.location.directory;
  }
  function checkWorkspaceConfig(current, expected) {
    if (current.workspace.key !== expected.workspace.key || current.localizationKey !== expected.localizationKey) throw identityChanged();
  }
  preflightArtifactLinks(location);
  checkWorkspaceConfig(checkedConfig(), initial);
  try { fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); }
  catch (error) { throw preferSessionStorageDrift(error, checkedConfig); }
  const afterMkdir = checkedConfig();
  checkWorkspaceConfig(afterMkdir, initial);
  anchoredIds = afterMkdir.location.directoryIds;
  function tryLock(cleanup = false) {
    // Recheck the original paths even if the workspace key has not changed.
    const before = checkedConfig(cleanup);
    const verifyParent = () => sameDirectories(checkedConfig(cleanup), before);
    let release;
    try {
      release = workspaceModule.tryMarkerLock(lockDirectory, { beforePromote: verifyParent });
      verifyParent();
      return release;
    } catch (error) {
      release?.();
      throw preferSessionStorageDrift(error, verifyParent);
    }
  }
  const cleanupLock = () => tryLock(true);
  const cleanupFence = () => checkedConfig(true).location.directory;
  const registry = sessionRegistry(location, hostKey);
  const withdraw = (record, release) => withdrawConfirmedSession(registry, cleanupLock, cleanupFence, record, release);

  function inspect(config) {
    const liveKeys = new Map();
    function liveKey(root) {
      if (!absolutePath(root)) return undefined;
      if (!liveKeys.has(root)) {
        let key;
        try { key = config.resolveIdentity(root).key; }
        catch (error) { if (error.code !== "workspace_directory_unavailable") throw error; }
        liveKeys.set(root, key);
      }
      return liveKeys.get(root);
    }
    const matchesWorkspace = record => {
      const key = record.workspaceRoot === undefined && record.id === undefined ? record.workspaceKey : liveKey(record.workspaceRoot);
      return typeof key === "string" ? key === config.workspace.key : undefined;
    };
    const { matches, commit } = registry.scan(matchesWorkspace);
    if (matches.length > 1) throw failure(503, "session_ambiguous", "同一物理工作区存在多个本机服务，未附加或启动新服务。");
    if (!matches.length) return { status: "absent", commit };
    const { record, known } = matches[0];
    if (record.state === "draining" || ownerExitStatus(record, known) === "draining") return { status: "draining", record, commit };
    if (record.state === "starting" && record.hostKey !== hostKey) return { status: "starting", record, commit };
    const mode = config.localizationKey.startsWith("override:") ? "override:" : "default:";
    const root = record.localizationDataRoot;
    const liveLocalizationKey = root === undefined || (mode === "default:" && root === "") ? record.localizationKey : mode + liveKey(root);
    if (validPid(options.host?.pid) && validPid(record.hostPid) && record.hostPid !== options.host.pid) {
      throw failure(503, "session_incompatible", "本机服务绑定到另一个 AE 实例，未附加到现有会话。");
    }
    if (record.hostKey !== hostKey || !matchesWorkspace(record) || typeof record.localizationKey !== "string" ||
        !record.localizationKey.startsWith(mode) || liveLocalizationKey !== config.localizationKey) {
      throw failure(503, "session_incompatible", "本机服务的工作区或汉化数据配置不一致，未附加到现有会话。");
    }
    return { status: record.state === "starting" ? "starting" : "probe", record, known, commit };
  }

  const deadline = Date.now() + SESSION_WAIT_MS;
  let observedReady, lastToken, drainingToken, misses = 0;
  while (Date.now() < deadline) {
    const unlock = await sessionLock(tryLock, options, deadline);
    let record, known, status, reservation, config;
    try {
      config = checkedConfig();
      const fence = () => sameConfig(checkedConfig(), config);
      let commit;
      ({ status, record, known, commit } = inspect(config));
      if (status === "absent" || (status === "probe" && isDeepStrictEqual(observedReady, record))) {
        fence();
        commit(fence);
        if (record) {
          const { baseUrl, healthUrl, token, hostPid } = record;
          const shared = { baseUrl, healthUrl, token, hostPid: hostPid ?? undefined, shared: true };
          if (!options.trackClient && !options.clientId) return { ...shared, close: () => Promise.resolve() };
          const clientId = typeof options.clientId === "string" && options.clientId.trim()
            ? options.clientId.trim() : crypto.randomBytes(12).toString("hex");
          const renew = () => sendSessionControl(baseUrl, token, "/session/attach", { clientId, pid: process.pid });
          // 释放选举锁后再发起网络请求，确认登记成功后才向面板返回共享句柄。
          return Promise.resolve().then(renew).then(() => {
            let detached = false, renewing;
            const heartbeat = setInterval(() => {
              renewing = renew().catch(error => console.warn("面板租约续期失败", error.message));
            }, 10_000);
            heartbeat.unref?.();
            return { ...shared, async close() {
              if (detached) return;
              detached = true;
              clearInterval(heartbeat);
              await renewing;
              await sendSessionControl(baseUrl, token, "/session/detach", { clientId })
                .catch(error => console.warn("注销面板租约失败", error.message));
            } };
          });
        }
        reservation = {
          id: crypto.randomBytes(12).toString("hex"), token: crypto.randomBytes(32).toString("hex"),
          pid: process.pid, hostKey, workspaceRoot: config.workspace.root, workspaceKey: config.workspace.key,
          localizationKey: config.localizationKey, localizationDataRoot: config.localizationDataRoot,
          state: "starting", baseUrl: null, healthUrl: null,
        };
        let published = false;
        try { registry.publish(reservation, fence, false, () => { published = true; }); }
        catch (error) {
          if (published) withdraw(reservation, unlock);
          throw error;
        }
      }
    } finally { unlock(); }
    if (reservation) return startOwner(config, reservation);
    // Network I/O stays outside the host lock. A ready probe must survive the next locked scan.
    if (status === "probe") status = await probeSession(record, options, deadline, known);
    checkCancelled(options);
    observedReady = status === "ready" ? record : undefined;
    if (observedReady) continue;
    if (record.token !== lastToken) { lastToken = record.token; misses = 0; }
    if (status === "draining") drainingToken = record.token;
    if (status === "unresponsive" && record.token !== drainingToken && ++misses >= 3) {
      throw failure(503, "session_unresponsive", "原本机服务暂未响应，未启动替代服务，请稍后重试。");
    }
    if (Date.now() < deadline) await wait(Math.min(100, deadline - Date.now()), options);
  }
  checkCancelled(options);
  if (drainingToken) throw failure(503, "session_draining", "等待本机服务排空超时，请稍后重试。");
  throw sessionBusy();

  async function publishDrain(record) {
    try {
      const release = await sessionLock(cleanupLock, {}, Date.now() + 1000);
      try {
        cleanupFence();
        registry.publish({ ...record, state: "draining", drainingSince: Date.now() }, cleanupFence, true);
      } finally { release(); }
    } catch (error) {
      // Health and the live owner PID still fence this session if publishing the drain fails.
      console.warn("AeLocalizer session drain publication failed", error.message);
    }
  }

  async function startOwner(config, reservation) {
    let runtime, startupStopped = false, record = reservation;
    try {
      runtime = await startRuntime(options, config.workspace.root, config.localizationArgument,
        { token: reservation.token, startupStopped: () => { startupStopped = true; }, hostKey, runtimeRoot: storage.runtimeRoot });
      const { baseUrl, healthUrl, hostPid, nativePid, mediaInstanceId } = runtime;
      record = { ...reservation, state: "ready", baseUrl, healthUrl, hostPid: hostPid ?? null, nativePid, mediaInstanceId };
      const release = await sessionLock(tryLock, options);
      try {
        // An alias or competing owner could have appeared while startup was unlocked.
        const latest = checkedConfig();
        sameConfig(latest, config);
        const current = inspect(latest);
        const fence = () => sameConfig(checkedConfig(), config);
        if (current.record?.token !== record.token || current.status !== "starting") throw identityChanged();
        current.commit(fence);
        if (!registry.publish(record, fence, true)) throw registryCorrupt();
      } catch (error) { runtime.fenceWrites(); throw error; }
      finally { release(); }
    } catch (error) {
      if (runtime) {
        const { confirmed, done } = runtime.beginClose();
        void done.catch(warnClose);
        await confirmed;
      }
      if (runtime || startupStopped) withdraw(record);
      throw error;
    }
    const { beginClose, fenceWrites, nativePid, hasActivePeersOrJobs, setActivityListener, ...instance } = runtime;
    let closing, ownerDetached = false;
    function startForcedClose() {
      if (closing) return closing;
      setActivityListener?.(undefined);
      fenceWrites();
      const shutdown = publishDrain(record).then(beginClose);
      const writes = shutdown.then(exit => exit.writes);
      const done = shutdown.then(async exit => {
        await Promise.all([exit.done, exit.confirmed.then(() => withdraw(record))]);
      });
      closing = boundedClose({ writes, done });
      return closing;
    }
    async function close(closeOpts) {
      if (closing) return closing;
      const force = closeOpts?.force === true;
      const defer = !force && (options.deferCloseWhileActive === true || closeOpts?.deferWhileActive === true);
      if (defer && await hasActivePeersOrJobs()) {
        // 仍有存活的附着面板或正在执行的媒体任务时，暂缓排空，待静默后自动优雅回收。
        if (!ownerDetached) {
          ownerDetached = true;
          let checking = false;
          setActivityListener?.(() => {
            if (closing || checking) return;
            checking = true;
            void hasActivePeersOrJobs().then(active => {
              checking = false;
              if (!active && !closing) void startForcedClose().catch(warnClose);
            }, error => { checking = false; console.warn("检查面板关闭条件失败", error); });
          });
        }
        return;
      }
      return startForcedClose();
    }
    return { ...instance, shared: false, close };
  }
}

module.exports = { start, connectOrStart, resolveHostKey };
