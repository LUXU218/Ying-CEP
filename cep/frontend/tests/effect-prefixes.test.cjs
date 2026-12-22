"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { compileFunction } = require("node:vm");
const api = {};
const source = fs.readFileSync(path.join(__dirname, "../src/effect-names.ts"), "utf8");
compileFunction(ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
} }).outputText, ["exports"])(api);

test("library and picker captions keep vendor marks once, including translated aliases", () => {
  for (const [match, displayName, zh, name, second] of [
    ["S_GlowDarks", "S_GlowDarks", "S_暗部光晕", "S_暗部光晕", "S_Glow Darks"],
    ["S_Glow", "Glow", "光晕", "S_光晕", "S_Glow"],
    ["S/Blur", "S/Blur", "模糊", "S/模糊", "S/Blur"],
    ["BCC_AMBIENTLIGHT", " BCC+Ambient Light", "BCC 环境光", "BCC+环境光", "BCC+Ambient Light"],
    ["BCC3Light Sweep", "BCC Light Sweep", "扫光", "BCC 扫光", "BCC Light Sweep"],
    ["BCC3Glow", "Glow", "辉光", "BCC 辉光", "BCC Glow"],
    ["uni.VHS", "uni.VHS", "", "uni.VHS", ""],
    ["ADBE Gaussian Blur 2", "Gaussian Blur", "ADBE 高斯模糊", "高斯模糊", "Gaussian Blur"],
    ["CC Ball Action", "CC Ball Action", "CC 球体动作", "球体动作", "Ball Action"],
    ["com.FXHOME.HitFilm.360Blur", "360 Blur", "360 模糊", "360 模糊", "360 Blur"],
  ]) {
    const host = Object.freeze({ match, displayName });
    assert.deepEqual(api.effectCaption(host, { en: displayName, zh }), { name, second });
    assert.equal(host.match, match);
  }
});
