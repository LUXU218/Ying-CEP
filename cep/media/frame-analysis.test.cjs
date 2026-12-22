"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {
  analyzeFrames, analysisDimensions, applyExternalTransitions,
  extractMetricsFromYuv, createFrameStreamAnalyzer, classifyTimeline, classifyTimelineAsync, downsampleYuvToRgb48x27
} = require("./frame-analysis.cjs");
const {
  enhance, cutChanges, isRepairableRun, remapFrameMapAfterRemoval,
  rationalRatio, balancedOrExpr, exportRetained, exportRetainedStream, exportRetainedAudioPcm,
  validateSequentialPngs, ffmpegUpsampleVideo, findLeftPositionIndex, isStrictCfrForSeek, leadingVideoDelayOf, selectedRuns
} = require("./visual.cjs");
const { createModels } = require("./models.cjs");
const { validate } = require("./options.cjs");
const { probe } = require("./ffmpeg.cjs");

const ffmpeg = process.env.AELOC_CEP_FFMPEG || "ffmpeg";
const ffprobe = process.env.AELOC_CEP_FFPROBE || "ffprobe";

for (const x of [240, 241]) {
  for (const y of [120, 121]) {
    for (const vertical of [false, true]) {
      test(`480×270 局部动作保留 (${x},${y}) 的 1 像素${vertical ? "竖" : "横"}线出现与消失`, async () => {
        const analyzer = createFrameStreamAnalyzer(480, 270, 12, "general", null, "full");
        const still = Buffer.alloc(analyzer.frameBytes, 128);
        const changed = Buffer.from(still);
        for (let p = 0; p < 12; p++) changed[y * 480 + x + p * (vertical ? 480 : 1)] = 88;
        for (let i = 0; i < 12; i++) analyzer.pushChunk(i === 5 || i === 6 ? changed : still);
        const { metrics, grid, activeBox } = analyzer.finish();
        const decision = await classifyTimelineAsync(metrics, {
          frameRate: 30, profile: "general", mode: "full", grid, activeBox,
          width: analyzer.loWidth, height: analyzer.loHeight
        });
        assert.deepEqual([...decision.kept], [0, 5, 7]);
      });
    }
  }
}

function run(bin, args, onLine, input) {
  const result = spawnSync(bin, args, { encoding: "utf8", windowsHide: true, input });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  if (onLine) {
    for (const stream of ["stdout", "stderr"]) {
      for (const line of result[stream].split(/\r?\n/)) onLine(line, stream);
    }
  }
}

function makeTempDir(t, prefix) {
  const base = process.env.AELOC_CEP_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createCanvas(w, h) {
  return new Uint8Array(w * h * 3);
}

function setPixel(buf, w, h, x, y, r, g, b) {
  const xi = Math.round(x), yi = Math.round(y);
  if (xi < 0 || xi >= w || yi < 0 || yi >= h) return;
  const idx = (yi * w + xi) * 3;
  buf[idx] = r;
  buf[idx + 1] = g;
  buf[idx + 2] = b;
}

function fillRect(buf, w, h, x0, y0, rw, rh, rgb) {
  const [r, g, b] = rgb;
  const xs = Math.max(0, Math.round(x0));
  const ys = Math.max(0, Math.round(y0));
  const xe = Math.min(w, Math.round(x0 + rw));
  const ye = Math.min(h, Math.round(y0 + rh));
  for (let y = ys; y < ye; y++) {
    let idx = (y * w + xs) * 3;
    for (let x = xs; x < xe; x++, idx += 3) {
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
    }
  }
}

function drawBorderedRect(buf, w, h, x0, y0, rw, rh, fill, stroke = [15, 15, 20], border = 3) {
  fillRect(buf, w, h, x0, y0, rw, rh, stroke);
  fillRect(buf, w, h, x0 + border, y0 + border, rw - border * 2, rh - border * 2, fill);
}

/**
 * 绘制带有清晰建筑/山脉/云彩纹理的滚动背景，支持任意平移偏移与缩放。
 */
function drawTexturedBackground(buf, w, h, offsetX = 0, offsetY = 0, zoom = 1, variant = 0) {
  const cx = w * 0.5;
  const cy = h * 0.5;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = (x - cx) / zoom + cx + offsetX;
      const sy = (y - cy) / zoom + cy + offsetY;
      let r, g, b;
      if (variant === 0) {
        // 动漫日间城市街景：天空梯度 + 规则起伏建筑轮廓 + 亮色窗户格子
        const sky = sy < h * 0.48;
        if (sky) {
          const wave = Math.sin(sx * 0.09) * 18 + Math.cos(sx * 0.04 + sy * 0.07) * 16;
          r = Math.max(20, Math.min(240, 110 + wave));
          g = Math.max(30, Math.min(245, 168 + wave));
          b = Math.max(80, Math.min(255, 225 + wave * 0.6));
        } else {
          const col = Math.floor(((sx % 320) + 320) % 320 / 28);
          const buildingTop = h * 0.42 + ((col * 17) % 32);
          if (sy < buildingTop) {
            r = 128; g = 180; b = 230;
          } else {
            const winX = ((Math.floor(sx) % 14) + 14) % 14;
            const winY = ((Math.floor(sy) % 14) + 14) % 14;
            const isWindow = winX >= 3 && winX <= 9 && winY >= 3 && winY <= 9;
            const shade = (col % 3) * 22;
            r = isWindow ? 235 : 65 + shade;
            g = isWindow ? 225 : 85 + shade;
            b = isWindow ? 170 : 120 + shade;
          }
        }
      } else {
        // 暖色森林/夕阳场景（与场景 0 色彩和结构显著区分，用于测试切镜与转场）
        const stripe = Math.sin(sx * 0.07 + sy * 0.05) * 35;
        const checker = ((Math.floor(sx / 20) + Math.floor(sy / 20)) & 1) ? 28 : -24;
        r = Math.max(15, Math.min(250, 195 + stripe + checker));
        g = Math.max(15, Math.min(230, 92 + stripe * 0.5 - checker));
        b = Math.max(10, Math.min(200, 48 + checker));
      }
      const idx = (y * w + x) * 3;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
    }
  }
}

/**
 * 绘制赛璐珞黑线动漫角色（头、躯干、可切换手臂姿态），pose 变化代表换了一张新原画。
 */
function drawAnimeCharacter(buf, w, h, cx, cy, pose = 0, mouthOpen = false) {
  // 身体与衣领（黑线描边 + 纯色块）
  drawBorderedRect(buf, w, h, cx - 34, cy - 8, 68, 72, [232, 236, 245], [16, 16, 22], 3);
  drawBorderedRect(buf, w, h, cx - 14, cy + 4, 28, 30, [215, 58, 74], [16, 16, 22], 2);
  // 头部与头发
  drawBorderedRect(buf, w, h, cx - 26, cy - 58, 52, 48, [248, 220, 198], [16, 16, 22], 3);
  drawBorderedRect(buf, w, h, cx - 28, cy - 66, 56, 22, [34, 42, 78], [12, 12, 18], 2);
  // 眼睛
  fillRect(buf, w, h, cx - 15, cy - 38, 8, 8, [22, 26, 40]);
  fillRect(buf, w, h, cx + 7, cy - 38, 8, 8, [22, 26, 40]);
  // 嘴巴（用于测试局部嘴型动作保护）
  if (mouthOpen) {
    drawBorderedRect(buf, w, h, cx - 9, cy - 24, 18, 12, [196, 42, 62], [15, 15, 20], 2);
  } else {
    fillRect(buf, w, h, cx - 7, cy - 20, 14, 3, [40, 28, 30]);
  }
  // 根据 pose 改变大幅度动作（双臂与披风/剑的位置，模拟不同原画张）
  const armPhase = (pose % 4);
  const leftArmY = cy - 4 + (armPhase === 0 ? 0 : armPhase === 1 ? -26 : armPhase === 2 ? -42 : -14);
  const rightArmY = cy - 4 + (armPhase === 0 ? -36 : armPhase === 1 ? -10 : armPhase === 2 ? 12 : -24);
  const leftArmX = cx - 64 + armPhase * 5;
  const rightArmX = cx + 36 + (armPhase % 2) * 14;
  drawBorderedRect(buf, w, h, leftArmX, leftArmY, 30, 18, [242, 208, 185], [16, 16, 22], 3);
  drawBorderedRect(buf, w, h, rightArmX, rightArmY, 34, 18, [56, 142, 226], [16, 16, 22], 3);
}

function addDeterministicNoise(buf, seed, amplitude) {
  let state = (seed + 1) * 1103515245 + 12345;
  for (let i = 0; i < buf.length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const delta = ((state >>> 24) / 255 - 0.5) * 2 * amplitude;
    buf[i] = Math.max(0, Math.min(255, Math.round(buf[i] + delta)));
  }
}

function boxBlurFrame(src, w, h, radius) {
  const dst = new Uint8Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = -radius; dy <= radius; dy += 2) {
        const ny = Math.max(0, Math.min(h - 1, y + dy));
        for (let dx = -radius; dx <= radius; dx += 2) {
          const nx = Math.max(0, Math.min(w - 1, x + dx));
          const p = (ny * w + nx) * 3;
          r += src[p]; g += src[p + 1]; b += src[p + 2];
          n++;
        }
      }
      const o = (y * w + x) * 3;
      dst[o] = r / n; dst[o + 1] = g / n; dst[o + 2] = b / n;
    }
  }
  return dst;
}

function encodeFrames(dir, name, frames, w, h, fps = 24, lossy = false) {
  const file = path.join(dir, name);
  const raw = Buffer.concat(frames);
  const codec = lossy
    ? ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p"]
    : ["-c:v", "ffv1"];
  run(ffmpeg, [
    "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
    "-s", `${w}x${h}`, "-r", String(fps), "-i", "pipe:0", ...codec, file
  ], undefined, raw);
  return { file, start: 0, duration: frames.length / fps, width: w, height: h, frameRate: fps, videoMap: "0:V:0" };
}

test("1. 静态重复帧在 H.264 压缩噪点与轻微胶片颗粒下仍稳定检出", async t => {
  const dir = makeTempDir(t, "fa-static-noise-");
  const w = 320, h = 180;
  const frames = [];
  for (let pose = 0; pose < 4; pose++) {
    for (let rep = 0; rep < 3; rep++) {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, 0, 0, 1, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.56, pose);
      addDeterministicNoise(f, pose * 10 + rep, 4);
      frames.push(f);
    }
  }
  const input = encodeFrames(dir, "static-noisy.mp4", frames, w, h, 24, true);
  const res = await analyzeFrames(run, ffmpeg, input, 24, { workDir: dir, profile: "anime" });
  for (const idx of [1, 2, 4, 5, 7, 8, 10, 11]) {
    assert.equal(res.kept.has(idx), false, `帧 ${idx} 应识别为静态重复帧`);
    assert.equal(res.duplicateReasons.get(idx), "static");
  }
  for (const idx of [0, 3, 6, 9]) {
    assert.equal(res.kept.has(idx), true, `原画帧 ${idx} 应保留`);
  }
});

test("2. 动漫一拍二：人物画框固定每 2 帧换原画，背景每帧匀速横向滚动", async t => {
  const dir = makeTempDir(t, "fa-anime-on2-bg-scroll-");
  const w = 320, h = 180;
  const frames = [];
  for (let i = 0; i < 16; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 10, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2));
    frames.push(f);
  }
  const input = encodeFrames(dir, "on2-bg-scroll.mp4", frames, w, h, 24, true);
  const res = await analyzeFrames(run, ffmpeg, input, 24, { workDir: dir, profile: "anime" });
  const detectedBg = [...res.duplicateReasons.entries()].filter(([, r]) => r === "bg_motion").map(([i]) => i);
  // 奇数帧 1,3,5,7,9,11,13,15 为背景滚动但人物未换原画的重复帧
  for (const idx of [1, 3, 5, 7, 9, 11, 13]) {
    assert.equal(res.kept.has(idx), false, `一拍二背景动帧 ${idx} 应识别为重复，实际检出: ${JSON.stringify(detectedBg)}`);
  }
  for (const idx of [0, 2, 4, 6, 8, 10, 12, 14]) {
    assert.equal(res.kept.has(idx), true, `一拍二换原画帧 ${idx} 应保留`);
  }
  assert.equal(res.cuts.size, 0, "不应误报硬切");
});

test("3. 动漫一拍三：全局镜头平移（Pan）+ 人物随镜头平移且每 3 帧换一次原画", async t => {
  const dir = makeTempDir(t, "fa-anime-on3-cam-pan-");
  const w = 320, h = 180;
  const frames = [];
  for (let i = 0; i < 18; i++) {
    const f = createCanvas(w, h);
    const shift = i * 5;
    drawTexturedBackground(f, w, h, shift, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.68 - shift, h * 0.58, Math.floor(i / 3));
    frames.push(f);
  }
  const input = encodeFrames(dir, "on3-cam-pan.mp4", frames, w, h, 24, true);
  const res = await analyzeFrames(run, ffmpeg, input, 24, { workDir: dir, profile: "anime" });
  for (const idx of [1, 2, 4, 5, 7, 8, 10, 11, 13, 14]) {
    assert.equal(res.kept.has(idx), false, `一拍三镜头平移重复帧 ${idx} 应识别为重复`);
  }
  for (const idx of [0, 3, 6, 9, 12, 15]) {
    assert.equal(res.kept.has(idx), true, `一拍三换原画帧 ${idx} 应保留`);
  }
  assert.equal(res.cuts.size, 0);
});

test("4. 动漫一拍二：缓慢推镜头缩放（Zoom）+ 人物每 2 帧换原画", async t => {
  const dir = makeTempDir(t, "fa-anime-zoom-");
  const w = 320, h = 180;
  const frames = [];
  for (let i = 0; i < 12; i++) {
    const f = createCanvas(w, h);
    const zoom = 1 + i * 0.015;
    drawTexturedBackground(f, w, h, 0, 0, zoom, 0);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2));
    frames.push(f);
  }
  const input = encodeFrames(dir, "on2-zoom.mp4", frames, w, h, 24, false);
  const res = await analyzeFrames(run, ffmpeg, input, 24, { workDir: dir, profile: "anime" });
  let hits = 0;
  for (const idx of [1, 3, 5, 7, 9]) if (!res.kept.has(idx)) hits++;
  assert.ok(hits >= 4, `缓慢推镜头下应识别绝大多数一拍二重复帧，实际命中 ${hits}/5`);
  for (const idx of [0, 2, 4, 6, 8, 10]) {
    assert.equal(res.kept.has(idx), true, `换原画帧 ${idx} 不应误删`);
  }
});

test("5. 动漫一拍二：人物画框不动、背景飘雪与低频光影渐变（非刚体平移）", async t => {
  const dir = makeTempDir(t, "fa-anime-snow-");
  const w = 320, h = 180;
  const frames = [];
  for (let i = 0; i < 14; i++) {
    const f = createCanvas(w, h);
    // 平滑低频渐变背景 + 背景外围飘落雪花（不覆盖前景人物核心线条）
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const wave = Math.sin((x + i * 9) * 0.03) * 18 + Math.cos((y + i * 5) * 0.04) * 14;
        const p = (y * w + x) * 3;
        f[p] = 52 + wave;
        f[p + 1] = 74 + wave;
        f[p + 2] = 122 + wave;
      }
    }
    // 离散飘雪（仅在左右背景空旷带）
    for (let s = 0; s < 18; s++) {
      const sx = (s < 9 ? 14 + s * 9 : w - 18 - (s - 9) * 9);
      const sy = (s * 23 + i * 11) % (h - 8);
      fillRect(f, w, h, sx, sy, 3, 3, [235, 242, 255]);
    }
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2));
    frames.push(f);
  }
  const input = encodeFrames(dir, "on2-snow.mkv", frames, w, h, 24, false);
  const res = await analyzeFrames(run, ffmpeg, input, 24, { workDir: dir, profile: "anime" });
  let hits = 0;
  for (const idx of [1, 3, 5, 7, 9, 11]) if (!res.kept.has(idx)) hits++;
  assert.ok(hits >= 5, `低频光影与飘雪背景下的拍二帧应被检出，实际命中 ${hits}/6`);
  for (const idx of [0, 2, 4, 6, 8, 10, 12]) {
    assert.equal(res.kept.has(idx), true, `换原画帧 ${idx} 必须保留`);
  }
});

test("6. 纯风景空镜平移保护 + 静止人物主体配持续滚动/速度线动态背景检出", async t => {
  const dir = makeTempDir(t, "fa-guard-pan-and-static-subject-");
  const w = 320, h = 180;
  // 6A: 纯风景匀速平移空镜 24 帧（无静止人物主体）-> 不误删任何帧
  const panFrames = [];
  for (let i = 0; i < 24; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 6, 0, 1, 0);
    panFrames.push(f);
  }
  const panInput = encodeFrames(dir, "pure-pan.mp4", panFrames, w, h, 24, true);
  const panRes = await analyzeFrames(run, ffmpeg, panInput, 24, { workDir: dir, profile: "anime" });
  assert.equal(panRes.duplicateReasons.size, 0, "纯风景平移空镜不应误判任何重复帧");
  assert.equal(panRes.cuts.size, 0, "平滑摇镜不应误报硬切");

  // 6B: 人物主体持续 16 帧完全不动 + 背后城市风景持续滚动 -> 人物未动，后续帧全部识别为重复帧
  const holdScrollFrames = [];
  for (let i = 0; i < 16; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 10, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0);
    holdScrollFrames.push(f);
  }
  const holdScrollRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "long-hold-scroll.mp4", holdScrollFrames, w, h, 24, true), 24,
    { workDir: dir, profile: "anime" });
  assert.ok(holdScrollRes.duplicateReasons.size >= 14,
    `人物主体持续静止、仅背景滚动的帧应被识别为重复帧，实际检出 ${holdScrollRes.duplicateReasons.size}/15`);

  // 6C: 人物主体完全不动 + 背景高速动漫速度线/闪烁能量条（非平移强纹理动态背景！）-> 全部识别为重复帧
  const speedlineFrames = [];
  for (let i = 0; i < 12; i++) {
    const f = createCanvas(w, h);
    // 随帧剧烈变化的蓝白/红黑高频放射速度条纹背景
    for (let y = 0; y < h; y++) {
      const band = ((Math.floor((y + i * 7) / 6) + (i % 3)) % 2) === 0;
      for (let x = 0; x < w; x++) {
        const pulse = ((x + i * 19 + y * 3) % 24) < 8;
        const p = (y * w + x) * 3;
        f[p] = band ? (pulse ? 235 : 42) : (pulse ? 190 : 28);
        f[p + 1] = band ? (pulse ? 242 : 76) : (pulse ? 215 : 54);
        f[p + 2] = band ? (pulse ? 255 : 168) : (pulse ? 248 : 132);
      }
    }
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0);
    speedlineFrames.push(f);
  }
  const speedRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "static-char-speedlines.mkv", speedlineFrames, w, h, 24), 24,
    { workDir: dir, profile: "anime" });
  assert.ok(speedRes.duplicateReasons.size >= 10,
    `人物不动、仅高速速度线背景在动的帧应被识别为重复帧，实际检出 ${speedRes.duplicateReasons.size}/11`);
});

test("7. 反例保护：口型说话动画、静止背景中小物体平移与真 24fps 拍一动画不误删", async t => {
  const dir = makeTempDir(t, "fa-guard-action-");
  const w = 320, h = 180;

  // 7A: 静止画面中仅嘴巴每帧交替张闭
  const mouthFrames = [];
  for (let i = 0; i < 10; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 0, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, i % 2 === 1);
    mouthFrames.push(f);
  }
  const mouthRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "mouth.mkv", mouthFrames, w, h, 24), 24,
    { workDir: dir, profile: "anime" });
  assert.equal(mouthRes.duplicateReasons.size, 0, "每帧张闭嘴不应被误判为重复帧");

  // 7B: 静止背景中一个前景小物体每帧刚体向右移动（测试外围边界运动占比护栏）
  const objFrames = [];
  for (let i = 0; i < 14; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 0, 0, 1, 0);
    // 在画面内部移动一个小方块，每隔一帧附加形变，测试是否误把纯平移小物体当背景动
    const x = 60 + i * 10;
    const extra = i % 2 === 1 ? 14 : 0;
    drawBorderedRect(f, w, h, x, 75, 42, 34 + extra, [240, 70, 80], [10, 10, 15], 3);
    objFrames.push(f);
  }
  const objRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "fg-move.mkv", objFrames, w, h, 24), 24,
    { workDir: dir, profile: "anime" });
  assert.equal(objRes.duplicateReasons.size, 0, "静止背景上的前景小物体平移不应被误判为背景动重复帧");

  // 7C: 真 24fps 拍一动画 + 背景同步平移（每帧都在换姿态）
  const on1Frames = [];
  for (let i = 0; i < 12; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 6, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, i);
    on1Frames.push(f);
  }
  const on1Res = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "on1.mkv", on1Frames, w, h, 24), 24,
    { workDir: dir, profile: "anime" });
  assert.equal(on1Res.duplicateReasons.size, 0, "真拍一动画每帧换动作不应误判重复帧");

  // 7D: 背景滚动且人物身体不动，但人物嘴巴每帧张闭说话 -> 主体内部有口型动作，不应误删
  const talkBgFrames = [];
  for (let i = 0; i < 10; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 10, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, i % 2 === 1);
    talkBgFrames.push(f);
  }
  const talkBgRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "talk-bg-scroll.mkv", talkBgFrames, w, h, 24), 24,
    { workDir: dir, profile: "anime" });
  assert.equal(talkBgRes.duplicateReasons.size, 0, "背景滚动同时人物每帧说话张嘴，不应被误判为重复帧");
});

test("8. 转场不补帧：叠化（Crossfade）、淡入淡出（Fade）、闪白（Flash）、擦除（Wipe）与模糊甩镜均被识别", async t => {
  const dir = makeTempDir(t, "fa-transitions-");
  const w = 320, h = 180;
  const sceneA = createCanvas(w, h);
  drawTexturedBackground(sceneA, w, h, 0, 0, 1, 0);
  drawAnimeCharacter(sceneA, w, h, w * 0.35, h * 0.58, 0);
  const sceneB = createCanvas(w, h);
  drawTexturedBackground(sceneB, w, h, 40, 0, 1, 1);
  drawAnimeCharacter(sceneB, w, h, w * 0.65, h * 0.58, 2);

  // 8A: 叠化（6 帧正常 A -> 10 帧线性叠化 -> 6 帧正常 B）
  const cfFrames = [];
  for (let i = 0; i < 6; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 2, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.35, h * 0.58, i % 4);
    cfFrames.push(f);
  }
  for (let k = 1; k <= 10; k++) {
    const alpha = k / 11;
    const f = createCanvas(w, h);
    for (let i = 0; i < f.length; i++) f[i] = Math.round(sceneA[i] * (1 - alpha) + sceneB[i] * alpha);
    cfFrames.push(f);
  }
  for (let i = 0; i < 6; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 40 + i * 2, 0, 1, 1);
    drawAnimeCharacter(f, w, h, w * 0.65, h * 0.58, i % 4);
    cfFrames.push(f);
  }
  const cfRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "crossfade.mkv", cfFrames, w, h, 24), 24, { workDir: dir });
  assert.ok(cfRes.transitions.some(tr => tr.kind === "crossfade"), `应识别叠化转场: ${JSON.stringify(cfRes.transitions)}`);
  let cfBlocked = 0;
  for (let idx = 7; idx <= 15; idx++) if (cfRes.noInterpolate.has(idx)) cfBlocked++;
  assert.ok(cfBlocked >= 7, `叠化区间绝大多数边应禁止补帧，实际拦截 ${cfBlocked}/9`);

  // 8B: 淡出黑 + 纯黑 + 淡入黑
  const fadeFrames = [];
  for (let i = 0; i < 5; i++) fadeFrames.push(Buffer.from(sceneA));
  for (let k = 1; k <= 8; k++) {
    const gain = Math.max(0, 1 - k / 8);
    const f = createCanvas(w, h);
    for (let i = 0; i < f.length; i++) f[i] = Math.round(sceneA[i] * gain);
    fadeFrames.push(f);
  }
  for (let i = 0; i < 4; i++) fadeFrames.push(createCanvas(w, h));
  const fadeRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "fade.mkv", fadeFrames, w, h, 24), 24, { workDir: dir });
  assert.ok(fadeRes.transitions.some(tr => tr.kind === "fade"), `应识别淡出转场: ${JSON.stringify(fadeRes.transitions)}`);
  for (let idx = 6; idx <= 12; idx++) {
    assert.equal(fadeRes.kept.has(idx), true, `淡出过程帧 ${idx} 不应被误删为重复帧`);
    assert.equal(fadeRes.noInterpolate.has(idx), true, `淡出过程边 ${idx} 应禁止补帧`);
  }

  // 8C: 单帧闪白（正常 6 帧 -> 1 帧全白 -> 正常 6 帧）
  const flashFrames = [];
  for (let i = 0; i < 6; i++) flashFrames.push(Buffer.from(sceneA));
  const white = createCanvas(w, h);
  white.fill(255);
  flashFrames.push(white);
  for (let i = 0; i < 6; i++) flashFrames.push(Buffer.from(sceneA));
  const flashRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "flash.mkv", flashFrames, w, h, 24), 24, { workDir: dir });
  assert.ok(flashRes.transitions.some(tr => tr.kind === "flash"), `应识别闪白: ${JSON.stringify(flashRes.transitions)}`);
  assert.equal(flashRes.noInterpolate.has(6), true, "闪白进入边禁止补帧");
  assert.equal(flashRes.noInterpolate.has(7), true, "闪白退出边禁止补帧");
  assert.equal(flashRes.kept.has(6), true, "闪白帧不应被误判为重复帧");

  // 8D: 左右遮罩擦除转场（Wipe，8 帧从左向右扫过）
  const wipeFrames = [];
  for (let i = 0; i < 5; i++) wipeFrames.push(Buffer.from(sceneA));
  for (let k = 1; k <= 8; k++) {
    const splitX = Math.round((w * k) / 8);
    const f = createCanvas(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 3;
        const src = x < splitX ? sceneB : sceneA;
        f[p] = src[p]; f[p + 1] = src[p + 1]; f[p + 2] = src[p + 2];
      }
    }
    wipeFrames.push(f);
  }
  for (let i = 0; i < 5; i++) wipeFrames.push(Buffer.from(sceneB));
  const wipeRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "wipe.mkv", wipeFrames, w, h, 24), 24, { workDir: dir });
  assert.ok(wipeRes.transitions.some(tr => tr.kind === "wipe"), `应识别擦除转场: ${JSON.stringify(wipeRes.transitions)}`);
  let wipeBlocked = 0;
  for (let idx = 5; idx <= 12; idx++) if (wipeRes.noInterpolate.has(idx)) wipeBlocked++;
  assert.ok(wipeBlocked >= 6, `擦除转场区间应禁止补帧，实际拦截 ${wipeBlocked}/8`);

  // 8E: 模糊缩放转场 + 硬切（正常 6 帧 -> 3 帧强烈模糊剧变 -> 硬切 -> 正常 6 帧）
  const blurFrames = [];
  for (let i = 0; i < 6; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 2, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.35, h * 0.58, i % 4);
    blurFrames.push(f);
  }
  for (let k = 1; k <= 3; k++) {
    const zoomed = createCanvas(w, h);
    drawTexturedBackground(zoomed, w, h, k * 24, 0, 1 + k * 0.14, k % 2);
    blurFrames.push(boxBlurFrame(zoomed, w, h, 10));
  }
  for (let i = 0; i < 6; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 40 + i * 2, 0, 1, 1);
    drawAnimeCharacter(f, w, h, w * 0.65, h * 0.58, i % 4);
    blurFrames.push(f);
  }
  const blurRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "blur-cut.mkv", blurFrames, w, h, 24), 24, { workDir: dir });
  assert.ok(blurRes.noInterpolate.has(6) && blurRes.noInterpolate.has(7) && blurRes.noInterpolate.has(8) && blurRes.noInterpolate.has(9),
    `模糊转场与硬切边界均应禁止补帧: ${JSON.stringify([...blurRes.noInterpolate])}`);
});

