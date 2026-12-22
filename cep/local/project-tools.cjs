"use strict";

const fs = require("fs");
const path = require("path");
const { TextDecoder, promisify } = require("util");
const execFile = promisify(require("child_process").execFile);
const io = fs.promises;
const yieldToLoop = () => new Promise(resolve => setImmediate(resolve));

// 本机样本的格式号对，次号取对应的实际构建，不代表该年度所有补丁。
// Egg! 的 head+0/+2 为 u16be，FaFX 的 head+4/+8 为 u32be。
// 2019 到 2022 共用 93，不能用年份减常数计算。构建字和 svap 均保留来源信息。
const TARGET_AE_VERSIONS = Object.freeze([
  [2018, 15, 92, 6], [2019, 16, 93, 5], [2020, 17, 93, 20],
  [2021, 18, 93, 27], [2022, 22, 93, 43], [2023, 23, 94, 1],
  [2024, 24, 95, 1], [2025, 25, 96, 1], [2026, 26, 97, 7], [2027, 27, 98, 6],
].map(([year, major, fileFormatVersion, fileFormatMinor]) => Object.freeze({
  year, major, fileFormatVersion, fileFormatMinor,
  label: "AE " + (year < 2020 ? "CC " : "") + year + " (" + major + ".x)",
})));

function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: "invalid_project_input" });
}

function absolute(value) {
  check(typeof value === "string" && value.trim() && !value.includes("\0"), "需要有效的文件路径");
  check(!/(^|[\\/])\.\. *(?:[\\/]|$)/.test(value) && !value.replace(/^[a-z]:[\\/]/i, "").includes(":"),
    "路径不能包含上级目录或备用数据流");
  return path.resolve(value);
}

function safeName(name) {
  check(typeof name === "string" && name.trim() && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name), "无效的文件或目录名 " + name);
  return name;
}

async function statIfPresent(file) {
  try { return await io.lstat(file); }
  catch (err) { if (err.code !== "ENOENT") throw err; }
}

async function regular(file, checkAccess = false) {
  const stat = await io.lstat(file);
  check(stat.isFile() && Number.isSafeInteger(stat.size), "需要普通文件，不能使用链接或目录 " + file);
  if (checkAccess) await io.access(file, fs.constants.R_OK);
  return stat;
}

// 先按已校验的长度分配一次。短读时只补齐未读部分，未填满的缓冲区不会返回。
async function readRange(fd, at, size) {
  const data = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await fd.read(data, offset, Math.min(1024 * 1024, size - offset), at + offset);
    check(bytesRead, "读取时文件被截断");
    offset += bytesRead;
  }
  return data;
}

function targetFor(value) {
  const m = /^(?:AE\s*)?(?:CC\s*)?(\d{2}|\d{4})(?:\.(?:0|x))?$/i.exec(String(value?.major ?? value).trim());
  const target = m && TARGET_AE_VERSIONS.find(v => v.major === +m[1] || v.year === +m[1]);
  check(target, "不支持的 AE 目标版本");
  return target;
}

function buildInfo(word) {
  return {
    major: ((word >>> 26) & 31) * 8 + ((word >>> 19) & 7),
    minor: (word >>> 15) & 15, bugfix: (word >>> 11) & 15, build: word & 255,
    hex: word.toString(16).padStart(8, "0"),
  };
}

function versionFor(major, minor, creator) {
  check(major >= 68 && major <= 98 && minor <= 65535, "无法识别 head 文件格式版本");
  const candidates = TARGET_AE_VERSIONS.filter(v => v.fileFormatVersion === major);
  let match = candidates.length === 1 ? candidates[0] : candidates.find(v => v.fileFormatMinor === minor);
  if (!match && major === 93) {
    // 官方 FaFX 的 XMP 对应 93.4 和 93.31/38/40/42，2022 的 secret.aep 为 93.29。
    // 预设无保存程序构建字，其余共享主号且次号未经确认时，保留歧义。
    const release = minor === 4 ? 16 : [29, 31, 38, 40, 42].includes(minor) ? 22 : creator?.major;
    match = candidates.find(v => v.major === release);
  }
  return {
    major: match?.major ?? null, year: match?.year ?? null,
    label: match?.label ?? (major === 93 ? "AE 2019–2022" : "早于 AE CC 2018") + " (格式 " + major + "." + minor + ")",
    fileFormatVersion: major, fileFormatMinor: minor,
  };
}

function warning(code, title, detail, minVersion = null) {
  return { code, level: "warning", title, detail, minVersion };
}

const risks = [
  ["MODEL_3D", "3D 模型", "旧版可能无法读取模型图层，建议预渲染。", "24.1", /\.(?:glb|gltf|obj)\b|3D Model Layer|ADBE Model/i],
  ["ADVANCED_3D", "Advanced 3D", "请复核灯光、阴影和材质。", "24.1", /Advanced[\s_-]*3D|ADBE (?:Mercury 3D|Advanced3D)/i],
  ["TRACK_MATTE", "可选轨道遮罩", "旧版遮罩需要紧邻被遮罩图层，请复核图层顺序。", "23.0", /track[\s_-]*matte|setTrackMatte/i],
  ["OCIO", "OpenColorIO", "请核对色彩空间、配置和输出颜色。", "23.2", /OpenColorIO|\bOCIO\b|ocioConfigurationFile/i],
  ["MULTI_FRAME", "多帧渲染", "旧版渲染方式和插件支持可能不同。", "22.0", /multi[\s_-]*frame[\s_-]*render/i],
  ["PROPERTIES_PANEL", "属性面板", "旧版可能需要在时间轴中调整属性。", "23.4", /Properties[\s_-]*Panel/i],
  ["ESSENTIAL_PROPERTIES", "基本属性", "请检查嵌套合成中的属性覆盖。", "15.1", /(?:essential|master)[\s_-]*propert(?:y|ies)/i],
  ["KEYFRAME_LABELS", "关键帧标签色", "旧版可能丢失关键帧颜色。", "22.6", /keyframe[\s_-]*label|setLabelAtKey/i],
  ["EFFECT_OCIO", "OCIO 效果", "请检查目标版本中是否有对应效果。", "23.2", /ADBE (?:OCIO|OpenColorIO)/i],
  ["EFFECT_EXTRACT", "对象遮罩", "请检查遮罩或预渲染透明通道。", "26.2", /ADBE Object Matte/i],
  ["EFFECT_UNMULT", "Unmult 效果", "请检查透明通道或预渲染抠像结果。", "26.0", /ADBE Unmult\b/i],
  ["EFFECT_CURL", "Curl Noise 效果", "旧版可能缺少此效果，请预渲染噪波。", "26.3", /ADBE Curl Noise/i],
  ["JS_ENGINE", "JavaScript 表达式", "旧版 ExtendScript 可能不支持部分语法。", "16.0", /javascript-1\.0|expressionEngine.{0,20}javascript/i],
  ["LEGACY_ENGINE", "旧版表达式引擎", "请保留 Legacy ExtendScript 设置并检查表达式。", null, /extendscript/i],
];

