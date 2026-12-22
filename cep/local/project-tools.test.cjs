"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  TARGET_AE_VERSIONS, inspectAeBinary, downgradeAeBinary,
  scanWindowsFonts, resolveFonts, packageProjectWithFonts,
} = require("./project-tools.cjs");

function sandbox(t) {
  const base = process.env.AELOC_CEP_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "project-tools-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(dir, name, bytes) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes, { flag: "wx" });
  return file;
}

function uint(n, width = 4) {
  const bytes = Buffer.alloc(width);
  bytes.writeUIntBE(n, 0, width);
  return bytes;
}
const u16 = n => uint(n, 2);
const join = (...values) => Buffer.concat(values.map(v => typeof v === "string" ? Buffer.from(v) : v));
const be = s => Buffer.from(s, "utf16le").swap16();
function chunk(id, ...parts) {
  const b = join(...parts);
  return join(id, uint(b.length), b, Buffer.alloc(b.length % 2, 0xab));
}
const list = (id, ...parts) => chunk("LIST", id, ...parts);
const xmp = '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta/><?xpacket end="w"?>';
const svap = chunk("svap", uint(0x0f0a8604));
const head = chunk("head", Buffer.from("006000060f0a8604800000000000001200000056", "hex"));
const body = list("Fold", list("Item", chunk("Utf8", "abc")));
const project = (...children) => join(chunk("RIFX", "Egg!", svap, head, list("Fold", ...children)), xmp);
const preset = (major = 95, minor = 1) => join(chunk("RIFX", "FaFX",
  chunk("head", uint(3), uint(major), uint(minor), uint(0x01020000)),
  list("besc", chunk("beso", "odd"))), xmp);

function unchangedExcept(before, after, offset, expected) {
  const copy = Buffer.from(before);
  expected.copy(copy, offset);
  assert.deepEqual(after, copy);
}

test("工程与模板解析构建字、嵌套遮罩、UTF-16 特性标记和 XMP，仅修改格式号", async t => {
  const dir = sandbox(t);
  const layer = Buffer.alloc(164);
  layer.writeUInt32BE(81, 160);
  const src = project(list("Layr", chunk("ldta", layer), chunk("Utf8", "scene.glb Advanced 3D"),
    chunk("data", be("ADBE OCIO Color Space Transform Multi-Frame Rendering Essential Properties")),
    chunk("Utf8", "Properties Panel Keyframe Label Colors javascript-1.0")), chunk("test", "abc"));
  for (const ext of [".aep", ".aet"]) {
    const file = put(dir, "demo" + ext, src);
    const info = await inspectAeBinary(file);
    assert.equal(info.kind, "project");
    assert.equal(info.headOffset, 32);
    assert.equal(info.headHex, "006000060f0a8604800000000000001200000056");
    assert.deepEqual(info.creator, { major: 25, minor: 5, bugfix: 0, build: 4, hex: "0f0a8604" });
    assert.equal(info.version.label, "AE 2025 (25.x)");
    assert.deepEqual(info.warnings.map(w => w.code).sort(),
      ["MODEL_3D", "ADVANCED_3D", "TRACK_MATTE", "OCIO", "MULTI_FRAME", "PROPERTIES_PANEL",
        "ESSENTIAL_PROPERTIES", "KEYFRAME_LABELS", "JS_ENGINE", "EFFECT_OCIO"].sort());
    for (const w of info.warnings) assert.ok(w.title && w.detail && w.level && w.minVersion);
    const receipt = await downgradeAeBinary({ inputPath: file, targetVersion: "2021", expectedKind: "project" });
    assert.equal(receipt.outputPath, path.join(dir, "demo_AE2021" + ext));
    assert.equal(receipt.byteLength, src.length);
    assert.equal(receipt.sourceVersion.major, 25);
    assert.equal(receipt.targetVersion.major, 18);
    assert.equal(receipt.warnings[0].code, "HEADER_ONLY");
    const out = await inspectAeBinary(receipt.outputPath);
    assert.equal(out.version.major, 18);
    assert.deepEqual(out.creator, info.creator);
    assert.deepEqual(out.svap, info.svap);
    unchangedExcept(src, fs.readFileSync(receipt.outputPath), 32, join(u16(93), u16(27)));
    assert.deepEqual(fs.readFileSync(file), src);
  }
});