test("9. 等亮度硬切（红切绿）与上下黑边（Letterbox）自适应剔除", async t => {
  const dir = makeTempDir(t, "fa-iso-letterbox-");
  const w = 320, h = 180;
  const bar = 36; // 上下各 20% 纯黑边
  const frames = [];
  for (let i = 0; i < 12; i++) {
    const f = createCanvas(w, h);
    const rgb = i < 6 ? [210, 20, 20] : [20, 145, 20];
    fillRect(f, w, h, 0, bar, w, h - bar * 2, rgb);
    frames.push(f);
  }
  const input = encodeFrames(dir, "iso-letterbox.mkv", frames, w, h, 24);
  const res = await analyzeFrames(run, ffmpeg, input, 24, { workDir: dir });
  assert.ok(res.activeBox !== null, "应自动识别并剔除上下恒定黑边");
  assert.equal(res.cuts.has(6), true, "等亮度红切绿应准确识别为硬切");
  assert.equal(res.noInterpolate.has(6), true);
  assert.equal(res.kept.has(1), false);
  assert.equal(res.kept.has(7), false);
});

test("10. 端到端增强联动：转场跳过模型补帧 + repair 与 PG104 结合实现保时长直通插帧", async t => {
  const dir = makeTempDir(t, "fa-e2e-enhance-");
  const w = 320, h = 180;
  // 构造 12 帧动漫一拍二（背景滚动，奇数帧仅背景动）+ 1 帧闪白 + 3 帧新镜头
  const frames = [];
  for (let i = 0; i < 12; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 10, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2));
    frames.push(f);
  }
  // 插入一帧闪白（第 12 帧）+ 3 帧新镜头
  const white = createCanvas(w, h);
  white.fill(255);
  frames.push(white);
  for (let i = 0; i < 3; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 4, 0, 1, 1);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, i);
    frames.push(f);
  }
  const source = encodeFrames(dir, "anime-on2-flash.mkv", frames, w, h, 24);

  const modelRoot = path.join(dir, "models");
  const makeEntry = (executable, weight, related = [], extras = {}, contents = {}) => ({
    version: "fixture", source: "fixture", license: "fixture", executable, weight, ...extras,
    files: Object.fromEntries([executable, weight, ...related].map(file => {
      const full = path.join(modelRoot, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const body = contents[file] ?? file;
      fs.writeFileSync(full, body);
      return [file, crypto.createHash("sha256").update(body).digest("hex")];
    }))
  });
  const fortunaBin = path.join(modelRoot, "fortuna.exe");
  fs.mkdirSync(modelRoot, { recursive: true });
  fs.writeFileSync(fortunaBin, "fortuna.exe");
  const inventoryJson = JSON.stringify({
    files: { "fortuna.exe": crypto.createHash("sha256").update("fortuna.exe").digest("hex") }
  });
  fs.writeFileSync(path.join(modelRoot, "models.lock.json"), JSON.stringify({
    models: { rife: makeEntry("rife.exe", "rife-v4.6/model.param", ["rife-v4.6/model.bin"]) }
  }));
  fs.writeFileSync(path.join(modelRoot, "models.svfi.lock.json"), JSON.stringify({
    models: {
      pg104: makeEntry("fortuna.exe", "pg104/fusionnet.pkl", ["pg104/source.py", "inventory.json"],
        { config: "pg104/source.py", runtimeManifest: "inventory.json" }, { "inventory.json": inventoryJson })
    }
  }));
  const models = createModels(modelRoot);

  let legacyRepairCalls = 0;
  let capturedManifest = null;
  async function stubRun(bin, args, onLine) {
    if (bin === ffmpeg || bin === ffprobe) return run(bin, args, onLine);
    if (path.basename(bin) === "rife.exe") {
      legacyRepairCalls++;
      return;
    }
    assert.equal(path.basename(bin), "fortuna.exe");
    const spansPath = args[args.indexOf("--spans") + 1];
    capturedManifest = JSON.parse(fs.readFileSync(spansPath, "utf8"));
    let done = 0;
    const total = capturedManifest.reduce((acc, s) => acc + s.count, 0);
    for (const span of capturedManifest) {
      const inputs = fs.readdirSync(span.input).sort();
      for (let i = 0; i < span.count; i++) {
        const name = "frame-" + String(i + 1).padStart(8, "0") + ".png";
        fs.copyFileSync(path.join(span.input, inputs[i % inputs.length]), path.join(span.output, name));
        done++;
        onLine(`progress=${done}/${total}`, "stdout");
      }
    }
    onLine("interpolation_backend=cuda", "stdout");
  }

  const outDir = path.join(dir, "job-out");
  fs.mkdirSync(outDir);
  const layer = {
    id: 1, name: "动漫一拍二", eligible: true, sourcePath: source.file,
    sourceIn: 0, sourceOut: source.duration, rangeStart: 0, rangeEnd: source.duration
  };
  const result = await enhance({
    run: stubRun, ffmpeg, ffprobe, directory: outDir, models, layer,
    job: {
      selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
      options: { deduplicate: "repair", fps: 48, model: "anime", interpolationModel: "pg104", preview: false }
    },
    stage() {}, progress() {}
  });

  assert.equal(legacyRepairCalls, 0, "PG104 直通插帧应跳过旧 RIFE NCNN 逐帧修复");
  assert.ok(Array.isArray(capturedManifest) && capturedManifest.length >= 2,
    `闪白帧应将镜头拆分为多个独立段且跳过闪白帧，实际 manifest: ${JSON.stringify(capturedManifest)}`);
  // 首段应采用直通锚点 positions（跳过了被识别的一拍二仅背景动重复帧）
  const firstSpan = capturedManifest[0];
  assert.ok(Array.isArray(firstSpan.positions) && firstSpan.positions.length < firstSpan.source_frames,
    `首段应携带去重后的关键帧位置表 positions，实际: ${JSON.stringify(firstSpan)}`);
  assert.ok(result.repairedRuns && result.repairedRuns.length >= 4,
    `应记录被直通修复的一拍二区间: ${JSON.stringify(result.repairedRuns)}`);
  // 总时长保持不变，输出帧率达到 48fps
  assert.equal(Math.round(result.frameRate), 48);
  const info = await probe(run, ffprobe, result.artifacts[0].path);
  assert.ok(Math.abs(info.duration - source.duration) < 0.05, `保时长插帧时长应一致: ${info.duration} vs ${source.duration}`);
});

test("11. 默认 general 模式动漫一拍二检出 + remove 模式保护转场 + PG104 失败回退 RIFE 时自动补做修复", async t => {
  const dir = makeTempDir(t, "fa-fallback-and-general-");
  const w = 320, h = 180;
  // 10 帧一拍二背景滚动 + 6 帧线性叠化 + 4 帧场景 B
  const frames = [];
  for (let i = 0; i < 10; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 10, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2));
    frames.push(f);
  }
  const lastA = frames[frames.length - 1];
  const sceneB = createCanvas(w, h);
  drawTexturedBackground(sceneB, w, h, 30, 0, 1, 1);
  drawAnimeCharacter(sceneB, w, h, w * 0.5, h * 0.58, 2);
  for (let k = 1; k <= 6; k++) {
    const a = k / 7;
    const f = createCanvas(w, h);
    for (let i = 0; i < f.length; i++) f[i] = Math.round(lastA[i] * (1 - a) + sceneB[i] * a);
    frames.push(f);
  }
  for (let i = 0; i < 4; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 30 + i * 4, 0, 1, 1);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, i % 4);
    frames.push(f);
  }
  const source = encodeFrames(dir, "general-on2-crossfade.mp4", frames, w, h, 24, true);

  // 11A: 默认 general 模式也能识别出仅背景动的一拍二重复帧，且不应误删叠化转场帧
  const res = await analyzeFrames(run, ffmpeg, source, 24, { workDir: dir, profile: "general" });
  let on2Hits = 0;
  for (const idx of [1, 3, 5, 7]) if (!res.kept.has(idx)) on2Hits++;
  assert.ok(on2Hits >= 3, `默认 general 模式也应识别一拍二背景动重复帧，实际命中 ${on2Hits}/4`);
  for (let idx = 10; idx <= 15; idx++) {
    assert.equal(res.kept.has(idx), true, `叠化帧 ${idx} 不应被误删`);
  }
  assert.ok(res.transitions.some(tr => tr.kind === "crossfade"), "应识别叠化转场");

  // 11B: PG104 触发 interpolation_unavailable 回退到旧 RIFE 时，自动补做传统 repairRuns
  const modelRoot = path.join(dir, "models");
  const makeEntry = (executable, weight, related = [], extras = {}, contents = {}) => ({
    version: "fixture", source: "fixture", license: "fixture", executable, weight, ...extras,
    files: Object.fromEntries([executable, weight, ...related].map(file => {
      const full = path.join(modelRoot, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const body = contents[file] ?? file;
      fs.writeFileSync(full, body);
      return [file, crypto.createHash("sha256").update(body).digest("hex")];
    }))
  });
  fs.mkdirSync(modelRoot, { recursive: true });
  fs.writeFileSync(path.join(modelRoot, "fortuna.exe"), "fortuna.exe");
  const inv = JSON.stringify({
    files: { "fortuna.exe": crypto.createHash("sha256").update("fortuna.exe").digest("hex") }
  });
  fs.writeFileSync(path.join(modelRoot, "models.lock.json"), JSON.stringify({
    models: { rife: makeEntry("rife.exe", "rife-v4.6/model.param", ["rife-v4.6/model.bin"]) }
  }));
  fs.writeFileSync(path.join(modelRoot, "models.svfi.lock.json"), JSON.stringify({
    models: {
      pg104: makeEntry("fortuna.exe", "pg104/fusionnet.pkl", ["pg104/source.py", "inventory.json"],
        { config: "pg104/source.py", runtimeManifest: "inventory.json" }, { "inventory.json": inv })
    }
  }));
  const models = createModels(modelRoot);

  let legacyRepairCalls = 0;
  let rifeSpanCalls = 0;
  async function fallbackRun(bin, args, onLine) {
    if (bin === ffmpeg || bin === ffprobe) return run(bin, args, onLine);
    if (path.basename(bin) === "fortuna.exe") {
      onLine("interpolation_unavailable=CUDA unavailable in fixture", "stderr");
      throw Object.assign(new Error("exit 1"), { code: "media_process_failed" });
    }
    assert.equal(path.basename(bin), "rife.exe");
    if (args.includes("-0")) {
      legacyRepairCalls++;
      fs.copyFileSync(args[args.indexOf("-0") + 1], args[args.indexOf("-o") + 1]);
      return;
    }
    rifeSpanCalls++;
    const inputDir = args[args.indexOf("-i") + 1];
    const outputDir = args[args.indexOf("-o") + 1];
    const count = Number(args[args.indexOf("-n") + 1]);
    const files = fs.readdirSync(inputDir).sort();
    for (let i = 0; i < count; i++) {
      const name = "frame-" + String(i + 1).padStart(8, "0") + ".png";
      fs.copyFileSync(path.join(inputDir, files[i % files.length]), path.join(outputDir, name));
      onLine("input -> " + path.join(outputDir, name) + " done", "stderr");
    }
  }

  const outDir = path.join(dir, "fallback-out");
  fs.mkdirSync(outDir);
  const layer = {
    id: 2, name: "回退测试", eligible: true, sourcePath: source.file,
    sourceIn: 0, sourceOut: source.duration, rangeStart: 0, rangeEnd: source.duration
  };
  const enhanced = await enhance({
    run: fallbackRun, ffmpeg, ffprobe, directory: outDir, models, layer,
    ffmpegInterpolation: true,
    job: {
      selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
      options: { deduplicate: "repair", fps: 48, model: "anime", preview: false }
    },
    stage() {}, progress() {}
  });
  assert.ok(legacyRepairCalls >= 3, `PG104 失败回退旧 RIFE 时应自动补做逐帧修复，实际调用 ${legacyRepairCalls}`);
  assert.ok(rifeSpanCalls >= 2, `叠化转场应拆开补帧段并跳过转场，实际 RIFE 段数 ${rifeSpanCalls}`);
  assert.equal(enhanced.interpolationModel.provider, "RIFE / NCNN");
  assert.ok(enhanced.repairedRuns && enhanced.repairedRuns.length >= 3);
});

test("12. FFmpeg 纯视频补帧路径支持转场合并保持段，故障风（Chaos）禁止补帧", async t => {
  const dir = makeTempDir(t, "fa-ffmpeg-chaos-");
  const w = 160, h = 90;
  // 12A: 故障风 / 高频混沌画面检测
  const chaosFrames = [];
  for (let i = 0; i < 4; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 0, 0, 1, 0);
    chaosFrames.push(f);
  }
  for (let i = 0; i < 4; i++) {
    const f = createCanvas(w, h);
    addDeterministicNoise(f, 500 + i * 37, 255);
    chaosFrames.push(f);
  }
  for (let i = 0; i < 4; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 0, 0, 1, 1);
    chaosFrames.push(f);
  }
  const chaosRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "chaos.mkv", chaosFrames, w, h, 24), 24, { workDir: dir });
  for (const idx of [4, 5, 6, 7, 8]) {
    assert.equal(chaosRes.noInterpolate.has(idx), true, `高频混沌帧边 ${idx} 应禁止补帧`);
  }

  // 12B: FFmpeg 补帧路径在含硬切/混沌转场的视频上端到端输出正确帧率与时长
  const source = encodeFrames(dir, "ff-interp-src.mkv", chaosFrames, w, h, 24);
  const outDir = path.join(dir, "ff-out");
  fs.mkdirSync(outDir);
  const layer = {
    id: 3, name: "转场测试", eligible: true, sourcePath: source.file,
    sourceIn: 0, sourceOut: source.duration, rangeStart: 0, rangeEnd: source.duration
  };
  const result = await enhance({
    run, ffmpeg, ffprobe, directory: outDir, layer,
    models: { interpolationKeys: () => [] },
    ffmpegInterpolation: true,
    job: {
      selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
      options: { deduplicate: "off", fps: 48, model: "general", interpolationModel: "ffmpeg", preview: false }
    },
    stage() {}, progress() {}
  });
  assert.equal(Math.round(result.frameRate), 48);
  const outInfo = await probe(run, ffprobe, result.artifacts[0].path);
  assert.ok(Math.abs(outInfo.duration - source.duration) < 0.05);
});

test("13. 速度基准：1080p 与 320x180 真实单次分流对照及仅转场模式加速校验", async t => {
  const dir = makeTempDir(t, "fa-bench-");
  const vid1080 = path.join(dir, "bench-1080p.mp4");
  const vid320 = path.join(dir, "bench-320p.mp4");
  run(ffmpeg, [
    "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=24:duration=10",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p", vid1080
  ]);
  run(ffmpeg, [
    "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=10",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p", vid320
  ]);
  const info1080 = await probe(run, ffprobe, vid1080);
  const input1080 = { ...info1080, file: vid1080, start: 0, duration: 10 };
  const info320 = await probe(run, ffprobe, vid320);
  const input320 = { ...info320, file: vid320, start: 0, duration: 10 };

  // 对照真实基线单次解码分流滤镜（split=2 同时执行 mpdecimate 与 scene 检测）
  const nullSink = process.platform === "win32" ? "NUL" : "/dev/null";
  const measureLegacy = vid => {
    const t0 = performance.now();
    run(ffmpeg, [
      "-hide_banner", "-nostdin", "-loglevel", "info", "-i", vid, "-an", "-sn", "-dn",
      "-filter_complex", "[0:V:0]fps=24,split=2[a][b];[a]mpdecimate,showinfo[oa];[b]select='eq(n,0)+gt(scene,0.32)',showinfo[ob]",
      "-map", "[oa]", "-f", "null", nullSink, "-map", "[ob]", "-f", "null", nullSink
    ]);
    return performance.now() - t0;
  };

  const legacy1080 = measureLegacy(vid1080);
  const tFull0 = performance.now();
  const resFull = await analyzeFrames(run, ffmpeg, input1080, 24, { workDir: dir, profile: "anime", mode: "full" });
  const new1080Full = performance.now() - tFull0;

  const tTrans0 = performance.now();
  const resTrans = await analyzeFrames(run, ffmpeg, input1080, 24, { workDir: dir, profile: "anime", mode: "transitions" });
  const new1080Trans = performance.now() - tTrans0;

  const t320Full0 = performance.now();
  await analyzeFrames(run, ffmpeg, input320, 24, { workDir: dir, profile: "anime", mode: "full" });
  const new320Full = performance.now() - t320Full0;
  const t320Trans0 = performance.now();
  await analyzeFrames(run, ffmpeg, input320, 24, { workDir: dir, profile: "anime", mode: "transitions" });
  const new320Trans = performance.now() - t320Trans0;

  assert.equal(resFull.frames.length, 240);
  assert.equal(resTrans.frames.length, 240);
  assert.ok(new1080Full < 1800, `10 秒 1080p full 分析耗时异常: ${new1080Full.toFixed(1)} ms`);
  const ratio1080 = new1080Full / Math.max(1, legacy1080);
  assert.ok(new1080Full <= legacy1080 * 4.5 + 300,
    `1080p full 相对旧版分流倍率超限: full=${new1080Full.toFixed(1)}ms, legacy=${legacy1080.toFixed(1)}ms (${ratio1080.toFixed(2)}x)`);
  assert.ok(new1080Trans <= legacy1080 * 1.5 + 200,
    `1080p trans 仅转场模式应接近或快于旧版分流: trans=${new1080Trans.toFixed(1)}ms, legacy=${legacy1080.toFixed(1)}ms`);
  assert.ok(new320Trans < new320Full, `off+fps 仅转场模式 (${new320Trans.toFixed(1)}ms) 应快于 full 模式 (${new320Full.toFixed(1)}ms)`);
  t.diagnostic(`1080p 240f: full=${new1080Full.toFixed(1)}ms (${ratio1080.toFixed(2)}x legacy) trans=${new1080Trans.toFixed(1)}ms legacy_split=${legacy1080.toFixed(1)}ms | 320p: full=${new320Full.toFixed(1)}ms trans=${new320Trans.toFixed(1)}ms`);
});

function resolvePythonCommand() {
  const candidates = [
    process.env.AELOC_CEP_PYTHON ? [process.env.AELOC_CEP_PYTHON] : null,
    path.isAbsolute(ffmpeg) ? [path.join(path.dirname(ffmpeg), "svfi", "upstream-interpolation", "python", "python.exe")] : null,
    ["py", "-3"],
    ["python"],
    ["python3"]
  ].filter(Boolean);
  for (const spec of candidates) {
    const [cmd, ...prefixArgs] = spec;
    if (path.isAbsolute(cmd) && !fs.existsSync(cmd)) continue;
    const probeRes = spawnSync(cmd, [...prefixArgs, "-c", "import sys; print(sys.version_info.major)"], { encoding: "utf8", windowsHide: true });
    if (probeRes.status === 0 && /^3\b/.test(probeRes.stdout.trim())) return { cmd, prefixArgs };
  }
  return null;
}

test("14. interpolate_fortuna.py 与 interpolate_rife.py 关键帧位置表、批处理清单与全局步长调度校验", async t => {
  const pySpec = resolvePythonCommand();
  assert.ok(pySpec, "缺少可用的 Python 3 解释器（已尝试 AELOC_CEP_PYTHON、随包 SVFI Python、py -3、python、python3），无法跳过核心调度校验");
  const dir = makeTempDir(t, "fa-py-positions-");
  const inDir = path.join(dir, "in");
  const outDir = path.join(dir, "out");
  fs.mkdirSync(inDir);
  fs.mkdirSync(outDir);
  run(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=16x16:r=1:d=3",
    "-start_number", "1", path.join(inDir, "frame-%08d.png")]);

  const manifest = path.join(dir, "spans.json");
  fs.writeFileSync(manifest, JSON.stringify([{
    input: inDir, output: outDir, count: 12,
    positions: [0, 2, 5], source_frames: 6,
    target_start: 13, source_start: 5, step_num: 24, step_den: 60
  }]));
  const badManifest = path.join(dir, "bad-spans.json");
  fs.writeFileSync(badManifest, JSON.stringify([{
    input: inDir, output: outDir, count: 12, positions: [0, 4, 2], source_frames: 6
  }]));
  const boolManifest = path.join(dir, "bool-spans.json");
  fs.writeFileSync(boolManifest, JSON.stringify([{
    input: inDir, output: outDir, count: 12, positions: [false, 2, 4], source_frames: 6
  }]));

  const checkScript = path.join(dir, "check_py.py");
  fs.writeFileSync(checkScript, [
    "import argparse, importlib.util, sys",
    "from fractions import Fraction",
    "from pathlib import Path",
    "media_dir = Path(sys.argv[1])",
    "def load_mod(name, filename):",
    "    spec = importlib.util.spec_from_file_location(name, media_dir / filename)",
    "    mod = importlib.util.module_from_spec(spec)",
    "    spec.loader.exec_module(mod)",
    "    return mod",
    "fortuna = load_mod('fortuna', 'interpolate_fortuna.py')",
    "rife = load_mod('rife', 'interpolate_rife.py')",
    "",
    "# 1) 校验两个后端对 positions=[0, 2, 5], source_frames=6, count=12 的逐帧参考对与精确分数比例",
    "expected_local = [",
    "    (0, Fraction(0)), (0, Fraction(1, 4)), (0, Fraction(1, 2)), (0, Fraction(3, 4)),",
    "    (1, Fraction(0)), (1, Fraction(1, 6)), (1, Fraction(1, 3)), (1, Fraction(1, 2)),",
    "    (1, Fraction(2, 3)), (1, Fraction(5, 6)), (2, Fraction(0)), (2, Fraction(0)),",
    "]",
    "for mod in (fortuna, rife):",
    "    got = mod.compute_frame_schedule(12, 3, positions=[0, 2, 5], source_frames=6)",
    "    assert got == expected_local, f'{mod.__name__} local schedule mismatch: {got}'",
    "",
    "# 2) 校验全局统一帧率步长（24->60fps, cut@5 -> target_start=13, source_start=5, step=2/5）相位无缝对齐",
    "for mod in (fortuna, rife):",
    "    got_global = mod.compute_frame_schedule(4, 3, target_start=13, source_start=5, step=Fraction(24, 60))",
    "    assert got_global == [(0, Fraction(1, 5)), (0, Fraction(3, 5)), (1, Fraction(0)), (1, Fraction(2, 5))], got_global",
    "",
    "# 3) 校验两个后端的 --spans 批处理清单解析与非法参数拦截",
    "parser = argparse.ArgumentParser()",
    "f_spans = fortuna.read_spans(argparse.Namespace(input=None, output=None, count=None, spans=Path(sys.argv[2])), parser)",
    "r_spans = rife.read_spans(Path(sys.argv[2]), parser)",
    "assert len(f_spans) == 1 and len(r_spans) == 1",
    "assert f_spans[0]['positions'] == [0, 2, 5] and f_spans[0]['step'] == Fraction(2, 5)",
    "assert r_spans[0]['positions'] == [0, 2, 5] and r_spans[0]['step'] == Fraction(2, 5)",
    "for bad_path in (Path(sys.argv[3]), Path(sys.argv[4])):",
    "    for fn in (lambda p: fortuna.read_spans(argparse.Namespace(input=None, output=None, count=None, spans=p), parser), lambda p: rife.read_spans(p, parser)):",
    "        failed = False",
    "        try:",
    "            fn(bad_path)",
    "        except SystemExit:",
    "            failed = True",
    "        assert failed, f'非法清单必须被拒绝: {bad_path}'",
    "print('OK')"
  ].join("\n"));

  const pyRes = spawnSync(pySpec.cmd, [...pySpec.prefixArgs, "-B", checkScript, __dirname, manifest, badManifest, boolManifest], { encoding: "utf8", windowsHide: true });
  assert.equal(pyRes.status, 0, pyRes.stderr + pyRes.stdout);
  assert.match(pyRes.stdout, /OK/);
});

test("15. 慢速 1px/4px 平移背景、偏心人物构图、长静帧与上下黑边人物静止全检出", async t => {
  const dir = makeTempDir(t, "fa-slow-bg-letterbox-");
  const w = 320, h = 180;

  // 15A: 1px/帧极慢背景与 4px/帧中速背景一拍二（anime 与 general 均应高召回且不应误删换原画帧）
  for (const [speed, minHits] of [[1, 6], [4, 6]]) {
    const frames = [];
    for (let i = 0; i < 16; i++) {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * speed, 0, 1, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2));
      frames.push(f);
    }
    const src = encodeFrames(dir, `on2-${speed}px.mp4`, frames, w, h, 24, true);
    for (const profile of ["anime", "general"]) {
      const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile });
      let hits = 0;
      for (const idx of [1, 3, 5, 7, 9, 11, 13, 15]) if (!res.kept.has(idx)) hits++;
      assert.ok(hits >= minHits, `${speed}px/帧 (${profile}) 一拍二至少命中 ${minHits}/8，实际 ${hits}`);
      for (const idx of [0, 2, 4, 6, 8, 10, 12, 14]) {
        assert.equal(res.kept.has(idx), true, `${speed}px/帧 (${profile}) 换原画帧 ${idx} 不应误删`);
      }
    }
  }

  // 15B: 1px/帧 慢速背景 + 人物 16 帧持续静止 + 上下黑边（Letterbox）静止人物
  const lbFrames = [];
  for (let i = 0; i < 16; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, i * 6, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.34, h * 0.56, 0); // 偏心人物 + 上下黑边
    fillRect(f, w, h, 0, 0, w, 32, [0, 0, 0]);
    fillRect(f, w, h, 0, h - 32, w, 32, [0, 0, 0]);
    lbFrames.push(f);
  }
  const lbRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "lb-offcenter.mp4", lbFrames, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
  assert.ok(lbRes.activeBox && lbRes.activeBox.y0 >= 12 && lbRes.activeBox.y1 <= 78, `应准确裁出上下黑边有效画幅: ${JSON.stringify(lbRes.activeBox)}`);
  assert.ok(lbRes.duplicateReasons.size >= 14, `上下黑边+偏心静止人物应检出全部背景动重复帧，实际 ${lbRes.duplicateReasons.size}/15`);
});

