"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const https = require("node:https");
const { Readable } = require("node:stream");
const test = require("node:test");
const { discoverTutorials, fetchTutorialMetadata, parseTutorial, resolveDouyinPlayer, tutorialView } = require("./tutorials.cjs");

test("抖音精选显示本地视频与收藏，保留原站入口并支持本地筛选", async () => {
  const saved = [{ id: "dy-user", vendor: "douyin", title: "手绘光效测试", url: "https://www.douyin.com/video/7297211253997489446" }];
  const result = await discoverTutorials({ platform: "douyin", catalog: true }, { saved });
  assert.equal(result.source, "curated");
  assert.equal(result.browseUrl, "https://www.douyin.com/");
  assert.ok(result.items.length > 1 && result.items.every(item => item.vendor === "douyin"));
  assert.ok(result.items.some(item => item.id === "dy-user"));
  const matches = await discoverTutorials({ platform: "douyin", catalog: true, query: "手绘光效测试" }, { saved });
  assert.deepEqual(matches.items.map(item => item.id), ["dy-user"]);
});

const videoId = "7297211253997489446";
const original = `https://www.douyin.com/video/${videoId}`;
const player = `https://open.douyin.com/player/video?vid=${videoId}&autoplay=0`;

function fakeResponse(callback, data, { status = 200, headers = {}, html = false } = {}) {
  const request = new EventEmitter();
  request.destroy = () => request.emit("close");
  queueMicrotask(() => {
    const response = Readable.from([html ? data : JSON.stringify(data) ?? ""]);
    response.statusCode = status;
    response.headers = headers;
    response.once("end", () => queueMicrotask(() => request.emit("close")));
    callback(response);
  });
  return request;
}

function fakeIframeApi(ctx, data) {
  return ctx.mock.method(https, "get", (address, callback) => {
    assert.equal(typeof address, "string");
    const url = new URL(address);
    assert.equal(url.origin, "https://open.douyin.com");
    assert.equal(url.pathname, "/api/douyin/v1/video/get_iframe_by_video");
    assert.equal(url.searchParams.get("video_id"), videoId);
    return fakeResponse(callback, data);
  });
}

test("Douyin public embed uses the official URL for the saved video ID", async ctx => {
  fakeIframeApi(ctx, { err_no: 0, data: { iframe_code: `<iframe src="${player.replace("&", "&amp;")}"></iframe>` } });
  assert.deepEqual(await resolveDouyinPlayer(original), { status: "available", playerUrl: player });
});

test("Douyin rejects a different video or player host and respects a nonpublic response", async ctx => {
  const responses = [
    { err_no: 0, data: { iframe_code: '<iframe src="https://open.douyin.com/player/video?vid=2"></iframe>' } },
    { err_no: 0, data: { iframe_code: `<iframe src="https://example.test/player/video?vid=${videoId}"></iframe>` } },
    { err_no: 28003004 }
  ];
  ctx.mock.method(https, "get", (_url, callback) => fakeResponse(callback, responses.shift()));
  assert.deepEqual(await resolveDouyinPlayer(original), { status: "unavailable" });
  assert.deepEqual(await resolveDouyinPlayer(original), { status: "unavailable" });
  assert.deepEqual(await resolveDouyinPlayer(original), { status: "not_public" });
});

test("Douyin short links follow an official share redirect and fall back if the service is offline", async ctx => {
  const get = ctx.mock.method(https, "get", (_url, _callback) => {
    const request = new EventEmitter();
    request.destroy = () => request.emit("close");
    queueMicrotask(() => { request.emit("error", new Error("offline")); request.emit("close"); });
    return request;
  });
  ctx.mock.method(https, "request", (url, { method }, callback) => {
    assert.equal(url, "https://v.douyin.com/ShareLink/");
    assert.equal(method, "GET");
    const request = new EventEmitter();
    request.end = () => callback({ statusCode: 302, headers: { location: `https://www.iesdouyin.com/share/video/${videoId}/` },
      resume() {} });
    return request;
  });
  assert.deepEqual(await resolveDouyinPlayer("https://v.douyin.com/ShareLink/"), { status: "unavailable" });
  assert.equal(new URL(get.mock.calls[0].arguments[0]).searchParams.get("video_id"), videoId);
});