test("FaFX 与 Egg! 的偏移不同，93 共用格式在可确认时逐级下降，无法确认时拒改", async t => {
  const dir = sandbox(t);
  const src = preset();
  let inputPath = put(dir, "style.ffx", src);
  assert.equal((await inspectAeBinary(inputPath)).headOffset, 20);
  assert.deepEqual(TARGET_AE_VERSIONS.map(v => v.major), [15, 16, 17, 18, 22, 23, 24, 25, 26, 27]);
  for (const [year, major, format, minor] of [[2023, 23, 94, 1], [2022, 22, 93, 43], [2021, 18, 93, 27],
    [2020, 17, 93, 20], [2019, 16, 93, 5], [2018, 15, 92, 6]]) {
    const result = await downgradeAeBinary({ inputPath, targetVersion: major, expectedKind: "preset" });
    assert.equal((await inspectAeBinary(result.outputPath)).version.year, year);
    unchangedExcept(src, fs.readFileSync(result.outputPath), 24, join(uint(format), uint(minor)));
    inputPath = result.outputPath;
  }
  const ambiguous = put(dir, "unknown.ffx", preset(93, 9));
  assert.equal((await inspectAeBinary(ambiguous)).version.major, null);
  await assert.rejects(() => downgradeAeBinary({ inputPath: ambiguous, targetVersion: 16 }), /无法确认/);
  const old = put(dir, "old.ffx", preset(68, 0));
  await assert.rejects(() => downgradeAeBinary({ inputPath: old, targetVersion: 15 }), /无需降级/);
});

test("拒绝源文件、已有文件、类型不符、升版、同版和不支持版本，失败不产生残留", async t => {
  const dir = sandbox(t);
  const inputPath = put(dir, "src.ffx", preset());
  const existing = put(dir, "existing.ffx", "keep");
  const action = opts => downgradeAeBinary({ inputPath, targetVersion: 22, ...opts });
  for (const outputPath of [inputPath, existing]) await assert.rejects(() => action({ outputPath }), /覆盖/);
  for (const targetVersion of [24, 2025]) await assert.rejects(() => action({ targetVersion }), /无需降级/);
  await assert.rejects(() => action({ targetVersion: 19 }), /不支持/);
  await assert.rejects(() => action({ expectedKind: "project" }), /类型/);
  await assert.rejects(() => action({ outputPath: path.join(dir, "bad.aep") }), /扩展名/);
  assert.deepEqual(fs.readFileSync(inputPath), preset());
  assert.equal(fs.readFileSync(existing, "utf8"), "keep");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["existing.ffx", "src.ffx"]);
});

test("拒绝 RIFF、伪装格式、重复头、截断元数据、越界子块、缺失填充和错误主体", async t => {
  const dir = sandbox(t);
  const good = project(chunk("Utf8", "123"));
  const brokenChild = Buffer.from(good);
  brokenChild.writeUInt32BE(0xffffffff, brokenChild.indexOf("Utf8") + 4);
  const badLength = Buffer.from(good);
  badLength.writeUInt32BE(0xffffffff, 4);
  const samples = [
    join("RIFF", good.subarray(4)), join("BAD!", good.subarray(4)), preset(),
    good.subarray(0, 14), good.subarray(0, -1), brokenChild, badLength, join(good, "junk"),
    chunk("RIFX", "Egg!", svap, head, head, body), chunk("RIFX", "Egg!", svap, body),
    chunk("RIFX", "Egg!", svap, head, list("besc", chunk("data", "a"))),
    chunk("RIFX", "Egg!", svap, head, list("Fold", join("test", uint(1), "x"))),
    chunk("RIFX", "Egg!", svap, head, chunk("LIST", "zz")),
  ];
  for (const [i, bytes] of samples.entries()) {
    const inputPath = put(dir, i + ".aep", bytes);
    await assert.rejects(() => inspectAeBinary(inputPath));
    await assert.rejects(() => downgradeAeBinary({ inputPath, targetVersion: 18 }));
    assert.deepEqual(fs.readFileSync(inputPath), bytes);
  }
  assert.equal(fs.readdirSync(dir).length, samples.length);
});