async function scanRisks(data, hits) {
  // 复用小缓冲区去除 UTF-16 的零字节，避免为每个字符创建替换片段。重叠区覆盖跨块标记。
  const step = 256 * 1024;
  const scratch = Buffer.allocUnsafe(Math.min(step + 256, data.length));
  for (let i = 0; i < data.length && hits.size < risks.length; i += step) {
    if (i) await yieldToLoop();
    const end = Math.min(data.length, i + scratch.length);
    let length = 0;
    for (let j = i; j < end; j++) if (data[j]) scratch[length++] = data[j];
    const text = scratch.toString("latin1", 0, length);
    for (const [code, , , , pattern] of risks) {
      if (!hits.has(code) && pattern.test(text)) hits.add(code);
    }
  }
  return risks.filter(([code]) => hits.has(code)).map(([code, title, detail, min]) =>
    warning(code, title, "检测到相关标记。" + detail, min));
}

async function readAe(file, { expectedKind, onText, inspectRisks = true } = {}) {
  const stat = await regular(file);
  const ext = path.extname(file).toLowerCase();
  check([".aep", ".aet", ".ffx"].includes(ext), "仅支持 .aep、.aet 或 .ffx");
  const preset = ext === ".ffx", kind = preset ? "preset" : "project";
  check(expectedKind === undefined || expectedKind === kind || expectedKind === ext.slice(1), "文件类型与 expectedKind 不符");
  check(stat.size > 0 && stat.size <= 512 * 1024 * 1024, "文件大小超出解析范围 " + file);
  const fd = await io.open(file, "r");
  let data;
  try {
    data = await readRange(fd, 0, stat.size);
    const end = await fd.stat();
    check(stat.size === end.size && stat.mtimeMs === end.mtimeMs && stat.ino === end.ino, "读取时文件已变化 " + file);
  } finally {
    await fd.close();
  }

  const tag = pos => data.toString("latin1", pos, pos + 4);
  check(data.length >= 12 && tag(0) === "RIFX", "仅支持大端 RIFX，拒绝 RIFF 或损坏的文件");
  const end = 8 + data.readUInt32BE(4);
  check(end >= 12 && end <= data.length && end % 2 === 0, "RIFX 长度异常或文件被截断");
  check(tag(8) === (preset ? "FaFX" : "Egg!"), "扩展名与 RIFX 类型不符，工程需要 Egg!，预设需要 FaFX");
  if (end < data.length) {
    check(data.toString("latin1", end, end + 17) === '<?xpacket begin="'
      && /^<\?xpacket end="[wr]"\?>$/.test(data.toString("latin1", data.length - 19))
      && data.indexOf("<?xpacket end=", end) === data.length - 19, "无法验证 RIFX 尾部元数据");
  }

  const hits = new Set();
  let headOffset, svap, body = false, chunkCount = 0;
  async function walk(start, stop, depth, layerId) {
    check(depth <= 96, "RIFX 嵌套过深");
    for (let at = start; at < stop;) {
      check(stop - at >= 8, "chunk 头被截断");
      const id = tag(at), n = data.readUInt32BE(at + 4), pos = at + 8;
      const next = pos + n + (n % 2);
      check(next <= stop, "chunk 数据或对齐字节越界 " + id);
      if (++chunkCount % 2048 === 0) await yieldToLoop();
      if (!depth && id === "head") {
        check(!headOffset && !body && n === (preset ? 16 : 20), "head 重复、顺序或长度异常");
        headOffset = pos;
      } else if (!depth && id === "svap") {
        check(!preset && svap === undefined && n === 4 && !headOffset, "svap 格式异常");
        svap = buildInfo(data.readUInt32BE(pos));
      } else if (id === "LIST") {
        check(n >= 4, "LIST 缺少类型");
        const type = tag(pos);
        if (!depth && type === (preset ? "besc" : "Fold")) {
          check(headOffset && !body && n > 4, "工程或预设主体结构异常");
          if (preset) check(n >= 12 && tag(pos + 4) === "beso", "缺少预设 beso 块");
          body = true;
        }
        // 空的属性覆盖列表也会写入 ADBE Layer Overrides 标识和 16 字节 OvG2。
        if (type === "OvG2" && n > 16) hits.add("ESSENTIAL_PROPERTIES");
        // LIST:btdk 保存 COS 文本对象，负载不是子 chunk。
        if (type === "btdk") onText?.(data.subarray(pos + 4, pos + n), layerId);
        else await walk(pos + 4, pos + n, depth + 1, type === "Layr" ? undefined : layerId);
      } else if (id === "ldta" && n >= 4) {
        layerId = data.readUInt32BE(pos);
        if (n === 164 && data.readUInt32BE(pos + 160)) hits.add("TRACK_MATTE");
      }
      at = next;
    }
  }
  await walk(12, end, 0);
  check(headOffset && body && (preset || svap), "缺少 head、svap 或顶层主体 LIST");
  const head = data.subarray(headOffset, headOffset + (preset ? 16 : 20));
  if (preset) check(head.readUInt32BE(0) === 3, "未知的 FaFX head 布局");
  const creator = preset ? null : buildInfo(head.readUInt32BE(4));
  const width = preset ? 4 : 2;
  const format = preset ? head.subarray(4, 12) : head.subarray(0, 4);
  const version = versionFor(format.readUIntBE(0, width), format.readUIntBE(width, width), creator);
  const warnings = inspectRisks ? await scanRisks(data.subarray(0, end), hits) : [];
  if (version.major === null) warnings.push(warning("UNKNOWN_RELEASE", "无法确定具体发行版", version.label));
  const info = { kind, version, creator, svap, headOffset, headHex: head.toString("hex"),
    chunkCount, byteLength: data.length, warnings };
  return { info, data, format, width };
}

