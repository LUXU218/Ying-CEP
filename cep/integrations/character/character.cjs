"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { resolveMediaModelsRoot } = require("../../local/install-paths.cjs");
const models = require("./models.json");
const cepRoot = path.resolve(__dirname, "../..");
const modelBytes = models.reduce((total, row) => total + row.size, 0);

function pythonForMedia() {
  const configured = resolveMediaModelsRoot({ cepRoot });
  const locations = [configured];
  // 独立发行目录可以复用标准安装的补帧运行库。自定义目录失联时不能改用旧安装。
  if (configured === path.join(cepRoot, "runtime", "media") && process.env.APPDATA) {
    locations.push(path.join(process.env.APPDATA, "Adobe", "CEP", "extensions", "AeLocalizer-CEP", "runtime", "media"));
  }
  return locations.map(root => path.join(root, "svfi", "upstream-interpolation", "python", "python.exe"))
    .find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

function status(root, python) {
  let downloadedBytes = 0;
  for (const row of models) {
    const file = path.join(root, row.file);
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
    if (size === row.size) downloadedBytes += size;
  }
  const ready = Boolean(python && downloadedBytes === modelBytes && fs.existsSync(path.join(root, "installed.json")));
  return { ready, runtime: Boolean(python), modelBytes, downloadedBytes };
}

function run(args) {
  const [command, destination, modelRoot] = args;
  const setup = ["--status", "--install", "--runtime"].includes(command);
  const base = setup ? destination : modelRoot;
  if (args.length !== (setup ? 2 : 3) || !path.isAbsolute(base)) {
    throw new Error("请提供静态图片、空输出目录和模型根目录的绝对路径，或使用 --install / --status 加模型根目录。");
  }
  const root = path.join(base, "see-through-v3");
  const python = pythonForMedia();
  if (command === "--status") {
    console.log(JSON.stringify(status(root, python)));
    return;
  }
  if (!python) throw new Error("请先在映的模型管理器中安装 AI 高帧率补帧运行库。");
  if (!setup && (!path.isAbsolute(command) || !path.isAbsolute(destination) ||
    !fs.statSync(command).isFile() ||
    fs.readdirSync(destination).length)) {
    throw new Error("角色分层需要静态图片文件和一个空的输出目录。");
  }
  fs.mkdirSync(root, { recursive: true });
  const env = {
    ...process.env, TMP: root, TEMP: root, HF_HOME: path.join(root, "hf"), TORCH_HOME: path.join(root, "torch"),
    MPLCONFIGDIR: path.join(root, "matplotlib"), HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
    OPENBLAS_NUM_THREADS: "8", MKL_NUM_THREADS: "8", OMP_NUM_THREADS: "8",
  };
  if (command !== "--runtime" && !status(root, python).ready) {
    console.log("首次下载约 13.44 GB 模型和运行依赖。10 MB/s 约需 23 分钟，慢网可能超过两小时，支持分段续传。");
  }
  console.log("使用补帧运行库 " + python);
  const child = spawn(python, ["-X", "utf8", "-B", "-u", path.join(__dirname, "run.py"), root,
    ...(setup ? [command] : [command, destination])], { cwd: __dirname, env, windowsHide: true, stdio: "inherit" });
  child.on("error", error => {
    console.error("角色分层启动失败", error.message);
    process.exitCode = 1;
  });
  child.on("exit", code => { process.exitCode = code ?? 1; });
}

if (require.main === module) {
  try { run(process.argv.slice(2)); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