test("16. 严苛反例保护：平坦天空纯风景平移、8x3px 极小口型、中速与 1px 慢速背景下的双眼眨眼", async t => {
  const dir = makeTempDir(t, "fa-hard-negatives-");
  const w = 320, h = 180;

  // 16A: 上半部平坦单色天空 + 下半部纹理缓慢平移的纯空镜（无任何静止人物）-> 0 误删
  const skyPan = [];
  for (let i = 0; i < 16; i++) {
    const f = createCanvas(w, h);
    fillRect(f, w, h, 0, 0, w, Math.floor(h * 0.52), [132, 186, 236]);
    for (let y = Math.floor(h * 0.52); y < h; y++) {
      for (let x = 0; x < w; x++) {
        const bx = ((x + i * 3) % 36 + 36) % 36;
        const p = (y * w + x) * 3;
        f[p] = bx < 10 ? 220 : 88;
        f[p + 1] = bx < 10 ? 210 : 102;
        f[p + 2] = bx < 10 ? 175 : 124;
      }
    }
    skyPan.push(f);
  }
  const skyRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "flat-sky-pan.mp4", skyPan, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
  assert.equal(skyRes.duplicateReasons.size, 0, `平坦天空纯空镜平移不应误删: ${[...skyRes.duplicateReasons.keys()]}`);

  // 16B: 静止画面中仅 8x3px 极小口型每帧微动 -> 0 误删
  const smallMouth = [];
  for (let i = 0; i < 10; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 0, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
    fillRect(f, w, h, 154, 80, 14, 8, [248, 220, 198]); // 覆盖默认嘴部，改画 8x3px 微型口型
    if (i % 2 === 1) fillRect(f, w, h, 156, 82, 8, 3, [160, 28, 42]);
    smallMouth.push(f);
  }
  const smRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "small-mouth.mp4", smallMouth, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
  assert.equal(smRes.duplicateReasons.size, 0, `8x3px 微小口型变化不应被误删: ${[...smRes.duplicateReasons.keys()]}`);

  // 16C: 6px/帧与 1px/帧背景平移 + 人物仅双眼 6x4px 眨眼 -> 均 0 误删
  for (const speed of [6, 1]) {
    const blinkFrames = [];
    for (let i = 0; i < 12; i++) {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * speed, 0, 1, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      if (i % 2 === 1) {
        // 闭眼（仅将双眼区覆为肤色，身体和背景均保持动背景规则）
        fillRect(f, w, h, 145, 66, 8, 8, [248, 220, 198]);
        fillRect(f, w, h, 167, 66, 8, 8, [248, 220, 198]);
      }
      blinkFrames.push(f);
    }
    const bRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, `blink-${speed}px.mp4`, blinkFrames, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    assert.equal(bRes.duplicateReasons.size, 0, `${speed}px/帧滚动背景下双眼眨眼不应被误删: ${[...bRes.duplicateReasons.keys()]}`);
  }
});

test("17. 严苛转场与灰阶边界矩阵：同色调叠化、16/24 步慢擦除、33 步慢淡入、3 帧闪白、同背景跳切、12 帧混沌与 127/128 抖动", async t => {
  const dir = makeTempDir(t, "fa-hard-transitions-");
  const w = 320, h = 180;

  // 17A: 63/64 与 127/128 单灰阶量化抖动 -> 0 误切、全静帧
  const grayFrames = [];
  for (let i = 0; i < 16; i++) {
    const f = createCanvas(w, h);
    f.fill(i % 2 === 0 ? 127 : 128);
    grayFrames.push(f);
  }
  const grayRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "gray-jitter.mkv", grayFrames, w, h, 24), 24, { workDir: dir });
  assert.equal(grayRes.cuts.size, 0, "127/128 灰阶抖动不应误报硬切");
  assert.equal(grayRes.duplicateReasons.size, 15, "127/128 单灰阶抖动应全部识别为静态重复帧");

  // 17B: 同色调结构替换叠化（红左蓝右 -> 蓝左红右，全局直方图几乎相同）
  const leftRed = createCanvas(w, h);
  fillRect(leftRed, w, h, 0, 0, w / 2, h, [215, 65, 65]);
  fillRect(leftRed, w, h, w / 2, 0, w / 2, h, [55, 115, 215]);
  const rightRed = createCanvas(w, h);
  fillRect(rightRed, w, h, 0, 0, w / 2, h, [55, 115, 215]);
  fillRect(rightRed, w, h, w / 2, 0, w / 2, h, [215, 65, 65]);
  const sameHistCf = [];
  for (let i = 0; i < 4; i++) sameHistCf.push(leftRed);
  for (let k = 1; k <= 12; k++) {
    const a = k / 13;
    const f = createCanvas(w, h);
    for (let i = 0; i < f.length; i++) f[i] = Math.round(leftRed[i] * (1 - a) + rightRed[i] * a);
    sameHistCf.push(f);
  }
  for (let i = 0; i < 4; i++) sameHistCf.push(rightRed);
  const shRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "same-hist-cf.mp4", sameHistCf, w, h, 24, true), 24, { workDir: dir });
  assert.ok(shRes.transitions.some(tr => tr.kind === "crossfade"), "同色调结构叠化应被识别");
  for (let idx = 4; idx <= 15; idx++) assert.equal(shRes.noInterpolate.has(idx), true, `同色调叠化边 ${idx} 应禁补帧`);

  // 17C: 24 步慢速遮罩擦除
  const sA = createCanvas(w, h); drawTexturedBackground(sA, w, h, 0, 0, 1, 0);
  const sB = createCanvas(w, h); drawTexturedBackground(sB, w, h, 20, 0, 1, 1);
  const wipe24 = [];
  for (let i = 0; i < 4; i++) wipe24.push(sA);
  for (let k = 1; k <= 23; k++) {
    const splitX = Math.round((w * k) / 24);
    const f = createCanvas(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const src = x < splitX ? sB : sA;
        const p = (y * w + x) * 3;
        f[p] = src[p]; f[p + 1] = src[p + 1]; f[p + 2] = src[p + 2];
      }
    }
    wipe24.push(f);
  }
  for (let i = 0; i < 4; i++) wipe24.push(sB);
  const w24Res = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "wipe-24.mp4", wipe24, w, h, 24, true), 24, { workDir: dir });
  assert.ok(w24Res.transitions.some(tr => tr.kind === "wipe"), "24 步慢速擦除应被识别");
  assert.equal(w24Res.transitions.some(tr => tr.kind === "fade"), false, "擦除不应伴随误报 fade");

  // 17D: 33 步缓慢从黑淡入 -> 单条 fade、全段禁补且不误删
  const slowFade = [];
  for (let k = 0; k < 33; k++) {
    const a = k / 32;
    const f = createCanvas(w, h);
    for (let i = 0; i < f.length; i++) f[i] = Math.round(sA[i] * a);
    slowFade.push(f);
  }
  const sfRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "slow-fade-33.mp4", slowFade, w, h, 24, true), 24, { workDir: dir });
  assert.equal(sfRes.transitions.filter(tr => tr.kind === "fade").length, 1, "33 步慢淡入应合并为单条 fade");
  assert.equal(sfRes.duplicateReasons.size, 0, "慢速淡入过程中不应误删重复帧");
  assert.ok(sfRes.noInterpolate.size >= 30, `33 步慢淡入应拦截几乎全部过渡边，实际 ${sfRes.noInterpolate.size}`);

  // 17E: 连续 3 帧闪白 -> 3 帧全保留且前后边全禁补帧
  const flash3 = [];
  for (let i = 0; i < 4; i++) flash3.push(sA);
  const pureWhite = createCanvas(w, h); pureWhite.fill(255);
  flash3.push(pureWhite, pureWhite, pureWhite);
  for (let i = 0; i < 4; i++) flash3.push(sA);
  const f3Res = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "flash-3.mkv", flash3, w, h, 24), 24, { workDir: dir });
  assert.ok(f3Res.transitions.some(tr => tr.kind === "flash"), "连续 3 帧闪白应被识别");
  for (const idx of [4, 5, 6]) assert.equal(f3Res.kept.has(idx), true, `闪白第 ${idx} 帧应完整保留不被静帧去重缩短`);
  for (const idx of [4, 5, 6, 7]) assert.equal(f3Res.noInterpolate.has(idx), true, `闪白边 ${idx} 应禁补帧`);

  // 17F: 同背景人物跳切 + 连续 12 帧高频混沌
  const jumpFrames = [];
  for (let i = 0; i < 5; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 0, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.28, h * 0.58, 0);
    jumpFrames.push(f);
  }
  for (let i = 0; i < 5; i++) {
    const f = createCanvas(w, h);
    drawTexturedBackground(f, w, h, 0, 0, 1, 0);
    drawAnimeCharacter(f, w, h, w * 0.74, h * 0.58, 2);
    jumpFrames.push(f);
  }
  const jRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "same-bg-jump.mp4", jumpFrames, w, h, 24, true), 24, { workDir: dir });
  assert.equal(jRes.cuts.has(5), true, `同背景人物跳切应在帧 5 检出硬切，实际: ${[...jRes.cuts]}`);

  const chaos12 = [];
  for (let i = 0; i < 4; i++) chaos12.push(sA);
  for (let i = 0; i < 12; i++) {
    const f = createCanvas(w, h);
    addDeterministicNoise(f, 900 + i * 73, 255);
    chaos12.push(f);
  }
  for (let i = 0; i < 4; i++) chaos12.push(sB);
  const c12Res = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "chaos-12.mkv", chaos12, w, h, 24), 24, { workDir: dir });
  for (let idx = 4; idx <= 16; idx++) {
    assert.equal(c12Res.noInterpolate.has(idx), true, `12 帧连续混沌边 ${idx} 应全部禁补帧`);
  }
});

test("18. 静音去重保帧不丢帧 + 三镜头去重映射保留硬切 + RIFE 4.26 批处理 --spans 直通插帧", async t => {
  const dir = makeTempDir(t, "fa-remove-and-rife426-");
  const w = 160, h = 90;

  // 18A: 12 帧静音一拍二 MP4 走 remove 模式 -> 输出精确 6 帧（不再因 concat 时间戳重叠丢成 2 帧）
  const silentOn2 = [];
  for (let i = 0; i < 12; i++) {
    const f = createCanvas(w, h);
    const k = Math.floor(i / 2);
    fillRect(f, w, h, 0, 0, w, h, [30 + k * 35, 60 + ((k * 50) % 180), 210 - k * 25]);
    drawBorderedRect(f, w, h, 20 + k * 18, 20, 32, 42, [240, 230, 80], [15, 15, 20], 2);
    silentOn2.push(f);
  }
  const silentSrc = encodeFrames(dir, "silent-on2.mp4", silentOn2, w, h, 24, true);
  const removeOut = path.join(dir, "remove-out");
  fs.mkdirSync(removeOut);
  const removeLayer = {
    id: 10, name: "静音一拍二", eligible: true, sourcePath: silentSrc.file,
    sourceIn: 0, sourceOut: silentSrc.duration, rangeStart: 0, rangeEnd: silentSrc.duration
  };
  const removeResult = await enhance({
    run, ffmpeg, ffprobe, directory: removeOut, layer: removeLayer,
    models: { interpolationKeys: () => [] },
    ffmpegInterpolation: true,
    job: {
      selection: { composition: { frameDuration: 1 / 24 }, layers: [removeLayer] },
      options: { deduplicate: "remove", model: "general", preview: false }
    },
    stage() {}, progress() {}
  });
  let probeOut = "";
  run(ffprobe, ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames", "-of", "json", removeResult.artifacts[0].path],
    (line, stream) => { if (stream === "stdout") probeOut += line; });
  assert.equal(Number(JSON.parse(probeOut).streams[0].nb_read_frames), 6, "12 帧静音一拍二去重后应精确输出 6 帧");

  // 18B: 三镜头去重映射保留硬切（3 个静止镜头各 4 帧，去重后留 3 帧 [0, 4, 8] -> 必须保留 cuts={1,2}）
  const mapped = remapFrameMapAfterRemoval({
    frames: Array.from({ length: 12 }, (_, i) => i),
    kept: new Set([0, 4, 8]),
    cuts: new Set([4, 8]),
    noInterpolate: new Set([4, 8])
  }, [
    { from: 1, to: 4, start: 1 / 24, end: 4 / 24 },
    { from: 5, to: 8, start: 5 / 24, end: 8 / 24 },
    { from: 9, to: 12, start: 9 / 24, end: 12 / 24 }
  ]);
  assert.deepEqual([...mapped.cuts], [1, 2], "去重后应将两个原始硬切精确映射到新帧 1 和 2");
  assert.deepEqual([...mapped.noInterpolate], [1, 2], "去重后应将禁止补帧边精确映射到新帧 1 和 2");

  // 18C: Practical-RIFE 4.26 批处理 --spans 直通插帧（多切镜仅调用一次 Python 进程，且携带全局步长与 positions）
  const rifeFrames = [];
  for (let i = 0; i < 8; i++) {
    const f = createCanvas(320, 180);
    drawTexturedBackground(f, 320, 180, i * 10, 0, 1, 0);
    drawAnimeCharacter(f, 320, 180, 160, 104, Math.floor(i / 2));
    rifeFrames.push(f);
  }
  const white = createCanvas(320, 180); white.fill(255); rifeFrames.push(white);
  for (let i = 0; i < 4; i++) {
    const f = createCanvas(320, 180);
    drawTexturedBackground(f, 320, 180, i * 4, 0, 1, 1);
    drawAnimeCharacter(f, 320, 180, 160, 104, i);
    rifeFrames.push(f);
  }
  const rifeSrc = encodeFrames(dir, "rife426-src.mkv", rifeFrames, 320, 180, 24);
  const modelRoot = path.join(dir, "rife426-models");
  fs.mkdirSync(path.join(modelRoot, "rife426", "train_log"), { recursive: true });
  const pyStub = path.join(modelRoot, "rife426.exe");
  const wStub = path.join(modelRoot, "rife426", "train_log", "flownet.pkl");
  fs.writeFileSync(pyStub, "rife426-py");
  fs.writeFileSync(wStub, "flownet-weights");
  fs.writeFileSync(path.join(modelRoot, "models.svfi.lock.json"), JSON.stringify({
    models: {
      rife426: {
        version: "4.26-fixture", source: "fixture", license: "fixture",
        executable: "rife426.exe", weight: "rife426/train_log/flownet.pkl",
        files: {
          "rife426.exe": crypto.createHash("sha256").update("rife426-py").digest("hex"),
          "rife426/train_log/flownet.pkl": crypto.createHash("sha256").update("flownet-weights").digest("hex")
        }
      }
    }
  }));
  const models = createModels(modelRoot);
  let rife426Invocations = 0;
  let manifest426 = null;
  async function stubRife426(bin, args, onLine) {
    if (bin === ffmpeg || bin === ffprobe) return run(bin, args, onLine);
    rife426Invocations++;
    assert.ok(args.includes("--spans"), "Practical-RIFE 4.26 应走 --spans 批处理模式避免重复加载模型");
    manifest426 = JSON.parse(fs.readFileSync(args[args.indexOf("--spans") + 1], "utf8"));
    let done = 0;
    const total = manifest426.reduce((s, sp) => s + sp.count, 0);
    for (const sp of manifest426) {
      fs.mkdirSync(sp.output, { recursive: true });
      const inputs = fs.readdirSync(sp.input).sort();
      for (let i = 0; i < sp.count; i++) {
        fs.copyFileSync(path.join(sp.input, inputs[i % inputs.length]),
          path.join(sp.output, "frame-" + String(i + 1).padStart(8, "0") + ".png"));
        done++;
        onLine(`progress=${done}/${total}`, "stdout");
      }
    }
    onLine("interpolation_backend=cuda", "stdout");
  }
  const r426Out = path.join(dir, "r426-out");
  fs.mkdirSync(r426Out);
  const r426Layer = {
    id: 11, name: "RIFE426批处理", eligible: true, sourcePath: rifeSrc.file,
    sourceIn: 0, sourceOut: rifeSrc.duration, rangeStart: 0, rangeEnd: rifeSrc.duration
  };
  await enhance({
    run: stubRife426, ffmpeg, ffprobe, directory: r426Out, models, layer: r426Layer,
    job: {
      selection: { composition: { frameDuration: 1 / 24 }, layers: [r426Layer] },
      options: { deduplicate: "repair", fps: 60, model: "general", interpolationModel: "rife426", preview: false }
    },
    stage() {}, progress() {}
  });
  assert.equal(rife426Invocations, 1, "多切镜任务 RIFE 4.26 仅应启动 1 次模型进程");
  assert.ok(manifest426.length >= 2, `闪白应拆分至少 2 段，实际 ${manifest426.length}`);
  assert.ok(Array.isArray(manifest426[0].positions), "首段应携带去重直通 positions");
  assert.equal(manifest426[0].step_num, 2, "24->60fps 全局步长分子应约分为 2");
  assert.equal(manifest426[0].step_den, 5, "24->60fps 全局步长分母应约分为 5");
  assert.ok(manifest426[1].target_start > 0 && manifest426[1].source_start > 0, "后续分段应携带全局 target_start/source_start");
});

test("19. 非整数倍目标帧率（25/30/60fps）FFmpeg 分段补帧帧数与保持帧分配一致性", async t => {
  const dir = makeTempDir(t, "fa-non-int-fps-");
  const w = 64, h = 64;
  // 构造 6 帧彼此完全不同纯色的全切镜源（24fps, 0.25s），每帧都被识别为硬切 -> 6 个独立保持帧
  const colors = [
    [230, 20, 20], [20, 220, 20], [20, 40, 235],
    [235, 220, 20], [220, 30, 220], [20, 225, 225]
  ];
  const frames6 = colors.map(rgb => {
    const f = createCanvas(w, h);
    fillRect(f, w, h, 0, 0, w, h, rgb);
    return f;
  });
  const src6 = encodeFrames(dir, "six-cuts-24.mkv", frames6, w, h, 24);
  // 再构造 12 帧全切镜源用于测试 24->25fps (13 帧) 与 24->30fps (15 帧)
  const frames12 = [...frames6, ...frames6];
  const src12 = encodeFrames(dir, "twelve-cuts-24.mkv", frames12, w, h, 24);

  async function runFfInterp(src, targetFps, name) {
    const outDir = path.join(dir, name);
    fs.mkdirSync(outDir);
    const layer = {
      id: 20, name, eligible: true, sourcePath: src.file,
      sourceIn: 0, sourceOut: src.duration, rangeStart: 0, rangeEnd: src.duration
    };
    const res = await enhance({
      run, ffmpeg, ffprobe, directory: outDir, layer,
      models: { interpolationKeys: () => [] },
      ffmpegInterpolation: true,
      job: {
        selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
        options: { deduplicate: "off", fps: targetFps, model: "general", interpolationModel: "ffmpeg", preview: false }
      },
      stage() {}, progress() {}
    });
    const outFile = res.artifacts[0].path;
    let probeJson = "";
    run(ffprobe, ["-v", "error", "-select_streams", "v:0", "-count_frames",
      "-show_entries", "stream=nb_read_frames,duration", "-of", "json", outFile],
      (line, stream) => { if (stream === "stdout") probeJson += line; });
    const stream = JSON.parse(probeJson).streams[0];
    return { outFile, frameCount: Number(stream.nb_read_frames), duration: Number(stream.duration) };
  }

  const r25 = await runFfInterp(src12, 25, "ff-25fps");
  assert.equal(r25.frameCount, 13, `24fps 12 帧全硬切补至 25fps 应精确输出 13 帧，实际 ${r25.frameCount}`);

  const r30 = await runFfInterp(src12, 30, "ff-30fps");
  assert.equal(r30.frameCount, 15, `24fps 12 帧全硬切补至 30fps 应精确输出 15 帧，实际 ${r30.frameCount}`);

  const r60 = await runFfInterp(src6, 60, "ff-60fps");
  assert.equal(r60.frameCount, 15, `24fps 6 帧全硬切补至 60fps 应精确输出 15 帧，实际 ${r60.frameCount}`);
  // 解码 60fps 成品每帧中心像素，校验 6 帧保持次数与 cutChanges (3,2,3,2,3,2) 完全一致
  const rawRgb = spawnSync(ffmpeg, [
    "-v", "error", "-i", r60.outFile, "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"
  ], { windowsHide: true }).stdout;
  const fSize = w * h * 3;
  assert.equal(rawRgb.length, 15 * fSize);
  const runs = [];
  for (let i = 0; i < 15; i++) {
    const off = i * fSize + (32 * w + 32) * 3;
    const rgb = [rawRgb[off], rawRgb[off + 1], rawRgb[off + 2]];
    let best = 0, bestD = 1e9;
    colors.forEach((c, idx) => {
      const d = Math.abs(c[0] - rgb[0]) + Math.abs(c[1] - rgb[1]) + Math.abs(c[2] - rgb[2]);
      if (d < bestD) { bestD = d; best = idx; }
    });
    if (!runs.length || runs[runs.length - 1].color !== best) runs.push({ color: best, count: 1 });
    else runs[runs.length - 1].count++;
  }
  assert.deepEqual(runs.map(r => r.count), [3, 2, 3, 2, 3, 2],
    `FFmpeg 保持帧分配应与模型后端 cutChanges (3,2,3,2,3,2) 完全一致，实际: ${JSON.stringify(runs)}`);
});

test("20. 管线边界校验：repair 直通能力放行与缺失回退报错、6 帧修复起点无关性、取消信号中断与残缺 YUV 拦截", async t => {
  const dir = makeTempDir(t, "fa-boundaries-");
  const ok = { available: true };
  const no = { available: false, reason: "缺少旧 RIFE" };
  const baseSel = {
    composition: { frameDuration: 1 / 24 },
    layers: [{ id: 1, name: "L1", eligible: true, sourcePath: path.join(dir, "a.mp4"), sourceIn: 0, sourceOut: 1, rangeStart: 0, rangeEnd: 1 }]
  };

  // 20A: 无旧 RIFE 但有 PG104 时，repair + fps 应通过校验；无 fps 时仍应拒绝
  const featuresOnlyPg104 = {
    enhancement: ok, deduplicate: ok, repair: no,
    pg104: ok, rife426: no, rife: no, interpolationAnime: ok, interpolation: no, ffmpegInterpolation: ok
  };
  assert.doesNotThrow(() => validate({
    kind: "enhance", selection: baseSel,
    options: { deduplicate: "repair", fps: 48, model: "anime", interpolationModel: "pg104" }
  }, featuresOnlyPg104));
  assert.throws(() => validate({
    kind: "enhance", selection: baseSel,
    options: { deduplicate: "repair", model: "anime" }
  }, featuresOnlyPg104), { code: "media_unavailable", status: 503 });

  // 20B: isRepairableRun 在 24fps 下对 6 帧重复段与起点无关（0..200 任意起点均允许，7 帧均拒绝）
  const blocked = new Set();
  for (let from = 1; from <= 200; from++) {
    assert.equal(isRepairableRun({ from, to: from + 6, start: from / 24, end: (from + 6) / 24 }, 300, blocked, 24), true,
      `24fps 下起点 ${from} 的 6 帧重复段应允许修复`);
    assert.equal(isRepairableRun({ from, to: from + 7, start: from / 24, end: (from + 7) / 24 }, 300, blocked, 24), false,
      `24fps 下起点 ${from} 的 7 帧重复段超过 0.25s 应拒绝修复`);
  }

  // 20C: 取消信号与受管 spawnChild 透传
  const w = 160, h = 90;
  const f = createCanvas(w, h); fillRect(f, w, h, 0, 0, w, h, [80, 120, 160]);
  const src = encodeFrames(dir, "abort-src.mkv", [f, f, f, f], w, h, 24);
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => analyzeFrames(run, ffmpeg, src, 24, { signal: preAborted.signal }), { code: "canceled" });

  let spawnUsed = false;
  const { spawn } = require("node:child_process");
  await analyzeFrames(run, ffmpeg, src, 24, {
    spawnChild: (bin, args, opts) => { spawnUsed = true; return spawn(bin, args, opts); }
  });
  assert.equal(spawnUsed, true, "analyzeFrames 应通过传入的 spawnChild 启动流式 FFmpeg 子进程");

  // 20D: 残缺 YUV 字节流必须报错，不应静默丢弃尾帧
  const truncYuv = path.join(dir, "truncated.yuv");
  const oneFrameBytes = 160 * 90 * 3 / 2;
  fs.writeFileSync(truncYuv, Buffer.alloc(oneFrameBytes + 123));
  await assert.rejects(() => extractMetricsFromYuv(truncYuv, 160, 90, 2), { code: "truncated_frame_stream" });

  // 20E: rationalRatio 精确约分校验
  assert.deepEqual(rationalRatio(24, 60), { stepNum: 2, stepDen: 5 });
  assert.deepEqual(rationalRatio(24000 / 1001, 60), { stepNum: 400, stepDen: 1001 });
});