async function inspectAeBinary(filePath, expectedKind) {
  return (await readAe(absolute(filePath), { expectedKind })).info;
}

async function downgradeAeBinary({ inputPath, outputPath, targetVersion, expectedKind }) {
  const input = absolute(inputPath), target = targetFor(targetVersion);
  const { dir, name, ext } = path.parse(input);
  const output = outputPath === undefined ? path.join(dir, name + "_AE" + target.year + ext) : absolute(outputPath);
  safeName(path.basename(output));
  check(path.extname(output).toLowerCase() === ext.toLowerCase(), "输出扩展名必须与输入一致");
  check(output.toLowerCase() !== input.toLowerCase() && !await statIfPresent(output), "禁止覆盖原文件或已存在的输出文件");
  const { info, data, format, width } = await readAe(input, { expectedKind });
  const { kind, version: source, warnings } = info;
  check(source.fileFormatVersion >= target.fileFormatVersion && (source.major === null
    || source.major > target.major), "源版本不高于目标版本，无需降级");
  if (source.fileFormatVersion === target.fileFormatVersion) {
    check(source.major !== null && source.fileFormatMinor > target.fileFormatMinor,
      "无法确认共享格式的版本先后，拒绝改写");
  }
  // format 只覆盖 head 中的两个版本字段，复读它们即可，无需重新遍历图层和特性标记。
  format.writeUIntBE(target.fileFormatVersion, 0, width);
  format.writeUIntBE(target.fileFormatMinor, width, width);
  const verified = versionFor(format.readUIntBE(0, width), format.readUIntBE(width, width), info.creator);
  check(verified.major === target.major && verified.fileFormatVersion === target.fileFormatVersion &&
    verified.fileFormatMinor === target.fileFormatMinor, "输出版本复核失败");
  // 同卷硬链接仅在目标不存在时发布完整文件，避免 rename 替换并发写入的文件。
  const temp = await io.mkdtemp(path.join(path.dirname(output), ".aeloc-"));
  try {
    const staged = path.join(temp, "binary");
    await io.writeFile(staged, data, { flag: "wx" });
    try {
      await io.link(staged, output);
    } catch (error) {
      if (!["EXDEV", "EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EINVAL"].includes(error.code)) throw error;
      // 不支持硬链接的卷使用独占复制。目标在检查后被其他进程创建时仍会拒绝覆盖。
      await io.copyFile(staged, output, fs.constants.COPYFILE_EXCL);
      warnings.push(warning("EXCLUSIVE_COPY", "已使用独占复制", "目标卷无法创建硬链接（" + error.code + "），已使用独占复制发布副本。"));
    }
  } finally {
    await io.rm(temp, { recursive: true });
  }
  warnings.unshift(warning("HEADER_ONLY", "仅调整文件格式版本",
    "不会转换图层、效果、表达式和插件数据。旧版可能拒绝打开或显示不同，请用副本验证。"));
  return { outputPath: output, kind, sourceVersion: source, targetVersion: target, warnings, byteLength: data.length };
}

const fontExt = /\.(ttf|otf|ttc|otc)$/i;
const macRoman = new TextDecoder("macintosh");
const utf16be = new TextDecoder("utf-16be", { fatal: true });

