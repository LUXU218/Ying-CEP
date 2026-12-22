"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const installPaths = require("./install-paths.cjs");
const storage = require("./storage.cjs");
const { createModelRuntime } = require("./model.cjs");
const { start } = require("./index.cjs");
const { makeWorkspace, resolveWorkspaceRoot } = require("./workspace.cjs");
const { createMedia } = require("../media/jobs.cjs");

function mkTempRoot(t, prefix) {
  const base = process.env.AELOC_CEP_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function writeFileWithHash(root, relative, contents) {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
  return sha256(full);
}

test("install-paths falls back cleanly when config is missing, malformed or wrong schema", t => {
  const root = mkTempRoot(t, "install-paths-fallback-");
  const cepRoot = path.join(root, "cep");
  const localAppData = path.join(root, "localappdata");

  const missing = installPaths.resolveInstallPaths({ cepRoot, localAppData, env: {} });
  assert.equal(missing.configExists, false);
  assert.equal(missing.configValid, true);
  assert.equal(missing.workspaceRoot, path.join(localAppData, "AeLocalizer-CEP", "workspace"));
  assert.equal(missing.mediaCacheRoot, path.join(localAppData, "AeLocalizer-CEP", "media"));
  assert.equal(missing.mediaModelsRoot, path.join(cepRoot, "runtime", "media"));
  assert.equal(missing.modelsRoot, path.join(cepRoot, "runtime", "models"));
  assert.deepEqual(missing.sources, {
    workspaceRoot: "default",
    mediaCacheRoot: "default",
    mediaModelsRoot: "default",
    modelsRoot: "default",
  });

  const configFile = path.join(localAppData, "AeLocalizer-CEP", "install-paths.json");
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, "{broken json", "utf8");
  const corrupt = installPaths.resolveInstallPaths({ cepRoot, localAppData, env: {} });
  assert.equal(corrupt.configExists, true);
  assert.equal(corrupt.configValid, false);
  assert.ok(corrupt.configError);
  assert.equal(corrupt.workspaceRoot, path.join(localAppData, "AeLocalizer-CEP", "workspace"));

  fs.writeFileSync(configFile, JSON.stringify({ schemaVersion: 99, dataRoot: path.join(root, "other") }), "utf8");
  const wrongSchema = installPaths.resolveInstallPaths({ cepRoot, localAppData, env: {} });
  assert.equal(wrongSchema.configValid, false);
  assert.equal(wrongSchema.modelsRoot, path.join(cepRoot, "runtime", "models"));
});

