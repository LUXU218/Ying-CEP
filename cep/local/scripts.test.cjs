"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { scanScripts, searchKeys } = require("./scripts.cjs");
const { connectOrStart } = require("./index.cjs");
const localization = require("./localization.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir(), "quick-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = { install: path.join(root, "Support Files", "Scripts"), user: [path.join(root, "25.5", "Scripts")] };
  const add = (name, base = dirs.install) => {
    const file = path.join(base, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    return file;
  };
  return { root, dirs, add };
}

test("unreadable and disappearing subfolders are diagnosed without losing sibling scripts", async t => {
  const { dirs, add } = fixture(t);
  for (const name of ["a", "b", "c"]) add(name + "/" + name + ".jsx");
  const { readdir } = fs.promises;
  t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
    const code = { a: "EACCES", b: "ENOENT" }[path.basename(dir)];
    if (code) throw Object.assign(new Error(dir), { code });
    return readdir(dir, ...args);
  });
  const warning = t.mock.method(console, "warn", () => {});
  assert.deepEqual((await scanScripts(dirs)).map(row => row.name), ["c"]);
  assert.deepEqual(warning.mock.calls.map(call => call.arguments.slice(1)).sort(), [
    [path.join(dirs.install, "a"), "EACCES"], [path.join(dirs.install, "b"), "ENOENT"],
  ]);
});

test("recursive script discovery excludes system folders, junctions, traversal and duplicates", async t => {
  const { root, dirs, add } = fixture(t);
  add("ScriptUI Panels/tools/曲线工具.jsxbin");
  add("Demo.JSX");
  add("a/b/c/QuickFind.jsx", dirs.user[0]);
  for (const hidden of ["Startup/a.jsx", "nested/Shutdown/b.jsx", "(support)/lib.jsx", "a/b/c/d/hidden.jsx",
    "x.jsx.bak", "not.js", "not.jsx.lnk"]) add(hidden);
  add("outside/hidden.jsx", root);
  fs.symlinkSync(path.join(root, "outside"), path.join(dirs.install, "junction"), "junction");
  const rows = await scanScripts({ ...dirs, user: [...dirs.user, dirs.install] });
  assert.equal(rows.length, 3);
  const ui = rows.find(row => row.category === "scriptui");
  assert.equal(ui.name, "曲线工具");
  assert.equal(ui.pinYin, "quxiangongju");
  assert.equal(ui.initials, "qxgj");
  assert.equal(ui.source, "安装目录");
  assert.equal(rows.find(row => row.name === "QuickFind").source, "用户目录");
  assert.deepEqual(rows, await scanScripts(dirs));
  const panels = path.join(root, "25.5", "ScriptUI Panels");
  add("extra.jsx", panels);
  assert.equal((await scanScripts({ ...dirs, panels })).find(row => row.name === "extra").category, "scriptui");
  assert.deepEqual(searchKeys("高斯模糊"), { pinYin: "gaosimohu", initials: "gsmh" });
  await assert.rejects(scanScripts({ ...dirs, install: dirs.install + "/../Scripts" }), /目录无效/);
});

test("outside clicks from a second panel go only to the authenticated picker owner and never summon it", async t => {
  let owner, peer;
  t.after(async () => { await peer?.close(); await owner?.close(); });
  const { root } = fixture(t), seen = [];
  t.mock.method(localization, "connect", async () => ({ hostPid: process.pid }));
  const options = { cepRoot: root, dataRoot: path.join(root, "workspace"), runtimeRoot: path.join(root, "runtime"),
    host: { appId: "AEFT", build: "25.5.0.4" } };
  owner = await connectOrStart({ ...options, quickEffects: {
    summon: () => assert.fail("unexpected summon"), outside: time => seen.push(time),
  } });
  peer = await connectOrStart({ ...options, quickEffects: { outside: () => assert.fail("duplicate picker") } });
  assert.equal(peer.shared, true);
  const click = (pressedAt, token = peer.token) => fetch(peer.baseUrl + "/quick-effects/outside", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ pressedAt }),
  });
  const now = Date.now();
  assert.equal((await click(now, "invalid")).status, 401);
  assert.equal((await click("wrong")).status, 503);
  assert.equal((await click(now + 60000)).status, 503);
  assert.deepEqual(seen, []);
  assert.equal((await click(now)).status, 200);
  assert.deepEqual(seen, [now]);
});

