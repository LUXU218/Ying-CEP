"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");
const { start } = require("./index.cjs");
const { TARGET_AE_VERSIONS } = require("./project-tools.cjs");

function chunk(id, ...parts) {
  const payload = Buffer.concat(parts.map(value => Buffer.from(value)));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(payload.length);
  return Buffer.concat([Buffer.from(id), size, payload, Buffer.alloc(payload.length % 2)]);
}

async function setup(t) {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "project-http-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = await start({ cepRoot: root, dataRoot: path.join(root, "data") });
  t.after(() => service.close());
  function put(name, data) {
    const file = path.join(root, "源 文件", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { flag: "wx" });
    return file;
  }
  const projectPath = put("短片.aep", chunk("RIFX", "Egg!", chunk("svap", Buffer.alloc(4)),
    chunk("head", Buffer.from("006000060f0a8604800000000000001200000056", "hex")),
    chunk("LIST", "Fold", chunk("Utf8", "scene.glb"))));
  const preset = put("动效.ffx", chunk("RIFX", "FaFX", chunk("head", Buffer.from("000000030000005f0000000101020000", "hex")),
    chunk("LIST", "besc", chunk("beso", "ADBE Unmult"))));
  async function call(route, body, status = 200, token = service.token) {
    const response = await fetch(service.baseUrl + "/project-tools/" + route, {
      method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Origin: "null" },
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result.error));
    assert.equal(result.ok, status === 200);
    if (!result.ok) {
      assert.equal(result.committed, false);
      assert.ok(result.error.message);
      return result.error;
    }
    return result.data;
  }
  return { call, projectPath, preset, outputDir: path.join(root, "out"), put };
}

test("工程工具所有路由都需要会话令牌，拒绝错误方法和额外查询参数", async t => {
  const { call } = await setup(t);
  for (const route of ["versions", "inspect", "downgrade", "package", "reveal"]) {
    const get = route === "versions";
    assert.equal((await call(route, get ? undefined : {}, 401, "invalid")).code, "unauthorized");
    await call(route, get ? {} : undefined, 405);
  }
  await call("versions?name=1", undefined, 400);
  assert.deepEqual(await call("versions"), TARGET_AE_VERSIONS);
});

test("实测工程、模板和预设检测、风险、降级复读与同名保护", async t => {
  const { call, projectPath, preset, put } = await setup(t);
  const template = put("模板.aet", fs.readFileSync(projectPath));
  for (const inputPath of [projectPath, template, preset]) {
    const expectedKind = inputPath === preset ? "preset" : "project";
    const original = fs.readFileSync(inputPath);
    const info = await call("inspect", { path: inputPath, expectedKind });
    assert.equal(info.kind, expectedKind);
    assert.equal(info.version.year, inputPath === preset ? 2024 : 2025);
    assert.equal(info.warnings[0].code, inputPath === preset ? "EFFECT_UNMULT" : "MODEL_3D");
    const outputPath = inputPath === preset ? path.join(path.dirname(inputPath), "输出, 预设.ffx") : undefined;
    const options = { inputPath, targetVersion: 2023, expectedKind, outputPath };
    const result = await call("downgrade", options);
    assert.equal(result.warnings[0].code, "HEADER_ONLY");
    assert.equal(result.outputPath, outputPath || inputPath.replace(/\.ae[pt]$/, "_AE2023$&"));
    assert.equal((await call("inspect", { path: result.outputPath })).version.major, 23);
    await call("downgrade", options, 400);
    await call("downgrade", { ...options, outputPath: inputPath }, 400);
    assert.deepEqual(fs.readFileSync(inputPath), original);
  }
});

test("HTTP 打包支持大于 256 KiB 的合成清单、字体、图片序列、缺失项与关闭素材", async t => {
  const { call, projectPath, outputDir, put } = await setup(t);
  const font = Buffer.concat([Buffer.from("0001000000010010000000006e616d65000000000000001c00000020" +
    "0000000100120003000104090006000e0000", "hex"), Buffer.from("Heading", "utf16le").swap16()]);
  const location = put("标题.ttf", font);
  const frame = put("seq/001.png", "frame1");
  put("seq/002.png", "frame2");
  const options = { projectPath, outputDir, packageName: "短片_打包",
    compSummary: Array.from({ length: 5000 }, (_, i) => ({ name: "片段" + i, width: 1920, height: 1080, layerCount: 4 })),
    fonts: [{ postScriptName: "Heading", location, layers: [{ compName: "片段1", layerName: "片头" }] }],
    footage: [{ path: frame, isSequence: true }, { path: frame + ".mov", missing: true }],
    warnings: [{ code: "HOST", title: "素材", detail: "缺失" }] };
  assert.ok(Buffer.byteLength(JSON.stringify(options)) > 256 * 1024);
  const result = await call("package", options);
  assert.deepEqual(result.counts, { resolvedFonts: 1, fontFiles: 1, missingFonts: 0, collectedFootage: 2, missingFootage: 1 });
  assert.equal(result.includeFootage, true);
  assert.ok(result.warnings.some(w => w.code === "RELINK"));
  assert.deepEqual(fs.readFileSync(path.join(result.outputDir, "Fonts", "标题.ttf")), font);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(result.outputDir, "manifest.json"))), result);
  await call("package", options, 400);
  const partial = await call("package", { ...options, packageName: "仅字体", includeFootage: false });
  assert.equal(partial.counts.collectedFootage, 0);
  assert.deepEqual(fs.readdirSync(partial.outputDir).sort(), ["Fonts", "manifest.json", "打包清单.txt", "短片.aep"].sort());
});

