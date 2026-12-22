"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawn } = require("node:child_process");
const { PNG } = require("pngjs");
const { writePsdBuffer } = require("ag-psd");
const paths = require("../../local/install-paths.cjs");
const cepRoot = path.resolve(__dirname, "../..");
const hashes = {
  "lama_fp32.onnx": "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6",
  "upstream-matte/python/python.exe": "7ca24f26d6e3f463419ee4f537ddd3acd312c38fe45e678cce08572f26a8bd1a",
  "upstream-matte/birefnet-lite-matting-512-fp16.ready.onnx": "bf254b3b1449f4b39d2305ca43b577f3d98f097a21c84b9de35b8aebf4293fe2",
};

async function checked(root, name) {
  const file = path.join(root, name);
  if (!fs.existsSync(file)) throw new Error("请在安装器中安装「AI 图片抠图与拆图修补」，缺少 " + name);
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== hashes[name]) throw new Error("拆图组件校验失败，请修复 " + name);
  return file;
}

function writeLayers(directory, mode) {
  function pixels(name) {
    const { width, height, data } = PNG.sync.read(fs.readFileSync(path.join(directory, name + ".png")));
    return { width, height, data };
  }
  const original = pixels("original");
  const { width, height } = original;
  const children = [{ name: "原图", hidden: true, imageData: original }];
  const background = mode === "cutout" ? null : pixels("background");
  if (background) children.push({ name: "完整背景", imageData: background });
  const foreground = pixels("foreground");
  children.push({ name: "主体", hidden: mode === "erase", imageData: pixels("plate"),
    mask: { top: 0, left: 0, right: width, bottom: height, defaultColor: 0, imageData: pixels("mask") } });
  // PSD 的合成预览必须与当前可见图层一致，避免其他应用只读到原图。
  const composite = mode === "erase" ? background : foreground;
  if (mode === "split") {
    const f = foreground.data, b = background.data;
    for (let i = 0; i < f.length; i += 4) {
      const a = f[i + 3] / 255, tail = (1 - a) * b[i + 3] / 255, opacity = a + tail;
      if (opacity > 0) {
        for (let c = 0; c < 3; c++) f[i + c] = Math.round((a * f[i + c] + tail * b[i + c]) / opacity);
      }
      f[i + 3] = Math.round(opacity * 255);
    }
  }
  fs.writeFileSync(path.join(directory, "layers.psd"),
    writePsdBuffer({ width, height, children, imageData: composite }, { noBackground: true }), { flag: "wx" });
  fs.unlinkSync(path.join(directory, "plate.png"));
}

function runWorker(executable, args, cwd) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, TEMP: cwd, TMP: cwd, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
    const child = spawn(executable, args, { windowsHide: true, cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let detail = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", s => { detail = (detail + s).slice(-1500); process.stderr.write(s); });
    }
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(detail.trim() || "处理进程退出 " + code)));
  });
}

async function split({ source, mask, mode = "split", margin = 12 }) {
  if (!["split", "erase", "cutout", "character"].includes(mode)) throw new Error("未知的拆图方式。");
  if (!Number.isInteger(margin) || margin < 0 || margin > 32) throw new Error("修补扩展距离应为 0 到 32 像素。");
  for (const input of [source, ...(mask ? [mask] : [])]) {
    if (!path.isAbsolute(input) || !fs.statSync(input).isFile()) throw new Error("请选择本地图片。");
  }
  const install = paths.resolveInstallPaths({ cepRoot });
  if (!install.configValid) throw new Error(install.configError);
  const root = path.join(install.workspaceRoot, "layers");
  fs.mkdirSync(root, { recursive: true });
  const directory = fs.mkdtempSync(path.join(root, "ying-"));
  const psd = path.join(directory, "layers.psd");
  try {
    if (mode === "character") {
      const component = path.join(cepRoot, "integrations", "character", "character.cjs");
      if (!fs.existsSync(component)) throw new Error("尚未安装角色拆分组件。");
      await runWorker(process.execPath, [component, source, directory,
        path.join(install.mediaModelsRoot, "character")], directory);
    } else {
      const media = install.mediaModelsRoot;
      const python = await checked(media, "upstream-matte/python/python.exe");
      const args = ["-B", "-I", "-X", "utf8", path.join(__dirname, "split.py"), source, directory, mode, "--margin", String(margin)];
      if (mask) args.push("--mask", mask);
      else args.push("--birefnet", await checked(media, "upstream-matte/birefnet-lite-matting-512-fp16.ready.onnx"));
      if (mode !== "cutout") args.push("--lama", await checked(path.join(media, "upstream-matte"), "lama_fp32.onnx"));
      await runWorker(python, args, directory);
      writeLayers(directory, mode);
    }
    const fd = fs.openSync(psd, "r");
    try {
      const signature = Buffer.alloc(4);
      if (fs.fstatSync(fd).size < 26 || fs.readSync(fd, signature) !== 4 || signature.toString() !== "8BPS") {
        throw new Error("未生成有效的 PSD。");
      }
    } finally { fs.closeSync(fd); }
    const receipt = { directory, psd, source, mode, margin };
    fs.writeFileSync(path.join(directory, "layers.json"), JSON.stringify(receipt, null, 2), { flag: "wx" });
    return receipt;
  } catch (error) {
    // 只回收本次未完成的处理目录。用户原始图片从不写入此目录。
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

module.exports = { split, writeLayers };
if (require.main === module) {
  const [source, mode, margin = "12", mask] = process.argv.slice(2);
  split({ source, mode, margin: Number(margin), mask }).then(data => console.log(JSON.stringify(data)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