test("本机 Adobe 官方 FaFX、Egg! 只读抽样并向隔离目录写出降级副本", async t => {
  const dir = sandbox(t);
  const adobe = path.join(process.env.ProgramFiles || "C:\\Program Files", "Adobe");
  const installations = fs.readdirSync(adobe).filter(n => /^Adobe After Effects 202[4-7]$/.test(n));
  let ffx, aep;
  for (const installation of installations) {
    const support = path.join(adobe, installation, "Support Files");
    const presets = path.join(support, "Presets");
    const sample = path.join(support, "Required", "secret.aep");
    if (fs.existsSync(sample)) aep = sample;
    if (fs.existsSync(presets)) {
      const relative = fs.readdirSync(presets, { recursive: true }).find(name => {
        if (!/\.ffx$/i.test(name)) return false;
        const b = fs.readFileSync(path.join(presets, name));
        return b.toString("latin1", 8, 16) === "FaFXhead" && b.readUInt32BE(24) === 95;
      });
      if (relative) ffx = path.join(presets, relative);
    }
    if (ffx && aep) break;
  }
  assert.ok(ffx && aep, "需要本机 AE 2024–2027 安装内的官方样本");
  for (const [inputPath, offset, bytes, kind] of [[ffx, 24, join(uint(94), uint(1)), "preset"],
    [aep, 32, join(u16(94), u16(1)), "project"]]) {
    const src = fs.readFileSync(inputPath);
    const outputPath = path.join(dir, path.basename(inputPath));
    assert.equal((await inspectAeBinary(inputPath)).kind, kind);
    await downgradeAeBinary({ inputPath, outputPath, targetVersion: 23, expectedKind: kind });
    unchangedExcept(src, fs.readFileSync(outputPath), offset, bytes);
    assert.equal((await inspectAeBinary(outputPath)).version.major, 23);
    assert.deepEqual(fs.readFileSync(inputPath), src);
  }
});

function sfnt(ps, family, style, offset = 0, otf = false) {
  const values = [[6, ps], [1, family], [2, style], [4, family + " " + style],
    [16, family + " 排印"], [17, style], [4, Buffer.from([0x8e, ...Buffer.from(ps)])]];
  let length = 0;
  const pool = [], entries = [];
  for (const [id, text] of values) {
    const mac = Buffer.isBuffer(text);
    const bytes = mac ? text : be(text);
    entries.push(join(u16(mac ? 1 : 3), u16(mac ? 0 : 1), u16(mac ? 0 : 0x804),
      u16(id), u16(bytes.length), u16(length)));
    length += bytes.length;
    pool.push(bytes);
  }
  const names = join(u16(0), u16(entries.length), u16(6 + 12 * entries.length), ...entries, ...pool);
  const padded = join(names, Buffer.alloc((4 - names.length % 4) % 4));
  let checksum = 0;
  for (let i = 0; i < padded.length; i += 4) checksum = (checksum + padded.readUInt32BE(i)) >>> 0;
  return join(otf ? "OTTO" : uint(0x10000), u16(1), u16(16), u16(0), u16(0),
    "name", uint(checksum), uint(offset + 28), uint(names.length), padded);
}

function collection() {
  const first = sfnt("AelocDemo-Light", "映测试", "细体", 20);
  const next = 20 + first.length;
  return join("ttcf", uint(0x10000), uint(2), uint(20), uint(next), first,
    sfnt("AelocDemo-Bold", "映测试", "粗体", next, true));
}

function fixtureFonts(dir) {
  const ttc = put(dir, "collection.ttc", collection());
  const ttf = put(dir, "regular.ttf", sfnt("AelocPS-Regular", "映常规", "常规"));
  const otf = put(dir, "other.otf", sfnt("AelocOT-Heavy", "映特粗", "粗体", 0, true));
  return { ttc, ttf, otf };
}