// TTC 内的表偏移从集合文件起点计算。只读取目录和 name 表，避免载入大型字形数据。
async function fontFaces(file) {
  const { size } = await regular(file);
  const fd = await io.open(file, "r");
  function bounds(at, length) {
    check(at >= 0 && at + length <= size, "字体表越界");
  }
  function read(at, length) {
    bounds(at, length);
    return readRange(fd, at, length);
  }
  async function face(offset, index, header) {
    const h = header || await read(offset, 12);
    check([0x10000, 0x4f54544f, 0x74727565, 0x74797031].includes(h.readUInt32BE(0)), "无效的 sfnt 签名");
    const count = h.readUInt16BE(4);
    check(count && count <= 4095, "字体表数量异常");
    const records = await read(offset + 12, count * 16);
    let table;
    for (let i = 0; i < records.length; i += 16) {
      const at = records.readUInt32BE(i + 8), len = records.readUInt32BE(i + 12);
      bounds(at, len);
      if (records.toString("latin1", i, i + 4) === "name") {
        check(!table && len >= 6 && len <= 4 * 1024 * 1024, "name 表长度或数量异常");
        table = await readRange(fd, at, len);
      }
    }
    check(table, "缺少 name 表");
    const u16 = pos => table.readUInt16BE(pos);
    const format = u16(0), n = u16(2), pool = u16(4), end = 6 + n * 12;
    check(format <= 1 && end + format * 2 <= pool && pool <= table.length, "name 表目录越界");
    if (format === 1) {
      const tags = u16(end);
      check(end + 2 + tags * 4 <= pool, "语言标记目录越界");
      for (let i = end + 2; i < end + 2 + tags * 4; i += 4) {
        check(pool + u16(i + 2) + u16(i) <= table.length, "语言标记越界");
      }
    }
    const names = [];
    const pairs = new Map();
    for (let i = 6; i < end; i += 12) {
      const platform = u16(i), encoding = u16(i + 2), id = u16(i + 6);
      const length = u16(i + 8), at = pool + u16(i + 10);
      check(at + length <= table.length, "name 字符串越界");
      if (![1, 2, 4, 6, 16, 17].includes(id) || !length) continue;
      const mac = platform === 1 && encoding === 0;
      if (!mac && platform !== 0 && !(platform === 3 && [0, 1, 10].includes(encoding))) continue;
      check(length <= 4096 && (mac || length % 2 === 0), "name 字符串长度异常");
      const name = (mac ? macRoman : utf16be).decode(table.subarray(at, at + length)).trim();
      if (!name || name.includes("\0")) continue;
      (names[id] ??= new Set()).add(name);
      const key = [platform, encoding, u16(i + 4)].join("-");
      if (!pairs.has(key)) pairs.set(key, {});
      pairs.get(key)[id] = name;
    }
    const list = (...ids) => ids.flatMap(id => Array.from(names[id] || []));
    const familyStyles = [];
    for (const group of pairs.values()) {
      for (const [f, s] of [[16, 17], [1, 2]]) {
        if (group[f] && group[s]) familyStyles.push(group[f] + " " + group[s]);
      }
    }
    const postScriptNames = list(6), fullNames = list(4), families = list(16, 1), styles = list(17, 2);
    check(postScriptNames.length || fullNames.length || familyStyles.length, "没有可匹配的字体名称");
    return { filePath: file, index, postScriptName: postScriptNames[0], family: families[0],
      style: styles[0], fullName: fullNames[0], postScriptNames, fullNames, families, styles, familyStyles };
  }
  try {
    const header = await read(0, 12);
    if (header.toString("latin1", 0, 4) !== "ttcf") return [await face(0, 0, header)];
    const count = header.readUInt32BE(8), version = header.readUInt32BE(4);
    check([0x10000, 0x20000].includes(version) && count && count <= 1024, "TTC 版本或字体数量异常");
    const offsets = await read(12, count * 4 + (version === 0x20000 ? 12 : 0));
    if (version === 0x20000) bounds(offsets.readUInt32BE(count * 4 + 8), offsets.readUInt32BE(count * 4 + 4));
    const result = [];
    for (let i = 0; i < count; i++) result.push(await face(offsets.readUInt32BE(i * 4), i));
    return result;
  } finally {
    await fd.close();
  }
}

async function registryFonts(windowsDir) {
  const script = String.raw`
    $ErrorActionPreference='Stop'
    [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    foreach($root in 'HKLM','HKCU'){
      $path=$root+':\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts'
      if(Test-Path -LiteralPath $path){
        $key=Get-Item -LiteralPath $path
        foreach($name in $key.GetValueNames()){ $key.GetValue($name) }
      }
    }`;
  const exe = path.join(windowsDir, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await execFile(exe, ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, encoding: "utf8" });
  return stdout.split(/\r?\n/).filter(Boolean);
}

const fileKey = file => process.platform === "win32" ? file.toLowerCase() : file;

// 并行读取少量文件，按输入顺序记录每一项，避免大序列同时打开过多文件。
async function readBatch(files, read, accept, failed) {
  for (let i = 0; i < files.length; i += 16) {
    const batch = files.slice(i, i + 16);
    const results = await Promise.allSettled(batch.map(read));
    results.forEach((result, j) => result.status === "fulfilled"
      ? accept(batch[j], result.value) : failed(batch[j], result.reason.message));
  }
}

async function scanWindowsFonts(extraDirs = [], locations) {
  const files = new Map(), faces = [], warnings = [];
  function add(file) {
    if (fontExt.test(file)) files.set(fileKey(file), file);
  }
  const dirs = extraDirs.map(absolute);
  if (process.platform === "win32") {
    const win = process.env.WINDIR;
    const system = path.join(win, "Fonts");
    dirs.push(system, path.join(process.env.LOCALAPPDATA, "Microsoft", "Windows", "Fonts"));
    try {
      for (const entry of await registryFonts(win)) add(path.resolve(system, entry));
    } catch (err) {
      warnings.push(warning("FONT_REGISTRY", "字体注册表读取失败", err.message));
    }
  }
  for (const dir of new Set(dirs)) {
    try {
      for (const item of await io.readdir(dir, { withFileTypes: true })) {
        if (item.isFile()) add(path.join(dir, item.name));
      }
    } catch (err) {
      warnings.push(warning("FONT_DIRECTORY", "字体目录读取失败", err.message));
    }
  }
  // 同一次解析中，AE 直接给出的字体路径和系统目录可能指向同一个 TTC。
  const load = file => locations?.get(fileKey(file)) || fontFaces(file);
  await readBatch([...files.values()], load, (file, group) => {
    locations?.set(fileKey(file), group);
    faces.push(...group);
  }, (file, reason) => warnings.push(warning("FONT_FILE", "字体无法解析", file + " · " + reason)));
  return { faces, warnings };
}

function normalize(name) {
  return name.normalize("NFKC").toLowerCase().replace(/[\s_.-]+/g, "");
}

function faceKey(face) {
  return JSON.stringify([face.postScriptName, fileKey(face.filePath), face.index]);
}