test("自定义打包按所选内容写文件、目录和字节数，工程、代理和清单可独立选择", async t => {
  const { call, projectPath, outputDir, put } = await setup(t);
  const original = fs.readFileSync(projectPath);
  const options = { projectPath, outputDir, includeFootage: false, includeProxies: false, includeFonts: false,
    includeProject: false, includeManifest: false, fonts: ["未选的字体"], footage: [
      { path: put("原素材.mov", "footage") }, { path: put("代理.mov", "proxy"), isProxy: true }] };
  await call("package", options, 400);
  for (const key of ["includeProject", "includeFonts", "includeProxies", "includeManifest"]) {
    await call("package", { ...options, [key]: "false" }, 400);
  }
  for (const [key, file, content] of [["includeProxies", "Footage/Proxies/代理.mov", Buffer.from("proxy")],
    ["includeFootage", "Footage/原素材.mov", Buffer.from("footage")], ["includeProject", "短片.aep", original]]) {
    const result = await call("package", { ...options, packageName: key, [key]: true });
    assert.equal(result.fileCount, 1);
    assert.equal(result.totalBytes, content.length);
    assert.equal(result.counts.missingFonts, 0);
    assert.deepEqual(fs.readdirSync(result.outputDir), [file.split("/")[0]]);
    assert.deepEqual(fs.readFileSync(path.join(result.outputDir, file)), content);
  }
  const report = await call("package", { ...options, packageName: "清单", includeManifest: true });
  assert.equal(report.projectFile, null);
  assert.deepEqual(fs.readdirSync(report.outputDir).sort(), ["manifest.json", "打包清单.txt"].sort());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(report.outputDir, "manifest.json"))), report);
  assert.deepEqual(fs.readFileSync(projectPath), original);
});

test("异步复制期间仍可响应，后续素材消失时撤回已建副本并保留原目录", async t => {
  const { call, projectPath, outputDir, put } = await setup(t);
  const first = put("第一段.mov", "first"), second = put("第二段.mov", "second");
  const dest = path.join(outputDir, "已建目录");
  fs.mkdirSync(dest, { recursive: true });
  const copyFile = fs.promises.copyFile;
  const copy = t.mock.method(fs.promises, "copyFile", async (src, to, flags) => {
    assert.equal(flags, fs.constants.COPYFILE_EXCL);
    if (src === first) {
      assert.deepEqual(await call("versions"), TARGET_AE_VERSIONS);
      fs.unlinkSync(second);
    }
    return copyFile(src, to, flags);
  });
  await call("package", { projectPath, outputDir, packageName: "已建目录", footage: [first, second] }, 404);
  assert.equal(copy.mock.callCount(), 2);
  assert.deepEqual(fs.readdirSync(dest), []);
  assert.equal(fs.readFileSync(first, "utf8"), "first");
  assert.ok(fs.existsSync(projectPath));
});

test("拒绝非法文件、升版、错误类型、非法素材参数和危险输出", async t => {
  const { call, projectPath, outputDir, put } = await setup(t);
  const bad = put("伪装.aep", "RIFF");
  for (const value of [null, 1, "", "x.aep", bad, projectPath + ":stream", projectPath + "/../x.aep"]) {
    await call("inspect", { path: value }, 400);
  }
  await call("inspect", { path: projectPath + ".missing" }, 404);
  await call("inspect", { path: projectPath, expectedKind: "preset" }, 400);
  for (const extra of [{ expectedKind: "preset" }, { targetVersion: 2026 }, { targetVersion: [23] },
    { targetVersion: null }, { outputPath: "other.aep" }, { outputPath: projectPath + ".ffx" }]) {
    await call("downgrade", { inputPath: projectPath, targetVersion: 23, ...extra }, 400);
  }
  for (const extra of [{ outputDir: "." }, { packageName: "../bad" }, { includeFootage: "false" }, { fonts: [null] },
    { fonts: [{ name: "X", location: "relative.ttf" }] }, { footage: [1] }, { compSummary: [{}] }, { warnings: {} },
    { footage: [{ path: projectPath, regex: ".*" }] }, { footage: [{ path: projectPath, isSequence: "false" }] }]) {
    await call("package", { projectPath, outputDir, ...extra }, 400);
  }
  assert.equal(fs.existsSync(outputDir), false);
});