test("解析 TTC 多个字面、中文 UTF-16BE、Mac Roman、排印家族名、优先路径和无歧义归一化", async t => {
  const dir = sandbox(t);
  const { ttc, ttf, otf } = fixtureFonts(dir);
  const catalog = await scanWindowsFonts([dir]);
  const local = catalog.faces.filter(f => path.dirname(f.filePath) === dir);
  assert.equal(local.length, 4);
  assert.deepEqual(local.filter(f => f.filePath === ttc).map(f => f.index), [0, 1]);
  const requests = [
    "AelocDemo-Bold", { fullName: "映测试 细体" }, { family: "映测试 排印", style: "粗体" },
    "aelocps_regular", { postScriptName: "AelocDemo-Light", location: otf },
    { postScriptName: "AelocOT-Heavy", location: path.join(dir, "lost.ttf") },
    { fullName: "éAelocPS-Regular" }, "AelocDemo", "AelocUnknownCloud",
  ];
  const result = await resolveFonts(requests, { catalog });
  assert.deepEqual(result.resolved.map(f => [f.filePath, f.faceIndex]), [[ttc, 1], [ttc, 0], [ttf, 0], [otf, 0]]);
  const individual = await Promise.all(requests.map(request => resolveFonts([request], { catalog })));
  const matches = individual.flatMap(r => r.resolved);
  assert.deepEqual(matches.map(f => f.filePath), [ttc, ttc, ttc, ttf, ttc, otf, ttf]);
  assert.deepEqual(matches.map(f => f.matchedBy),
    ["postScriptName", "fullName", "familyStyle", "normalized", "postScriptName", "postScriptName", "fullName"]);
  assert.deepEqual(result.missing.map(f => f.name), ["AelocDemo", "AelocUnknownCloud"]);
  assert.ok(result.warnings.some(w => w.code === "FONT_LOCATION"));
  assert.match(result.missing[1].reason, /Adobe Fonts/);
});

test("截断 TTC、name 表偏移越界和无效 location 有回执，多个同名文件不能猜选", async t => {
  const dir = sandbox(t);
  const { ttf } = fixtureFonts(dir);
  put(dir, "duplicate.otf", fs.readFileSync(ttf));
  put(dir, "truncated.otc", collection().subarray(0, -10));
  const bytes = sfnt("Broken", "坏", "坏");
  bytes.writeUInt16BE(65535, 44);
  put(dir, "broken.ttf", bytes);
  const location = put(dir, "bad.bin", "bad");
  const r = await resolveFonts(["AelocPS-Regular", { postScriptName: "Broken", location }], { extraDirs: [dir] });
  assert.equal(r.resolved.length, 0);
  assert.match(r.missing[0].reason, /多个同名/);
  for (const file of ["truncated.otc", "broken.ttf"]) {
    assert.ok(r.warnings.some(w => w.code === "FONT_FILE" && w.detail.includes(file)));
  }
  assert.ok(r.warnings.some(w => w.code === "FONT_LOCATION"));
});


function job(root) {
  const dir = path.join(root, "source");
  const { ttc } = fixtureFonts(path.join(root, "fonts"));
  const text = join(" /98 << /0 7 >> /0 << /1 << /0 [ << /0 << /99 /CoolTypeFont /0 << /0 (",
    be("\ufeffAelocDemo-Bold"), ") /2 0 >> >> >> ] >> >> /1 << /5 0 /6 << /0 0 /1 36.0 /2 false >> >>");
  const projectPath = put(dir, "演示.aep", project(list("Layr", chunk("ldta", uint(42)), list("btdk", text))));
  const first = put(dir, "a/same.mov", "first");
  const second = put(dir, "b/same.mov", "second");
  const frame = put(dir, "seq/frame.001.png", "one");
  put(dir, "seq/frame.002.png", "two");
  put(dir, "seq/other.003.png", "other");
  put(dir, "seq/notes.txt", "not an image");
  const seq = path.join(dir, "another", "seq");
  put(seq, "bg_001.exr", "bg");
  put(seq, "fg_001.exr", "fg");
  return {
    projectPath, packageName: "收集", outputDir: path.join(root, "out"), extraDirs: [path.dirname(ttc)],
    fonts: [{ postScriptName: "AelocDemo-Light", location: ttc, layers: [{ compName: "合成1", layerName: "标题" }] },
      "MissingCloudFont_12345"],
    footage: [first, { filePath: second }, first, { path: frame, isSequence: true },
      { sequenceDir: seq, sequencePattern: "^bg_\\d+\\.exr$" }, path.join(dir, "lost.wav")],
    compSummary: [{ name: "合成1", layerCount: 3 }], warnings: ["宿主提示"],
  };
}