function matchFace(faces, item, ps, pair) {
  const family = item.family && normalize(item.family), style = item.style && normalize(item.style);
  // AE 给出 PostScript 名称时，先精确匹配，再核对字面。不能改用同家族的其他字体。
  const matches = faces.filter(f => (!item.postScriptName || f.postScriptNames.includes(ps)) &&
    (item.faceIndex == null || item.faceIndex === f.index) &&
    (!item.family || f.families.some(n => normalize(n) === family)) &&
    (!item.style || f.styles.some(n => normalize(n) === style)));
  function result(candidates, matchedBy) {
    if (!candidates.length) return;
    if (new Set(candidates.map(faceKey)).size > 1) return { ambiguous: true };
    return { face: candidates[0], matchedBy };
  }
  if (item.postScriptName) return result(matches, "postScriptName");
  const full = [item.fullName, ps, pair].filter(Boolean);
  const keys = full.map(normalize).filter(Boolean);
  const exact = name => full.includes(name);
  const similar = name => keys.includes(normalize(name));
  return result(matches.filter(f => f.postScriptNames.includes(ps)), "postScriptName") ||
    result(matches.filter(f => f.fullNames.some(exact)), "fullName") ||
    result(matches.filter(f => f.familyStyles.some(exact)), "familyStyle") ||
    result(matches.filter(f => f.postScriptNames.some(similar) || f.fullNames.some(similar) ||
      f.familyStyles.some(similar)), "normalized") ||
    (item.family && !ps && !item.fullName ? result(matches, "family") : undefined);
}

async function resolveFonts(requestedFonts, { extraDirs = [], catalog } = {}) {
  const resolved = new Map(), locations = new Map(), missing = [], warnings = [];
  let faces;
  for (const request of requestedFonts) {
    const item = typeof request === "string" ? { name: request } : request;
    const ps = item.postScriptName || item.font || item.name;
    const pair = item.family && item.style ? item.family + " " + item.style : null;
    const name = ps || item.fullName || pair || item.family;
    check(typeof name === "string" && name.trim(), "缺少字体名称");
    const row = { ...item, name, layers: item.layers || [] };
    check(Array.isArray(row.layers), "字体的 layers 必须是数组");
    let match;
    if (item.location) {
      try {
        const file = absolute(item.location);
        check(fontExt.test(file), "不支持的字体扩展名");
        const key = fileKey(file);
        if (!locations.has(key)) locations.set(key, await fontFaces(file));
        match = matchFace(locations.get(key), item, ps, pair);
        check(match, "OpenType 名称表或字体面索引与请求不匹配");
        match.matchedBy = "location";
      } catch (err) {
        warnings.push(warning("FONT_LOCATION", "AE 字体路径无法验证", name + " · " + item.location + " · " + err.message));
      }
    }
    if (!match) {
      if (!faces) {
        const index = catalog || await scanWindowsFonts(extraDirs, locations);
        faces = index.faces;
        warnings.push(...index.warnings);
      }
      match = matchFace(faces, item, ps, pair);
    }
    const { face, matchedBy, ambiguous } = match || {};
    if (!face) {
      missing.push({ ...row, reason: ambiguous ? "有多个同名字体文件或字体面，请核对 AE 的路径和字体面索引。"
        : "未找到可读取的对应字体，可能未安装、来自 Adobe Fonts 云端或受系统保护。" });
      continue;
    }
    const filePath = await io.realpath(face.filePath);
    const key = faceKey({ ...face, filePath, postScriptName: face.postScriptName || ps });
    const previous = resolved.get(key);
    if (previous) {
      for (const layer of row.layers) previous.layers.push(layer);
    } else resolved.set(key, { ...row, layers: [...row.layers], filePath, faceIndex: face.index, matchedBy,
      postScriptName: face.postScriptName || ps });
  }
  return { resolved: [...resolved.values()], missing, warnings };
}