test("打开位置仅接受当前服务实际生成且仍存在的文件和目录", async t => {
  const { call, projectPath, outputDir } = await setup(t);
  const { outputPath } = await call("downgrade", { inputPath: projectPath, targetVersion: 23 });
  const report = await call("package", { projectPath, outputDir });
  const spawn = t.mock.method(childProcess, "spawn", () => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  await call("reveal", { path: projectPath }, 400);
  await call("reveal", { path: outputDir }, 400);
  assert.equal(spawn.mock.callCount(), 0);
  assert.deepEqual(await call("reveal", { path: outputPath }), { revealed: true });
  assert.deepEqual(await call("reveal", { path: report.outputDir }), { revealed: true });
  assert.deepEqual(spawn.mock.calls.map(c => c.arguments[1]), [['/select,"' + outputPath + '"'], [report.outputDir]]);
  fs.unlinkSync(outputPath);
  await call("reveal", { path: outputPath }, 404);
  assert.equal(spawn.mock.callCount(), 2);
});

test("共享素材不可访问和特殊路径逐条列为缺失，输出仍限本机，正常素材继续打包", async t => {
  const { call, projectPath, outputDir, put } = await setup(t);
  const share = "\\\\server\\share\\clip.mov", special = "\\\\.\\pipe\\video";
  const clip = put("片头.mov", "clip");
  const lstat = fs.promises.lstat;
  let checked = false;
  t.mock.method(fs.promises, "lstat", async (file, ...args) => {
    if (file !== share) return lstat(file, ...args);
    checked = true;
    throw Object.assign(new Error("共享已离线"), { code: "ENOENT" });
  });
  await call("package", { projectPath, outputDir: "\\\\server\\share\\out" }, 400);
  const report = await call("package", { projectPath, outputDir, footage: [
    { path: share, isProxy: true, itemId: 2 }, special, "relative.mov", clip,
  ] });
  assert.equal(checked, true);
  assert.deepEqual(report.footage.missing.map(row => row.sourcePath), [share, special, "relative.mov"]);
  assert.match(report.footage.missing[0].reason, /共享已离线/);
  assert.equal(report.footage.missing[0].isProxy, true);
  assert.deepEqual(report.footage.collected.map(row => row.sourcePath), [clip]);
  assert.equal(fs.readFileSync(path.join(report.outputDir, "Footage", "片头.mov"), "utf8"), "clip");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(report.outputDir, "manifest.json"))), report);
});

test("工程读取和字体名称表解析等待期间服务仍可查询版本", async t => {
  const { call, projectPath, outputDir, put } = await setup(t);
  const font = put("损坏.ttf", "not a font file");
  const open = fs.promises.open;
  const observed = [];
  t.mock.method(fs.promises, "open", async (file, ...args) => {
    if (file === projectPath || file === font) {
      observed.push(file);
      assert.deepEqual(await call("versions"), TARGET_AE_VERSIONS);
    }
    return open(file, ...args);
  });
  const result = await call("package", { projectPath, outputDir, fonts: [{ postScriptName: "InvalidFontDemo", location: font }] });
  assert.deepEqual(observed, [projectPath, font]);
  assert.equal(result.counts.missingFonts, 1);
  assert.ok(result.warnings.some(w => w.code === "FONT_LOCATION"));
});

test("可读共享文件可收集，复制前断线的共享文件仅进入缺失清单", async t => {
  const { call, projectPath, outputDir, put } = await setup(t);
  const local = put("片段.mov", "shared");
  const online = "\\\\server\\share\\online.mov", offline = "\\\\server\\share\\lost.mov";
  const shares = new Set([online, offline]);
  const io = fs.promises;
  for (const name of ["lstat", "access", "realpath", "copyFile", "open"]) {
    const original = io[name];
    t.mock.method(io, name, async (file, ...args) => {
      if (!shares.has(file)) return original(file, ...args);
      if (name === "realpath") return file;
      if (file === offline && (name === "copyFile" || name === "open")) {
        throw Object.assign(new Error("网络断开"), { code: "ENETUNREACH" });
      }
      return original(local, ...args);
    });
  }
  const report = await call("package", { projectPath, outputDir, footage: [offline, online, local] });
  assert.deepEqual(report.footage.collected.map(f => f.sourcePath), [online, local]);
  assert.equal(report.counts.missingFootage, 1);
  assert.match(report.footage.missing[0].reason, /复制时网络共享不可用/);
  assert.equal(fs.readFileSync(path.join(report.outputDir, "Footage", "online.mov"), "utf8"), "shared");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(report.outputDir, "manifest.json"))), report);
});

test("代理开关须为布尔值，离线提示使用实际素材路径并区分已缺失文件", async t => {
  const { call, projectPath, outputDir, put } = await setup(t);
  const filePath = put("片头.mov", "clip");
  const options = { projectPath, outputDir, includeFonts: false };
  await call("package", { ...options, footage: [{ filePath, useProxy: "false" }] }, 400);
  await call("inspect", { path: path.dirname(projectPath) + "/.. /fake.aep" }, 400);
  const result = await call("package", { ...options, footage: [
    { filePath, missing: true, useProxy: false }, { sourcePath: filePath + ".lost", missing: true },
  ] });
  const offline = result.warnings.filter(w => w.code === "FOOTAGE_OFFLINE");
  assert.equal(offline.length, 1);
  assert.ok(offline[0].detail.includes(filePath));
  assert.equal(result.footage.missing[0].sourcePath, filePath + ".lost");
});