test("install-paths derives subpaths from dataRoot and respects arg > env > config > default precedence", t => {
  const root = mkTempRoot(t, "install-paths-precedence-");
  const cepRoot = path.join(root, "cep");
  const external = path.join(root, "custom-drive", "AeLocalizerData");
  const configFile = path.join(root, "install-paths.json");
  fs.writeFileSync(configFile, "\uFEFF" + JSON.stringify({
    schemaVersion: 1,
    dataRoot: external,
    mediaCacheRoot: path.join(external, "custom-cache"),
    modelsRoot: "relative-path-ignored",
  }), "utf8");

  const fromConfig = installPaths.resolveInstallPaths({ cepRoot, configFile, env: {} });
  assert.equal(fromConfig.configValid, true);
  assert.equal(fromConfig.dataRoot, external);
  assert.equal(fromConfig.modelsRoot, path.join(external, "models"));
  assert.equal(fromConfig.mediaModelsRoot, path.join(external, "media-models"));
  assert.equal(fromConfig.workspaceRoot, path.join(external, "workspace"));
  assert.equal(fromConfig.mediaCacheRoot, path.join(external, "custom-cache"));
  assert.deepEqual(fromConfig.sources, {
    workspaceRoot: "config",
    mediaCacheRoot: "config",
    mediaModelsRoot: "config",
    modelsRoot: "config",
  });

  const envWorkspace = path.join(root, "env-ws");
  const envMedia = path.join(root, "env-media");
  const envModels = path.join(root, "env-models");
  const envLlm = path.join(root, "env-llm");
  const fromEnv = installPaths.resolveInstallPaths({
    cepRoot,
    configFile,
    env: {
      AELOC_CEP_WORKSPACE_ROOT: envWorkspace,
      AELOC_CEP_MEDIA_ROOT: envMedia,
      AELOC_CEP_MODELS_ROOT: envModels,
      AELOC_CEP_LLM_ROOT: envLlm,
    },
  });
  assert.equal(fromEnv.workspaceRoot, envWorkspace);
  assert.equal(fromEnv.mediaCacheRoot, envMedia);
  assert.equal(fromEnv.mediaModelsRoot, envModels);
  assert.equal(fromEnv.modelsRoot, envLlm);
  assert.deepEqual(fromEnv.sources, {
    workspaceRoot: "env",
    mediaCacheRoot: "env",
    mediaModelsRoot: "env",
    modelsRoot: "env",
  });

  const argWorkspace = path.join(root, "arg-ws");
  const fromArg = installPaths.resolveInstallPaths({
    cepRoot,
    configFile,
    dataRoot: argWorkspace,
    env: { AELOC_CEP_WORKSPACE_ROOT: envWorkspace },
  });
  assert.equal(fromArg.workspaceRoot, argWorkspace);
  assert.equal(fromArg.sources.workspaceRoot, "arg");
});