function verifySize(report) {
  const files = fs.readdirSync(report.outputDir, { recursive: true })
    .map(n => fs.statSync(path.join(report.outputDir, n))).filter(s => s.isFile());
  assert.equal(report.fileCount, files.length);
  assert.equal(report.totalBytes, files.reduce((n, s) => n + s.size, 0));
}

test("默认完整打包，解析工程字符样式，去重 TTC 和素材，独立序列、重名和双清单", async t => {
  const opts = job(sandbox(t));
  const result = await packageProjectWithFonts(opts);
  const dir = result.outputDir;
  const read = name => fs.readFileSync(path.join(dir, name), "utf8");
  assert.deepEqual(result.counts, { resolvedFonts: 2, fontFiles: 1, missingFonts: 1, collectedFootage: 5, missingFootage: 1 });
  assert.deepEqual(fs.readFileSync(path.join(dir, "演示.aep")), fs.readFileSync(opts.projectPath));
  assert.deepEqual(fs.readFileSync(path.join(dir, "Fonts/collection.ttc")), collection());
  assert.equal(read("Footage/same.mov"), "first");
  assert.equal(read("Footage/same_2.mov"), "second");
  assert.deepEqual(fs.readdirSync(path.join(dir, "Footage/seq")).sort(), ["frame.001.png", "frame.002.png"]);
  assert.deepEqual(fs.readdirSync(path.join(dir, "Footage/seq_2")), ["bg_001.exr"]);
  const manifest = JSON.parse(read("manifest.json"));
  assert.deepEqual(manifest, result);
  assert.equal(manifest.fonts.missing[0].name, "MissingCloudFont_12345");
  assert.equal(manifest.footage.missing[0].sourcePath, opts.footage.at(-1));
  assert.deepEqual(manifest.fonts.resolved[1].layers, ["图层 ID 42"]);
  const txt = read("打包清单.txt");
  for (const s of ["合成1", "标题", "AelocDemo-Light", "AelocDemo-Bold", "图层 ID 42", "collection.ttc",
    "MissingCloudFont_12345", "Adobe Fonts", "lost.wav", "same_2.mov", "frame.002.png", "宿主提示"]) {
    assert.ok(txt.includes(s), s);
  }
  verifySize(result);
  await assert.rejects(() => packageProjectWithFonts(opts), /非空/);
  assert.equal(read("Footage/same.mov"), "first");
});

test("关闭素材收集不触碰素材路径，保留空目录、工程、字体和清单", async t => {
  const opts = job(sandbox(t));
  const dir = path.join(opts.outputDir, opts.packageName);
  fs.mkdirSync(dir, { recursive: true });
  const r = await packageProjectWithFonts({ ...opts, includeFootage: false });
  assert.equal(r.counts.collectedFootage, 0);
  assert.equal(r.counts.missingFootage, 0);
  assert.equal(r.fileCount, 4);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["Fonts", "manifest.json", "打包清单.txt", "演示.aep"].sort());
  assert.match(fs.readFileSync(path.join(dir, "打包清单.txt"), "utf8"), /素材收集已关闭/);
  verifySize(r);
});

test("禁止目标嵌套、穿越、设备名、无效项目和非布尔开关", async t => {
  const opts = job(sandbox(t));
  const pack = overrides => packageProjectWithFonts({ ...opts, ...overrides });
  for (const packageName of ["../out", "..\\source", "CON", "x:ads", "bad.", ""]) {
    await assert.rejects(() => pack({ packageName }), /无效/);
  }
  await assert.rejects(() => pack({ outputDir: path.join(path.dirname(opts.projectPath), "out") }), /嵌套/);
  await assert.rejects(() => pack({ outputDir: path.dirname(path.dirname(opts.projectPath)) }), /嵌套/);
  await assert.rejects(() => pack({ includeFootage: "false" }), /布尔/);
  const invalid = put(path.dirname(opts.projectPath), "bad.aep", "not a project");
  await assert.rejects(() => pack({ projectPath: invalid }), /RIFX/);
  await assert.rejects(() => pack({ projectPath: invalid + ".aep" }), /ENOENT/);
  assert.ok(!fs.existsSync(opts.outputDir));
});

