"use strict";
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "../YingLayers.jsx"), "utf8").replace(/^\uFEFF?#target photoshop/, "");
const script = new vm.Script(source, { filename: "YingLayers.jsx" });

// Simulate only Photoshop's document and ScriptUI boundaries. Every file
// handoff uses real UTF-8 content in an isolated temporary directory.
function exercise({ selected, layerOnly, mode, expected, fail }) {
  const home = fs.mkdtempSync(path.join(process.env.TEMP, "PS-脚本 & "));
  const messages = [], exports = [], calls = [];
  const psd = path.join(home, "layers.psd");
  class Folder {
    constructor(name) { this.fsName = path.resolve(name); }
    get exists() { return fs.existsSync(this.fsName); }
    create() { fs.mkdirSync(this.fsName); return true; }
    remove() { fs.rmdirSync(this.fsName); return true; }
  }
  Folder.userData = new Folder(home);
  class File extends Folder {
    get parent() { return new Folder(path.dirname(this.fsName)); }
    get length() { return fs.statSync(this.fsName).size; }
    get name() { return path.basename(this.fsName); }
    open() { return true; }
    read() { return fs.readFileSync(this.fsName, "utf8"); }
    write(value) { fs.writeFileSync(this.fsName, value); return true; }
    rename(name) { fs.renameSync(this.fsName, path.join(this.parent.fsName, name)); return true; }
    remove() { fs.unlinkSync(this.fsName); return true; }
    close() { this.closed = true; }
    execute() {
      const root = path.join(home, "AeLocalizer-CEP/ps-requests");
      const dir = path.join(root, fs.readdirSync(root)[0]);
      calls.push(fs.readFileSync(path.join(dir, "ready.txt"), "utf8"));
      fs.renameSync(path.join(dir, "ready.txt"), path.join(dir, "working.txt"));
      if (!fail) fs.writeFileSync(psd, "simulated PSD");
      fs.writeFileSync(path.join(dir, "result.txt"), fail ? "ERROR\n失败回执" : "OK\n" + psd);
      return true;
    }
  }
  fs.writeFileSync(path.join(home, "YingPhotoshop.exe"), "stub");
  const duplicate = {
    typename: "Document", mode: "RGB", layers: [], componentChannels: [],
    selection: { fill(color) { this.fillColor = color.rgb.red; } },
    artLayers: { add() {
      const mask = { id: 3, typename: "ArtLayer", visible: true, parent: duplicate };
      duplicate.layers.push(mask);
      return mask;
    } },
    saveAs(file) {
      exports.push([file.name, this.layers.filter(x => x.visible).map(x => x.id)]);
      file.write("PNG");
    },
    close(option) { this.closeMode = option; },
  };
  duplicate.layers = [1, 2].map(id => ({ id, typename: "ArtLayer", visible: true, parent: duplicate }));
  duplicate.activeLayer = duplicate.layers[1];
  const original = { duplicate() { return duplicate; } };
  const app = { documents: [original], activeDocument: original, displayDialogs: true,
    open(file) { this.opened = file.fsName; } };
  const controls = [];
  class Window {
    constructor(type, text) { this.type = type; this.text = text; }
    add(type, coords, text) {
      const widget = new Window(type, text);
      controls.push(widget);
      return widget;
    }
    set selection(index) { this.index = index; }
    get selection() { return { index: this.index }; }
    show() {
      const [operation, input] = controls.filter(x => x.type === "dropdownlist");
      operation.selection = mode;
      input.selection = Number(layerOnly);
      operation.onChange();
      if (mode === 3) assert.ok(controls.some(x => String(x.text).includes("13.4 GB")));
      controls.find(x => x.text === "开始处理").onClick();
    }
    update() { this.updated = true; }
    close() { this.closed = this.onClose(); }
  }
  try {
    script.runInNewContext({ File, Folder, Window, app, $: { fileName: path.join(home, "YingLayers.jsx") },
      alert: s => messages.push(s), ActionReference: class { putEnumerated() { this.put = true; } },
      charIDToTypeID: x => x, stringIDToTypeID: x => x, executeActionGet: () => ({ hasKey: () => selected }),
      PNGSaveOptions: class {}, SolidColor: class { constructor() { this.rgb = {}; } },
      DialogModes: { NO: false }, ColorBlendMode: { NORMAL: 0 }, SaveOptions: { DONOTSAVECHANGES: 1 },
      DocumentMode: { RGB: "RGB" }, BitsPerChannelType: { EIGHT: 8 }, Extension: { LOWERCASE: 0 } });
    assert.deepEqual(messages, fail ? ["拆图失败\n失败回执"] : []);
    assert.deepEqual(calls, [expected]);
    assert.deepEqual(exports[0], ["source.png", layerOnly ? [2] : [1, 2]]);
    assert.equal(exports.length, selected && mode !== 3 ? 2 : 1);
    if (exports.length === 2) {
      assert.deepEqual(exports[1], ["mask.png", [3]]);
      assert.equal(duplicate.selection.fillColor, 255);
    }
    assert.equal(app.opened, fail ? undefined : psd);
    assert.equal(app.activeDocument, original);
    assert.equal(app.displayDialogs, true);
    assert.equal(duplicate.closeMode, 1);
    assert.deepEqual(fs.readdirSync(path.join(home, "AeLocalizer-CEP/ps-requests")), []);
  } finally { fs.rmSync(home, { recursive: true }); }
}

test("JSX exports visible layers and selection, opens a separate PSD", () =>
  exercise({ selected: true, layerOnly: false, mode: 0, expected: "split 4 1" }));
test("JSX leaves room for fine hair when auto-detecting an unselected subject", () =>
  exercise({ selected: false, layerOnly: false, mode: 0, expected: "split 12 0" }));
test("JSX isolates one layer in a duplicate when no selection exists", () =>
  exercise({ selected: false, layerOnly: true, mode: 2, expected: "cutout 0 0" }));
test("JSX surfaces worker failure and restores original document", () =>
  exercise({ selected: true, layerOnly: true, mode: 1, expected: "erase 4 1", fail: true }));
test("JSX shows character model download size and does not pass a mask", () =>
  exercise({ selected: true, layerOnly: false, mode: 3, expected: "character 0 0" }));