test("model runtime, media models and workspace follow install-paths.json and support external + bundled fallback", async t => {
  const root = mkTempRoot(t, "install-paths-runtime-");
  const cepRoot = path.join(root, "cep");
  const external = path.join(root, "ext-data");
  const configFile = path.join(root, "install-paths.json");
  fs.writeFileSync(configFile, JSON.stringify({
    schemaVersion: 1,
    dataRoot: external,
    modelsRoot: path.join(external, "models"),
    mediaModelsRoot: path.join(external, "media-models"),
    workspaceRoot: path.join(external, "workspace"),
    mediaCacheRoot: path.join(external, "cache"),
  }), "utf8");

  const prev = {
    cfg: process.env.AELOC_CEP_INSTALL_PATHS_FILE,
    ws: process.env.AELOC_CEP_WORKSPACE_ROOT,
    media: process.env.AELOC_CEP_MEDIA_ROOT,
    models: process.env.AELOC_CEP_MODELS_ROOT,
    llm: process.env.AELOC_CEP_LLM_ROOT,
    llamaExe: process.env.AELOC_CEP_LLAMA_EXE,
    qwen: process.env.AELOC_CEP_QWEN_MODEL,
    url: process.env.AELOC_CEP_LLAMA_URL,
  };
  process.env.AELOC_CEP_INSTALL_PATHS_FILE = configFile;
  delete process.env.AELOC_CEP_WORKSPACE_ROOT;
  delete process.env.AELOC_CEP_MEDIA_ROOT;
  delete process.env.AELOC_CEP_MODELS_ROOT;
  delete process.env.AELOC_CEP_LLM_ROOT;
  delete process.env.AELOC_CEP_LLAMA_EXE;
  delete process.env.AELOC_CEP_QWEN_MODEL;
  delete process.env.AELOC_CEP_LLAMA_URL;
  t.after(() => {
    for (const [envKey, val] of [
      ["AELOC_CEP_INSTALL_PATHS_FILE", prev.cfg],
      ["AELOC_CEP_WORKSPACE_ROOT", prev.ws],
      ["AELOC_CEP_MEDIA_ROOT", prev.media],
      ["AELOC_CEP_MODELS_ROOT", prev.models],
      ["AELOC_CEP_LLM_ROOT", prev.llm],
      ["AELOC_CEP_LLAMA_EXE", prev.llamaExe],
      ["AELOC_CEP_QWEN_MODEL", prev.qwen],
      ["AELOC_CEP_LLAMA_URL", prev.url],
    ]) {
      if (val === undefined) delete process.env[envKey];
      else process.env[envKey] = val;
    }
  });

  // 1. Workspace follows install-paths.json
  assert.equal(resolveWorkspaceRoot({ cepRoot }), path.join(external, "workspace"));

  // 2. Model runtime unavailable gracefully before download
  const missingModel = createModelRuntime(cepRoot);
  assert.equal(missingModel.available, false);
  await assert.rejects(() => missingModel.start(), { code: "translation_unavailable" });

  // 3. Bundled llama-server.exe + external Qwen GGUF works across directories
  writeFileWithHash(path.join(cepRoot, "runtime", "models"), "llama/llama-server.exe", "stub-exe");
  writeFileWithHash(path.join(external, "models"), "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", "stub-gguf");
  const hybridModel = createModelRuntime(cepRoot);
  assert.equal(hybridModel.available, true);
  assert.equal(hybridModel.paths.executable, path.join(cepRoot, "runtime", "models", "llama", "llama-server.exe"));
  assert.equal(hybridModel.paths.weights, path.join(external, "models", "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"));
  assert.equal(hybridModel.paths.source, "config");

  // 4. Media models load external Qwen3-ASR + bundled fallback whisper
  const extMedia = path.join(external, "media-models");
  const asrExe = writeFileWithHash(extMedia, "asr/audiocpp_cli.exe", "asr-exe");
  const asrWeight = writeFileWithHash(extMedia, "asr/qwen3-asr-0.6b-q8_0.gguf", "asr-weight");
  const asrAlign = writeFileWithHash(extMedia, "asr/qwen3-forced-aligner-0.6b-q8_0.gguf", "asr-align");
  fs.writeFileSync(path.join(extMedia, "models.asr.lock.json"), JSON.stringify({
    schemaVersion: 1,
    preferred: "qwen3Asr",
    models: {
      qwen3Asr: {
        version: "test-asr",
        source: "test",
        license: "Apache-2.0",
        executable: "asr/audiocpp_cli.exe",
        weight: "asr/qwen3-asr-0.6b-q8_0.gguf",
        config: "asr/qwen3-forced-aligner-0.6b-q8_0.gguf",
        files: {
          "asr/audiocpp_cli.exe": asrExe,
          "asr/qwen3-asr-0.6b-q8_0.gguf": asrWeight,
          "asr/qwen3-forced-aligner-0.6b-q8_0.gguf": asrAlign,
        },
      },
    },
  }));

  const bundledMedia = path.join(cepRoot, "runtime", "media");
  const whisperExe = writeFileWithHash(bundledMedia, "upstream-whisper/whisper-cli.exe", "w-exe");
  const whisperWeight = writeFileWithHash(bundledMedia, "upstream-whisper/ggml-tiny.bin", "w-bin");
  fs.writeFileSync(path.join(bundledMedia, "models.lock.json"), JSON.stringify({
    models: {
      whisper: {
        version: "test-whisper",
        source: "test",
        license: "MIT",
        executable: "upstream-whisper/whisper-cli.exe",
        weight: "upstream-whisper/ggml-tiny.bin",
        files: {
          "upstream-whisper/whisper-cli.exe": whisperExe,
          "upstream-whisper/ggml-tiny.bin": whisperWeight,
        },
      },
    },
  }));

  // Stub ffmpeg/ffprobe files so createMedia treats tools as present
  writeFileWithHash(bundledMedia, "ffmpeg.exe", "stub");
  writeFileWithHash(bundledMedia, "ffprobe.exe", "stub");
  const media = createMedia({ cepRoot });
  try {
    assert.equal(media.dataRoot, path.join(external, "cache"));
    assert.equal(media.modelsRoot, extMedia);
    assert.equal(media.features.qwen3Asr.available, true);
    assert.equal(media.features.whisper.available, true);
    assert.equal(media.features.transcribe.provider, "Qwen3-ASR-0.6B");
    assert.equal(media.features.audioSeparate.available, false);
  } finally {
    await media.close();
  }
});