test("复制过程发生错误时撤销本次创建的内容，保留原有空目录和源文件", async t => {
  const opts = job(sandbox(t));
  const dir = path.join(opts.outputDir, opts.packageName);
  fs.mkdirSync(dir, { recursive: true });
  const original = fs.promises.copyFile;
  const copy = t.mock.method(fs.promises, "copyFile", async (from, to, flags) => {
    if (from === opts.footage[0]) throw new Error("模拟目标磁盘写入失败");
    await original(from, to, flags);
  });
  await assert.rejects(() => packageProjectWithFonts(opts), /模拟目标磁盘写入失败/);
  assert.equal(copy.mock.callCount(), 2);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(fs.readFileSync(opts.footage[0], "utf8"), "first");
});

test("发布文件时目标被占用，保留并发写入的文件和原文件，清除暂存目录", async t => {
  const dir = sandbox(t);
  const inputPath = put(dir, "source.ffx", preset());
  const outputPath = path.join(dir, "race.ffx");
  const link = fs.promises.link;
  t.mock.method(fs.promises, "link", async (from, to) => {
    fs.writeFileSync(to, "concurrent", { flag: "wx" });
    await link(from, to);
  });
  await assert.rejects(() => downgradeAeBinary({ inputPath, outputPath, targetVersion: 23 }), { code: "EEXIST" });
  assert.equal(fs.readFileSync(outputPath, "utf8"), "concurrent");
  assert.deepEqual(fs.readFileSync(inputPath), preset());
  assert.deepEqual(fs.readdirSync(dir).sort(), ["race.ffx", "source.ffx"]);
});

test("序列首帧缺失仍收集其他同组帧，空序列、缺失目录和错误正则逐项报告", async t => {
  const root = sandbox(t);
  const projectPath = put(root, "src/p.aep", project(chunk("Utf8", "extendscript")));
  const dir = path.join(root, "frames");
  put(dir, "img002.tif", "frame");
  put(dir, "bg002.tif", "other");
  const first = path.join(dir, "img001.tif");
  const result = await packageProjectWithFonts({ projectPath, outputDir: path.join(root, "out"), footage: [
    { path: first, isSequence: true }, { sequenceDir: dir, pattern: /^none/ },
    { sequenceDir: dir, pattern: "(" }, { sequenceDir: path.join(root, "missing") },
  ] });
  assert.equal(result.counts.missingFootage, 4);
  assert.equal(result.footage.missing[0].sourcePath, first);
  assert.deepEqual(result.footage.collected.map(f => f.relativePath), ["Footage/frames/img002.tif"]);
  assert.equal((await inspectAeBinary(projectPath)).warnings[0].code, "LEGACY_ENGINE");
  verifySize(result);
});

test("空覆盖列表和 XMP 缩略图内偶然出现的标记不会误报，实际的覆盖记录会提示", async t => {
  const dir = sandbox(t);
  const empty = list("OvG2", chunk("CprC", uint(0)));
  const src = project(chunk("tdmn", "ADBE Layer Overrides"), empty);
  const marker = src.indexOf("<x:xmpmeta/>");
  const file = put(dir, "empty.aep", join(src.subarray(0, marker), "OCIO", src.subarray(marker)));
  assert.deepEqual((await inspectAeBinary(file)).warnings, []);
  const populated = put(dir, "overrides.aep", project(list("OvG2", chunk("CprC", uint(1)), chunk("data", "override"))));
  assert.equal((await inspectAeBinary(populated)).warnings[0].code, "ESSENTIAL_PROPERTIES");
});

test("按实测共享次号识别预设，区分 2022 与 CC 2019，检查新效果 matchName", async t => {
  const dir = sandbox(t);
  for (const [minor, major] of [[4, 16], [29, 22], [31, 22], [38, 22], [40, 22], [42, 22]]) {
    const inputPath = put(dir, minor + ".ffx", preset(93, minor));
    assert.equal((await inspectAeBinary(inputPath)).version.major, major);
    await assert.rejects(() => downgradeAeBinary({ inputPath, targetVersion: major }), /无需降级/);
  }
  const file = put(dir, "effects.aep", project(chunk("tdmn", "ADBE Unmult"), chunk("tdmn", "ADBE Curl Noise")));
  assert.deepEqual((await inspectAeBinary(file)).warnings.map(w => [w.code, w.minVersion]),
    [["EFFECT_UNMULT", "26.0"], ["EFFECT_CURL", "26.3"]]);
});

