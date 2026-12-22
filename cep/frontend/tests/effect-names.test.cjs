"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "../src/effect-names.ts"), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
});
const api = {};
vm.compileFunction(outputText, ["exports"])(api);

test("effect captions prefer the AE display name to a reverse-domain identifier", () => {
  const match = "com.FXHOME.HitFilm.360AnimatedL";
  const host = Object.freeze({ match, displayName: "360 Animated Lasers" });
  assert.deepEqual(api.effectNames(host, { en: match, zh: "" }), { name: "360 Animated Lasers", second: "" });
  assert.deepEqual(api.effectNames(host, { en: match, zh: "360 动态激光" }),
    { name: "360 动态激光", second: "360 Animated Lasers" });
  assert.equal(host.match, match);
});

test("effect captions retain distinguishing names, bilingual labels and versions", () => {
  for (const [input, output] of [
    ["S_CardFlip", "Card Flip"], [" BCC+Ambient Light", "Ambient Light"],
    ["BCC 3D Image Shatter", "3D Image Shatter"], ["uni.VHS", "VHS"],
    ["CC Ball Action", "Ball Action"], ["CCS Light", "CCS Light"],
    ["Deep Glow 2", "Deep Glow 2"], ["FX 360", "FX 360"], ["第三方效果", "第三方效果"],
  ]) assert.equal(api.displayEffect(input), output);
  assert.deepEqual(api.effectNames({ match: "S_GlowDarks", displayName: "S_GlowDarks" },
    { en: "S_GlowDarks", zh: "S_暗部光晕" }), { name: "暗部光晕", second: "Glow Darks" });
  assert.deepEqual(api.effectNames({ match: "Example", displayName: "Glow" },
    { en: "Glow", zh: "Glow" }), { name: "Glow", second: "" });
});

test("provider categories with the same translated name retain distinct labels", () => {
  assert.deepEqual(api.effectGroup("Ignite - 360 Video"),
    { brand: "Ignite", name: "360 视频", label: "Ignite · 360 视频" });
  assert.equal(api.effectGroup("BCC Stylize").label, "BCC · 风格化");
  assert.equal(api.effectGroup("Sapphire Stylize").label, "Sapphire · 风格化");
  assert.equal(api.effectGroup("模糊和锐化").label, "模糊和锐化");
  assert.equal(api.effectGroup("").label, "未分类");
  assert.equal(api.effectGroup("Local Custom Pack").label, "Local Custom Pack");
});