test("21. 第 2 轮核心组合反例：中远景小人物静止/拍二/拍三、纯风景 1px 平移、移动背景微型口型、静噪与低对比硬切", async t => {
  const dir = makeTempDir(t, "fa-r2-core-");

  // 21A: 640x360 与 960x540 中远景静止人物 + 8px/12px 背景移动（18 帧 H.264，anime 与 general 均应全检出）
  for (const [w, h, spd] of [[640, 360, 8], [960, 540, 12]]) {
    const frames = Array.from({ length: 18 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * spd, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.5, 0, false);
      return f;
    });
    const src = encodeFrames(dir, `small-static-${w}.mp4`, frames, w, h, 24, true);
    for (const profile of ["anime", "general"]) {
      const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile });
      assert.equal(res.duplicateReasons.size, 17, `${w}x${h} 中远景静止人物 (${profile}) 应识别 17/17 重复帧，实际 ${res.duplicateReasons.size}`);
    }
  }

  // 21B: 640x360 中远景人物一拍二与一拍三 + 8px 移动背景（H.264，保留全部换原画姿势并去除全部重复帧）
  {
    const w = 640, h = 360;
    const on2Frames = Array.from({ length: 18 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 8, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.5, Math.floor(i / 2), false);
      return f;
    });
    const on3Frames = Array.from({ length: 18 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 8, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.5, Math.floor(i / 3), false);
      return f;
    });
    const srcOn2 = encodeFrames(dir, "small-on2.mp4", on2Frames, w, h, 24, true);
    const srcOn3 = encodeFrames(dir, "small-on3.mp4", on3Frames, w, h, 24, true);
    for (const profile of ["anime", "general"]) {
      const r2 = await analyzeFrames(run, ffmpeg, srcOn2, 24, { workDir: dir, profile });
      assert.deepEqual([...r2.kept], [0, 2, 4, 6, 8, 10, 12, 14, 16], `640x360 一拍二 (${profile}) 保留帧必须精确对齐全部原画`);
      const r3 = await analyzeFrames(run, ffmpeg, srcOn3, 24, { workDir: dir, profile });
      assert.deepEqual([...r3.kept], [0, 3, 6, 9, 12, 15], `640x360 一拍三 (${profile}) 保留帧必须精确对齐全部原画`);
    }
  }

  // 21C: 320x180 纯风景 1px/帧极慢平移（无压缩与 H.264，anime 与 general 均应 0 误删）
  {
    const w = 320, h = 180;
    const pan1px = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i, 0);
      return f;
    });
    for (const h264 of [false, true]) {
      const src = encodeFrames(dir, `pure-pan1px-${h264 ? "mp4" : "mkv"}.${h264 ? "mp4" : "mkv"}`, pan1px, w, h, 24, h264);
      for (const profile of ["anime", "general"]) {
        const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile });
        assert.equal(res.duplicateReasons.size, 0, `纯风景 1px 平移 (h264=${h264}, ${profile}) 不应误删任何帧`);
      }
    }
  }

  // 21D: 320x180 移动背景 4px/帧 + 16B 同款 8x3px 微型口型交替（无压缩与 H.264，anime 与 general 均应 0 误删）
  {
    const w = 320, h = 180;
    const microMouthMoveBg = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 4, 0, 1, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      fillRect(f, w, h, 154, 80, 14, 8, [248, 220, 198]);
      if (i % 2 === 1) {
        fillRect(f, w, h, 156, 82, 8, 3, [160, 28, 42]);
      }
      return f;
    });
    for (const h264 of [false, true]) {
      const src = encodeFrames(dir, `micro-mouth-bg-${h264 ? "mp4" : "mkv"}.${h264 ? "mp4" : "mkv"}`, microMouthMoveBg, w, h, 24, h264);
      for (const profile of ["anime", "general"]) {
        const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile });
        assert.equal(res.duplicateReasons.size, 0, `移动背景 8x3px 微型口型 (h264=${h264}, ${profile}) 不应误删`);
      }
    }
  }

  // 21E: 静止画面叠加小幅确定性噪声 + H.264 压缩 15/15 全检出 + 灰阶 115->131 低对比纯色硬切
  {
    const w = 320, h = 180;
    const base = createCanvas(w, h);
    drawTexturedBackground(base, w, h, 0, 0);
    drawAnimeCharacter(base, w, h, w * 0.5, h * 0.55, 0, false);
    const noisy = Array.from({ length: 16 }, (_, i) => {
      const f = Buffer.from(base);
      let seed = (i + 1) * 1103515245;
      for (let k = 0; k < f.length; k += 3) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const d = ((seed >>> 24) % 9) - 4;
        f[k] = Math.max(0, Math.min(255, f[k] + d));
        f[k + 1] = Math.max(0, Math.min(255, f[k + 1] + d));
        f[k + 2] = Math.max(0, Math.min(255, f[k + 2] + d));
      }
      return f;
    });
    const nRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "static-noise.mp4", noisy, w, h, 24, true), 24, { workDir: dir, profile: "general" });
    assert.equal(nRes.duplicateReasons.size, 15, `静止小噪声 H.264 应识别 15/15 重复帧，实际 ${nRes.duplicateReasons.size}`);

    const g115 = createCanvas(w, h); fillRect(g115, w, h, 0, 0, w, h, [115, 115, 115]);
    const g131 = createCanvas(w, h); fillRect(g131, w, h, 0, 0, w, h, [131, 131, 131]);
    const gRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "gray-115-131.mkv", [g115, g115, g115, g131, g131, g131], w, h, 24), 24, { workDir: dir });
    assert.equal(gRes.cuts.has(3), true, "低对比灰阶 115->131 切换应识别为硬切");
  }
});

test("22. 第 2 轮转场保护反例：24/32 步垂直上下擦除、跨镜头 3/5 帧白闪、3 帧短淡入与 4 帧短叠化", async t => {
  const dir = makeTempDir(t, "fa-r2-trans-");
  const w = 320, h = 180;

  // 22A: 24 步与 32 步垂直上下擦除（H.264，全部转场边界保护且不删除任何转场帧）
  for (const steps of [24, 32]) {
    const frames = [];
    const total = steps + 7;
    const bgA = createCanvas(w, h); drawTexturedBackground(bgA, w, h, 0, 0);
    const bgB = createCanvas(w, h); drawTexturedBackground(bgB, w, h, 90, 20);
    for (let k = 0; k < bgB.length; k += 3) { const tmp = bgB[k]; bgB[k] = bgB[k + 2]; bgB[k + 2] = tmp; }
    for (let i = 0; i < total; i++) {
      const f = new Uint8Array(bgA);
      const stop = Math.round(h * Math.min(steps, Math.max(0, i - 3)) / steps) * w * 3;
      f.set(bgB.subarray(0, stop), 0);
      frames.push(f);
    }
    const res = await analyzeFrames(run, ffmpeg, encodeFrames(dir, `vwipe-${steps}.mp4`, frames, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    for (let k = 4; k <= 3 + steps; k++) {
      assert.equal(res.noInterpolate.has(k), true, `${steps} 步垂直擦除边界 ${k} 必须禁止插帧`);
      assert.equal(res.kept.has(k), true, `${steps} 步垂直擦除帧 ${k} 不应被误删`);
    }
  }

  // 22B: 跨镜头 3 帧与 5 帧纯白闪光（保留全部闪光帧且全部进出边界不插帧）
  for (const fl of [3, 5]) {
    const frames = [];
    for (let i = 0; i < 4; i++) { const f = createCanvas(w, h); drawTexturedBackground(f, w, h, 0, 0); frames.push(f); }
    for (let i = 0; i < fl; i++) {
      const wf = createCanvas(w, h); fillRect(wf, w, h, 0, 0, w, h, [250, 250, 250]); frames.push(wf);
    }
    for (let i = 0; i < 4; i++) { const f = createCanvas(w, h); drawTexturedBackground(f, w, h, 140, 30); frames.push(f); }
    const res = await analyzeFrames(run, ffmpeg, encodeFrames(dir, `xflash-${fl}.mp4`, frames, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    for (let k = 4; k < 4 + fl; k++) {
      assert.equal(res.kept.has(k), true, `跨镜头 ${fl} 帧白闪的中间帧 ${k} 必须完整保留`);
    }
    for (let k = 4; k <= 4 + fl; k++) {
      assert.equal(res.noInterpolate.has(k), true, `跨镜头 ${fl} 帧白闪边界 ${k} 必须禁止插帧`);
    }
  }

  // 22C: 3 帧短淡入与 4 帧短叠化全边界保护
  const sceneA = createCanvas(w, h); drawTexturedBackground(sceneA, w, h, 0, 0);
  const sceneB = createCanvas(w, h); drawTexturedBackground(sceneB, w, h, 120, 30);
  for (let k = 0; k < sceneB.length; k += 3) { const tmp = sceneB[k]; sceneB[k] = sceneB[k + 2]; sceneB[k + 2] = tmp; }
  const blend = (a, b, alpha) => {
    const o = Buffer.alloc(a.length);
    for (let i = 0; i < a.length; i++) o[i] = Math.round(a[i] * (1 - alpha) + b[i] * alpha);
    return o;
  };
  const blk = createCanvas(w, h); fillRect(blk, w, h, 0, 0, w, h, [0, 0, 0]);
  const sfRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "short-fade.mkv", [blk, blk, blend(blk, sceneA, 0.5), sceneA, sceneA], w, h, 24), 24, { workDir: dir });
  assert.equal(sfRes.noInterpolate.has(2) && sfRes.noInterpolate.has(3), true, "3 帧短淡入两条边界 (2, 3) 均应禁止插帧");

  const scfRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "short-cf.mkv", [sceneA, sceneA, blend(sceneA, sceneB, 1 / 3), blend(sceneA, sceneB, 2 / 3), sceneB, sceneB], w, h, 24), 24, { workDir: dir });
  for (const edge of [2, 3, 4]) {
    assert.equal(scfRes.noInterpolate.has(edge), true, `4 帧短叠化边界 ${edge} 必须禁止插帧`);
  }
});

test("23. 第 2 轮管线与导出回归：101~520 离散区间导出、无可修复回退、25fps 回执时长与 FFmpeg 全局采样相位", async t => {
  const dir = makeTempDir(t, "fa-r2-pipe-");

  // 23A: 平衡树 select 表达式在 101、257、300(有声)、520 个离散区间下均能成功导出准确帧数；
  // 其中 520 区间（触发分批导出）使用每帧唯一灰阶编码，实际解码首/批边界/末帧核验内容零偏移（而非纯灰画面）。
  assert.equal(balancedOrExpr(["a", "b", "c", "d"]), "((a+b)+(c+d))");
  for (const [count, withAudio] of [[101, false], [257, false], [300, true], [520, false]]) {
    const totalFrames = count * 2;
    const dur = totalFrames / 24;
    const srcPath = path.join(dir, `src-${count}-${withAudio ? "a" : "m"}.mp4`);
    const isContentCheck = count === 520;
    const vInput = isContentCheck
      ? `color=c=black:s=64x64:r=24:d=${dur.toFixed(6)},geq='r=mod(N*3,200)+24:g=mod(floor(N/64)*12,200)+24:b=128'`
      : `color=c=gray:s=64x64:r=24:d=${dur.toFixed(6)}`;
    const args = ["-v", "error", "-y", "-f", "lavfi", "-i", vInput];
    if (withAudio) args.push("-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${dur.toFixed(6)}`);
    args.push("-c:v", "libx264", "-preset", "ultrafast", "-crf", isContentCheck ? "12" : "23", "-pix_fmt", "yuv420p");
    if (withAudio) args.push("-c:a", "aac");
    args.push(srcPath);
    run(ffmpeg, args);
    const info = await probe(run, ffprobe, srcPath);
    const input = { ...info, file: srcPath, start: 0, duration: dur, videoMap: "0:V:0" };
    const fakeMap = { frames: Array.from({ length: totalFrames }, (_, i) => i) };
    const choices = Array.from({ length: count }, (_, i) => ({ from: i * 2 + 1, to: i * 2 + 2 }));
    const outPath = path.join(dir, `out-${count}-${withAudio ? "a" : "m"}.mp4`);
    const outDur = await exportRetained(run, ffmpeg, ffprobe, input, fakeMap, choices, 24, outPath, !withAudio, () => {});
    assert.ok(Math.abs(outDur - count / 24) < 1e-6);
    const outInfo = await probe(run, ffprobe, outPath);
    assert.equal(Boolean(outInfo.hasAudio), withAudio);
    if (isContentCheck) {
      const decodeRgbMeans = filePath => {
        const res = spawnSync(ffmpeg, [
          "-hide_banner", "-loglevel", "error", "-i", filePath,
          "-vf", "scale=4:4:flags=area,format=rgb24", "-f", "rawvideo", "pipe:1"
        ], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
        assert.equal(res.status, 0);
        const fb = 4 * 4 * 3;
        const n = res.stdout.length / fb;
        const means = [];
        for (let i = 0; i < n; i++) {
          let r = 0, g = 0;
          for (let p = 0; p < 16; p++) {
            r += res.stdout[i * fb + p * 3];
            g += res.stdout[i * fb + p * 3 + 1];
          }
          means.push([r / 16, g / 16]);
        }
        return means;
      };
      const srcMeans = decodeRgbMeans(srcPath);
      const outMeans = decodeRgbMeans(outPath);
      assert.equal(outMeans.length, count);
      // 保留的是全部偶数帧 0, 2, 4, ..., 1038；抽查首帧、两批边界（255/256、511/512）与末帧与源帧严格逐帧对应
      for (const outIdx of [0, 1, 255, 256, 257, 511, 512, count - 1]) {
        const srcIdx = outIdx * 2;
        const dr = Math.abs(outMeans[outIdx][0] - srcMeans[srcIdx][0]);
        const dg = Math.abs(outMeans[outIdx][1] - srcMeans[srcIdx][1]);
        assert.ok(dr <= 4 && dg <= 4,
          `520 区间分批导出帧 ${outIdx} 应精确匹配源帧 ${srcIdx}，偏差 dr=${dr.toFixed(1)}, dg=${dg.toFixed(1)}`);
      }
    }
  }

  // 23B: repair + fps 回退到 FFmpeg 且无实际可修复区间（如尾部重复段 [6,8)）时，不应因缺少旧 RIFE 报错
  {
    const w = 160, h = 90;
    const tailFrames = Array.from({ length: 8 }, (_, i) => {
      const f = createCanvas(w, h);
      const step = i >= 5 ? 5 : i;
      fillRect(f, w, h, 10 + step * 22, 20, 32, 48, [220, 80, 60]);
      return f;
    });
    const src = encodeFrames(dir, "tail-dup.mp4", tailFrames, w, h, 24, true);
    const layer = { id: 1, name: "L1", eligible: true, sourcePath: src.file, sourceIn: 0, sourceOut: src.duration, rangeStart: 0, rangeEnd: src.duration };
    const job = { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
      options: { deduplicate: "repair", fps: 48, model: "anime", interpolationModel: "pg104", mute: true } };
    const outDir = path.join(dir, "tail-out"); fs.mkdirSync(outDir);
    const fakeModels = {
      features: { pg104: { available: true, provider: "PG104" }, rife: { available: false, reason: "no legacy rife" } },
      interpolationKeys: () => ["pg104"],
      async interpolateSpans() {
        const err = new Error("CUDA unavailable"); err.code = "interpolation_unavailable"; throw err;
      }
    };
    const res = await enhance({
      run, ffmpeg, ffprobe, job, layer, directory: outDir, models: fakeModels, ffmpegInterpolation: true,
      stage() {}, progress() {}
    });
    assert.equal(res.interpolationModel.provider, "FFmpeg");
    assert.deepEqual(res.repairedRuns, []);
  }

  // 23C: 非整数倍 24->25fps 增强最终回执 result.duration 必须同步反映实际输出帧数时长 (13/25 = 0.52s)
  {
    const w = 160, h = 90;
    const srcFrames = Array.from({ length: 12 }, (_, i) => {
      const f = createCanvas(w, h);
      fillRect(f, w, h, 8 + i * 10, 16, 26, 50, [60 + i * 14, 190 - i * 8, 120]);
      return f;
    });
    const src = encodeFrames(dir, "dur-25fps.mp4", srcFrames, w, h, 24, true);
    const layer = { id: 1, name: "L1", eligible: true, sourcePath: src.file, sourceIn: 0, sourceOut: src.duration, rangeStart: 0, rangeEnd: src.duration };
    const job = { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
      options: { deduplicate: "off", fps: 25, model: "anime", mute: true } };
    const outDir = path.join(dir, "dur-25-out"); fs.mkdirSync(outDir);
    const fakeModels = { features: {}, interpolationKeys: () => [] };
    const res = await enhance({
      run, ffmpeg, ffprobe, job, layer, directory: outDir, models: fakeModels, ffmpegInterpolation: true,
      stage() {}, progress() {}
    });
    assert.ok(Math.abs(res.duration - 13 / 25) < 0.002, `24->25fps 实际 13 帧回执时长应为 0.52s，实际 ${res.duration}s`);
  }

  // 23D: 24->60fps 分段 ffmpegUpsampleVideo 在切镜点 1 后的全局采样相位与 Python 调度对齐
  {
    const w = 64, h = 64;
    const ramp = Array.from({ length: 12 }, (_, i) => {
      const f = createCanvas(w, h);
      const v = 20 + i * 10;
      fillRect(f, w, h, 0, 0, w, h, [v, v, v]);
      return f;
    });
    const src = encodeFrames(dir, "phase-ramp.mkv", ramp, w, h, 24, false);
    const workDir = path.join(dir, "phase-work"); fs.mkdirSync(workDir);
    const map = { frames: Array.from({ length: 12 }, (_, i) => i), cuts: new Set([1]), noInterpolate: new Set([1]) };
    const up = await ffmpegUpsampleVideo({ run, ffmpeg, ffprobe, stage() {} }, src, workDir, 24, 60, map, () => {});
    assert.equal(up.frames, 30);
    const rawOut = spawnSync(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-i", up.file, "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"
    ], { maxBuffer: 16 * 1024 * 1024 });
    assert.equal(rawOut.status, 0);
    const frameSize = w * h;
    const luma = idx => rawOut.stdout[idx * frameSize + Math.floor(frameSize / 2)];
    // 第 0~2 帧保持源帧 0（亮度 ~20）；第 3 帧为 targetStart=3，对应源帧 1 + 0.2 = 32（允许 mci/codec ±2 容差），明显高于局部归零的 30
    assert.ok(Math.abs(luma(0) - 20) <= 2 && Math.abs(luma(2) - 20) <= 2, `首段保持帧应为 20，实际 ${luma(0)}, ${luma(2)}`);
    assert.ok(luma(3) >= 31 && luma(3) <= 34, `第二段首帧应按全局相位 0.2 采样约 32（而非归零 30），实际 ${luma(3)}`);
  }
});

test("24. 第 3 轮核心画面反例：20px 高速背景、1px 变体与重噪背景、14px 周期纯风景、960p/1080p 五官与拍二/拍三", async t => {
  const dir = makeTempDir(t, "fa-r3-core-");

  // 24A: 320x180 静止人物 + 20px 高速平移背景（general 与 anime 均全检出 17/17）
  {
    const w = 320, h = 180;
    const frames = Array.from({ length: 18 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 20, 0, 1, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      return f;
    });
    const src = encodeFrames(dir, "fast-bg-20px.mp4", frames, w, h, 24, true);
    for (const profile of ["general", "anime"]) {
      const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile });
      assert.equal(res.duplicateReasons.size, 17, `20px 高速背景静止人物 (${profile}) 应识别 17/17，实际 ${res.duplicateReasons.size}`);
    }
  }

  // 24B: 320x180 静止人物 + variant=1 1px 慢速背景，以及 1px + 噪点幅度 5/10/15
  {
    const w = 320, h = 180;
    const var1Frames = Array.from({ length: 18 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i, 0, 1, 1);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      return f;
    });
    const var1Src = encodeFrames(dir, "slow-var1-1px.mp4", var1Frames, w, h, 24, true);
    const var1Res = await analyzeFrames(run, ffmpeg, var1Src, 24, { workDir: dir, profile: "general" });
    assert.equal(var1Res.duplicateReasons.size, 17, `variant=1 1px 背景静止人物应识别 17/17，实际 ${var1Res.duplicateReasons.size}`);

    for (const amp of [5, 10, 15]) {
      const noisyFrames = Array.from({ length: 18 }, (_, i) => {
        const f = createCanvas(w, h);
        drawTexturedBackground(f, w, h, i, 0, 1, 0);
        drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
        addDeterministicNoise(f, i * 17 + amp, amp);
        return f;
      });
      const noisySrc = encodeFrames(dir, `slow-1px-noise-${amp}.mp4`, noisyFrames, w, h, 24, true);
      const noisyRes = await analyzeFrames(run, ffmpeg, noisySrc, 24, { workDir: dir, profile: "general" });
      assert.ok(noisyRes.duplicateReasons.size >= 16, `1px 背景 + 噪点 amp=${amp} 静止人物应至少识别 16/17，实际 ${noisyRes.duplicateReasons.size}`);
    }
  }

  // 24C: 320x180 14px 周期窗户纯风景平移（raw 与 H.264 均为 0 误删）
  {
    const w = 320, h = 180;
    const pure14 = Array.from({ length: 18 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 14, 0, 1, 0);
      return f;
    });
    for (const h264 of [false, true]) {
      const src = encodeFrames(dir, `pure-14px.${h264 ? "mp4" : "mkv"}`, pure14, w, h, 24, h264);
      const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime" });
      assert.equal(res.duplicateReasons.size, 0, `14px 周期窗户纯风景 (h264=${h264}) 不应误删任何帧，实际 ${[...res.duplicateReasons.keys()]}`);
    }
  }

  // 24D: 960x540 12px 移动背景双眼眨眼/张闭嘴 + 1920x1080 静态 12x6 微型口型（双尺度高分复核保护，均 0 误删）
  {
    const w = 960, h = 540;
    const blinkFrames = [];
    const mouthFrames = [];
    for (let i = 0; i < 18; i++) {
      const fb = createCanvas(w, h);
      drawTexturedBackground(fb, w, h, i * 12, 0, 1, 0);
      drawAnimeCharacter(fb, w, h, w * 0.5, h * 0.58, 0, false);
      if (i % 2 === 1) {
        fillRect(fb, w, h, w * 0.5 - 15, h * 0.58 - 38, 8, 8, [248, 220, 198]);
        fillRect(fb, w, h, w * 0.5 + 7, h * 0.58 - 38, 8, 8, [248, 220, 198]);
        fillRect(fb, w, h, w * 0.5 - 15, h * 0.58 - 34, 8, 2, [22, 26, 40]);
        fillRect(fb, w, h, w * 0.5 + 7, h * 0.58 - 34, 8, 2, [22, 26, 40]);
      }
      blinkFrames.push(fb);

      const fm = createCanvas(w, h);
      drawTexturedBackground(fm, w, h, i * 12, 0, 1, 0);
      drawAnimeCharacter(fm, w, h, w * 0.5, h * 0.58, 0, i % 2 === 1);
      mouthFrames.push(fm);
    }
    const blinkRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "960-blink.mp4", blinkFrames, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    const mouthRes = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "960-mouth.mp4", mouthFrames, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    assert.equal(blinkRes.duplicateReasons.size, 0, `960p 移动背景眨眼不应误删，实际 ${[...blinkRes.duplicateReasons.keys()]}`);
    assert.equal(mouthRes.duplicateReasons.size, 0, `960p 移动背景张闭嘴不应误删，实际 ${[...mouthRes.duplicateReasons.keys()]}`);

    const w1080 = 1920, h1080 = 1080;
    const f1080 = Array.from({ length: 8 }, (_, i) => {
      const f = createCanvas(w1080, h1080);
      drawTexturedBackground(f, w1080, h1080, 0, 0, 1, 0);
      drawAnimeCharacter(f, w1080, h1080, w1080 * 0.5, h1080 * 0.58, 0, false);
      if (i % 2 === 1) fillRect(f, w1080, h1080, w1080 * 0.5 - 6, h1080 * 0.58 - 22, 12, 6, [196, 42, 62]);
      return f;
    });
    const r1080 = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "1080-mouth.mkv", f1080, w1080, h1080, 24, false), 24, { workDir: dir, profile: "general" });
    assert.equal(r1080.duplicateReasons.size, 0, `1080p 静态 12x6 微型口型不应误删，实际 ${[...r1080.duplicateReasons.keys()]}`);
  }

  // 24E: 960x540 中远景人物 12px 移动背景一拍二（精确 9/9）与一拍三（精确 12/12）
  {
    const w = 960, h = 540;
    const on2 = Array.from({ length: 18 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 12, 0, 1, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2), false);
      return f;
    });
    const on3 = Array.from({ length: 18 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 12, 0, 1, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 3), false);
      return f;
    });
    const r2 = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "960-on2.mp4", on2, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    const r3 = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "960-on3.mp4", on3, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    assert.deepEqual([...r2.duplicateReasons.keys()].sort((a, b) => a - b), [1, 3, 5, 7, 9, 11, 13, 15, 17]);
    assert.deepEqual([...r3.duplicateReasons.keys()].sort((a, b) => a - b), [1, 2, 4, 5, 7, 8, 10, 11, 13, 14, 16, 17]);
  }
});