test("序列跨自然进位，断档图片不收集，代理单独打包并保留项目标识", async t => {
  const root = sandbox(t);
  const projectPath = put(root, "src/demo.aep", project(chunk("Utf8", "demo")));
  const frames = ["998", "999", "1000"].map(n => put(root, "roll/shot" + n + ".png", n));
  const padded = ["0001", "0002", "0003", "9999"].map(n => put(root, "gap/shot" + n + ".png", n));
  const result = await packageProjectWithFonts({ projectPath, outputDir: path.join(root, "out"), footage: [
    { path: frames[0], isSequence: true, isProxy: true, itemId: 12, useProxy: false },
    { path: padded[0], isSequence: true }, padded[0], { path: padded[0], isProxy: true, itemId: 8, useProxy: true },
  ] });
  const rows = result.footage.collected;
  assert.deepEqual(rows.map(r => r.sourcePath), [...frames, ...padded.slice(0, 3), padded[0], padded[0]]);
  assert.ok(rows.slice(0, 3).every(r => r.isProxy && r.itemId === 12 && !r.useProxy && r.relativePath.startsWith("Footage/Proxies/roll/")));
  assert.equal(rows.at(-1).relativePath, "Footage/Proxies/shot0001.png");
  assert.equal(rows.at(-1).useProxy, true);
  assert.equal(fs.readFileSync(path.join(result.outputDir, rows[2].relativePath), "utf8"), "1000");
  assert.ok(result.warnings.some(w => w.code === "SEQUENCE_GAP" && w.detail.includes("shot9999.png")));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(result.outputDir, "manifest.json"))), result);
  verifySize(result);
});

test("location 必须验证内部名称，区分同名字体路径和同一 TTC 中的同名字面", async t => {
  const root = sandbox(t);
  const catalog = { faces: [], warnings: [] };
  const a = put(root, "a/demo.ttf", sfnt("Shared", "映", "常规"));
  const b = put(root, "b/demo.ttf", fs.readFileSync(a));
  const bad = put(root, "bad.ttf", "not a font");
  const first = sfnt("Shared", "映", "常规", 20), next = 20 + first.length;
  const c = put(root, "same.ttc", join("ttcf", uint(0x10000), uint(2), uint(20), uint(next), first,
    sfnt("Shared", "映", "粗体", next)));
  const item = location => ({ location, postScriptName: "Shared" });
  const result = await resolveFonts([item(a), item(b), item(c), { ...item(c), faceIndex: 0 },
    { ...item(c), faceIndex: 1 }, item(bad), { ...item(a), family: "其他" }, { location: a, postScriptName: "Wrong" },
    { location: c, family: "映", style: "粗体", layers: ["标题"] }], { catalog });
  assert.deepEqual(result.resolved.map(f => [f.filePath, f.faceIndex]), [[a, 0], [b, 0], [c, 0], [c, 1]]);
  assert.deepEqual(result.resolved[3].layers, ["标题"]);
  assert.equal(result.missing.length, 4);
  assert.match(result.missing[0].reason, /多个同名/);
  assert.equal(result.warnings.filter(w => w.code === "FONT_LOCATION").length, 3);
});

test("合并同一字面的宿主图层与 btdk 图层，不重复收集字体", async t => {
  const opts = job(sandbox(t));
  const font = { postScriptName: "AelocDemo-Bold", location: opts.fonts[0].location };
  const report = await packageProjectWithFonts({ ...opts, fonts: [{ ...font, layers: ["主合成"] }, { ...font, layers: ["预合成"] }] });
  assert.equal(report.counts.resolvedFonts, 1);
  assert.deepEqual(report.fonts.resolved[0].layers, ["主合成", "预合成", "图层 ID 42"]);
});