test("Bilibili metadata reads the BV and av view endpoints, with a validated cover and duration", async t => {
  const cover = "https://i0.hdslb.com/bfs/archive/lesson.jpg";
  const title = "合成入门".repeat(30);
  const get = t.mock.method(https, "get", (_url, _options, callback) => fakeResponse(callback, {
    code: 0, data: { pic: cover.replace("https:", "http:"), title, duration: 1840 },
  }));
  const metadata = { cover, title: title.slice(0, 100), duration: 1840 };
  assert.deepEqual(await fetchTutorialMetadata(parseTutorial("https://www.bilibili.com/video/BV16g411H7AX/?p=2")), metadata);
  assert.deepEqual(await fetchTutorialMetadata(parseTutorial("https://www.bilibili.com/video/av123/")), metadata);
  assert.deepEqual(get.mock.calls.map(({ arguments: [address] }) => address), [
    "https://api.bilibili.com/x/web-interface/view?bvid=BV16g411H7AX",
    "https://api.bilibili.com/x/web-interface/view?aid=123",
  ]);
});

test("Bilibili metadata drops invalid cover hosts and nonpositive or noninteger durations", async t => {
  const data = [
    { pic: "https://i0.hdslb.com.example.invalid/cover.jpg", duration: 18 },
    { pic: "https://i0.hdslb.com@outside.invalid/cover.jpg", duration: 0 },
    { pic: "https://outside.invalid/cover.jpg", duration: 12.5 },
  ];
  t.mock.method(https, "get", (_url, _options, callback) => fakeResponse(callback, { code: 0, data: data.shift() }));
  const item = parseTutorial("https://www.bilibili.com/video/BV16g411H7AX/");
  assert.deepEqual(await fetchTutorialMetadata(item), { duration: 18 });
  assert.deepEqual(await fetchTutorialMetadata(item), {});
  assert.deepEqual(await fetchTutorialMetadata(item), {});
});

test("metadata aborts the HTTPS request at 2500 ms and returns an empty result", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  t.mock.method(https, "get", (_url, options) => {
    signal = options.signal;
    const request = new EventEmitter();
    signal.addEventListener("abort", () => request.emit("error", new Error("aborted")));
    return request;
  });
  const metadata = fetchTutorialMetadata(parseTutorial("https://www.bilibili.com/video/av123/"));
  t.mock.timers.tick(2499);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.deepEqual(await metadata, {});
});

test("Douyin metadata follows an approved share redirect and reads Open Graph attributes", async t => {
  const share = "https://v.douyin.com/ShareLink/";
  const landing = "https://www.douyin.com/share/video/" + videoId + "/";
  const html = "<head><!-- <meta property='og:title' content='comment'> -->" +
    "<script>const x = '<meta property=\"og:title\" content=\"script\">';</script>" +
    "<meta property='og:image' content='https://outside.invalid/cover.jpg'>" +
    "<META CONTENT='//p3.douyinpic.com/cover.jpg?x=1&amp;y=2' PROPERTY=og:image>" +
    "<meta content='曲线 &amp; 缓动 &#x1F3AC;' property='og:title'></head>";
  const get = t.mock.method(https, "get", (url, _options, callback) => url === share
    ? fakeResponse(callback, undefined, { status: 302, headers: { location: landing } })
    : fakeResponse(callback, html, { html: true }));
  assert.deepEqual(await fetchTutorialMetadata(parseTutorial(share)), {
    cover: "https://p3.douyinpic.com/cover.jpg?x=1&y=2", title: "曲线 & 缓动 🎬",
  });
  assert.deepEqual(get.mock.calls.map(({ arguments: [address] }) => address), [share, landing]);
});