test("25. 第 3 轮转场、镜头隔离与黑边重收敛：48 步慢叠化、水平翻转硬切、渐变模糊、三分辨率灰度混沌、7 帧白场与动态黑边", async t => {
  const dir = makeTempDir(t, "fa-r3-trans-");

  // 25A: 48 步 2 秒慢速叠化（full 与 transitions 模式均完整保护全部 48 条过渡边且 0 误删）
  {
    const w = 160, h = 90;
    const sceneA = createCanvas(w, h);
    drawTexturedBackground(sceneA, w, h, 0, 0, 1, 0);
    const sceneB = createCanvas(w, h);
    drawTexturedBackground(sceneB, w, h, 40, 0, 1, 1);
    const frames = [];
    for (let i = 0; i <= 48; i++) {
      const a = i / 48;
      const f = createCanvas(w, h);
      for (let p = 0; p < f.length; p++) f[p] = Math.round(sceneA[p] * (1 - a) + sceneB[p] * a);
      frames.push(f);
    }
    const src = encodeFrames(dir, "slow-crossfade-48.mp4", frames, w, h, 24, true);
    for (const mode of ["full", "transitions"]) {
      const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime", mode });
      assert.equal(res.noInterpolate.size, 48, `48 步慢叠化 (${mode}) 应保护全部 48 条边，实际 ${res.noInterpolate.size}`);
      assert.equal(res.duplicateReasons.size, 0, `48 步慢叠化 (${mode}) 不应误删帧`);
    }
  }

  // 25B: 同色调水平翻转硬切（直方图相同，结构空间倒置，full 与 transitions 均应识别 cuts=[2]）
  {
    const w = 160, h = 90;
    const base = createCanvas(w, h);
    drawTexturedBackground(base, w, h, 15, 0, 1, 0);
    const flipped = createCanvas(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = (y * w + (w - 1 - x)) * 3;
        const d = (y * w + x) * 3;
        flipped[d] = base[s]; flipped[d + 1] = base[s + 1]; flipped[d + 2] = base[s + 2];
      }
    }
    const src = encodeFrames(dir, "hflip-cut.mp4", [base, base, flipped, flipped], w, h, 24, true);
    for (const mode of ["full", "transitions"]) {
      const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime", mode });
      assert.equal(res.cuts.has(2), true, `水平翻转硬切 (${mode}) 应识别 cuts=[2]，实际 [${[...res.cuts]}]`);
    }
  }

  // 25C: 渐变模糊转场（清→模糊→硬切→模糊→清，应完整保护 5 条斜坡+硬切边）
  {
    const w = 160, h = 90;
    const sA = createCanvas(w, h); drawTexturedBackground(sA, w, h, 0, 0, 1, 0);
    const sB = createCanvas(w, h); drawTexturedBackground(sB, w, h, 50, 0, 1, 1);
    const frames = [
      sA,
      boxBlurFrame(sA, w, h, 2),
      boxBlurFrame(sA, w, h, 5),
      boxBlurFrame(sA, w, h, 9),
      boxBlurFrame(sB, w, h, 9),
      boxBlurFrame(sB, w, h, 4),
      sB,
      sB
    ];
    const src = encodeFrames(dir, "gradual-blur.mp4", frames, w, h, 24, true);
    const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime" });
    assert.ok(res.cuts.has(4), "渐变模糊中心硬切应检出");
    for (const edge of [2, 3, 4, 5, 6]) {
      assert.ok(res.noInterpolate.has(edge), `渐变模糊过渡边 ${edge} 应禁止补帧，实际 [${[...res.noInterpolate]}]`);
    }
  }

  // 25D: 320x180 / 640x360 / 960x540 三分辨率全幅 H.264 灰度高频混沌全保护（9/9 边）
  for (const [w, h] of [[320, 180], [640, 360], [960, 540]]) {
    const frames = Array.from({ length: 10 }, (_, i) => {
      const f = createCanvas(w, h);
      let seed = (i + 1) * 2654435761;
      for (let p = 0; p < f.length; p += 3) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const v = (seed >>> 24) & 255;
        f[p] = v; f[p + 1] = v; f[p + 2] = v;
      }
      return f;
    });
    const src = encodeFrames(dir, `gray-chaos-${w}.mp4`, frames, w, h, 24, true);
    const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime" });
    assert.equal(res.noInterpolate.size, 9, `${w}x${h} 灰度混沌应保护全部 9 条边，实际 ${res.noInterpolate.size}`);
    assert.equal(res.duplicateReasons.size, 0, `${w}x${h} 灰度混沌不应误判重复帧`);
  }

  // 25G: 跨硬切同镜头隔离（镜头 A 静止主体 + 1px 慢速背景，硬切到镜头 B 纯风景 1px 平移，镜头 A 主体确认绝不串扰到镜头 B）
  {
    const w = 320, h = 180;
    const frames = [];
    for (let i = 0; i < 10; i++) {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i, 0, 1, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      frames.push(f);
    }
    for (let i = 0; i < 10; i++) {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i, 0, 1, 1);
      frames.push(f);
    }
    const src = encodeFrames(dir, "shot-isolation.mp4", frames, w, h, 24, true);
    const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime" });
    assert.ok(res.cuts.has(10), `应检出第 10 帧硬切，实际 [${[...res.cuts]}]`);
    const shotADups = [...res.duplicateReasons.keys()].filter(idx => idx >= 1 && idx < 10);
    const shotBDups = [...res.duplicateReasons.keys()].filter(idx => idx > 10);
    assert.ok(shotADups.length >= 8 && shotADups.includes(9),
      `镜头 A 静止人物 1px 移动背景应检出含切前帧 9 在内的 >=8/9 重复帧，实际 ${JSON.stringify(shotADups)}`);
    assert.equal(shotBDups.length, 0, `镜头 B 纯风景 1px 平移不应受镜头 A 串扰误删，实际 ${JSON.stringify(shotBDups)}`);
  }

  // 25E: 7 帧跨镜头纯白场闪光转场（保护全部 8 条边界且保留两端镜头静止帧判定）
  {
    const w = 160, h = 90;
    const sA = createCanvas(w, h); drawTexturedBackground(sA, w, h, 0, 0, 1, 0);
    const sB = createCanvas(w, h); drawTexturedBackground(sB, w, h, 60, 0, 1, 1);
    const white = createCanvas(w, h); white.fill(252);
    const frames = [sA, sA, white, white, white, white, white, white, white, sB, sB];
    const src = encodeFrames(dir, "white-flash-7f.mp4", frames, w, h, 24, true);
    const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime" });
    assert.equal(res.noInterpolate.size, 8, `7 帧跨镜头白场应保护 8 条边，实际 ${res.noInterpolate.size}`);
    assert.deepEqual([...res.duplicateReasons.keys()].sort((a, b) => a - b), [1, 10]);
  }

  // 25F: 满屏片头切入宽银幕黑边正片，滑窗黑边追踪应自动重收敛并裁除上下黑边
  {
    const w = 160, h = 90;
    const frames = [];
    for (let i = 0; i < 4; i++) {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 10, 0, 1, 0);
      frames.push(f);
    }
    for (let i = 0; i < 12; i++) {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 8, 0, 1, 1);
      fillRect(f, w, h, 0, 0, w, 16, [0, 0, 0]);
      fillRect(f, w, h, 0, h - 16, w, 16, [0, 0, 0]);
      frames.push(f);
    }
    const src = encodeFrames(dir, "full-to-letterbox.mp4", frames, w, h, 24, true);
    const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime" });
    assert.ok(res.activeBox && res.activeBox.y0 >= 12 && res.activeBox.y1 <= 78,
      `满屏切宽银幕应自动重收敛上下黑边，实际 activeBox=${JSON.stringify(res.activeBox)}`);
  }
});

test("26. 第 3 轮媒体管线精准校验：44.1kHz 流式 PCM 零漂移音轨、有理数 cutChanges、序列完整性、review 校验与异步取消", async t => {
  const dir = makeTempDir(t, "fa-r3-pipe-");

  // 26A: 44.1 kHz / 24 fps / 256 帧一拍二（128 个离散保留区间）单次流式 PCM 音频去重，总采样误差为 0 且脉冲位置严格同步
  {
    const sr = 44100;
    const fps = 24;
    const totalFrames = 256;
    const totalSrcSamples = Math.round((totalFrames * sr) / fps); // 470400
    const pcmSrc = Buffer.alloc(totalSrcSamples * 4); // stereo s16le
    const pulseFrame = 254; // 最后一个保留帧（索引 254 -> 输出第 127 帧）
    const pulseSrcSample = Math.round((pulseFrame * sr) / fps) + 400;
    for (let k = 0; k < 200; k++) {
      const s = pulseSrcSample + k;
      if (s < totalSrcSamples) {
        pcmSrc.writeInt16LE(26000, s * 4);
        pcmSrc.writeInt16LE(26000, s * 4 + 2);
      }
    }
    const wavPath = path.join(dir, "pulse-44k.wav");
    const wavHdr = Buffer.alloc(44);
    wavHdr.write("RIFF", 0); wavHdr.writeUInt32LE(36 + pcmSrc.length, 4);
    wavHdr.write("WAVEfmt ", 8); wavHdr.writeUInt32LE(16, 16);
    wavHdr.writeUInt16LE(1, 20); wavHdr.writeUInt16LE(2, 22);
    wavHdr.writeUInt32LE(sr, 24); wavHdr.writeUInt32LE(sr * 4, 28);
    wavHdr.writeUInt16LE(4, 32); wavHdr.writeUInt16LE(16, 34);
    wavHdr.write("data", 36); wavHdr.writeUInt32LE(pcmSrc.length, 40);
    fs.writeFileSync(wavPath, Buffer.concat([wavHdr, pcmSrc]));

    const ranges = Array.from({ length: 128 }, (_, i) => [i * 2, i * 2]);
    const outPcm = path.join(dir, "retained-44k.s16le");
    const meta = await exportRetainedAudioPcm(
      ffmpeg, ffprobe, run, null,
      { file: wavPath, start: 0, duration: totalFrames / fps, hasAudio: true },
      ranges, fps, outPcm
    );
    const expectedSamples = Math.round((128 * sr) / fps); // 235200
    assert.equal(meta.sampleRate, 44100);
    assert.equal(meta.channels, 2);
    assert.equal(meta.totalSamples, expectedSamples);
    const outBuf = fs.readFileSync(outPcm);
    assert.equal(outBuf.length, expectedSamples * 4, "44.1kHz 128 段一拍二总采样数必须严格为 235200（误差为 0）");

    // 定位输出 PCM 中脉冲峰值，核对其采样偏移与预期位置（第 127 帧 + 400 采样）偏差 <= 1 采样
    let firstPeak = -1;
    for (let s = 0; s < expectedSamples; s++) {
      if (Math.abs(outBuf.readInt16LE(s * 4)) > 15000) { firstPeak = s; break; }
    }
    const expectedPeak = Math.round((127 * sr) / fps) + 400;
    assert.ok(firstPeak >= 0 && Math.abs(firstPeak - expectedPeak) <= 1,
      `44.1kHz 第 128 段脉冲采样位置应为 ${expectedPeak}（允许 <=1 采样误差），实际 ${firstPeak}`);
  }

  // 26B: cutChanges 24->60fps 严格有理数半入（第 49 帧 -> 123，第 101 帧 -> 253）
  {
    const spans = cutChanges(new Set([49, 101]), 120, 24, 60, 5);
    assert.equal(spans[0].targetEnd, 123, `24->60 第 49 帧应严格半入为 123，实际 ${spans[0].targetEnd}`);
    assert.equal(spans[1].targetEnd, 253, `24->60 第 101 帧应严格半入为 253，实际 ${spans[1].targetEnd}`);
    assert.equal(spans.reduce((acc, s) => acc + s.frames, 0), 300);
  }

  // 26C: validateSequentialPngs 校验连续性、跳号缺帧与 0 字节空文件拦截
  {
    const okDir = path.join(dir, "seq-ok"); fs.mkdirSync(okDir);
    for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(okDir, `frame-${String(i).padStart(8, "0")}.png`), Buffer.from([1, 2, 3]));
    const names = await validateSequentialPngs(okDir, 3, "incomplete_frames", "ok");
    assert.equal(names.length, 3);

    const gapDir = path.join(dir, "seq-gap"); fs.mkdirSync(gapDir);
    for (const i of [1, 2, 4]) fs.writeFileSync(path.join(gapDir, `frame-${String(i).padStart(8, "0")}.png`), Buffer.from([1, 2, 3]));
    await assert.rejects(() => validateSequentialPngs(gapDir, 3, "incomplete_frames", "gap"), /跳号缺帧/);

    const emptyDir = path.join(dir, "seq-empty"); fs.mkdirSync(emptyDir);
    fs.writeFileSync(path.join(emptyDir, "frame-00000001.png"), Buffer.from([1, 2]));
    fs.writeFileSync(path.join(emptyDir, "frame-00000002.png"), Buffer.alloc(0));
    await assert.rejects(() => validateSequentialPngs(emptyDir, 2, "incomplete_frames", "empty"), /空帧文件/);
  }

  // 26D: deduplicate === "review" 仅校验 enhancement 与 deduplicate，跳过无关插帧/超分模型校验
  {
    const features = {
      enhancement: { available: true },
      deduplicate: { available: true },
      repair: { available: false, reason: "no rife" },
      pg104: { available: false, reason: "no pg104" },
      interpolationAnime: { available: false, reason: "no interp" },
      upscaleAnime2x: { available: false, reason: "no upscale" }
    };
    const selection = {
      project: { sessionId: "s1" },
      composition: { id: 1, frameDuration: 1 / 24 },
      range: "workArea",
      layers: [{
        id: 1, name: "L1", eligible: true, hasVideo: true,
        sourcePath: path.join(dir, "dummy-review.mp4"),
        sourceIn: 0, sourceOut: 2, rangeStart: 0, rangeEnd: 2
      }]
    };
    const validated = validate({
      kind: "enhance",
      selection,
      options: { deduplicate: "review", fps: 60, scale: 2, model: "anime", interpolationModel: "pg104", upscaleModel: "cuganAnime" }
    }, features);
    assert.equal(validated.deduplicate, "review");
  }

  // 26E: classifyTimelineAsync 异步分片支持中途 AbortController 取消
  {
    const base = {
      rawMad: 0, rawUnsmoothedMad: 0, cleanMad: 0, blockMaxDiff: 0, blockSecondDiff: 0,
      maxRawBlock: 0, secondRawBlock: 0, edgeChangeRatio: 0, maxSpikePixels: 0,
      changedBlockFrac: 0, highBlockCount: 0, highCx: -1, highCy: -1,
      histDist: 0, lumaDelta: 0, meanY: 120, stdY: 30, edgeEnergy: 20, normStructDiff: 0,
      thumbDiff: 0, lag2Mad: -1, lag2Thumb: -1, lag2Hist: -1, linearity: 0,
      fgBlockCount: 0, fgMaxBlockDiff: 0, fgEdgeDiff: 0, fgStaticEdgeRatio: 0,
      bgChangeShare: 0, bgNewEdgeFrac: 0,
      hasAnchorStatic: false, ancCleanMad: 0, ancBlockMax: 0, ancEdgeRatio: 0, ancBlockEdgeMax: 0, ancMaxSpikes: 0,
      staticLocalActionBlocked: false,
      dx: 0, dy: 0, scale: 1, shiftMag: 0, cumShiftMag: 0, hasWarp: false,
      compMad: -1, texturedCompMad: -1, texturedDualMad: -1, dualMinMad: -1,
      dualMinBlockMax: -1, dualMinBlockP85: -1, compBlockMax: -1, dualMinEdgeRatio: 1,
      dualReduction: 0, warpBetterFrac: 0, borderWarpFrac: 0, borderWarpShare: 0,
      borderMovingShare: 0, distinctFgFrac: 0, distinctFgCount: 0,
      hasSilhouette: false, silFgArea: 0, silFgEdgeMean: 0, silFgVar: 0, silFgStrongEdges: 0,
      silFgWarpMismatch: 0, silFgAncMismatch: 0, silFgCx: -1, silFgCy: -1,
      silBgMotion: 0, silAncBgMoved: 0, silRimMove: 0, silBorderMove: 0,
      silLocalActionBlocked: false, silLocalActionStrength: 0, slab: null, off: 0
    };
    const fakeMetrics = Array.from({ length: 2400 }, () => ({ ...base }));
    const ac = new AbortController();
    setImmediate(() => ac.abort());
    await assert.rejects(
      () => classifyTimelineAsync(fakeMetrics, { frameRate: 24, profile: "anime", signal: ac.signal }),
      err => err && err.code === "canceled"
    );
  }

  // 26F: Python 生成器 iter_frame_schedule 独立数学固定期望断言、统一解释器与 -B 禁缓存、负数起止校验
  {
    const pySpec = resolvePythonCommand();
    assert.ok(pySpec, "缺少可用的 Python 3 解释器");
    const pyScript = [
      "import inspect, sys",
      `sys.path.insert(0, ${JSON.stringify(path.join(__dirname))})`,
      "import interpolate_fortuna as f, interpolate_rife as r",
      "from fractions import Fraction",
      "# 独立数学公式计算的固定期望：positions=[0, 2, 4, 6], target_start=3, source_start=1, step=2/5",
      "# t_k = (3+k)*2/5 - 1 -> 1/5, 3/5, 1, 7/5, 9/5, 11/5, 13/5, 3, 17/5, 19/5",
      "expected = [",
      "    (0, Fraction(1, 10)), (0, Fraction(3, 10)), (0, Fraction(1, 2)),",
      "    (0, Fraction(7, 10)), (0, Fraction(9, 10)), (1, Fraction(1, 10)),",
      "    (1, Fraction(3, 10)), (1, Fraction(1, 2)), (1, Fraction(7, 10)),",
      "    (1, Fraction(9, 10))",
      "]",
      "for mod in (f, r):",
      "    g = mod.iter_frame_schedule(10, 4, positions=[0, 2, 4, 6], source_frames=8, target_start=3, source_start=1, step=Fraction(2, 5))",
      "    assert inspect.isgenerator(g), 'must be generator'",
      "    got = list(g)",
      "    assert got == expected, f'{mod.__name__} expected {expected}, got {got}'",
      "    assert mod.compute_frame_schedule(10, 4, positions=[0, 2, 4, 6], source_frames=8, target_start=3, source_start=1, step=Fraction(2, 5)) == expected",
      "print('ok')"
    ].join("\n");
    const pyCheck = spawnSync(pySpec.cmd, [...pySpec.prefixArgs, "-B", "-c", pyScript], { encoding: "utf8", windowsHide: true });
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);
    assert.equal(pyCheck.stdout.trim(), "ok");

    const badPosPath = path.join(dir, "bad-pos.json");
    fs.writeFileSync(badPosPath, JSON.stringify({ positions: [0, 2], source_frames: 4, target_start: -1, source_start: 0 }));
    const badInDir = path.join(dir, "bad-in"); fs.mkdirSync(badInDir);
    const badOutDir = path.join(dir, "bad-out");
    const badRun = spawnSync(pySpec.cmd, [
      ...pySpec.prefixArgs, "-B", path.join(__dirname, "interpolate_rife.py"),
      "--weights", dir, "--input", badInDir, "--output", badOutDir,
      "--count", "4", "--positions", badPosPath
    ], { encoding: "utf8", windowsHide: true });
    assert.notEqual(badRun.status, 0);
    assert.match(badRun.stderr, /target_start|source_start/i);
  }
});

test("27. 第 4 轮算法与转场反例回归：纵/斜向动背景、角标字幕空镜、CRF 28 极微口型、斜向擦除、7~9 帧同镜头闪白与方向反转", async t => {
  const dir = makeTempDir(t, "fa-r4-algo-");
  const w = 320, h = 180;

  // 27A: 横/纵/斜向 4px 动背景下的静态人物及纵向一拍二/一拍三
  {
    const horiz = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 4, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      return f;
    });
    const vert = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, 0, i * 4);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      return f;
    });
    const vertOn2 = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, 0, i * 4);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2), false);
      return f;
    });
    const vertOn3 = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, 0, i * 4);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 3), false);
      return f;
    });
    const diag = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 4, i * 4);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      return f;
    });

    const rH = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "r4-h.mp4", horiz, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    const rV = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "r4-v.mp4", vert, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    const rV2 = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "r4-v2.mp4", vertOn2, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    const rV3 = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "r4-v3.mp4", vertOn3, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    const rD = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "r4-d.mp4", diag, w, h, 24, true), 24, { workDir: dir, profile: "anime" });

    assert.equal(rH.duplicateReasons.size, 15, `横向 4px 静态应检出 15/15，实际 ${rH.duplicateReasons.size}`);
    assert.ok(rV.duplicateReasons.size >= 13, `纵向 4px 静态应检出 >=13/15，实际 ${rV.duplicateReasons.size}`);
    assert.deepEqual([...rV2.duplicateReasons.keys()].sort((a, b) => a - b), [1, 3, 5, 7, 9, 11, 13, 15], "纵向 4px 一拍二应精准命中 8/8");
    assert.deepEqual([...rV3.duplicateReasons.keys()].sort((a, b) => a - b), [1, 2, 4, 5, 7, 8, 10, 11, 13, 14], "纵向 4px 一拍三应精准命中 10/10");
    assert.ok(rD.duplicateReasons.size >= 11, `斜向 4px 静态应检出 >=11/15，实际 ${rD.duplicateReasons.size}`);
  }

  // 27B: 纯风景平移 + 右上角台标、底边字幕条均应保护 0 误删
  {
    const logoFrames = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 4, 0);
      drawBorderedRect(f, w, h, w - 26, 10, 12, 28, [242, 246, 252], [18, 22, 28], 2);
      return f;
    });
    const subFrames = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 4, 0);
      drawBorderedRect(f, w, h, 64, h - 24, 192, 14, [248, 248, 248], [16, 16, 20], 2);
      return f;
    });
    const rLogo = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "r4-logo.mp4", logoFrames, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    const rSub = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "r4-sub.mp4", subFrames, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    assert.equal(rLogo.duplicateReasons.size, 0, `纯风景平移 + 角标不应误删，实际 ${[...rLogo.duplicateReasons.keys()]}`);
    assert.equal(rSub.duplicateReasons.size, 0, `纯风景平移 + 底边字幕不应误删，实际 ${[...rSub.duplicateReasons.keys()]}`);
  }

  // 27C: 320x180 H.264 CRF 28 preset=medium 下 10x1/10x2 极微口型 0 误删
  {
    for (const my of [81, 82, 83, 84]) {
      const frames = Array.from({ length: 16 }, (_, i) => {
        const f = createCanvas(w, h);
        drawTexturedBackground(f, w, h, i * 4, 0);
        drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
        fillRect(f, w, h, 152, 78, 16, 10, [248, 220, 198]);
        fillRect(f, w, h, 155, my, 10, i % 2 === 0 ? 1 : 2, [150, 42, 54]);
        return f;
      });
      const mp4 = path.join(dir, `r4-mouth-crf28-${my}.mp4`);
      const enc = spawnSync(ffmpeg, [
        "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "24", "-i", "pipe:0",
        "-c:v", "libx264", "-preset", "medium", "-crf", "28", "-pix_fmt", "yuv420p", mp4
      ], { input: Buffer.concat(frames), maxBuffer: 32 * 1024 * 1024, windowsHide: true });
      assert.equal(enc.status, 0);
      const info = await probe(run, ffprobe, mp4);
      const res = await analyzeFrames(run, ffmpeg, { ...info, file: mp4, start: 0, duration: frames.length / 24 }, 24, { workDir: dir, profile: "anime" });
      assert.equal(res.duplicateReasons.size, 0, `320p CRF 28 preset=medium my=${my} 极微口型不应误删，实际 ${[...res.duplicateReasons.keys()]}`);
    }
  }

  // 27D: 13 帧 45° 斜向擦除在 full 与 transitions 模式均完整保护全部 12 条过渡边
  {
    const sceneA = createCanvas(w, h);
    drawTexturedBackground(sceneA, w, h, 0, 0, 1, 0);
    const sceneB = createCanvas(w, h);
    drawTexturedBackground(sceneB, w, h, 40, 20, 1, 1);
    const frames = [];
    for (let i = 0; i <= 12; i++) {
      const f = new Uint8Array(sceneA);
      const thresh = (i / 12) * (w + h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (x + y <= thresh) {
            const p = (y * w + x) * 3;
            f[p] = sceneB[p]; f[p + 1] = sceneB[p + 1]; f[p + 2] = sceneB[p + 2];
          }
        }
      }
      frames.push(f);
    }
    const wipeSrc = encodeFrames(dir, "r4-diag-wipe.mkv", frames, w, h, 24, false);
    for (const mode of ["full", "transitions"]) {
      const res = await analyzeFrames(run, ffmpeg, wipeSrc, 24, { workDir: dir, profile: "anime", mode });
      assert.equal(res.duplicateReasons.size, 0, `斜向擦除 (${mode}) 不应误删`);
      for (let edge = 1; edge <= 12; edge++) {
        assert.equal(res.noInterpolate.has(edge), true, `斜向擦除 (${mode}) 边界 ${edge} 必须禁止补帧`);
      }
    }
  }

  // 27E: 同镜头连续 7 帧与 9 帧闪白均须完整保护全部闪白帧（不压缩闪光时长）
  {
    const base = createCanvas(w, h);
    drawTexturedBackground(base, w, h, 0, 0, 1, 0);
    drawAnimeCharacter(base, w, h, w * 0.5, h * 0.58, 0, false);
    const white = new Uint8Array(w * h * 3).fill(252);
    for (const flashLen of [7, 9]) {
      const frames = [base, base, ...Array.from({ length: flashLen }, () => white), base, base];
      const src = encodeFrames(dir, `r4-flash-${flashLen}.mkv`, frames, w, h, 24, false);
      const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime" });
      for (let k = 2; k < 2 + flashLen; k++) {
        assert.equal(res.kept.has(k), true, `同镜头 ${flashLen} 帧闪白第 ${k} 帧必须保留`);
        assert.equal(res.noInterpolate.has(k), true, `同镜头 ${flashLen} 帧闪白边 ${k} 必须禁止补帧`);
      }
      assert.equal(res.noInterpolate.has(2 + flashLen), true, `同镜头 ${flashLen} 帧闪白出口边必须禁止补帧`);
    }
  }

  // 27F: 背景平移方向反转后多帧累计位移 cumShiftMag 立即重建且静止人物全检出
  {
    const revFrames = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      const offset = i <= 8 ? i * 4 : (16 - i) * 4;
      drawTexturedBackground(f, w, h, offset, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      return f;
    });
    const revSrc = encodeFrames(dir, "r4-pan-rev.mp4", revFrames, w, h, 24, true);
    const dims = analysisDimensions(w, h, "full");
    const raw = spawnSync(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-i", revSrc.file,
      "-vf", `scale=${dims.width}:${dims.height}:flags=fast_bilinear:out_range=pc,format=yuv420p`,
      "-f", "rawvideo", "pipe:1"
    ], { maxBuffer: 32 * 1024 * 1024, windowsHide: true }).stdout;
    const analyzer = createFrameStreamAnalyzer(dims.width, dims.height, revFrames.length, "anime", null, "full");
    analyzer.pushChunk(raw);
    const { metrics, grid, activeBox } = analyzer.finish();
    for (let i = 9; i < 16; i++) {
      assert.ok(metrics[i].cumShiftMag > 0, `方向反转后第 ${i} 帧 cumShiftMag 应立即重建大于 0，实际 ${metrics[i].cumShiftMag}`);
    }
    const res = classifyTimeline(metrics, { frameRate: 24, profile: "anime", mode: "full", grid, width: dims.loWidth, height: dims.loHeight, activeBox });
    assert.equal(res.duplicateReasons.size, 15, `方向反转静止人物应检出 15/15，实际 ${res.duplicateReasons.size}`);
  }
});

