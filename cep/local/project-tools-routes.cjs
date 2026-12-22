"use strict";

const fs = require("fs").promises;
const { once } = require("events");
const path = require("path");
const childProcess = require("child_process");
const { TARGET_AE_VERSIONS, inspectAeBinary, downgradeAeBinary, packageProjectWithFonts } = require("./project-tools.cjs");

function check(value, message) {
  if (!value) throw Object.assign(new Error(message), { code: "invalid_project_input" });
}

function localPath(value) {
  check(typeof value === "string" && path.isAbsolute(value) &&
    (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(value)) &&
    !/(^|[\\/])\.\. *(?:[\\/]|$)/.test(value) && !/[:\x00-\x1f"\x7f<>|?*]/.test(value.replace(/^[a-z]:[\\/]/i, "")),
  "请选择有效的本地绝对路径。");
  return value;
}

const record = item => item && typeof item === "object" && !Array.isArray(item);
const text = item => typeof item === "string" && item.trim();

function packageInput({ projectPath, outputDir, packageName, includeProject, includeFonts, includeFootage,
  includeProxies, includeManifest, fonts = [], footage = [], compSummary = [], warnings = [] }) {
  check(packageName === undefined || typeof packageName === "string", "打包名称必须是文本。");
  check([fonts, footage, compSummary, warnings].every(Array.isArray), "字体、素材、合成和提示必须是数组。");
  for (const font of fonts) {
    if (text(font)) continue;
    check(record(font) && text(font.postScriptName || font.font || font.name || font.fullName || font.family) &&
      [font.fullName, font.family, font.style, font.location].every(v => v === undefined || typeof v === "string") &&
      (font.faceIndex == null || (Number.isInteger(font.faceIndex) && font.faceIndex >= 0)) &&
      (font.layers === undefined || (Array.isArray(font.layers) &&
        font.layers.every(layer => text(layer) || (record(layer) && text(layer.layerName))))), "字体信息无效。");
    if (font.location) localPath(font.location);
  }
  // HTTP 只接受 AE 提供的素材文件和序列标记，帧匹配规则由引擎从文件名推导。
  for (const item of footage) {
    if (typeof item === "string") continue;
    check(record(item) && [item.isSequence, item.missing, item.isProxy, item.useProxy].every(v => v === undefined || typeof v === "boolean") &&
      !["sequenceDir", "sequenceDirectory", "sequencePattern", "pattern", "regex"].some(k => k in item), "素材信息无效。");
    check(typeof (item.path ?? item.filePath ?? item.sourcePath) === "string", "素材路径必须是文本。");
  }
  check(compSummary.every(c => text(c) || (record(c) && text(c.name))), "合成信息无效。");
  check(warnings.every(w => text(w) || (record(w) && text(w.title) && text(w.detail))), "提示信息无效。");
  return { projectPath: localPath(projectPath), outputDir: localPath(outputDir), packageName,
    includeProject, includeFonts, includeFootage, includeProxies, includeManifest, fonts, footage, compSummary, warnings };
}

function createProjectTools() {
  const generated = new Map();

  async function reveal(file) {
    const directory = generated.get(file);
    check(directory !== undefined, "只能打开当前会话生成的工程工具结果。");
    const stat = await fs.lstat(file);
    check(directory ? stat.isDirectory() : stat.isFile(), "结果路径已变化。");
    check(process.platform === "win32", "仅 Windows 支持打开资源管理器。");
    const explorer = path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe");
    const child = childProcess.spawn(explorer, [directory ? file : '/select,"' + file + '"'],
      { stdio: "ignore", windowsVerbatimArguments: !directory });
    child.unref();
    await once(child, "spawn");
    return { revealed: true };
  }

  return async function handle(pathname, body) {
    try {
      switch (pathname) {
        case "/project-tools/versions": return TARGET_AE_VERSIONS;
        case "/project-tools/inspect": return await inspectAeBinary(localPath(body.path), body.expectedKind);
        case "/project-tools/downgrade": {
          localPath(body.inputPath);
          if (body.outputPath !== undefined) localPath(body.outputPath);
          check(["number", "string"].includes(typeof body.targetVersion), "请选择目标 AE 版本。");
          const result = await downgradeAeBinary(body);
          generated.set(result.outputPath, false);
          return result;
        }
        case "/project-tools/package": {
          const result = await packageProjectWithFonts(packageInput(body));
          generated.set(result.outputDir, true);
          return result;
        }
        case "/project-tools/reveal": return await reveal(localPath(body.path));
        default: throw new Error("未知的工程工具。");
      }
    } catch (error) {
      const invalid = error.code === "invalid_project_input";
      const missing = error.code === "ENOENT" || error.code === "ENOTDIR";
      const status = missing ? 404 : invalid ? 400 : error.code === "EEXIST" ? 409 : 500;
      const message = missing ? "找不到文件或目录，请核对路径。" + (error.path || "") : error.message;
      throw Object.assign(new Error(message), { status, code: invalid ? error.code : "project_tool_failed",
        committed: status === 500 ? "unknown" : false });
    }
  };
}

module.exports = { createProjectTools };