test("authenticated shared session wakes the one owner, resolves script IDs again and reads beyond the picker limit", async t => {
  // Node runs after-hooks in registration order. Withdraw the session before removing its directory.
  let owner;
  t.after(() => owner?.close());
  const { root, dirs, add } = fixture(t);
  const script = add("Demo.jsx");
  const ids = Array.from({ length: 231 }, (_, i) => "AE " + i);
  let launched = 0;
  const editing = [];
  t.mock.method(localization, "connect", async () => ({
    hostPid: process.pid,
    handle(method, route, body) {
      assert.equal(route, "/localization/effects");
      assert.equal(body.action, "view");
      assert.ok(body.recent.length <= 100);
      return { results: body.recent.map(match => ({ match, en: "Glow", zh: "发光", detail: "Stylize" })) };
    },
  }));
  const options = { cepRoot: root, dataRoot: path.join(root, "workspace"), runtimeRoot: path.join(root, "runtime"),
    host: { appId: "AEFT", build: "25.5.0.4" },
    quickEffects: { summon() { launched++; }, editing: active => editing.push(active),
      directories: () => dirs, effectIds: () => ids } };
  owner = await connectOrStart(options);
  const shared = await connectOrStart({ ...options, quickEffects: { summon() { assert.fail("second owner"); } } });
  assert.equal(shared.shared, true);
  const call = (route, body, token = shared.token) => fetch(shared.baseUrl + "/quick-effects/" + route, {
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    method: body ? "POST" : "GET", body: JSON.stringify(body),
  });
  assert.equal((await call("summon", {}, "invalid")).status, 401);
  assert.equal((await call("scripts", undefined, "invalid")).status, 401);
  assert.equal(launched, 0);
  assert.equal((await call("summon", {})).status, 200);
  assert.equal(launched, 1);
  for (const [panel, active] of [["a", true], ["b", true], ["a", false], ["b", false]]) {
    assert.equal((await call("editing", { panel, active })).status, 200);
  }
  assert.deepEqual(editing, [true, true, false]);
  const expired = await fetch(shared.baseUrl + "/localization/effects", {
    headers: { Authorization: "Bearer " + shared.token, "Content-Type": "application/json" },
    method: "POST", body: JSON.stringify({ action: "add", id: "AE 1", deadline: Date.now() - 1 }),
  });
  assert.equal(expired.status, 409);
  assert.equal((await expired.json()).error.code, "quick_expired");
  const rows = (await (await call("catalog", {})).json()).data;
  assert.deepEqual(rows.map(row => row.match), ids);
  assert.equal(rows[210].initials, "fg");
  const [{ id }] = (await (await call("scripts")).json()).data;
  assert.equal((await (await call("resolve-script", { id, path: "C:/x.jsx" })).json()).data.path, script);
  fs.unlinkSync(script);
  assert.equal((await call("resolve-script", { id })).status, 503);
  const panel = add("ScriptUI Panels/Unique.jsx");
  const [entry] = (await (await call("scripts")).json()).data;
  assert.equal(entry.menuUnique, true);
  add("ScriptUI Panels/unique.jsxbin", dirs.user[0]);
  const resolved = (await (await call("resolve-script", { id: entry.id, menuUnique: true })).json()).data;
  assert.deepEqual(resolved, { path: panel, menuUnique: false });
  options.quickEffects.summon = () => { throw new Error("WebView2 失败"); };
  assert.match((await (await call("summon", {})).json()).error.message, /WebView2/);
});

test("ScriptUI uniqueness covers both root directories and case-insensitive base names", async t => {
  const { dirs, add, root } = fixture(t);
  dirs.panels = path.join(root, "ScriptUI Panels");
  add("ScriptUI Panels/Foo.jsx");
  add("foo.jsxbin", dirs.panels);
  add("ScriptUI Panels/Bar.jsx", dirs.user[0]);
  add("Bar.jsx", dirs.panels);
  add("Only.jsx", dirs.panels);
  const rows = await scanScripts(dirs);
  assert.equal(rows.length, 5);
  for (const row of rows) assert.equal(row.menuUnique, row.name === "Only", row.path);
});