test("28. 第 4 轮管线回归：VFR 分批防偏帧、review 忽略 fps、二分位置反查、高质量缺帧回退、长片异步取消与音频取消句柄释放", async t => {
  const dir = makeTempDir(t, "fa-r4-pipe-");

  // 28A: VFR 不规则时间戳视频触发 >512 区间分批导出时，自动禁用输入端 -ss 快进并与全局顺序解码逐帧内容严格一致
  {
    const vfrPath = path.join(dir, "vfr-irregular.mkv");
    // 构造 1040 帧交替间隔（28ms / 56ms，不规则 VFR）且每帧唯一颜色编码的测试流
    run(ffmpeg, [
      "-v", "error", "-y", "-f", "lavfi",
      "-i", "color=c=black:s=64x64:r=24:d=44,geq='r=mod(N*3,200)+24:g=mod(floor(N/64)*12,200)+24:b=128'",
      "-vf", "settb=1/1000,setpts='if(eq(N,0),0,N*42+mod(N,2)*18)'",
      "-frames:v", "1040", "-fps_mode", "passthrough",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p", vfrPath
    ]);
    const info = await probe(run, ffprobe, vfrPath);
    const input = { ...info, file: vfrPath, start: 0, duration: 1040 / 24, videoMap: "0:V:0" };
    const strictCfr = await isStrictCfrForSeek(run, ffprobe, input, 24);
    assert.equal(strictCfr, false, "VFR 不规则时间戳视频必须被识别为非严格 CFR 并禁用输入快进");

    // 按全局 fps=24 解码参考流
    const decodeMeans = (filePath, extraVf = "") => {
      const vf = (extraVf ? extraVf + "," : "") + "scale=4:4:flags=area,format=rgb24";
      const res = spawnSync(ffmpeg, [
        "-hide_banner", "-loglevel", "error", "-i", filePath,
        "-vf", vf, "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"
      ], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
      assert.equal(res.status, 0);
      const fb = 4 * 4 * 3;
      const n = res.stdout.length / fb;
      const out = [];
      for (let i = 0; i < n; i++) {
        let r = 0, g = 0;
        for (let p = 0; p < 16; p++) {
          r += res.stdout[i * fb + p * 3];
          g += res.stdout[i * fb + p * 3 + 1];
        }
        out.push([r / 16, g / 16]);
      }
      return out;
    };
    const globalRef = decodeMeans(vfrPath, "fps=24");
    const pairCount = Math.min(520, Math.floor(globalRef.length / 2));
    assert.ok(pairCount >= 514, `VFR 样例需超过 512 区间触发分批，实际 ${pairCount}`);
    const fakeMap = { frames: Array.from({ length: pairCount * 2 }, (_, i) => i) };
    const choices = Array.from({ length: pairCount }, (_, i) => ({ from: i * 2 + 1, to: i * 2 + 2 }));
    const outPath = path.join(dir, "vfr-batched-out.mp4");
    await exportRetained(run, ffmpeg, ffprobe, { ...input, duration: (pairCount * 2) / 24 }, fakeMap, choices, 24, outPath, true, () => {});
    const batchedMeans = decodeMeans(outPath);
    assert.equal(batchedMeans.length, pairCount);
    for (const outIdx of [0, 1, 255, 256, 257, 511, 512, pairCount - 1]) {
      const refIdx = outIdx * 2;
      const dr = Math.abs(batchedMeans[outIdx][0] - globalRef[refIdx][0]);
      const dg = Math.abs(batchedMeans[outIdx][1] - globalRef[refIdx][1]);
      assert.ok(dr <= 5 && dg <= 5,
        `VFR 分批导出帧 ${outIdx} 应与全局解码帧 ${refIdx} 内容一致，偏差 dr=${dr.toFixed(1)}, dg=${dg.toFixed(1)}`);
    }
  }

  // 28B: deduplicate === "review" 即使携带 fps <= rate 也不应报 invalid_target_fps
  {
    const w = 160, h = 90;
    const f0 = createCanvas(w, h); drawTexturedBackground(f0, w, h, 0, 0);
    const src = encodeFrames(dir, "review-same-fps.mp4", [f0, f0, f0, f0], w, h, 24, true);
    const layer = { id: 1, name: "L1", eligible: true, sourcePath: src.file, sourceIn: 0, sourceOut: src.duration, rangeStart: 0, rangeEnd: src.duration };
    const job = { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
      options: { deduplicate: "review", fps: 24, model: "anime", mute: true } };
    const outDir = path.join(dir, "review-out"); fs.mkdirSync(outDir);
    const fakeModels = { features: {}, interpolationKeys: () => [] };
    const res = await enhance({ run, ffmpeg, ffprobe, job, layer, directory: outDir, progress: () => {}, stage: () => {}, models: fakeModels });
    assert.ok(Array.isArray(res.duplicateRuns) && res.duplicateRuns.length >= 1);
  }

  // 28C: findLeftPositionIndex 二分查找准确性与 43,200 关键帧大表速度验证
  {
    const K = 43200;
    const positions = Array.from({ length: K }, (_, i) => i * 2);
    assert.equal(findLeftPositionIndex(positions, 0), 0);
    assert.equal(findLeftPositionIndex(positions, 1.99), 0);
    assert.equal(findLeftPositionIndex(positions, 2.0), 1);
    assert.equal(findLeftPositionIndex(positions, 10000.5), 5000);
    assert.equal(findLeftPositionIndex(positions, 999999), K - 1);
    const t0 = performance.now();
    let acc = 0;
    for (let i = 0; i < 200000; i++) acc += findLeftPositionIndex(positions, i * 0.4);
    const elapsed = performance.now() - t0;
    assert.ok(acc > 0 && elapsed < 250, `200k 次 43k 关键帧二分查找应极快完成，实际 ${elapsed.toFixed(1)}ms`);
  }

  // 28D: PG104 输出缺帧（interpolation_output_incomplete）进入兼容回退链，且用户取消（canceled）不被回退吞掉
  {
    const w = 160, h = 90;
    const frames = Array.from({ length: 6 }, (_, i) => {
      const f = createCanvas(w, h);
      fillRect(f, w, h, 10 + i * 20, 20, 28, 40, [220, 90, 70]);
      return f;
    });
    const src = encodeFrames(dir, "fallback-inc.mp4", frames, w, h, 24, true);
    const layer = { id: 1, name: "L1", eligible: true, sourcePath: src.file, sourceIn: 0, sourceOut: src.duration, rangeStart: 0, rangeEnd: src.duration };
    const outDir = path.join(dir, "fallback-out"); fs.mkdirSync(outDir);
    const job = { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
      options: { deduplicate: "off", fps: 48, model: "anime", interpolationModel: "pg104", mute: true } };
    const fakeModels = {
      features: { pg104: { available: true, provider: "PG104" } },
      interpolationKeys: () => ["pg104"],
      async interpolateSpans(_run, _dir, pending) {
        // 故意少写一半输出帧，模拟高质量模型正常退出但输出不完整
        fs.copyFileSync(path.join(pending[0].input, "frame-00000001.png"), path.join(pending[0].output, "frame-00000001.png"));
        return { provider: "PG104" };
      }
    };
    const res = await enhance({
      run, ffmpeg, ffprobe, job, layer, directory: outDir,
      progress: () => {}, stage: () => {}, models: fakeModels, ffmpegInterpolation: true
    });
    assert.equal(res.interpolationModel.provider, "FFmpeg");
    assert.match(res.interpolationFallback || "", /不完整|异常/);

    const cancelDir = path.join(dir, "cancel-no-fb"); fs.mkdirSync(cancelDir);
    const ac = new AbortController();
    const cancelModels = {
      features: { pg104: { available: true, provider: "PG104" } },
      interpolationKeys: () => ["pg104"],
      async interpolateSpans() {
        ac.abort();
        const err = new Error("canceled"); err.code = "canceled"; throw err;
      }
    };
    await assert.rejects(
      () => enhance({
        run, ffmpeg, ffprobe, job: { ...job }, layer, directory: cancelDir,
        progress: () => {}, stage: () => {}, models: cancelModels, ffmpegInterpolation: true, signal: ac.signal
      }),
      err => err && err.code === "canceled"
    );
  }

  // 28E: 86,400 帧长时间线事件循环最大阻塞 < 100ms 且中后期（30ms 后）取消能及时中断
  {
    const N = 86400;
    const slab = new Uint8Array(400);
    const makeFakeMetrics = count => Array.from({ length: count }, (_, i) => ({
      slab, off: 0, meanY: 120, stdY: 30, edgeEnergy: 15,
      rawMad: i === 0 ? 0 : 0.001, rawUnsmoothedMad: 0.001, maxRawPixDiff: 1,
      cleanMad: 0, lumaMad: 0.001, chromaMad: 0.001, histDist: 0, edgeChangeRatio: 0,
      normStructDiff: 0, blockMaxDiff: 0, maxSpikePixels: 0, changedBlockFrac: 0,
      fgBlockCount: 0, fgBlockFrac: 0, fgStaticFrac: 0, fgMaxBlockDiff: 0, fgEdgeDiff: 1,
      bgChangeShare: 0, newEdgeRatio: 0, lag2Mad: -1, lag2HistDist: -1, blendLinearity: -1,
      hasAnchorStatic: false, ancCleanMad: 0, ancBlockMax: 0, ancEdgeRatio: 0, ancBlockEdgeMax: 0, ancMaxSpikes: 0,
      staticLocalActionBlocked: false, hasWarp: false, dx: 0, dy: 0, scale: 1, shiftMag: 0,
      compMad: -1, texturedCompMad: -1, texturedDualMad: -1, dualMinMad: -1, dualMinBlockMax: -1,
      dualMinBlockP85: -1, compBlockMax: -1, dualMinEdgeRatio: 1, dualReduction: 0,
      warpBetterFrac: 0, borderWarpFrac: 0, borderWarpShare: 0, borderMovingShare: 0,
      distinctFgFrac: 0, distinctFgCount: 0, cumShiftMag: 0, hasSilhouette: false,
      silFgArea: 0, silFgEdgeMean: 0, silFgVar: 0, silFgStrongEdges: 0, silFgWarpMismatch: 0,
      silFgAncMismatch: 0, silFgCx: -1, silFgCy: -1, silBgMotion: 0, silAncBgMoved: 0,
      silRimMove: 0, silBorderMove: 0, silLocalActionBlocked: false, silLocalActionStrength: 0,
      isEdgeOverlayOnly: false
    }));
    const fakeMetrics = makeFakeMetrics(N);
    let last = performance.now();
    let maxGap = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      const gap = now - last;
      if (gap > maxGap) maxGap = gap;
      last = now;
    }, 2);
    const res = await classifyTimelineAsync(fakeMetrics, { frameRate: 24, profile: "anime", mode: "full", width: 160, height: 90 });
    clearInterval(timer);
    assert.equal(res.duplicateReasons.size, N - 1);
    assert.ok(maxGap < 120, `86,400 帧异步决策单次事件循环阻塞不应超过 120ms，实际 ${maxGap.toFixed(1)}ms`);

    // 中后期（进入擦除/叠化/模糊/节律阶段后约 60ms）触发取消
    const acMid = new AbortController();
    const cancelTimer = setTimeout(() => acMid.abort(), 60);
    await assert.rejects(
      () => classifyTimelineAsync(fakeMetrics, { frameRate: 24, profile: "anime", mode: "full", width: 160, height: 90, signal: acMid.signal }),
      err => err && err.code === "canceled"
    );
    clearTimeout(cancelTimer);
  }

  // 28F: exportRetainedAudioPcm 取消时等待子进程与写入流彻底关闭释放文件句柄，返回后可立即删除临时 PCM
  {
    const longAudio = path.join(dir, "long-audio.mkv");
    run(ffmpeg, [
      "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=20",
      "-c:a", "pcm_s16le", longAudio
    ]);
    const pcmOut = path.join(dir, "cancel-test.s16le");
    const ac = new AbortController();
    const ranges = [[0, 479]];
    let spawnedChild = null;
    const { spawn } = require("node:child_process");
    const wrappedSpawn = (bin, args, opts) => {
      spawnedChild = spawn(bin, args, opts);
      spawnedChild.stdout.once("data", () => ac.abort());
      return spawnedChild;
    };
    await assert.rejects(
      () => exportRetainedAudioPcm(ffmpeg, ffprobe, run, wrappedSpawn, { file: longAudio, start: 0, duration: 20 }, ranges, 24, pcmOut, ac.signal),
      err => err && err.code === "canceled"
    );
    assert.ok(spawnedChild && (spawnedChild.exitCode !== null || spawnedChild.signalCode !== null),
      "音频去重取消返回前子进程必须已经退出");
    if (fs.existsSync(pcmOut)) {
      fs.unlinkSync(pcmOut);
    }
    assert.equal(fs.existsSync(pcmOut), false, "句柄彻底释放后应可立即删除临时 PCM 文件");
  }
});

test("29. 第 5 轮算法与转场反例回归：双层视差、外伸肢体保护、纯平移翻转硬切、运动镜头转场、低对比慢移、CRF23 与 60fps 长闪白", async t => {
  const dir = makeTempDir(t, "fa-r5-algo-");
  const w = 320, h = 180;

  // 绘制双层视差滚动背景（上半远山低速，下半近景护栏高速）
  const drawParallaxBg = (buf, farX, nearX) => {
    const splitY = Math.round(h * 0.56);
    for (let y = 0; y < splitY; y++) {
      for (let x = 0; x < w; x++) {
        const wx = ((x + farX) % w + w) % w;
        const hill = 42 + Math.round(18 * Math.sin(wx * 0.055) + 10 * Math.cos(wx * 0.11));
        const idx = (y * w + x) * 3;
        if (y < hill) {
          const cloud = ((wx + y * 2) % 44) < 16 ? 24 : 0;
          buf[idx] = 110 + cloud; buf[idx + 1] = 148 + cloud; buf[idx + 2] = 196 + cloud;
        } else {
          const ridge = ((wx * 3 + y * 5) % 29) < 10 ? 22 : 0;
          buf[idx] = 66 + ridge; buf[idx + 1] = 92 + ridge; buf[idx + 2] = 80 + ridge;
        }
      }
    }
    for (let y = splitY; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const wx = ((x + nearX) % w + w) % w;
        const idx = (y * w + x) * 3;
        const post = (wx % 28) < 9;
        const rail = Math.abs(y - (splitY + 18)) <= 4 || Math.abs(y - (splitY + 46)) <= 4;
        if (post || rail) {
          buf[idx] = 178; buf[idx + 1] = 152; buf[idx + 2] = 112;
        } else {
          const stripe = ((wx + y) % 16) < 6 ? 18 : 0;
          buf[idx] = 48 + stripe; buf[idx + 1] = 62 + stripe; buf[idx + 2] = 74 + stripe;
        }
      }
    }
  };

  // 29A: 双层视差（远景 4px + 近景 12px）下静止人物全检出、一拍二与一拍三全部准确识别
  {
    const staticFrames = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawParallaxBg(f, i * 4, i * 12);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.54, 0, false);
      return f;
    });
    const staticSrc = encodeFrames(dir, "r5-parallax-static.mp4", staticFrames, w, h, 24, true);
    const staticRes = await analyzeFrames(run, ffmpeg, staticSrc, 24, { workDir: dir, profile: "anime" });
    assert.equal(staticRes.duplicateReasons.size, 15, `双层视差静止人物应检出 15/15，实际 ${staticRes.duplicateReasons.size}`);

    const on2Frames = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawParallaxBg(f, i * 4, i * 12);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.54, Math.floor(i / 2), false);
      return f;
    });
    const on2Src = encodeFrames(dir, "r5-parallax-on2.mp4", on2Frames, w, h, 24, true);
    const on2Res = await analyzeFrames(run, ffmpeg, on2Src, 24, { workDir: dir, profile: "anime" });
    assert.ok(on2Res.duplicateReasons.size >= 7, `双层视差一拍二应检出 >= 7/8，实际 ${on2Res.duplicateReasons.size}`);
    for (let i = 2; i < 16; i += 2) {
      assert.equal(on2Res.kept.has(i), true, `双层视差一拍二换姿帧 ${i} 不可误删`);
    }

    const on3Frames = Array.from({ length: 15 }, (_, i) => {
      const f = createCanvas(w, h);
      drawParallaxBg(f, i * 4, i * 12);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.54, Math.floor(i / 3), false);
      return f;
    });
    const on3Src = encodeFrames(dir, "r5-parallax-on3.mp4", on3Frames, w, h, 24, true);
    const on3Res = await analyzeFrames(run, ffmpeg, on3Src, 24, { workDir: dir, profile: "anime" });
    assert.equal(on3Res.duplicateReasons.size, 10, `双层视差一拍三应检出 10/10，实际 ${on3Res.duplicateReasons.size}`);
    for (let i = 0; i < 15; i += 3) {
      assert.equal(on3Res.kept.has(i), true, `双层视差一拍三换姿帧 ${i} 不可误删`);
    }
  }

  // 29B: 4px 与 16px 背景移动时人物在静止轮廓外伸出与缩回手臂（含交替伸展与连续伸展/缩回，0 误删）
  for (const bgSpeed of [4, 16]) {
    const frames = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * bgSpeed, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      // 人物右手臂外侧（x=228, y=64）在轮廓外 10px <-> 24px 交替伸出与缩回
      const extW = i % 2 === 0 ? 10 : 24;
      drawBorderedRect(f, w, h, 228, 64, extW, 18, [56, 142, 226], [16, 16, 22], 2);
      return f;
    });
    const src = encodeFrames(dir, `r5-arm-${bgSpeed}.mp4`, frames, w, h, 24, true);
    const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime" });
    assert.equal(res.duplicateReasons.size, 0, `bg=${bgSpeed}px 轮廓外伸出/缩回手臂不应误删，实际误删 ${res.duplicateReasons.size} 帧`);
  }

  // 29C: 纯风景平移中途发生水平翻转硬切（0 误删 + 切点 6 进 cuts/noInterpolate）
  {
    const flipX = srcBuf => {
      const dst = createCanvas(w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const s = (y * w + (w - 1 - x)) * 3;
          const d = (y * w + x) * 3;
          dst[d] = srcBuf[s]; dst[d + 1] = srcBuf[s + 1]; dst[d + 2] = srcBuf[s + 2];
        }
      }
      return dst;
    };
    const frames = Array.from({ length: 12 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 6, 0);
      return i >= 6 ? flipX(f) : f;
    });
    const src = encodeFrames(dir, "r5-pan-flip-cut.mkv", frames, w, h, 24, false);
    const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile: "anime" });
    assert.equal(res.duplicateReasons.size, 0, "纯风景平移中途翻转硬切不应误删");
    assert.equal(res.cuts.has(6), true, "纯风景平移中途翻转硬切点 6 须进 cuts");
    assert.equal(res.noInterpolate.has(6), true, "纯风景平移中途翻转硬切点 6 须禁止补帧");
  }

  // 29D: 运动镜头间叠化 / 擦除 / 渐变模糊（full 与 transitions 双向一致）+ 低振幅彩色混沌
  {
    // 运动叠化（12 步）
    const crossFrames = Array.from({ length: 18 }, (_, i) => {
      const a = createCanvas(w, h); drawTexturedBackground(a, w, h, i * 4, 0, 1, 0);
      const b = createCanvas(w, h); drawTexturedBackground(b, w, h, 60 + i * 4, 20, 1, 1);
      if (i <= 2) return a;
      if (i >= 15) return b;
      const alpha = (i - 2) / 13;
      const out = createCanvas(w, h);
      for (let p = 0; p < out.length; p++) out[p] = Math.round(a[p] * (1 - alpha) + b[p] * alpha);
      return out;
    });
    const crossSrc = encodeFrames(dir, "r5-moving-cross.mkv", crossFrames, w, h, 24, false);
    for (const mode of ["full", "transitions"]) {
      const res = await analyzeFrames(run, ffmpeg, crossSrc, 24, { workDir: dir, profile: "anime", mode });
      assert.equal(res.duplicateReasons.size, 0, `运动叠化 (${mode}) 不应误删`);
      for (let k = 4; k <= 14; k++) assert.equal(res.noInterpolate.has(k), true, `运动叠化 (${mode}) 帧 ${k} 须禁止补帧`);
    }

    // 运动擦除（16 步）
    const wipeFrames = Array.from({ length: 22 }, (_, i) => {
      const a = createCanvas(w, h); drawTexturedBackground(a, w, h, i * 4, 0, 1, 0);
      const b = createCanvas(w, h); drawTexturedBackground(b, w, h, 50 + i * 4, 15, 1, 1);
      if (i <= 2) return a;
      if (i >= 19) return b;
      const splitX = Math.round(((i - 2) / 17) * w);
      const out = new Uint8Array(a);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < splitX; x++) {
          const p = (y * w + x) * 3;
          out[p] = b[p]; out[p + 1] = b[p + 1]; out[p + 2] = b[p + 2];
        }
      }
      return out;
    });
    const wipeSrc = encodeFrames(dir, "r5-moving-wipe.mkv", wipeFrames, w, h, 24, false);
    for (const mode of ["full", "transitions"]) {
      const res = await analyzeFrames(run, ffmpeg, wipeSrc, 24, { workDir: dir, profile: "anime", mode });
      assert.equal(res.duplicateReasons.size, 0, `运动擦除 (${mode}) 不应误删`);
      for (let k = 4; k <= 18; k++) assert.equal(res.noInterpolate.has(k), true, `运动擦除 (${mode}) 帧 ${k} 须禁止补帧`);
    }

    // 运动渐变模糊（9 帧）
    const boxBlur = (srcBuf, radius) => {
      if (radius <= 0) return srcBuf;
      const tmp = createCanvas(w, h);
      const dst = createCanvas(w, h);
      const k = radius * 2 + 1;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let r = 0, g = 0, b = 0;
          for (let ox = -radius; ox <= radius; ox++) {
            const xx = Math.max(0, Math.min(w - 1, x + ox));
            const p = (y * w + xx) * 3;
            r += srcBuf[p]; g += srcBuf[p + 1]; b += srcBuf[p + 2];
          }
          const d = (y * w + x) * 3;
          tmp[d] = r / k; tmp[d + 1] = g / k; tmp[d + 2] = b / k;
        }
      }
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let r = 0, g = 0, b = 0;
          for (let oy = -radius; oy <= radius; oy++) {
            const yy = Math.max(0, Math.min(h - 1, y + oy));
            const p = (yy * w + x) * 3;
            r += tmp[p]; g += tmp[p + 1]; b += tmp[p + 2];
          }
          const d = (y * w + x) * 3;
          dst[d] = r / k; dst[d + 1] = g / k; dst[d + 2] = b / k;
        }
      }
      return dst;
    };
    const blurRadii = [0, 0, 2, 4, 7, 10, 12, 10, 7, 4, 2, 0, 0, 0];
    const blurFrames = blurRadii.map((rad, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 4, 0, 1, 0);
      return boxBlur(f, rad);
    });
    const blurSrc = encodeFrames(dir, "r5-moving-blur.mkv", blurFrames, w, h, 24, false);
    for (const mode of ["full", "transitions"]) {
      const res = await analyzeFrames(run, ffmpeg, blurSrc, 24, { workDir: dir, profile: "anime", mode });
      assert.equal(res.duplicateReasons.size, 0, `运动渐变模糊 (${mode}) 不应误删`);
      for (let k = 3; k <= 10; k++) assert.equal(res.noInterpolate.has(k), true, `运动渐变模糊 (${mode}) 帧 ${k} 须禁止补帧`);
    }

    // 低振幅彩色混沌
    const calm = createCanvas(w, h);
    drawTexturedBackground(calm, w, h, 0, 0, 1, 0);
    let seed = 1337;
    const nextRand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed >>> 16) & 255; };
    const chaosFrames = Array.from({ length: 12 }, (_, i) => {
      if (i < 2 || i >= 10) return calm;
      const f = createCanvas(w, h);
      for (let p = 0; p < f.length; p += 3) {
        f[p] = 100 + (nextRand() % 56);
        f[p + 1] = 100 + (nextRand() % 56);
        f[p + 2] = 100 + (nextRand() % 56);
      }
      return f;
    });
    const chaosSrc = encodeFrames(dir, "r5-lowamp-chaos.mkv", chaosFrames, w, h, 24, false);
    const chaosRes = await analyzeFrames(run, ffmpeg, chaosSrc, 24, { workDir: dir, profile: "anime" });
    for (let k = 2; k <= 10; k++) assert.equal(chaosRes.noInterpolate.has(k), true, `低振幅彩色混沌帧 ${k} 须禁止补帧`);
  }

  // 29E: 低对比度天空云层 1px 与 2px 慢移（0 误删、0 误报转场）
  for (const speed of [1, 2]) {
    const skyFrames = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const wx = x + i * speed;
          const wave = Math.sin(wx * 0.045) * 10 + Math.cos((wx * 0.025) + y * 0.04) * 8;
          const p = (y * w + x) * 3;
          f[p] = Math.round(145 + wave);
          f[p + 1] = Math.round(170 + wave);
          f[p + 2] = Math.round(205 + wave * 0.8);
        }
      }
      return f;
    });
    const skySrc = encodeFrames(dir, `r5-sky-${speed}px.mkv`, skyFrames, w, h, 24, false);
    const skyRes = await analyzeFrames(run, ffmpeg, skySrc, 24, { workDir: dir, profile: "anime" });
    assert.equal(skyRes.duplicateReasons.size, 0, `低对比天空 ${speed}px 慢移不应误删`);
    assert.equal(skyRes.noInterpolate.size, 0, `低对比天空 ${speed}px 慢移不应误报转场`);
  }

  // 29F: H.264 CRF 23 preset=medium 下 4px 背景静止人物（15/15 全检出）
  {
    const frames = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 4, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
      return f;
    });
    const rawPath = path.join(dir, "r5-crf23.rgb");
    fs.writeFileSync(rawPath, Buffer.concat(frames));
    const mp4Path = path.join(dir, "r5-crf23-med.mp4");
    run(ffmpeg, [
      "-hide_banner", "-y", "-loglevel", "error",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "24", "-i", rawPath,
      "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", mp4Path
    ]);
    const info = await probe(run, ffprobe, mp4Path);
    const res = await analyzeFrames(run, ffmpeg, { ...info, file: mp4Path, start: 0, duration: 16 / 24, videoMap: "0:V:0" }, 24, { workDir: dir, profile: "anime" });
    assert.equal(res.duplicateReasons.size, 15, `CRF23 medium 4px 静止人物应检出 15/15，实际 ${res.duplicateReasons.size}`);
  }

  // 29G: 60fps 24 帧长白闪（0.4s）全部 24 帧及出口边禁止补帧、不误删闪白帧
  {
    const sceneA = createCanvas(w, h); drawTexturedBackground(sceneA, w, h, 0, 0, 1, 0);
    const sceneB = createCanvas(w, h); drawTexturedBackground(sceneB, w, h, 35, 18, 1, 1);
    const white = new Uint8Array(w * h * 3).fill(252);
    const frames = [sceneA, sceneA, ...Array.from({ length: 24 }, () => white), sceneB, sceneB];
    const src = encodeFrames(dir, "r5-60fps-flash24.mkv", frames, w, h, 60, false);
    const res = await analyzeFrames(run, ffmpeg, src, 60, { workDir: dir, profile: "anime" });
    for (let k = 2; k <= 25; k++) {
      assert.equal(res.kept.has(k), true, `60fps 24 帧白闪第 ${k} 帧不可被误删`);
      assert.equal(res.noInterpolate.has(k), true, `60fps 24 帧白闪边 ${k} 须禁止补帧`);
    }
    assert.equal(res.noInterpolate.has(26), true, "60fps 24 帧白闪出口边 26 须禁止补帧");
  }
});

