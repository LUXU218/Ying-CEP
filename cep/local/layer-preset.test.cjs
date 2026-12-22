"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { makeWorkspace } = require("./workspace.cjs");

test("animation and complete layer presets keep separate identities, keys and source information across restarts", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "layer-library-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { cepRoot: path.resolve(__dirname, ".."), dataRoot: path.join(root, "workspace") };
  const workspace = makeWorkspace(options);
  const animation = { version: 1, effects: [], transforms: [{ matchName: "ADBE Opacity", keys: [
    { dt: 0, value: 0 }, { dt: 0.5, value: 100 }
  ] }] };
  const layer = { ...animation, version: 2, layer: {
    kind: "text", name: "片头标题", duration: 2.5, start: -0.5, stretch: 100,
    groups: [{ matchName: "ADBE Text Properties", children: [{ matchName: "ADBE Text Document", text: "标题" }] }]
  } };
  const save = preset => workspace.handle("POST", "/library/presets/save", { name: "片头", preset });
  const a = await save(animation), b = await save(layer), c = await save(layer);
  assert.deepEqual([a, b, c].map(row => path.basename(row.savedPath)),
    ["片头.aelocpreset", "片头.图层.aelocpreset", "片头-2.图层.aelocpreset"]);
  const reopened = makeWorkspace(options);
  const { items } = await reopened.handle("GET", "/library");
  for (const [row, preset] of [[a, animation], [b, layer], [c, layer]]) {
    const item = items.find(item => item.id === row.savedId);
    assert.equal(item.kind, "preset");
    assert.equal(item.path, row.savedPath);
    assert.deepEqual(await reopened.handle("POST", "/library/presets/read", item), { preset });
  }
});
