"use strict";
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { test, after } = require("node:test");

// Run against a staged CEP tree, including its compiled WinExe and bundled runtime.
const root = path.resolve(process.env.PS_STAGE);
const helper = path.join(root, "integrations/photoshop/YingPhotoshop.exe");
const { PNG } = require(require.resolve("pngjs", { paths: [path.join(root, "integrations/layers")] }));
const { readPsd, initializeCanvas } = require(require.resolve("ag-psd", { paths: [path.join(root, "integrations/layers")] }));
initializeCanvas(() => { throw Error("Unexpected canvas read"); }, (width, height) =>
  ({ width, height, data: new Uint8ClampedArray(width * height * 4) }));
const tmp = fs.mkdtempSync(path.join(process.env.TEMP, "拆图 & PSD-"));
const env = { ...process.env, APPDATA: tmp, LOCALAPPDATA: tmp, TEMP: tmp, TMP: tmp,
  AELOC_CEP_WORKSPACE_ROOT: path.join(tmp, "workspace") };
const spool = path.join(tmp, "AeLocalizer-CEP", "ps-requests");
after(() => fs.rmSync(tmp, { recursive: true }));

function submit(config, expectedCode = 0) {
  const dir = path.join(spool, "ps-" + Date.now() + "-" + Math.floor(Math.random() * 1e9));
  fs.mkdirSync(dir, { recursive: true });
  const source = new PNG({ width: 640, height: 360 });
  const mask = new PNG({ width: 640, height: 360 });
  source.data.fill(255);
  mask.data.fill(255);
  for (let y = 0; y < 360; y++) for (let x = 0; x < 640; x++) {
    const i = (y * 640 + x) * 4;
    const inside = x >= 110 && x < 290 && y >= 60 && y < 280;
    if (inside) source.data[i + 1] = source.data[i + 2] = 0;
    mask.data[i + 3] = inside ? (x === 110 ? 128 : 255) : 0;
  }
  fs.writeFileSync(path.join(dir, "source.png"), PNG.sync.write(source));
  if (config.endsWith(" 1")) fs.writeFileSync(path.join(dir, "mask.png"), PNG.sync.write(mask));
  fs.writeFileSync(path.join(dir, "ready.txt"), config);
  const child = spawnSync(helper, [], { cwd: tmp, env, windowsHide: true, encoding: "utf8" });
  assert.ifError(child.error);
  const [status, result] = fs.readFileSync(path.join(dir, "result.txt"), "utf8").split("\n");
  assert.equal(child.status, expectedCode, result);
  assert.equal(status, expectedCode ? "ERROR" : "OK", result);
  return result;
}

for (const mode of ["split", "erase", "cutout"]) {
  test(mode + " writes a PSD with editable mask", () => {
    const auto = mode === "cutout";
    const file = submit(mode + (auto ? " 0 0" : " 4 1"));
    assert.equal(path.basename(file), "layers.psd");
    assert.equal(path.dirname(path.dirname(path.dirname(file))), env.AELOC_CEP_WORKSPACE_ROOT);
    const psd = readPsd(fs.readFileSync(file), { useImageData: true });
    assert.equal(psd.width, 640);
    assert.equal(psd.height, 360);
    assert.equal(psd.children[0].hidden, true);
    assert.equal(psd.children.length, auto ? 2 : 3);
    const front = psd.children.at(-1);
    assert.equal(front.hidden, mode === "erase");
    const alpha = (x, y) => front.mask.imageData.data[(y * 640 + x) * 4];
    console.log(mode, front.mask.imageData.width, front.mask.imageData.height, [0, 110, 201, 300, 465, 586].map(x => alpha(x, 172)));
    assert.ok(alpha(201, 160) > 200);
    assert.ok(alpha(465, 172) < 10);
    if (!auto) {
      assert.equal(alpha(110, 160), 128);
      const background = psd.children[1].imageData.data;
      assert.ok(background[(160 * 640 + 201) * 4 + 1] > 180);
      assert.deepEqual([...background.slice(0, 4)], [255, 255, 255, 255]);
    }
  });
}
test("invalid settings do not become command arguments", () => {
  for (const invalid of ["split 4 0 & echo invalid", "erase 33 0", "character 0 1"]) {
    assert.match(submit(invalid, 1), /设置|蒙版/);
  }
});