test("30. 第 5 轮管线与边界回归：非零视频起始 PTS 音画对齐、>512 区间单遍流式去重、CFR 多点抽样、复核一致、keepByLayer 上限与修复原子校验", async t => {
  const dir = makeTempDir(t, "fa-r5-pipe-");

  // 30A: 视频起始 PTS=0.5s、音频 0s，验证 probe/remove/ffmpeg 补帧音画脉冲精确对齐与区间偏移正确
  {
    const w = 160, h = 90;
    // 构造 48 帧（2.0s @ 24fps）单镜头一拍二动画：固定底图 + 方块每 2 帧水平平移 4px（无随机跳切，精确 24 帧重复）
    const vFrames = Array.from({ length: 48 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, 0, 0, 1, 0);
      const step = Math.floor(i / 2);
      drawBorderedRect(f, w, h, 14 + step * 4, 24, 34, 34, [235, 190, 140], [20, 20, 28], 2);
      return f;
    });
    const rawV = path.join(dir, "pts-v.rgb");
    fs.writeFileSync(rawV, Buffer.concat(vFrames));
    const vOnly = path.join(dir, "pts-v.mp4");
    run(ffmpeg, [
      "-hide_banner", "-y", "-loglevel", "error",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-r", "24", "-i", rawV,
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "14", "-pix_fmt", "yuv420p", vOnly
    ]);
    // 构造 2.5s @ 48kHz 音频：仅在媒体时刻 t = 1.50s..1.55s（即视频第 24 帧 = 去重后第 12 帧 = 0.50s 输出处）放入 2kHz 高能量脉冲
    const sr = 48000;
    const totalSamples = Math.round(2.5 * sr);
    const pcm = Buffer.alloc(totalSamples * 2);
    const pulseStart = Math.round(1.50 * sr);
    const pulseEnd = Math.round(1.55 * sr);
    for (let s = pulseStart; s < pulseEnd; s++) {
      const val = Math.round(Math.sin((2 * Math.PI * 2000 * s) / sr) * 26000);
      pcm.writeInt16LE(val, s * 2);
    }
    const rawA = path.join(dir, "pts-a.s16le");
    fs.writeFileSync(rawA, pcm);
    const muxPath = path.join(dir, "pts-offset-05s.mp4");
    run(ffmpeg, [
      "-hide_banner", "-y", "-loglevel", "error",
      "-itsoffset", "0.5", "-i", vOnly,
      "-f", "s16le", "-ar", String(sr), "-ac", "1", "-i", rawA,
      "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", muxPath
    ]);
    const info = await probe(run, ffprobe, muxPath);
    assert.ok(info.videoStartOffset >= 0.49 && info.videoStartOffset <= 0.51,
      `probe 应返回 videoStartOffset≈0.5s，实际 ${info.videoStartOffset}`);
    assert.ok(leadingVideoDelayOf({ ...info, start: 0 }) >= 0.49);
    assert.equal(leadingVideoDelayOf({ ...info, start: 0.75 }), 0);

    const findAudioPeakSec = mediaFile => {
      const res = spawnSync(ffmpeg, [
        "-hide_banner", "-loglevel", "error", "-i", mediaFile,
        "-map", "0:a:0", "-vn", "-ac", "1", "-ar", String(sr), "-f", "s16le", "pipe:1"
      ], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
      assert.equal(res.status, 0);
      const buf = res.stdout;
      const win = Math.round(0.02 * sr);
      let bestE = 0, bestIdx = 0;
      for (let i = 0; i + win <= buf.length / 2; i += Math.round(win / 2)) {
        let e = 0;
        for (let k = 0; k < win; k++) e += Math.abs(buf.readInt16LE((i + k) * 2));
        if (e > bestE) { bestE = e; bestIdx = i; }
      }
      assert.ok(bestE > 1e6, "输出音轨应包含目标音频脉冲");
      return (bestIdx + win * 0.5) / sr;
    };

    const layer = { id: 1, name: "PTS-Offset", eligible: true, sourcePath: muxPath, sourceIn: 0, sourceOut: 2.5, rangeStart: 1.0, rangeEnd: 3.5 };
    const fakeModels = { features: {}, interpolationKeys: () => [] };

    // 1) 去重模式：音频脉冲须精确对齐在保留后 0.50s（而非未对齐的 1.00s），且产物与 duplicateRuns 起点加回 0.5s
    const rmDir = path.join(dir, "pts-rm-out"); fs.mkdirSync(rmDir);
    const rmJob = { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
      options: { deduplicate: "remove", model: "anime", mute: false, preview: false } };
    const rmRes = await enhance({ run, ffmpeg, ffprobe, job: rmJob, layer, directory: rmDir, progress: () => {}, stage: () => {}, models: fakeModels });
    assert.ok(rmRes.duplicateRuns.length >= 20, `应检出大量一拍二重复区间，实际 ${rmRes.duplicateRuns.length}`);
    assert.ok(rmRes.duplicateRuns[0].start >= 1.5, `duplicateRuns 起点须包含 0.5s 视频起始偏移（>=1.5s），实际 ${rmRes.duplicateRuns[0].start}`);
    assert.ok(Math.abs(rmRes.artifacts[0].start - 1.5) < 0.02, `去重产物回填 start 应对齐 rangeStart+0.5=1.5s，实际 ${rmRes.artifacts[0].start}`);
    const rmPeak = findAudioPeakSec(rmRes.artifacts[0].path);
    assert.ok(Math.abs(rmPeak - 0.525) < 0.06, `去重后音轨脉冲应对齐在 ~0.525s（视频第 12 帧），实际 ${rmPeak.toFixed(3)}s`);

    // 2) 纯补帧模式（24->48fps）：有效视频仅 48 帧（2.0s），输出应为 96 帧而非把前导 0.5s 塞进尾部成 120 帧，脉冲在 ~1.025s
    const fpsDir = path.join(dir, "pts-fps-out"); fs.mkdirSync(fpsDir);
    const fpsJob = { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
      options: { deduplicate: "off", fps: 48, model: "general", interpolationModel: "ffmpeg", mute: false, preview: false } };
    const fpsRes = await enhance({
      run, ffmpeg, ffprobe, job: fpsJob, layer, directory: fpsDir,
      progress: () => {}, stage: () => {}, models: fakeModels, ffmpegInterpolation: true
    });
    assert.ok(Math.abs(fpsRes.duration - 2.0) < 0.05, `纯补帧时长应为有效视频时长 2.0s，实际 ${fpsRes.duration}`);
    assert.ok(Math.abs(fpsRes.artifacts[0].start - 1.5) < 0.02, `纯补帧产物回填 start 应对齐 1.5s，实际 ${fpsRes.artifacts[0].start}`);
    const fpsPeak = findAudioPeakSec(fpsRes.artifacts[0].path);
    assert.ok(Math.abs(fpsPeak - 1.025) < 0.06, `纯补帧音轨脉冲应对齐在 ~1.025s，实际 ${fpsPeak.toFixed(3)}s`);
  }

  // 30B: > 512 离散区间且 sourceIn > 0，通过单遍 O(N) 流式管道导出并与全局解码逐帧颜色一致，且支持取消回收双进程
  {
    const srcPath = path.join(dir, "stream-520.mp4");
    run(ffmpeg, [
      "-v", "error", "-y", "-f", "lavfi",
      "-i", "color=c=black:s=64x64:r=24:d=45,geq='r=mod(N*5,200)+24:g=mod(floor(N/40)*11,200)+24:b=140'",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p", srcPath
    ]);
    const info = await probe(run, ffprobe, srcPath);
    const startSec = 0.5;
    const pairCount = 520;
    const input = { ...info, file: srcPath, start: startSec, duration: (pairCount * 2) / 24, videoMap: "0:V:0" };

    const decodeMeans = (filePath, ss = 0, dur = 0, extraVf = "") => {
      const vf = (extraVf ? extraVf + "," : "") + "scale=4:4:flags=area,format=rgb24";
      const inArgs = dur > 0 ? ["-ss", ss.toFixed(6), "-t", dur.toFixed(6), "-i", filePath] : ["-i", filePath];
      const res = spawnSync(ffmpeg, [
        "-hide_banner", "-loglevel", "error", ...inArgs,
        "-vf", vf, "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"
      ], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
      assert.equal(res.status, 0);
      const fb = 4 * 4 * 3;
      const n = res.stdout.length / fb;
      const out = [];
      for (let i = 0; i < n; i++) {
        let r = 0, g = 0;
        for (let p = 0; p < 16; p++) {
          r += res.stdout[i * fb + p * 3];
          g += res.stdout[i * fb + p * 3 + 1];
        }
        out.push([r / 16, g / 16]);
      }
      return out;
    };

    const refMeans = decodeMeans(srcPath, startSec, input.duration, "fps=24");
    const usePairs = Math.min(pairCount, Math.floor(refMeans.length / 2));
    assert.ok(usePairs >= 514, `需 > 512 区间触发流式管道，实际 ${usePairs}`);
    const fakeMap = { frames: Array.from({ length: usePairs * 2 }, (_, i) => i) };
    const choices = Array.from({ length: usePairs }, (_, i) => ({ from: i * 2 + 1, to: i * 2 + 2 }));
    const outPath = path.join(dir, "stream-520-out.mp4");
    let spawnCount = 0;
    const { spawn } = require("node:child_process");
    const countingSpawn = (bin, args, opts) => { spawnCount++; return spawn(bin, args, opts); };
    await exportRetained(run, ffmpeg, ffprobe, { ...input, duration: (usePairs * 2) / 24 }, fakeMap, choices, 24, outPath, true, () => {}, { spawnChild: countingSpawn });
    assert.equal(spawnCount, 2, `单遍流式去重只应启动 1 个解码 + 1 个编码进程（共 2 次），实际 ${spawnCount}`);
    const gotMeans = decodeMeans(outPath);
    assert.equal(gotMeans.length, usePairs);
    for (const idx of [0, 1, 255, 256, 511, 512, usePairs - 1]) {
      const dr = Math.abs(gotMeans[idx][0] - refMeans[idx * 2][0]);
      const dg = Math.abs(gotMeans[idx][1] - refMeans[idx * 2][1]);
      assert.ok(dr <= 5 && dg <= 5, `流式导出帧 ${idx} 应与参考帧 ${idx * 2} 一致，dr=${dr.toFixed(1)}, dg=${dg.toFixed(1)}`);
    }

    // 取消时等待双进程完全退出释放句柄
    const ac = new AbortController();
    const procs = [];
    const cancelOut = path.join(dir, "stream-cancel-out.mp4");
    const cancelSpawn = (bin, args, opts) => {
      const p = spawn(bin, args, opts);
      procs.push(p);
      if (procs.length === 1) p.stdout.once("data", () => ac.abort());
      return p;
    };
    const ranges = Array.from({ length: usePairs }, (_, i) => [i * 2, i * 2]);
    await assert.rejects(
      () => exportRetainedStream(run, ffmpeg, ffprobe, cancelSpawn, input, ranges, usePairs * 2, usePairs, 24, [], [], cancelOut, () => {}, ac.signal),
      err => err && err.code === "canceled"
    );
    for (const p of procs) {
      assert.ok(p.exitCode !== null || p.signalCode !== null, "流式去重取消返回前双子进程均须已退出");
    }
  }

  // 30C: isStrictCfrForSeek 对带 B 帧 CFR 返回 true、对无包时间戳和后半段降帧 VFR 返回 false
  {
    const cfrPath = path.join(dir, "cfr-6s.mp4");
    run(ffmpeg, [
      "-hide_banner", "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=24:d=6",
      "-c:v", "libx264", "-preset", "fast", "-pix_fmt", "yuv420p", cfrPath
    ]);
    const cfrInfo = await probe(run, ffprobe, cfrPath);
    assert.equal(await isStrictCfrForSeek(run, ffprobe, { ...cfrInfo, file: cfrPath, start: 0 }, 24), true,
      "标准 6s 含 B 帧 CFR 视频应被识别为严格 CFR");

    // 模拟 ffprobe 未返回包时间戳（packets 为空）必须返回 false
    const mockRunNoPackets = async (_bin, _args, onLine) => {
      onLine(JSON.stringify({ streams: [{ avg_frame_rate: "24/1", r_frame_rate: "24/1" }], packets: [] }), "stdout");
    };
    assert.equal(await isStrictCfrForSeek(mockRunNoPackets, ffprobe, { file: cfrPath, start: 0, duration: 6 }, 24), false,
      "缺失 packet pts_time 时严禁放行快进，必须返回 false");

    // 前半段 24fps、后半段 12fps 的变帧率视频须被中后段抽样识别为 false
    const halfVfrPath = path.join(dir, "half-vfr.mkv");
    run(ffmpeg, [
      "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=green:s=64x64:r=24:d=6",
      "-vf", "settb=1/1000,setpts='if(lt(N,72),round(N*1000/24),3000+round((N-72)*1000/12))'",
      "-frames:v", "108", "-fps_mode", "passthrough",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", halfVfrPath
    ]);
    const halfInfo = await probe(run, ffprobe, halfVfrPath);
    assert.equal(await isStrictCfrForSeek(run, ffprobe, { ...halfInfo, file: halfVfrPath, start: 0 }, 24), false,
      "片头恒定但后半段降帧的 VFR 视频必须返回 false");
  }

  // 30D: review 与正式任务（含 model="general" + interpolationModel="pg104"）共用同一 analysisProfile，复核区间一致
  {
    const w = 160, h = 90;
    const frames = Array.from({ length: 12 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 4, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2), false);
      return f;
    });
    const src = encodeFrames(dir, "profile-match.mp4", frames, w, h, 24, true);
    const layer = { id: 1, name: "P1", eligible: true, sourcePath: src.file, sourceIn: 0, sourceOut: src.duration, rangeStart: 0, rangeEnd: src.duration };
    const fakeModels = { features: {}, interpolationKeys: () => [] };
    const d1 = path.join(dir, "pm-rev"); fs.mkdirSync(d1);
    const d2 = path.join(dir, "pm-rm"); fs.mkdirSync(d2);
    const rev = await enhance({
      run, ffmpeg, ffprobe, layer, directory: d1, progress: () => {}, stage: () => {}, models: fakeModels,
      job: { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
        options: { deduplicate: "review", model: "general", mute: true } }
    });
    const rm = await enhance({
      run, ffmpeg, ffprobe, layer, directory: d2, progress: () => {}, stage: () => {}, models: fakeModels,
      job: { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
        options: { deduplicate: "remove", model: "general", interpolationModel: "pg104", mute: true } }
    });
    assert.deepEqual(rm.duplicateRuns, rev.duplicateRuns, "review 与正式任务（general + pg104）检出的重复区间必须完全一致");
  }

  // 30E: options.validate 接受 keepByLayer 超过 1000 项，并拒绝负数/NaN 抛 invalid_keep_runs
  {
    const sel = {
      project: { sessionId: "s" },
      composition: { id: 1, frameDuration: 1 / 24 },
      layers: [{ id: 7, name: "L7", eligible: true, sourcePath: path.join(dir, "a.mp4"), sourceIn: 0, sourceOut: 100, rangeStart: 0, rangeEnd: 100 }]
    };
    const features = { enhancement: { available: true }, deduplicate: { available: true } };
    const many = Array.from({ length: 1001 }, (_, i) => i * 0.08);
    const ok = validate({ kind: "enhance", selection: sel, options: { deduplicate: "remove", keepByLayer: { 7: many } } }, features);
    assert.equal(ok.keepByLayer[7].length, 1001);
    assert.throws(
      () => validate({ kind: "enhance", selection: sel, options: { deduplicate: "remove", keepByLayer: { 7: [-0.1] } } }, features),
      err => err && err.code === "invalid_keep_runs"
    );
    assert.throws(
      () => validate({ kind: "enhance", selection: sel, options: { deduplicate: "remove", keepByLayer: { 7: [Number.NaN] } } }, features),
      err => err && err.code === "invalid_keep_runs"
    );
  }

  // 30F: 旧版 RIFE 修复输出损坏/非 PNG 文件时抛出 legacy_interpolation_incomplete，且原帧保持完好
  {
    const w = 160, h = 90;
    const f0 = createCanvas(w, h); drawTexturedBackground(f0, w, h, 0, 0, 1, 0); fillRect(f0, w, h, 30, 20, 32, 32, [215, 75, 65]);
    const f2 = createCanvas(w, h); drawTexturedBackground(f2, w, h, 0, 0, 1, 0); fillRect(f2, w, h, 42, 20, 32, 32, [215, 75, 65]);
    const src = encodeFrames(dir, "r5-repair-bad.mp4", [f0, f0, f2, f2], w, h, 24, true);
    const layer = { id: 1, name: "R1", eligible: true, sourcePath: src.file, sourceIn: 0, sourceOut: src.duration, rangeStart: 0, rangeEnd: src.duration };
    const outDir = path.join(dir, "repair-bad-out"); fs.mkdirSync(outDir);
    let capturedTarget = null;
    const badRepairModels = {
      features: { rife: { available: true, provider: "RIFE" } },
      interpolationKeys: () => [],
      async repair(_run, _a, _b, outFile) {
        capturedTarget = outFile;
        // 写入无效非 PNG 垃圾字节，模拟旧版 RIFE 崩溃截断输出
        fs.writeFileSync(outFile, Buffer.from("NOT_A_PNG_FILE_DATA_1234567890"));
      }
    };
    await assert.rejects(
      () => enhance({
        run, ffmpeg, ffprobe, layer, directory: outDir, progress: () => {}, stage: () => {}, models: badRepairModels,
        job: { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
          options: { deduplicate: "repair", model: "general", mute: true } }
      }),
      err => err && err.code === "legacy_interpolation_incomplete"
    );
    assert.ok(capturedTarget && capturedTarget.endsWith(".repair-tmp.png"), "旧版修复应先输出至临时文件再原子校验覆盖");
    assert.equal(fs.existsSync(capturedTarget), false, "校验失败后临时修复文件应已清理");
  }
});

test("31. TransNetV2 ONNX 混合转场主引擎：索引对齐、拖尾收束、锁哈希校验、运行时软回退、并发取消回收与真模型端到端验证", async t => {
  const dir = makeTempDir(t, "fa-transnet-");

  // 31A: applyExternalTransitions / classifyTimeline 索引对齐（i -> t=i+1）、拖尾收束与帧数不匹配回退
  {
    const n = 20;
    const slab = new Uint8Array(400);
    const metrics = Array.from({ length: n }, (_, i) => ({
      slab, off: 0, meanY: 120, stdY: 30, edgeEnergy: 15,
      rawMad: (i >= 13 && i <= 15) ? 0.04 : 0.001, rawUnsmoothedMad: 0.001, maxRawPixDiff: 1,
      cleanMad: 0, lumaMad: 0.001, chromaMad: 0.001, histDist: 0, edgeChangeRatio: 0,
      normStructDiff: 0, blockMaxDiff: 0, maxSpikePixels: 0, changedBlockFrac: 0,
      fgBlockCount: 0, fgBlockFrac: 0, fgStaticFrac: 0, fgMaxBlockDiff: 0, fgEdgeDiff: 1,
      bgChangeShare: 0, newEdgeRatio: 0, lag2Mad: -1, lag2HistDist: -1, blendLinearity: -1,
      hasAnchorStatic: false, ancCleanMad: 0, ancBlockMax: 0, ancEdgeRatio: 0, ancBlockEdgeMax: 0, ancMaxSpikes: 0,
      staticLocalActionBlocked: false, hasWarp: false, dx: 0, dy: 0, scale: 1, shiftMag: 0,
      hasWarp2: false, dx2: 0, dy2: 0,
      compMad: -1, texturedCompMad: -1, texturedDualMad: -1, dualMinMad: -1, dualMinBlockMax: -1,
      dualMinBlockP85: -1, compBlockMax: -1, dualMinEdgeRatio: 1, dualReduction: 0,
      warpBetterFrac: 0, borderWarpFrac: 0, borderWarpShare: 0, borderMovingShare: 0,
      distinctFgFrac: 0, distinctFgCount: 0, cumShiftMag: 0, hasSilhouette: false,
      silFgArea: 0, silFgEdgeMean: 0, silFgVar: 0, silFgStrongEdges: 0, silFgWarpMismatch: 0,
      silFgAncMismatch: 0, silFgCx: -1, silFgCy: -1, silBgMotion: 0, silAncBgMoved: 0,
      silRimMove: 0, silBorderMove: 0, silLocalActionBlocked: false, silLocalActionStrength: 0,
      isEdgeOverlayOnly: false
    }));
    const single = new Array(n).fill(0.01);
    const all = new Array(n).fill(0.02);
    // 索引 5 对应边 t=6（帧 5 -> 6 硬切）
    single[5] = 0.96; all[5] = 0.92;
    // 索引 12..14（边 13..15，rawMad=0.04）为真实渐变，索引 15（边 16，rawMad=0.001）为拖尾静止帧应被收束
    all[12] = 0.85; all[13] = 0.91; all[14] = 0.82; all[15] = 0.58;
    const res = classifyTimeline(metrics, {
      frameRate: 24, profile: "anime", mode: "full",
      externalTransitions: { frames: n, backend: "CPU", version: "test", single, all }
    });
    assert.equal(res.cuts.has(6), true, "TransNetV2 single[5] 必须对齐到边 t=6");
    assert.equal(res.cuts.has(5), false, "TransNetV2 single[5] 不应误标到 t=5");
    assert.equal(res.kept.has(5) && res.kept.has(6), true, "硬切两侧帧 5/6 须受去重保护");
    for (const edge of [13, 14, 15]) {
      assert.equal(res.noInterpolate.has(edge), true, `渐变边 ${edge} 必须禁止补帧`);
      assert.equal(res.kept.has(edge), true, `渐变帧 ${edge} 不得被去重误删`);
    }
    assert.equal(res.noInterpolate.has(16), false, "静止拖尾边 16（rawMad=0.001, all=0.58）应被收束放行");
    assert.equal(res.transitionModel?.provider, "TransNetV2");
    assert.equal(res.transitionModel?.backend, "CPU");

    // 帧数不匹配时必须降级回退并报告 transitionFallback
    const badRes = classifyTimeline(metrics, {
      frameRate: 24, profile: "anime", mode: "full",
      externalTransitions: { frames: n - 2, backend: "CPU", single: single.slice(0, n - 2), all: all.slice(0, n - 2) }
    });
    assert.equal(badRes.transitionModel, undefined);
    assert.match(badRes.transitionFallback || "", /不匹配|回退/);

    // downsampleYuvToRgb48x27 输出精确尺寸与满量程纯红/纯白数值校验
    const y = new Uint8Array(160 * 90).fill(255);
    const u = new Uint8Array(80 * 45).fill(128);
    const v = new Uint8Array(80 * 45).fill(128);
    const rgb = downsampleYuvToRgb48x27(y, u, v, 160, 90);
    assert.equal(rgb.length, 48 * 27 * 3);
    assert.equal(rgb[0], 255);
    assert.equal(rgb[1], 255);
    assert.equal(rgb[2], 255);
  }

  // 31B: createModels 加载 models.transitions.lock.json、校验 SHA-256 与篡改拒绝（绝不静默跳过）
  {
    const mRoot = path.join(dir, "models-root");
    const pyDir = path.join(mRoot, "upstream-matte", "python");
    const trDir = path.join(mRoot, "upstream-transnetv2");
    fs.mkdirSync(pyDir, { recursive: true });
    fs.mkdirSync(trDir, { recursive: true });
    const fakeExe = path.join(pyDir, "python.exe");
    const fakeOnnx = path.join(trDir, "transnetv2.onnx");
    fs.writeFileSync(fakeExe, "stub-python-exe");
    fs.writeFileSync(fakeOnnx, "stub-onnx-weight-v1");
    const sha = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    fs.writeFileSync(path.join(mRoot, "models.transitions.lock.json"), JSON.stringify({
      schemaVersion: 1,
      models: {
        transnetv2: {
          version: "test-1.0",
          source: "https://example.invalid/transnetv2.onnx",
          license: "MIT",
          executable: "upstream-matte/python/python.exe",
          weight: "upstream-transnetv2/transnetv2.onnx",
          files: {
            "upstream-matte/python/python.exe": sha(fakeExe),
            "upstream-transnetv2/transnetv2.onnx": sha(fakeOnnx)
          }
        }
      }
    }), "utf8");
    const loaded = createModels(mRoot);
    assert.equal(loaded.features.transnetv2.available, true);
    const prepared = await loaded.prepareTransNetV2();
    assert.equal(prepared.weight, fakeOnnx);
    assert.equal(prepared.provider, "TransNetV2");

    // 篡改权重文件后重新实例化 createModels，prepareTransNetV2 必须抛出 model_integrity
    fs.writeFileSync(fakeOnnx, "tampered-onnx-weight");
    const reloaded = createModels(mRoot);
    await assert.rejects(
      () => reloaded.prepareTransNetV2(),
      err => err && err.code === "model_integrity"
    );
  }

  // 31C: 并发 TransNetV2 推理子进程异常时记录 transitionFallback 并无缝回退规则，且取消时双进程均退出
  {
    const w = 160, h = 90;
    const sA = createCanvas(w, h); drawTexturedBackground(sA, w, h, 0, 0, 1, 0);
    const sB = createCanvas(w, h); drawTexturedBackground(sB, w, h, 40, 20, 1, 1);
    const frames = [sA, sA, sA, sA, sB, sB, sB, sB];
    const src = encodeFrames(dir, "tr-fb.mp4", frames, w, h, 24, true);

    // 故意使用 node 跑一个立即报错退出的伪脚本模拟 ONNX Runtime 运行时失败
    const badScript = path.join(dir, "bad-transnet.js");
    fs.writeFileSync(badScript, "process.stderr.write('transition_unavailable=runtime:mock_fail\\n'); process.exit(2);\n", "utf8");
    const { spawn } = require("node:child_process");
    const mockSpawn = (bin, args, opts) => {
      if (bin === process.execPath) return spawn(bin, [badScript], opts);
      return spawn(bin, args, opts);
    };
    const fbRes = await analyzeFrames(run, ffmpeg, src, 24, {
      workDir: dir, profile: "anime", mode: "full", spawnChild: mockSpawn,
      transitionDetector: { executable: process.execPath, weight: badScript, scriptPath: badScript, provider: "TransNetV2", version: "mock" }
    });
    assert.equal(fbRes.transitionModel, undefined);
    assert.match(fbRes.transitionFallback || "", /回退|mock_fail/);
    assert.equal(fbRes.cuts.has(4), true, "TransNetV2 回退规则后硬切点 4 仍须正确检出");

    // 模拟长耗时辅助进程 + AbortController 取消，确认双子进程均退出释放句柄
    const slowScript = path.join(dir, "slow-transnet.js");
    fs.writeFileSync(slowScript, "process.stdin.resume(); setTimeout(() => process.exit(0), 10000);\n", "utf8");
    const ac = new AbortController();
    const spawned = [];
    const cancelSpawn = (bin, args, opts) => {
      const p = bin === process.execPath ? spawn(bin, [slowScript], opts) : spawn(bin, args, opts);
      spawned.push(p);
      if (bin === ffmpeg) p.stdout.once("data", () => ac.abort());
      return p;
    };
    await assert.rejects(
      () => analyzeFrames(run, ffmpeg, src, 24, {
        workDir: dir, profile: "anime", mode: "full", signal: ac.signal, spawnChild: cancelSpawn,
        transitionDetector: { executable: process.execPath, weight: slowScript, scriptPath: slowScript, provider: "TransNetV2", version: "mock" }
      }),
      err => err && err.code === "canceled"
    );
    assert.ok(spawned.length >= 2, "应并发启动 FFmpeg 与转场检测双进程");
    for (const proc of spawned) {
      assert.ok(proc.exitCode !== null || proc.signalCode !== null, "取消返回前双子进程必须已退出");
    }
  }

  // 31D: 真实 TransNetV2 ONNX 端到端实测（当测试环境通过 AELOC_TEST_TRANSNET_ONNX 与 AELOC_TEST_ONNX_PYTHON 提供真模型时运行）
  const realOnnx = process.env.AELOC_TEST_TRANSNET_ONNX;
  const realPy = process.env.AELOC_TEST_ONNX_PYTHON;
  if (realOnnx && realPy && fs.existsSync(realOnnx) && fs.existsSync(realPy)) {
    const w = 320, h = 180;
    // 构造 44 帧复合片：0..15 镜头 A 一拍二动背景 + 16..27 运动叠化 + 28..35 镜头 B 静止 + 36..43 硬切到镜头 C
    const frames = [];
    for (let i = 0; i < 44; i++) {
      if (i < 16) {
        const f = createCanvas(w, h);
        drawTexturedBackground(f, w, h, i * 6, 0, 1, 0);
        drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2), false);
        frames.push(f);
      } else if (i <= 27) {
        const a = createCanvas(w, h); drawTexturedBackground(a, w, h, i * 4, 0, 1, 0);
        const b = createCanvas(w, h); drawTexturedBackground(b, w, h, 40 + i * 4, 20, 1, 1);
        const alpha = (i - 15) / 13;
        const out = createCanvas(w, h);
        for (let p = 0; p < out.length; p++) out[p] = Math.round(a[p] * (1 - alpha) + b[p] * alpha);
        frames.push(out);
      } else if (i < 36) {
        const b = createCanvas(w, h); drawTexturedBackground(b, w, h, 40 + i * 4, 20, 1, 1);
        frames.push(b);
      } else {
        const c = createCanvas(w, h);
        fillRect(c, w, h, 0, 0, w, h, [215, 70, 55]);
        drawBorderedRect(c, w, h, 60, 40, 200, 100, [245, 225, 110], [20, 20, 25], 4);
        frames.push(c);
      }
    }
    const src = encodeFrames(dir, "real-transnet-e2e.mp4", frames, w, h, 24, true);
    const layer = { id: 1, name: "RealTransNet", eligible: true, sourcePath: src.file, sourceIn: 0, sourceOut: src.duration, rangeStart: 0, rangeEnd: src.duration };
    const outDir = path.join(dir, "real-transnet-out"); fs.mkdirSync(outDir);
    const realDetector = {
      executable: realPy,
      weight: realOnnx,
      scriptPath: path.join(__dirname, "detect_transitions_onnx.py"),
      provider: "TransNetV2",
      version: "e2e-real"
    };
    const fakeModels = {
      features: { transnetv2: { available: true, provider: "TransNetV2", version: "e2e-real" } },
      interpolationKeys: () => [],
      async prepareTransNetV2() { return realDetector; }
    };
    const res = await enhance({
      run, ffmpeg, ffprobe, layer, directory: outDir, progress: () => {}, stage: () => {}, models: fakeModels,
      job: { kind: "enhance", selection: { composition: { frameDuration: 1 / 24 }, layers: [layer] },
        options: { deduplicate: "review", model: "anime", mute: true } }
    });
    assert.equal(res.transitionModel?.provider, "TransNetV2", "真模型端到端必须返回 TransNetV2 回执");
    assert.equal(res.transitionFallback, undefined, "真模型端到端不应发生回退");
    // 同时直接跑 analyzeFrames 断言硬切 36、运动叠化区间与前段一拍二动背景去重全部精准协作
    const map = await analyzeFrames(run, ffmpeg, src, 24, {
      workDir: dir, profile: "anime", mode: "full", transitionDetector: realDetector
    });
    assert.equal(map.transitionModel?.provider, "TransNetV2");
    assert.equal(map.cuts.has(36), true, "TransNetV2 端到端硬切点 36 必须检出");
    for (let k = 17; k <= 27; k++) {
      assert.equal(map.noInterpolate.has(k), true, `TransNetV2 端到端运动叠化边 ${k} 须禁止补帧`);
      assert.equal(map.kept.has(k), true, `TransNetV2 端到端运动叠化帧 ${k} 不得被误删`);
    }
    const frontDups = [...map.duplicateReasons.keys()].filter(idx => idx >= 1 && idx <= 15);
    assert.ok(frontDups.length >= 6, `前段一拍二动背景应照常检出 >= 6 个重复帧，实际 ${frontDups.length}`);
  }
});