test("metadata ignores off-platform redirects and unapproved Douyin covers", async t => {
  const addresses = [original, "https://www.bilibili.com/video/av123/", original];
  const results = [
    { options: { status: 302, headers: { location: "https://outside.invalid/video/1" } } },
    { options: { status: 302, headers: { location: "https://api.bilibili.com/anything-else" } } },
    { data: "<meta property='og:image' content='https://i0.hdslb.com/cover.jpg'>", options: { html: true } },
  ];
  const get = t.mock.method(https, "get", (_url, _options, callback) => {
    const { data, options } = results.shift();
    return fakeResponse(callback, data, options);
  });
  for (const url of addresses) assert.deepEqual(await fetchTutorialMetadata(parseTutorial(url)), {});
  assert.deepEqual(get.mock.calls.map(({ arguments: [address] }) => new URL(address).origin), [
    "https://www.douyin.com", "https://api.bilibili.com", "https://www.douyin.com",
  ]);
});

test("Bilibili tutorial views retain the official watch page, part and progress and request HD embeds", () => {
  const item = tutorialView(parseTutorial("https://m.bilibili.com/video/BV16g411H7AX/?p=2&t=12&tracking=1"));
  assert.equal(item.watchUrl, "https://www.bilibili.com/video/BV16g411H7AX/?p=2&t=12");
  const player = new URL(item.playerUrl);
  assert.deepEqual(Object.fromEntries(player.searchParams), {
    bvid: "BV16g411H7AX", p: "2", autoplay: "0", danmaku: "0", high_quality: "1", t: "12",
  });
});

test("Bilibili discovery uses the official search, caches buvid3, and normalizes live cards", async t => {
  const get = t.mock.method(https, "get", (address, { headers }, callback) => {
    const url = new URL(address);
    assert.match(headers["User-Agent"], /Mozilla\/5\.0/);
    assert.equal(headers.Referer, "https://www.bilibili.com/");
    if (url.href === "https://www.bilibili.com/") {
      return fakeResponse(callback, "", { headers: { "set-cookie": ["other=1", "buvid3=ID123-ABinfoc; Path=/"] } });
    }
    assert.equal(url.origin, "https://api.bilibili.com");
    assert.equal(url.pathname, "/x/web-interface/search/type");
    assert.equal(headers.Cookie, "buvid3=ID123-ABinfoc");
    assert.equal(url.searchParams.get("search_type"), "video");
    assert.equal(url.searchParams.get("page_size"), "12");
    return fakeResponse(callback, { code: 0, data: { numPages: 3, result: [
      { bvid: "BV16g411H7AX", title: '<em class="keyword">曲线</em> &amp; &quot;缓动&quot; &#39;图&#39; &lt;AE&gt;',
        author: "作者", play: "123", duration: "12:34", pic: "//i0.hdslb.com/bfs/archive/lesson.jpg" },
      { bvid: "BV1QR4y1n7pM", title: "时间", duration: "1:02:03", pic: "//i0.hdslb.com.example.test/wrong.jpg" },
      null, { bvid: "https://outside.test/" },
    ] } });
  });
  const result = await discoverTutorials({ platform: "bilibili", query: " 曲线 & 动画 ", page: 2 });
  const id = "https://www.bilibili.com/video/BV16g411H7AX/";
  assert.deepEqual(result.items[0], { id, url: id, title: '曲线 & "缓动" \'图\' <AE>', author: "作者",
    playCount: 123, duration: 754, cover: "https://i0.hdslb.com/bfs/archive/lesson.jpg", vendor: "bilibili",
    topic: "曲线 & 动画", watchUrl: id,
    playerUrl: "https://player.bilibili.com/player.html?bvid=BV16g411H7AX&autoplay=0&danmaku=0&high_quality=1" });
  assert.equal(result.items.length, 2);
  assert.equal(result.items[1].duration, 3723);
  assert.equal(result.items[1].cover, undefined);
  assert.equal(result.source, "live");
  assert.equal(result.hasMore, true);
  assert.equal((await discoverTutorials({ platform: "bilibili", query: "海洋 音乐", page: 3 })).hasMore, false);
  assert.equal(get.mock.callCount(), 3);
  assert.deepEqual(get.mock.calls.slice(1).map(call => [...new URL(call.arguments[0]).searchParams.entries()].slice(1, 3)), [
    [["keyword", "曲线 & 动画"], ["page", "2"]], [["keyword", "海洋 音乐"], ["page", "3"]],
  ]);
});

