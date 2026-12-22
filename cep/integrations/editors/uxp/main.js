"use strict";

const premiere = require("premierepro");
const storage = require("uxp").storage.localFileSystem;
const ui = id => document.getElementById(id);
let bundle;

function handle(id, action) {
  ui(id).addEventListener("click", async () => {
    for (const key of ["choose", "import", "mark", "link"]) ui(key).disabled = true;
    ui("status").textContent = "处理中…";
    try {
      ui("status").textContent = await action() || "";
    } catch (error) {
      ui("status").textContent = error.message || String(error);
    } finally {
      ui("choose").disabled = ui("link").disabled = false;
      ui("import").disabled = !bundle?.paths.length && !bundle?.sequences.length;
      ui("mark").disabled = !bundle?.markers.length;
    }
  });
}

async function project() {
  const current = await premiere.Project.getActiveProject();
  if (!current) throw Error("请先打开 Premiere Pro 工程。");
  return current;
}

async function sequenceSource(folder, item) {
  const match = typeof item.firstFrame === "string" && /^(\d{3,}-matte)\/frame-00000001\.png$/.exec(item.firstFrame);
  if (!match || !Number.isSafeInteger(item.frames) || item.frames < 1 || item.frames > 99999999 ||
      !Number.isFinite(item.frameRate) || item.frameRate <= 0 || item.alpha !== true)
    throw Error("交接包抠图序列信息无效。");
  const dir = await folder.getEntry(match[1]);
  if (!dir.isFolder) throw Error("找不到抠图序列目录 " + match[1]);
  const files = new Map();
  for (const entry of await dir.getEntries()) {
    if (entry.isFile && /^frame-\d{8}\.png$/i.test(entry.name)) files.set(entry.name, entry.nativePath);
  }
  for (let i = 1; i <= item.frames; i++) {
    const name = "frame-" + String(i).padStart(8, "0") + ".png";
    if (!files.has(name)) throw Error("交接包缺少 " + match[1] + "/" + name);
  }
  if (files.size !== item.frames) throw Error("抠图序列的实际帧数与清单不一致：" + match[1]);
  return { name: match[1], path: files.get("frame-00000001.png"), frameRate: item.frameRate };
}

handle("choose", async () => {
  const folder = await storage.getFolder();
  if (!folder) return;
  bundle = null;
  ui("info").textContent = "尚未选择交接包";
  const file = await folder.getEntry("ying.json");
  const { version, media, markers } = JSON.parse(await file.read());
  if (version !== 1 || !Array.isArray(media) || !Array.isArray(markers)) throw Error("交接包格式无效。");
  const paths = [], sequences = [];
  for (const item of media) {
    if (item.kind === "sequence") {
      sequences.push(await sequenceSource(folder, item));
      continue;
    }
    if (typeof item.name !== "string" || !/^\d{3,}-[^\\\/:\x00-\x1f]+\.(mp4|mov|m4v|mxf|avi|mkv|webm|wav|mp3|flac|aiff?|aac|m4a|ogg|png|jpe?g|tiff?|webp|bmp|gif|psd|exr|srt)$/i.test(item.name))
      throw Error("交接包文件名无效。");
    const entry = await folder.getEntry(item.name);
    if (!entry.isFile) throw Error("找不到 " + item.name);
    paths.push(entry.nativePath);
  }
  if (markers.some(m => !Number.isFinite(m.time) || m.time < 0 || !["cut", "beat"].includes(m.type)))
    throw Error("交接包时间点无效。");
  bundle = { paths, sequences, markers };
  ui("info").textContent = folder.name + " · " + (paths.length + sequences.length) + " 项 · " + markers.length + " 个标记";
});

async function importSequence(current, bin, source) {
  // 同一素材箱可能已有同名帧，只调整这次导入的项目。
  const folder = premiere.FolderItem?.cast(bin);
  const before = folder && new Set((await folder.getItems()).map(item => item.getId()));
  if (!await current.importFiles([source.path], false, bin, true))
    throw Error("图像序列导入失败：" + source.name);
  if (!folder || !premiere.ClipProjectItem) return false;
  const added = (await folder.getItems()).filter(item => !before.has(item.getId()));
  if (added.length !== 1) return false;
  const clip = premiere.ClipProjectItem.cast(added[0]);
  const path = await clip?.getMediaFilePath?.();
  if (!path || path.replace(/\\/g, "/") !== source.path.replace(/\\/g, "/")) return false;
  const matches = async () => {
    const info = await clip.getFootageInterpretation?.();
    return Math.abs(info?.getFrameRate?.() - source.frameRate) < 0.0001;
  };
  if (await matches()) return true;
  if (!clip.createSetOverrideFrameRateAction) return false;
  let ok;
  current.lockedAccess(() => {
    ok = current.executeTransaction(transaction => {
      transaction.addAction(clip.createSetOverrideFrameRateAction(source.frameRate));
    }, "映 · 解释图像序列帧率");
  });
  return ok && await matches();
}

handle("import", async () => {
  const current = await project();
  const bin = await current.getInsertionBin();
  if (bundle.paths.length && !await current.importFiles(bundle.paths, false, bin, false))
    throw Error("部分素材可能未导入，请检查格式。");
  const manual = [];
  for (const source of bundle.sequences) {
    if (!await importSequence(current, bin, source)) manual.push(source.name + " " + source.frameRate + " fps");
  }
  if (manual.length) return "已导入，请在「修改 > 解释素材」核对帧率：" + manual.join("、");
  return "已导入当前素材箱";
});

handle("mark", async () => {
  const current = await project();
  const sequence = await current.getActiveSequence();
  if (!sequence) throw Error("请先打开目标序列。");
  const collection = await premiere.Markers.getMarkers(sequence);
  const existing = new Set(collection.getMarkers().map(marker =>
    marker.getName() + ":" + marker.getStart().seconds.toFixed(5)));
  const additions = [];
  for (const marker of bundle.markers) {
    const name = marker.type === "beat" ? "映 · 节拍" : "映 · 切点";
    const id = name + ":" + marker.time.toFixed(5);
    if (existing.has(id)) continue;
    existing.add(id);
    additions.push({ name, time: marker.time });
  }
  if (!additions.length) return "标记已存在";
  let ok;
  current.lockedAccess(() => {
    ok = current.executeTransaction(transaction => {
      for (const { name, time } of additions) {
        transaction.addAction(collection.createAddMarkerAction(name, premiere.Marker.MARKER_TYPE_COMMENT,
          premiere.TickTime.createWithSeconds(time), premiere.TickTime.createWithSeconds(0), ""));
      }
    }, "映 · 写入节拍和切点");
  });
  if (!ok) throw Error("序列标记写入失败。");
  return "已写入 " + additions.length + " 个标记";
});

handle("link", async () => {
  const file = await storage.getFileForOpening({ types: ["aep"] });
  if (!file) return;
  const current = await project();
  if (!await current.importAllAEComps(file.nativePath, await current.getInsertionBin()))
    throw Error("链接失败，请检查 AE 与 Premiere Pro 版本及工程文件。");
  return "已导入工程合成";
});
