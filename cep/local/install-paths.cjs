"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const SCHEMA_VERSION = 1;
const PRODUCT_DIR = "AeLocalizer-CEP";
const CONFIG_FILE_NAME = "install-paths.json";
const INSTALLER_FILE_NAME = "AeLocalizerSetup.exe";

const subdirectories = {
  modelsRoot: "models", mediaModelsRoot: "media-models", workspaceRoot: "workspace", mediaCacheRoot: "cache",
};

function rawPath(value) {
  return typeof value === "string" && value.trim() && !value.includes("\0") ? value : undefined;
}

function normalizeAbsolutePath(value) {
  if (!rawPath(value) || !path.isAbsolute(value)) return undefined;
  // Windows 以单个反斜杠开头的路径仍依赖当前盘符。
  if (process.platform === "win32" && path.parse(value).root.length === 1) return undefined;
  return path.resolve(value);
}

function appData(localAppData, env) {
  return rawPath(localAppData) || rawPath(env && env.LOCALAPPDATA);
}

function defaultConfigFile({ configFile, localAppData, env = process.env } = {}) {
  return normalizeAbsolutePath(configFile) || normalizeAbsolutePath(env && env.AELOC_CEP_INSTALL_PATHS_FILE) ||
    path.resolve(appData(localAppData, env) || os.homedir(), PRODUCT_DIR, CONFIG_FILE_NAME);
}

function readInstallPaths(options = {}) {
  const configFile = defaultConfigFile(options);
  const paths = {};
  const invalid = error => ({ configFile, exists: true, valid: false, error, paths });
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configFile, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT") return { configFile, exists: false, valid: true, paths };
    if (error instanceof SyntaxError) return invalid("路径配置文件 JSON 格式无效，已自动回退到默认路径。");
    return invalid("无法读取路径配置文件：" + error.message);
  }
  if (!config || config.schemaVersion !== SCHEMA_VERSION) {
    return invalid("路径配置文件版本不受支持，已自动回退到默认路径。");
  }

  // 与安装器一致，配置中的数据目录不能是盘根，也不能跨上级目录。
  for (const key of ["dataRoot", ...Object.keys(subdirectories), "installerExecutable"]) {
    const value = config[key];
    if (value == null || value === "") continue;
    const dir = normalizeAbsolutePath(value);
    if (dir && dir !== path.parse(dir).root && !/(^|[\\/])\.\.([\\/]|$)/.test(value)) paths[key] = dir;
    else console.warn("AeLocalizer ignored an invalid install path", key);
  }
  if (paths.dataRoot) {
    for (const [key, name] of Object.entries(subdirectories)) {
      if (!paths[key]) paths[key] = path.join(paths.dataRoot, name);
    }
  }
  if (typeof config.updatedAt === "string" && config.updatedAt) paths.updatedAt = config.updatedAt;
  return { configFile, exists: true, valid: true, paths };
}

function resolveInstallPaths(options = {}) {
  const { cepRoot, localAppData, env = process.env } = options;
  const config = readInstallPaths(options);
  const { paths } = config;
  const base = appData(localAppData, env);
  const cep = rawPath(cepRoot);
  const product = path.resolve(base || cep || os.homedir(), PRODUCT_DIR);
  const sources = {};

  function select(key, arg, variable, fallback) {
    const override = rawPath(arg) || rawPath(env && env[variable]);
    if (override) {
      sources[key] = override === arg ? "arg" : "env";
      return path.resolve(override);
    }
    sources[key] = paths[key] ? "config" : "default";
    return paths[key] || fallback;
  }

  // 服务的 dataRoot、modelsRoot 参数分别指工作区、媒体模型目录。
  const workspaceRoot = select("workspaceRoot", options.dataRoot, "AELOC_CEP_WORKSPACE_ROOT", path.join(product, "workspace"));
  const mediaCacheRoot = select("mediaCacheRoot", options.mediaRoot, "AELOC_CEP_MEDIA_ROOT", path.join(product, "media"));
  const mediaModelsRoot = select("mediaModelsRoot", options.modelsRoot, "AELOC_CEP_MODELS_ROOT", cep && path.resolve(cep, "runtime", "media"));
  const modelsRoot = select("modelsRoot", options.llmModelsRoot, "AELOC_CEP_LLM_ROOT", cep && path.resolve(cep, "runtime", "models"));
  const dataRoot = paths.dataRoot ||
    (sources.mediaModelsRoot === "config" && path.dirname(mediaModelsRoot)) ||
    (sources.workspaceRoot === "config" && path.dirname(workspaceRoot)) ||
    path.resolve(base || os.homedir(), PRODUCT_DIR);

  return {
    configFile: config.configFile, configExists: config.exists, configValid: config.valid,
    ...(config.error ? { configError: config.error } : {}),
    dataRoot, workspaceRoot, mediaCacheRoot, mediaModelsRoot, modelsRoot, sources,
    installerExecutable: paths.installerExecutable, updatedAt: paths.updatedAt,
  };
}

function resolveWorkspaceRoot(options = {}) {
  const paths = resolveInstallPaths(options);
  if (!paths.configValid) console.warn("AeLocalizer workspace configuration", paths.configError);
  return paths.workspaceRoot;
}

function resolveMediaCacheRoot(options = {}) {
  return resolveInstallPaths({ ...options, mediaRoot: options.mediaRoot || options.dataRoot }).mediaCacheRoot;
}

function resolveMediaModelsRoot(options = {}) {
  return resolveInstallPaths(options).mediaModelsRoot;
}

function resolveLlmModelsRoot(options = {}) {
  return resolveInstallPaths({ ...options, llmModelsRoot: options.llmModelsRoot || options.modelsRoot }).modelsRoot;
}

function findInstallerExecutable(options = {}, resolved = resolveInstallPaths(options)) {
  const { cepRoot, localAppData, env = process.env } = options;
  const cep = rawPath(cepRoot);
  const candidates = new Set([
    normalizeAbsolutePath(env && env.AELOC_CEP_INSTALLER_EXE),
    resolved.installerExecutable,
    path.join(resolved.dataRoot, INSTALLER_FILE_NAME),
    path.resolve(appData(localAppData, env) || os.homedir(), PRODUCT_DIR, INSTALLER_FILE_NAME),
    cep && path.resolve(cep, "runtime", "installer", INSTALLER_FILE_NAME),
    cep && path.resolve(cep, "..", INSTALLER_FILE_NAME),
  ]);
  for (const file of candidates) {
    if (!file || path.extname(file).toLowerCase() !== ".exe") continue;
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        console.warn("AeLocalizer cannot inspect installer", error.message);
      }
    }
  }
}

module.exports = {
  SCHEMA_VERSION, CONFIG_FILE_NAME, INSTALLER_FILE_NAME, defaultConfigFile, normalizeAbsolutePath, readInstallPaths,
  resolveInstallPaths, resolveWorkspaceRoot, resolveMediaCacheRoot, resolveMediaModelsRoot, resolveLlmModelsRoot,
  findInstallerExecutable,
};