test("Bilibili discovery aborts at 4500 ms and filters curated cards on timeout or rate limiting", async t => {
  fakeBrowser(t, { status: "guest" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const get = t.mock.method(https, "get", (_address, options) => {
    signal = options.signal;
    return new EventEmitter();
  });
  const search = discoverTutorials({ platform: "bilibili", query: " AE 抠图 " });
  t.mock.timers.tick(4499);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  const fallback = await search;
  assert.equal(fallback.source, "curated");
  assert.deepEqual(fallback.items.map(item => item.url), ["https://www.bilibili.com/video/BV1EG4y1t7Ct/"]);
  assert.equal(fallback.hasMore, false);
  assert.match(fallback.notice, /精选/);
  get.mock.mockImplementation((_address, _options, callback) => fakeResponse(callback, { code: -412 }, { status: 412 }));
  const unfiltered = await discoverTutorials({ platform: "bilibili" });
  assert.equal(unfiltered.source, "curated");
  assert.ok(unfiltered.items.length >= 8);
  assert.ok(unfiltered.items.every(item => item.vendor === "bilibili" && item.watchUrl === item.url &&
    new URL(item.playerUrl).searchParams.get("high_quality") === "1"));
});

test("Douyin discovery combines and filters curated and saved cards without contacting the platform", async t => {
  const get = t.mock.method(https, "get", () => assert.fail("unexpected network request"));
  const personal = { ...parseTutorial("https://www.douyin.com/video/123"), title: "个人表达式练习", favorite: true };
  const customized = { ...parseTutorial("https://www.douyin.com/video/7464429984761924927"), title: "收藏的表达式", favorite: true };
  const result = await discoverTutorials({ platform: "douyin", query: "表达式" }, { saved: [personal, customized] });
  assert.deepEqual(result.items.map(item => [item.id, item.title, item.favorite]),
    [[customized.id, customized.title, true], [personal.id, personal.title, true]]);
  assert.equal(result.source, "curated");
  assert.equal(result.hasMore, false);
  assert.match(result.notice, /精选/);
  for (const query of ["曲线", "时间重映射", "转场", "文字动效", "抠图"]) {
    assert.ok((await discoverTutorials({ platform: "douyin", query })).items.length > 0, query);
  }
  for (const fields of [{ platform: "other" }, { query: 1 }, { query: "影".repeat(81) },
    { page: 0 }, { page: 21 }, { page: 1.2 }, { page: "2" }]) {
    await assert.rejects(discoverTutorials({ platform: "douyin", ...fields }), { status: 400, code: "tutorial_discovery_invalid" });
  }
  assert.equal(get.mock.callCount(), 0);
});

function fakeBrowser(t, ...results) {
  return t.mock.method(childProcess, "execFile", (_executable, _args, _options, done) => {
    const result = results.shift();
    if (result instanceof Error) done(result);
    else done(null, typeof result === "string" ? result : JSON.stringify(result));
  });
}

const sessionA = "a".repeat(64), sessionB = "b".repeat(64);
const recommendation = {
  bvid: "BV15LCLz8E9i", title: "海洋 &amp; 星空", owner: { name: "作者" }, stat: { view: 10509 },
  duration: 120, pic: "//i1.hdslb.com/bfs/archive/ocean.jpg", uri: "https://outside.invalid/video",
};

test("Bilibili account feed uses only the native profile, paginates and refreshes with a new index", async t => {
  const native = fakeBrowser(t,
    { status: "personal", accountKey: sessionA, items: [null, { bvid: "../other" }, { ...recommendation, goto: "live" },
      recommendation, recommendation, { bvid: "BV1QR4y1n7pM", title: "" }] },
    { status: "personal", accountKey: sessionA, items: [{ ...recommendation, bvid: "BV1QR4y1n7pM", pic: "//i0.hdslb.com.invalid/p.jpg" }] },
    { status: "personal", accountKey: sessionB, items: [{ ...recommendation, bvid: "BV16g411H7AX" }] },
    { status: "personal", accountKey: sessionA, items: [recommendation] });
  const get = t.mock.method(https, "get", () => assert.fail("account requests stay in the native process"));
  const first = await discoverTutorials({ platform: "bilibili", query: "  ", cookie: "ignored", url: "https://outside.invalid/" });
  assert.equal(first.source, "personal");
  assert.equal(first.accountKey, sessionA);
  assert.equal(first.hasMore, true);
  const url = "https://www.bilibili.com/video/BV15LCLz8E9i/";
  assert.deepEqual(first.items, [{ id: url, url, title: "海洋 & 星空", author: "作者", playCount: 10509,
    duration: 120, cover: "https://i1.hdslb.com/bfs/archive/ocean.jpg", vendor: "bilibili", watchUrl: url,
    playerUrl: "https://player.bilibili.com/player.html?bvid=BV15LCLz8E9i&autoplay=0&danmaku=0&high_quality=1" }]);
  const next = await discoverTutorials({ platform: "bilibili", page: 2 });
  assert.equal(next.items[0].cover, undefined);
  assert.notEqual(next.items[0].id, first.items[0].id);
  const refreshed = await discoverTutorials({ platform: "bilibili", refresh: 2 });
  assert.equal(refreshed.accountKey, sessionB);
  assert.equal(refreshed.items[0].url, "https://www.bilibili.com/video/BV16g411H7AX/");
  assert.equal((await discoverTutorials({ platform: "bilibili", refresh: 2, page: 20 })).hasMore, false);
  assert.deepEqual(native.mock.calls.map(({ arguments: [exe, args, options] }) => {
    assert.match(exe, /[\\/]runtime[\\/]tutorial-browser[\\/]AeLocalizerTutorialBrowser\.exe$/);
    assert.match(args[0], /[\\/]tutorial-browser[\\/]profile$/);
    assert.match(args[1], /[\\/]tutorial-browser[\\/]downloads$/);
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 13500);
    assert.equal(options.timeout - Number(args[5]), 1500);
    assert.equal(options.maxBuffer, 128 * 1024);
    return args.slice(2);
  }), [1, 2, 3, 22].map(index => ["bilibili_rcmd", String(index), "--timeout-ms", "12000"]));
  assert.equal(get.mock.callCount(), 0);
});

test("guest, unavailable browser and invalid native responses fall back to anonymous homepage recommendations", async t => {
  const native = fakeBrowser(t, { status: "guest" }, new Error("unavailable"), "<html>",
    { status: "personal", accountKey: sessionA, items: [{ bvid: "bad" }] }, { status: "personal", accountKey: sessionA, items: Array(51).fill(recommendation) });
  const get = t.mock.method(https, "get", (_address, _options, callback) => fakeResponse(callback, {
    code: 0, data: { item: [{ ...recommendation, goto: "ad", bvid: "BV16g411H7AX" }, { ...recommendation, goto: "av" }] },
  }));
  for (let refresh = 0; refresh < 5; ++refresh) {
    const result = await discoverTutorials({ platform: "bilibili", refresh, page: 2 });
    assert.equal(result.source, "recommended");
    assert.equal(result.accountKey, "guest");
    assert.equal(result.hasMore, true);
    assert.match(result.notice, /登录 B 站账号可获取个人大数据推荐/);
    assert.deepEqual(result.items.map(item => item.title), ["海洋 & 星空"]);
    const [address, { headers }] = get.mock.calls[refresh].arguments;
    const url = new URL(address);
    assert.equal(url.origin + url.pathname, "https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd");
    assert.equal(url.searchParams.get("keyword"), null);
    assert.equal(url.searchParams.get("fresh_idx"), String(2 + refresh));
    assert.equal(url.searchParams.get("fresh_idx_1h"), String(2 + refresh));
    assert.equal(headers.Cookie, undefined);
  }
  assert.equal(native.mock.callCount(), 5);
  assert.equal(get.mock.callCount(), 5);
});

test("a rejected homepage falls back to popular videos without following redirects or sending account data", async t => {
  fakeBrowser(t, { status: "guest" });
  const get = t.mock.method(https, "get", (address, _options, callback) => address.includes("/popular?")
    ? fakeResponse(callback, { code: 0, data: { list: [recommendation], no_more: true } })
    : fakeResponse(callback, "", { status: 302, headers: { location: "https://outside.invalid/" } }));
  const result = await discoverTutorials({ platform: "bilibili", page: 2 });
  assert.equal(result.source, "popular");
  assert.equal(result.hasMore, false);
  assert.match(result.notice, /热门/);
  assert.equal(get.mock.callCount(), 2);
  assert.equal(get.mock.calls[1].arguments[0], "https://api.bilibili.com/x/web-interface/popular?ps=12&pn=2");
  assert.ok(get.mock.calls.every(call => !call.arguments[1].headers.Cookie));
});

test("Douyin opens official recommendations or an encoded site search without inventing a feed", async t => {
  const native = fakeBrowser(t);
  const get = t.mock.method(https, "get", () => assert.fail("unexpected request"));
  const home = await discoverTutorials({ platform: "douyin", query: " " }, { saved: [parseTutorial(original)] });
  assert.deepEqual(home, { source: "douyin", browseUrl: "https://www.douyin.com/", items: [], hasMore: false });
  const query = "星空 / ?x=猫#夜";
  const search = await discoverTutorials({ platform: "douyin", query });
  assert.equal(search.browseUrl, "https://www.douyin.com/search/" + encodeURIComponent(query));
  assert.deepEqual(search.items, []);
  for (const refresh of [-1, 1.5, "2", 999980]) {
    await assert.rejects(discoverTutorials({ platform: "bilibili", refresh }), { status: 400, code: "tutorial_discovery_invalid" });
  }
  assert.equal(native.mock.callCount(), 0);
  assert.equal(get.mock.callCount(), 0);
});

test("direct share links preserve video identity across sites and reject lookalikes", () => {
  assert.equal(parseTutorial("分享 https://www.douyin.com/?modal_id=" + videoId + "&share=1 复制").url, original);
  assert.equal(parseTutorial("分享 https://v.douyin.com/ABC-123/").url, "https://v.douyin.com/ABC-123/");
  assert.equal(parseTutorial("分享 https://b23.tv/abc123").url, "https://b23.tv/abc123");
  assert.equal(parseTutorial("https://www.douyin.com.attacker.test/video/123"), null);
  assert.equal(parseTutorial("https://www.bilibili.com@outside.invalid/video/BV16g411H7AX/"), null);
});

test("推荐响应拒绝非摘要账号字段，不透传原生登录数据", async t => {
  fakeBrowser(t, { status: "personal", accountKey: "DedeUserID=123", items: [recommendation] },
    { status: "personal", accountKey: sessionB, cookie: "SESSDATA=secret", items: [recommendation] });
  const get = t.mock.method(https, "get", (_url, _options, callback) => fakeResponse(callback,
    { code: 0, data: { item: [recommendation] } }));
  const invalid = await discoverTutorials({ platform: "bilibili" });
  assert.equal(invalid.accountKey, "guest");
  assert.equal(invalid.source, "recommended");
  const valid = await discoverTutorials({ platform: "bilibili" });
  assert.equal(valid.accountKey, sessionB);
  assert.doesNotMatch(JSON.stringify([invalid, valid]), /DedeUserID|SESSDATA|secret/);
  assert.equal(get.mock.callCount(), 1);
});

test("同一视频的分集共享在途元数据请求，失败后可重新获取", async t => {
  const get = t.mock.method(https, "get", (_url, _options, callback) => fakeResponse(callback, {}, { status: 503 }));
  const items = ["", "?p=2"].map(part => parseTutorial("https://www.bilibili.com/video/av22/" + part));
  assert.deepEqual(await Promise.all(items.map(fetchTutorialMetadata)), [{}, {}]);
  assert.equal(get.mock.callCount(), 1);
  get.mock.mockImplementation((_url, _options, callback) => fakeResponse(callback, { code: 0, data: { duration: 8 } }));
  assert.deepEqual(await fetchTutorialMetadata(items[1]), { duration: 8 });
  assert.equal(get.mock.callCount(), 2);
});

test("并发搜索只取一次匿名 Cookie，分页独立且空页停止加载", async t => {
  const now = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => now);
  const get = t.mock.method(https, "get", (url, { headers }, callback) => {
    if (url === "https://www.bilibili.com/") {
      return fakeResponse(callback, "", { headers: { "set-cookie": ["SESSDATA=private", "buvid3=device; Path=/"] } });
    }
    assert.equal(headers.Cookie, "buvid3=device");
    const result = new URL(url).searchParams.get("page") === "1" ? [recommendation] : [];
    return fakeResponse(callback, { code: 0, data: { result, numPages: 5 } });
  });
  const pages = await Promise.all([1, 1, 2].map(page => discoverTutorials({ platform: "bilibili", query: "曲线", page })));
  assert.equal(get.mock.callCount(), 3);
  assert.deepEqual(pages.map(page => [page.source, page.hasMore]), [["live", true], ["live", true], ["live", false]]);
});