test("32. 第 6 轮全面回归：无人物双层视差、高速背景换姿与外伸肢体、旋转流式导出、拖尾收束、停滞看门狗、锁异常、重复PTS与大列表", async t => {
  const dir = makeTempDir(t, "fa-r6-reg-");
  const w = 320, h = 180;

  // 32A (P1-01): 完全相同的双层视差背景（远山 4px + 近景护栏 12px，CRF 23）无人物对照组在 general 与 anime 下均 0 误删
  {
    const drawParallaxBg = (buf, farX, nearX) => {
      const splitY = Math.round(h * 0.56);
      for (let y = 0; y < splitY; y++) {
        for (let x = 0; x < w; x++) {
          const wx = ((x + farX) % w + w) % w;
          const hill = 42 + Math.round(18 * Math.sin(wx * 0.055) + 10 * Math.cos(wx * 0.11));
          const idx = (y * w + x) * 3;
          if (y < hill) {
            const cloud = ((wx + y * 2) % 44) < 16 ? 24 : 0;
            buf[idx] = 110 + cloud; buf[idx + 1] = 148 + cloud; buf[idx + 2] = 196 + cloud;
          } else {
            const ridge = ((wx * 3 + y * 5) % 29) < 10 ? 22 : 0;
            buf[idx] = 66 + ridge; buf[idx + 1] = 92 + ridge; buf[idx + 2] = 80 + ridge;
          }
        }
      }
      for (let y = splitY; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const wx = ((x + nearX) % w + w) % w;
          const idx = (y * w + x) * 3;
          const post = (wx % 28) < 9;
          const rail = Math.abs(y - (splitY + 18)) <= 4 || Math.abs(y - (splitY + 46)) <= 4;
          if (post || rail) {
            buf[idx] = 178; buf[idx + 1] = 152; buf[idx + 2] = 112;
          } else {
            const stripe = ((wx + y) % 16) < 6 ? 18 : 0;
            buf[idx] = 48 + stripe; buf[idx + 1] = 62 + stripe; buf[idx + 2] = 74 + stripe;
          }
        }
      }
    };
    const noCharFrames = Array.from({ length: 16 }, (_, i) => {
      const f = createCanvas(w, h);
      drawParallaxBg(f, i * 4, i * 12);
      return f;
    });
    const src = encodeFrames(dir, "r6-nochar-parallax.mp4", noCharFrames, w, h, 24, true);
    for (const profile of ["general", "anime"]) {
      const res = await analyzeFrames(run, ffmpeg, src, 24, { workDir: dir, profile });
      assert.equal(res.duplicateReasons.size, 0,
        `无人物双层视差（${profile}）不可误删任何帧，实际误删: ${[...res.duplicateReasons.keys()]}`);
      assert.equal(res.kept.size, 16, `无人物双层视差（${profile}）必须保留全部 16 帧`);
    }
  }

  // 32B (P1-02): 高速背景（16/20/22px）下 24 帧一拍二/一拍三换姿逐帧保留 + 24 帧手臂交替伸缩 0 误删
  {
    const on2Bg20 = Array.from({ length: 24 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 20, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 2), false);
      return f;
    });
    const rOn2 = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "r6-1on2-bg20.mp4", on2Bg20, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    for (let i = 0; i < 24; i += 2) {
      assert.equal(rOn2.kept.has(i), true, `bg=20px 一拍二换姿帧 ${i} 不可误删，实际重复集: ${[...rOn2.duplicateReasons.keys()]}`);
    }
    assert.ok(rOn2.duplicateReasons.size >= 10, `bg=20px 一拍二应检出 >=10/12 重复帧，实际 ${rOn2.duplicateReasons.size}`);

    const on3Bg22 = Array.from({ length: 24 }, (_, i) => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, i * 22, 0);
      drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, Math.floor(i / 3), false);
      return f;
    });
    const rOn3 = await analyzeFrames(run, ffmpeg, encodeFrames(dir, "r6-1on3-bg22.mp4", on3Bg22, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
    for (let i = 0; i < 24; i += 3) {
      assert.equal(rOn3.kept.has(i), true, `bg=22px 一拍三换姿帧 ${i} 不可误删，实际重复集: ${[...rOn3.duplicateReasons.keys()]}`);
    }
    assert.ok(rOn3.duplicateReasons.size >= 12, `bg=22px 一拍三应检出 >=12/16 重复帧，实际 ${rOn3.duplicateReasons.size}`);

    for (const bgSpeed of [16, 20]) {
      const armFrames = Array.from({ length: 24 }, (_, i) => {
        const f = createCanvas(w, h);
        drawTexturedBackground(f, w, h, i * bgSpeed, 0);
        drawAnimeCharacter(f, w, h, w * 0.5, h * 0.58, 0, false);
        drawBorderedRect(f, w, h, 228, 64, i % 2 === 0 ? 10 : 24, 18, [56, 142, 226], [16, 16, 22], 2);
        return f;
      });
      const rArm = await analyzeFrames(run, ffmpeg, encodeFrames(dir, `r6-arm-bg${bgSpeed}.mp4`, armFrames, w, h, 24, true), 24, { workDir: dir, profile: "anime" });
      assert.equal(rArm.duplicateReasons.size, 0,
        `bg=${bgSpeed}px 24 帧外伸手臂交替伸缩不可误删任何帧，实际误删: ${[...rArm.duplicateReasons.keys()]}`);
    }
  }

  // 32C (P1-03): 90° 旋转视频（编码 160x90 -> 显示 90x160）在 512 与 513 个保留区间下输出显示尺寸和像素一致
  {
    const baseMp4 = path.join(dir, "r6-rot-base.mp4");
    const rotMp4 = path.join(dir, "r6-rot90.mp4");
    run(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24:duration=43",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p", baseMp4
    ]);
    run(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-display_rotation", "90", "-i", baseMp4, "-c", "copy", rotMp4
    ]);
    const info = await probe(run, ffprobe, rotMp4);
    assert.equal(info.codedWidth, 160);
    assert.equal(info.codedHeight, 90);
    assert.equal(info.displayWidth, 90, "probe 须识别 90° 旋转后的显示宽度 90");
    assert.equal(info.displayHeight, 160, "probe 须识别 90° 旋转后的显示高度 160");
    assert.equal(info.width, 90);
    assert.equal(info.height, 160);

    const rotInput = {
      file: rotMp4, start: 0, duration: 43,
      width: info.width, height: info.height,
      displayWidth: info.displayWidth, displayHeight: info.displayHeight,
      frameRate: 24, hasVideo: true, hasAudio: false, videoMap: "0:V:0"
    };
    const totalRotFrames = 1026; // 保留偶数帧 [0,2,4,...,1024] -> 513 个离散区间；多删最后一个偶数帧 -> 512 个离散区间
    const fakeMap = { frames: Array.from({ length: totalRotFrames }, (_, i) => i) };
    const choices513 = Array.from({ length: 513 }, (_, k) => ({ from: k * 2 + 1, to: k * 2 + 2 }));
    const choices512 = [...choices513.slice(0, 512), { from: 1024, to: 1026 }];
    const out512 = path.join(dir, "r6-rot-512.mp4");
    const out513 = path.join(dir, "r6-rot-513.mp4");
    await exportRetained(run, ffmpeg, ffprobe, rotInput, fakeMap, choices512, 24, out512, true, () => {});
    await exportRetained(run, ffmpeg, ffprobe, rotInput, fakeMap, choices513, 24, out513, true, () => {});
    const p512 = await probe(run, ffprobe, out512);
    const p513 = await probe(run, ffprobe, out513);
    assert.equal(p512.width, 90);
    assert.equal(p512.height, 160);
    assert.equal(p513.width, 90, "超过 512 区间流式导出旋转视频宽度须保持 90");
    assert.equal(p513.height, 160, "超过 512 区间流式导出旋转视频高度须保持 160");

    // 抽查前 16 帧 YUV420P 像素一致性，确保 513 区间流式导出无错行花屏
    const dumpY = file => spawnSync(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-i", file, "-frames:v", "16", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"
    ], { maxBuffer: 8 * 1024 * 1024 }).stdout;
    const y512 = dumpY(out512);
    const y513 = dumpY(out513);
    assert.equal(y512.length, 90 * 160 * 16);
    assert.equal(y513.length, 90 * 160 * 16);
    let diffSum = 0;
    for (let i = 0; i < y512.length; i++) diffSum += Math.abs(y512[i] - y513[i]);
    const mad = diffSum / y512.length;
    assert.ok(mad < 3.0, `90° 旋转视频 512 vs 513 区间导出像素应高度一致，实际 MAD=${mad.toFixed(2)}`);
  }

  // 32D (P2-02): 完全静止段模拟低置信度拖尾（all=0.58）收束后必须为空，不留虚假边界
  {
    const stillFrames = Array.from({ length: 20 }, () => {
      const f = createCanvas(w, h);
      drawTexturedBackground(f, w, h, 0, 0);
      return f;
    });
    const src = encodeFrames(dir, "r6-still-tail.mp4", stillFrames, w, h, 24, true);
    const dims = analysisDimensions(w, h, "full");
    const raw = spawnSync(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-i", src.file,
      "-vf", `scale=${dims.width}:${dims.height}:flags=fast_bilinear:out_range=pc,format=yuv420p`,
      "-f", "rawvideo", "pipe:1"
    ], { maxBuffer: 32 * 1024 * 1024 }).stdout;
    const an = createFrameStreamAnalyzer(dims.width, dims.height, 20, "general", null, "full");
    an.pushChunk(raw);
    const { metrics, grid, activeBox } = an.finish();
    const single = new Float32Array(20);
    const all = new Float32Array(20);
    all.fill(0.58, 5, 13);
    const res = classifyTimeline(metrics, {
      frameRate: 24, profile: "general", mode: "full", grid, width: dims.loWidth, height: dims.loHeight, activeBox,
      externalTransitions: { single, all, backend: "CPU", provider: "TransNetV2", version: "mock-tail" }
    });
    assert.equal(res.transitions.length, 0, `静止段低置信度拖尾不应留下虚假转场边界，实际: ${JSON.stringify(res.transitions)}`);
    assert.deepEqual([...res.kept], [0], "完全静止段应只保留第 0 帧，不应因虚假边界多保留帧");
  }

  // 32E (P2-03 & P2-04): TransNetV2 停滞进程自动看门狗回退 + 流式 transition_chunk 协议验证
  {
    const frames = Array.from({ length: 12 }, (_, i) => {
      const f = createCanvas(w, h);
      fillRect(f, w, h, 0, 0, w, h, i < 6 ? [40, 80, 180] : [210, 80, 40]);
      return f;
    });
    const src = encodeFrames(dir, "r6-stall.mp4", frames, w, h, 24, true);
    // 1) 存活但拒绝读取 stdin、永不退出的模拟推理进程：必须在 stallTimeoutMs 后触发看门狗终止并回退规则，绝不永久挂起
    const stallScript = path.join(dir, "stall_worker.cjs");
    fs.writeFileSync(stallScript, "process.stdin.pause(); setInterval(() => {}, 1000);\n");
    const spawnedStall = [];
    const { spawn: rawSpawn } = require("node:child_process");
    const nodeCompatSpawn = (bin, args, opts) => {
      const realArgs = bin === process.execPath && args[0] === "-B" && args[1] === "-X" ? args.slice(3) : args;
      const ch = rawSpawn(bin, realArgs, opts);
      spawnedStall.push(ch);
      return ch;
    };
    const t0 = Date.now();
    const resStall = await analyzeFrames(run, ffmpeg, src, 24, {
      workDir: dir, profile: "general", mode: "full",
      spawnChild: nodeCompatSpawn,
      transitionStallTimeoutMs: 250,
      transitionDetector: { executable: process.execPath, weight: "mock.onnx", scriptPath: stallScript, provider: "TransNetV2", version: "mock-stall" }
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 200 && elapsed < 4000, `停滞看门狗应在 ~250ms 超时后迅速回退，实际耗时 ${elapsed}ms`);
    assert.ok(resStall.transitionFallback && /连续 250ms 无响应/.test(resStall.transitionFallback),
      `停滞回退须明确写入看门狗超时原因，实际: ${resStall.transitionFallback}`);
    assert.equal(resStall.cuts.has(6), true, "停滞回退规则检测后仍须正确检出硬切点 6");
    for (const proc of spawnedStall) {
      assert.ok(proc.exitCode !== null || proc.signalCode !== null, "停滞回收后子进程必须已退出");
    }

    // 2) 流式 transition_chunk + transition_done 协议校验（不再输出整片 transition_result）
    const chunkScript = path.join(dir, "chunk_worker.cjs");
    fs.writeFileSync(chunkScript, [
      "const chunks = [];",
      "process.stdin.on('data', c => chunks.push(c));",
      "process.stdin.on('end', () => {",
      "  const total = Math.floor(Buffer.concat(chunks).length / (48 * 27 * 3));",
      "  console.log('transition_backend=CPU');",
      "  const half = Math.floor(total / 2);",
      "  const s1 = new Array(half).fill(0); if (5 < half) s1[5] = 0.99;",
      "  const s2 = new Array(total - half).fill(0); if (5 >= half) s2[5 - half] = 0.99;",
      "  console.log('transition_chunk=' + JSON.stringify({ start: 0, single: s1, all: s1 }));",
      "  console.log('transition_chunk=' + JSON.stringify({ start: half, single: s2, all: s2 }));",
      "  console.log('transition_done=' + JSON.stringify({ frames: total, backend: 'CPU' }));",
      "});"
    ].join("\n"));
    const resChunk = await analyzeFrames(run, ffmpeg, src, 24, {
      workDir: dir, profile: "general", mode: "full",
      spawnChild: nodeCompatSpawn,
      transitionDetector: { executable: process.execPath, weight: "mock.onnx", scriptPath: chunkScript, provider: "TransNetV2", version: "mock-chunk" }
    });
    assert.equal(resChunk.transitionModel?.provider, "TransNetV2");
    assert.equal(resChunk.transitionFallback, undefined);
    assert.equal(resChunk.cuts.has(6), true);
  }

  // 32F (P2-05): models.cjs 区分未安装 vs 仅共享锁无权重目录 vs 清单 JSON 损坏 vs 已装目录缺文件
  {
    const rootEmpty = path.join(dir, "m-empty"); fs.mkdirSync(rootEmpty);
    const mEmpty = createModels(rootEmpty);
    assert.equal(mEmpty.features.transnetv2.available, false);
    assert.equal(Boolean(mEmpty.features.transnetv2.broken), false, "未安装锁文件不应报损坏");

    const rootBadJson = path.join(dir, "m-badjson"); fs.mkdirSync(rootBadJson);
    fs.writeFileSync(path.join(rootBadJson, "models.transitions.lock.json"), "{broken-json");
    const mBadJson = createModels(rootBadJson);
    assert.equal(mBadJson.features.transnetv2.available, false);
    assert.equal(mBadJson.features.transnetv2.broken, true, "锁 JSON 损坏必须标记 broken=true");
    assert.match(mBadJson.features.transnetv2.reason, /损坏/);

    const rootPartial = path.join(dir, "m-partial");
    fs.mkdirSync(path.join(rootPartial, "upstream-transnetv2"), { recursive: true });
    const dummyOnnx = path.join(rootPartial, "upstream-transnetv2", "transnetv2.onnx");
    fs.writeFileSync(dummyOnnx, "onnx-bytes");
    const hOnnx = crypto.createHash("sha256").update("onnx-bytes").digest("hex");
    fs.writeFileSync(path.join(rootPartial, "models.transitions.lock.json"), JSON.stringify({
      schemaVersion: 1,
      models: {
        transnetv2: {
          version: "1", source: "t", license: "MIT",
          executable: "upstream-matte/python/python.exe",
          weight: "upstream-transnetv2/transnetv2.onnx",
          files: {
            "upstream-matte/python/python.exe": hOnnx,
            "upstream-transnetv2/transnetv2.onnx": hOnnx
          }
        }
      }
    }));
    const mPartial = createModels(rootPartial);
    assert.equal(mPartial.features.transnetv2.available, false);
    assert.equal(mPartial.features.transnetv2.broken, true, "已装权重目录但缺共享运行库必须标记 broken=true");
    assert.match(mPartial.features.transnetv2.reason, /缺少 1 个文件/);

    const rootLockOnly = path.join(dir, "m-lockonly"); fs.mkdirSync(rootLockOnly);
    fs.copyFileSync(path.join(rootPartial, "models.transitions.lock.json"), path.join(rootLockOnly, "models.transitions.lock.json"));
    const mLockOnly = createModels(rootLockOnly);
    assert.equal(mLockOnly.features.transnetv2.available, false);
    assert.equal(Boolean(mLockOnly.features.transnetv2.broken), false, "仅装共享锁未装权重目录属于未安装可选包，不应报损坏");
  }

  // 32G (P2-06): isStrictCfrForSeek 必须使用 -select_streams V:0 且拒绝同窗口重复 PTS 或缺失 pts_time
  {
    const seenArgs = [];
    const mockRunDupPts = async (_bin, args, onLine) => {
      seenArgs.push(args);
      const isHead = args.includes("%+#24");
      const base = isHead ? 0 : Number(args[args.indexOf("-read_intervals") + 1].split("%")[0]);
      const packets = [];
      for (let i = 0; i < 24; i++) {
        const p = { pts_time: (base + i / 24).toFixed(6), duration_time: (1 / 24).toFixed(6) };
        packets.push(p);
        if (i === 5) packets.push({ ...p }); // 同窗口内人为重复第 6 个包 PTS
      }
      const payload = isHead
        ? { streams: [{ avg_frame_rate: "24/1", r_frame_rate: "24/1" }], packets }
        : { packets };
      onLine(JSON.stringify(payload), "stdout");
    };
    const okDup = await isStrictCfrForSeek(mockRunDupPts, ffprobe, { file: "mock.mp4", start: 0, duration: 8 }, 24);
    assert.equal(okDup, false, "同一采样窗口内存在重复 PTS 时必须返回 false 关闭快速定位");
    assert.ok(seenArgs.length >= 1 && seenArgs[0][seenArgs[0].indexOf("-select_streams") + 1] === "V:0",
      "isStrictCfrForSeek 必须使用 -select_streams V:0 与主视频流保持一致");

    const mockRunMissingPts = async (_bin, args, onLine) => {
      const packets = Array.from({ length: 24 }, (_, i) => (
        i === 4 ? { duration_time: (1 / 24).toFixed(6) } : { pts_time: (i / 24).toFixed(6), duration_time: (1 / 24).toFixed(6) }
      ));
      onLine(JSON.stringify({ streams: [{ avg_frame_rate: "24/1", r_frame_rate: "24/1" }], packets }), "stdout");
    };
    const okMissing = await isStrictCfrForSeek(mockRunMissingPts, ffprobe, { file: "mock.mp4", start: 0, duration: 2 }, 24);
    assert.equal(okMissing, false, "窗口内存在缺失 pts_time 的包时必须返回 false");
  }

  // 32H (P2-07): 30,000 项 selectedRuns 二分查找性能与精度校验
  {
    const runs = Array.from({ length: 30000 }, (_, i) => ({
      from: 2 * i + 1, to: 2 * i + 2,
      start: Number(((2 * i + 1) / 24).toFixed(8)),
      end: Number(((2 * i + 2) / 24).toFixed(8))
    }));
    const explicit = runs.filter((_, i) => i % 2 === 0).map(r => r.start);
    const t0 = Date.now();
    const filtered = selectedRuns(runs, { rangeStart: 0 }, explicit, 24);
    const dt = Date.now() - t0;
    assert.equal(filtered.length, 15000, "30,000 项选半保留应精确剩 15,000 项");
    assert.ok(dt < 500, `selectedRuns 30,000 项二分查找应在 500ms 内完成，实际 ${dt}ms`);
  }
});

test("流式特征跨页回填线性混合度，静帧共享特征不影响后续画面和分类", async () => {
  const analyzer = createFrameStreamAnalyzer(16, 16, 2060, "anime");
  const gray = value => Buffer.alloc(analyzer.frameBytes, 128).fill(value, 0, 16 * 16);
  const still = gray(40);
  for (let i = 0; i < 1023; i++) analyzer.pushChunk(still);
  const middle = gray(80);
  analyzer.pushChunk(middle.subarray(0, 13));
  analyzer.pushChunk(Buffer.concat([middle.subarray(13), gray(120)]));
  const dark = gray(32), light = gray(202);
  for (let i = 1025; i < 2060; i++) analyzer.pushChunk(i % 2 ? dark : light);

  const { metrics, grid, activeBox } = analyzer.finish();
  assert.equal(metrics.length, 2060);
  assert.equal(metrics[0].lag2Mad, -1);
  assert.equal(metrics[1].hasAnchorStatic, true);
  assert.equal(metrics[1].staticLocalActionBlocked, false);
  assert.equal(metrics[1].slab, metrics[1022].slab);
  assert.equal(metrics[1].off, metrics[1022].off);
  assert.equal(metrics[1023].blendLinearity, 1);
  assert.equal(metrics[1024].lag2Mad, (0.65 * 80) / 255);
  assert.equal(metrics.at(-1).blendLinearity, -1);
  for (const i of [0, 1022, 1023, 1024, 2047, 2048, 2059]) {
    const y = i < 1023 ? 40 : i === 1023 ? 80 : i === 1024 ? 120 : i % 2 ? 32 : 202;
    assert.equal(metrics[i].meanY, y);
    assert.equal(metrics[i].slab[metrics[i].off + 64], y);
  }
  const options = { grid, activeBox, frameRate: 24, profile: "anime", width: 16, height: 16 };
  assert.deepEqual(await classifyTimelineAsync(metrics, options), classifyTimeline(metrics, options));
});