// 只收集字符样式实际引用的字体。字体表还可能包含默认字体和已删除文字使用的字体。
async function collectProject(source, { includeProject, includeFonts }, fonts, extraDirs, warnings) {
  const found = new Map();
  function readText(buffer, layerId) {
    const text = buffer.toString("latin1");
    const table = Array.from(text.matchAll(/\/CoolTypeFont\s+\/0\s+<<\s+\/0\s+\(\xfe\xff((?:\\.|[^\\)])*)\)/gs),
      m => m[1]);
    const runs = text.matchAll(/\/5\s+\d+\s+\/6\s+<<\s+\/0\s+(\d+)\s+\/1\s+[\d.]+\s+\/2\s+(?:true|false)/g);
    const indices = new Set();
    for (const run of runs) indices.add(Number(run[1]));
    let incomplete = !indices.size;
    for (const index of indices) {
      const raw = table[index]?.replace(/\\([()\\])/g, "$1");
      if (!raw || raw.length % 2 || raw.length > 1024) { incomplete = true; continue; }
      let name;
      try { name = utf16be.decode(Buffer.from(raw, "latin1")); }
      catch (error) {
        if (error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
        incomplete = true;
        continue;
      }
      if (name === "AdobeInvisFont") continue;
      if (!found.has(name)) found.set(name, new Set());
      if (layerId !== undefined) found.get(name).add("图层 ID " + layerId);
    }
    if (incomplete) {
      warnings.push(warning("TEXT_RUN", "部分文字样式无法识别", "请在 AE 中核对文本图层 " + (layerId ?? "")));
    }
  }
  const { data, info } = await readAe(source, { onText: includeFonts ? readText : null, inspectRisks: false });
  const requested = includeFonts ? [...fonts] : [];
  const names = new Set(requested.map(f => typeof f === "string" ? f : f.postScriptName || f.font || f.name));
  for (const [postScriptName, layers] of found) {
    if (!names.has(postScriptName)) requested.push({ postScriptName, layers: [...layers], source: "btdk" });
  }
  const { resolved, missing, warnings: issues } = await resolveFonts(requested, { extraDirs });
  warnings.push(...issues);
  // btdk 只有名称，不能把无法区分的图层归给同名的任意一个字面。
  const byName = new Map();
  for (const row of [...resolved, ...missing]) {
    const name = row.postScriptName || row.name;
    byName.set(name, byName.has(name) ? null : row);
  }
  for (const [name, layers] of found) {
    const row = byName.get(name);
    if (row) row.layers = [...row.layers, ...[...layers].filter(id => !row.layers.includes(id))];
    else warnings.push(warning("FONT_REFERENCE", "工程内同名字体的图层引用待核对", name + " · " + [...layers].join("、")));
  }
  return { project: includeProject ? data : null, version: info.version, fonts: { resolved, missing } };
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

async function prospectivePath(dir) {
  let current = dir;
  while (!await statIfPresent(current)) {
    const parent = path.dirname(current);
    check(parent !== current, "找不到可用的输出盘");
    current = parent;
  }
  return path.resolve(await io.realpath(current), path.relative(current, dir));
}

function uniqueName(used, name) {
  const key = safeName(name).toLowerCase(), { name: base, ext } = path.parse(name);
  let candidate = name, index = used.get(key) || 1;
  while (used.has(candidate.toLowerCase())) candidate = `${base}_${++index}${ext}`;
  used.set(key, index);
  used.set(candidate.toLowerCase(), 1);
  return candidate;
}

const frameExt = /\.(?:png|jpe?g|tiff?|exr|dpx|cin|psd|tga|bmp|hdr|iff|sgi|webp|dng|rla|rpf|jp2)$/i;

async function sequenceFiles(item, source, warnings, directories) {
  const supplied = item.sequenceDir || item.sequenceDirectory;
  // 首帧缺失时仍可从相邻帧确定序列。
  const dir = supplied ? absolute(supplied) : (await statIfPresent(source))?.isDirectory() ? source : path.dirname(source);
  const key = fileKey(dir);
  const seed = source && fileKey(source) !== key ? path.basename(source) : null;
  if (seed) check(fileKey(path.dirname(source)) === key, "序列首帧不在指定目录");
  if (!directories.has(key)) {
    check((await io.lstat(dir)).isDirectory(), "序列目录不可用或为链接");
    const files = (await io.readdir(dir)).filter(n => frameExt.test(n)).sort();
    directories.set(key, { files, realDir: await io.realpath(dir) });
  }
  let { files, realDir } = directories.get(key);
  const pattern = item.sequencePattern ?? item.pattern ?? item.regex;
  if (pattern !== undefined) {
    check(pattern instanceof RegExp || (typeof pattern === "string" && pattern.length), "序列正则无效");
    const re = pattern instanceof RegExp ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")) : new RegExp(pattern, "i");
    files = files.filter(name => re.test(name));
  } else if (seed) {
    const frame = /^(.*?)(\d+)(\.[^.]+)$/;
    const parts = frame.exec(seed);
    check(parts && Number.isSafeInteger(+parts[2]), "无法识别帧号，请提供序列正则");
    const anchor = +parts[2], width = parts[2].startsWith("0") ? parts[2].length : 1;
    const prefix = fileKey(parts[1]), ext = parts[3].toLowerCase();
    const frames = new Map();
    for (const name of files) {
      const m = frame.exec(name);
      if (!m || fileKey(m[1]) !== prefix || m[3].toLowerCase() !== ext) continue;
      const number = +m[2];
      if (Number.isSafeInteger(number) && String(number).padStart(width, "0") === m[2]) frames.set(number, name);
    }
    // 仅沿首帧两侧连续扩展。非逐帧序列至少需要两个相同的小步长作为依据。
    const step = [1, 2, 3, 4].find(gap => [gap, -gap].some(d =>
      frames.has(anchor + d) && (gap === 1 || frames.has(anchor + 2 * d)))) || 1;
    let first = anchor;
    while (frames.has(first - step)) first -= step;
    files = [];
    for (let n = first; n === anchor || frames.has(n); n += step) {
      if (frames.has(n)) files.push(frames.get(n));
      frames.delete(n);
    }
    if (frames.size) {
      warnings.push(warning("SEQUENCE_GAP", "图片序列存在断档",
        source + " · 已按步长 " + step + " 收集相邻帧，未收集 " + frames.size + " 张离散图片（" +
        [...frames.values()].slice(0, 3).join("、") + "），请核对序列范围。"));
    }
  }
  check(files.length, "序列目录中没有匹配的图片帧");
  return { dir, files, seed, realDir };
}

const networkPath = /^[\\/]{2}/;
function footagePath(value) {
  check(typeof value === "string" && path.isAbsolute(value), "素材需要绝对路径");
  if (process.platform === "win32") {
    check(/^[a-z]:[\\/]/i.test(value) || /^[\\/]{2}[^\\/.?][^\\/]*[\\/][^\\/]+[\\/].+/.test(value),
      "不支持的设备或网络共享路径");
    for (const part of value.replace(/^[a-z]:[\\/]/i, "").split(/[\\/]/).filter(Boolean)) safeName(part);
  }
  return absolute(value);
}

async function planFootage(items, destination, warnings) {
  const collected = [], missing = [], singles = new Set(), directories = new Map();
  const used = new Map(), proxies = new Map();
  if (items.some(item => item.isProxy)) used.set("proxies", 1);
  for (const raw of items) {
    const item = typeof raw === "string" ? { path: raw } : raw;
    const value = item.path ?? item.filePath ?? item.sourcePath;
    const sequence = item.isSequence || item.sequenceDir || item.sequenceDirectory ||
      item.sequencePattern !== undefined || item.regex !== undefined || item.pattern !== undefined;
    const meta = { isProxy: item.isProxy === true };
    if (item.itemId != null) meta.itemId = item.itemId;
    if (typeof item.useProxy === "boolean") meta.useProxy = item.useProxy;
    const base = meta.isProxy ? "Footage/Proxies/" : "Footage/";
    const names = meta.isProxy ? proxies : used;
    function add(sourcePath, relativePath, stat) {
      collected.push({ ...meta, sourcePath, relativePath, byteLength: stat.size, mtimeMs: stat.mtimeMs });
    }
    function unavailable(sourcePath, reason) {
      missing.push({ ...meta, sourcePath, reason: (networkPath.test(sourcePath) ? "网络共享或特殊路径不可用 · " : "") + reason });
    }
    let group;
    try {
      const source = value ? footagePath(value) : null;
      check(source || item.sequenceDir || item.sequenceDirectory, "素材路径为空");
      if (!sequence) {
        const key = base + fileKey(source);
        if (singles.has(key)) continue;
        const stat = await regular(source, true);
        const canonical = base + fileKey(await io.realpath(source));
        if (!singles.has(canonical)) add(source, base + uniqueName(names, path.basename(source)), stat);
        singles.add(key);
        singles.add(canonical);
        continue;
      }
      group = await sequenceFiles(item, source, warnings, directories);
    } catch (err) {
      unavailable(value || item.sequenceDir || item.sequenceDirectory || item.name || "", err.message);
      continue;
    }
    const { dir, files, seed, realDir } = group;
    check(!inside(realDir, destination), "不能在序列源目录内打包");
    const folder = base + uniqueName(names, path.basename(dir) || "Sequence");
    if (seed && !files.some(n => fileKey(n) === fileKey(seed))) unavailable(value, "序列首帧缺失或不匹配");
    await readBatch(files, async name => regular(path.join(dir, safeName(name)), true),
      (name, stat) => add(path.join(dir, name), folder + "/" + name, stat),
      (name, reason) => unavailable(path.join(dir, name), reason));
  }
  const absent = new Set(missing.map(row => row.sourcePath));
  for (const item of items) {
    if (!item.missing) continue;
    const file = item.path ?? item.filePath ?? item.sourcePath;
    if (file && !absent.has(file)) warnings.push(warning("FOOTAGE_OFFLINE", "AE 标记素材离线", file + " · 请核对素材引用。"));
  }
  return { collected, missing };
}

function describe(value) {
  if (typeof value === "string") return value;
  if (value.layerName) return [value.compName, value.layerName].filter(Boolean).join(" / ");
  if (value.title && value.detail) return value.title + " · " + value.detail;
  return JSON.stringify(value);
}

function manifestText(report) {
  const { fonts, footage, compSummary, warnings, counts } = report;
  const lines = ["工程 " + report.projectPath, "打包时间 " + report.createdAt,
    "打包内容 " + [report.includeProject && "工程副本", report.includeFonts && "字体",
      report.includeFootage && "素材", report.includeProxies && "代理", "清单"].filter(Boolean).join("、"),
    "合成统计 " + compSummary.length, ...compSummary.map(describe),
    "", report.includeFonts ? "已收集字体 " + counts.resolvedFonts + " 项，共 " + counts.fontFiles + " 个文件" : "字体收集已关闭"];
  for (const f of fonts.resolved) {
    lines.push((f.postScriptName || f.name) + " → " + f.relativePath + " → " +
      (f.layers.map(describe).join("、") || "未提供图层信息"));
  }
  lines.push("", "缺失字体 " + counts.missingFonts);
  for (const f of fonts.missing) {
    lines.push(f.name + " · " + f.reason);
    for (const layer of f.layers) lines.push(describe(layer));
  }
  lines.push("", report.includeFootage || report.includeProxies ? "已收集素材 " + counts.collectedFootage : "素材收集已关闭");
  for (const f of footage.collected) lines.push(f.sourcePath + " → " + f.relativePath);
  lines.push("", "缺失素材 " + counts.missingFootage);
  for (const f of footage.missing) lines.push((f.isProxy ? "[代理] " : "") + f.sourcePath + " · " + f.reason);
  lines.push("", "注意事项");
  for (const w of warnings) lines.push(describe(w));
  return lines.join("\r\n") + "\r\n";
}

async function existingPackage(dir) {
  const stat = await statIfPresent(dir);
  if (!stat) return false;
  check(stat.isDirectory(), "打包目标不是普通目录");
  const handle = await io.opendir(dir);
  try { check(!await handle.read(), "打包目标已存在且非空"); }
  finally { await handle.close(); }
  return true;
}

async function packageProjectWithFonts({ projectPath, outputDir, packageName, includeProject = true, includeFonts = true,
  includeFootage = true, includeProxies = includeFootage, includeManifest = true,
  fonts = [], footage = [], compSummary = [], warnings = [], extraDirs = [] }) {
  const options = { includeProject, includeFonts, includeFootage, includeProxies, includeManifest };
  for (const [name, enabled] of Object.entries(options)) check(typeof enabled === "boolean", name + " 必须是布尔值");
  check(Object.values(options).some(Boolean), "请至少选择一项打包内容");
  check([fonts, footage, compSummary, warnings].every(Array.isArray), "字体、素材、合成和提示必须是数组");
  const source = absolute(projectPath), projectName = safeName(path.basename(source));
  check(/\.aep$/i.test(source), "打包需要保存后的 .aep 工程");
  const sourceDir = path.dirname(await io.realpath(source));
  check(process.platform !== "win32" || /^[a-z]:[\\/]/i.test(outputDir), "请选择本机输出目录");
  const root = await prospectivePath(absolute(outputDir));
  const dest = path.join(root, safeName(packageName ?? path.parse(source).name));
  check(!inside(sourceDir, root) && !inside(root, sourceDir), "输出目录与工程源目录不能嵌套");
  const exists = await existingPackage(dest);
  const notices = [...warnings];
  const { project, version, fonts: catalog } = await collectProject(source, options, fonts, extraDirs, notices);
  const fontFiles = new Map(), used = new Map();
  for (const font of catalog.resolved) {
    const key = fileKey(font.filePath);
    if (!fontFiles.has(key)) {
      const stat = await regular(font.filePath);
      fontFiles.set(key, { sourcePath: font.filePath, byteLength: stat.size, mtimeMs: stat.mtimeMs,
        relativePath: "Fonts/" + uniqueName(used, path.basename(font.filePath)) });
    }
    font.relativePath = fontFiles.get(key).relativePath;
  }
  let selected = [];
  if (includeFootage && includeProxies) selected = footage;
  else if (includeFootage || includeProxies) selected = footage.filter(item => Boolean(item.isProxy) === includeProxies);
  const { collected: planned, missing } = await planFootage(selected, dest, notices);
  const collected = [], created = [], dirs = new Set();
  let totalBytes = project?.length || 0;

  async function mkdir(dir) {
    if (dirs.has(dir)) return;
    await io.mkdir(dir);
    dirs.add(dir);
  }

  async function write(name, content) {
    const file = path.join(dest, name);
    const fd = await io.open(file, "wx");
    created.push(file);
    try { await fd.writeFile(content); }
    finally { await fd.close(); }
  }

  async function copy({ sourcePath, relativePath, byteLength, mtimeMs, ...meta }) {
    const to = path.join(dest, relativePath);
    check(inside(dest, to), "目标路径超出打包目录");
    await mkdir(path.dirname(to));
    try {
      await io.copyFile(sourcePath, to, fs.constants.COPYFILE_EXCL);
      created.push(to);
      const after = await regular(sourcePath);
      check(after.size === byteLength && after.mtimeMs === mtimeMs, "源文件发生变化 " + sourcePath);
    } catch (error) {
      if (!relativePath.startsWith("Footage/") || !networkPath.test(sourcePath) ||
          !["ENOENT", "ENOTDIR", "ENETUNREACH", "EHOSTUNREACH", "ECONNRESET", "ETIMEDOUT",
            "EACCES", "EPERM", "EIO"].includes(error.code)) throw error;
      // 仅确认共享源不可读时记为缺失。目标盘错误仍须回滚。
      let handle;
      try { handle = await io.open(sourcePath, "r"); }
      catch (sourceError) {
        if (created[created.length - 1] === to) {
          await io.unlink(to);
          created.pop();
        }
        missing.push({ ...meta, sourcePath, reason: "复制时网络共享不可用 · " + error.message + " · " + sourceError.message });
        return false;
      }
      await handle.close();
      throw error;
    }
    check((await regular(to)).size === byteLength, "文件复制不完整 " + sourcePath);
    totalBytes += byteLength;
    return true;
  }

  await io.mkdir(root, { recursive: true });
  check(fileKey(await io.realpath(root)) === fileKey(root), "输出目录已变化");
  try {
    if (exists) check(await existingPackage(dest), "打包目标已变化");
    else await mkdir(dest);
    if (includeFonts) await mkdir(path.join(dest, "Fonts"));
    if (includeFootage || includeProxies) await mkdir(path.join(dest, "Footage"));
    if (planned.some(row => row.isProxy)) await mkdir(path.join(dest, "Footage", "Proxies"));
    if (includeProject) await write(projectName, project);
    for (const file of fontFiles.values()) await copy(file);
    for (const item of planned) {
      if (await copy(item)) collected.push(item);
    }
    if (includeProject && collected.length) {
      notices.push(warning("RELINK", "工程保留原素材引用", "迁移后请在 AE 中检查并重新链接 Footage 内的文件。"));
    }
    const report = {
      outputDir: dest, projectPath: source, projectFile: includeProject ? projectName : null, version,
      createdAt: new Date().toISOString(), ...options, compSummary,
      fonts: catalog, footage: { collected, missing }, warnings: notices,
      counts: { resolvedFonts: catalog.resolved.length, fontFiles: fontFiles.size, missingFonts: catalog.missing.length,
        collectedFootage: collected.length, missingFootage: missing.length },
      fileCount: created.length + (includeManifest ? 2 : 0),
    };
    check(report.fileCount, "所选内容没有可复制的文件，请检查素材和字体或勾选清单查看缺失项");
    if (includeManifest) {
      const txt = manifestText(report);
      // JSON 只序列化一次。末尾 totalBytes 还包含它自身的十进制位数。
      const prefix = JSON.stringify(report, null, 2).slice(0, -2) + ',\n  "totalBytes": ';
      const suffix = "\n}\n";
      const fixed = totalBytes + Buffer.byteLength(txt) + Buffer.byteLength(prefix) + suffix.length;
      totalBytes = fixed;
      while (totalBytes !== fixed + String(totalBytes).length) totalBytes = fixed + String(totalBytes).length;
      await write("打包清单.txt", txt);
      await write("manifest.json", prefix + totalBytes + suffix);
    }
    return { ...report, totalBytes };
  } catch (error) {
    // 只撤销本次独占创建的文件和空目录，不递归删除用户目录。
    const failures = [error];
    for (const file of created.reverse()) {
      try { await io.unlink(file); } catch (err) { failures.push(err); }
    }
    for (const dir of [...dirs].reverse()) {
      try { await io.rmdir(dir); } catch (err) { failures.push(err); }
    }
    if (failures.length > 1) throw new AggregateError(failures, error.message + "，部分打包文件未能清理");
    throw error;
  }
}

module.exports = {
  TARGET_AE_VERSIONS, inspectAeBinary, downgradeAeBinary, scanWindowsFonts, resolveFonts, packageProjectWithFonts,
};