test("storage HTTP endpoints report sizes, safely clear only caches, and protect active jobs & user data", async t => {
  const root = mkTempRoot(t, "install-paths-storage-http-");
  const cepRoot = path.join(root, "cep");
  const external = path.join(root, "data-disk");
  const configFile = path.join(root, "install-paths.json");
  const fakeManager = path.join(external, "AeLocalizerSetup.exe");
  fs.mkdirSync(external, { recursive: true });
  fs.writeFileSync(fakeManager, "MZ-stub");
  fs.writeFileSync(configFile, JSON.stringify({
    schemaVersion: 1,
    dataRoot: external,
    installerExecutable: fakeManager,
  }), "utf8");

  const prevCfg = process.env.AELOC_CEP_INSTALL_PATHS_FILE;
  const prevWs = process.env.AELOC_CEP_WORKSPACE_ROOT;
  const prevMedia = process.env.AELOC_CEP_MEDIA_ROOT;
  const prevModels = process.env.AELOC_CEP_MODELS_ROOT;
  const prevLlm = process.env.AELOC_CEP_LLM_ROOT;
  process.env.AELOC_CEP_INSTALL_PATHS_FILE = configFile;
  delete process.env.AELOC_CEP_WORKSPACE_ROOT;
  delete process.env.AELOC_CEP_MEDIA_ROOT;
  delete process.env.AELOC_CEP_MODELS_ROOT;
  delete process.env.AELOC_CEP_LLM_ROOT;
  t.after(() => {
    for (const [k, v] of [
      ["AELOC_CEP_INSTALL_PATHS_FILE", prevCfg],
      ["AELOC_CEP_WORKSPACE_ROOT", prevWs],
      ["AELOC_CEP_MEDIA_ROOT", prevMedia],
      ["AELOC_CEP_MODELS_ROOT", prevModels],
      ["AELOC_CEP_LLM_ROOT", prevLlm],
    ]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // Seed files in models, workspace user data, workspace caches, completed media job, and active media job
  writeFileWithHash(path.join(external, "models"), "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", Buffer.alloc(4096, 1));
  writeFileWithHash(path.join(external, "media-models"), "asr/model.bin", Buffer.alloc(2048, 2));
  const wsRoot = path.join(external, "workspace");
  const userState = path.join(wsRoot, "workspace.json");
  writeFileWithHash(wsRoot, "workspace.json", JSON.stringify({ paths: [], metadata: {}, tutorials: {} }));
  writeFileWithHash(wsRoot, "previews/demo.mp4", Buffer.alloc(1500, 3));
  writeFileWithHash(wsRoot, "thumbnails/thumb.jpg", Buffer.alloc(500, 4));

  const media = createMedia({ cepRoot });
  const completedId = "a".repeat(32);
  const runningId = "b".repeat(32);
  writeFileWithHash(path.join(media.dataRoot, "jobs", completedId), "job.json", JSON.stringify({
    id: completedId,
    kind: "audio",
    state: "completed",
    createdAt: new Date().toISOString(),
  }));
  writeFileWithHash(path.join(media.dataRoot, "jobs", completedId), "out.wav", Buffer.alloc(3000, 5));
  writeFileWithHash(path.join(media.dataRoot, "jobs", runningId), "job.json", JSON.stringify({
    id: runningId,
    kind: "audio",
    state: "running",
    ownerPid: process.pid,
    ownerInstanceId: media.runtimeInstanceId,
    ownerRegistered: true,
    createdAt: new Date().toISOString(),
  }));
  writeFileWithHash(path.join(media.dataRoot, "jobs", runningId), "partial.wav", Buffer.alloc(1200, 6));

  const runtime = await start({ cepRoot, media });
  try {
    const headers = { Authorization: "Bearer " + runtime.token, "Content-Type": "application/json" };

    const infoRes = await fetch(runtime.baseUrl + "/storage/info", { headers });
    assert.equal(infoRes.status, 200);
    const { data: info } = await infoRes.json();
    assert.equal(info.paths.dataRoot, external);
    assert.equal(info.sources.workspaceRoot, "config");
    assert.equal(info.sources.mediaCacheRoot, "config");
    assert.equal(info.usage.llmModelsBytes, 4096);
    assert.equal(info.usage.mediaModelsBytes, 2048);
    assert.equal(info.usage.previewsBytes, 1500);
    assert.equal(info.usage.thumbnailsBytes, 500);
    assert.ok(info.usage.mediaJobsBytes >= 4200);
    assert.equal(info.manager.available, true);
    assert.equal(info.manager.path, fakeManager);
    assert.equal(info.packs.length, 5);

    // Clear caches
    const clearRes = await fetch(runtime.baseUrl + "/storage/clear-cache", { method: "POST", headers, body: "{}" });
    assert.equal(clearRes.status, 200);
    const { data: cleaned } = await clearRes.json();
    assert.equal(cleaned.removedFiles, 2);
    assert.equal(cleaned.removedJobs, 1);
    assert.equal(cleaned.skippedActiveJobs, 1);
    assert.ok(cleaned.freedBytes >= 5000);
    // User workspace data & active job & models MUST remain intact
    assert.equal(fs.existsSync(userState), true);
    assert.equal(fs.existsSync(path.join(media.dataRoot, "jobs", runningId, "partial.wav")), true);
    assert.equal(fs.existsSync(path.join(media.dataRoot, "jobs", completedId)), false);
    assert.equal(fs.existsSync(path.join(external, "models", "Qwen3-4B-Instruct-2507-Q4_K_M.gguf")), true);

    // Reject invalid open-dir targets (path injection defense)
    const badOpen = await fetch(runtime.baseUrl + "/storage/open-dir", {
      method: "POST",
      headers,
      body: JSON.stringify({ target: "C:\\Windows\\System32" }),
    });
    assert.equal(badOpen.status, 400);
    assert.equal((await badOpen.json()).error.code, "invalid_storage_target");
  } finally {
    await runtime.close();
  }
});

test("storage totals exclude links and requested folders, and report partial results", async t => {
  const root = mkTempRoot(t, "storage-totals-");
  const dir = path.join(root, "data");
  writeFileWithHash(dir, "first", "12");
  writeFileWithHash(dir, "nested/second", "345");
  writeFileWithHash(dir, "previews/excluded", "6789");
  writeFileWithHash(root, "unrelated/keep", "private");
  fs.symlinkSync(path.join(root, "unrelated"), path.join(dir, "link"), "junction");
  assert.deepEqual(await storage.directoryUsage(dir, { excludeNames: ["previews"] }), { bytes: 5, truncated: false });
  assert.deepEqual(await storage.directoryUsage(dir), { bytes: 9, truncated: false });
  assert.equal((await storage.directoryUsage(dir, { maxEntries: 1 })).truncated, true);
  assert.deepEqual(await storage.directoryUsage(path.join(root, "missing")), { bytes: 0, truncated: false });
  const workspace = makeWorkspace({ cepRoot: root, dataRoot: path.join(root, "workspace") });
  fs.mkdirSync(path.join(root, "workspace"), { recursive: true });
  fs.symlinkSync(path.join(root, "unrelated"), path.join(root, "workspace", "previews"), "junction");
  assert.equal((await workspace.clearCaches()).skippedFiles, 1);
  assert.equal(fs.readFileSync(path.join(root, "unrelated", "keep"), "utf8"), "private");
});

test("cache cleanup retains unrecognized and partially published media jobs", async t => {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "storage-unpublished-"));
  const media = createMedia({ cepRoot: root, dataRoot: root, ffmpeg: path.join(root, "absent") });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const unknown = "e".repeat(32);
  for (const name of ["a", "b", "e"]) writeFileWithHash(root, `jobs/${name.repeat(32)}/output`, "in use");
  writeFileWithHash(root, `jobs/${"b".repeat(32)}/job.json`, "{");
  writeFileWithHash(root, `jobs/${unknown}/job.json`, JSON.stringify({ id: unknown, kind: "audio", state: "initializing" }));
  assert.deepEqual(await media.clearCache(), { freedBytes: 0, removedJobs: 0, skippedJobs: 3, skippedActiveJobs: 0 });
  for (const name of ["a", "b", "e"]) {
    assert.equal(fs.readFileSync(path.join(root, "jobs", name.repeat(32), "output"), "utf8"), "in use");
  }
});

test("opening a storage location resolves current paths without walking model or cache trees", async t => {
  const root = mkTempRoot(t, "open-storage-");
  const options = { cepRoot: root, dataRoot: path.join(root, "state") };
  const runtime = await start(options);
  t.after(() => runtime.close());
  const walk = t.mock.method(fs.promises, "readdir");
  const open = t.mock.method(storage, "openStorageDirectory", (key, paths) => ({ key, path: paths.workspaceRoot }));
  const response = await fetch(runtime.baseUrl + "/storage/open-dir", {
    method: "POST", headers: { Authorization: "Bearer " + runtime.token, "Content-Type": "application/json" },
    body: JSON.stringify({ target: "workspace" }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, { key: "workspace", path: resolveWorkspaceRoot(options) });
  assert.equal(open.mock.callCount(), 1);
  assert.equal(walk.mock.callCount(), 0);
});

test("a standalone CEP can open its bundled manager without overriding the installed manager", t => {
  const root = mkTempRoot(t, "bundled-manager-");
  const cepRoot = path.join(root, "extension");
  const configFile = path.join(root, "install-paths.json");
  const options = { cepRoot, configFile, localAppData: root, env: {} };
  const bundled = path.join(cepRoot, "runtime", "installer", "AeLocalizerSetup.exe");
  const installed = path.join(root, "custom", "AeLocalizerSetup.exe");
  assert.equal(installPaths.findInstallerExecutable(options), undefined);
  writeFileWithHash(cepRoot, "runtime/installer/AeLocalizerSetup.exe", "bundled");
  assert.equal(installPaths.findInstallerExecutable(options), bundled);
  assert.equal(fs.existsSync(configFile), false);
  writeFileWithHash(root, "custom/AeLocalizerSetup.exe", "installed");
  fs.writeFileSync(configFile, JSON.stringify({
    schemaVersion: installPaths.SCHEMA_VERSION,
    installerExecutable: installed,
  }));
  assert.equal(installPaths.findInstallerExecutable(options), installed);
});

test("storage openStorageDirectory and launchInstallerManager validate targets and spawn safely", async t => {
  const root = mkTempRoot(t, "install-paths-launch-");
  const spawned = [];
  const fakeSpawn = (bin, args, opts) => {
    spawned.push({ bin, args, opts });
    const listeners = {};
    return {
      once(event, fn) { listeners[event] = fn; if (event === "spawn") setImmediate(fn); },
      unref() {},
    };
  };

  const targetDir = path.join(root, "missing-leaf");
  const openRes = await storage.openStorageDirectory("dataRoot", { dataRoot: targetDir }, fakeSpawn);
  assert.equal(openRes.opened, true);
  assert.equal(openRes.path, root);
  assert.equal(spawned.length, 1);

  const exe = path.join(root, "AeLocalizerSetup.exe");
  fs.writeFileSync(exe, "stub");
  const launchRes = await storage.launchInstallerManager({
    cepRoot: path.join(root, "cep"),
    env: { AELOC_CEP_INSTALLER_EXE: exe },
    spawn: fakeSpawn,
  });
  assert.equal(launchRes.launched, true);
  assert.equal(launchRes.path, exe);
  assert.deepEqual(spawned[1].args, ["--manage"]);

  await assert.rejects(
    () => storage.launchInstallerManager({
      cepRoot: path.join(root, "isolated", "cep"),
      configFile: path.join(root, "none.json"),
      env: { LOCALAPPDATA: path.join(root, "empty-local") },
      spawn: fakeSpawn,
    }),
    { code: "manager_missing" }
  );
});

test("安装配置拒绝上级目录和盘根，查找管理器可复用同一次配置读取", t => {
  const root = mkTempRoot(t, "install-paths-snapshot-");
  const dataRoot = path.join(root, "data");
  const configFile = path.join(root, "paths.json");
  const options = { configFile, localAppData: root, env: {} };
  const manager = path.join(dataRoot, installPaths.INSTALLER_FILE_NAME);
  writeFileWithHash(dataRoot, installPaths.INSTALLER_FILE_NAME, "manager");
  fs.writeFileSync(configFile, JSON.stringify({
    schemaVersion: 1, dataRoot, mediaCacheRoot: path.parse(root).root, workspaceRoot: dataRoot + "/../other",
  }));
  const reads = t.mock.method(fs, "readFileSync");
  const paths = installPaths.resolveInstallPaths(options);
  assert.equal(paths.workspaceRoot, path.join(dataRoot, "workspace"));
  assert.equal(paths.mediaCacheRoot, path.join(dataRoot, "cache"));
  assert.equal(installPaths.findInstallerExecutable(options, paths), manager);
  assert.equal(reads.mock.callCount(), 1);
});

test("工作区与模型目录嵌套或共用时，每个文件只计一次，预设引用归到工作区", async t => {
  const root = mkTempRoot(t, "storage-overlap-");
  const modelsRoot = path.join(root, "models"), mediaModelsRoot = path.join(modelsRoot, "media");
  writeFileWithHash(root, "previews/preset-keep.png", "12");
  writeFileWithHash(root, "previews/temp.mp4", "345");
  writeFileWithHash(modelsRoot, "weights.gguf", "6789");
  writeFileWithHash(mediaModelsRoot, "matte.bin", "abcde");
  const options = { workspaceRoot: root, modelsRoot, mediaModelsRoot, mediaCacheRoot: path.join(root, "cache"),
    configFile: path.join(root, "missing.json"), env: { LOCALAPPDATA: root } };
  const { usage } = await storage.getStorageInfo(options);
  assert.deepEqual([usage.workspaceDataBytes, usage.cacheBytes, usage.llmModelsBytes, usage.mediaModelsBytes], [2, 3, 4, 5]);
  assert.equal(usage.totalBytes, 14);
  const same = await storage.getStorageInfo({ ...options, mediaModelsRoot: modelsRoot });
  assert.deepEqual([same.usage.llmModelsBytes, same.usage.mediaModelsBytes, same.usage.totalBytes], [9, 0, 14]);
});

test("本地模型权重为空文件或目录时不报告可用", async t => {
  const root = mkTempRoot(t, "model-incomplete-");
  for (const key of ["AELOC_CEP_LLAMA_URL", "AELOC_CEP_LLAMA_EXE", "AELOC_CEP_QWEN_MODEL"]) {
    const previous = process.env[key];
    if (previous !== undefined) t.after(() => { process.env[key] = previous; });
    delete process.env[key];
  }
  const weight = path.join(root, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf");
  writeFileWithHash(root, "llama/llama-server.exe", "stub");
  fs.writeFileSync(weight, "");
  const model = createModelRuntime(root, { modelsRoot: root });
  assert.equal(model.available, false);
  await assert.rejects(model.start(), { code: "translation_unavailable" });
  fs.unlinkSync(weight);
  fs.mkdirSync(weight);
  assert.equal(createModelRuntime(root, { modelsRoot: root }).available, false);
});