test("抖音页头结束标签跨块时忽略正文伪造的封面", async t => {
  t.mock.method(https, "get", (_url, _options, callback) => {
    const response = Readable.from(["<meta property='og:title' content='标题'></h", "ea", "d>",
      "<meta property='og:image' content='https://a.douyinpic.com/fake.jpg'>"]);
    response.statusCode = 200;
    queueMicrotask(() => callback(response));
    return new EventEmitter();
  });
  assert.deepEqual(await fetchTutorialMetadata(parseTutorial(original)), { title: "标题" });
});

test("短链提前断开时仍能保存原链接，循环跳转只请求一次", async t => {
  const { resolveTutorial } = require("./tutorials.cjs");
  const short = "https://b23.tv/abcd";
  const request = t.mock.method(https, "request", (_url, _options, callback) => {
    const connection = new EventEmitter();
    connection.end = () => connection.emit("close");
    return connection;
  });
  assert.equal((await resolveTutorial(short)).url, short);
  request.mock.mockImplementation((_url, _options, callback) => Object.assign(new EventEmitter(), {
    end: () => callback({ statusCode: 302, headers: { location: short }, resume() {} }),
  }));
  assert.equal((await resolveTutorial(short)).url, short);
  assert.equal(request.mock.callCount(), 2);
});

test("短链跳转复用在途请求时，各自的元数据超时仍然独立", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const short = "https://v.douyin.com/Example/";
  const callbacks = new Map();
  const get = t.mock.method(https, "get", (url, _options, done) => {
    callbacks.set(url, done);
    return new EventEmitter();
  });
  const done = t.mock.fn();
  const earlier = fetchTutorialMetadata(parseTutorial(short)).then(done);
  t.mock.timers.tick(2000);
  const later = fetchTutorialMetadata(parseTutorial(original));
  fakeResponse(callbacks.get(short), "", { status: 302, headers: { location: original } });
  await new Promise(setImmediate);
  t.mock.timers.tick(500);
  await new Promise(setImmediate);
  assert.equal(done.mock.callCount(), 1);
  assert.deepEqual(done.mock.calls[0].arguments, [{}]);
  fakeResponse(callbacks.get(original), "<meta property='og:title' content='正常返回'>", { html: true });
  assert.deepEqual(await later, { title: "正常返回" });
  await earlier;
  assert.equal(get.mock.callCount(), 2);
});