test("不支持硬链接时独占复制，拒绝并发占用且只改写版本头", async t => {
  const dir = sandbox(t);
  const inputPath = put(dir, "source.ffx", preset());
  let race = false;
  t.mock.method(fs.promises, "link", async (from, to) => {
    if (race) fs.writeFileSync(to, "other", { flag: "wx" });
    throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
  });
  const result = await downgradeAeBinary({ inputPath, targetVersion: 23 });
  assert.ok(result.warnings.some(w => w.code === "EXCLUSIVE_COPY"));
  unchangedExcept(preset(), fs.readFileSync(result.outputPath), 24, join(uint(94), uint(1)));
  race = true;
  const outputPath = path.join(dir, "race.ffx");
  await assert.rejects(downgradeAeBinary({ inputPath, outputPath, targetVersion: 23 }), { code: "EEXIST" });
  assert.equal(fs.readFileSync(outputPath, "utf8"), "other");
  assert.deepEqual(fs.readFileSync(inputPath), preset());
  assert.deepEqual(fs.readdirSync(dir).sort(), ["race.ffx", "source.ffx", "source_AE2023.ffx"]);
});

test("同名字体文件各有宿主图层，btdk 无法区分的图层单独提示", async t => {
  const root = sandbox(t);
  const opts = job(root);
  const font = { postScriptName: "AelocDemo-Bold", location: opts.fonts[0].location };
  const other = put(root, "other/collection.ttc", collection());
  const report = await packageProjectWithFonts({ ...opts, fonts: [
    { ...font, layers: ["标题"] }, { ...font, location: other, layers: ["正文"] },
  ] });
  assert.equal(report.counts.fontFiles, 2);
  assert.deepEqual(report.fonts.resolved.map(f => f.layers), [["标题"], ["正文"]]);
  assert.ok(report.warnings.some(w => w.code === "FONT_REFERENCE" && w.detail.includes("图层 ID 42")));
  verifySize(report);
});

test("同目录多组序列只枚举一次，重复文件不重复预检，重名后缀保留已有编号", async t => {
  const root = sandbox(t);
  const projectPath = put(root, "src/p.aep", project(chunk("data", "demo")));
  const frames = ["a01", "a02", "b01", "b02"].map(id => put(root, "seq/" + id + ".png", id));
  const clips = ["a/x.mov", "b/x_2.mov", "c/x.mov", "d/x.mov"].map(file => put(root, file, file));
  const scan = t.mock.method(fs.promises, "readdir"), access = t.mock.method(fs.promises, "access");
  const result = await packageProjectWithFonts({ projectPath, outputDir: path.join(root, "out"), includeFonts: false,
    footage: [{ path: frames[0], isSequence: true }, { path: frames[2], isSequence: true }, ...clips, clips[0]] });
  assert.equal(scan.mock.calls.filter(c => c.arguments[0] === path.dirname(frames[0])).length, 1);
  assert.equal(access.mock.calls.filter(c => c.arguments[0] === clips[0]).length, 1);
  assert.deepEqual(result.footage.collected.map(row => row.sourcePath), [...frames, ...clips]);
  assert.deepEqual(result.footage.collected.slice(-4).map(row => row.relativePath),
    ["Footage/x.mov", "Footage/x_2.mov", "Footage/x_3.mov", "Footage/x_4.mov"]);
  verifySize(result);
});

test("损坏的文字样式给出图层提示，跨扫描边界的 UTF-16 风险标记仍可识别", async t => {
  const root = sandbox(t);
  const text = join("/CoolTypeFont /0 << /0 (", be("\ufeff\ud800"), ") /5 0 /6 << /0 0 /1 36.0 /2 false");
  const data = project(chunk("data", Buffer.alloc(262144)), list("Layr", chunk("ldta", uint(9)), list("btdk", text)));
  be("ADBE Curl Noise").copy(data, 262144 - 8);
  const projectPath = put(root, "src/p.aep", data);
  const result = await packageProjectWithFonts({ projectPath, outputDir: path.join(root, "out") });
  assert.ok(result.warnings.some(w => w.code === "TEXT_RUN" && w.detail.includes("9")));
  assert.deepEqual(fs.readFileSync(path.join(result.outputDir, "p.aep")), data);
  const downgraded = await downgradeAeBinary({ inputPath: projectPath, targetVersion: 23 });
  assert.ok(downgraded.warnings.some(w => w.code === "EFFECT_CURL"));
  unchangedExcept(data, fs.readFileSync(downgraded.outputPath), 32, join(u16(94), u16(1)));
});
