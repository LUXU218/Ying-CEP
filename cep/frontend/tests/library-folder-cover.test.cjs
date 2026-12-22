"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const file = path.resolve(__dirname, "../src/library.tsx");
const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2022);
const selector = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "folderCoverAsset");
const { outputText } = ts.transpileModule(selector.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
});
const folderCoverAsset = vm.runInNewContext(outputText + "\nfolderCoverAsset");

const audio = { kind: "audio" };
const preset = { kind: "preset" };
const preview = { kind: "preset", presetVideoPath: "preview.mp4" };
const reference = { kind: "preset", presetImagePath: "reference.png" };
const video = { kind: "video" };
const image = { kind: "image" };

test("混合文件夹优先取第一张图片，图片可排在前四项之后", () => {
  const items = [audio, preset, preview, video, image, { kind: "image" }];
  assert.equal(folderCoverAsset(items), image);
});

test("没有图片时优先取第一段视频", () => {
  assert.equal(folderCoverAsset([reference, audio, video, { kind: "video" }]), video);
});

test("仅有预设时按当前排序取首个已有预览视频或参考图的预设", () => {
  assert.equal(folderCoverAsset([preset, preview, reference]), preview);
  assert.equal(folderCoverAsset([preset, reference, preview]), reference);
});

test("空文件夹、纯音频和无图预设不选缩略图", () => {
  for (const items of [[], [audio], [preset], [audio, preset, { kind: "preset", presetImagePath: null }]]) {
    assert.equal(folderCoverAsset(items), undefined);
  }
});
