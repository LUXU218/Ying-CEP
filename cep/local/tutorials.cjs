"use strict";

const childProcess = require("child_process");
const https = require("https");
const path = require("path");
const { resolveWorkspaceRoot } = require("./install-paths.cjs");
const douyinOrigin = "https://open.douyin.com";
const douyinVideoPath = /^\/(?:video|share\/video)\/([0-9]+)\/?$/;
const shortLink = /^https:\/\/(?:b23\.tv|v\.douyin\.com)\//;
const bilibiliApi = "https://api.bilibili.com/x/web-interface/";
const pending = new Map();
// WebView2 冷启动和取推荐共用原生预算，父进程另留启动与退出时间。
const nativeFeedTimeout = 12000;
const bilibiliHome = "https://www.bilibili.com/";
const bilibiliHeaders = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Referer: bilibiliHome,
};
let buvid3;
const htmlEntities = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };

// 工作区只保存对原始条目的差异，合并时需要保留这些 URL 作为索引。
const curated = [
  { title: "After Effects 入门课程", topic: "基础", url: "https://www.bilibili.com/video/BV16g411H7AX/" },
  { title: "Adobe AE 教程中文字幕合集", topic: "合成与跟踪", url: "https://www.bilibili.com/video/BV1QR4y1n7pM/" },
  { title: "AE 关键帧曲线与图表编辑", topic: "曲线缓动", url: "https://www.bilibili.com/video/BV1m54y1o7Pa/",
    cover: "https://i2.hdslb.com/bfs/archive/3afac0b09865eef919185b365c16aeff0549b9e9.jpg", duration: 357 },
  { title: "AE 时间重映射与变速卡点", topic: "时间重映射", url: "https://www.bilibili.com/video/BV1ryKtzmEQZ/",
    cover: "https://i0.hdslb.com/bfs/archive/3b79e14d23934ccea85e77c7b539c3bfa255a99c.jpg", duration: 113 },
  { title: "AE 文字动画的四种做法", topic: "文字动效", url: "https://www.bilibili.com/video/BV1VajT6pEhC/",
    cover: "https://i2.hdslb.com/bfs/archive/d4c5f5b05a242658701bc91b8f884cb2d17591f1.jpg", duration: 387 },
  { title: "AE 分割转场制作", topic: "转场", url: "https://www.bilibili.com/video/BV1Vu4m1F7Y4/",
    cover: "https://i0.hdslb.com/bfs/archive/59afaff6f891c831561250ff7e939a91bba73e7a.jpg", duration: 129 },
  { title: "AE Keylight 绿幕抠图", topic: "抠图 抠像", url: "https://www.bilibili.com/video/BV1EG4y1t7Ct/",
    cover: "https://i0.hdslb.com/bfs/archive/effe8552a5276bdb79204d13349c3420b983e02c.jpg", duration: 398 },
  { title: "AE 进阶表达式与 Wiggle", topic: "表达式", url: "https://www.bilibili.com/video/BV1c7GTzMEh5/",
    cover: "https://i0.hdslb.com/bfs/archive/ec3042f0dc5cace6ebbb7954cd9c9362531faccd.png", duration: 75006 },
  { title: "AE 图层与蒙版动画", topic: "图层 蒙版", url: "https://www.bilibili.com/video/BV1XG4y1G7PY/",
    cover: "https://i2.hdslb.com/bfs/archive/8263072311762db881036052046195b90c06e1ae.png", duration: 58519 },
  { title: "认识关键帧曲线", topic: "关键帧", url: "https://www.douyin.com/video/7297211253997489446" },
  { title: "AE 时间重映射与黑帧", topic: "时间重映射", url: "https://www.douyin.com/video/7405470500589194550" },
  { title: "AE 抖动动画与缓动曲线", topic: "曲线缓动", url: "https://www.douyin.com/video/7445616609101663526" },
  { title: "AE 时间重映射与多段变速", topic: "时间重映射", url: "https://www.douyin.com/video/7569789216436129034" },
  { title: "AE 拉镜光圈转场", topic: "转场", url: "https://www.douyin.com/video/7382289023894588682" },
  { title: "AE 立体文字折叠动画", topic: "文字动效", url: "https://www.douyin.com/video/7685580652128849192" },
  { title: "AE 人物抠图与扩散描边", topic: "抠图 抠像", url: "https://www.douyin.com/video/7411430635765517620" },
  { title: "AE 表达式入门与 Wiggle", topic: "表达式", url: "https://www.douyin.com/video/7464429984761924927" },
].map(row => ({ ...parseTutorial(row.url), ...row }));

function webUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (!url.username && !url.password && !url.port && /^https?:$/.test(url.protocol)) return url;
  } catch (error) {
    if (error.name !== "TypeError") throw error;
  }
  return null;
}

function parseTutorial(input) {
  if (typeof input !== "string" || input.length > 4096) return null;
  const match = input.match(/https?:\/\/[^\s<>"，。；]+/i);
  return match && tutorialUrl(webUrl(match[0]));
}

function tutorialUrl(url) {
  if (url?.protocol !== "https:") return null;
  const { hostname, pathname, searchParams } = url;
  const time = Number(searchParams.get("t"));
  const progress = Number.isFinite(time) && time >= 0 ? Math.floor(time) : 0;
  let id = url.origin + pathname, playerParams = null;
  if (/^(?:www\.|m\.)?bilibili\.com$|^b23\.tv$/.test(hostname)) {
    const video = /^\/video\/(BV[a-z0-9]{10}|av\d+)\/?$/i.exec(pathname)?.[1];
    if (video) {
      const part = Number(searchParams.get("p"));
      const suffix = video.slice(2);
      playerParams = /^bv/i.test(video) ? { bvid: "BV" + suffix } : { aid: suffix };
      id = bilibiliHome + "video/" + video + "/";
      if (Number.isSafeInteger(part) && part > 1) {
        id += "?p=" + part;
        playerParams.p = part;
      }
    } else if (pathname.startsWith("/bangumi/")) {
      const episodeId = /^\/bangumi\/play\/ep(\d+)\/?$/.exec(pathname)?.[1];
      if (!episodeId) return null;
      playerParams = { episodeId };
      id = bilibiliHome + "bangumi/play/ep" + episodeId;
    } else if (hostname !== "b23.tv" || !/^\/[a-z0-9]+\/?$/i.test(pathname)) return null;
    return { id, url: id, vendor: "bilibili", playerParams, progress };
  }
  if (!/^(?:www\.|v\.|m\.)?douyin\.com$/.test(hostname)) return null;
  const short = hostname === "v.douyin.com" && /^\/[a-z0-9_-]+\/?$/i.test(pathname);
  if (!short && !/^\/(?:video|note|share\/video)\/\d+\/?$/.test(pathname)) {
    const modal = searchParams.get("modal_id");
    if (hostname !== "www.douyin.com" || !/^\d+$/.test(modal)) return null;
    id = url.origin + "/video/" + modal;
  }
  return { id, url: id, vendor: "douyin", playerParams, progress };
}

function parseTutorialCover(input, vendor) {
  if (typeof input !== "string" || input.length > 4096) return undefined;
  const address = input.trim();
  const cover = webUrl(address.startsWith("//") ? "https:" + address : address);
  const cdn = vendor === "bilibili" ? /\.(?:hdslb\.com|biliimg\.com)$/ :
    /\.(?:douyinpic\.com|douyinstatic\.com|byteimg\.com|bytecdn\.cn)$/;
  if (!cover || !cdn.test(cover.hostname)) return undefined;
  cover.protocol = "https:";
  return cover.href;
}

function tutorialView(item) {
  if (!item.playerParams) return item;
  let watchUrl = item.url;
  const params = new URLSearchParams({ ...item.playerParams, autoplay: "0", danmaku: "0", high_quality: "1" });
  if (item.progress > 0) {
    const source = new URL(item.url);
    source.searchParams.set("t", item.progress);
    watchUrl = source.href;
    params.set("t", item.progress);
  }
  return { ...item, watchUrl, playerUrl: "https://player.bilibili.com/player.html?" + params };
}

function redirectedTutorial(item, location) {
  const target = location && location.length <= 4096 ? webUrl(location, item.url) : null;
  if (item.vendor === "douyin" && target?.origin === "https://www.iesdouyin.com" &&
      /^\/share\/video\/\d+\/?$/.test(target.pathname)) target.hostname = "www.douyin.com";
  const next = tutorialUrl(target);
  if (next?.vendor !== item.vendor) throw new Error("Unsupported tutorial redirect");
  return next;
}

async function resolveTutorial(input, followDouyin = false) {
  const item = parseTutorial(input);
  if (!item || !shortLink.test(item.url) || (item.vendor === "douyin" && !followDouyin)) return item;
  const method = item.vendor === "douyin" ? "GET" : "HEAD";
  const visited = new Set();
  let next = item;
  try {
    do {
      if (visited.size === 3 || visited.has(next.url)) throw new Error("Too many tutorial redirects");
      visited.add(next.url);
      const { location } = await withDeadline(1800, signal => readPage(next.url, { method, signal }, "redirect"));
      next = redirectedTutorial(next, location);
    } while (shortLink.test(next.url));
    return { ...next, progress: next.progress || item.progress };
  } catch (error) {
    console.warn("Tutorial redirect unavailable", error.code || error.name);
    return item;
  }
}

async function withDeadline(ms, run) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try { return await run(controller.signal); }
  finally { clearTimeout(timer); }
}

// CEP 的 URL 对象可能来自 Chromium，Node HTTPS 只接收序列化后的地址。
async function readPage(address, options, format = "json", limit = 1024 * 1024) {
  const signal = options?.signal;
  let timeout, abort;
  try {
    const response = await new Promise((resolve, reject) => {
      const closed = () => reject(new Error("Tutorial connection closed"));
      function receive(response) {
        request.removeListener("close", closed);
        resolve(response);
      }
      const request = options?.method ? https.request(address, options, receive) :
        options ? https.get(address, options, receive) : https.get(address, receive);
      request.once("error", reject).once("close", closed);
      abort = () => reject(new Error("Tutorial request timed out"));
      if (signal) signal.addEventListener("abort", abort, { once: true });
      else timeout = setTimeout(() => request.destroy(new Error("Tutorial request timed out")), 3000);
      if (options?.method) request.end();
    });
    const { statusCode, headers } = response;
    if (format === "redirect" || format === "headers" || statusCode !== 200) {
      if (format === "redirect") response.resume();
      else response.destroy();
      if (statusCode >= 300 && statusCode < 400 && (format === "redirect" || format === "html")) {
        return { location: headers.location };
      }
      if (statusCode !== 200 || format === "redirect") throw new Error("Tutorial HTTP " + statusCode);
      return headers;
    }
    response.setEncoding("utf8");
    let text = "", tail = "", bytes = 0;
    for await (let chunk of response) {
      const size = Buffer.byteLength(chunk);
      if (bytes + size > limit) {
        if (format !== "html") throw new Error("Tutorial response too large");
        chunk = Buffer.from(chunk).toString("utf8", 0, limit - bytes);
      }
      bytes += size;
      if (format !== "html") {
        text += chunk;
        continue;
      }
      // 只扫描新块与上一块末尾，允许 </head> 跨包。
      const region = tail + chunk;
      const end = region.search(/<\/head(?=[\s>])/i);
      if (end >= 0) return { text: text + region.slice(0, end) };
      text += region.slice(0, -6);
      tail = region.slice(-6);
      if (bytes >= limit) break;
    }
    return format === "html" ? { text: text + tail } : JSON.parse(text);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

// 只合并在途的公开请求。每个调用独立计时，最后一个等待者超时才断开连接。
function publicRequest(url, { signal, headers }, format) {
  if (signal.aborted) throw new Error("Tutorial request timed out");
  let active = pending.get(url);
  if (!active) {
    const controller = new AbortController();
    const task = readPage(url, { signal: controller.signal, headers }, format).finally(() => pending.delete(url));
    active = { task, controller, waiting: 0 };
    pending.set(url, active);
  }
  active.waiting++;
  return new Promise((resolve, reject) => {
    function cancel() {
      if (--active.waiting === 0) active.controller.abort();
      reject(new Error("Tutorial request timed out"));
    }
    signal.addEventListener("abort", cancel, { once: true });
    active.task.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

async function bilibiliData(endpoint, signal, headers = bilibiliHeaders) {
  const response = await publicRequest(bilibiliApi + endpoint, { signal, headers });
  if (response?.code !== 0 || !response.data) throw new Error("Bilibili API unavailable");
  return response.data;
}

function decodeMetaAttribute(value) {
  return value.replace(/&(amp|quot|apos|lt|gt|nbsp|#x[\da-f]+|#\d+);/gi, (entity, name) => {
    name = name.toLowerCase();
    if (name[0] !== "#") return htmlEntities[name];
    const hex = name[1] === "x";
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function discoveryText(value) {
  return typeof value === "string" ? decodeMetaAttribute(value.replace(/<\/?[a-z][^>]*>/gi, "")).trim() : "";
}

function discoveryDuration(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== "string" || !/^\d+(?::[0-5]?\d){1,2}$/.test(value)) return 0;
  const seconds = value.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return Number.isSafeInteger(seconds) ? seconds : 0;
}

function curatedDiscovery(platform, query, saved, notice) {
  const rows = new Map();
  for (const item of curated) if (item.vendor === platform) rows.set(item.id, { ...item, curated: true });
  for (const item of saved) if (item.vendor === platform) rows.set(item.id, { ...rows.get(item.id), ...item });
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const items = [];
  for (const row of rows.values()) {
    if (terms.length) {
      const text = [row.title, row.topic, row.author].join(" ").toLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
    }
    items.push(tutorialView(row));
  }
  return { items, source: "curated", hasMore: false, notice };
}

async function nativeRecommendations(index) {
  const cepRoot = path.resolve(__dirname, "..");
  const executable = path.join(cepRoot, "runtime", "tutorial-browser", "AeLocalizerTutorialBrowser.exe");
  const browser = path.join(resolveWorkspaceRoot({ cepRoot }), "tutorial-browser");
  const args = [path.join(browser, "profile"), path.join(browser, "downloads"), "bilibili_rcmd", String(index),
    "--timeout-ms", String(nativeFeedTimeout)];
  const options = { windowsHide: true, timeout: nativeFeedTimeout + 1500, maxBuffer: 128 * 1024, encoding: "utf8" };
  const result = await new Promise((resolve, reject) => {
    childProcess.execFile(executable, args, options, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
  return JSON.parse(result);
}

function bilibiliCards(rows, query = "") {
  if (!Array.isArray(rows) || rows.length > 50) throw new Error("Invalid Bilibili video list");
  const items = new Map();
  for (const row of rows) {
    if (typeof row?.bvid !== "string" || !/^BV[a-zA-Z0-9]{10}$/.test(row.bvid) ||
        (!query && row.goto !== undefined && row.goto !== "av")) continue;
    const title = discoveryText(row.title);
    if (!query && (!title || title.length > 512)) continue;
    const url = bilibiliHome + "video/" + row.bvid + "/";
    const plays = query ? Number(row.play) : row.stat?.view;
    const { playerUrl, watchUrl } = tutorialView({ url, playerParams: { bvid: row.bvid } });
    items.set(url, { id: url, url, title: title || row.bvid, author: discoveryText(query ? row.author : row.owner?.name),
      playCount: Number.isSafeInteger(plays) && plays >= 0 ? plays : 0, duration: discoveryDuration(row.duration),
      cover: parseTutorialCover(row.pic, "bilibili"), vendor: "bilibili", ...(query ? { topic: query } : {}), playerUrl, watchUrl });
  }
  if (!query && !items.size) throw new Error("No playable Bilibili videos");
  return [...items.values()];
}

async function searchVideos(query, page, signal) {
  if (!buvid3 || Date.now() >= buvid3.expires) {
    const headers = await publicRequest(bilibiliHome, { signal, headers: bilibiliHeaders }, "headers");
    const cookies = headers["set-cookie"] || [];
    const token = /^buvid3=[a-z0-9_.-]+(?=;|$)/i;
    const cookie = [].concat(cookies).find(value => token.test(value));
    buvid3 = cookie && { value: cookie.split(";", 1)[0], expires: Date.now() + 15 * 60_000 };
  }
  const endpoint = "search/type?search_type=video&keyword=" + encodeURIComponent(query) + "&page=" + page + "&page_size=12";
  const headers = buvid3 ? { ...bilibiliHeaders, Cookie: buvid3.value } : bilibiliHeaders;
  const data = await bilibiliData(endpoint, signal, headers);
  const items = bilibiliCards(data.result, query);
  const pages = Number(data.numPages);
  const more = Number.isInteger(pages) ? page < pages : data.result.length >= 12;
  return { items, source: "live", hasMore: page < 20 && items.length > 0 && more };
}

async function bilibiliRecommendations(page, index, saved) {
  let notice = "登录 B 站账号可获取个人大数据推荐";
  try {
    const feed = await nativeRecommendations(index);
    if (feed?.status === "personal" && typeof feed.accountKey === "string" && /^[a-f0-9]{64}$/.test(feed.accountKey)) {
      return { items: bilibiliCards(feed.items), source: "personal", accountKey: feed.accountKey, hasMore: page < 20 };
    }
    if (feed?.status !== "guest") throw new Error("Invalid browser response");
  } catch (error) {
    // 原生进程的异常消息可含配置路径，只记录错误类型。
    console.warn("Bilibili account feed unavailable", error.code || error.name);
    notice = "个人推荐暂不可用。" + notice;
  }
  return withDeadline(4500, async signal => {
    const feeds = [
      ["recommended", "item", "wbi/index/top/feed/rcmd?feed_version=V8&fresh_type=3&ps=12&fresh_idx=" + index + "&fresh_idx_1h=" + index],
      ["popular", "list", "popular?ps=12&pn=" + index],
    ];
    for (const [source, key, endpoint] of feeds) {
      try {
        const data = await bilibiliData(endpoint, signal);
        return { items: bilibiliCards(data[key]), source, accountKey: "guest", hasMore: page < 20 && !data.no_more,
          notice: source === "popular" ? "首页暂不可用，已显示热门视频。" + notice : notice };
      } catch (error) {
        console.warn("Bilibili " + source + " unavailable", error.code || error.name);
        if (signal.aborted) break;
      }
    }
    return { ...curatedDiscovery("bilibili", "", saved, "B 站推荐暂不可用，已显示本地精选。" + notice), accountKey: "guest" };
  });
}

async function discoverTutorials({ platform, query = "", page = 1, refresh = 0, catalog = false }, { saved = [] } = {}) {
  if (typeof query === "string") query = query.trim();
  if (!["bilibili", "douyin"].includes(platform) || typeof query !== "string" ||
      query.length > 160 || [...query].length > 80 || /[\ud800-\udfff]/u.test(query) ||
      !Number.isInteger(page) || page < 1 || page > 20 || !Number.isInteger(refresh) || refresh < 0 || refresh > 999979) {
    throw Object.assign(new Error("请选择视频平台，输入最多 80 字的关键词和 1 到 20 的页码。"),
      { status: 400, code: "tutorial_discovery_invalid" });
  }
  if (platform === "douyin") {
    const home = "https://www.douyin.com/";
    if (!query && catalog !== true) return { items: [], source: "douyin", hasMore: false, browseUrl: home };
    const local = curatedDiscovery(platform, query, saved, query ? "以下为本地精选和已添加的视频。" : "本地精选和已添加的视频。");
    return { ...local, browseUrl: query ? home + "search/" + encodeURIComponent(query) : home };
  }
  if (!query) return bilibiliRecommendations(page, refresh + page, saved);
  try {
    return await withDeadline(4500, signal => searchVideos(query, page, signal));
  } catch (error) {
    console.warn("Bilibili search unavailable", error.code || error.name);
    return curatedDiscovery(platform, query, saved, "B 站搜索暂不可用，已显示精选视频。");
  }
}

function readOpenGraph(html) {
  const result = {};
  const tags = /<!--[\s\S]*?(?:-->|$)|<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)|<meta\s((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
  for (const [, attributes] of html.matchAll(tags)) {
    if (!attributes) continue;
    const meta = new Map();
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(
      /(?:^|\s)([^\s=/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/g
    )) {
      meta.set(name.toLowerCase(), doubleQuoted ?? singleQuoted ?? unquoted);
    }
    const property = (meta.get("property") || meta.get("name"))?.toLowerCase();
    const content = meta.get("content");
    if (!content) continue;
    if (property === "og:image" && !result.cover) {
      const cover = parseTutorialCover(decodeMetaAttribute(content), "douyin");
      if (cover) result.cover = cover;
    }
    if (property === "og:title" && !result.title) {
      const title = decodeMetaAttribute(content).trim().slice(0, 100);
      if (title) result.title = title;
    }
    if (result.cover && result.title) break;
  }
  return result;
}

async function fetchTutorialMetadata(item) {
  const source = parseTutorial(item?.url);
  if (!source || source.vendor !== item.vendor) return {};
  try {
    return await withDeadline(2500, async signal => {
      if (source.vendor === "bilibili") {
        const { bvid, aid } = source.playerParams || {};
        if (!bvid && !aid) return {};
        const { pic, title, duration } = await bilibiliData(bvid ? "view?bvid=" + bvid : "view?aid=" + aid, signal);
        const result = {};
        const cover = parseTutorialCover(pic, "bilibili");
        if (cover) result.cover = cover;
        if (typeof title === "string" && title.trim()) result.title = title.trim().slice(0, 100);
        if (Number.isSafeInteger(duration) && duration > 0) result.duration = duration;
        return result;
      }
      const visited = new Set();
      let next = source;
      while (visited.size < 4 && !visited.has(next.url)) {
        visited.add(next.url);
        const { text, location } = await publicRequest(next.url, { signal }, "html");
        if (text !== undefined) return readOpenGraph(text);
        next = redirectedTutorial(next, location);
      }
      throw new Error("Too many tutorial redirects");
    });
  } catch (error) {
    console.warn("Tutorial metadata unavailable", error.code || error.name);
    return {};
  }
}

async function resolveDouyinPlayer(input) {
  const item = await resolveTutorial(input, true);
  const videoId = item?.vendor === "douyin" && douyinVideoPath.exec(new URL(item.url).pathname)?.[1];
  if (!videoId) return { status: "unavailable" };
  try {
    const endpoint = douyinOrigin + "/api/douyin/v1/video/get_iframe_by_video?video_id=" + videoId;
    const response = await readPage(endpoint, undefined, "json", 32 * 1024);
    if (response?.err_no === 28003004) return { status: "not_public" };
    const html = response?.err_no === 0 && response.data?.iframe_code;
    const tag = typeof html === "string" && /^\s*(<iframe\s[^>]*>)\s*<\/iframe>\s*$/i.exec(html)?.[1];
    const src = tag && /\s+src\s*=\s*(["'])([^"']+)\1/i.exec(tag)?.[2];
    const player = src && webUrl(src.replace(/&amp;/gi, "&"));
    if (player?.origin === douyinOrigin && player.pathname === "/player/video") {
      const ids = player.searchParams.getAll("vid");
      if (ids.length === 1 && ids[0] === videoId) {
        player.searchParams.set("autoplay", "0");
        return { status: "available", playerUrl: player.href };
      }
    }
  } catch (error) {
    console.warn("Douyin player unavailable", error.code || error.name);
  }
  return { status: "unavailable" };
}

module.exports = { curated, discoverTutorials, parseTutorial, parseTutorialCover, resolveTutorial,
  fetchTutorialMetadata, resolveDouyinPlayer, tutorialView };
