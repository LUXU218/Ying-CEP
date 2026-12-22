"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const { failure, readInput } = require("./ffmpeg.cjs");

const MAX_ANALYSIS_EDGE = 160;
const MIN_ANALYSIS_EDGE = 16;
const THUMB_W = 16;
const THUMB_H = 9;
const THUMB_Y_LEN = THUMB_W * THUMB_H;
const CTHUMB_W = 8;
const CTHUMB_H = 4;
const CTHUMB_LEN = CTHUMB_W * CTHUMB_H;
const THUMB_LEN = THUMB_Y_LEN + CTHUMB_LEN * 2;
const WIPE_COLS = 32;
const WIPE_ROWS = 32;
const WIPE_DIAG = 32;
const SLAB_HIST_OFF = 0;
const SLAB_THUMB_OFF = 64;
const SLAB_COL_OFF = SLAB_THUMB_OFF + THUMB_LEN;
const SLAB_ROW_OFF = SLAB_COL_OFF + WIPE_COLS;
const SLAB_DIAG1_OFF = SLAB_ROW_OFF + WIPE_ROWS;
const SLAB_DIAG2_OFF = SLAB_DIAG1_OFF + WIPE_DIAG;
const SLAB_STRIDE = SLAB_DIAG2_OFF + WIPE_DIAG;
const SLAB_CHUNK_FRAMES = 1024;
const RING_SIZE = 5;
const COARSE_AXIS = [-6, -4, -3, -2, -1.5, -1, -0.5, 0.5, 1, 1.5, 2, 3, 4, 6];
const DIAGONALS = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
const HALF_NEIGHBORS = [[0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5]];
const UNIT_NEIGHBORS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const SLOW_TRANSLATIONS = [
  [-1, 0], [1, 0], [0, -1], [0, 1], [-0.5, 0], [0.5, 0], [0, -0.5], [0, 0.5]
];
const ZOOM_SCALES = [0.974, 0.984, 0.992, 1.008, 1.016, 1.026];
const REFINE_STEPS = [0.5, 0.25];
const PARALLAX_MULTIPLIERS = [0.5, 1.5, 2, 2.5, 3, -0.5, -1];
const PARALLAX_AXIS = [-10, -8, -6, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5, 6, 8, 10];
const MAX_SHIFT_X = 20, MAX_SHIFT_Y = 14;
const SHIFT_COLUMNS = 2 * MAX_SHIFT_X + 1;

function shiftKey(hx, hy) {
  return (Math.round(hy * 2) + MAX_SHIFT_Y) * SHIFT_COLUMNS + Math.round(hx * 2) + MAX_SHIFT_X;
}

// 分类器会跨帧回看并回填上一帧的特征。按页分列存储，未触发的检测项不分配整列。
// 浮点值保留双精度，避免在判定阈值附近引入额外舍入。
const metricDefaults = {
  meanY: 0,
  stdY: 0,
  edgeEnergy: 0,
  rawMad: 0,
  rawUnsmoothedMad: 0,
  maxRawPixDiff: 0,
  cleanMad: 0,
  lumaMad: 0,
  chromaMad: 0,
  histDist: 0,
  edgeChangeRatio: 0,
  normStructDiff: 0,
  blockMaxDiff: 0,
  maxSpikePixels: 0,
  changedBlockFrac: 0,
  fgBlockCount: 0,
  fgBlockFrac: 0,
  fgStaticFrac: 0,
  fgMaxBlockDiff: 0,
  fgEdgeDiff: 1,
  bgChangeShare: 0,
  newEdgeRatio: 0,
  lag2Mad: -1,
  lag2HistDist: -1,
  blendLinearity: -1,
  hasAnchorStatic: false,
  ancCleanMad: 0,
  ancBlockMax: 0,
  ancEdgeRatio: 0,
  ancBlockEdgeMax: 0,
  ancMaxSpikes: 0,
  staticLocalActionBlocked: false,
  hasWarp: false,
  dx: 0,
  dy: 0,
  scale: 1,
  hasWarp2: false,
  dx2: 0,
  dy2: 0,
  shiftMag: 0,
  compMad: -1,
  texturedCompMad: -1,
  texturedDualMad: -1,
  dualMinMad: -1,
  dualMinBlockMax: -1,
  dualMinBlockP85: -1,
  compBlockMax: -1,
  dualMinEdgeRatio: 1,
  dualReduction: 0,
  warpBetterFrac: 0,
  borderWarpFrac: 0,
  borderWarpShare: 0,
  borderMovingShare: 0,
  distinctFgFrac: 0,
  distinctFgCount: 0,
  cumShiftMag: 0,
  hasSilhouette: false,
  silFgArea: 0,
  silFgEdgeMean: 0,
  silFgVar: 0,
  silFgStrongEdges: 0,
  silFgWarpMismatch: 0,
  silFgAncMismatch: 0,
  silFgCx: -1,
  silFgCy: -1,
  silBgMotion: 0,
  silAncBgMoved: 0,
  silRimMove: 0,
  silBorderMove: 0,
  silLocalActionBlocked: false,
  silLocalActionStrength: 0,
  isEdgeOverlayOnly: false
};

class FrameMetric {
  constructor(columns, row, slab) {
    this.columns = columns;
    this.row = row;
    this.slab = slab;
    this.off = 0;
  }
}

const countFields = new Set(["maxSpikePixels", "ancMaxSpikes", "fgBlockCount", "distinctFgCount",
  "silFgStrongEdges", "silFgWarpMismatch", "silFgAncMismatch"]);
for (const [name, initial] of Object.entries(metricDefaults)) {
  const flag = typeof initial === "boolean";
  const ArrayType = flag ? Uint8Array : countFields.has(name) ? Int32Array : Float64Array;
  Object.defineProperty(FrameMetric.prototype, name, {
    get() {
      const column = this.columns[name];
      if (!column) return initial;
      return flag ? Boolean(column[this.row]) : column[this.row];
    },
    set(value) {
      let column = this.columns[name];
      if (!column) {
        if (value === initial) return;
        column = this.columns[name] = new ArrayType(SLAB_CHUNK_FRAMES);
        if (initial) column.fill(initial);
      }
      column[this.row] = value;
    }
  });
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function even(value) {
  return Math.max(MIN_ANALYSIS_EDGE, Math.floor(value / 2) * 2);
}

// 两个分辨率依次复用同一份候选下标。按扫描顺序原地压紧，连通域搜索只访问有变化的点。
function connectedCandidates(candidates, count, sign, flag, width, pixels) {
  let active = 0;
  for (let i = 0; i < count; i++) {
    const idx = candidates[i];
    const s = sign[idx];
    if (!s) continue;
    const x = idx % width;
    if ((x > 0 && sign[idx - 1] === s) || (x + 1 < width && sign[idx + 1] === s) ||
        (idx >= width && sign[idx - width] === s) || (idx + width < pixels && sign[idx + width] === s)) {
      flag[idx] = 1;
      candidates[active++] = idx;
    }
  }
  return active;
}

/**
 * 计算分析用双尺度分辨率：
 * - 低分基尺（loWidth x loHeight）：长边不超过 160，用于高速全图运动估计、剪影与转场分析；
 * - 高分复核尺（width x height = lo * hiScale）：在完整模式下对中高分辨率输入保留 2x（320p/360p）或 3x（540p/720p/1080p/4K，上限 480），
 *   仅在候选重复帧的人物局部区域运行未平滑高分动作复核（保护远景眨眼、张闭嘴与一拍二/三换姿势），仅转场模式保持 1x。
 */
function analysisDimensions(width, height, mode = "full") {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 160, height: 90, loWidth: 160, loHeight: 90, hiScale: 1 };
  }
  const longest = Math.max(width, height);
  const scale = longest > MAX_ANALYSIS_EDGE ? MAX_ANALYSIS_EDGE / longest : 1;
  const loWidth = even(Math.round(width * scale));
  const loHeight = even(Math.round(height * scale));
  const loLongest = Math.max(loWidth, loHeight);
  let hiScale = 1;
  if (mode !== "transitions") {
    const maxIntScale = Math.floor(longest / Math.max(1, loLongest));
    // 输入 >= 320px（涵盖 320p/480p/640p/720p/1080p/4K）启用 2x/3x 高分单管道：
    // 对 320p 直接保留原分辨率高分亮度图供紧凑人物盒复核（保护 H.264 重压缩下的极微口型与眨眼），
    // 对 >= 720p 保留 3x 高分复核尺（上限 480），同时保持低分 160x90 全图运动估计速度。
    if (longest >= 720 && maxIntScale >= 3) hiScale = 3;
    else if (longest >= 320 && maxIntScale >= 2) hiScale = 2;
  }
  return {
    width: loWidth * hiScale,
    height: loHeight * hiScale,
    loWidth,
    loHeight,
    hiScale
  };
}

function inferLowDimensions(inWidth, inHeight) {
  const longest = Math.max(inWidth, inHeight);
  if (longest <= MAX_ANALYSIS_EDGE) {
    return { loWidth: inWidth, loHeight: inHeight, hiScale: 1 };
  }
  for (const s of [3, 2]) {
    if (inWidth % s === 0 && inHeight % s === 0) {
      const lw = inWidth / s;
      const lh = inHeight / s;
      if (Math.max(lw, lh) <= MAX_ANALYSIS_EDGE && (lw & 1) === 0 && (lh & 1) === 0) {
        return { loWidth: lw, loHeight: lh, hiScale: s };
      }
    }
  }
  return { loWidth: inWidth, loHeight: inHeight, hiScale: 1 };
}

function gridDimensions(width, height) {
  const gx = clamp(Math.floor(width / 20), 2, 8);
  const gy = clamp(Math.floor(height / 15), 2, 6);
  return { gx, gy, count: gx * gy };
}

function staticThresholds(profile) {
  const anime = profile === "anime";
  return {
    mean: anime ? 0.0060 : 0.0045,
    block: anime ? 0.020 : 0.016,
    edge: anime ? 0.095 : 0.075,
    blockEdge: anime ? 0.036 : 0.030,
    localSpikePixels: anime ? 8 : 6
  };
}

function createFrameBuffers(width, height, hiWidth = 0, hiHeight = 0) {
  const pixels = width * height;
  const hw = width >> 1;
  const hh = height >> 1;
  const chromaPixels = hw * hh;
  return {
    y: new Uint8Array(pixels),
    u: new Uint8Array(chromaPixels),
    v: new Uint8Array(chromaPixels),
    hiY: hiWidth > 0 && hiHeight > 0 ? new Uint8Array(hiWidth * hiHeight) : null,
    ys: new Uint8Array(pixels),
    grad: new Uint8Array(pixels),
    yh: new Uint8Array(chromaPixels),
    gh: new Uint8Array(chromaPixels),
    projX: new Int32Array(width),
    projY: new Int32Array(height),
    lumaProjX: new Float32Array(width),
    lumaProjY: new Float32Array(height),
    hist: new Uint8Array(64),
    thumb: new Uint8Array(THUMB_LEN),
    meanY: 0,
    stdY: 0,
    edgeEnergy: 0
  };
}

function copyFrameBuffers(dst, src) {
  dst.y.set(src.y);
  dst.u.set(src.u);
  dst.v.set(src.v);
  if (dst.hiY && src.hiY) dst.hiY.set(src.hiY);
  copyFrameFeatures(dst, src);
}

function copyFrameFeatures(dst, src) {
  dst.ys.set(src.ys);
  dst.grad.set(src.grad);
  dst.yh.set(src.yh);
  dst.gh.set(src.gh);
  dst.projX.set(src.projX);
  dst.projY.set(src.projY);
  dst.lumaProjX.set(src.lumaProjX);
  dst.lumaProjY.set(src.lumaProjY);
  dst.hist.set(src.hist);
  dst.thumb.set(src.thumb);
  dst.meanY = src.meanY;
  dst.stdY = src.stdY;
  dst.edgeEnergy = src.edgeEnergy;
}

/**
 * 将高分辨率满量程 YUV420P 帧零分配整数降采样到低分缓冲（支持 2x 与 3x），并保留高分未平滑亮度平面供局部复核。
 */
function unpackAndDownsampleFrame(raw, offset, inW, inH, loW, loH, hiScale, buf) {
  const inPixels = inW * inH;
  const inHW = inW >> 1;
  const inHH = inH >> 1;
  const inChroma = inHW * inHH;
  const yOff = offset;
  const uOff = offset + inPixels;
  const vOff = uOff + inChroma;

  if (hiScale === 1) {
    buf.y.set(raw.subarray(yOff, yOff + inPixels));
    buf.u.set(raw.subarray(uOff, uOff + inChroma));
    buf.v.set(raw.subarray(vOff, vOff + inChroma));
    return;
  }

  if (buf.hiY) {
    buf.hiY.set(raw.subarray(yOff, yOff + inPixels));
  }
  const dstY = buf.y;
  const dstU = buf.u;
  const dstV = buf.v;
  const loHW = loW >> 1;
  const loHH = loH >> 1;

  if (hiScale === 2) {
    for (let row = 0; row < loH; row++) {
      const r0 = yOff + (row << 1) * inW;
      const r1 = r0 + inW;
      const dRow = row * loW;
      for (let col = 0; col < loW; col++) {
        const c = col << 1;
        dstY[dRow + col] = (raw[r0 + c] + raw[r0 + c + 1] + raw[r1 + c] + raw[r1 + c + 1] + 2) >> 2;
      }
    }
    for (let row = 0; row < loHH; row++) {
      const r0 = (row << 1) * inHW;
      const r1 = r0 + inHW;
      const dRow = row * loHW;
      for (let col = 0; col < loHW; col++) {
        const c = col << 1;
        dstU[dRow + col] = (raw[uOff + r0 + c] + raw[uOff + r0 + c + 1] + raw[uOff + r1 + c] + raw[uOff + r1 + c + 1] + 2) >> 2;
        dstV[dRow + col] = (raw[vOff + r0 + c] + raw[vOff + r0 + c + 1] + raw[vOff + r1 + c] + raw[vOff + r1 + c + 1] + 2) >> 2;
      }
    }
    return;
  }

  // hiScale === 3：3x3 整数均值降采样，9 像素乘 29127 右移 18 位近似除以 9（误差 < 0.0005）
  for (let row = 0; row < loH; row++) {
    const r0 = yOff + (row * 3) * inW;
    const r1 = r0 + inW;
    const r2 = r1 + inW;
    const dRow = row * loW;
    for (let col = 0; col < loW; col++) {
      const c = col * 3;
      const sum =
        raw[r0 + c] + raw[r0 + c + 1] + raw[r0 + c + 2] +
        raw[r1 + c] + raw[r1 + c + 1] + raw[r1 + c + 2] +
        raw[r2 + c] + raw[r2 + c + 1] + raw[r2 + c + 2];
      dstY[dRow + col] = ((sum + 4) * 29127) >> 18;
    }
  }
  for (let row = 0; row < loHH; row++) {
    const r0 = (row * 3) * inHW;
    const r1 = r0 + inHW;
    const r2 = r1 + inHW;
    const dRow = row * loHW;
    for (let col = 0; col < loHW; col++) {
      const c = col * 3;
      const su =
        raw[uOff + r0 + c] + raw[uOff + r0 + c + 2] +
        raw[uOff + r1 + c + 1] +
        raw[uOff + r2 + c] + raw[uOff + r2 + c + 2];
      const sv =
        raw[vOff + r0 + c] + raw[vOff + r0 + c + 2] +
        raw[vOff + r1 + c + 1] +
        raw[vOff + r2 + c] + raw[vOff + r2 + c + 2];
      dstU[dRow + col] = ((su + 2) * 52429) >> 18;
      dstV[dRow + col] = ((sv + 2) * 52429) >> 18;
    }
  }
}

// 滑窗只会剔除零到两个极端值，扫描时维护前三个即可。重复边界也占一个名次。
function contentEdge(values, length, direction) {
  let a = Infinity, b = Infinity, c = Infinity;
  for (let i = 0; i < length; i++) {
    const value = direction * values[i];
    if (value < a) { c = b; b = a; a = value; }
    else if (value < b) { c = b; b = value; }
    else if (value < c) c = value;
  }
  return direction * (length >= 10 ? c : length >= 6 ? b : a);
}

/**
 * 动态滑窗追踪视频有效内容边界：自动排除上下或左右恒定黑边，并能在满屏切宽银幕或单帧闪白后重新收敛（对齐到偶数像素）。
 */
function updateContentBounds(y, width, height, tracker) {
  let nonBlack = 0;
  let top = height, bottom = -1, left = width, right = -1;
  const minActive = Math.max(2, Math.floor(width * 0.04));
  for (let row = 0; row < height; row++) {
    const off = row * width;
    let rowActive = 0;
    for (let i = off, end = off + width; i < end; i++) rowActive += y[i] >= 16 ? 1 : 0;
    if (!rowActive) continue;
    nonBlack += rowActive;
    for (let col = 0; col < left; col++) if (y[off + col] >= 16) left = col;
    for (let col = width - 1; col > right; col--) if (y[off + col] >= 16) right = col;
    if (rowActive >= minActive) {
      if (row < top) top = row;
      bottom = row;
    }
  }
  // 跳过近纯黑画面（例如黑场淡入首帧），避免把全黑帧误当成画面裁切。
  if (nonBlack < width * height * 0.02 || bottom <= top || right <= left) return;

  tracker.hasContent = true;
  // 若当前帧检测到清晰收窄的黑边并持续稳定 >= 6 帧（如满屏片头切入宽银幕正片），直接重收敛窗口避免被历史满屏永久锁定。
  const isFrameCropped = (top >= 4 || height - (bottom + 1) >= 4 || left >= 4 || width - (right + 1) >= 4);
  if (isFrameCropped) {
    const sameNarrow =
      tracker.narrowRun > 0 &&
      Math.abs(top - tracker.narrowTop) <= 3 &&
      Math.abs(bottom - tracker.narrowBottom) <= 3 &&
      Math.abs(left - tracker.narrowLeft) <= 3 &&
      Math.abs(right - tracker.narrowRight) <= 3;
    if (sameNarrow) {
      tracker.narrowRun++;
      if (top < tracker.narrowTop) tracker.narrowTop = top;
      if (bottom > tracker.narrowBottom) tracker.narrowBottom = bottom;
      if (left < tracker.narrowLeft) tracker.narrowLeft = left;
      if (right > tracker.narrowRight) tracker.narrowRight = right;
    } else {
      tracker.narrowRun = 1;
      tracker.narrowTop = top;
      tracker.narrowBottom = bottom;
      tracker.narrowLeft = left;
      tracker.narrowRight = right;
    }
    if (tracker.narrowRun >= 6 &&
        (tracker.narrowTop > tracker.top + 3 || tracker.narrowBottom < tracker.bottom - 3 ||
         tracker.narrowLeft > tracker.left + 3 || tracker.narrowRight < tracker.right - 3)) {
      tracker.winLen = 0;
      tracker.winIdx = 0;
    }
  } else {
    tracker.narrowRun = 0;
  }

  const W = tracker.winCap;
  const slot = tracker.winIdx % W;
  tracker.winTop[slot] = top;
  tracker.winBottom[slot] = bottom;
  tracker.winLeft[slot] = left;
  tracker.winRight[slot] = right;
  tracker.winIdx++;
  if (tracker.winLen < W) tracker.winLen++;

  tracker.top = contentEdge(tracker.winTop, tracker.winLen, 1);
  tracker.bottom = contentEdge(tracker.winBottom, tracker.winLen, -1);
  tracker.left = contentEdge(tracker.winLeft, tracker.winLen, 1);
  tracker.right = contentEdge(tracker.winRight, tracker.winLen, -1);

  const y0 = Math.max(0, Math.floor(tracker.top / 2) * 2);
  const y1 = Math.min(height, Math.ceil((tracker.bottom + 1) / 2) * 2);
  const x0 = Math.max(0, Math.floor(tracker.left / 2) * 2);
  const x1 = Math.min(width, Math.ceil((tracker.right + 1) / 2) * 2);

  const area = (x1 - x0) * (y1 - y0);
  const fullArea = width * height;
  const hasCrop = (y0 >= 4 || height - y1 >= 4 || x0 >= 4 || width - x1 >= 4) &&
    area >= fullArea * 0.35 && (x1 - x0) >= MIN_ANALYSIS_EDGE && (y1 - y0) >= MIN_ANALYSIS_EDGE;

  const rect = tracker.rect;
  rect.x0 = hasCrop ? x0 : 0;
  rect.y0 = hasCrop ? y0 : 0;
  rect.x1 = hasCrop ? x1 : width;
  rect.y1 = hasCrop ? y1 : height;
  rect.width = rect.x1 - rect.x0;
  rect.height = rect.y1 - rect.y0;
  rect.cropped = hasCrop;
}

// 8 位亮度只有 256 种取值，保留软分桶的双精度权重和累加顺序。
const histBin = new Uint8Array(256);
const histWeight = new Float64Array(256);
const chromaBin = new Uint8Array(256);
for (let value = 0; value < 256; value++) {
  const pos = (value * 3) / 255;
  histBin[value] = (pos | 0) << 4;
  histWeight[value] = pos - (pos | 0);
  chromaBin[value] = clamp((value - 48) >> 5, 0, 3);
}

/**
 * 预处理单帧低分满量程 YUV420P（像素已写入 buf.y/u/v）：3x3 近似高斯平滑、Sobel 梯度、有效画幅统计、软分桶直方图与 16x9 缩略图。
 */
function preprocessFrame(width, height, buf, rect, scratch) {
  const hw = width >> 1;
  const hh = height >> 1;

  const { y, u, v, ys, grad, yh, gh, projX, projY, lumaProjX, lumaProjY, hist, thumb } = buf;

  // 3x3 近似高斯滤波 [1,2,1; 2,4,2; 1,2,1]/16，抑制压缩块噪点与颗粒。
  for (let x = 0; x < width; x++) {
    ys[x] = y[x];
    ys[(height - 1) * width + x] = y[(height - 1) * width + x];
  }
  for (let row = 1; row < height - 1; row++) {
    const r0 = (row - 1) * width;
    const r1 = row * width;
    const r2 = (row + 1) * width;
    ys[r1] = y[r1];
    ys[r1 + width - 1] = y[r1 + width - 1];
    for (let col = 1; col < width - 1; col++) {
      const sum =
        y[r0 + col - 1] + (y[r0 + col] << 1) + y[r0 + col + 1] +
        (y[r1 + col - 1] << 1) + (y[r1 + col] << 2) + (y[r1 + col + 1] << 1) +
        y[r2 + col - 1] + (y[r2 + col] << 1) + y[r2 + col + 1];
      ys[r1 + col] = (sum + 8) >> 4;
    }
  }

  projX.fill(0);
  projY.fill(0);
  lumaProjX.fill(0);
  lumaProjY.fill(0);
  grad.fill(0);

  const { x0, y0, x1, y1 } = rect;
  const aw = x1 - x0;
  const ah = y1 - y0;
  const activePixels = Math.max(1, aw * ah);

  let sumY = 0;
  let sumY2 = 0;
  let sumGrad = 0;

  const { gx, gy, count: blkCount } = scratch.grid;
  const blkSumG = scratch.blkSumG;
  const blkPix = scratch.blkPix;
  blkSumG.fill(0);
  blkPix.fill(0);

  const thumbSum = scratch.thumbSum;
  const thumbCnt = scratch.thumbCnt;
  thumbSum.fill(0);
  thumbCnt.fill(0);

  const colToBx = scratch.colToBx;
  const colToTx = scratch.colToTx;
  const colToWipe = scratch.colToWipe;
  const chromaCol = scratch.chromaCol;
  if (scratch.lutX0 !== x0 || scratch.lutX1 !== x1) {
    scratch.lutX0 = x0;
    scratch.lutX1 = x1;
    for (let col = x0; col < x1; col++) {
      colToBx[col] = Math.min(gx - 1, Math.floor(((col - x0) * gx) / aw));
      colToTx[col] = Math.min(THUMB_W - 1, Math.floor(((col - x0) * THUMB_W) / aw));
      colToWipe[col] = Math.floor(((col - x0) * WIPE_COLS) / aw);
    }
    for (let hx = x0 >> 1; hx < (x1 >> 1); hx++) {
      chromaCol[hx] = Math.floor(((hx - (x0 >> 1)) * CTHUMB_W) / (aw >> 1));
    }
  }

  // 梯度需要完整画面，投影和统计只累加有效区域。分开遍历省去内层的边界判断。
  for (let row = 1; row < height - 1; row++) {
    const end = (row + 1) * width - 1;
    for (let idx = row * width + 1; idx < end; idx++) {
      const up = idx - width, dn = idx + width;
      const dx = ys[up + 1] - ys[up - 1] + 2 * (ys[idx + 1] - ys[idx - 1]) + ys[dn + 1] - ys[dn - 1];
      const dy = ys[dn - 1] - ys[up - 1] + 2 * (ys[dn] - ys[up]) + ys[dn + 1] - ys[up + 1];
      grad[idx] = Math.min(255, (Math.abs(dx) + Math.abs(dy)) >> 2);
    }
  }
  for (let row = y0; row < y1; row++) {
    const rowOff = row * width;
    const bRow = Math.floor(((row - y0) * gy) / ah) * gx;
    const tRow = Math.floor(((row - y0) * THUMB_H) / ah) * THUMB_W;
    let rowSumY = 0, rowSumG = 0;
    for (let col = x0; col < x1; col++) {
      const idx = rowOff + col;
      const val = ys[idx], g = grad[idx];
      rowSumY += val;
      sumY2 += val * val;
      rowSumG += g;
      lumaProjX[col] += val;
      projX[col] += g;
      const b = bRow + colToBx[col];
      blkSumG[b] += g;
      blkPix[b]++;
      const ti = tRow + colToTx[col];
      thumbSum[ti] += val;
      thumbCnt[ti]++;
    }
    sumY += rowSumY;
    sumGrad += rowSumG;
    lumaProjY[row] = rowSumY;
    projY[row] = rowSumG;
  }

  const meanY = sumY / activePixels;
  const varY = Math.max(0, sumY2 / activePixels - meanY * meanY);
  buf.meanY = meanY;
  buf.stdY = Math.sqrt(varY);
  buf.edgeEnergy = sumGrad / activePixels;

  const colMean = meanY * ah;
  for (let x = x0; x < x1; x++) lumaProjX[x] = (lumaProjX[x] - colMean) / ah;
  const rowMean = meanY * aw;
  for (let r = y0; r < y1; r++) lumaProjY[r] = (lumaProjY[r] - rowMean) / aw;

  for (let b = 0; b < blkCount; b++) {
    scratch.curBlkEdge[b] = blkPix[b] > 0 ? blkSumG[b] / blkPix[b] : 0;
  }

  for (let i = 0; i < THUMB_Y_LEN; i++) {
    thumb[i] = thumbCnt[i] > 0 ? Math.round(thumbSum[i] / thumbCnt[i]) : 0;
  }

  // 半分辨率图 + 有效画幅内的软分桶 64-bin YUV 直方图 + 8x4 色度空间缩略图（支持等亮度同色调叠化检测）。
  const histFloat = scratch.histFloat;
  histFloat.fill(0);
  const cThumbUSum = scratch.cThumbUSum;
  const cThumbVSum = scratch.cThumbVSum;
  const cThumbCnt = scratch.cThumbCnt;
  cThumbUSum.fill(0);
  cThumbVSum.fill(0);
  cThumbCnt.fill(0);
  const hx0 = x0 >> 1, hx1 = x1 >> 1;
  const hy0 = y0 >> 1, hy1 = y1 >> 1;
  const hah = Math.max(1, hy1 - hy0);

  for (let hy = 0; hy < hh; hy++) {
    const r0 = (hy << 1) * width;
    const r1 = r0 + width;
    const hRow = hy * hw;
    const inHY = hy >= hy0 && hy < hy1;
    const cty = inHY ? Math.min(CTHUMB_H - 1, Math.floor(((hy - hy0) * CTHUMB_H) / hah)) : -1;
    for (let hx = 0; hx < hw; hx++) {
      const c0 = hx << 1;
      const yAvg = (ys[r0 + c0] + ys[r0 + c0 + 1] + ys[r1 + c0] + ys[r1 + c0 + 1] + 2) >> 2;
      const gAvg = (grad[r0 + c0] + grad[r0 + c0 + 1] + grad[r1 + c0] + grad[r1 + c0 + 1] + 2) >> 2;
      const hi = hRow + hx;
      yh[hi] = yAvg;
      gh[hi] = gAvg;

      if (inHY && hx >= hx0 && hx < hx1) {
        const uv = u[hi], vv = v[hi];
        const bin = histBin[yAvg] | (chromaBin[uv] << 2) | chromaBin[vv];
        const weight = histWeight[yAvg];
        histFloat[bin] += 1 - weight;
        if (weight) histFloat[bin + 16] += weight;
        const cti = cty * CTHUMB_W + chromaCol[hx];
        cThumbUSum[cti] += uv;
        cThumbVSum[cti] += vv;
        cThumbCnt[cti]++;
      }
    }
  }
  const invChroma = 255 / Math.max(1, (hx1 - hx0) * (hy1 - hy0));
  for (let i = 0; i < 64; i++) {
    const q = Math.round(histFloat[i] * invChroma);
    hist[i] = q > 255 ? 255 : q;
  }
  for (let i = 0; i < CTHUMB_LEN; i++) {
    const cnt = cThumbCnt[i];
    thumb[THUMB_Y_LEN + i] = cnt > 0 ? Math.round(cThumbUSum[i] / cnt) : 128;
    thumb[THUMB_Y_LEN + CTHUMB_LEN + i] = cnt > 0 ? Math.round(cThumbVSum[i] / cnt) : 128;
  }
}

function histDistance(a, b) {
  let sum = 0;
  for (let i = 0; i < 64; i++) sum += a[i] >= b[i] ? a[i] - b[i] : b[i] - a[i];
  return sum / 510;
}

function histDistanceAt(slabA, offA, slabB, offB) {
  let sum = 0;
  const oA = offA + SLAB_HIST_OFF;
  const oB = offB + SLAB_HIST_OFF;
  for (let i = 0; i < 64; i++) {
    const va = slabA[oA + i];
    const vb = slabB[oB + i];
    sum += va >= vb ? va - vb : vb - va;
  }
  return sum / 510;
}

function thumbDistanceAt(slabA, offA, slabB, offB) {
  const oA = offA + SLAB_THUMB_OFF;
  const oB = offB + SLAB_THUMB_OFF;
  let sumY = 0;
  for (let i = 0; i < THUMB_Y_LEN; i++) {
    const va = slabA[oA + i];
    const vb = slabB[oB + i];
    sumY += va >= vb ? va - vb : vb - va;
  }
  let sumC = 0;
  for (let i = THUMB_Y_LEN; i < THUMB_LEN; i++) {
    const va = slabA[oA + i];
    const vb = slabB[oB + i];
    sumC += va >= vb ? va - vb : vb - va;
  }
  const yDist = sumY / (THUMB_Y_LEN * 255);
  const cDist = sumC / (CTHUMB_LEN * 2 * 255);
  return 0.65 * yDist + 0.35 * (cDist * 1.45);
}

/**
 * 160x90 全分析分辨率未平滑原图上的局部同符号动作检测：
 * 区分随机全图颗粒/压缩噪点、背景平移窗框边缘与人物内部微小连贯动作（如小幅口型、单/双眼眨眼）。
 * 复用 scratch 预分配缓冲以避免每帧堆分配，并用前向-后向平移一致性区分真实背景滑移与五官消失。
 */
function measureLocalAction(prev, cur, width, height, rect, extMask, warpInfo, pairStaticMask, scratch, staticEdgeMask) {
  const { x0, y0, x1, y1 } = rect;
  const hw = width >> 1;
  const yA = prev.y, yB = cur.y;
  const uA = prev.u, uB = cur.u;
  const vA = prev.v, vB = cur.v;
  const gA = prev.grad;
  const pixels = width * height;

  const hasWarp = Boolean(warpInfo);
  const dx = hasWarp ? warpInfo.dx : 0;
  const dy = hasWarp ? warpInfo.dy : 0;
  const sc = hasWarp ? warpInfo.scale : 1;
  const hasWarp2 = Boolean(hasWarp && warpInfo.hasWarp2);
  const dx2 = hasWarp2 ? warpInfo.dx2 : 0;
  const dy2 = hasWarp2 ? warpInfo.dy2 : 0;
  const isSubpixel2 = hasWarp2 && (dx2 !== Math.floor(dx2) || dy2 !== Math.floor(dy2));
  const cx = (x0 + x1 - 1) * 0.5;
  const cy = (y0 + y1 - 1) * 0.5;
  const maxX = x1 - 1.001;
  const maxY = y1 - 1.001;
  const isSubpixel = hasWarp && (sc !== 1 || dx !== Math.floor(dx) || dy !== Math.floor(dy));
  // 排除有效画幅迎风入边（背景从画外新滑入的边缘带），避免把画外新进来的背景条纹误判为内部动作。
  const maxPosDx = hasWarp2 ? Math.max(dx, dx2) : dx;
  const minNegDx = hasWarp2 ? Math.min(dx, dx2) : dx;
  const maxPosDy = hasWarp2 ? Math.max(dy, dy2) : dy;
  const minNegDy = hasWarp2 ? Math.min(dy, dy2) : dy;
  const inMarginLeft = hasWarp && maxPosDx > 0 ? Math.min(10, Math.ceil(maxPosDx) + 1) : 0;
  const inMarginRight = hasWarp && minNegDx < 0 ? Math.min(10, Math.ceil(-minNegDx) + 1) : 0;
  const inMarginTop = hasWarp && maxPosDy > 0 ? Math.min(10, Math.ceil(maxPosDy) + 1) : 0;
  const inMarginBottom = hasWarp && minNegDy < 0 ? Math.min(10, Math.ceil(-minNegDy) + 1) : 0;
  const rx0 = x0 + inMarginLeft;
  const rx1 = Math.max(rx0, x1 - inMarginRight);
  const ry0 = y0 + inMarginTop;
  const ry1 = Math.max(ry0, y1 - inMarginBottom);

  // Birchfield-Tomasi 亚像素包络匹配：仅沿实际存在亚像素偏移的坐标轴取相邻采样点区间，
  // 精准消除 0.5px 慢速平移在未平滑锐利线条上的混叠，同时不跨行偷看垂直邻域（保护双眼眨眼与小口型）。
  const subpixelMatch = (plane, sx, sy, targetVal) => {
    const x0i = clamp(Math.floor(sx), x0, x1 - 1);
    const y0i = clamp(Math.floor(sy), y0, y1 - 1);
    const x1i = sx > x0i && x0i + 1 < x1 ? x0i + 1 : x0i;
    const y1i = sy > y0i && y0i + 1 < y1 ? y0i + 1 : y0i;
    const v00 = plane[y0i * width + x0i];
    const v10 = plane[y0i * width + x1i];
    const v01 = plane[y1i * width + x0i];
    const v11 = plane[y1i * width + x1i];
    let lo = v00 < v10 ? v00 : v10;
    if (v01 < lo) lo = v01;
    if (v11 < lo) lo = v11;
    let hi = v00 > v10 ? v00 : v10;
    if (v01 > hi) hi = v01;
    if (v11 > hi) hi = v11;
    return targetVal >= lo - 6 && targetVal <= hi + 6;
  };

  // 若存在外部背景运动掩码，先提取实心外部背景（3x3 邻域 >= 4 个 extMask，既保留人物腋下/拐角处真实背景，
  // 又剔除从细缝钻入的 1px 渗色细丝/护城河），再按背景位移向外膨胀覆盖外轮廓抗锯齿与遮挡露底带。
  let effExt = extMask;
  const disp1 = hasWarp ? Math.hypot(dx, dy) + Math.abs(sc - 1) * Math.max(width, height) * 0.45 : 0;
  const disp2 = hasWarp2 ? Math.hypot(dx2, dy2) : 0;
  const warpDisp = disp1 > disp2 ? disp1 : disp2;
  if (extMask) {
    // 纯平移背景（hasWarp && sc === 1）已有逐像素 warpBg 过滤，低中速仅需 1~2px 膨胀；
    // 高速背景平移（disp >= 7，等效 320p >= 14px/帧，含双层视差近景层）背风面存在较宽遮挡露底带，扩大轮廓护栏以防静止人物外轮廓误触发局部动作。
    const pad = (!hasWarp || sc !== 1) ? 2 : (warpDisp >= 7.0 ? 3 : warpDisp >= 2.5 ? 2 : 1);
    const ex0 = Math.max(0, x0 - pad - 1);
    const ey0 = Math.max(0, y0 - pad - 1);
    const ex1 = Math.min(width, x1 + pad + 1);
    const ey1 = Math.min(height, y1 + pad + 1);
    const solidExt = scratch.laEffTmp;
    solidExt.fill(0);
    for (let row = ey0; row < ey1; row++) {
      const rOff = row * width;
      for (let col = ex0; col < ex1; col++) {
        const idx = rOff + col;
        if (extMask[idx] !== 1) continue;
        let cnt = 0;
        for (let oy = -1; oy <= 1; oy++) {
          const ny = row + oy;
          if (ny < 0 || ny >= height) continue;
          const nr = ny * width;
          for (let ox = -1; ox <= 1; ox++) {
            const nx = col + ox;
            if (nx < 0 || nx >= width) continue;
            if (extMask[nr + nx] === 1) cnt++;
          }
        }
        if (cnt >= 4) solidExt[idx] = 1;
      }
    }
    let srcMask = solidExt;
    let dstMask = scratch.laEffExt;
    for (let step = 0; step < pad; step++) {
      dstMask.fill(0);
      for (let row = ey0; row < ey1; row++) {
        const rOff = row * width;
        for (let col = ex0; col < ex1; col++) {
          const idx = rOff + col;
          if (srcMask[idx] ||
              (col > ex0 && srcMask[idx - 1]) || (col + 1 < ex1 && srcMask[idx + 1]) ||
              (row > ey0 && srcMask[idx - width]) || (row + 1 < ey1 && srcMask[idx + width])) {
            dstMask[idx] = 1;
          }
        }
      }
      const nextDst = srcMask;
      srcMask = dstMask;
      dstMask = nextDst;
    }
    // 保留原始 extMask 中的 1px 切向镂空细缝（extMask === 2 水平缝 / 3 竖直缝），
    // 不对其做膨胀（保护附近人脸五官），直接将其自身像素归为外部背景以防高分未平滑原图在细缝处误判为人物动作。
    if (hasWarp) {
      for (let row = y0; row < y1; row++) {
        const rOff = row * width;
        for (let col = x0; col < x1; col++) {
          const idx = rOff + col;
          if (extMask[idx] >= 2 && !srcMask[idx]) {
            srcMask[idx] = 1;
          }
        }
      }
    }
    effExt = srcMask;
  }

  // 1) 在有效画幅内优先采样静止前景区域（pairStaticMask）估计镜头底噪 p75，
  // 防止画面首 1~3 帧尚未并入 effExt 的移动背景像素拉高 p75 而误关微型口型保护，同时完整感知全图重噪点。
  const histAbs = scratch.laHistAbs;
  histAbs.fill(0);
  let sampleCount = 0;
  let staticSamples = 0;
  for (let row = y0; row < y1; row += 2) {
    const rOff = row * width;
    for (let col = x0; col < x1; col += 2) {
      const idx = rOff + col;
      if (effExt && effExt[idx]) continue;
      if (pairStaticMask && !pairStaticMask[idx]) continue;
      const d = Math.abs(yB[idx] - yA[idx]);
      histAbs[d < 63 ? d : 63]++;
      sampleCount++;
      if (pairStaticMask) staticSamples++;
    }
  }
  if (pairStaticMask && staticSamples < 24) {
    histAbs.fill(0);
    sampleCount = 0;
    for (let row = y0; row < y1; row += 2) {
      const rOff = row * width;
      for (let col = x0; col < x1; col += 2) {
        const idx = rOff + col;
        if (effExt && effExt[idx]) continue;
        const d = Math.abs(yB[idx] - yA[idx]);
        histAbs[d < 63 ? d : 63]++;
        sampleCount++;
      }
    }
  }
  let p75 = 1;
  if (sampleCount > 16) {
    let acc = 0;
    const target = Math.floor(sampleCount * 0.75);
    for (let v = 0; v < 64; v++) {
      acc += histAbs[v];
      if (acc >= target) {
        p75 = v;
        break;
      }
    }
  }

  const signedThresh = Math.max(9, p75 * 2.4 + 6);
  const chromaThresh = Math.max(10, p75 * 2.2 + 7);
  const { laFlag: flag, laSign: signMap, laMag: magMap, laWarpBg: warpBg,
    laCandidates: candidates, laQueue: queue } = scratch;
  flag.fill(0, 0, pixels);
  signMap.fill(0, 0, pixels);
  if (hasWarp) warpBg.fill(0, 0, pixels);

  const hasDistBounds = Boolean(hasWarp && scratch && scratch.hasDistBounds);
  const distRowMinX = hasDistBounds ? scratch.distRowMinX : null;
  const distRowMaxX = hasDistBounds ? scratch.distRowMaxX : null;
  const distColMinY = hasDistBounds ? scratch.distColMinY : null;
  const distColMaxY = hasDistBounds ? scratch.distColMaxY : null;
  const gMinX = hasDistBounds ? scratch.distGlobMinX : x0;
  const gMaxX = hasDistBounds ? scratch.distGlobMaxX : x1 - 1;
  const gMinY = hasDistBounds ? scratch.distGlobMinY : y0;
  const gMaxY = hasDistBounds ? scratch.distGlobMaxY : y1 - 1;
  const horizDom = Math.abs(dx) >= Math.abs(dy);
  // 沿背景运动主轴判断源点/目标点是否仍处于独立静止主体轮廓内部（遮挡/露底仅沿运动主轴两侧边缘发生），
  // 既防止脸颊局部同色缺口误放过五官，又不让下巴/刘海等垂直于运动方向的轮廓误伤嘴巴或眼睛。
  const minSpanX = 5;
  const minSpanY = 5;
  const gMidX = (gMinX + gMaxX) * 0.5;
  const gMidY = (gMinY + gMaxY) * 0.5;
  const isInsideDistFg = (px, py) => {
    if (!hasDistBounds) return true;
    if (horizDom) {
      if (px <= gMinX || px >= gMaxX) return false;
      let rMin = width, rMax = -1;
      for (let yy = Math.max(y0, py - 4); yy <= Math.min(y1 - 1, py + 4); yy++) {
        if (distRowMinX[yy] < rMin) rMin = distRowMinX[yy];
        if (distRowMaxX[yy] > rMax) rMax = distRowMaxX[yy];
      }
      if (rMax - rMin >= minSpanX && rMin <= gMidX && rMax >= gMidX && (px <= rMin || px >= rMax)) return false;
      return true;
    }
    if (py <= gMinY || py >= gMaxY) return false;
    let cMin = height, cMax = -1;
    for (let xx = Math.max(x0, px - 4); xx <= Math.min(x1 - 1, px + 4); xx++) {
      if (distColMinY[xx] < cMin) cMin = distColMinY[xx];
      if (distColMaxY[xx] > cMax) cMax = distColMaxY[xx];
    }
    if (cMax - cMin >= minSpanY && cMin <= gMidY && cMax >= gMidY && (py <= cMin || py >= cMax)) return false;
    return true;
  };
  const isNearFgBorderLo = (px, py) => {
    if (!hasDistBounds) return false;
    if (horizDom) {
      if (px <= gMinX + 1 || px >= gMaxX - 1) return true;
      let rMin = width, rMax = -1;
      for (let yy = Math.max(y0, py - 1); yy <= Math.min(y1 - 1, py + 1); yy++) {
        if (distRowMinX[yy] < rMin) rMin = distRowMinX[yy];
        if (distRowMaxX[yy] > rMax) rMax = distRowMaxX[yy];
      }
      if (rMax - rMin >= minSpanX && rMin <= gMidX && rMax >= gMidX && (px <= rMin + 1 || px >= rMax - 1)) return true;
      return false;
    }
    if (py <= gMinY + 1 || py >= gMaxY - 1) return true;
    let cMin = height, cMax = -1;
    for (let xx = Math.max(x0, px - 1); xx <= Math.min(x1 - 1, px + 1); xx++) {
      if (distColMinY[xx] < cMin) cMin = distColMinY[xx];
      if (distColMaxY[xx] > cMax) cMax = distColMaxY[xx];
    }
    if (cMax - cMin >= minSpanY && cMin <= gMidY && cMax >= gMidY && (py <= cMin + 1 || py >= cMax - 1)) return true;
    return false;
  };

  let rawCandidates = 0;
  const gB = cur.grad;
  const hx0 = x0 >> 1, hx1 = x1 >> 1;
  const hy0 = y0 >> 1, hy1 = y1 >> 1;
  for (let row = ry0; row < ry1; row++) {
    const rOff = row * width;
    const cOff = (row >> 1) * hw;
    const syBack = hasWarp ? (sc === 1 ? row - dy : (row - cy) * sc + cy - dy) : row;
    const syFwd = hasWarp ? (sc === 1 ? row + dy : (row - cy) / sc + cy + dy) : row;
    const validBackY = syBack >= y0 && syBack <= maxY;
    const validFwdY = syFwd >= y0 && syFwd <= maxY;
    const cyBack = hasWarp ? clamp(syBack * 0.5, hy0, hy1 - 1.001) : 0;
    const cyFwd = hasWarp ? clamp(syFwd * 0.5, hy0, hy1 - 1.001) : 0;
    for (let col = rx0; col < rx1; col++) {
      const idx = rOff + col;
      if (effExt && effExt[idx]) continue;
      const sdy = yB[idx] - yA[idx];
      const ady = sdy < 0 ? -sdy : sdy;
      const cIdx = cOff + (col >> 1);
      const du = uB[cIdx] - uA[cIdx];
      const dv = vB[cIdx] - vA[cIdx];
      const dc = (Math.abs(du) + Math.abs(dv)) * 0.5;
      const amp = Math.max(ady, dc * 1.15);
      if (amp < signedThresh && dc < chromaThresh) continue;

      // 未平滑原图上的双向平移一致性与露底（Disocclusion）校验：
      // 1) 后向匹配（含亮度 Birchfield-Tomasi 亚像素包络及色度双线性对齐）：过滤普通背景平移与 0.5px 慢速平移混叠；
      // 2) 若源点为静止平坦皮肤，要求前向同样匹配，防止脸部闭眼被旁边皮肤误抵消；
      // 3) 前向露底匹配：背景从静止前景边缘滑出时，p-d 被前景遮挡但 p 原背景滑到了 p+d（且 p+d 本身在动），标记为 warpBg。
      if (hasWarp) {
        let backMatched = false;
        let backSrcFlatStatic = false;
        const chromaOnly = ady < signedThresh;
        if (validBackY) {
          const sxBack = sc === 1 ? col - dx : (col - cx) * sc + cx - dx;
          if (sxBack >= x0 && sxBack <= maxX) {
            if (chromaOnly) {
              const cxBack = clamp(sxBack * 0.5, hx0, hx1 - 1.001);
              const wu = sampleBilinear(uA, hw, cxBack, cyBack);
              const wv = sampleBilinear(vA, hw, cxBack, cyBack);
              const wdc = (Math.abs(uB[cIdx] - wu) + Math.abs(vB[cIdx] - wv)) * 0.5;
              backMatched = wdc <= 8 || wdc < dc * 0.65 || isSubpixel;
            } else {
              const wyBack = sampleBilinear(yA, width, sxBack, syBack);
              const wdyBack = Math.abs(yB[idx] - wyBack);
              const ysBackDiff = isSubpixel
                ? Math.abs(cur.ys[idx] - sampleBilinear(prev.ys, width, sxBack, syBack))
                : 999;
              backMatched = wdyBack <= 10 || wdyBack < ady * 0.55 ||
                (isSubpixel && (subpixelMatch(yA, sxBack, syBack, yB[idx]) || ysBackDiff <= 12));
            }
            if (backMatched) {
              const srcX = clamp(Math.round(sxBack), x0, x1 - 1);
              const srcY = clamp(Math.round(syBack), y0, y1 - 1);
              const srcIdx = srcY * width + srcX;
              // 仅当当前点紧贴主体轮廓外缘且后向源点落在主体外侧背景墙面时，按背景平移覆盖消除；
              // 位于人物脸部深处的闭眼/闭嘴始终保留严格静止皮肤保护。
              const outerBgCover = isNearFgBorderLo(col, row) && !isInsideDistFg(srcX, srcY);
              backSrcFlatStatic = !outerBgCover && Math.abs(yB[srcIdx] - yA[srcIdx]) <= 8;
              if (!backSrcFlatStatic) {
                warpBg[idx] = 1;
                continue;
              }
            }
          }
        }
        if (validFwdY) {
          const sxFwd = sc === 1 ? col + dx : (col - cx) / sc + cx + dx;
          if (sxFwd >= x0 && sxFwd <= maxX) {
            let fwdMatched = false;
            if (chromaOnly) {
              const cxFwd = clamp(sxFwd * 0.5, hx0, hx1 - 1.001);
              const wu = sampleBilinear(uB, hw, cxFwd, cyFwd);
              const wv = sampleBilinear(vB, hw, cxFwd, cyFwd);
              const wdc = (Math.abs(wu - uA[cIdx]) + Math.abs(wv - vA[cIdx])) * 0.5;
              fwdMatched = wdc <= 8 || wdc < dc * 0.65 || isSubpixel;
            } else {
              const wyFwd = sampleBilinear(yB, width, sxFwd, syFwd);
              const wdyFwd = Math.abs(wyFwd - yA[idx]);
              const ysFwdDiff = isSubpixel
                ? Math.abs(sampleBilinear(cur.ys, width, sxFwd, syFwd) - prev.ys[idx])
                : 999;
              fwdMatched = wdyFwd <= 12 || wdyFwd < ady * 0.55 ||
                (isSubpixel && (subpixelMatch(yB, sxFwd, syFwd, yA[idx]) || ysFwdDiff <= 12));
            }
            if (fwdMatched) {
              if (backMatched) {
                warpBg[idx] = 1;
                continue;
              }
              // 露底校验：原背景像素确实移动到 p+d，且 p+d 处发生了真实变化（排除静止皮肤睁眼帧，其原地差 <= 1）。
              const fwdX = clamp(Math.round(sxFwd), x0, x1 - 1);
              const fwdY = clamp(Math.round(syFwd), y0, y1 - 1);
              const fwdIdx = fwdY * width + fwdX;
              const outerBgDisocc = isNearFgBorderLo(col, row) && !isInsideDistFg(fwdX, fwdY);
                if (outerBgDisocc || Math.abs(yB[fwdIdx] - yA[fwdIdx]) > 2 || (effExt && effExt[fwdIdx])) {
                warpBg[idx] = 1;
                continue;
              }
            }
          }
        }
        // 1px 前景-背景抗锯齿混合边界：一侧紧邻静止前景、对侧紧邻未膨胀外部开放背景，
        // 且双帧亮度均落在两侧亮度单调夹逼区间内，说明变化由外部背景色变化引起而非前景自身动作。
        if (pairStaticMask && extMask && !pairStaticMask[idx]) {
          const checkMixedEdge = (sIdx, bIdx) => {
            const sa = yA[sIdx], ba = yA[bIdx];
            const sb = yB[sIdx], bb = yB[bIdx];
            const loA = sa < ba ? sa : ba, hiA = sa > ba ? sa : ba;
            const loB = sb < bb ? sb : bb, hiB = sb > bb ? sb : bb;
            return yA[idx] >= loA - 12 && yA[idx] <= hiA + 12 &&
              yB[idx] >= loB - 12 && yB[idx] <= hiB + 12;
          };
          const mixedH = col > x0 && col + 1 < x1 && (
            (pairStaticMask[idx - 1] && extMask[idx + 1] && checkMixedEdge(idx - 1, idx + 1)) ||
            (extMask[idx - 1] && pairStaticMask[idx + 1] && checkMixedEdge(idx + 1, idx - 1))
          );
          const mixedV = row > y0 && row + 1 < y1 && (
            (pairStaticMask[idx - width] && extMask[idx + width] && checkMixedEdge(idx - width, idx + width)) ||
            (extMask[idx - width] && pairStaticMask[idx + width] && checkMixedEdge(idx + width, idx - width))
          );
          if (mixedH || mixedV) {
            warpBg[idx] = 1;
            continue;
          }
        }
        // 双层视差近景/远景第二背景层双向平移匹配消除（与主层对称支持双向匹配与外轮廓背景覆盖/露底）
        if (hasWarp2) {
          let w2BackOk = false;
          let w2Matched = false;
          const sy2B = row - dy2;
          const sx2B = col - dx2;
          if (sy2B >= y0 && sy2B <= maxY && sx2B >= x0 && sx2B <= maxX) {
            if (chromaOnly) {
              const cx2 = clamp(sx2B * 0.5, hx0, hx1 - 1.001);
              const cy2 = clamp(sy2B * 0.5, hy0, hy1 - 1.001);
              const wdc = (Math.abs(uB[cIdx] - sampleBilinear(uA, hw, cx2, cy2)) +
                Math.abs(vB[cIdx] - sampleBilinear(vA, hw, cx2, cy2))) * 0.5;
              w2BackOk = wdc <= 8 || wdc < dc * 0.65 || isSubpixel2;
            } else {
              const wdy = Math.abs(yB[idx] - sampleBilinear(yA, width, sx2B, sy2B));
              w2BackOk = wdy <= 10 || wdy < ady * 0.55 || (isSubpixel2 && subpixelMatch(yA, sx2B, sy2B, yB[idx]));
            }
            if (w2BackOk) {
              const srcX2 = clamp(Math.round(sx2B), x0, x1 - 1);
              const srcY2 = clamp(Math.round(sy2B), y0, y1 - 1);
              const srcIdx = srcY2 * width + srcX2;
              const outerBg2 = isNearFgBorderLo(col, row) && !isInsideDistFg(srcX2, srcY2);
              if (outerBg2 || Math.abs(yB[srcIdx] - yA[srcIdx]) > 8 || (effExt && effExt[srcIdx])) {
                w2Matched = true;
              }
            }
          }
          if (!w2Matched) {
            const sy2F = row + dy2;
            const sx2F = col + dx2;
            if (sy2F >= y0 && sy2F <= maxY && sx2F >= x0 && sx2F <= maxX) {
              let fOk = false;
              if (chromaOnly) {
                const cx2 = clamp(sx2F * 0.5, hx0, hx1 - 1.001);
                const cy2 = clamp(sy2F * 0.5, hy0, hy1 - 1.001);
                const wdc = (Math.abs(sampleBilinear(uB, hw, cx2, cy2) - uA[cIdx]) +
                  Math.abs(sampleBilinear(vB, hw, cx2, cy2) - vA[cIdx])) * 0.5;
                fOk = wdc <= 8 || wdc < dc * 0.65 || isSubpixel2;
              } else {
                const wdy = Math.abs(sampleBilinear(yB, width, sx2F, sy2F) - yA[idx]);
                fOk = wdy <= 12 || wdy < ady * 0.55 || (isSubpixel2 && subpixelMatch(yB, sx2F, sy2F, yA[idx]));
              }
              if (fOk) {
                if (w2BackOk) {
                  w2Matched = true;
                } else {
                  const fwdX2 = clamp(Math.round(sx2F), x0, x1 - 1);
                  const fwdY2 = clamp(Math.round(sy2F), y0, y1 - 1);
                  const fwdIdx = fwdY2 * width + fwdX2;
                  const outerBg2F = isNearFgBorderLo(col, row) && !isInsideDistFg(fwdX2, fwdY2);
                  if (outerBg2F || Math.abs(yB[fwdIdx] - yA[fwdIdx]) > 2 || (effExt && effExt[fwdIdx])) {
                    w2Matched = true;
                  }
                }
              }
            }
          }
          if (w2Matched) {
            warpBg[idx] = 1;
            continue;
          }
        }
      }

      signMap[idx] = sdy !== 0 ? (sdy > 0 ? 1 : -1) : (du + dv >= 0 ? 1 : -1);
      magMap[idx] = amp > 255 ? 255 : amp;
      candidates[rawCandidates++] = idx;
    }
  }

  if (rawCandidates < 2) {
    return { noiseP75: p75, maxCluster: 0, clusterCount: 0, totalPixels: 0, peakDiff: 0, energy: 0 };
  }

  // 剔除紧邻已确认背景平移像素（warpBg）1 像素内、位于前景轮廓外缘的半像素抗锯齿混合带（不触及人脸内部五官）；
  // 在推镜头缩放（sc < 1）下，同时剔除紧贴静止前景径向外侧 1px 的背景钻出露底细带（宽度仅 1px，不影响脸部内部五官）。
  if (hasWarp) {
    const fastPan = sc === 1 && warpDisp >= 7.0;
    for (let i = 0; i < rawCandidates; i++) {
      const idx = candidates[i];
      const col = idx % width;
      const rOff = idx - col;
      const row = rOff / width;
      const touchesWarpBg =
        (col > x0 && warpBg[idx - 1]) || (col + 1 < x1 && warpBg[idx + 1]) ||
        (row > y0 && warpBg[idx - width]) || (row + 1 < y1 && warpBg[idx + width]) ||
        (fastPan && effExt && (
          (col > x0 && effExt[idx - 1]) || (col + 1 < x1 && effExt[idx + 1]) ||
          (row > y0 && effExt[idx - width]) || (row + 1 < y1 && effExt[idx + width])
        ));
      if (touchesWarpBg && (gA[idx] >= 18 || gB[idx] >= 18 || fastPan)) {
        signMap[idx] = 0;
        continue;
      }
      if (sc < 1 && (gA[idx] >= 18 || gB[idx] >= 18)) {
        const stepX = col > cx ? -1 : col < cx ? 1 : 0;
        const stepY = row > cy ? -1 : row < cy ? 1 : 0;
        const outX = col - stepX;
        const inX = col + stepX;
        const radialXDisocc = stepX !== 0 && inX >= x0 && inX < x1 && outX >= x0 && outX < x1 &&
          Math.abs(yB[rOff + inX] - yA[rOff + inX]) <= 6 && !signMap[rOff + outX];
        const outY = row - stepY;
        const inY = row + stepY;
        const radialYDisocc = stepY !== 0 && inY >= y0 && inY < y1 && outY >= y0 && outY < y1 &&
          Math.abs(yB[inY * width + col] - yA[inY * width + col]) <= 6 && !signMap[outY * width + col];
        if (radialXDisocc || radialYDisocc) signMap[idx] = 0;
      }
    }
  }

  // 2) 仅保留与至少一个 4-邻域同符号显著变化相邻的像素，大幅抑制孤立单像素噪声。
  const activeCount = connectedCandidates(candidates, rawCandidates, signMap, flag, width, pixels);

  if (activeCount < 2) {
    return {
      noiseP75: p75,
      maxCluster: 0,
      clusterCount: 0,
      totalPixels: 0,
      peakDiff: 0,
      energy: 0
    };
  }

  // 3) 8-连通团块统计（兼顾单个口型团块与双眼多团块联合证据）。
  let maxCluster = 0;
  let clusterCount = 0;
  let totalPixels = 0;
  let peakDiff = 0;
  let energy = 0;

  // 动背景主体复核模式下，对小团块（<= 10 像素）校验其是否确实处于静止主体内部：
  // 1) 至少 3 个正交方向被双帧静止强轮廓（staticEdgeMask）包裹；或
  // 2) 质心周围四个正交方向紧邻均为静止前景皮肤/躯干（pairStaticMask），防止背景亮块贴脸降低脸颊边缘梯度时误伤口型，
  //    同时排除飘在人物外围移动背景带中的离散雪花与粒子。
  const checkEnclosedBySubject = (cxPt, cyPt) => {
    if (!staticEdgeMask) return true;
    const rxMax = Math.max(20, Math.round((x1 - x0) * 0.45));
    const ryMax = Math.max(16, Math.round((y1 - y0) * 0.45));
    let dirs = 0;
    let hitL = false, hitR = false, hitT = false, hitB = false;
    for (let d = 1; d <= rxMax; d++) {
      const nx = cxPt - d;
      if (nx < x0) break;
      if (staticEdgeMask[cyPt * width + nx]) { dirs++; hitL = true; break; }
    }
    for (let d = 1; d <= rxMax; d++) {
      const nx = cxPt + d;
      if (nx >= x1) break;
      if (staticEdgeMask[cyPt * width + nx]) { dirs++; hitR = true; break; }
    }
    for (let d = 1; d <= ryMax; d++) {
      const ny = cyPt - d;
      if (ny < y0) break;
      if (staticEdgeMask[ny * width + cxPt]) { dirs++; hitT = true; break; }
    }
    for (let d = 1; d <= ryMax; d++) {
      const ny = cyPt + d;
      if (ny >= y1) break;
      if (staticEdgeMask[ny * width + cxPt]) { dirs++; hitB = true; break; }
    }
    if (dirs >= 3) return true;
    // 仅当沿至少一条对向轴（左+右 或 上+下）被轮廓线夹紧时才启用静态皮肤辅助包裹，防止人物肩臂凹角外侧背景中的雪花被误放行。
    if (dirs >= 2 && ((hitL && hitR) || (hitT && hitB)) && pairStaticMask) {
      let staticSides = 0;
      const probeSide = (sx, sy) => {
        for (let step = 2; step <= 6; step++) {
          const px = cxPt + sx * step;
          const py = cyPt + sy * step;
          if (px < x0 || px >= x1 || py < y0 || py >= y1) return false;
          const pIdx = py * width + px;
          if (effExt && effExt[pIdx]) return false;
          if (pairStaticMask[pIdx]) return true;
        }
        return false;
      };
      if (probeSide(-1, 0)) staticSides++;
      if (probeSide(1, 0)) staticSides++;
      if (probeSide(0, -1)) staticSides++;
      if (probeSide(0, 1)) staticSides++;
      if (staticSides >= 3) return true;
    }
    return false;
  };

  for (let i = 0; i < activeCount; i++) {
    const start = candidates[i];
    if (!flag[start]) continue;
    let head = 0, tail = 0;
    let cPeak = 0;
    let cEnergy = 0;
    let sumX = 0, sumY = 0;
    flag[start] = 0;
    queue[tail++] = start;

    while (head < tail) {
      const idx = queue[head++];
      const m = magMap[idx];
      if (m > cPeak) cPeak = m;
      cEnergy += m;
      const x = idx % width;
      const y = (idx - x) / width;
      sumX += x;
      sumY += y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < y0 || ny >= y1) continue;
        const nRow = ny * width;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < x0 || nx >= x1) continue;
          const nb = nRow + nx;
          if (flag[nb]) {
            flag[nb] = 0;
            queue[tail++] = nb;
          }
        }
      }
    }

    if (tail >= 2 && cPeak >= signedThresh + 3) {
      const cxPt = Math.round(sumX / tail);
      const cyPt = Math.round(sumY / tail);
      // 小团块（<= 12 像素，可能是五官微动、也可能是背景飘雪或外缘抗锯齿）要求位于静止主体轮廓内部（>=3 方向包裹）；
      // 大团块（> 12 像素，如挥臂/转头等显著肢体动作）直接视为真实主体动作，防止外伸肢体被漏判。
      if (tail <= 12 && !checkEnclosedBySubject(cxPt, cyPt)) continue;
      clusterCount++;
      totalPixels += tail;
      energy += cEnergy;
      if (tail > maxCluster) maxCluster = tail;
      if (cPeak > peakDiff) peakDiff = cPeak;
    }
  }


  // 若全图无背景遮罩且噪声本身覆盖面极广（> 18% 画面全在抖动），视为全图重噪声而非局部微小动作。
  const activeArea = Math.max(1, (x1 - x0) * (y1 - y0));
  if (!extMask && p75 >= 4 && totalPixels > activeArea * 0.18 && clusterCount > 24) {
    return { noiseP75: p75, maxCluster: 0, clusterCount: 0, totalPixels: 0, peakDiff: 0, energy: 0 };
  }

  return {
    noiseP75: p75,
    maxCluster,
    clusterCount,
    totalPixels,
    peakDiff,
    energy,
    effExt
  };
}

function hasSignificantLocalAction(action, profile) {
  if (!action || action.totalPixels < 2) return false;
  const anime = profile === "anime";
  // 全图均匀重噪点散布大量离散小团块时，不将其误判为人物局部动作。
  if (action.noiseP75 >= 3 && action.clusterCount > 10 && action.maxCluster < 14) return false;
  const noisy = action.noiseP75 >= 3;
  const snrPeak = noisy
    ? Math.max(24, action.noiseP75 * 4.4 + 12)
    : Math.max(15, action.noiseP75 * 3.5 + 8);
  // 常规单团块动作（受噪底信噪比约束，保护干净画面微动并抑制全图压缩噪声）。
  const strongSingle = action.maxCluster >= (noisy ? 5 : (anime ? 4 : 3)) &&
    action.peakDiff >= snrPeak && action.totalPixels >= (noisy ? 5 : 3);
  const sharpMicro = !noisy && action.maxCluster >= 3 && action.peakDiff >= Math.max(24, snrPeak + 4);
  // 静止主体内部的高对比度微型五官动作（如 320x180 下的 8x3px 小口型、单眼眨眼，在 160x90 下仅 2~4 像素但峰值极高）；
  // 即便首几帧背景未完全并入 effExt 导致 p75 偏高（3~4），超高信噪比（peak >= 10*p75+16 且 >= 48）仍稳定保留微型口型。
  const ultraSharpMicro = action.maxCluster >= 2 &&
    action.peakDiff >= (noisy ? Math.max(48, action.noiseP75 * 10 + 16) : Math.max(34, snrPeak + 12)) &&
    action.energy >= 60 && action.clusterCount <= 8;
  // 双眼眨眼等多团块联合证据。
  const multiRegion = !noisy && action.clusterCount >= 2 && action.totalPixels >= 4 &&
    action.peakDiff >= Math.max(22, snrPeak + 2) && action.clusterCount <= 10;
  return strongSingle || sharpMicro || ultraSharpMicro || multiRegion;
}

function localActionStrength(action) {
  if (!action || action.totalPixels < 2) return 0;
  const peakNorm = Math.min(1, action.peakDiff / 120);
  const areaNorm = Math.min(1, action.totalPixels / 28);
  return 0.02 + 0.14 * (0.55 * peakNorm + 0.45 * areaNorm);
}

/**
 * 双尺度高分辨率局部动作复核（2x/3x 未平滑原图 ROI）：
 * 仅在低分分析即将判定静止或背景运动重复帧时，对候选主体包围盒运行高分双向运动一致性 + 8-连通高信噪比团块复核，
 * 保护中远景 960p/1080p 人物眨眼、微小张闭嘴和一拍二/三局部换姿势，同时维持全图低分分析的高速度。
 */
function measureHiResLocalAction(hiA, hiB, loW, loH, hiScale, loRect, loFgRect, loEffExt, warpInfo, loPairStatic, loStaticEdge, scratch) {
  if (!hiA || !hiB || hiScale <= 1) return null;
  const hiW = loW * hiScale;
  const hiH = loH * hiScale;
  const ax0 = loRect.x0 * hiScale;
  const ay0 = loRect.y0 * hiScale;
  const ax1 = loRect.x1 * hiScale;
  const ay1 = loRect.y1 * hiScale;
  const hasWarp = Boolean(warpInfo);
  const dxHi = hasWarp ? warpInfo.dx * hiScale : 0;
  const dyHi = hasWarp ? warpInfo.dy * hiScale : 0;
  const sc = hasWarp ? warpInfo.scale : 1;
  const hasWarp2 = Boolean(hasWarp && warpInfo.hasWarp2);
  const dx2Hi = hasWarp2 ? warpInfo.dx2 * hiScale : 0;
  const dy2Hi = hasWarp2 ? warpInfo.dy2 * hiScale : 0;
  const cx = (ax0 + ax1 - 1) * 0.5;
  const cy = (ay0 + ay1 - 1) * 0.5;
  const maxX = ax1 - 1.001;
  const maxY = ay1 - 1.001;
  const isSubpixel = hasWarp && (sc !== 1 || dxHi !== Math.floor(dxHi) || dyHi !== Math.floor(dyHi));

  const maxPosDxHi = hasWarp2 ? Math.max(dxHi, dx2Hi) : dxHi;
  const minNegDxHi = hasWarp2 ? Math.min(dxHi, dx2Hi) : dxHi;
  const maxPosDyHi = hasWarp2 ? Math.max(dyHi, dy2Hi) : dyHi;
  const minNegDyHi = hasWarp2 ? Math.min(dyHi, dy2Hi) : dyHi;
  const inLeft = hasWarp && maxPosDxHi > 0 ? Math.min(20, Math.ceil(maxPosDxHi) + hiScale) : 0;
  const inRight = hasWarp && minNegDxHi < 0 ? Math.min(20, Math.ceil(-minNegDxHi) + hiScale) : 0;
  const inTop = hasWarp && maxPosDyHi > 0 ? Math.min(20, Math.ceil(maxPosDyHi) + hiScale) : 0;
  const inBot = hasWarp && minNegDyHi < 0 ? Math.min(20, Math.ceil(-minNegDyHi) + hiScale) : 0;

  const rx0 = Math.max(ax0 + inLeft, loFgRect.x0 * hiScale);
  const ry0 = Math.max(ay0 + inTop, loFgRect.y0 * hiScale);
  const rx1 = Math.min(ax1 - inRight, loFgRect.x1 * hiScale);
  const ry1 = Math.min(ay1 - inBot, loFgRect.y1 * hiScale);
  const roiW = rx1 - rx0;
  const roiH = ry1 - ry0;
  if (roiW < 4 || roiH < 4) return null;
  if (Buffer.compare(hiA, hiB) === 0) {
    return { noiseP75: 0, maxCluster: 0, clusterCount: 0, totalPixels: 0, peakDiff: 0, energy: 0 };
  }

  const isExtAt = (hx, hy) => {
    if (!loEffExt) return false;
    const lx = (hx / hiScale) | 0;
    const ly = (hy / hiScale) | 0;
    return loEffExt[ly * loW + lx] !== 0;
  };

  // 1) 在 ROI 内优先采样静止前景区域（loPairStatic）的中位数 p50 作为镜头底噪估计，
  // 既免疫局部慢变天空/轮廓边缘污染（保护 960p 一拍二挥手），又能准确感知全图颗粒噪点（抑制 noise=5/10/15 误触发）。
  const histAbs = scratch.laHistAbs;
  const loX = scratch.hiToLowX;
  histAbs.fill(0);
  let sampleCount = 0;
  let staticSamples = 0;
  let quickMax = 0;
  const stepS = roiW * roiH > 16000 ? 2 : 1;
  for (let row = ry0; row < ry1; row += stepS) {
    const rOff = row * hiW;
    const ly = (row / hiScale) | 0;
    const lRow = ly * loW;
    for (let col = rx0; col < rx1; col += stepS) {
      const lIdx = lRow + loX[col];
      if (loEffExt && loEffExt[lIdx]) continue;
      const idx = rOff + col;
      const d = Math.abs(hiB[idx] - hiA[idx]);
      if (d > quickMax) quickMax = d;
      if (!loPairStatic || loPairStatic[lIdx]) {
        histAbs[d < 63 ? d : 63]++;
        sampleCount++;
        if (loPairStatic) staticSamples++;
      }
    }
  }
  if (loPairStatic && staticSamples < 24) {
    histAbs.fill(0);
    sampleCount = 0;
    for (let row = ry0; row < ry1; row += stepS) {
      const rOff = row * hiW;
      const lRow = ((row / hiScale) | 0) * loW;
      for (let col = rx0; col < rx1; col += stepS) {
        if (loEffExt && loEffExt[lRow + loX[col]]) continue;
        const idx = rOff + col;
        const d = Math.abs(hiB[idx] - hiA[idx]);
        histAbs[d < 63 ? d : 63]++;
        sampleCount++;
      }
    }
  }
  // 步长 2 的直方图只覆盖四分之一像素。仅在准备早退时补查其余位置，不改变底噪分布。
  if (quickMax < 11 && stepS === 2) {
    checkRows: for (let row = ry0; row < ry1; row++) {
      const sampledRow = (row - ry0) % 2 === 0;
      const end = row * hiW + rx1;
      for (let i = row * hiW + rx0 + (sampledRow ? 1 : 0); i < end; i += sampledRow ? 2 : 1) {
        if (Math.abs(hiB[i] - hiA[i]) >= 11) {
          quickMax = 11;
          break checkRows;
        }
      }
    }
  }
  if (quickMax < 11) {
    return { noiseP75: 0, maxCluster: 0, clusterCount: 0, totalPixels: 0, peakDiff: 0, energy: 0 };
  }
  let p75 = 1;
  if (sampleCount > 16) {
    let acc = 0;
    const target = Math.floor(sampleCount * 0.65);
    for (let v = 0; v < 64; v++) {
      acc += histAbs[v];
      if (acc >= target) { p75 = v; break; }
    }
  }
  const signedThresh = hasWarp
    ? (p75 >= 3 ? Math.max(20, p75 * 3.0 + 12) : Math.max(18, p75 * 2.8 + 10))
    : (p75 >= 3 ? Math.max(13, p75 * 2.8 + 8) : Math.max(11, p75 * 2.5 + 7));
  if (quickMax < signedThresh && stepS === 1) {
    return { noiseP75: p75, maxCluster: 0, clusterCount: 0, totalPixels: 0, peakDiff: 0, energy: 0 };
  }

  // 仅在存在亚像素偏移或慢速背景平移（< 1.5 低分像素/帧）时沿运动主轴做 ±0.5px 包络匹配，
  // 吸收低分运动矢量放大后的量化定位误差，同时避免对中高速整数平移（如 960p bg=12）过度放宽而吞掉红嘴边缘。
  const useAxisEnvelope = isSubpixel || (hasWarp && Math.hypot(warpInfo.dx, warpInfo.dy) < 1.5);
  const hasDx = Math.abs(dxHi) >= 0.25 || sc !== 1;
  const hasDy = Math.abs(dyHi) >= 0.25 || sc !== 1;
  const subpixelMatchHi = (plane, sx, sy, targetVal) => {
    const x0i = clamp(Math.floor(sx - (hasDx ? 0.5 : 0)), ax0, ax1 - 1);
    const x1i = clamp(Math.ceil(sx + (hasDx ? 0.5 : 0)), ax0, ax1 - 1);
    const y0i = clamp(Math.floor(sy - (hasDy ? 0.5 : 0)), ay0, ay1 - 1);
    const y1i = clamp(Math.ceil(sy + (hasDy ? 0.5 : 0)), ay0, ay1 - 1);
    let lo = 255, hi = 0;
    for (let yy = y0i; yy <= y1i; yy++) {
      const rOff = yy * hiW;
      for (let xx = x0i; xx <= x1i; xx++) {
        const v = plane[rOff + xx];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    return targetVal >= lo - 7 && targetVal <= hi + 7;
  };

  const roiPixels = roiW * roiH;
  const { laFlag: flag, laSign: signMap, laMag: magMap, laWarpBg: warpBg,
    laCandidates: candidates, laQueue: queue } = scratch;
  signMap.fill(0, 0, roiPixels);
  flag.fill(0, 0, roiPixels);
  if (hasWarp) warpBg.fill(0, 0, roiPixels);

  const dispHi = hasWarp ? Math.hypot(dxHi, dyHi) + Math.abs(sc - 1) * Math.max(hiW, hiH) * 0.45 : 0;
  const hasDistBounds = Boolean(hasWarp && scratch && scratch.hasDistBounds);
  const distRowMinX = hasDistBounds ? scratch.distRowMinX : null;
  const distRowMaxX = hasDistBounds ? scratch.distRowMaxX : null;
  const distColMinY = hasDistBounds ? scratch.distColMinY : null;
  const distColMaxY = hasDistBounds ? scratch.distColMaxY : null;
  const gMinXHi = hasDistBounds ? scratch.distGlobMinX * hiScale + 1 : ax0;
  const gMaxXHi = hasDistBounds ? (scratch.distGlobMaxX + 1) * hiScale - 1 : ax1;
  const gMinYHi = hasDistBounds ? scratch.distGlobMinY * hiScale + 1 : ay0;
  const gMaxYHi = hasDistBounds ? (scratch.distGlobMaxY + 1) * hiScale - 1 : ay1;
  const horizDomHi = Math.abs(dxHi) >= Math.abs(dyHi);
  const minSpanXHi = 5;
  const minSpanYHi = 5;
  const gMidXLo = hasDistBounds ? (scratch.distGlobMinX + scratch.distGlobMaxX) * 0.5 : 0;
  const gMidYLo = hasDistBounds ? (scratch.distGlobMinY + scratch.distGlobMaxY) * 0.5 : 0;
  const isInsideDistFgHi = (pxHi, pyHi) => {
    if (!hasDistBounds) return true;
    const lx0 = (pxHi / hiScale) | 0;
    const ly0 = (pyHi / hiScale) | 0;
    if (horizDomHi) {
      if (pxHi <= gMinXHi || pxHi >= gMaxXHi) return false;
      let rMin = loW, rMax = -1;
      for (let yy = Math.max(loRect.y0, ly0 - 1); yy <= Math.min(loRect.y1 - 1, ly0 + 1); yy++) {
        if (distRowMinX[yy] < rMin) rMin = distRowMinX[yy];
        if (distRowMaxX[yy] > rMax) rMax = distRowMaxX[yy];
      }
      if (rMax - rMin < minSpanXHi || rMin > gMidXLo || rMax < gMidXLo) {
        for (let yy = Math.max(loRect.y0, ly0 - 4); yy <= Math.min(loRect.y1 - 1, ly0 + 4); yy++) {
          if (distRowMinX[yy] < rMin) rMin = distRowMinX[yy];
          if (distRowMaxX[yy] > rMax) rMax = distRowMaxX[yy];
        }
      }
      if (rMax - rMin >= minSpanXHi && rMin <= gMidXLo && rMax >= gMidXLo &&
          (pxHi <= rMin * hiScale + 1 || pxHi >= (rMax + 1) * hiScale - 1)) return false;
      return true;
    }
    if (pyHi <= gMinYHi || pyHi >= gMaxYHi) return false;
    let cMin = loH, cMax = -1;
    for (let xx = Math.max(loRect.x0, lx0 - 1); xx <= Math.min(loRect.x1 - 1, lx0 + 1); xx++) {
      if (distColMinY[xx] < cMin) cMin = distColMinY[xx];
      if (distColMaxY[xx] > cMax) cMax = distColMaxY[xx];
    }
    if (cMax - cMin < minSpanYHi || cMin > gMidYLo || cMax < gMidYLo) {
      for (let xx = Math.max(loRect.x0, lx0 - 4); xx <= Math.min(loRect.x1 - 1, lx0 + 4); xx++) {
        if (distColMinY[xx] < cMin) cMin = distColMinY[xx];
        if (distColMaxY[xx] > cMax) cMax = distColMaxY[xx];
      }
    }
    if (cMax - cMin >= minSpanYHi && cMin <= gMidYLo && cMax >= gMidYLo &&
        (pyHi <= cMin * hiScale + 1 || pyHi >= (cMax + 1) * hiScale - 1)) return false;
    return true;
  };
  const isNearFgBorderHi = (pxHi, pyHi) => {
    if (!hasDistBounds) return false;
    const margin = hiScale * 2;
    const lx0 = (pxHi / hiScale) | 0;
    const ly0 = (pyHi / hiScale) | 0;
    if (horizDomHi) {
      if (pxHi < scratch.distGlobMinX * hiScale + margin || pxHi >= (scratch.distGlobMaxX + 1) * hiScale - margin) {
        return true;
      }
      let rMin = loW, rMax = -1;
      for (let yy = Math.max(loRect.y0, ly0 - 1); yy <= Math.min(loRect.y1 - 1, ly0 + 1); yy++) {
        if (distRowMinX[yy] < rMin) rMin = distRowMinX[yy];
        if (distRowMaxX[yy] > rMax) rMax = distRowMaxX[yy];
      }
      if (rMax - rMin >= minSpanXHi && rMin <= gMidXLo && rMax >= gMidXLo &&
          (pxHi < rMin * hiScale + margin || pxHi >= (rMax + 1) * hiScale - margin)) return true;
      return false;
    }
    if (pyHi < scratch.distGlobMinY * hiScale + margin || pyHi >= (scratch.distGlobMaxY + 1) * hiScale - margin) {
      return true;
    }
    let cMin = loH, cMax = -1;
    for (let xx = Math.max(loRect.x0, lx0 - 1); xx <= Math.min(loRect.x1 - 1, lx0 + 1); xx++) {
      if (distColMinY[xx] < cMin) cMin = distColMinY[xx];
      if (distColMaxY[xx] > cMax) cMax = distColMaxY[xx];
    }
    if (cMax - cMin >= minSpanYHi && cMin <= gMidYLo && cMax >= gMidYLo &&
        (pyHi < cMin * hiScale + margin || pyHi >= (cMax + 1) * hiScale - margin)) return true;
    return false;
  };
  let rawCandidates = 0;

  for (let ly = 0; ly < roiH; ly++) {
    const row = ry0 + ly;
    const rOff = row * hiW;
    const loRowOff = ((row / hiScale) | 0) * loW;
    const roiRow = ly * roiW;
    const syBack = hasWarp ? (sc === 1 ? row - dyHi : (row - cy) * sc + cy - dyHi) : row;
    const syFwd = hasWarp ? (sc === 1 ? row + dyHi : (row - cy) / sc + cy + dyHi) : row;
    const validBackY = syBack >= ay0 && syBack <= maxY;
    const validFwdY = syFwd >= ay0 && syFwd <= maxY;

    for (let lx = 0; lx < roiW; lx++) {
      const col = rx0 + lx;
      const idx = rOff + col;
      const sdy = hiB[idx] - hiA[idx];
      const ady = Math.abs(sdy);
      if (ady < signedThresh || (loEffExt && loEffExt[loRowOff + loX[col]])) continue;

      const rIdx = roiRow + lx;
      if (hasWarp) {
        let backMatched = false;
        if (validBackY) {
          const sxBack = sc === 1 ? col - dxHi : (col - cx) * sc + cx - dxHi;
          if (sxBack >= ax0 && sxBack <= maxX) {
            const srcX = clamp(Math.round(sxBack), ax0, ax1 - 1);
            const srcY = clamp(Math.round(syBack), ay0, ay1 - 1);
            const srcOutsideFg = isNearFgBorderHi(col, row) && !isInsideDistFgHi(srcX, srcY);
            const wyBack = sampleBilinear(hiA, hiW, sxBack, syBack);
            const wdyBack = Math.abs(hiB[idx] - wyBack);
            backMatched = wdyBack <= 12 || wdyBack < ady * 0.55 ||
              ((useAxisEnvelope || srcOutsideFg) && subpixelMatchHi(hiA, sxBack, syBack, hiB[idx]));
            if (backMatched) {
              const srcIdx = srcY * hiW + srcX;
              if (srcOutsideFg || Math.abs(hiB[srcIdx] - hiA[srcIdx]) > 8) {
                warpBg[rIdx] = 1;
                continue;
              }
            }
          }
        }
        if (validFwdY) {
          const sxFwd = sc === 1 ? col + dxHi : (col - cx) / sc + cx + dxHi;
          if (sxFwd >= ax0 && sxFwd <= maxX) {
            const fwdX = clamp(Math.round(sxFwd), ax0, ax1 - 1);
            const fwdY = clamp(Math.round(syFwd), ay0, ay1 - 1);
            const fwdOutsideFg = isNearFgBorderHi(col, row) && !isInsideDistFgHi(fwdX, fwdY);
            const wyFwd = sampleBilinear(hiB, hiW, sxFwd, syFwd);
            const wdyFwd = Math.abs(wyFwd - hiA[idx]);
            const fwdMatched = wdyFwd <= 13 || wdyFwd < ady * 0.55 ||
              ((useAxisEnvelope || fwdOutsideFg) && subpixelMatchHi(hiB, sxFwd, syFwd, hiA[idx]));
            if (fwdMatched) {
              if (backMatched) {
                warpBg[rIdx] = 1;
                continue;
              }
              const fwdIdx = fwdY * hiW + fwdX;
              if (fwdOutsideFg || Math.abs(hiB[fwdIdx] - hiA[fwdIdx]) > 3 || isExtAt(fwdX, fwdY)) {
                warpBg[rIdx] = 1;
                continue;
              }
            }
          }
        }
        if (hasWarp2) {
          let w2BackOk = false;
          let w2Ok = false;
          const sx2B = col - dx2Hi, sy2B = row - dy2Hi;
          if (sx2B >= ax0 && sx2B <= maxX && sy2B >= ay0 && sy2B <= maxY) {
            const srcX2 = clamp(Math.round(sx2B), ax0, ax1 - 1);
            const srcY2 = clamp(Math.round(sy2B), ay0, ay1 - 1);
            const srcOut2 = isNearFgBorderHi(col, row) && !isInsideDistFgHi(srcX2, srcY2);
            const wdy = Math.abs(hiB[idx] - sampleBilinear(hiA, hiW, sx2B, sy2B));
            w2BackOk = wdy <= 12 || wdy < ady * 0.55 || ((useAxisEnvelope || srcOut2 || hasWarp2) && subpixelMatchHi(hiA, sx2B, sy2B, hiB[idx]));
            if (w2BackOk) {
              const srcIdx = srcY2 * hiW + srcX2;
              if (srcOut2 || Math.abs(hiB[srcIdx] - hiA[srcIdx]) > 8 || isExtAt(srcX2, srcY2)) w2Ok = true;
            }
          }
          if (!w2Ok) {
            const sx2F = col + dx2Hi, sy2F = row + dy2Hi;
            if (sx2F >= ax0 && sx2F <= maxX && sy2F >= ay0 && sy2F <= maxY) {
              const fwdX2 = clamp(Math.round(sx2F), ax0, ax1 - 1);
              const fwdY2 = clamp(Math.round(sy2F), ay0, ay1 - 1);
              const fwdOut2 = isNearFgBorderHi(col, row) && !isInsideDistFgHi(fwdX2, fwdY2);
              const wdy = Math.abs(sampleBilinear(hiB, hiW, sx2F, sy2F) - hiA[idx]);
              const fOk = wdy <= 13 || wdy < ady * 0.55 || ((useAxisEnvelope || fwdOut2 || hasWarp2) && subpixelMatchHi(hiB, sx2F, sy2F, hiA[idx]));
              if (fOk) {
                if (w2BackOk) {
                  w2Ok = true;
                } else {
                  const fwdIdx = fwdY2 * hiW + fwdX2;
                  if (fwdOut2 || Math.abs(hiB[fwdIdx] - hiA[fwdIdx]) > 3 || isExtAt(fwdX2, fwdY2)) w2Ok = true;
                }
              }
            }
          }
          if (w2Ok) {
            warpBg[rIdx] = 1;
            continue;
          }
        }
      }

      signMap[rIdx] = sdy > 0 ? 1 : -1;
      magMap[rIdx] = ady;
      candidates[rawCandidates++] = rIdx;
    }
  }

  if (rawCandidates < 3) {
    return { noiseP75: p75, maxCluster: 0, clusterCount: 0, totalPixels: 0, peakDiff: 0, energy: 0 };
  }

  // 剔除紧邻已确认背景平移像素 warpBg 的外轮廓抗锯齿与背风面露底振铃（不触及人脸内部五官）。
  if (hasWarp) {
    for (let i = 0; i < rawCandidates; i++) {
      const idx = candidates[i];
      const x = idx % roiW;
      const y = (idx - x) / roiW;
      const col = rx0 + x, row = ry0 + y;
      // 高分复核只运行在 2x / 3x，两个尺度都需要检查第二圈邻点。
      if ((x > 0 && warpBg[idx - 1]) || (x + 1 < roiW && warpBg[idx + 1]) ||
          (y > 0 && warpBg[idx - roiW]) || (y + 1 < roiH && warpBg[idx + roiW]) ||
          (x > 1 && warpBg[idx - 2]) || (x + 2 < roiW && warpBg[idx + 2]) ||
          (y > 1 && warpBg[idx - 2 * roiW]) || (y + 2 < roiH && warpBg[idx + 2 * roiW]) ||
          (loEffExt && (
            (col > ax0 + 1 && isExtAt(col - 2, row)) || (col + 2 < ax1 && isExtAt(col + 2, row)) ||
            (row > ay0 + 1 && isExtAt(col, row - 2)) || (row + 2 < ay1 && isExtAt(col, row + 2))
          ))) signMap[idx] = 0;
    }
  }

  const activeCount = connectedCandidates(candidates, rawCandidates, signMap, flag, roiW, roiPixels);
  if (activeCount < 3) {
    return { noiseP75: p75, maxCluster: 0, clusterCount: 0, totalPixels: 0, peakDiff: 0, energy: 0 };
  }

  const checkHiEnclosed = (cxHi, cyHi) => {
    if (!loStaticEdge) return true;
    const lx = clamp(Math.floor(cxHi / hiScale), loRect.x0, loRect.x1 - 1);
    const ly = clamp(Math.floor(cyHi / hiScale), loRect.y0, loRect.y1 - 1);
    const rxMax = Math.max(18, Math.round((loRect.x1 - loRect.x0) * 0.45));
    const ryMax = Math.max(14, Math.round((loRect.y1 - loRect.y0) * 0.45));
    let dirs = 0;
    let hitL = false, hitR = false, hitT = false, hitB = false;
    for (let d = 1; d <= rxMax && lx - d >= loRect.x0; d++) {
      if (loStaticEdge[ly * loW + lx - d]) { dirs++; hitL = true; break; }
    }
    for (let d = 1; d <= rxMax && lx + d < loRect.x1; d++) {
      if (loStaticEdge[ly * loW + lx + d]) { dirs++; hitR = true; break; }
    }
    for (let d = 1; d <= ryMax && ly - d >= loRect.y0; d++) {
      if (loStaticEdge[(ly - d) * loW + lx]) { dirs++; hitT = true; break; }
    }
    for (let d = 1; d <= ryMax && ly + d < loRect.y1; d++) {
      if (loStaticEdge[(ly + d) * loW + lx]) { dirs++; hitB = true; break; }
    }
    if (dirs >= 3) return true;
    if (dirs >= 2 && ((hitL && hitR) || (hitT && hitB)) && loPairStatic) {
      let staticSides = 0;
      const probeSide = (sx, sy) => {
        for (let step = 1; step <= 6; step++) {
          const px = lx + sx * step;
          const py = ly + sy * step;
          if (px < loRect.x0 || px >= loRect.x1 || py < loRect.y0 || py >= loRect.y1) return false;
          const pIdx = py * loW + px;
          if (loEffExt && loEffExt[pIdx]) return false;
          if (loPairStatic[pIdx]) return true;
        }
        return false;
      };
      if (probeSide(-1, 0)) staticSides++;
      if (probeSide(1, 0)) staticSides++;
      if (probeSide(0, -1)) staticSides++;
      if (probeSide(0, 1)) staticSides++;
      if (staticSides >= 3) return true;
    }
    return false;
  };

  let maxCluster = 0;
  let clusterCount = 0;
  let totalPixels = 0;
  let peakDiff = 0;
  let energy = 0;
  const smallClusterLimit = Math.min(18, 6 * hiScale);

  for (let i = 0; i < activeCount; i++) {
    const start = candidates[i];
    if (!flag[start]) continue;
    let head = 0, tail = 0;
    let cPeak = 0, cEnergy = 0, sumX = 0, sumY = 0;
    let borderWarpHits = 0;
    flag[start] = 0;
    queue[tail++] = start;
    while (head < tail) {
      const idx = queue[head++];
      const m = magMap[idx];
      if (m > cPeak) cPeak = m;
      cEnergy += m;
      const x = idx % roiW;
      const y = (idx - x) / roiW;
      sumX += x;
      sumY += y;
      if (hasWarp && dispHi >= 4) {
        if ((x > 0 && warpBg[idx - 1]) || (x + 1 < roiW && warpBg[idx + 1]) ||
            (y > 0 && warpBg[idx - roiW]) || (y + 1 < roiH && warpBg[idx + roiW]) ||
            (loEffExt && (isExtAt(rx0 + x - 1, ry0 + y) || isExtAt(rx0 + x + 1, ry0 + y) ||
              isExtAt(rx0 + x, ry0 + y - 1) || isExtAt(rx0 + x, ry0 + y + 1)))) {
          borderWarpHits++;
        }
      }
      for (let oy = -1; oy <= 1; oy++) {
        const ny = y + oy;
        if (ny < 0 || ny >= roiH) continue;
        const nRow = ny * roiW;
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oy === 0) continue;
          const nx = x + ox;
          if (nx < 0 || nx >= roiW) continue;
          const nb = nRow + nx;
          if (flag[nb]) {
            flag[nb] = 0;
            queue[tail++] = nb;
          }
        }
      }
    }
    if (tail >= 3 && cPeak >= signedThresh + 4) {
      const cxHi = rx0 + Math.round(sumX / tail);
      const cyHi = ry0 + Math.round(sumY / tail);
      if (hasWarp && dispHi >= 4 && borderWarpHits > 0 && (tail <= smallClusterLimit * 2 || borderWarpHits * 6 >= tail)) continue;
      // 紧贴人物外轮廓 4px 边带内的极小低能量压缩块振铃（如 H.264 CRF 23 preset=medium），不影响人脸内部五官微动。
      if (hasWarp && tail <= 5 && cPeak < 48 && cEnergy < 140 && isNearFgBorderHi(cxHi, cyHi)) continue;
      if (tail <= smallClusterLimit && !checkHiEnclosed(cxHi, cyHi)) continue;
      clusterCount++;
      totalPixels += tail;
      energy += cEnergy;
      if (tail > maxCluster) maxCluster = tail;
      if (cPeak > peakDiff) peakDiff = cPeak;
    }
  }

  if (!loEffExt && p75 >= 4 && totalPixels > roiPixels * 0.18 && clusterCount > 24) {
    return { noiseP75: p75, maxCluster: 0, clusterCount: 0, totalPixels: 0, peakDiff: 0, energy: 0 };
  }
  return { noiseP75: p75, maxCluster, clusterCount, totalPixels, peakDiff, energy };
}

function hasSignificantHiResAction(action, hiScale, profile, hasWarp = false) {
  if (!action || action.totalPixels < 3) return false;
  if (action.noiseP75 >= 3 && action.clusterCount > 10 && action.maxCluster < 16) return false;
  const noisy = action.noiseP75 >= 3;
  const basePeak = hasWarp ? 32 : 18;
  const snrPeak = noisy
    ? Math.max(basePeak, action.noiseP75 * 4.8 + 16)
    : Math.max(basePeak, action.noiseP75 * 3.8 + (hasWarp ? 16 : 10));
  const minSingle = Math.max(noisy ? 6 : 4, hiScale * (noisy ? 3 : 2));
  const strongSingle = action.maxCluster >= minSingle && action.peakDiff >= snrPeak && action.totalPixels >= minSingle &&
    (!hasWarp || action.energy >= 120 || action.peakDiff >= 48 || action.maxCluster >= hiScale * 3);
  const sharpMicro = !noisy && action.maxCluster >= Math.max(3, hiScale) &&
    action.peakDiff >= Math.max(hasWarp ? 38 : 28, snrPeak + 6) &&
    action.energy >= (hasWarp ? 120 : 80) && action.clusterCount <= 10;
  const multiRegion = !noisy && action.clusterCount >= 2 && action.totalPixels >= Math.max(6, hiScale * 2) &&
    action.peakDiff >= Math.max(hasWarp ? 34 : 24, snrPeak + 4) && action.clusterCount <= 12;
  // 极低噪底（p75 <= 1）静止主体内部的干净低对比度微口型/眨眼（例如 H.264 CRF 28 压缩后的 1~2px 口型变化）。
  const cleanMicro = action.noiseP75 <= 1 && action.maxCluster >= Math.max(5, hiScale * 2) &&
    action.peakDiff >= 22 && action.energy >= 110 && action.clusterCount <= 4;
  return strongSingle || sharpMicro || multiRegion || cleanMicro;
}

/**
 * 在有效画幅内计算相邻帧直接差异、分块摘要、32列/32行擦除分布以及前景强线条块统计。
 * 所有大数组均写入复用缓冲 scratch，扫描带直接写入共享 Slab，零逐帧小数组分配。
 */
function compareFramesDirect(prev, cur, width, height, rect, scratch, entry) {
  const hw = width >> 1;
  const { x0, y0, x1, y1 } = rect;
  const aw = x1 - x0;
  const ah = y1 - y0;
  const activePixels = Math.max(1, aw * ah);
  const { gx, gy, count: blkCount } = scratch.grid;

  const {
    chromaDiff, blkCleanSum, blkEdgeDiffSum, blkStrongEdges,
    blkStaticEdges, blkNewEdges, blkSpikePixels, blkPix,
    colDiffSum, colPix, rowDiffSum, rowPix,
    diag1DiffSum, diag1Pix, diag2DiffSum, diag2Pix,
    prevBlkEdge, curBlkEdge
  } = scratch;

  blkCleanSum.fill(0);
  blkEdgeDiffSum.fill(0);
  blkStrongEdges.fill(0);
  blkStaticEdges.fill(0);
  blkNewEdges.fill(0);
  blkSpikePixels.fill(0);
  colDiffSum.fill(0);
  colPix.fill(0);
  rowDiffSum.fill(0);
  rowPix.fill(0);
  diag1DiffSum.fill(0);
  diag1Pix.fill(0);
  diag2DiffSum.fill(0);
  diag2Pix.fill(0);

  const y0s = prev.ys, y1s = cur.ys;
  const y0r = prev.y, y1r = cur.y;
  const g0 = prev.grad, g1 = cur.grad;
  const u0 = prev.u, u1 = cur.u;
  const v0 = prev.v, v1 = cur.v;
  // YUV420P 的四个相邻亮度像素共享色度样本，运动补偿和剪影检测也使用这份差值。
  for (let i = 0; i < chromaDiff.length; i++) {
    chromaDiff[i] = Math.abs(u1[i] - u0[i]) + Math.abs(v1[i] - v0[i]);
  }

  const m0 = prev.meanY, m1 = cur.meanY;
  const invS0 = 1 / Math.max(prev.stdY, 14);
  const invS1 = 1 / Math.max(cur.stdY, 14);

  let sumLuma = 0;
  let sumUnsmoothed = 0;
  let sumChroma = 0;
  let sumNorm = 0;
  let sumEdgeDiff = 0;
  let sumEdgeTotal = 0;
  let maxRawPixDiff = 0;

  const colToBx = scratch.colToBx;
  const colToWipe = scratch.colToWipe;
  for (let row = y0; row < y1; row++) {
    const by = Math.min(gy - 1, Math.floor(((row - y0) * gy) / ah));
    const ry = Math.min(WIPE_ROWS - 1, Math.floor(((row - y0) * WIPE_ROWS) / ah));
    const bRow = by * gx;
    const rOff = row * width;
    const cOff = (row >> 1) * hw;
    for (let col = x0; col < x1; col++) {
      const idx = rOff + col;
      const cIdx = cOff + (col >> 1);
      const vY0 = y0s[idx];
      const vY1 = y1s[idx];
      const dy = Math.abs(vY1 - vY0);
      const dyRaw = Math.abs(y1r[idx] - y0r[idx]);
      const dc = chromaDiff[cIdx] * 0.5;
      const rawAmp = dyRaw > dc * 1.15 ? dyRaw : dc * 1.15;
      if (rawAmp > maxRawPixDiff) maxRawPixDiff = rawAmp;

      sumLuma += dy;
      sumUnsmoothed += dyRaw;
      sumChroma += dc;

      const z0 = (vY0 - m0) * invS0;
      const z1 = (vY1 - m1) * invS1;
      sumNorm += Math.min(3, Math.abs(z1 - z0));

      const rawPix = 0.65 * dy + 0.35 * (dc * 1.45);
      const dyClean = dy > 5 ? dy - 3 : 0;
      const dcClean = dc > 4 ? dc - 2.5 : 0;
      const cleanPix = 0.65 * dyClean + 0.35 * (dcClean * 1.45);

      const vg0 = g0[idx];
      const vg1 = g1[idx];
      const dg = Math.abs(vg1 - vg0);
      sumEdgeDiff += dg;
      sumEdgeTotal += vg0 + vg1;

      const b = bRow + colToBx[col];
      blkCleanSum[b] += cleanPix;
      blkEdgeDiffSum[b] += dg;
      if (dy > 18 || dc > 16) blkSpikePixels[b]++;

      const maxG = vg0 > vg1 ? vg0 : vg1;
      if (maxG >= 18) {
        blkStrongEdges[b]++;
        if (dg <= 9) blkStaticEdges[b]++;
        if (vg1 >= 18 && vg0 < 9) blkNewEdges[b]++;
      }

      const cx = colToWipe[col];
      colDiffSum[cx] += rawPix;
      colPix[cx]++;
      rowDiffSum[ry] += rawPix;
      rowPix[ry]++;
      const d1 = (cx + ry) >> 1;
      const d2 = ((WIPE_COLS - 1 - cx) + ry) >> 1;
      diag1DiffSum[d1] += rawPix;
      diag1Pix[d1]++;
      diag2DiffSum[d2] += rawPix;
      diag2Pix[d2]++;
    }
  }
  let cleanTotal = 0, cleanSumBlocks = 0;
  let maxBlock = 0, maxSpikePixels = 0, changedBlocks = 0;
  const edges = scratch.blockEdges;
  let edgeCount = 0;
  for (let b = 0; b < blkCount; b++) {
    if (!blkPix[b]) continue;
    const inv = 1 / (blkPix[b] * 255);
    const cleanD = blkCleanSum[b] * inv;
    scratch.blkCleanDiff[b] = cleanD;
    scratch.blkEdgeDiff[b] = blkEdgeDiffSum[b] * inv;
    cleanTotal += blkCleanSum[b];
    cleanSumBlocks += scratch.blkCleanDiff[b];
    if (cleanD > maxBlock) maxBlock = cleanD;
    if (blkSpikePixels[b] > maxSpikePixels) maxSpikePixels = blkSpikePixels[b];
    if (cleanD > 0.014) changedBlocks++;
    edges[edgeCount++] = Math.max(curBlkEdge[b], prevBlkEdge[b]);
  }
  edges.fill(0, edgeCount);
  edges.sort();
  const edgeCutoff = Math.max(10, edges[blkCount - 1 - Math.floor(edgeCount * 0.35)] * 0.85);
  let fgBlocks = 0, fgMaxDiff = 0, fgEdgeDiffSum = 0;
  let fgStrong = 0, fgStatic = 0;
  let bgDiffSum = 0, bgNewEdges = 0, bgTotalEdges = 0;
  for (let b = 0; b < blkCount; b++) {
    if (!blkPix[b]) continue;
    const edge = Math.max(curBlkEdge[b], prevBlkEdge[b]);
    const corner = gx >= 5 && gy >= 4 && (b < gx || b >= blkCount - gx) && (b % gx === 0 || b % gx === gx - 1);
    const isFg = !corner && edge >= edgeCutoff && blkStrongEdges[b] >= 6;
    if (isFg) {
      fgBlocks++;
      const cd = scratch.blkCleanDiff[b];
      if (cd > fgMaxDiff) fgMaxDiff = cd;
      fgEdgeDiffSum += scratch.blkEdgeDiff[b];
      fgStrong += blkStrongEdges[b];
      fgStatic += blkStaticEdges[b];
    } else {
      bgDiffSum += scratch.blkCleanDiff[b];
      bgNewEdges += blkNewEdges[b];
      bgTotalEdges += blkStrongEdges[b];
    }
  }

  const slab = entry.slab;
  const colOff = entry.off + SLAB_COL_OFF;
  for (let c = 0; c < WIPE_COLS; c++) {
    const v = colPix[c] > 0 ? Math.round(colDiffSum[c] / colPix[c]) : 0;
    slab[colOff + c] = v > 255 ? 255 : v;
  }
  const rowOff = entry.off + SLAB_ROW_OFF;
  for (let r = 0; r < WIPE_ROWS; r++) {
    const v = rowPix[r] > 0 ? Math.round(rowDiffSum[r] / rowPix[r]) : 0;
    slab[rowOff + r] = v > 255 ? 255 : v;
  }
  const diag1Off = entry.off + SLAB_DIAG1_OFF;
  const diag2Off = entry.off + SLAB_DIAG2_OFF;
  for (let d = 0; d < WIPE_DIAG; d++) {
    const v1 = diag1Pix[d] > 0 ? Math.round(diag1DiffSum[d] / diag1Pix[d]) : 0;
    const v2 = diag2Pix[d] > 0 ? Math.round(diag2DiffSum[d] / diag2Pix[d]) : 0;
    slab[diag1Off + d] = v1 > 255 ? 255 : v1;
    slab[diag2Off + d] = v2 > 255 ? 255 : v2;
  }

  const lumaMad = sumLuma / (activePixels * 255);
  const chromaMad = sumChroma / (activePixels * 255);
  const rawMad = 0.65 * lumaMad + 0.35 * (chromaMad * 1.45);
  const rawUnsmoothedMad = 0.65 * (sumUnsmoothed / (activePixels * 255)) + 0.35 * (chromaMad * 1.45);
  const cleanMad = cleanTotal / (activePixels * 255);
  const edgeChangeRatio = sumEdgeDiff / (sumEdgeTotal + 16 * activePixels);
  const normStructDiff = clamp(sumNorm / (activePixels * 1.6), 0, 1);
  const histDist = histDistance(prev.hist, cur.hist);
  const activeBlockCount = Math.max(1, edgeCount);

  entry.rawMad = rawMad;
  entry.rawUnsmoothedMad = rawUnsmoothedMad;
  entry.maxRawPixDiff = maxRawPixDiff;
  entry.cleanMad = cleanMad;
  entry.lumaMad = lumaMad;
  entry.chromaMad = chromaMad;
  entry.histDist = histDist;
  entry.edgeChangeRatio = edgeChangeRatio;
  entry.normStructDiff = normStructDiff;
  entry.blockMaxDiff = maxBlock;
  entry.maxSpikePixels = maxSpikePixels;
  entry.changedBlockFrac = changedBlocks / activeBlockCount;
  entry.fgBlockCount = fgBlocks;
  entry.fgBlockFrac = fgBlocks / activeBlockCount;
  entry.fgStaticFrac = fgStrong > 0 ? fgStatic / fgStrong : 0;
  entry.fgMaxBlockDiff = fgMaxDiff;
  entry.fgEdgeDiff = fgBlocks > 0 ? fgEdgeDiffSum / fgBlocks : 1;
  entry.bgChangeShare = cleanSumBlocks > 0.001 ? bgDiffSum / cleanSumBlocks : 0;
  entry.newEdgeRatio = bgNewEdges / (bgTotalEdges + fgStrong + 20);
}

/**
 * 评估静态锚点帧与当前帧在有效画幅内的抗漂移相似度。
 */
function compareAnchorStatic(anchor, cur, width, height, rect, scratch) {
  const hw = width >> 1;
  const { x0, y0, x1, y1 } = rect;
  const aw = x1 - x0;
  const ah = y1 - y0;
  const activePixels = Math.max(1, aw * ah);
  const { gx, gy, count: blkCount } = scratch.grid;

  const blkClean = scratch.ancClean;
  const blkEdge = scratch.ancEdge;
  const blkSpikes = scratch.ancSpikes;
  const blkPix = scratch.blkPix;
  blkClean.fill(0);
  blkEdge.fill(0);
  blkSpikes.fill(0);

  const y0s = anchor.ys, y1s = cur.ys;
  const g0 = anchor.grad, g1 = cur.grad;
  const u0 = anchor.u, u1 = cur.u;
  const v0 = anchor.v, v1 = cur.v;

  const globalDelta = cur.meanY - anchor.meanY;
  const lumaOffset = Math.abs(globalDelta) <= 3 ? globalDelta : 0;

  let sumClean = 0;
  let sumEdgeDiff = 0;
  let sumEdgeTotal = 0;

  for (let row = y0; row < y1; row++) {
    const by = Math.min(gy - 1, Math.floor(((row - y0) * gy) / ah));
    const bRow = by * gx;
    const rOff = row * width;
    const cOff = (row >> 1) * hw;
    for (let col = x0; col < x1; col++) {
      const b = bRow + scratch.colToBx[col];
      const idx = rOff + col;
      const cIdx = cOff + (col >> 1);
      const dyRaw = Math.abs(y1s[idx] - y0s[idx] - lumaOffset);
      const dc = (Math.abs(u1[cIdx] - u0[cIdx]) + Math.abs(v1[cIdx] - v0[cIdx])) * 0.5;
      const dyClean = dyRaw > 5 ? dyRaw - 3 : 0;
      const dcClean = dc > 4 ? dc - 2.5 : 0;
      const pix = 0.65 * dyClean + 0.35 * (dcClean * 1.45);
      const vg0 = g0[idx];
      const vg1 = g1[idx];
      const dg = vg1 >= vg0 ? vg1 - vg0 : vg0 - vg1;

      blkClean[b] += pix;
      blkEdge[b] += dg;
      if (dyRaw > 18 || dc > 16) blkSpikes[b]++;
      sumClean += pix;
      sumEdgeDiff += dg;
      sumEdgeTotal += vg0 + vg1;
    }
  }

  let blockMax = 0;
  let blockEdgeMax = 0;
  let maxSpikePixels = 0;
  for (let b = 0; b < blkCount; b++) {
    if (!blkPix[b]) continue;
    const inv = 1 / (blkPix[b] * 255);
    const cd = blkClean[b] * inv;
    const ed = blkEdge[b] * inv;
    if (cd > blockMax) blockMax = cd;
    if (ed > blockEdgeMax) blockEdgeMax = ed;
    if (blkSpikes[b] > maxSpikePixels) maxSpikePixels = blkSpikes[b];
  }

  return {
    cleanMad: sumClean / (activePixels * 255),
    blockMax,
    blockEdgeMax,
    maxSpikePixels,
    edgeRatio: sumEdgeDiff / (sumEdgeTotal + 16 * activePixels)
  };
}

/**
 * 计算隔帧直接差异和二阶像素线性混合度（叠化与淡入淡出的物理特征）。
 */
function computeLag2AndLinearity(prev2, prev1, cur, width, height, rect) {
  const hw = width >> 1;
  const hx0 = rect.x0 >> 1, hx1 = rect.x1 >> 1;
  const hy0 = rect.y0 >> 1, hy1 = rect.y1 >> 1;
  const y0 = prev2.yh, y1 = prev1.yh, y2 = cur.yh;
  const u0 = prev2.u, u1 = prev1.u, u2 = cur.u;
  const v0 = prev2.v, v1 = prev1.v, v2 = cur.v;

  let lag2Y = 0, lag2C = 0;
  let linErrY = 0, linErrC = 0;
  let adjY = 0, adjC = 0;
  let n = 0;

  for (let hy = hy0; hy < hy1; hy++) {
    const row = hy * hw;
    for (let hx = hx0; hx < hx1; hx++) {
      const i = row + hx;
      const aY = y0[i], bY = y1[i], cY = y2[i];
      lag2Y += cY >= aY ? cY - aY : aY - cY;
      adjY += (bY >= aY ? bY - aY : aY - bY) + (cY >= bY ? cY - bY : bY - cY);
      linErrY += Math.abs(bY - (aY + cY) * 0.5);

      const aU = u0[i], bU = u1[i], cU = u2[i];
      const aV = v0[i], bV = v1[i], cV = v2[i];
      lag2C += (Math.abs(cU - aU) + Math.abs(cV - aV)) * 0.5;
      adjC += (Math.abs(bU - aU) + Math.abs(bV - aV) + Math.abs(cU - bU) + Math.abs(cV - bV)) * 0.5;
      linErrC += (Math.abs(bU - (aU + cU) * 0.5) + Math.abs(bV - (aV + cV) * 0.5)) * 0.5;
      n++;
    }
  }

  const denom = Math.max(1, n);
  const lag2Mad = (0.65 * lag2Y + 0.35 * (lag2C * 1.45)) / (denom * 255);
  const adjAvg = (0.65 * adjY + 0.35 * (adjC * 1.45)) / (2 * denom * 255);
  const linErr = (0.65 * linErrY + 0.35 * (linErrC * 1.45)) / (denom * 255);
  const blendLinearity = adjAvg > 0.0014 ? clamp(1 - linErr / (adjAvg + 0.0012), 0, 1) : 0;
  const lag2HistDist = histDistance(prev2.hist, cur.hist);

  return { lag2Mad, lag2HistDist, blendLinearity };
}

function topProjectionShifts(grad0, grad1, luma0, luma1, startIdx, endIdx, maxShift, scores, picked) {
  const len = endIdx - startIdx;
  const step = len > 100 ? 2 : 1;
  const minSpan = Math.max(8, len * 0.6);
  let first = 0, best = Infinity;
  for (let shift = -maxShift; shift <= maxShift; shift++) {
    const span = len - Math.abs(shift);
    if (Math.abs(shift) < 2 || span < minSpan) continue;
    const s = startIdx + Math.max(0, shift);
    const e = s + span;
    let gSum = 0, lSum = 0, cnt = 0;
    for (let i = s; i < e; i += step) {
      gSum += Math.abs(grad1[i] - grad0[i - shift]);
      lSum += Math.abs(luma1[i] - luma0[i - shift]);
      cnt++;
    }
    const score = (gSum / cnt) * 0.65 + (lSum / cnt) * 18;
    scores[shift + maxShift] = score;
    if (score < best) { best = score; first = shift; }
  }
  // 粗搜只用原点和两个互距至少 2 像素的最优偏移。相同分数保持从负到正的顺序。
  if (!first) return 1;
  picked[1] = first;
  let second = 0;
  best = Infinity;
  for (let shift = -maxShift; shift <= maxShift; shift++) {
    if (Math.abs(shift) < 2 || len - Math.abs(shift) < minSpan || Math.abs(shift - first) < 2) continue;
    const score = scores[shift + maxShift];
    if (score < best) { best = score; second = shift; }
  }
  picked[2] = second;
  return second ? 3 : 2;
}

// 调用处已把坐标限制在有效画幅内，并为右侧和下侧插值各留一个像素。
function sampleBilinear(plane, width, x, y) {
  const ix = x | 0, iy = y | 0;
  const fx = x - ix, fy = y - iy;
  const i = iy * width + ix;
  if (!fx) return fy ? plane[i] * (1 - fy) + plane[i + width] * fy : plane[i];
  const top = plane[i] * (1 - fx) + plane[i + 1] * fx;
  if (!fy) return top;
  const bot = plane[i + width] * (1 - fx) + plane[i + width + 1] * fx;
  return top * (1 - fy) + bot * fy;
}

/**
 * 固定有效窗口内的双层最小目标函数 mean(min(d0, d1))，支持半分辨率粗搜与全分析图亚像素精修。
 */
function evaluateDualObjectivePlane(y0, y1, w, xStart, yStart, xEnd, yEnd, dx, dy, scale, stride, result) {
  const cx = (xStart + xEnd - 1) * 0.5;
  const cy = (yStart + yEnd - 1) * 0.5;
  const maxX = xEnd - 1.001;
  const maxY = yEnd - 1.001;
  const intShift = scale === 1 && dx === Math.floor(dx) && dy === Math.floor(dy);

  let sumDual = 0;
  let sumComp = 0;
  let count = 0;

  if (intShift) {
    const idx = dx | 0;
    const idy = dy | 0;
    for (let y = yStart + 1; y < yEnd - 1; y += stride) {
      const sy = y - idy;
      const validY = sy >= yStart && sy < yEnd;
      const rowOff = y * w;
      const srcRow = sy * w;
      for (let x = xStart + 1; x < xEnd - 1; x += stride) {
        const curVal = y1[rowOff + x];
        const d0 = Math.abs(curVal - y0[rowOff + x]);
        const sx = x - idx;
        const d1 = validY && sx >= xStart && sx < xEnd ? Math.abs(curVal - y0[srcRow + sx]) : d0;
        sumDual += d0 < d1 ? d0 : d1;
        sumComp += d1;
        count++;
      }
    }
  } else {
    for (let y = yStart + 1; y < yEnd - 1; y += stride) {
      const sy = scale === 1 ? y - dy : (y - cy) * scale + cy - dy;
      const validY = sy >= yStart && sy <= maxY;
      const y0i = validY ? (sy | 0) : 0;
      const fy = sy - y0i;
      const fy1 = 1 - fy;
      const r0 = y0i * w;
      const r1 = r0 + w;
      const rowOff = y * w;
      for (let x = xStart + 1; x < xEnd - 1; x += stride) {
        const curVal = y1[rowOff + x];
        const d0 = Math.abs(curVal - y0[rowOff + x]);
        const sx = scale === 1 ? x - dx : (x - cx) * scale + cx - dx;
        let d1;
        if (validY && sx >= xStart && sx <= maxX) {
          const x0i = sx | 0;
          const fx = sx - x0i;
          const x1i = x0i + 1;
          const top = y0[r0 + x0i] * (1 - fx) + y0[r0 + x1i] * fx;
          const bot = y0[r1 + x0i] * (1 - fx) + y0[r1 + x1i] * fx;
          d1 = Math.abs(curVal - (top * fy1 + bot * fy));
        } else {
          d1 = d0;
        }
        sumDual += d0 < d1 ? d0 : d1;
        sumComp += d1;
        count++;
      }
    }
  }

  const inv = 1 / (count * 255);
  result.dual = count ? sumDual * inv : 1;
  result.comp = count ? sumComp * inv : 1;
  return result;
}

/**
 * 三级快速背景运动估计与双层最小残差分析：
 * 1) 半分辨率有效画幅粗搜大/中位移与慢推拉缩放；
 * 2) 全分析图 (160x90) 亚像素精修（0.5 -> 0.25 像素步长），捕捉低至 ~0.5 分析像素/帧（等效 1080p 约 6px/帧）的缓慢背景平移；
 * 3) 在全分析图上统计独立静止前景区分像素（distinctFg）与纹理区全局对齐误差（texturedCompMad），
 *    用于区分“静止有纹理人物 + 动背景”与“平坦天空 + 平移风景”。
 */
function estimateGlobalAndDualLayer(prev, cur, width, height, rect, scratch, prior, entry, transitionsOnly = false) {
  const hw = width >> 1;
  const { x0, y0, x1, y1 } = rect;
  const aw = x1 - x0;
  const ah = y1 - y0;
  const hx0 = x0 >> 1, hx1 = x1 >> 1;
  const hy0 = y0 >> 1, hy1 = y1 >> 1;
  const haw = hx1 - hx0;
  const hah = hy1 - hy0;

  const maxDx = Math.min(MAX_SHIFT_X, Math.floor(aw * 0.16));
  const maxDy = Math.min(MAX_SHIFT_Y, Math.floor(ah * 0.16));
  const maxHx = maxDx * 0.5;
  const maxHy = maxDy * 0.5;

  // 两个基准分数与当前候选分开存放，所有搜索步骤复用同一组缓冲。
  const { baseEval, fullObjRes, trial } = scratch;
  const evalHalf = (hx, hy, sc, st, out = trial) =>
    evaluateDualObjectivePlane(prev.yh, cur.yh, hw, hx0, hy0, hx1, hy1, hx, hy, sc, st, out);
  const evalFull = (dx, dy, sc, st, out = trial) =>
    evaluateDualObjectivePlane(prev.ys, cur.ys, width, x0, y0, x1, y1, dx, dy, sc, st, out);

  const coarseStride = haw * hah > 1600 ? 2 : 1;
  const fineStride = aw * ah > 4000 ? 2 : 1;

  let dxFull = 0;
  let dyFull = 0;
  let bestScale = 1;
  let fullRank = 1e9;
  let fastPriorHit = false;

  // 连续平稳背景运动先验快车道：若上一帧运动矢量直接给出极低双层残差和高降幅，跳过全图粗网格盲搜；
  // 残差已极低（<= 0.0055）且上一帧平稳时同步跳过多余亚像素精修，大幅降低平稳平移镜头开销。
  let fastPriorExact = false;
  if (prior && (prior.dx !== 0 || prior.dy !== 0 || (prior.scale && prior.scale !== 1))) {
    const pScale = prior.scale || 1;
    const zeroDual = evalFull(0, 0, 1, fineStride).dual;
    const pRes = evalFull(prior.dx, prior.dy, pScale, fineStride, fullObjRes);
    if (zeroDual > 0.002 && pRes.dual < Math.min(0.014, zeroDual * 0.36)) {
      dxFull = prior.dx;
      dyFull = prior.dy;
      bestScale = pScale;
      fullRank = pRes.dual + Math.hypot(dxFull, dyFull) * 0.00016;
      fastPriorHit = true;
      if (pRes.dual <= 0.0055 && pRes.dual < zeroDual * 0.22) {
        fastPriorExact = true;
      }
    }
  }

  let bestHx = dxFull * 0.5;
  let bestHy = dyFull * 0.5;

  if (!fastPriorHit) {
    const { shiftsX: xs, shiftsY: ys, shiftScores } = scratch;
    const maxPx = topProjectionShifts(prev.projX, cur.projX, prev.lumaProjX, cur.lumaProjX, x0, x1, maxDx, shiftScores, xs);
    const maxPy = topProjectionShifts(prev.projY, cur.projY, prev.lumaProjY, cur.lumaProjY, y0, y1, maxDy, shiftScores, ys);

    const tested = scratch.testedShifts;
    tested.fill(0);
    evalHalf(0, 0, 1, coarseStride, baseEval);
    let bestHalfDual = baseEval.dual;
    bestHx = 0;
    bestHy = 0;
    let bestComp = baseEval.comp;
    tested[shiftKey(0, 0)] = 1;

    const rankScore = (res, hx, hy) => res.dual + Math.hypot(hx, hy) * 0.00032;
    let bestScore = rankScore(baseEval, 0, 0);

    const consider = (hx, hy, stride) => {
      if (Math.abs(hx) > maxHx || Math.abs(hy) > maxHy) return;
      const key = shiftKey(hx, hy);
      if (tested[key]) return;
      tested[key] = 1;
      const res = evalHalf(hx, hy, 1, stride);
      const sc = rankScore(res, hx, hy);
      if (sc + 0.00008 < bestScore || (Math.abs(sc - bestScore) <= 0.00008 && res.comp < bestComp)) {
        bestScore = sc;
        bestHalfDual = res.dual;
        bestComp = res.comp;
        bestHx = hx;
        bestHy = hy;
      }
    };

    if (prior && (prior.dx !== 0 || prior.dy !== 0)) {
      consider(prior.dx * 0.5, prior.dy * 0.5, coarseStride);
    }
    for (let ix = 0; ix < maxPx; ix++) {
      for (let iy = 0; iy < maxPy; iy++) consider(xs[ix] * 0.5, ys[iy] * 0.5, coarseStride);
    }
    for (const d of COARSE_AXIS) {
      consider(d, 0, coarseStride);
      consider(0, d, coarseStride);
    }
    for (const [dx, dy] of DIAGONALS) {
      consider(dx, dy, coarseStride);
    }

    // 围绕半分辨率粗搜最优点做一次 4-邻域精修
    const chx = bestHx, chy = bestHy;
    for (const [ox, oy] of HALF_NEIGHBORS) {
      consider(chx + ox, chy + oy, coarseStride);
    }

    // 在半分辨率上先探测中心推拉镜头缩放：仅在可能存在缓慢推拉缩放的中低残差区间探测。
    if (bestHalfDual > 0.008 && bestHalfDual < 0.055) {
      let scaleHalfBest = bestHalfDual;
      let chosenScale = 1;
      for (const s of ZOOM_SCALES) {
        const res = evalHalf(0, 0, s, coarseStride);
        if (res.dual + 0.0004 < scaleHalfBest) {
          scaleHalfBest = res.dual;
          chosenScale = s;
        }
      }
      if (chosenScale !== 1 && scaleHalfBest < bestHalfDual * 0.85) {
        bestScale = chosenScale;
        bestHx = 0;
        bestHy = 0;
      }
    }

    // 非平移高动态早退：半分辨率粗搜对原始差异降幅不足 15% 且无缩放时，直接跳过全分辨率精修与逐像素重采样大循环。
    if (bestScale === 1 && baseEval.dual > 0.025 &&
        bestHalfDual >= baseEval.dual * 0.85 && bestComp >= baseEval.comp * 0.85) {
      entry.hasWarp = false;
      entry.hasWarp2 = false;
      entry.dx = 0;
      entry.dy = 0;
      entry.dx2 = 0;
      entry.dy2 = 0;
      entry.scale = 1;
      entry.shiftMag = 0;
      entry.compMad = baseEval.comp;
      entry.texturedCompMad = baseEval.comp;
      entry.texturedDualMad = baseEval.dual;
      entry.dualMinMad = -1;
      entry.dualMinBlockMax = -1;
      entry.dualMinBlockP85 = -1;
      entry.compBlockMax = -1;
      entry.dualMinEdgeRatio = 1;
      entry.dualReduction = 0;
      return false;
    }

    dxFull = bestHx * 2;
    dyFull = bestHy * 2;
    evalFull(dxFull, dyFull, bestScale, fineStride, fullObjRes);
    fullRank = fullObjRes.dual + Math.hypot(dxFull, dyFull) * 0.00016;

    // 若粗搜仍落在大致零位附近且无缩放，在慢速低残差区间（<= 0.028）探测 0.5~1px 慢速平移。
    if (bestScale === 1 && Math.hypot(dxFull, dyFull) <= 1.5 && fullObjRes.dual <= 0.028) {
      for (const [tx, ty] of SLOW_TRANSLATIONS) {
        const res = evalFull(tx, ty, 1, fineStride);
        const sc = res.dual + Math.hypot(tx, ty) * 0.00016;
        if (sc + 0.00006 < fullRank) {
          fullRank = sc;
          fullObjRes.dual = res.dual;
          fullObjRes.comp = res.comp;
          dxFull = tx;
          dyFull = ty;
        }
      }
    }
  }

  // 全分析图 (160x90) 亚像素坐标下降精修：中高速平移（>= 3px）止步 0.5px，慢速平移精修到 0.25px。
  const skipFineRefine = fastPriorExact || (dxFull === 0 && dyFull === 0 && bestScale === 1);
  const needQuarterStep = !transitionsOnly && Math.hypot(dxFull, dyFull) < 3.0;
  const refineCount = skipFineRefine ? 0 : needQuarterStep ? 2 : 1;
  for (let pass = 0; pass < refineCount; pass++) {
    const step = REFINE_STEPS[pass];
    const bx = dxFull, by = dyFull;
    let bestStepX = bx, bestStepY = by;
    let movedX = 0, movedY = 0;
    for (const [ox, oy] of UNIT_NEIGHBORS) {
      const nx = bx + ox * step;
      const ny = by + oy * step;
      if (Math.abs(nx) > maxDx || Math.abs(ny) > maxDy) continue;
      const res = evalFull(nx, ny, bestScale, fineStride);
      const sc = res.dual + Math.hypot(nx, ny) * 0.00016;
      if (sc + 0.00008 < fullRank || (Math.abs(sc - fullRank) <= 0.00008 && res.comp < fullObjRes.comp)) {
        fullRank = sc;
        fullObjRes.dual = res.dual;
        fullObjRes.comp = res.comp;
        bestStepX = nx;
        bestStepY = ny;
        if (ox !== 0) movedX = ox;
        if (oy !== 0) movedY = oy;
      }
    }
    if (movedX !== 0 && movedY !== 0) {
      const nx = bx + movedX * step;
      const ny = by + movedY * step;
      if (Math.abs(nx) <= maxDx && Math.abs(ny) <= maxDy) {
        const res = evalFull(nx, ny, bestScale, fineStride);
        const sc = res.dual + Math.hypot(nx, ny) * 0.00016;
        if (sc + 0.00008 < fullRank) {
          fullRank = sc;
          fullObjRes.dual = res.dual;
          fullObjRes.comp = res.comp;
          bestStepX = nx;
          bestStepY = ny;
        }
      }
    }
    dxFull = bestStepX;
    dyFull = bestStepY;
  }

  // 若最优变换仍为零位移且无缩放，明确标记无有效全局运动（dualMinBlockMax 为 -1，避免被误当 0）。
  const isZeroMove = dxFull === 0 && dyFull === 0 && bestScale === 1;
  entry.hasWarp2 = false;
  entry.dx2 = 0;
  entry.dy2 = 0;
  if (isZeroMove) {
    entry.hasWarp = false;
    entry.dx = 0;
    entry.dy = 0;
    entry.scale = 1;
    entry.shiftMag = 0;
    entry.compMad = fullObjRes.comp;
    entry.texturedCompMad = fullObjRes.comp;
    entry.texturedDualMad = fullObjRes.dual;
    entry.dualMinMad = -1;
    entry.dualMinBlockMax = -1;
    entry.dualMinBlockP85 = -1;
    entry.compBlockMax = -1;
    entry.dualMinEdgeRatio = 1;
    entry.dualReduction = 0;
    return false;
  }

  // 仅转场检测模式（deduplicate === "off"）：快速返回单层补偿残差与位移幅度，
  // 若全局刚体运动显著降低了残差，顺手以步长 2 轻量更新运动补偿后的四向擦除扫带（支持运动镜头间擦除检测）。
  if (transitionsOnly) {
    // transitionsOnly 下 fullObjRes.comp 仅含亮度残差；按 rawMad / lumaMad 统一回全色度等价量纲，
    // 防止高色度叠化/转场在 compMad / rawMad 中被低估导致 cRed 虚高。
    const lumaBase = Math.max(0.001, entry.lumaMad || entry.rawMad);
    const scaledCompMad = entry.rawMad > lumaBase
      ? Math.min(entry.rawMad, fullObjRes.comp * (entry.rawMad / lumaBase))
      : fullObjRes.comp;
    const rawBase = Math.max(0.0005, entry.rawMad);
    const compRedFast = clamp(1 - scaledCompMad / (rawBase + 0.0005), 0, 1);
    let finalCompMad = scaledCompMad;
    if (compRedFast >= 0.28 && entry.rawMad >= 0.012 && entry.slab) {
      const {
        colDiffSum, colPix, rowDiffSum, rowPix,
        diag1DiffSum, diag1Pix, diag2DiffSum, diag2Pix, colToWipe
      } = scratch;
      colDiffSum.fill(0); colPix.fill(0);
      rowDiffSum.fill(0); rowPix.fill(0);
      diag1DiffSum.fill(0); diag1Pix.fill(0);
      diag2DiffSum.fill(0); diag2Pix.fill(0);
      const padX = Math.max(1, Math.ceil(Math.abs(dxFull)) + (bestScale !== 1 ? 3 : 0));
      const padY = Math.max(1, Math.ceil(Math.abs(dyFull)) + (bestScale !== 1 ? 3 : 0));
      const xs0 = Math.min(x0 + padX, x0 + Math.floor(aw * 0.25));
      const xe0 = Math.max(xs0 + 4, x1 - (xs0 - x0));
      const ys0 = Math.min(y0 + padY, y0 + Math.floor(ah * 0.25));
      const ye0 = Math.max(ys0 + 4, y1 - (ys0 - y0));
      const cxT = (x0 + x1 - 1) * 0.5;
      const cyT = (y0 + y1 - 1) * 0.5;
      const maxXT = x1 - 1.001;
      const maxYT = y1 - 1.001;
      const yPrevT = prev.ys, yCurT = cur.ys;
      const uPrevT = prev.u, uCurT = cur.u;
      const vPrevT = prev.v, vCurT = cur.v;
      let sumCompT = 0;
      let cntCompT = 0;
      for (let y = ys0; y < ye0; y += 2) {
        const sy = bestScale === 1 ? y - dyFull : (y - cyT) * bestScale + cyT - dyFull;
        if (sy < y0 || sy > maxYT) continue;
        const ryW = Math.min(WIPE_ROWS - 1, Math.floor(((y - y0) * WIPE_ROWS) / ah));
        const rOff = y * width;
        const cRow = (y >> 1) * hw;
        const cyW = clamp(sy * 0.5, hy0, hy1 - 1.001);
        for (let x = xs0; x < xe0; x += 2) {
          const sx = bestScale === 1 ? x - dxFull : (x - cxT) * bestScale + cxT - dxFull;
          if (sx < x0 || sx > maxXT) continue;
          const wy = sampleBilinear(yPrevT, width, sx, sy);
          const dy1 = Math.abs(yCurT[rOff + x] - wy);
          const cxC = clamp(sx * 0.5, hx0, hx1 - 1.001);
          const cIdx = cRow + (x >> 1);
          const dc1 = (Math.abs(uCurT[cIdx] - sampleBilinear(uPrevT, hw, cxC, cyW)) +
            Math.abs(vCurT[cIdx] - sampleBilinear(vPrevT, hw, cxC, cyW))) * 0.5;
          const d1 = 0.65 * dy1 + 0.35 * (dc1 * 1.45);
          sumCompT += d1;
          cntCompT++;
          const cW = colToWipe[x];
          colDiffSum[cW] += d1; colPix[cW]++;
          rowDiffSum[ryW] += d1; rowPix[ryW]++;
          const dg1 = (cW + ryW) >> 1;
          const dg2 = ((WIPE_COLS - 1 - cW) + ryW) >> 1;
          diag1DiffSum[dg1] += d1; diag1Pix[dg1]++;
          diag2DiffSum[dg2] += d1; diag2Pix[dg2]++;
        }
      }
      if (cntCompT > 32) {
        finalCompMad = sumCompT / (cntCompT * 255);
      }
      const slab = entry.slab;
      const colOff = entry.off + SLAB_COL_OFF;
      const rowOff = entry.off + SLAB_ROW_OFF;
      const diag1Off = entry.off + SLAB_DIAG1_OFF;
      const diag2Off = entry.off + SLAB_DIAG2_OFF;
      for (let c = 0; c < WIPE_COLS; c++) {
        const v = colPix[c] > 0 ? Math.round(colDiffSum[c] / colPix[c]) : 0;
        slab[colOff + c] = v > 255 ? 255 : v;
      }
      for (let r = 0; r < WIPE_ROWS; r++) {
        const v = rowPix[r] > 0 ? Math.round(rowDiffSum[r] / rowPix[r]) : 0;
        slab[rowOff + r] = v > 255 ? 255 : v;
      }
      for (let d = 0; d < WIPE_DIAG; d++) {
        const v1 = diag1Pix[d] > 0 ? Math.round(diag1DiffSum[d] / diag1Pix[d]) : 0;
        const v2 = diag2Pix[d] > 0 ? Math.round(diag2DiffSum[d] / diag2Pix[d]) : 0;
        slab[diag1Off + d] = v1 > 255 ? 255 : v1;
        slab[diag2Off + d] = v2 > 255 ? 255 : v2;
      }
    }
    entry.hasWarp = true;
    entry.dx = dxFull;
    entry.dy = dyFull;
    entry.scale = bestScale;
    entry.shiftMag = Math.hypot(dxFull, dyFull) + Math.abs(bestScale - 1) * Math.max(aw, ah) * 0.35;
    entry.compMad = finalCompMad;
    entry.texturedCompMad = finalCompMad;
    entry.texturedDualMad = fullObjRes.dual;
    entry.dualMinMad = fullObjRes.dual;
    entry.dualMinBlockMax = -1;
    entry.dualMinBlockP85 = -1;
    entry.compBlockMax = -1;
    entry.dualMinEdgeRatio = 1;
    entry.dualReduction = clamp(1 - fullObjRes.dual / (rawBase + 0.0005), 0, 1);
    return true;
  }

  const { gx, gy, count: blkCount } = scratch.grid;
  const blkDualSum = scratch.blkDualSum;
  const blkCompSum = scratch.blkCompSum;
  const blkDualPix = scratch.blkDualPix;
  const distinctFgMap = scratch.distinctFgMap;
  blkDualSum.fill(0);
  blkCompSum.fill(0);
  blkDualPix.fill(0);
  distinctFgMap.fill(0);

  const isSubpixelWarp = (bestScale !== 1 || dxFull !== Math.floor(dxFull) || dyFull !== Math.floor(dyFull)) &&
    (Math.hypot(dxFull, dyFull) >= 0.25 || bestScale !== 1);
  const cx = (x0 + x1 - 1) * 0.5;
  const cy = (y0 + y1 - 1) * 0.5;
  const padX = Math.max(1, Math.ceil(Math.abs(dxFull)) + (bestScale !== 1 ? 3 : 0));
  const padY = Math.max(1, Math.ceil(Math.abs(dyFull)) + (bestScale !== 1 ? 3 : 0));
  const xs0 = Math.min(x0 + padX, x0 + Math.floor(aw * 0.25));
  const xe0 = Math.max(xs0 + 4, x1 - (xs0 - x0));
  const ys0 = Math.min(y0 + padY, y0 + Math.floor(ah * 0.25));
  const ye0 = Math.max(ys0 + 4, y1 - (ys0 - y0));

  const yPrev = prev.ys, yCur = cur.ys;
  const uPrev = prev.u, uCur = cur.u;
  const vPrev = prev.v, vCur = cur.v;
  const gPrev = prev.grad, gCur = cur.grad;
  const maxX = x1 - 1.001;
  const maxY = y1 - 1.001;

  const marginX = Math.max(6, Math.floor((xe0 - xs0) * 0.22));
  const marginY = Math.max(4, Math.floor((ye0 - ys0) * 0.22));
  const innerX0 = xs0 + marginX;
  const innerX1 = xe0 - marginX;
  const innerY0 = ys0 + marginY;
  const innerY1 = ye0 - marginY;

  let sumRaw = 0;
  let sumRawUnclamped = 0;
  let sumComp = 0;
  let sumDual = 0;
  let sumDualUnclamped = 0;
  let sumMovingRaw = 0;
  let sumMovingDualBT = 0;
  let movingBTCount = 0;
  let sumTexComp = 0;
  let sumTexDual = 0;
  let texCount = 0;
  let sumDualEdge = 0;
  let sumEdgeTotal = 0;
  let warpBetter = 0;
  let movingPixels = 0;
  let borderPixels = 0;
  let borderMoving = 0;
  let borderWarpBetter = 0;
  let distinctFgCount = 0;
  let count = 0;

  const colToBx = scratch.colToBx;
  const colToWipe = scratch.colToWipe;
  const {
    colDiffSum, colPix, rowDiffSum, rowPix,
    diag1DiffSum, diag1Pix, diag2DiffSum, diag2Pix
  } = scratch;
  const doCompWipe = Boolean(entry.rawMad >= 0.012 && entry.slab);
  if (doCompWipe) {
    colDiffSum.fill(0); colPix.fill(0);
    rowDiffSum.fill(0); rowPix.fill(0);
    diag1DiffSum.fill(0); diag1Pix.fill(0);
    diag2DiffSum.fill(0); diag2Pix.fill(0);
  }
  const idxInt = dxFull | 0;
  const idyInt = dyFull | 0;
  // YUV420P 色度为半分辨率，仅在偶数整数平移时亮度与色度均为严格整数偏移；奇数平移走双线性插值避免 0.5px 色度错位。
  const intPanFast = !isSubpixelWarp && bestScale === 1 && (idxInt & 1) === 0 && (idyInt & 1) === 0;

  // 同一列在所有行使用相同的亮度、色度横坐标，先裁掉无法插值的列。
  const { warpX, warpChromaX, chromaDiff } = scratch;
  let startX = xs0, endX = xe0;
  if (intPanFast) {
    startX = Math.max(startX, x0 + idxInt);
    endX = Math.min(endX, x1 + idxInt);
  } else {
    for (let x = xs0; x < xe0; x++) {
      const sx = bestScale === 1 ? x - dxFull : (x - cx) * bestScale + cx - dxFull;
      if (sx < x0) { startX = x + 1; continue; }
      if (sx > maxX) { endX = x; break; }
      warpX[x] = sx;
      warpChromaX[x] = clamp(sx * 0.5, hx0, hx1 - 1.001);
    }
  }
  for (let y = ys0; y < ye0; y++) {
    const sy = bestScale === 1 ? y - dyFull : (y - cy) * bestScale + cy - dyFull;
    if (sy < y0 || sy > maxY) continue;
    const y0i = sy | 0;
    const fy = sy - y0i;
    const fy1 = 1 - fy;
    const r0 = y0i * width;
    const r1 = r0 + width;
    const cy0 = clamp(sy * 0.5, hy0, hy1 - 1.001);
    const cy0i = cy0 | 0;
    const cfy = cy0 - cy0i;
    const cfy1 = 1 - cfy;
    const cr0 = cy0i * hw;
    const cr1 = cr0 + hw;
    const by = Math.min(gy - 1, Math.floor(((y - y0) * gy) / ah));
    const doWipeY = doCompWipe && ((y & 1) === 0);
    const ryW = doWipeY ? Math.min(WIPE_ROWS - 1, Math.floor(((y - y0) * WIPE_ROWS) / ah)) : 0;
    const bRow = by * gx;
    const rowOff = y * width;
    const cRow = (y >> 1) * hw;
    const isBorderY = y < innerY0 || y >= innerY1;

    for (let x = startX; x < endX; x++) {
      const idx = rowOff + x;
      const cIdx = cRow + (x >> 1);
      const curYVal = yCur[idx];
      const curUVal = uCur[cIdx];
      const curVVal = vCur[cIdx];
      const dy0 = Math.abs(curYVal - yPrev[idx]);
      const dc0 = chromaDiff[cIdx] * 0.5;
      const d0 = 0.70 * dy0 + 0.30 * (dc0 * 1.4);

      let wy, wg, wu, wv, d1, d1BT;
      if (intPanFast) {
        const sxI = x - idxInt;
        const sIdx = r0 + sxI;
        wy = yPrev[sIdx];
        wg = gPrev[sIdx];
        const scIdx = cr0 + (sxI >> 1);
        wu = uPrev[scIdx];
        wv = vPrev[scIdx];
        const dy1 = Math.abs(curYVal - wy);
        const dc1 = (Math.abs(curUVal - wu) + Math.abs(curVVal - wv)) * 0.5;
        d1 = 0.70 * dy1 + 0.30 * (dc1 * 1.4);
        d1BT = d1;
      } else {
        const sx = warpX[x];
        const x0i = sx | 0;
        const fx = sx - x0i;
        const fx1 = 1 - fx;
        const x1i = x0i + 1;
        const p00 = yPrev[r0 + x0i];
        const p10 = yPrev[r0 + x1i];
        const p01 = yPrev[r1 + x0i];
        const p11 = yPrev[r1 + x1i];
        wy = (p00 * fx1 + p10 * fx) * fy1 + (p01 * fx1 + p11 * fx) * fy;
        wg = (gPrev[r0 + x0i] * fx1 + gPrev[r0 + x1i] * fx) * fy1 +
          (gPrev[r1 + x0i] * fx1 + gPrev[r1 + x1i] * fx) * fy;
        const cx0 = warpChromaX[x];
        const cx0i = cx0 | 0;
        const cfx = cx0 - cx0i;
        const cfx1 = 1 - cfx;
        const cx1i = cx0i + 1;
        wu = (uPrev[cr0 + cx0i] * cfx1 + uPrev[cr0 + cx1i] * cfx) * cfy1 +
          (uPrev[cr1 + cx0i] * cfx1 + uPrev[cr1 + cx1i] * cfx) * cfy;
        wv = (vPrev[cr0 + cx0i] * cfx1 + vPrev[cr0 + cx1i] * cfx) * cfy1 +
          (vPrev[cr1 + cx0i] * cfx1 + vPrev[cr1 + cx1i] * cfx) * cfy;
        const dy1 = Math.abs(curYVal - wy);
        const dc1 = (Math.abs(curUVal - wu) + Math.abs(curVVal - wv)) * 0.5;
        d1 = 0.70 * dy1 + 0.30 * (dc1 * 1.4);
        d1BT = d1;
        if (isSubpixelWarp) {
          let lo = p00 < p10 ? p00 : p10;
          if (p01 < lo) lo = p01;
          if (p11 < lo) lo = p11;
          let hi = p00 > p10 ? p00 : p10;
          if (p01 > hi) hi = p01;
          if (p11 > hi) hi = p11;
          const dy1BT = curYVal < lo ? lo - curYVal : curYVal > hi ? curYVal - hi : 0;
          const bt = 0.70 * dy1BT + 0.30 * (dc1 * 1.4);
          if (bt < d1BT) d1BT = bt;
        }
      }

      const maxG = gCur[idx] > gPrev[idx] ? gCur[idx] : gPrev[idx];
      const edgeTol = isSubpixelWarp ? Math.min(6, d0 * 0.35, Math.max(gCur[idx], wg) * 0.11) : 0;
      const d0Clean = d0 > 4.5 ? d0 - 2.5 : 0;
      const d1Clean = d1 > 4.5 + edgeTol ? d1 - 2.5 - edgeTol : 0;
      const dDual = d0Clean < d1Clean ? d0Clean : d1Clean;
      const dDualRaw = d0 < d1 ? d0 : d1;
      const dDualBT = d0 < d1BT ? d0 : d1BT;

      const dg0 = Math.abs(gCur[idx] - gPrev[idx]);
      const dg1 = Math.abs(gCur[idx] - wg);
      const dgDual = dg0 < dg1 ? dg0 : dg1;

      sumRaw += d0Clean;
      sumRawUnclamped += d0;
      sumComp += d1;
      sumDual += dDual;
      sumDualUnclamped += dDualRaw;
      if (d0 > 1.8) {
        sumMovingRaw += d0;
        sumMovingDualBT += dDualBT;
        movingBTCount++;
      }
      sumDualEdge += dgDual;
      sumEdgeTotal += gPrev[idx] + gCur[idx];

      if (maxG >= 10) {
        sumTexComp += d1BT;
        sumTexDual += dDualBT;
        texCount++;
        // 独立静止前景特征像素：在抗亚像素插值模糊残差 d1BT 下仍显著错位，而原地几乎不动。
        if (d0 <= 4.0 && d1BT >= d0 + 6.0 && d1BT >= 11.0) {
          distinctFgCount++;
          distinctFgMap[idx] = 1;
        }
      }

      // 相对改善判定：兼顾高速背景与低速 0.5px/帧 背景移动。
      const isMoving = d0 > 2.2;
      const isWarpBetter = isMoving && (d1 + 2.0 < d0 || (d1 < d0 * 0.68 && d0 - d1 >= 1.1));
      if (isMoving) movingPixels++;
      if (isWarpBetter) warpBetter++;

      const isBorder = isBorderY || x < innerX0 || x >= innerX1;
      if (isBorder) {
        borderPixels++;
        if (isMoving) borderMoving++;
        if (isWarpBetter) borderWarpBetter++;
      }

      const b = bRow + colToBx[x];
      blkDualSum[b] += dDual;
      blkCompSum[b] += d1BT;
      blkDualPix[b]++;
      if (doWipeY && ((x & 1) === 0)) {
        const cW = colToWipe[x];
        colDiffSum[cW] += d1; colPix[cW]++;
        rowDiffSum[ryW] += d1; rowPix[ryW]++;
        const dw1 = (cW + ryW) >> 1;
        const dw2 = ((WIPE_COLS - 1 - cW) + ryW) >> 1;
        diag1DiffSum[dw1] += d1; diag1Pix[dw1]++;
        diag2DiffSum[dw2] += d1; diag2Pix[dw2]++;
      }
      count++;
    }
  }

  let dualMinBlockMax = 0;
  let compBlockMax = 0;
  const blockValues = scratch.blockValues;
  let blockCount = 0;
  let highDualBlkCount = 0;
  let highDualBorderCount = 0;
  for (let b = 0; b < blkCount; b++) {
    if (!blkDualPix[b]) continue;
    const invB = 1 / (blkDualPix[b] * 255);
    const val = blkDualSum[b] * invB;
    const cVal = blkCompSum[b] * invB;
    blockValues[blockCount++] = val;
    if (val > dualMinBlockMax) dualMinBlockMax = val;
    if (cVal > compBlockMax) compBlockMax = cVal;
    if (val > 0.005) {
      highDualBlkCount++;
      const br = Math.floor(b / gx), bc = b % gx;
      if (br === 0 || br === gy - 1 || bc === 0 || bc === gx - 1) highDualBorderCount++;
    }
  }
  let dualMinBlockP85 = blockP85(blockValues, blockCount);

  const denom = Math.max(1, count);
  const fullRawMad = sumRaw / (denom * 255);
  const fullRawUnclamped = sumRawUnclamped / (denom * 255);
  let compMad = sumComp / (denom * 255);
  let dualMinMad = sumDual / (denom * 255);
  let dualUnclampedMad = sumDualUnclamped / (denom * 255);
  let texturedCompMad = texCount > 0 ? sumTexComp / (texCount * 255) : compMad;
  let texturedDualMad = texCount > 0 ? sumTexDual / (texCount * 255) : dualUnclampedMad;
  let dualMinEdgeRatio = sumDualEdge / (sumEdgeTotal + 16 * denom);
  let distinctFgDenom = denom;

  // 若单层运动补偿显著压平全局移动背景，以补偿残差覆写共享 Slab 中的四向扫带（支持运动镜头间水平/垂直/斜向擦除检测）。
  const singleCompRedWipe = fullRawUnclamped > 0.002 ? clamp(1 - compMad / (fullRawUnclamped + 0.0005), 0, 1) : 0;
  if (singleCompRedWipe >= 0.28 && entry.rawMad >= 0.012 && entry.slab) {
    const slab = entry.slab;
    const colOff = entry.off + SLAB_COL_OFF;
    const rowOff = entry.off + SLAB_ROW_OFF;
    const diag1Off = entry.off + SLAB_DIAG1_OFF;
    const diag2Off = entry.off + SLAB_DIAG2_OFF;
    for (let c = 0; c < WIPE_COLS; c++) {
      const v = colPix[c] > 0 ? Math.round(colDiffSum[c] / colPix[c]) : 0;
      slab[colOff + c] = v > 255 ? 255 : v;
    }
    for (let r = 0; r < WIPE_ROWS; r++) {
      const v = rowPix[r] > 0 ? Math.round(rowDiffSum[r] / rowPix[r]) : 0;
      slab[rowOff + r] = v > 255 ? 255 : v;
    }
    for (let d = 0; d < WIPE_DIAG; d++) {
      const v1 = diag1Pix[d] > 0 ? Math.round(diag1DiffSum[d] / diag1Pix[d]) : 0;
      const v2 = diag2Pix[d] > 0 ? Math.round(diag2DiffSum[d] / diag2Pix[d]) : 0;
      slab[diag1Off + d] = v1 > 255 ? 255 : v1;
      slab[diag2Off + d] = v2 > 255 ? 255 : v2;
    }
  }

  // 同时取 clean 降幅、低速原始降幅以及运动区域抗模糊降幅，避免静止人物面积较大时拉低低速背景的补偿降幅。
  const cleanRed = fullRawMad > 0.002 ? clamp(1 - dualMinMad / (fullRawMad + 0.0005), 0, 1) : 0;
  const rawRed = fullRawUnclamped > 0.0015 ? clamp(1 - dualUnclampedMad / (fullRawUnclamped + 0.0004), 0, 1) : 0;
  const movingDualRed = movingBTCount >= 32 && sumMovingRaw > 120
    ? clamp(1 - sumMovingDualBT / (sumMovingRaw + 1e-4), 0, 1) : 0;
  let dualReduction = Math.max(cleanRed, rawRed * 0.92, movingDualRed * 0.94);

  let warpBetterFrac = warpBetter / denom;
  let borderWarpFrac = borderPixels > 0 ? borderWarpBetter / borderPixels : 0;
  let borderWarpShare = borderMoving > 12 ? borderWarpBetter / borderMoving : 0;
  let borderMovingShare = movingPixels > 0 ? borderMoving / movingPixels : 0;

  // 双层视差背景二级运动估计（仅在常规单层对齐后仍有大面积贴边高残差块且存在独立错位特征的候选困难帧触发，常规单背景帧零开销）：
  // 识别远景 + 近景双速平移（如列车窗外远山 + 近景护栏），在完全一致的视口内与单层基准比较改善幅度并重算双层联合
  // 补偿残差与独立静止前景证据（同时与两层背景都错位的像素才记为静止前景），防止纯双层视差风景被误认成静止人物或
  // 单层高速背景裁边被误拟合为假第二层。
  if (bestScale === 1 && dualReduction >= 0.42 && (dualMinMad > 0.0014 || dualMinBlockMax > 0.0062) &&
      distinctFgCount >= 40 && highDualBlkCount >= 4 && highDualBorderCount >= 3) {
    const { highBlkMask, ptsX, ptsY, ptsCur, ptsD01 } = scratch;
    highBlkMask.fill(0);
    for (let b = 0; b < blkCount; b++) {
      if (!blkDualPix[b]) continue;
      const v = blkDualSum[b] / (blkDualPix[b] * 255);
      if (v > 0.005) highBlkMask[b] = 1;
    }
    let nPts = 0;
    const hx1p = dxFull * 0.5;
    const hy1p = dyFull * 0.5;
    for (let hy = hy0; hy < hy1; hy++) {
      const by = Math.min(gy - 1, Math.floor((((hy << 1) - y0) * gy) / ah));
      const bRowH = by * gx;
      const hRow = hy * hw;
      for (let hx = hx0; hx < hx1; hx++) {
        const bx = colToBx[hx << 1];
        if (!highBlkMask[bRowH + bx]) continue;
        const cVal = cur.yh[hRow + hx];
        let d01 = Math.abs(cVal - prev.yh[hRow + hx]);
        const sx1 = hx - hx1p, sy1 = hy - hy1p;
        if (sx1 >= hx0 && sx1 <= hx1 - 1.001 && sy1 >= hy0 && sy1 <= hy1 - 1.001) {
          const d1h = Math.abs(cVal - sampleBilinear(prev.yh, hw, sx1, sy1));
          if (d1h < d01) d01 = d1h;
        }
        if (d01 > 3) {
          ptsX[nPts] = hx;
          ptsY[nPts] = hy;
          ptsCur[nPts] = cVal;
          ptsD01[nPts++] = d01;
        }
      }
    }
    if (nPts >= 24) {
      const evalTriHalf = (hx2, hy2) => {
        let sum = 0, used = 0;
        const maxHX = hx1 - 1.001, maxHY = hy1 - 1.001;
        for (let k = 0; k < nPts; k++) {
          const sx = ptsX[k] - hx2, sy = ptsY[k] - hy2;
          if (sx < hx0 || sx > maxHX || sy < hy0 || sy > maxHY) continue;
          const d2 = Math.abs(ptsCur[k] - sampleBilinear(prev.yh, hw, sx, sy));
          sum += d2 < ptsD01[k] ? d2 : ptsD01[k];
          used++;
        }
        return used >= Math.max(16, nPts * 0.40) ? sum / (used * 255) : 1;
      };
      const baseTri = evalTriHalf(0, 0);
      let bestTri = baseTri;
      let bestHx2 = 0, bestHy2 = 0;
      const seen2 = scratch.testedShifts;
      seen2.fill(0);
      const tryCand2 = (hx2, hy2) => {
        if (Math.abs(hx2) > maxHx || Math.abs(hy2) > maxHy) return;
        if (Math.hypot(hx2, hy2) < 0.25 || Math.hypot(hx2 - hx1p, hy2 - hy1p) < 0.25) return;
        const key = shiftKey(hx2, hy2);
        if (seen2[key]) return;
        seen2[key] = 1;
        const sc2 = evalTriHalf(hx2, hy2);
        if (sc2 + 0.0002 < bestTri) {
          bestTri = sc2;
          bestHx2 = hx2;
          bestHy2 = hy2;
        }
      };
      for (const mult of PARALLAX_MULTIPLIERS) {
        tryCand2(hx1p * mult, hy1p * mult);
      }
      for (const step of PARALLAX_AXIS) {
        tryCand2(step, 0);
        tryCand2(0, step);
      }
      if (bestTri < baseTri * 0.65 && (bestHx2 !== 0 || bestHy2 !== 0)) {
        const b2x = bestHx2, b2y = bestHy2;
        for (const [ox, oy] of HALF_NEIGHBORS) {
          tryCand2(b2x + ox, b2y + oy);
        }
        let dx2 = bestHx2 * 2;
        let dy2 = bestHy2 * 2;
        // 全分辨率高残差子集 ±0.5px 精修
        const evalTriFullSub = (tx, ty) => {
          let sum = 0, used = 0;
          for (let y = ys0; y < ye0; y += 2) {
            const by = Math.min(gy - 1, Math.floor(((y - y0) * gy) / ah));
            const bRowF = by * gx;
            const sy2 = y - ty;
            const sy1 = y - dyFull;
            if (sy2 < y0 || sy2 > maxY || sy1 < y0 || sy1 > maxY) continue;
            const rOff = y * width;
            for (let x = xs0; x < xe0; x += 2) {
              if (!highBlkMask[bRowF + colToBx[x]]) continue;
              const sx2 = x - tx;
              const sx1 = x - dxFull;
              if (sx2 < x0 || sx2 > maxX || sx1 < x0 || sx1 > maxX) continue;
              const cv = yCur[rOff + x];
              let dm = Math.abs(cv - yPrev[rOff + x]);
              const d1v = Math.abs(cv - sampleBilinear(yPrev, width, sx1, sy1));
              if (d1v < dm) dm = d1v;
              const d2v = Math.abs(cv - sampleBilinear(yPrev, width, sx2, sy2));
              if (d2v < dm) dm = d2v;
              sum += dm;
              used++;
            }
          }
          return used > 32 ? sum / (used * 255) : 1;
        };
        let bestFull2 = evalTriFullSub(dx2, dy2);
        for (const [ox, oy] of HALF_NEIGHBORS) {
          const nx = dx2 + ox, ny = dy2 + oy;
          if (Math.abs(nx) <= maxDx && Math.abs(ny) <= maxDy) {
            const v2 = evalTriFullSub(nx, ny);
            if (v2 + 0.0001 < bestFull2) { bestFull2 = v2; dx2 = nx; dy2 = ny; }
          }
        }
        if (Math.hypot(dx2, dy2) >= 0.5 && Math.hypot(dx2 - dxFull, dy2 - dyFull) >= 0.5) {
          // 全图三层联合残差验收：在同一裁边视口内同步累计单层基准与三层结果，并重算双层联合补偿残差与独立静止前景。
          const { triBlkSum, triCompBlkSum, baseBlkSum, triBlkPix } = scratch;
          triBlkSum.fill(0);
          triCompBlkSum.fill(0);
          baseBlkSum.fill(0);
          triBlkPix.fill(0);
          const triDistinctFgMap = scratch.triDistinctFgMap;
          triDistinctFgMap.fill(0);
          const isSub2 = dx2 !== Math.floor(dx2) || dy2 !== Math.floor(dy2);
          const padX2 = Math.max(padX, Math.ceil(Math.abs(dx2)));
          const padY2 = Math.max(padY, Math.ceil(Math.abs(dy2)));
          const txs0 = Math.min(x0 + padX2, x0 + Math.floor(aw * 0.25));
          const txe0 = Math.max(txs0 + 4, x1 - (txs0 - x0));
          const tys0 = Math.min(y0 + padY2, y0 + Math.floor(ah * 0.25));
          const tye0 = Math.max(tys0 + 4, y1 - (tys0 - y0));
          let tSumRaw = 0, tSumRawU = 0, tSumComp = 0, tSumDual = 0, tSumDualU = 0, tBaseDualSum = 0;
          let tSumMovRaw = 0, tSumMovBT = 0, tMovCnt = 0;
          let tSumTexComp = 0, tSumTexDual = 0, tTexCnt = 0, tSumDualEdge = 0, tSumEdgeTot = 0;
          let tWarpBetter = 0, tMovPix = 0, tBorderPix = 0, tBorderMov = 0, tBorderWarp = 0;
          let tDistinctFgCount = 0, layer2GainPix = 0;
          let tCount = 0;
          for (let y = tys0; y < tye0; y++) {
            const sy1 = y - dyFull, sy2 = y - dy2;
            if (sy1 < y0 || sy1 > maxY || sy2 < y0 || sy2 > maxY) continue;
            const by = Math.min(gy - 1, Math.floor(((y - y0) * gy) / ah));
            const bRowT = by * gx;
            const rOff = y * width;
            const cRow = (y >> 1) * hw;
            const cy1 = clamp(sy1 * 0.5, hy0, hy1 - 1.001);
            const cy2 = clamp(sy2 * 0.5, hy0, hy1 - 1.001);
            const isBY = y < innerY0 || y >= innerY1;
            const sy1i = sy1 | 0, sy1n = sy1i + 1 < y1 ? sy1i + 1 : sy1i;
            const sy2i = sy2 | 0, sy2n = sy2i + 1 < y1 ? sy2i + 1 : sy2i;
            const r10 = sy1i * width, r11 = sy1n * width;
            const r20 = sy2i * width, r21 = sy2n * width;
            for (let x = txs0; x < txe0; x++) {
              const sx1 = x - dxFull, sx2 = x - dx2;
              if (sx1 < x0 || sx1 > maxX || sx2 < x0 || sx2 > maxX) continue;
              const idx = rOff + x;
              const cIdx = cRow + (x >> 1);
              const curYV = yCur[idx], curUV = uCur[cIdx], curVV = vCur[cIdx];
              const d0 = 0.70 * Math.abs(curYV - yPrev[idx]) + 0.30 * (scratch.chromaDiff[cIdx] * 0.7);
              const wy1 = sampleBilinear(yPrev, width, sx1, sy1);
              const wg1 = sampleBilinear(gPrev, width, sx1, sy1);
              const cx1 = clamp(sx1 * 0.5, hx0, hx1 - 1.001);
              const dc1 = (Math.abs(curUV - sampleBilinear(uPrev, hw, cx1, cy1)) +
                Math.abs(curVV - sampleBilinear(vPrev, hw, cx1, cy1))) * 0.7;
              const d1 = 0.70 * Math.abs(curYV - wy1) + 0.30 * dc1;
              let d1BT = d1;
              if (isSubpixelWarp) {
                const sx1i = sx1 | 0, sx1n = sx1i + 1 < x1 ? sx1i + 1 : sx1i;
                const a00 = yPrev[r10 + sx1i], a10 = yPrev[r10 + sx1n];
                const a01 = yPrev[r11 + sx1i], a11 = yPrev[r11 + sx1n];
                let lo = a00 < a10 ? a00 : a10;
                if (a01 < lo) lo = a01;
                if (a11 < lo) lo = a11;
                let hi = a00 > a10 ? a00 : a10;
                if (a01 > hi) hi = a01;
                if (a11 > hi) hi = a11;
                const dy1BT = curYV < lo ? lo - curYV : curYV > hi ? curYV - hi : 0;
                const bt = 0.70 * dy1BT + 0.30 * dc1;
                if (bt < d1BT) d1BT = bt;
              }
              const wy2 = sampleBilinear(yPrev, width, sx2, sy2);
              const wg2 = sampleBilinear(gPrev, width, sx2, sy2);
              const cx2 = clamp(sx2 * 0.5, hx0, hx1 - 1.001);
              const dc2 = (Math.abs(curUV - sampleBilinear(uPrev, hw, cx2, cy2)) +
                Math.abs(curVV - sampleBilinear(vPrev, hw, cx2, cy2))) * 0.7;
              const d2 = 0.70 * Math.abs(curYV - wy2) + 0.30 * dc2;
              let d2BT = d2;
              if (isSub2) {
                const sx2i = sx2 | 0, sx2n = sx2i + 1 < x1 ? sx2i + 1 : sx2i;
                const b00 = yPrev[r20 + sx2i], b10 = yPrev[r20 + sx2n];
                const b01 = yPrev[r21 + sx2i], b11 = yPrev[r21 + sx2n];
                let lo = b00 < b10 ? b00 : b10;
                if (b01 < lo) lo = b01;
                if (b11 < lo) lo = b11;
                let hi = b00 > b10 ? b00 : b10;
                if (b01 > hi) hi = b01;
                if (b11 > hi) hi = b11;
                const dy2BT = curYV < lo ? lo - curYV : curYV > hi ? curYV - hi : 0;
                const bt = 0.70 * dy2BT + 0.30 * dc2;
                if (bt < d2BT) d2BT = bt;
              }
              const eTol1 = isSubpixelWarp ? Math.min(6, d0 * 0.35, Math.max(gCur[idx], wg1) * 0.11) : 0;
              const eTol2 = isSub2 ? Math.min(6, d0 * 0.35, Math.max(gCur[idx], wg2) * 0.11) : 0;
              const d0C = d0 > 4.5 ? d0 - 2.5 : 0;
              const d1C = d1 > 4.5 + eTol1 ? d1 - 2.5 - eTol1 : 0;
              const d2C = d2 > 4.5 + eTol2 ? d2 - 2.5 - eTol2 : 0;
              const d01C = d0C < d1C ? d0C : d1C;
              const dTri = d2C < d01C ? d2C : d01C;
              if (d2C + 2.0 < d01C && d2C <= 6.0) layer2GainPix++;
              const dBgMin = d1 < d2 ? d1 : d2;
              const dBgMinBT = d1BT < d2BT ? d1BT : d2BT;
              const dTriRaw = d0 < dBgMin ? d0 : dBgMin;
              const dTriBT = d0 < dBgMinBT ? d0 : dBgMinBT;
              const dg0 = Math.abs(gCur[idx] - gPrev[idx]);
              const dg1 = Math.abs(gCur[idx] - wg1);
              const dg2 = Math.abs(gCur[idx] - wg2);
              let dgTri = dg0 < dg1 ? dg0 : dg1;
              if (dg2 < dgTri) dgTri = dg2;
              tSumRaw += d0C;
              tSumRawU += d0;
              tSumComp += dBgMin;
              tSumDual += dTri;
              tBaseDualSum += d01C;
              tSumDualU += dTriRaw;
              if (d0 > 1.8) { tSumMovRaw += d0; tSumMovBT += dTriBT; tMovCnt++; }
              tSumDualEdge += dgTri;
              tSumEdgeTot += gPrev[idx] + gCur[idx];
              const maxG = gCur[idx] > gPrev[idx] ? gCur[idx] : gPrev[idx];
              if (maxG >= 10) {
                tSumTexComp += dBgMinBT;
                tSumTexDual += dTriBT;
                tTexCnt++;
                // 仅当像素原地静止且同时与两层背景运动均产生显著错位时，才认定为独立静止前景特征像素。
                if (d0 <= 4.0 && dBgMinBT >= d0 + 6.0 && dBgMinBT >= 11.0) {
                  tDistinctFgCount++;
                  triDistinctFgMap[idx] = 1;
                }
              }
              const isMov = d0 > 2.2;
              const isWB = isMov && (dBgMin + 2.0 < d0 || (dBgMin < d0 * 0.68 && d0 - dBgMin >= 1.1));
              if (isMov) tMovPix++;
              if (isWB) tWarpBetter++;
              const isB = isBY || x < innerX0 || x >= innerX1;
              if (isB) { tBorderPix++; if (isMov) tBorderMov++; if (isWB) tBorderWarp++; }
              const b = bRowT + colToBx[x];
              triBlkSum[b] += dTri;
              triCompBlkSum[b] += dBgMinBT;
              baseBlkSum[b] += d01C;
              triBlkPix[b]++;
              tCount++;
            }
          }
          if (tCount > 64) {
            let triBlockMax = 0;
            let triCompBlockMax = 0;
            let triCount = 0;
            let improvedBlks = 0;
            let improvedBorderBlks = 0;
            for (let b = 0; b < blkCount; b++) {
              if (!triBlkPix[b]) continue;
              const invB = 1 / (triBlkPix[b] * 255);
              const v = triBlkSum[b] * invB;
              const cv = triCompBlkSum[b] * invB;
              const baseV = baseBlkSum[b] * invB;
              blockValues[triCount++] = v;
              if (v > triBlockMax) triBlockMax = v;
              if (cv > triCompBlockMax) triCompBlockMax = cv;
              if (baseV > 0.005 && v < baseV * 0.55) {
                improvedBlks++;
                const br = Math.floor(b / gx), bc = b % gx;
                if (br === 0 || br === gy - 1 || bc === 0 || bc === gx - 1) improvedBorderBlks++;
              }
            }
            const triMad = tSumDual / (tCount * 255);
            const baseTriMad = tBaseDualSum / (tCount * 255);
            if (improvedBlks >= 4 && improvedBorderBlks >= 3 &&
                layer2GainPix >= Math.max(180, Math.floor(tCount * 0.025)) &&
                triMad <= 0.011 && triBlockMax <= 0.032 &&
                baseTriMad > 0.001 && triMad <= baseTriMad * 0.65) {
              entry.hasWarp2 = true;
              entry.dx2 = dx2;
              entry.dy2 = dy2;
              compMad = tSumComp / (tCount * 255);
              texturedCompMad = tTexCnt > 0 ? tSumTexComp / (tTexCnt * 255) : compMad;
              compBlockMax = triCompBlockMax;
              dualMinMad = triMad;
              dualMinBlockMax = triBlockMax;
              dualMinBlockP85 = blockP85(blockValues, triCount);
              dualUnclampedMad = tSumDualU / (tCount * 255);
              texturedDualMad = tTexCnt > 0 ? tSumTexDual / (tTexCnt * 255) : dualUnclampedMad;
              dualMinEdgeRatio = tSumDualEdge / (tSumEdgeTot + 16 * tCount);
              const tRawM = tSumRaw / (tCount * 255);
              const tRawU = tSumRawU / (tCount * 255);
              const tCleanR = tRawM > 0.002 ? clamp(1 - dualMinMad / (tRawM + 0.0005), 0, 1) : 0;
              const tRawR = tRawU > 0.0015 ? clamp(1 - dualUnclampedMad / (tRawU + 0.0004), 0, 1) : 0;
              const tMovR = tMovCnt >= 32 && tSumMovRaw > 120 ? clamp(1 - tSumMovBT / (tSumMovRaw + 1e-4), 0, 1) : 0;
              dualReduction = Math.max(tCleanR, tRawR * 0.92, tMovR * 0.94);
              warpBetterFrac = tWarpBetter / tCount;
              borderWarpFrac = tBorderPix > 0 ? tBorderWarp / tBorderPix : 0;
              borderWarpShare = tBorderMov > 12 ? tBorderWarp / tBorderMov : 0;
              borderMovingShare = tMovPix > 0 ? tBorderMov / tMovPix : 0;
              blkDualSum.set(triBlkSum);
              blkCompSum.set(triCompBlkSum);
              blkDualPix.set(triBlkPix);
              distinctFgMap.set(triDistinctFgMap);
              distinctFgCount = tDistinctFgCount;
              distinctFgDenom = tCount;
            }
          }
        }
      }
    }
  }

  const shiftMag = Math.hypot(dxFull, dyFull) + Math.abs(bestScale - 1) * Math.max(aw, ah) * 0.35;

  entry.dx = dxFull;
  entry.dy = dyFull;
  entry.scale = bestScale;
  entry.shiftMag = shiftMag;
  entry.hasWarp = true;
  entry.compMad = compMad;
  entry.texturedCompMad = texturedCompMad;
  entry.texturedDualMad = texturedDualMad;
  entry.dualMinMad = dualMinMad;
  entry.dualMinBlockMax = dualMinBlockMax;
  entry.dualMinBlockP85 = dualMinBlockP85;
  entry.compBlockMax = compBlockMax;
  entry.dualMinEdgeRatio = dualMinEdgeRatio;
  entry.dualReduction = dualReduction;
  entry.warpBetterFrac = warpBetterFrac;
  entry.borderWarpFrac = borderWarpFrac;
  entry.borderWarpShare = borderWarpShare;
  entry.borderMovingShare = borderMovingShare;
  entry.distinctFgFrac = distinctFgCount / distinctFgDenom;
  entry.distinctFgCount = distinctFgCount;
  return true;
}

/**
 * 2D 实心外伸肢体检测器（四帧时间流对称守恒 prev2 -> prev -> cur -> next）：
 * 利用 2x2 抗锯齿包络 + 双向时间流守恒，严格区分高速背景露底（cur 随背景继续移入 next）、迎风遮挡
 * （prev 来自 prev2 背景）与轮廓外伸出/缩回/摆动的肢体动作；仅在未拦截且存在轮廓周边高残差块的候选帧触发。
 */
function detectProtrudingLimb(prev2, prev, cur, next, width, height, rect, entry, prevDualBlk, nextDualBlk, fgBox, staticMap, pairStatic, blkDualSum, blkCompSum, blkDualPix, scratch) {
  const { x0, y0, x1, y1 } = rect;
  const aw = x1 - x0;
  const ah = y1 - y0;
  const hw = width >> 1;
  const maxX = x1 - 1.001;
  const maxY = y1 - 1.001;
  const dx = entry.dx;
  const dy = entry.dy;
  const hasWarp2 = Boolean(entry.hasWarp2);
  const dx2 = hasWarp2 ? entry.dx2 : 0;
  const dy2 = hasWarp2 ? entry.dy2 : 0;
  const uPrev = prev.u, vPrev = prev.v;
  const uCur = cur.u, vCur = cur.v;
  const { gx, gy, count: blkCount } = scratch.grid;
  const hx0O = x0 >> 1, hx1O = x1 >> 1;
  const hy0O = y0 >> 1, hy1O = y1 >> 1;
  const maxPosX = hasWarp2 ? Math.max(dx, dx2) : dx;
  const minNegX = hasWarp2 ? Math.min(dx, dx2) : dx;
  const maxPosY = hasWarp2 ? Math.max(dy, dy2) : dy;
  const minNegY = hasWarp2 ? Math.min(dy, dy2) : dy;
  const inL = maxPosX > 0 ? Math.min(12, Math.ceil(maxPosX) + 2) : 1;
  const inR = minNegX < 0 ? Math.min(12, Math.ceil(-minNegX) + 2) : 1;
  const inT = maxPosY > 0 ? Math.min(10, Math.ceil(maxPosY) + 2) : 1;
  const inB = minNegY < 0 ? Math.min(10, Math.ceil(-minNegY) + 2) : 1;
  const limX0 = Math.max(x0 + inL, fgBox.fgMinX - 18);
  const limX1 = Math.min(x1 - inR, fgBox.fgMaxX + 19);
  const limY0 = Math.max(y0 + inT, fgBox.fgMinY - 14);
  const limY1 = Math.min(y1 - inB, fgBox.fgMaxY + 15);
  // 收集轮廓外扩邻域内的活跃块：手臂伸出时 dVal 升高；单层背景下手臂缩回时 cur 恢复为背景导致 d1/dDual 接近 0，
  // 仅当上一帧出现中等残差外伸（0.011 <= prevDualBlk < 0.0555，排除全身大换姿后首张重复帧与双层视差接缝）时补扫邻接缩回块。
  const scanRetractBox = !hasWarp2 && prevDualBlk >= 0.011 && prevDualBlk < 0.0555;
  const includeCompBlks = entry.dualMinBlockMax >= 0.018;
  let ox0 = limX1, ox1 = limX0, oy0 = limY1, oy1 = limY0;
  const highBlkM = scratch.limbHighBlk;
  highBlkM.fill(0);
  for (let b = 0; b < blkCount; b++) {
    if (!blkDualPix[b]) continue;
    const invB = 1 / (blkDualPix[b] * 255);
    const dVal = blkDualSum[b] * invB;
    const cVal = blkCompSum[b] * invB;
    if (!scanRetractBox && dVal < 0.011 && !(includeCompBlks && cVal >= 0.022)) continue;
    const br = Math.floor(b / gx), bc = b % gx;
    const bx0 = x0 + Math.floor((bc * aw) / gx);
    const bx1 = x0 + Math.ceil(((bc + 1) * aw) / gx);
    const by0 = y0 + Math.floor((br * ah) / gy);
    const by1 = y0 + Math.ceil(((br + 1) * ah) / gy);
    const cx0 = Math.max(limX0, bx0), cx1 = Math.min(limX1, bx1);
    const cy0 = Math.max(limY0, by0), cy1 = Math.min(limY1, by1);
    if (cx1 > cx0 && cy1 > cy0) {
      highBlkM[b] = 1;
      if (cx0 < ox0) ox0 = cx0;
      if (cx1 > ox1) ox1 = cx1;
      if (cy0 < oy0) oy0 = cy0;
      if (cy1 > oy1) oy1 = cy1;
    }
  }
  if (ox1 - ox0 < 4 || oy1 - oy0 < 4) return null;

  const limbFlag = scratch.laFlag;
  const limbVis = scratch.visited;
  const limbQ = scratch.laQueue;
  const limbMag = scratch.laMag;
  limbFlag.fill(0, 0, width * height);
  // A delayed limb check can use the previous crop. Preserve the current frame's column map.
  let colToBxL = scratch.colToBx;
  if (scratch.lutX0 !== x0 || scratch.lutX1 !== x1) {
    colToBxL = scratch.limbColToBx;
    for (let x = x0; x < x1; x++) {
      colToBxL[x] = Math.min(gx - 1, Math.floor(((x - x0) * gx) / aw));
    }
  }
  const envMatchY = (plane, sx, sy, val, tol, vx, vy) => {
    const rx = clamp(Math.round(sx), x0, x1 - 1);
    const ry = clamp(Math.round(sy), y0, y1 - 1);
    const padX = vx !== 0 && (hasWarp2 || vx !== Math.floor(vx) || (Math.abs(vx) & 1) === 1);
    const padY = vy !== 0 && (hasWarp2 || vy !== Math.floor(vy) || (Math.abs(vy) & 1) === 1);
    const xa = padX && rx > x0 ? rx - 1 : rx;
    const xb = padX && rx + 1 < x1 ? rx + 1 : rx;
    const ya = padY && ry > y0 ? ry - 1 : ry;
    const yb = padY && ry + 1 < y1 ? ry + 1 : ry;
    let lo = 255, hi = 0;
    for (let yy = ya; yy <= yb; yy++) {
      const ro = yy * width;
      for (let xx = xa; xx <= xb; xx++) {
        const v = plane[ro + xx];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    return val >= lo - tol && val <= hi + tol;
  };
  const envMatchChroma = (pU, pV, sx, sy, uVal, vVal, tol) => {
    const cx = clamp(sx * 0.5, hx0O, hx1O - 1.001);
    const cy = clamp(sy * 0.5, hy0O, hy1O - 1.001);
    const x0i = clamp(Math.floor(cx), hx0O, hx1O - 1);
    const y0i = clamp(Math.floor(cy), hy0O, hy1O - 1);
    const x1i = x0i + 1 < hx1O ? x0i + 1 : x0i;
    const y1i = y0i + 1 < hy1O ? y0i + 1 : y0i;
    const u00 = pU[y0i * hw + x0i], u10 = pU[y0i * hw + x1i];
    const u01 = pU[y1i * hw + x0i], u11 = pU[y1i * hw + x1i];
    let ulo = u00 < u10 ? u00 : u10;
    if (u01 < ulo) ulo = u01;
    if (u11 < ulo) ulo = u11;
    let uhi = u00 > u10 ? u00 : u10;
    if (u01 > uhi) uhi = u01;
    if (u11 > uhi) uhi = u11;
    if (uVal < ulo - tol || uVal > uhi + tol) return false;
    const v00 = pV[y0i * hw + x0i], v10 = pV[y0i * hw + x1i];
    const v01 = pV[y1i * hw + x0i], v11 = pV[y1i * hw + x1i];
    let vlo = v00 < v10 ? v00 : v10;
    if (v01 < vlo) vlo = v01;
    if (v11 < vlo) vlo = v11;
    let vhi = v00 > v10 ? v00 : v10;
    if (v01 > vhi) vhi = v01;
    if (v11 > vhi) vhi = v11;
    return vVal >= vlo - tol && vVal <= vhi + tol;
  };
  const nearPoseChange = prevDualBlk >= 0.0555 || nextDualBlk >= 0.0555;
  const isFgStatic = (sIdx, sx, sy, vx, vy) => {
    if (staticMap[sIdx]) return true;
    if (!pairStatic[sIdx]) return false;
    // 紧邻全身大换姿的重复帧中，新姿势静止手臂尚未汇入多帧 panAnchor 的 staticMap，直接信任两帧静止掩码 pairStatic；
    // 双层视差常规帧仅认稳定 staticMap（避免两层异速背景互相误判错位）；单层常规帧接受与背景平移明确错位的静止前景。
    if (nearPoseChange) return true;
    if (hasWarp2) return false;
    const px = sx - vx, py = sy - vy;
    if (px < x0 || px > maxX || py < y0 || py > maxY) return false;
    return !envMatchY(prev.y, px, py, cur.y[sIdx], 10, vx, vy);
  };
  const matchesBgLayer = (col, row, idx, cIdx, vx, vy, needChroma) => {
    let srcStat = false, fwdStat = false;
    let backOk = false, fwdOk = false;
    const sxB = col - vx, syB = row - vy;
    if (sxB >= x0 && sxB <= maxX && syB >= y0 && syB <= maxY) {
      const rxB = clamp(Math.round(sxB), x0, x1 - 1);
      const ryB = clamp(Math.round(syB), y0, y1 - 1);
      const sIdx = ryB * width + rxB;
      srcStat = isFgStatic(sIdx, rxB, ryB, vx, vy);
      if (!srcStat) {
        backOk = envMatchY(prev.y, sxB, syB, cur.y[idx], 18, vx, vy) &&
          (!needChroma || envMatchChroma(uPrev, vPrev, sxB, syB, uCur[cIdx], vCur[cIdx], 8.0));
      }
    } else {
      return true;
    }
    const sxF = col + vx, syF = row + vy;
    if (sxF >= x0 && sxF <= maxX && syF >= y0 && syF <= maxY) {
      const rxF = clamp(Math.round(sxF), x0, x1 - 1);
      const ryF = clamp(Math.round(syF), y0, y1 - 1);
      const fIdx = ryF * width + rxF;
      fwdStat = isFgStatic(fIdx, rxF, ryF, vx, vy);
      if (!fwdStat) {
        fwdOk = envMatchY(cur.y, sxF, syF, prev.y[idx], 18, vx, vy) &&
          (!needChroma || envMatchChroma(uCur, vCur, sxF, syF, uPrev[cIdx], vPrev[cIdx], 8.0));
      }
    } else {
      return true;
    }
    if ((backOk && fwdOk) || (srcStat && fwdStat)) return true;
    // 1) 背风侧：若 prev 移走（fwdOk）且后方为静物（srcStat），向下一帧 next 验证 cur 是否继续随背景移走；
    //    片尾无 next、前方再遇静物或下一帧发生大幅换姿（nextDualBlk >= 0.0555）导致 sxF 被新姿势遮挡时保守放行。
    if (fwdOk && srcStat) {
      if (!next || fwdStat || nextDualBlk >= 0.0555) return true;
      const curMovesToNext = envMatchY(next.y, sxF, syF, cur.y[idx], 18, vx, vy) &&
        (!needChroma || envMatchChroma(next.u, next.v, sxF, syF, uCur[cIdx], vCur[cIdx], 8.0));
      if (curMovesToNext) return true;
    }
    // 2) 迎风/缩回侧：若 cur 来自背景（backOk），向前一帧 prev2 验证 prev 是否同样来自背景；
    //    上一帧发生大幅全身换姿（prevDualBlk >= 0.0555）导致 prev2 被旧姿势遮挡时豁免 prev2 检查，
    //    防止一拍二/拍三大换姿后首张重复帧误报，同时确保常规/高速背景下交替伸缩手臂每帧受检。
    if (backOk) {
      if (!prev2 || prevDualBlk >= 0.0555) return true;
      const prevWasBg = envMatchY(prev2.y, sxB, syB, prev.y[idx], 18, vx, vy) &&
        (!needChroma || envMatchChroma(prev2.u, prev2.v, sxB, syB, uPrev[cIdx], vPrev[cIdx], 8.0));
      if (prevWasBg) return true;
    }
    return false;
  };
  let candCnt = 0;
  for (let row = oy0; row < oy1; row++) {
    const by = Math.min(gy - 1, Math.floor(((row - y0) * gy) / ah));
    const bRowL = by * gx;
    const rOff = row * width;
    const cOff = (row >> 1) * hw;
    for (let col = ox0; col < ox1; col++) {
      if (!highBlkM[bRowL + colToBxL[col]]) continue;
      const idx = rOff + col;
      if (staticMap[idx]) continue;
      const cIdx = cOff + (col >> 1);
      const ady = Math.abs(cur.y[idx] - prev.y[idx]);
      const adc = (Math.abs(uCur[cIdx] - uPrev[cIdx]) + Math.abs(vCur[cIdx] - vPrev[cIdx])) * 0.5;
      if (ady < 16 && adc < 8.0) continue;
      const needChroma = ady < 16 || (ady < 36 && adc >= 10.5);
      if (matchesBgLayer(col, row, idx, cIdx, dx, dy, needChroma)) continue;
      if (hasWarp2 && matchesBgLayer(col, row, idx, cIdx, dx2, dy2, needChroma)) continue;
      if (hasWarp2 && row > y0 + 1 && row + 2 < y1) {
        let splitSeam = false;
        for (let off = 1; off <= 2 && !splitSeam; off++) {
          const upIdx = idx - width * off, dnIdx = idx + width * off;
          const upC = ((row - off) >> 1) * hw + (col >> 1);
          const dnC = ((row + off) >> 1) * hw + (col >> 1);
          splitSeam =
            (matchesBgLayer(col, row - off, upIdx, upC, dx, dy, false) && matchesBgLayer(col, row + off, dnIdx, dnC, dx2, dy2, false)) ||
            (matchesBgLayer(col, row - off, upIdx, upC, dx2, dy2, false) && matchesBgLayer(col, row + off, dnIdx, dnC, dx, dy, false));
        }
        if (splitSeam) continue;
      }
      limbFlag[idx] = 1;
      const amp = Math.max(ady, Math.round(adc * 1.5));
      limbMag[idx] = amp > 255 ? 255 : amp;
      candCnt++;
    }
  }
  if (candCnt < 14) return null;
  limbVis.fill(0);
  for (let row = oy0; row < oy1; row++) {
    const rOff = row * width;
    for (let col = ox0; col < ox1; col++) {
      const start = rOff + col;
      if (!limbFlag[start] || limbVis[start]) continue;
      let head = 0, tail = 0;
      let core2x2 = 0, cPeak = 0, cSumAmp = 0, touchesStatic = 0;
      limbVis[start] = 1;
      limbQ[tail++] = start;
      while (head < tail) {
        const idx = limbQ[head++];
        const x = idx % width;
        const y = (idx - x) / width;
        const m = limbMag[idx];
        if (m > cPeak) cPeak = m;
        cSumAmp += m;
        if (x + 1 < ox1 && y + 1 < oy1 &&
            limbFlag[idx + 1] && limbFlag[idx + width] && limbFlag[idx + width + 1]) {
          core2x2++;
        }
        if (!touchesStatic) {
          for (let oy = -2; oy <= 2 && !touchesStatic; oy++) {
            const ny = y + oy;
            if (ny < y0 || ny >= y1) continue;
            const nr = ny * width;
            for (let ox = -2; ox <= 2; ox++) {
              const nx = x + ox;
              if (nx >= x0 && nx < x1 && staticMap[nr + nx]) { touchesStatic = 1; break; }
            }
          }
        }
        for (let oy = -1; oy <= 1; oy++) {
          const ny = y + oy;
          if (ny < oy0 || ny >= oy1) continue;
          const nr = ny * width;
          for (let ox = -1; ox <= 1; ox++) {
            if (ox === 0 && oy === 0) continue;
            const nx = x + ox;
            if (nx < ox0 || nx >= ox1) continue;
            const nb = nr + nx;
            if (limbFlag[nb] && !limbVis[nb]) {
              limbVis[nb] = 1;
              limbQ[tail++] = nb;
            }
          }
        }
      }
      if (touchesStatic && tail >= 14 && cPeak >= 18 && cSumAmp / tail >= 14 &&
          (core2x2 >= 6 || (core2x2 >= 5 && cPeak >= 80 && cSumAmp / tail >= 50) ||
           (core2x2 >= 4 && tail >= 20 && cPeak >= 110 && cSumAmp / tail >= 70))) {
        return {
          noiseP75: 0,
          maxCluster: tail,
          clusterCount: 1,
          totalPixels: tail,
          peakDiff: cPeak,
          energy: cSumAmp
        };
      }
    }
  }
  return null;
}

/**
 * 全分析分辨率 (160x90) 有效画幅内的静态前景剪影、多帧累计平移分离与双尺度主体内部局部动作复核。
 * 支持上下/左右黑边、偏离中心与中远景小人物、慢速/带噪累计背景移动以及高速非平移背景（速度线/火焰/飘雪）。
 */
function analyzeStaticSilhouette(prev, cur, panAnchor, cumMotion, width, height, rect, entry, profile, scratch, hiScale = 1, prev2 = null, prevDualBlk = 0) {
  const hw = width >> 1;
  const { x0, y0, x1, y1 } = rect;
  const aw = x1 - x0;
  const ah = y1 - y0;
  const activePixels = Math.max(1, aw * ah);

  const yPrev = prev.ys, yCur = cur.ys;
  const uCur = cur.u, vCur = cur.v;
  const gPrev = prev.grad, gCur = cur.grad;
  const hasCumPan = Boolean(panAnchor && cumMotion && cumMotion.shiftMag >= 1.25);
  const yAnc = panAnchor ? panAnchor.ys : null;
  const uAnc = panAnchor ? panAnchor.u : null;
  const vAnc = panAnchor ? panAnchor.v : null;
  const cumDx = hasCumPan ? cumMotion.dx : 0;
  const cumDy = hasCumPan ? cumMotion.dy : 0;
  const cumSc = hasCumPan ? cumMotion.scale : 1;

  const hasWarp = Boolean(entry.hasWarp && entry.dualReduction >= 0.38);
  const dx = hasWarp ? entry.dx : 0;
  const dy = hasWarp ? entry.dy : 0;
  const sc = hasWarp ? entry.scale : 1;
  const cx = (x0 + x1 - 1) * 0.5;
  const cy = (y0 + y1 - 1) * 0.5;
  const maxX = x1 - 1.001;
  const maxY = y1 - 1.001;
  const distinctFgMap = scratch.distinctFgMap;

  // 极速边界运动预检（仅扫描 4 条边界）：
  // 仅当既非刚体背景平移、低边缘背景占比不高，且画面四边确实几乎全静（< 12%）时才早退，避免误跳过稀疏飘雪或细速度线。
  const preEffPanBlk = hasWarp && entry.dualMinBlockP85 >= 0 && Math.hypot(dx, dy) >= 7.0
    ? entry.dualMinBlockP85 : entry.dualMinBlockMax;
  const canPanPass = hasWarp && entry.dualReduction >= 0.38 && preEffPanBlk >= 0 && preEffPanBlk <= 0.048;
  if (!canPanPass && entry.bgChangeShare < 0.45 && entry.changedBlockFrac <= 0.28) {
    let bMoved = 0, bTotal = 0;
    let rMoved = 0, rTotal = 0;
    const topOff = y0 * width;
    const botOff = (y1 - 1) * width;
    for (let col = x0; col < x1; col += 2) {
      bTotal += 2;
      rTotal++;
      if (Math.abs(yCur[topOff + col] - yPrev[topOff + col]) > 4) { bMoved++; rMoved++; }
      if (Math.abs(yCur[botOff + col] - yPrev[botOff + col]) > 4) bMoved++;
    }
    for (let row = y0 + 2; row < y1 - 1; row += 2) {
      const rOff = row * width;
      bTotal += 2;
      rTotal += 2;
      if (Math.abs(yCur[rOff + x0] - yPrev[rOff + x0]) > 4) { bMoved++; rMoved++; }
      if (Math.abs(yCur[rOff + x1 - 1] - yPrev[rOff + x1 - 1]) > 4) { bMoved++; rMoved++; }
    }
    const borderRate = bTotal > 0 ? bMoved / bTotal : 0;
    const rimRate = rTotal > 0 ? rMoved / rTotal : 0;
    if (borderRate < 0.12 && rimRate < 0.14) {
      entry.hasSilhouette = false;
      return;
    }
  }

  // 估计平滑图上的镜头底噪（25% 低分位），在高颗粒/高噪点素材下自适应放宽静点判定，防止静止人物被噪声打碎。
  const noiseHist = scratch.laHistAbs;
  noiseHist.fill(0);
  let nSamples = 0;
  for (let row = y0; row < y1; row += 3) {
    const rOff = row * width;
    for (let col = x0; col < x1; col += 3) {
      const i = rOff + col;
      const d = yCur[i] >= yPrev[i] ? yCur[i] - yPrev[i] : yPrev[i] - yCur[i];
      noiseHist[d < 63 ? d : 63]++;
      nSamples++;
    }
  }
  let silNoiseP25 = 0;
  if (nSamples > 16) {
    let acc = 0;
    const tgt = Math.floor(nSamples * 0.25);
    for (let v = 0; v < 64; v++) {
      acc += noiseHist[v];
      if (acc >= tgt) { silNoiseP25 = v; break; }
    }
  }
  const staticTol = clamp(Math.round(silNoiseP25 * 1.5) + 5, 5, 10);
  const ancTol = staticTol + 3;

  const pairStatic = scratch.pairStatic;
  const rawStatic = scratch.rawStatic;
  const staticMap = scratch.staticMap;
  const pairStaticClean = scratch.pairStaticClean;
  const extMotion = scratch.extMotion;
  pairStatic.fill(0);
  rawStatic.fill(0);
  staticMap.fill(0);
  pairStaticClean.fill(0);
  extMotion.fill(0);

  // 利用多帧稳定平移锚点（累计位移 >= 1.25px）辨别真正静止的人物与慢速 0.5px 平移纯风景。
  let ancBgMoved = 0;
  for (let row = y0; row < y1; row++) {
    const rOff = row * width;
    const cOff = (row >> 1) * hw;
    for (let col = x0; col < x1; col++) {
      const i = rOff + col;
      const cIdx = cOff + (col >> 1);
      const dY = Math.abs(yCur[i] - yPrev[i]);
      const dC = scratch.chromaDiff[cIdx] * 0.5;
      let ancOk = true;
      if (yAnc) {
        const adY = Math.abs(yCur[i] - yAnc[i]);
        const adC = (Math.abs(uCur[cIdx] - uAnc[cIdx]) + Math.abs(vCur[cIdx] - vAnc[cIdx])) * 0.5;
        if (adY > ancTol || adC > ancTol) {
          ancOk = false;
          if (adY > ancTol + 2 || adC > ancTol + 2) ancBgMoved++;
        }
      }
      if (dY <= staticTol && dC <= staticTol) {
        pairStatic[i] = 1;
        if (ancOk) rawStatic[i] = 1;
      }
    }
  }

  // 轻量 4-邻域去孤立静点，同时保留主体内部运动空洞。
  for (let row = y0; row < y1; row++) {
    const rOff = row * width;
    for (let col = x0; col < x1; col++) {
      const i = rOff + col;
      if (rawStatic[i]) {
        let nb = 0;
        if (col > x0 && rawStatic[i - 1]) nb++;
        if (col + 1 < x1 && rawStatic[i + 1]) nb++;
        if (row > y0 && rawStatic[i - width]) nb++;
        if (row + 1 < y1 && rawStatic[i + width]) nb++;
        if (nb >= 2) staticMap[i] = 1;
      }
      if (pairStatic[i]) {
        let nb = 0;
        if (col > x0 && pairStatic[i - 1]) nb++;
        if (col + 1 < x1 && pairStatic[i + 1]) nb++;
        if (row > y0 && pairStatic[i - width]) nb++;
        if (row + 1 < y1 && pairStatic[i + width]) nb++;
        if (nb >= 2) pairStaticClean[i] = 1;
      }
    }
  }

  // 1) 从有效画幅 activeRect 的四条边做 4-连通 BFS 提取外部背景运动掩码：
  const queue = scratch.bfsQueue;
  let qHead = 0, qTail = 0;
  let rimTotal = 0, rimMoving = 0;
  let borderTotal = 0, borderMoving = 0;

  const hasWarp2 = Boolean(hasWarp && entry.hasWarp2);
  const dx2 = hasWarp2 ? entry.dx2 : 0;
  const dy2 = hasWarp2 ? entry.dy2 : 0;
  const fastBgPan = hasWarp && sc === 1 && (Math.hypot(dx, dy) >= 7.0 || (hasWarp2 && Math.hypot(dx2, dy2) >= 7.0));
  const checkShiftSeed = (i, col, row, vx, vy, scVal) => {
    if (scVal === 1 && Number.isInteger(vx) && Number.isInteger(vy)) {
      const offset = vy * width + vx;
      if (col - vx >= x0 && col - vx <= maxX && row - vy >= y0 && row - vy <= maxY &&
          !pairStatic[i - offset] && Math.abs(cur.y[i] - prev.y[i - offset]) <= 22) return true;
      return col + vx >= x0 && col + vx <= maxX && row + vy >= y0 && row + vy <= maxY &&
        !pairStatic[i + offset] && Math.abs(cur.y[i + offset] - prev.y[i]) <= 22;
    }
    const sxB = scVal === 1 ? col - vx : (col - cx) * scVal + cx - vx;
    const syB = scVal === 1 ? row - vy : (row - cy) * scVal + cy - vy;
    if (sxB >= x0 && sxB <= maxX && syB >= y0 && syB <= maxY) {
      const srcIdx = clamp(Math.round(syB), y0, y1 - 1) * width + clamp(Math.round(sxB), x0, x1 - 1);
      if (!pairStatic[srcIdx] && Math.abs(cur.y[i] - sampleBilinear(prev.y, width, sxB, syB)) <= 22) return true;
    }
    const sxF = scVal === 1 ? col + vx : (col - cx) / scVal + cx + vx;
    const syF = scVal === 1 ? row + vy : (row - cy) / scVal + cy + vy;
    if (sxF >= x0 && sxF <= maxX && syF >= y0 && syF <= maxY) {
      const fwdIdx = clamp(Math.round(syF), y0, y1 - 1) * width + clamp(Math.round(sxF), x0, x1 - 1);
      if (!pairStatic[fwdIdx] && Math.abs(sampleBilinear(cur.y, width, sxF, syF) - prev.y[i]) <= 22) return true;
    }
    return false;
  };
  const isBgSeed = i => {
    if (staticMap[i]) return false;
    if (!hasWarp) return true;
    const d0 = Math.abs(cur.y[i] - prev.y[i]);
    if (d0 <= 26) return true;
    // 高速背景平移（含双层视差近景高速层）时，人物凹槽/腋下可能同时被躯干与手臂遮挡（双重遮挡露底），
    // 允许中等对比度非静止背景漫水连通（staticMap 保护静止人物内部；外伸肢体由下方 2D 实心外伸肢体检测器独立捕获）。
    if (fastBgPan && d0 <= 52) return true;
    const col = i % width;
    const row = (i - col) / width;
    if (checkShiftSeed(i, col, row, dx, dy, sc)) return true;
    if (hasWarp2 && checkShiftSeed(i, col, row, dx2, dy2, 1)) return true;
    return false;
  };

  for (let row = y0; row < y1; row++) {
    const isTop = row === y0;
    const isBottom = row === y1 - 1;
    const stride = isTop || isBottom ? 1 : Math.max(1, x1 - x0 - 1);
    for (let col = x0; col < x1; col += stride) {
      const isLeft = col === x0;
      const isRight = col === x1 - 1;
      const i = row * width + col;
      const moving = isBgSeed(i);
      borderTotal++;
      if (moving) {
        borderMoving++;
        if (!extMotion[i]) {
          extMotion[i] = 1;
          queue[qTail++] = i;
        }
      }
      if (isTop || isLeft || isRight) {
        rimTotal++;
        if (moving) rimMoving++;
      }
    }
  }

  // 1px 定向镂空背景缝隙判据（使用未平滑原图 prev.y/cur.y，免疫 3x3 平滑 ys 从缝内移动亮窗向两侧黑线渗色）：
  // 水平细缝（extMotion=2）要求上下两行在未平滑原图上均静止且与邻行构成强水平边界，仅沿左右切向穿透、绝不向上下拐弯；
  // 竖直细缝（extMotion=3）要求左右两列在未平滑原图上均静止且与邻列构成强竖直边界，仅沿上下切向穿透、绝不向左右拐弯。
  // 既可畅通穿过缝内偶发同色背景区（不被暗墙栓塞），又因人脸竖直轮廓线与平坦皮肤垂直差均为 0 而完全无法钻入人脸内部。
  const isHorizGap = (i, y) => {
    if (!hasWarp || y < y0 + 2 || y + 2 >= y1) return false;
    const up = i - width, dn = i + width;
    if (Math.abs(cur.y[up] - prev.y[up]) > 8 || Math.abs(cur.y[dn] - prev.y[dn]) > 8) return false;
    const upEdgeP = Math.max(Math.abs(prev.y[up] - prev.y[up - width]), Math.abs(prev.y[up] - prev.y[i]));
    const upEdgeC = Math.max(Math.abs(cur.y[up] - cur.y[up - width]), Math.abs(cur.y[up] - cur.y[i]));
    const dnEdgeP = Math.max(Math.abs(prev.y[dn] - prev.y[dn + width]), Math.abs(prev.y[dn] - prev.y[i]));
    const dnEdgeC = Math.max(Math.abs(cur.y[dn] - cur.y[dn + width]), Math.abs(cur.y[dn] - cur.y[i]));
    return upEdgeP >= 18 && upEdgeC >= 18 && dnEdgeP >= 18 && dnEdgeC >= 18;
  };
  const isVertGap = (i, x) => {
    if (!hasWarp || x < x0 + 2 || x + 2 >= x1) return false;
    const lt = i - 1, rt = i + 1;
    if (Math.abs(cur.y[lt] - prev.y[lt]) > 8 || Math.abs(cur.y[rt] - prev.y[rt]) > 8) return false;
    const ltEdgeP = Math.max(Math.abs(prev.y[lt] - prev.y[lt - 1]), Math.abs(prev.y[lt] - prev.y[i]));
    const ltEdgeC = Math.max(Math.abs(cur.y[lt] - cur.y[lt - 1]), Math.abs(cur.y[lt] - cur.y[i]));
    const rtEdgeP = Math.max(Math.abs(prev.y[rt] - prev.y[rt + 1]), Math.abs(prev.y[rt] - prev.y[i]));
    const rtEdgeC = Math.max(Math.abs(cur.y[rt] - cur.y[rt + 1]), Math.abs(cur.y[rt] - cur.y[i]));
    return ltEdgeP >= 18 && ltEdgeC >= 18 && rtEdgeP >= 18 && rtEdgeC >= 18;
  };

  while (qHead < qTail) {
    const idx = queue[qHead++];
    const kind = extMotion[idx];
    const x = idx % width;
    const y = (idx - x) / width;
    if (kind === 1 || kind === 2) {
      if (x > x0) {
        const nb = idx - 1;
        if (!extMotion[nb]) {
          if (kind === 1 && isBgSeed(nb)) { extMotion[nb] = 1; queue[qTail++] = nb; }
          else if (isHorizGap(nb, y)) { extMotion[nb] = 2; queue[qTail++] = nb; }
        }
      }
      if (x + 1 < x1) {
        const nb = idx + 1;
        if (!extMotion[nb]) {
          if (kind === 1 && isBgSeed(nb)) { extMotion[nb] = 1; queue[qTail++] = nb; }
          else if (isHorizGap(nb, y)) { extMotion[nb] = 2; queue[qTail++] = nb; }
        }
      }
    }
    if (kind === 1 || kind === 3) {
      if (y > y0) {
        const nb = idx - width;
        if (!extMotion[nb]) {
          if (kind === 1 && isBgSeed(nb)) { extMotion[nb] = 1; queue[qTail++] = nb; }
          else if (isVertGap(nb, x)) { extMotion[nb] = 3; queue[qTail++] = nb; }
        }
      }
      if (y + 1 < y1) {
        const nb = idx + width;
        if (!extMotion[nb]) {
          if (kind === 1 && isBgSeed(nb)) { extMotion[nb] = 1; queue[qTail++] = nb; }
          else if (isVertGap(nb, x)) { extMotion[nb] = 3; queue[qTail++] = nb; }
        }
      }
    }
  }

  const bgMotionFrac = qTail / activePixels;
  const rimMoveFrac = rimTotal > 0 ? rimMoving / rimTotal : 0;
  const borderMoveFrac = borderTotal > 0 ? borderMoving / borderTotal : 0;

  // 若无刚体全局平移且外围几乎无背景运动，无需继续执行前景连通域与局部动作复核，显著提升低分与复杂动态视频速度。
  if (!hasWarp && bgMotionFrac < 0.06 && rimMoveFrac < 0.25) {
    entry.hasSilhouette = false;
    entry.silBgMotion = bgMotionFrac;
    entry.silRimMove = rimMoveFrac;
    entry.silBorderMove = borderMoveFrac;
    return;
  }

  // 2) 在有效画幅内汇总具备真实纹理轮廓的静态前景团块（支持中远景小人物、偏心构图与大特写）。
  const visited = scratch.visited;
  visited.fill(0);
  const compBuf = scratch.compBuf;
  const minCompPixels = Math.max(16, Math.floor(activePixels * 0.0018));

  let fgTotalCount = 0;
  let fgEdgeWeighted = 0;
  let fgVarWeighted = 0;
  let fgDistinctEdges = 0;
  let fgWarpMismatch = 0;
  let fgAncMismatch = 0;
  let fgSumX = 0, fgSumY = 0;
  let fgMinX = x1, fgMaxX = x0 - 1, fgMinY = y1, fgMaxY = y0 - 1;
  let distMinX = x1, distMaxX = x0 - 1, distMinY = y1, distMaxY = y0 - 1;
  let distBoxCount = 0;
  const staticEdgeMask = scratch.staticEdgeMask;
  staticEdgeMask.fill(0);
  scratch.hasDistBounds = false;
  scratch.distGlobMinX = width;
  scratch.distGlobMaxX = -1;
  scratch.distGlobMinY = height;
  scratch.distGlobMaxY = -1;
  if (hasWarp) {
    scratch.distRowMinX.fill(width);
    scratch.distRowMaxX.fill(-1);
    scratch.distColMinY.fill(height);
    scratch.distColMaxY.fill(-1);
  }

  for (let row = y0; row < y1; row++) {
    const rOff = row * width;
    for (let col = x0; col < x1; col++) {
      const start = rOff + col;
      if (!staticMap[start] || visited[start]) continue;
      let cHead = 0, cTail = 0;
      visited[start] = 1;
      compBuf[cTail++] = start;
      let sumY = 0, sumY2 = 0, sumG = 0, strongEdgePixels = 0;
      let cWarpMismatch = 0, cAncMismatch = 0;
      let cSumX = 0, cSumY = 0;
      let cMinX = x1, cMaxX = x0 - 1, cMinY = y1, cMaxY = y0 - 1;
      let cdMinX = x1, cdMaxX = x0 - 1, cdMinY = y1, cdMaxY = y0 - 1;

      while (cHead < cTail) {
        const idx = compBuf[cHead++];
        const x = idx % width;
        const y = (idx - x) / width;
        const vy = yCur[idx];
        const vg0 = gPrev[idx];
        const vg1 = gCur[idx];
        const vg = vg1 > vg0 ? vg1 : vg0;
        sumY += vy;
        sumY2 += vy * vy;
        sumG += vg;
        cSumX += x;
        cSumY += y;
        if (hasWarp && distinctFgMap[idx]) {
          cWarpMismatch++;
          if (x < cdMinX) cdMinX = x;
          if (x > cdMaxX) cdMaxX = x;
          if (y < cdMinY) cdMinY = y;
          if (y > cdMaxY) cdMaxY = y;
        }
        if (vg >= 16) {
          strongEdgePixels++;
          if (hasCumPan && yAnc) {
            const sxA = cumSc === 1 ? x - cumDx : (x - cx) * cumSc + cx - cumDx;
            const syA = cumSc === 1 ? y - cumDy : (y - cy) * cumSc + cy - cumDy;
            if (sxA >= x0 && sxA <= maxX && syA >= y0 && syA <= maxY) {
              const ancSame = Math.abs(vy - yAnc[idx]);
              // 用 2x2 邻域区间匹配抑制多帧累计位移估计 0.25~0.5px 漂移在纯风景屋檐上造成的假错位。
              const ax0 = sxA | 0;
              const ay0 = syA | 0;
              const ax1 = ax0 + 1 < x1 ? ax0 + 1 : ax0;
              const ay1 = ay0 + 1 < y1 ? ay0 + 1 : ay0;
              const a00 = yAnc[ay0 * width + ax0];
              const a10 = yAnc[ay0 * width + ax1];
              const a01 = yAnc[ay1 * width + ax0];
              const a11 = yAnc[ay1 * width + ax1];
              let alo = a00 < a10 ? a00 : a10;
              if (a01 < alo) alo = a01;
              if (a11 < alo) alo = a11;
              let ahi = a00 > a10 ? a00 : a10;
              if (a01 > ahi) ahi = a01;
              if (a11 > ahi) ahi = a11;
              const ancWarpBT = vy < alo ? alo - vy : vy > ahi ? vy - ahi : 0;
              if (ancSame <= staticTol && ancWarpBT >= ancSame + 7 && ancWarpBT >= 12) cAncMismatch++;
            }
          }
          // 仅用前后两帧均保持稳定的静止强轮廓边界定主体包围盒与拓扑边界。
          if (vg0 >= 16 && vg1 >= 16 && Math.abs(vg1 - vg0) <= 8) {
            staticEdgeMask[idx] = 1;
            if (x < cMinX) cMinX = x;
            if (x > cMaxX) cMaxX = x;
            if (y < cMinY) cMinY = y;
            if (y > cMaxY) cMaxY = y;
          }
        }

        if (x > x0 && staticMap[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; compBuf[cTail++] = idx - 1; }
        if (x + 1 < x1 && staticMap[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; compBuf[cTail++] = idx + 1; }
        if (y > y0 && staticMap[idx - width] && !visited[idx - width]) { visited[idx - width] = 1; compBuf[cTail++] = idx - width; }
        if (y + 1 < y1 && staticMap[idx + width] && !visited[idx + width]) { visited[idx + width] = 1; compBuf[cTail++] = idx + width; }
      }

      if (cTail < minCompPixels) continue;
      const meanY = sumY / cTail;
      const varY = Math.max(0, sumY2 / cTail - meanY * meanY);
      const edgeMean = sumG / cTail;
      // 剔除平坦无纹理大片天空（低梯度且低方差），保留真实人物/物体静态轮廓。
      if (edgeMean < 6.0 && varY < 150) continue;
      if (strongEdgePixels < Math.max(4, Math.floor(cTail * 0.03))) continue;
      fgTotalCount += cTail;
      fgEdgeWeighted += edgeMean * cTail;
      fgVarWeighted += varY * cTail;
      fgDistinctEdges += strongEdgePixels;
      fgWarpMismatch += cWarpMismatch;
      fgAncMismatch += cAncMismatch;
      fgSumX += cSumX;
      fgSumY += cSumY;
      if (cMinX < fgMinX) fgMinX = cMinX;
      if (cMaxX > fgMaxX) fgMaxX = cMaxX;
      if (cMinY < fgMinY) fgMinY = cMinY;
      if (cMaxY > fgMaxY) fgMaxY = cMaxY;
      if (cWarpMismatch >= 8 && cdMaxX > cdMinX && cdMaxY > cdMinY) {
        if (cdMinX < distMinX) distMinX = cdMinX;
        if (cdMaxX > distMaxX) distMaxX = cdMaxX;
        if (cdMinY < distMinY) distMinY = cdMinY;
        if (cdMaxY > distMaxY) distMaxY = cdMaxY;
        distBoxCount += cWarpMismatch;
        scratch.hasDistBounds = true;
        if (cdMinX < scratch.distGlobMinX) scratch.distGlobMinX = cdMinX;
        if (cdMaxX > scratch.distGlobMaxX) scratch.distGlobMaxX = cdMaxX;
        if (cdMinY < scratch.distGlobMinY) scratch.distGlobMinY = cdMinY;
        if (cdMaxY > scratch.distGlobMaxY) scratch.distGlobMaxY = cdMaxY;
        const rMinX = scratch.distRowMinX;
        const rMaxX = scratch.distRowMaxX;
        const cMinY = scratch.distColMinY;
        const cMaxY = scratch.distColMaxY;
        for (let k = 0; k < cTail; k++) {
          const p = compBuf[k];
          if (!distinctFgMap[p]) continue;
          const px = p % width;
          const py = (p - px) / width;
          if (px < rMinX[py]) rMinX[py] = px;
          if (px > rMaxX[py]) rMaxX[py] = px;
          if (py < cMinY[px]) cMinY[px] = py;
          if (py > cMaxY[px]) cMaxY[px] = py;
        }
      }
    }
  }

  // 3) 仅当确实存在外围背景运动（bgMotionFrac >= 0.08）或低残差全局背景平移（hasWarp）时，才执行动背景双尺度局部动作复核；
  // 静态画面的局部微动已由静态锚点路径独立复核，避免对无外围背景运动的普通帧重复扫描全图。
  const fgAreaFrac = fgTotalCount / activePixels;
  // 贴边屏幕固定覆盖物（台标/水印/贴边字幕条）识别：
  // 仅当全部静态前景连通域均落入边角/贴边窄条范围、总前景面积很小，且排除覆盖盒邻域块后其余整幅画面
  // 90%+ 的网格块均被单一全局刚体平移极高精度解释时，标记 isEdgeOverlayOnly，防止纯风景平移镜头被误删。
  // 贴边屏幕固定覆盖物（台标/水印/贴边字幕条）识别：
  // 直接基于真正与全局平移产生错位的 distinctFgMap 像素分布（免疫大片平坦天空混入 staticMap）：
  // 1) 全图 >= 92% 的独立静止前景特征像素均落入四角台标或顶底/左右贴边窄条，且总占比很小（<= 2.2%）；
  // 2) 排除这些贴边覆盖像素所在块及其 1 格邻域后，其余 >= 65% 的画幅网格块均被单一刚体全局平移极高精度解释。
  let isEdgeOverlayOnly = false;
  if (hasWarp && entry.distinctFgCount >= 8 && entry.distinctFgFrac <= 0.022 && entry.rawMad > 0.004) {
    const { gx, gy, count: blkCount } = scratch.grid;
    const blkCompSum = scratch.blkCompSum;
    const blkDualPix = scratch.blkDualPix;
    const overlayBlkMask = scratch.overlayBlkMask;
    overlayBlkMask.fill(0);
    let distTotal = 0;
    let distInOverlayZone = 0;
    const invAw = 1 / Math.max(1, aw);
    const invAh = 1 / Math.max(1, ah);
    for (let row = y0; row < y1; row++) {
      const rOff = row * width;
      const ny = (row - y0) * invAh;
      const by = Math.min(gy - 1, Math.floor(((row - y0) * gy) / Math.max(1, ah)));
      for (let col = x0; col < x1; col++) {
        if (!distinctFgMap[rOff + col]) continue;
        distTotal++;
        const nx = (col - x0) * invAw;
        const inCorner = (nx <= 0.26 || nx >= 0.74) && (ny <= 0.34 || ny >= 0.66);
        const inTopBotStrip = ny <= 0.22 || ny >= 0.78;
        const inSideStrip = nx <= 0.16 || nx >= 0.84;
        if (inCorner || inTopBotStrip || inSideStrip) {
          distInOverlayZone++;
          const bx = Math.min(gx - 1, Math.floor(((col - x0) * gx) / Math.max(1, aw)));
          for (let oy = -1; oy <= 1; oy++) {
            const nby = by + oy;
            if (nby < 0 || nby >= gy) continue;
            for (let ox = -1; ox <= 1; ox++) {
              const nbx = bx + ox;
              if (nbx < 0 || nbx >= gx) continue;
              overlayBlkMask[nby * gx + nbx] = 1;
            }
          }
        }
      }
    }
    if (distTotal >= 8 && distInOverlayZone / distTotal >= 0.92) {
      let otherBlocks = 0;
      let otherCompSum = 0;
      let otherPix = 0;
      let otherCompMax = 0;
      for (let b = 0; b < blkCount; b++) {
        const nPix = blkDualPix[b];
        if (!nPix || overlayBlkMask[b]) continue;
        const cVal = blkCompSum[b] / (nPix * 255);
        otherBlocks++;
        otherCompSum += blkCompSum[b];
        otherPix += nPix;
        if (cVal > otherCompMax) otherCompMax = cVal;
      }
      const otherCompMad = otherPix > 0 ? otherCompSum / (otherPix * 255) : 1;
      const otherCompRed = clamp(1 - otherCompMad / (entry.rawMad + 0.0005), 0, 1);
      if (otherBlocks >= Math.max(4, Math.floor(blkCount * 0.60)) &&
          otherCompMad <= 0.015 && otherCompMax <= 0.030 && otherCompRed >= 0.70) {
        isEdgeOverlayOnly = true;
      }
    }
  }
  entry.isEdgeOverlayOnly = isEdgeOverlayOnly;

  const warpInfo = hasWarp ? { dx, dy, scale: sc, hasWarp2, dx2, dy2 } : null;
  const effPanBlk = hasWarp && entry.dualMinBlockP85 >= 0 && Math.hypot(dx, dy) >= 7.0
    ? entry.dualMinBlockP85 : entry.dualMinBlockMax;
  const canEnterFastBg = fgAreaFrac >= 0.004 && bgMotionFrac >= 0.10 && (rimMoveFrac >= 0.38 || borderMoveFrac >= 0.35);
  const canEnterPan = hasWarp && entry.dualReduction >= 0.38 && effPanBlk >= 0 && effPanBlk <= 0.044 &&
    (fgAreaFrac >= 0.004 || entry.distinctFgCount >= 16 || entry.borderWarpShare >= 0.36 || entry.warpBetterFrac >= 0.08);
  const canEnterBgLayer = entry.bgChangeShare >= 0.62 && entry.fgBlockCount >= 2 && entry.fgMaxBlockDiff <= 0.025;
  const maybeBgCandidate = !isEdgeOverlayOnly && (canEnterFastBg || canEnterPan || canEnterBgLayer);
  let localAction = null;
  let hiAction = null;
  let blocked = false;
  if (maybeBgCandidate) {
    const hasFgBox = fgMaxX > fgMinX && fgMaxY > fgMinY;
    const padBox = hasWarp && sc === 1 && fgAreaFrac < 0.05 ? 10 : 3;
    let fgX0 = hasFgBox ? Math.max(x0, fgMinX - padBox) : x0;
    let fgY0 = hasFgBox ? Math.max(y0, fgMinY - padBox) : y0;
    let fgX1 = hasFgBox ? Math.min(x1, fgMaxX + padBox + 1) : x1;
    let fgY1 = hasFgBox ? Math.min(y1, fgMaxY + padBox + 1) : y1;
    // 若静止轮廓周边网格块存在显著双层残差（既不静止也不符合背景平移，典型如手臂/肢体伸出静止轮廓外），
    // 将这些邻近异常残差块并入检测包围盒，防止伸出外廓的肢体动作落在 fgRect 之外而被漏检。
    if (hasFgBox && hasWarp) {
      const { gx, gy, count: blkCount } = scratch.grid;
      const blkDualSum = scratch.blkDualSum;
      const blkDualPix = scratch.blkDualPix;
      const reachX = Math.max(20, Math.round(aw * 0.25));
      const reachY = Math.max(14, Math.round(ah * 0.25));
      for (let b = 0; b < blkCount; b++) {
        if (!blkDualPix[b]) continue;
        if (blkDualSum[b] / (blkDualPix[b] * 255) < 0.011) continue;
        const br = Math.floor(b / gx), bc = b % gx;
        const bx0 = x0 + Math.floor((bc * aw) / gx);
        const bx1 = x0 + Math.ceil(((bc + 1) * aw) / gx);
        const by0 = y0 + Math.floor((br * ah) / gy);
        const by1 = y0 + Math.ceil(((br + 1) * ah) / gy);
        if (bx1 >= fgX0 - reachX && bx0 <= fgX1 + reachX && by1 >= fgY0 - reachY && by0 <= fgY1 + reachY) {
          if (bx0 < fgX0) fgX0 = bx0;
          if (bx1 > fgX1) fgX1 = bx1;
          if (by0 < fgY0) fgY0 = by0;
          if (by1 > fgY1) fgY1 = by1;
        }
      }
    }
    const fgRect = { x0: fgX0, y0: fgY0, x1: fgX1, y1: fgY1 };
    const useEdgeEnclosure = hasFgBox && (fgAreaFrac >= 0.045 || !hasWarp || sc !== 1) ? staticEdgeMask : null;
    localAction = measureLocalAction(prev, cur, width, height, fgRect, extMotion, warpInfo, pairStaticClean, scratch, useEdgeEnclosure);
    blocked = hasSignificantLocalAction(localAction, profile) &&
      (hasWarp || (localAction && localAction.maxCluster >= 3 && localAction.totalPixels >= 4));

    // 当存在明确的独立静止前景特征点（distinctFg）时，优先使用紧贴人物主体本身的包围盒（仅外扩 2 低分像素）做高分五官/局部动作复核，
    // 既完整覆盖人脸眼睛/嘴巴与近身动作，又彻底排除外围移动建筑孤岛干扰并加速高分复核。
    const useDistBox = hasWarp && distBoxCount >= 16 && distMaxX > distMinX && distMaxY > distMinY;
    const hiBoxX0 = useDistBox ? distMinX : fgMinX;
    const hiBoxY0 = useDistBox ? distMinY : fgMinY;
    const hiBoxX1 = useDistBox ? distMaxX : fgMaxX;
    const hiBoxY1 = useDistBox ? distMaxY : fgMaxY;
    const hiPadBox = useDistBox ? 2 : 3;
    const hiFgRect = (hiBoxX1 > hiBoxX0 && hiBoxY1 > hiBoxY0)
      ? {
          x0: Math.max(x0, hiBoxX0 - hiPadBox),
          y0: Math.max(y0, hiBoxY0 - hiPadBox),
          x1: Math.min(x1, hiBoxX1 + hiPadBox + 1),
          y1: Math.min(y1, hiBoxY1 + hiPadBox + 1)
        }
      : fgRect;

    // 低分未拦截的候选帧：在紧凑人物包围盒内执行 2x/3x 高分未平滑原图局部动作复核。
    const worthHiCheck = !blocked && hiScale > 1 && prev.hiY && cur.hiY &&
      (fgAreaFrac >= 0.004 || (hasWarp && effPanBlk >= 0 && effPanBlk <= 0.038));
    if (worthHiCheck) {
      const hiExtMask = localAction && localAction.effExt ? localAction.effExt : extMotion;
      const hiEnclosure = hasFgBox ? staticEdgeMask : useEdgeEnclosure;
      hiAction = measureHiResLocalAction(
        prev.hiY, cur.hiY, width, height, hiScale,
        rect, hiFgRect, hiExtMask, warpInfo, pairStaticClean, hiEnclosure, scratch
      );
      if (hasSignificantHiResAction(hiAction, hiScale, profile, hasWarp) &&
          (hasWarp || (hiAction.maxCluster >= 3 * hiScale && hiAction.totalPixels >= 4 * hiScale))) {
        blocked = true;
      }
    }

    // 2D 实心外伸肢体检测（仅当轮廓周边存在高双层残差块，或单层背景下上一帧刚出现中等外伸残差且尚未被局部动作拦截时登记，
    // 延迟 1 帧待 next 帧完成运动估计后在 ring 内零拷贝执行四帧时间流对称守恒校验）。
    if (!blocked && hasWarp && sc === 1 && hasFgBox && fgAreaFrac >= 0.015 &&
        (entry.dualMinBlockMax >= 0.011 || (!hasWarp2 && prevDualBlk >= 0.011 && prevDualBlk < 0.0555 && entry.rawMad >= 0.015))) {
      scratch.pendingStaticMap.set(staticMap);
      scratch.pendingPairStatic.set(pairStaticClean);
      scratch.pendingBlkDual.set(scratch.blkDualSum);
      scratch.pendingBlkComp.set(scratch.blkCompSum);
      scratch.pendingBlkPix.set(scratch.blkDualPix);
      scratch.pendingLimbReady = {
        fgBox: { fgMinX, fgMaxX, fgMinY, fgMaxY },
        rect: { x0, y0, x1, y1 },
        prevDualBlk
      };
    }
  }

  entry.hasSilhouette = true;
  entry.silFgArea = fgAreaFrac;
  entry.silFgEdgeMean = fgTotalCount > 0 ? fgEdgeWeighted / fgTotalCount : 0;
  entry.silFgVar = fgTotalCount > 0 ? fgVarWeighted / fgTotalCount : 0;
  entry.silFgStrongEdges = fgDistinctEdges;
  entry.silFgWarpMismatch = fgWarpMismatch;
  entry.silFgAncMismatch = fgAncMismatch;
  entry.silFgCx = fgTotalCount > 0 ? (fgSumX / fgTotalCount - x0) / Math.max(1, aw) : -1;
  entry.silFgCy = fgTotalCount > 0 ? (fgSumY / fgTotalCount - y0) / Math.max(1, ah) : -1;
  entry.silBgMotion = bgMotionFrac;
  entry.silAncBgMoved = ancBgMoved / activePixels;
  entry.silRimMove = rimMoveFrac;
  entry.silBorderMove = borderMoveFrac;
  entry.silLocalActionBlocked = blocked;
  entry.silLocalActionStrength = blocked
    ? Math.max(localActionStrength(localAction), hiAction ? localActionStrength(hiAction) : 0)
    : 0;
}

function blockP85(values, count) {
  if (!count) return 0;
  values.fill(Infinity, count);
  values.sort();
  return values[Math.floor((count - 1) * 0.85)];
}

function median(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = (sorted.length - 1) / 2;
  return (sorted[Math.floor(mid)] + sorted[Math.ceil(mid)]) * 0.5;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = clamp(Math.floor((sorted.length - 1) * p), 0, sorted.length - 1);
  return sorted[idx];
}

/**
 * 扫描带擦除检测辅助：基于 32x32 投影带追踪单调推进的窄条带（支持 8/16/24/32 步水平与垂直慢速擦除），
 * 支持最多 2 帧弱信号间隙桥接以及首尾弱前沿延拓补齐。
 */
function createWipeScanState(metrics, axis) {
  const n = metrics.length;
  const bins = axis === "col" ? WIPE_COLS : axis === "row" ? WIPE_ROWS : WIPE_DIAG;
  const bandOff = axis === "col" ? SLAB_COL_OFF
    : axis === "row" ? SLAB_ROW_OFF
    : axis === "diag1" ? SLAB_DIAG1_OFF
    : SLAB_DIAG2_OFF;
  return {
    n,
    bins,
    bandOff,
    centers: new Float32Array(n).fill(-1),
    activeBands: new Array(n),
    weakPeakPos: new Float32Array(n).fill(-1),
    weakPeakRatio: new Float32Array(n)
  };
}

function scanWipeRange(metrics, cuts, flashFrames, ws, startIdx, endIdx) {
  const { bins, bandOff, centers, activeBands, weakPeakPos, weakPeakRatio } = ws;
  const vals = new Array(bins);
  for (let t = Math.max(1, startIdx); t < endIdx; t++) {
    if (cuts.has(t) || flashFrames.has(t)) continue;
    const m = metrics[t];
    if (!m.slab) continue;

    const slab = m.slab;
    const base = m.off + bandOff;
    let maxV = 0;
    let maxPos = -1;
    for (let i = 0; i < bins; i++) {
      const v = slab[base + i];
      vals[i] = v;
      if (v > maxV) {
        maxV = v;
        maxPos = i;
      }
    }
    if (maxV < 6) continue;
    const medV = median(vals);
    if (medV <= maxV * 0.45) {
      weakPeakPos[t] = maxPos;
      weakPeakRatio[t] = maxV / Math.max(1, medV + 1);
    }
    if (maxV < 10) continue;
    // 擦除前锋表现为少数条带变化显著，其余大片背景条带保持安静。
    if (medV > maxV * 0.35 && medV > 8) continue;

    const thresh = Math.max(9, maxV * 0.42);
    let wSum = 0, posSum = 0, bandCount = 0;
    let minBin = bins, maxBin = -1;
    for (let i = 0; i < bins; i++) {
      const v = slab[base + i];
      if (v >= thresh) {
        bandCount++;
        wSum += v;
        posSum += v * i;
        if (i < minBin) minBin = i;
        if (i > maxBin) maxBin = i;
      }
    }
    const maxAllowedSpan = Math.max(3, Math.ceil(bins * 0.38));
    if (bandCount >= 1 && bandCount <= maxAllowedSpan && (maxBin - minBin + 1) <= maxAllowedSpan + 1) {
      centers[t] = posSum / wSum;
      activeBands[t] = [minBin, maxBin];
    }
  }
}

function finalizeWipeScan(metrics, cuts, flashFrames, protectedFrames, noInterpolate, transitions, ws, wipeFrames) {
  const { n, bins, centers, activeBands, weakPeakPos, weakPeakRatio } = ws;

  const flush = (a, b) => {
    const validIdx = [];
    for (let t = a; t <= b; t++) {
      if (centers[t] >= 0) validIdx.push(t);
    }
    if (validIdx.length < 3) return;

    let dir = 0, dirSteps = 0, totalSteps = 0;
    let minC = bins, maxC = -1;
    const touched = new Uint8Array(bins);

    for (let i = 0; i < validIdx.length; i++) {
      const t = validIdx[i];
      const c = centers[t];
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;
      const [b0, b1] = activeBands[t];
      for (let k = b0; k <= b1; k++) touched[k] = 1;
      if (i > 0) {
        const prevC = centers[validIdx[i - 1]];
        const d = c - prevC;
        if (Math.abs(d) >= 0.18) {
          const s = d > 0 ? 1 : -1;
          if (dir === 0) dir = s;
          if (s === dir) dirSteps++;
          totalSteps++;
        }
      }
    }
    let covered = 0;
    for (let k = 0; k < bins; k++) if (touched[k]) covered++;
    const span = maxC - minC;
    const coverage = covered / bins;
    const mono = totalSteps === 0 ? false : dirSteps / totalSteps >= 0.72;
    const firstValid = validIdx[0];
    const lastValid = validIdx[validIdx.length - 1];
    const e2eThumb = metrics[firstValid - 1].slab && metrics[lastValid].slab
      ? thumbDistanceAt(metrics[firstValid - 1].slab, metrics[firstValid - 1].off, metrics[lastValid].slab, metrics[lastValid].off) : 0;
    const e2eHist = metrics[firstValid - 1].slab && metrics[lastValid].slab
      ? histDistanceAt(metrics[firstValid - 1].slab, metrics[firstValid - 1].off, metrics[lastValid].slab, metrics[lastValid].off) : 0;

    if (mono && dir !== 0 && span >= bins * 0.26 && coverage >= 0.30 && (e2eThumb >= 0.08 || e2eHist >= 0.15)) {
      let extA = firstValid;
      let extB = lastValid;
      // 沿确认的单调擦除方向，向首尾各最多延拓 2 帧弱前沿（解决 24/32 步慢擦除首尾落入边角窄带的问题）。
      for (let step = 0; step < 2 && extA > 1; step++) {
        const cand = extA - 1;
        if (cuts.has(cand) || flashFrames.has(cand)) break;
        const p = weakPeakPos[cand];
        const expected = dir > 0 ? centers[firstValid] : centers[firstValid];
        const fitsDir = p >= 0 && ((dir > 0 && p <= expected + 2) || (dir < 0 && p >= expected - 2));
        if (fitsDir && weakPeakRatio[cand] >= 2.2) extA = cand;
        else break;
      }
      for (let step = 0; step < 2 && extB + 1 < n; step++) {
        const cand = extB + 1;
        if (cuts.has(cand) || flashFrames.has(cand)) break;
        const p = weakPeakPos[cand];
        const expected = centers[lastValid];
        const fitsDir = p >= 0 && ((dir > 0 && p >= expected - 2) || (dir < 0 && p <= expected + 2));
        if (fitsDir && weakPeakRatio[cand] >= 2.2) extB = cand;
        else break;
      }
      for (let k = extA - 1; k <= extB; k++) {
        protectedFrames.add(k);
        if (wipeFrames) wipeFrames.add(k);
      }
      for (let k = extA; k <= extB; k++) noInterpolate.add(k);
      transitions.push({ from: extA - 1, to: extB, kind: "wipe" });
    }
  };

  // 允许擦除序列内部最多 2 帧短暂低信号间隙，避免单帧低对比区域把慢速擦除拆断。
  let runStart = -1;
  let lastGood = -1;
  let gap = 0;
  for (let t = 1; t < n; t++) {
    if (cuts.has(t) || flashFrames.has(t)) {
      if (runStart >= 0) flush(runStart, lastGood);
      runStart = -1;
      lastGood = -1;
      gap = 0;
      continue;
    }
    if (centers[t] >= 0) {
      if (runStart < 0) runStart = t;
      else if (gap > 0) {
        // 检查跨间隙的中心位置是否仍在合理推进距离内，防止将两个不相关的局部动作硬拼。
        const jump = Math.abs(centers[t] - centers[lastGood]);
        if (jump > Math.max(6, bins * 0.30)) {
          flush(runStart, lastGood);
          runStart = t;
        }
      }
      lastGood = t;
      gap = 0;
    } else if (runStart >= 0) {
      gap++;
      if (gap > 2) {
        flush(runStart, lastGood);
        runStart = -1;
        lastGood = -1;
        gap = 0;
      }
    }
  }
  if (runStart >= 0) flush(runStart, lastGood);
}

function detectDirectionalWipes(metrics, cuts, flashFrames, protectedFrames, noInterpolate, transitions, axis, wipeFrames) {
  const ws = createWipeScanState(metrics, axis);
  scanWipeRange(metrics, cuts, flashFrames, ws, 1, ws.n);
  finalizeWipeScan(metrics, cuts, flashFrames, protectedFrames, noInterpolate, transitions, ws, wipeFrames);
}

function evalLinearTriplet(mA, mB, mC) {
  if (!mA.slab || !mB.slab || !mC.slab) return null;
  const oA = mA.off + SLAB_THUMB_OFF;
  const oB = mB.off + SLAB_THUMB_OFF;
  const oC = mC.off + SLAB_THUMB_OFF;
  const sA = mA.slab, sB = mB.slab, sC = mC.slab;
  let errY = 0, stepY = 0, e2eY = 0;
  for (let i = 0; i < THUMB_Y_LEN; i++) {
    const a = sA[oA + i], b = sB[oB + i], c = sC[oC + i];
    errY += Math.abs(b - (a + c) * 0.5);
    stepY += Math.abs(b - a) + Math.abs(c - b);
    e2eY += Math.abs(c - a);
  }
  let errC = 0, stepC = 0, e2eC = 0;
  for (let i = THUMB_Y_LEN; i < THUMB_LEN; i++) {
    const a = sA[oA + i], b = sB[oB + i], c = sC[oC + i];
    errC += Math.abs(b - (a + c) * 0.5);
    stepC += Math.abs(b - a) + Math.abs(c - b);
    e2eC += Math.abs(c - a);
  }
  const yNorm = 1 / (THUMB_Y_LEN * 255);
  const cNorm = 1 / (CTHUMB_LEN * 2 * 255);
  const err = 0.65 * (errY * yNorm) + 0.35 * (errC * cNorm * 1.45);
  const stepAvg = 0.5 * (0.65 * (stepY * yNorm) + 0.35 * (stepC * cNorm * 1.45));
  const e2e = 0.65 * (e2eY * yNorm) + 0.35 * (e2eC * cNorm * 1.45);
  return { err, stepAvg, e2e, lin: stepAvg > 0.002 ? clamp(1 - err / (stepAvg + 0.0018), 0, 1) : 0 };
}

function evalHistTriplet(mA, mB, mC) {
  if (!mA.slab || !mB.slab || !mC.slab) return null;
  const oA = mA.off + SLAB_HIST_OFF;
  const oB = mB.off + SLAB_HIST_OFF;
  const oC = mC.off + SLAB_HIST_OFF;
  const sA = mA.slab, sB = mB.slab, sC = mC.slab;
  let err = 0, step = 0, e2e = 0;
  for (let i = 0; i < 64; i++) {
    const a = sA[oA + i], b = sB[oB + i], c = sC[oC + i];
    err += Math.abs(b - (a + c) * 0.5);
    step += Math.abs(b - a) + Math.abs(c - b);
    e2e += Math.abs(c - a);
  }
  const norm = 1 / (2 * 255);
  const errN = err * norm;
  const stepAvg = 0.5 * step * norm;
  const e2eN = e2e * norm;
  return { err: errN, stepAvg, e2e: e2eN, lin: stepAvg > 0.005 ? clamp(1 - errN / (stepAvg + 0.004), 0, 1) : 0 };
}

function scanMultiScaleCrossfadeRange(metrics, cuts, flashFrames, wipeFrames, stride, midFlags, histMidFlags, startIdx, endIdx) {
  const n = metrics.length;
  const lo = Math.max(stride, startIdx);
  const hi = Math.min(n - stride, endIdx);
  for (let t = lo; t < hi; t++) {
    let broken = false;
    for (let k = t - stride + 1; k <= t + stride; k++) {
      if (cuts.has(k) || flashFrames.has(k) || wipeFrames.has(k)) { broken = true; break; }
    }
    if (broken) continue;
    const m = metrics[t];
    const cRed = m.hasWarp && m.compMad >= 0 && m.rawMad > 0.003 ? 1 - m.compMad / m.rawMad : 0;
    const mRed = m.hasWarp && m.shiftMag >= 0.35 ? Math.max(cRed, m.dualReduction || 0) : cRed;
    if (mRed < 0.38) {
      const tri = evalLinearTriplet(metrics[t - stride], m, metrics[t + stride]);
      if (tri && tri.stepAvg >= 0.0032 && tri.e2e >= tri.stepAvg * 1.62 && tri.lin >= 0.72) {
        midFlags[t] = Math.max(midFlags[t], stride);
      }
    }
    // 运动镜头间叠化检测（平移不变直方图持续迁移信号）：
    // 两运动镜头做像素线性混色时，64-bin 颜色分布持续向目标镜头搬运（相邻 histDist 显著且持续），
    // 单层刚体补偿降幅 cRed 因双镜头混叠而跌落（< 0.72，明显低于纯单镜头平移 >= 0.80）。
    if (histMidFlags && stride === 2 && m.histDist >= 0.045 && m.rawMad >= 0.012 && m.rawMad <= 0.18 && cRed < 0.72) {
      histMidFlags[t] = 1;
    }
  }
}

function finalizeMultiScaleCrossfades(metrics, cuts, flashFrames, wipeFrames, protectedFrames, noInterpolate, transitions, midFlags, histMidFlags) {
  const n = metrics.length;
  const evalSegmentBlendFit = (L, R) => {
    const span = R - L;
    if (span < 6 || !metrics[L].slab || !metrics[R].slab) return null;
    const e2e = thumbDistanceAt(metrics[L].slab, metrics[L].off, metrics[R].slab, metrics[R].off);
    if (e2e < 0.030) return null;
    const e2eHist = histDistanceAt(metrics[L].slab, metrics[L].off, metrics[R].slab, metrics[R].off);
    const lumaDrift = Math.abs(metrics[R].meanY - metrics[L].meanY);
    const sL = metrics[L].slab, oL = metrics[L].off + SLAB_THUMB_OFF;
    const sR = metrics[R].slab, oR = metrics[R].off + SLAB_THUMB_OFF;
    const yNorm = 1 / (THUMB_Y_LEN * 255);
    const cNorm = 1 / (CTHUMB_LEN * 2 * 255);
    let fitErrSum = 0;
    let samples = 0;
    let compRedSum = 0;
    let edgeSum = 0;
    let rawSum = 0;
    const step = span > 24 ? 2 : 1;
    for (let k = L + 1; k < R; k += step) {
      const mK = metrics[k];
      if (!mK.slab) continue;
      const alpha = (k - L) / span;
      const wL = 1 - alpha;
      const sK = mK.slab, oK = mK.off + SLAB_THUMB_OFF;
      let eY = 0, eC = 0;
      for (let i = 0; i < THUMB_Y_LEN; i++) {
        eY += Math.abs(sK[oK + i] - (sL[oL + i] * wL + sR[oR + i] * alpha));
      }
      for (let i = THUMB_Y_LEN; i < THUMB_LEN; i++) {
        eC += Math.abs(sK[oK + i] - (sL[oL + i] * wL + sR[oR + i] * alpha));
      }
      fitErrSum += 0.65 * (eY * yNorm) + 0.35 * (eC * cNorm * 1.45);
      edgeSum += mK.edgeEnergy;
      rawSum += mK.rawMad;
      samples++;
      if (mK.hasWarp && mK.rawMad > 0.003 && mK.shiftMag >= 0.35) {
        const cRed = mK.compMad >= 0 ? clamp(1 - mK.compMad / mK.rawMad, 0, 1) : 0;
        compRedSum += Math.max(cRed, mK.dualReduction || 0);
      }
    }
    const meanFitErr = samples > 0 ? fitErrSum / samples : 1;
    const avgCompRed = samples > 0 ? compRedSum / samples : 0;
    const avgEdge = samples > 0 ? edgeSum / samples : 0;
    const avgRaw = samples > 0 ? rawSum / samples : 0;
    return { e2e, e2eHist, lumaDrift, avgEdge, avgRaw, ratio: meanFitErr / (e2e + 1e-6), avgCompRed };
  };

  let runStart = -1;
  let maxStride = 4;
  const flushSlowBlend = (a, b, sUsed) => {
    if (b - a + 1 < 4) return;
    let L = Math.max(0, a - sUsed);
    let R = Math.min(n - 1, b + sUsed);
    while (L + 1 < a && (cuts.has(L + 1) || flashFrames.has(L + 1) || wipeFrames.has(L + 1))) L++;
    while (R > b && (cuts.has(R) || flashFrames.has(R) || wipeFrames.has(R))) R--;

    // 仅在端点确实位于叠化外侧的静帧平台（缩短后线性拟合更好）时向内收紧，保留叠化真实首尾微变帧。
    let fit = evalSegmentBlendFit(L, R);
    if (!fit) return;
    while (L + 1 < a && metrics[L + 1].rawMad < 0.0008) {
      const nextFit = evalSegmentBlendFit(L + 1, R);
      if (nextFit && nextFit.ratio < fit.ratio - 0.015) { L++; fit = nextFit; }
      else break;
    }
    while (R - 1 > b && metrics[R].rawMad < 0.0008) {
      const nextFit = evalSegmentBlendFit(L, R - 1);
      if (nextFit && nextFit.ratio < fit.ratio - 0.015) { R--; fit = nextFit; }
      else break;
    }

    // 排除低对比度平滑云层/渐变天空慢移波纹（无色彩直方图迁移、无亮度漂移、极低纹理且单步极微弱）。
    if (fit.e2eHist < 0.045 && fit.lumaDrift < 5 && fit.avgEdge < 4.5 && fit.avgRaw < 0.0045) return;
    if (fit.ratio > 0.25 || fit.avgCompRed >= 0.34) return;
    let newlyProtected = 0;
    for (let k = L + 1; k <= R; k++) {
      if (!noInterpolate.has(k)) newlyProtected++;
    }
    for (let k = L; k <= R; k++) protectedFrames.add(k);
    for (let k = L + 1; k <= R; k++) noInterpolate.add(k);
    if (newlyProtected > 0) {
      transitions.push({ from: L, to: R, kind: "crossfade" });
    }
  };

  for (let t = 1; t < n - 1; t++) {
    if (midFlags[t] > 0) {
      if (runStart < 0) { runStart = t; maxStride = midFlags[t]; }
      else if (midFlags[t] > maxStride) maxStride = midFlags[t];
    } else if (runStart >= 0) {
      flushSlowBlend(runStart, t - 1, maxStride);
      runStart = -1;
      maxStride = 4;
    }
  }
  if (runStart >= 0) flushSlowBlend(runStart, n - 2, maxStride);

  if (!histMidFlags) return;
  // 补齐首尾 stride=2 窗口外的边界帧标记（t=1 及 t=n-2, n-1），避免短片段首尾运动叠化帧被漏扫。
  for (const idx of [1, n - 2, n - 1]) {
    if (idx > 0 && idx < n && !cuts.has(idx) && !flashFrames.has(idx) && !wipeFrames.has(idx)) {
      const m = metrics[idx];
      const cRed = m.hasWarp && m.compMad >= 0 && m.rawMad > 0.003 ? 1 - m.compMad / m.rawMad : 0;
      if (m.histDist >= 0.045 && m.rawMad >= 0.012 && m.rawMad <= 0.18 && cRed < 0.72) {
        histMidFlags[idx] = 1;
      }
    }
  }
  const flushHistBlend = (a, b) => {
    const len = b - a + 1;
    if (len < 4) return;
    const L = Math.max(0, a - 1);
    const R = Math.min(n - 1, b);
    if (!metrics[L].slab || !metrics[R].slab) return;
    const e2eHist = histDistanceAt(metrics[L].slab, metrics[L].off, metrics[R].slab, metrics[R].off);
    let maxStepHist = 0;
    let sumCompRed = 0;
    let avgStd = 0;
    for (let k = a; k <= b; k++) {
      const mk = metrics[k];
      if (mk.histDist > maxStepHist) maxStepHist = mk.histDist;
      if (mk.hasWarp && mk.compMad >= 0 && mk.rawMad > 0.003) {
        sumCompRed += clamp(1 - mk.compMad / mk.rawMad, 0, 1);
      }
      avgStd += mk.stdY;
    }
    const avgCompRed = sumCompRed / len;
    avgStd /= len;
    // 要求整段真正发生跨场景色彩分布大迁移（e2eHist >= 0.30 且大于单步峰值 1.35 倍，防闪动/晃动误报），
    // 且非极低对比度纯色噪点、非纯单镜头平移（avgCompRed < 0.68）。
    if (e2eHist < 0.30 || e2eHist < maxStepHist * 1.35 || avgCompRed >= 0.68 || avgStd < 8) return;
    let newlyProtected = 0;
    for (let k = a; k <= R; k++) {
      if (!noInterpolate.has(k)) newlyProtected++;
    }
    for (let k = L; k <= R; k++) protectedFrames.add(k);
    for (let k = a; k <= R; k++) noInterpolate.add(k);
    if (newlyProtected > 0) {
      transitions.push({ from: L, to: R, kind: "crossfade" });
    }
  };
  let hStart = -1;
  let hLast = -1;
  let hGap = 0;
  for (let t = 1; t < n; t++) {
    if (cuts.has(t) || flashFrames.has(t) || wipeFrames.has(t)) {
      if (hStart >= 0) flushHistBlend(hStart, hLast);
      hStart = -1; hLast = -1; hGap = 0;
      continue;
    }
    if (histMidFlags[t] > 0) {
      if (hStart < 0) hStart = t;
      hLast = t;
      hGap = 0;
    } else if (hStart >= 0) {
      const m = metrics[t];
      const cRed = m.hasWarp && m.compMad >= 0 && m.rawMad > 0.003 ? 1 - m.compMad / m.rawMad : 0;
      if (hGap === 0 && m.histDist >= 0.022 && cRed < 0.72) {
        hGap = 1;
      } else {
        flushHistBlend(hStart, hLast);
        hStart = -1; hLast = -1; hGap = 0;
      }
    }
  }
  if (hStart >= 0) flushHistBlend(hStart, hLast);
}

/**
 * 多尺度（stride = 2 / 4 / 8 / 16）叠化检测：同时结合空间缩略图线性度与平移不变 64-bin 颜色直方图线性度，
 * 覆盖 2~4 秒极慢叠化与运动镜头间叠化，零额外逐帧内存开销。
 */
function detectMultiScaleCrossfades(metrics, cuts, flashFrames, wipeFrames, protectedFrames, noInterpolate, transitions) {
  const n = metrics.length;
  if (n < 6) return;
  const midFlags = new Uint8Array(n);
  const histMidFlags = new Uint8Array(n);
  for (const stride of [2, 4, 8, 16]) {
    if (n <= stride * 2 + 1) continue;
    scanMultiScaleCrossfadeRange(metrics, cuts, flashFrames, wipeFrames, stride, midFlags, histMidFlags, stride, n - stride);
  }
  finalizeMultiScaleCrossfades(metrics, cuts, flashFrames, wipeFrames, protectedFrames, noInterpolate, transitions, midFlags, histMidFlags);
}

/**
 * 构建时序决策上下文，供同步 classifyTimeline 与可中断异步 classifyTimelineAsync 共享核心状态与步骤。
 */
function initTimelineState(metrics, options = {}) {
  const n = metrics.length;
  return {
    metrics,
    n,
    frameRate: options.frameRate || 24,
    profile: options.profile === "anime" ? "anime" : "general",
    anime: options.profile === "anime",
    mode: options.mode === "transitions" ? "transitions" : "full",
    width: options.width || 160,
    height: options.height || 90,
    signal: options.signal,
    activeBox: options.activeBox || null,
    frames: Array.from({ length: n }, (_, index) => index),
    cuts: new Set(),
    solidCuts: new Set(),
    noInterpolate: new Set(),
    protectedFrames: new Set([0]),
    transitions: [],
    duplicateReasons: new Map(),
    flashFrames: new Set(),
    wipeFrames: new Set(),
    sceneScores: new Float32Array(n)
  };
}

function stepDetectTransitions(st, startIdx, endIdx, phase) {
  const { metrics, n, cuts, solidCuts, noInterpolate, protectedFrames, transitions, flashFrames, wipeFrames, sceneScores, width, height } = st;

  if (phase === "scores") {
    for (let t = Math.max(1, startIdx); t < endIdx; t++) {
      const m = metrics[t];
      sceneScores[t] = 0.40 * (m.rawMad || 0) + 0.35 * (m.histDist || 0) + 0.25 * (m.normStructDiff || 0);
    }
    return;
  }

  if (phase === "flash") {
    for (let t = Math.max(1, startIdx); t < Math.min(n - 1, endIdx); t++) {
      const sCur = metrics[t];
      const sNext = metrics[t + 1];
      const lag2Mad = sNext.lag2Mad >= 0 ? sNext.lag2Mad : 1;
      const lag2Hist = sNext.lag2HistDist >= 0 ? sNext.lag2HistDist : 1;
      const minSide = Math.min(sCur.rawMad, sNext.rawMad);
      const lumaSpike = Math.abs(sCur.meanY - (metrics[t - 1].meanY + sNext.meanY) * 0.5);
      const strongReturn = minSide > 0.13 && lag2Mad < minSide * 0.42 && lag2Hist < 0.22;
      const brightFlash = lumaSpike > 42 && minSide > 0.10 && lag2Mad < minSide * 0.55;
      if (strongReturn || brightFlash) {
        flashFrames.add(t);
        protectedFrames.add(t);
        noInterpolate.add(t);
        noInterpolate.add(t + 1);
        transitions.push({ from: t, to: t + 1, kind: "flash" });
      }
    }
    return;
  }

  if (phase === "multiFlash") {
    // 连续 1~maxCrossFlashPulse 帧极端亮/暗闪光平台（支持同镜头短闪返回与跨镜头白场/黑场转场，完整保留全部转场帧时长）
    // 支持按 [startIdx, endIdx) 分片调用：脉冲起点落在当前分片时向右完整扫描，后续分片因 isExtremeFlashFrame(t - 1) 自动跳过同一脉冲。
    const isExtremeFlashFrame = i => (metrics[i].meanY > 220 || metrics[i].meanY < 22) && metrics[i].stdY < 26;
    const maxCrossFlashPulse = clamp(Math.round((st.frameRate || 24) * 0.5), 6, 60);
    const lo = Math.max(1, startIdx);
    const hi = Math.min(n - 1, endIdx);
    for (let t = lo; t < hi; t++) {
      if (flashFrames.has(t) || !isExtremeFlashFrame(t) || isExtremeFlashFrame(t - 1)) continue;
      let end = t;
      while (end + 1 < n - 1 && end - t + 1 < maxCrossFlashPulse && isExtremeFlashFrame(end + 1)) end++;
      const pulseLen = end - t + 1;
      if (pulseLen >= 1 && end + 1 < n && !isExtremeFlashFrame(end + 1)) {
        const before = metrics[t - 1];
        const after = metrics[end + 1];
        const retHist = before.slab && after.slab
          ? histDistanceAt(before.slab, before.off, after.slab, after.off) : 1;
        const retThumb = before.slab && after.slab
          ? thumbDistanceAt(before.slab, before.off, after.slab, after.off) : 1;
        const sameShotReturn = pulseLen >= 2 && pulseLen <= maxCrossFlashPulse && (retHist < 0.30 || retThumb < 0.14);
        const enterLumaJump = Math.abs(metrics[t].meanY - before.meanY);
        const exitLumaJump = Math.abs(metrics[end].meanY - after.meanY);
        const crossShotChanged = pulseLen <= maxCrossFlashPulse || retThumb >= 0.08 || retHist >= 0.16;
        const crossShotFlash = crossShotChanged && enterLumaJump >= 48 && exitLumaJump >= 48 &&
          metrics[t].rawMad >= 0.14 && metrics[end + 1].rawMad >= 0.14;
        if (sameShotReturn || crossShotFlash) {
          for (let k = t; k <= end; k++) {
            flashFrames.add(k);
            protectedFrames.add(k);
            noInterpolate.add(k);
          }
          noInterpolate.add(end + 1);
          transitions.push({ from: t, to: end + 1, kind: "flash" });
          t = end;
        }
      }
    }
    return;
  }

  if (phase === "cuts") {
    for (let t = Math.max(1, startIdx); t < endIdx; t++) {
      if (flashFrames.has(t) || flashFrames.has(t - 1)) continue;
      const s = metrics[t];
      const prev = metrics[t - 1];

      const compRed = s.hasWarp && s.compMad >= 0 && s.rawMad > 0.004 ? 1 - s.compMad / s.rawMad : 0;
      const isSmoothPan = s.hasWarp && s.compMad >= 0 && s.compMad < 0.045 &&
        s.histDist < 0.20 && s.dualReduction > 0.65 && compRed >= 0.62;
      if (isSmoothPan) continue;

      const nearby = [];
      const nearbyThumbs = [];
      for (let k = Math.max(1, t - 4); k <= Math.min(n - 1, t + 4); k++) {
        if (k === t || flashFrames.has(k) || flashFrames.has(k - 1)) continue;
        nearby.push(sceneScores[k]);
        if (metrics[k].slab && metrics[k - 1].slab) {
          nearbyThumbs.push(thumbDistanceAt(metrics[k - 1].slab, metrics[k - 1].off, metrics[k].slab, metrics[k].off));
        }
      }
      const localMed = median(nearby);
      const localThumbMed = median(nearbyThumbs);

      // 纯色切变须有真实亮度或色度变化（115->131 检出，同时防 63/64、127/128 单灰阶抖动误切）。
      const prevSolid = prev.stdY < 4.5;
      const curSolid = s.stdY < 4.5;
      const lumaJump = Math.abs(s.meanY - prev.meanY);
      const solidTransition =
        (prevSolid && !curSolid && s.stdY > 14 && s.rawMad > 0.07) ||
        (!prevSolid && curSolid && prev.stdY > 14 && s.rawMad > 0.07) ||
        (prevSolid && curSolid && (s.rawMad > 0.045 || lumaJump >= 12 || s.chromaMad > 0.06));

      const strongCut =
        sceneScores[t] > Math.max(0.24, localMed * 2.35 + 0.07) &&
        (s.histDist > 0.20 || s.edgeChangeRatio > 0.45 || s.rawMad > 0.28) &&
        (!s.hasWarp || s.compMad < 0 || s.compMad > 0.085);

      const isoluminantCut =
        s.histDist > 0.32 &&
        (s.chromaMad > 0.13 || s.edgeChangeRatio > 0.48) &&
        sceneScores[t] > Math.max(0.16, localMed * 2.0 + 0.04);

      const prevQuiet = t < 2 || metrics[t - 1].rawMad < 0.012;
      const nextQuiet = t + 1 >= n || metrics[t + 1].rawMad < 0.012;
      const effJumpBlk = s.hasWarp && s.dualMinBlockMax >= 0 ? s.dualMinBlockMax : s.blockMaxDiff;
      const sameSceneJumpCut =
        prevQuiet && nextQuiet &&
        effJumpBlk >= 0.18 &&
        s.changedBlockFrac >= 0.12 &&
        (s.edgeChangeRatio >= 0.20 || s.normStructDiff >= 0.32) &&
        (s.dualMinMad >= 0 ? s.dualMinMad : s.cleanMad) >= 0.045;

      // 同色调大构图硬切（如水平翻转、同背景正反打切镜）：颜色直方图近似但空间缩略图/全图结构剧变且全局刚体运动补偿失效。
      const thumbD = prev.slab && s.slab ? thumbDistanceAt(prev.slab, prev.off, s.slab, s.off) : 0;
      const motionFailed = !s.hasWarp || (s.compMad >= 0 && s.compMad >= 0.055) || compRed < 0.30;
      const structuralCut =
        motionFailed &&
        thumbD >= Math.max(0.085, localThumbMed * 2.4 + 0.045) &&
        s.normStructDiff >= 0.40 &&
        s.rawMad >= 0.070 &&
        (s.edgeChangeRatio >= 0.22 || s.changedBlockFrac >= 0.38) &&
        sceneScores[t] > Math.max(0.14, localMed * 1.95 + 0.04);
      const quietMotionFailed = motionFailed || (s.compMad >= 0 && s.compMad >= 0.035 && compRed < 0.65);
      const quietFlipCut =
        prevQuiet && nextQuiet &&
        quietMotionFailed &&
        s.changedBlockFrac >= 0.80 &&
        s.normStructDiff >= 0.32 &&
        s.rawMad >= 0.042 &&
        thumbD >= Math.max(0.030, localThumbMed * 3.0 + 0.024);

      // 两个平滑刚体移动镜头之间的同色调构图翻转/硬切（前后均平滑移动而当前帧全局运动突然崩坏）。
      const prevCompRed = t >= 2 && prev.hasWarp && prev.compMad >= 0 && prev.rawMad > 0.004 ? 1 - prev.compMad / prev.rawMad : 0;
      const nextM = t + 1 < n ? metrics[t + 1] : null;
      const nextCompRed = nextM && nextM.hasWarp && nextM.compMad >= 0 && nextM.rawMad > 0.004 ? 1 - nextM.compMad / nextM.rawMad : 0;
      const prevSmoothMove = t >= 2 && prev.hasWarp && prev.compMad >= 0 && prev.compMad <= 0.015 && prevCompRed >= 0.72;
      const nextSmoothMove = Boolean(nextM && nextM.hasWarp && nextM.compMad >= 0 && nextM.compMad <= 0.015 && nextCompRed >= 0.72);
      const movingFlipCut =
        prevSmoothMove && nextSmoothMove &&
        compRed < Math.min(prevCompRed, nextCompRed) - 0.35 &&
        s.compMad >= Math.max(0.032, Math.max(prev.compMad, nextM.compMad) * 3.5) &&
        s.changedBlockFrac >= 0.85 &&
        s.normStructDiff >= 0.28 &&
        s.rawMad >= 0.038 &&
        thumbD >= 0.022;

      if (solidTransition || strongCut || isoluminantCut || sameSceneJumpCut || structuralCut || quietFlipCut || movingFlipCut) {
        cuts.add(t);
        if (solidTransition && !strongCut && !isoluminantCut && !sameSceneJumpCut && !structuralCut && !quietFlipCut && !movingFlipCut) solidCuts.add(t);
        noInterpolate.add(t);
        protectedFrames.add(t);
        transitions.push({ from: t, to: t, kind: "cut" });
      }
    }
    return;
  }

  if (phase === "wipeFadeCrossfade" || phase === "fadeAndCrossfade") {
    if (phase === "wipeFadeCrossfade") {
      // Step 2.3：水平、垂直与双对角斜向擦除（32-bin 投影扫带）
      detectDirectionalWipes(metrics, cuts, flashFrames, protectedFrames, noInterpolate, transitions, "col", wipeFrames);
      detectDirectionalWipes(metrics, cuts, flashFrames, protectedFrames, noInterpolate, transitions, "row", wipeFrames);
      detectDirectionalWipes(metrics, cuts, flashFrames, protectedFrames, noInterpolate, transitions, "diag1", wipeFrames);
      detectDirectionalWipes(metrics, cuts, flashFrames, protectedFrames, noInterpolate, transitions, "diag2", wipeFrames);
    }

    // Step 2.4：短/常规/慢速淡入黑与淡出白检测
    const fadeFrames = new Set();
    const markFade = (a, b) => {
      const steps = b - a;
      if (steps < 2) return;
      const totalDelta = Math.abs(metrics[b].meanY - metrics[a].meanY);
      const stdDelta = Math.abs(metrics[b].stdY - metrics[a].stdY);
      const endA = (metrics[a].meanY < 28 && metrics[a].stdY < 16) || (metrics[a].meanY > 228 && metrics[a].stdY < 16);
      const endB = (metrics[b].meanY < 28 && metrics[b].stdY < 16) || (metrics[b].meanY > 228 && metrics[b].stdY < 16);
      let normSum = 0, linSum = 0, linCount = 0;
      for (let k = a + 1; k <= b; k++) normSum += metrics[k].normStructDiff;
      for (let k = a + 1; k < b; k++) {
        if (metrics[k].blendLinearity >= 0) {
          linSum += metrics[k].blendLinearity;
          linCount++;
        }
      }
      const avgNorm = normSum / steps;
      const avgLin = linCount > 0 ? linSum / linCount : 0;
      const shortFadeOk = steps === 2 && (endA || endB) && totalDelta >= 28 &&
        Math.abs(metrics[a + 1].meanY - metrics[a].meanY) >= 10 &&
        Math.abs(metrics[b].meanY - metrics[a + 1].meanY) >= 10 &&
        (avgNorm < 0.28 || avgLin >= 0.65);
      const normalFadeOk = steps >= 3 && totalDelta >= 16 &&
        (endA || endB || (stdDelta >= 10 && avgLin >= 0.55)) && avgNorm < 0.24;
      if (shortFadeOk || normalFadeOk) {
        for (let k = a; k <= b; k++) {
          protectedFrames.add(k);
          fadeFrames.add(k);
        }
        for (let k = a + 1; k <= b; k++) noInterpolate.add(k);
        transitions.push({ from: a, to: b, kind: "fade" });
      }
    };

    let start = 0, dir = 0, flatRun = 0;
    for (let t = 1; t < n; t++) {
      // 允许纯色起始/结束边（solidCuts）与短淡入/淡出衔接，避免 3 帧黑->半亮->全亮首边被打断。
      if ((cuts.has(t) && !solidCuts.has(t)) || flashFrames.has(t) || wipeFrames.has(t)) {
        markFade(start, t - 1);
        start = t; dir = 0; flatRun = 0;
        continue;
      }
      const delta = metrics[t].meanY - metrics[t - 1].meanY;
      const stepDir = delta > 0.75 ? 1 : delta < -0.75 ? -1 : 0;
      if (stepDir === 0) {
        if (dir !== 0 && flatRun < 2) flatRun++;
        else { markFade(start, t - 1 - flatRun); start = t; dir = 0; flatRun = 0; }
      } else if (dir === 0) {
        start = t - 1; dir = stepDir; flatRun = 0;
      } else if (stepDir === dir && Math.abs(delta) <= 130) {
        flatRun = 0;
      } else {
        markFade(start, t - 1 - flatRun);
        start = t - 1; dir = stepDir; flatRun = 0;
      }
    }
    markFade(start, n - 1 - flatRun);

    // 慢速 4 帧滑窗淡入淡出
    let slowStart = -1, slowDir = 0;
    const flushSlow = (a, b) => {
      if (a < 0 || b - a < 6) return;
      const totalDelta = Math.abs(metrics[b].meanY - metrics[a].meanY);
      if (totalDelta < 14) return;
      const stdDelta = Math.abs(metrics[b].stdY - metrics[a].stdY);
      const endA = (metrics[a].meanY < 32 && metrics[a].stdY < 24) || (metrics[a].meanY > 224 && metrics[a].stdY < 24);
      const endB = (metrics[b].meanY < 32 && metrics[b].stdY < 24) || (metrics[b].meanY > 224 && metrics[b].stdY < 24);
      let normSum = 0, linSum = 0, linCount = 0, alreadyFade = 0;
      for (let k = a + 1; k <= b; k++) {
        normSum += metrics[k].normStructDiff;
        if (fadeFrames.has(k)) alreadyFade++;
        if (k < b && metrics[k].blendLinearity >= 0) {
          linSum += metrics[k].blendLinearity;
          linCount++;
        }
      }
      const avgLin = linCount > 0 ? linSum / linCount : 0;
      if (!(endA || endB || (stdDelta >= 10 && avgLin >= 0.62))) return;
      if (alreadyFade >= (b - a) * 0.65) {
        for (let k = a; k <= b; k++) protectedFrames.add(k);
        for (let k = a + 1; k <= b; k++) noInterpolate.add(k);
        return;
      }
      if (normSum / (b - a) < 0.18) {
        for (let k = a; k <= b; k++) {
          protectedFrames.add(k);
          fadeFrames.add(k);
        }
        for (let k = a + 1; k <= b; k++) noInterpolate.add(k);
        transitions.push({ from: a, to: b, kind: "fade" });
      }
    };
    const crossesBreak = t => {
      for (let k = t - 4; k <= t; k++) if (cuts.has(k) || flashFrames.has(k) || wipeFrames.has(k)) return true;
      return false;
    };
    for (let t = 4; t < n; t++) {
      if (crossesBreak(t)) {
        flushSlow(slowStart, t - 1);
        slowStart = -1; slowDir = 0;
        continue;
      }
      const mCur = metrics[t];
      const compRed = mCur.hasWarp && mCur.compMad >= 0 && mCur.rawMad > 0.004 ? 1 - mCur.compMad / mCur.rawMad : 0;
      const d4 = mCur.meanY - metrics[t - 4].meanY;
      const sDir = d4 >= 2.2 && d4 <= 48 ? 1 : d4 <= -2.2 && d4 >= -48 ? -1 : 0;
      const noReverse = sDir !== 0 && (mCur.meanY - metrics[t - 1].meanY) * sDir >= -0.3;
      if (sDir !== 0 && noReverse && mCur.normStructDiff < 0.16 && compRed < 0.45) {
        if (slowStart < 0) { slowStart = t - 4; slowDir = sDir; }
        else if (sDir !== slowDir) { flushSlow(slowStart, t - 1); slowStart = t - 4; slowDir = sDir; }
      } else if (slowStart >= 0) {
        flushSlow(slowStart, t - 1);
        slowStart = -1; slowDir = 0;
      }
    }
    flushSlow(slowStart, n - 1);

    // Step 2.5：短叠化（2 个中间帧 / 4 帧）与常规/同色调结构互换叠化
    const isBlendMid = t => {
      if (t <= 0 || t >= n - 1 || flashFrames.has(t) || wipeFrames.has(t)) return false;
      const s = metrics[t];
      const next = metrics[t + 1];
      const lin = s.blendLinearity >= 0 ? s.blendLinearity : 0;
      if (lin < 0.58) return false;
      // 高线性度像素混合帧（>= 0.78，如 4 帧快速叠化）不被误标为硬切的中间边打断。
      if (lin < 0.78 && (cuts.has(t) || cuts.has(t + 1))) return false;
      const minStep = lin >= 0.72 ? 0.0018 : 0.005;
      if (s.rawMad < minStep || s.rawMad > 0.34 || next.rawMad < minStep || next.rawMad > 0.34) return false;
      const compReduction = s.hasWarp && s.compMad >= 0 && s.rawMad > 0.003 ? 1 - s.compMad / s.rawMad : 0;
      if (lin < 0.76 && compReduction >= 0.38) return false;
      if (lin >= 0.78 && compReduction >= 0.55) return false;
      return s.changedBlockFrac >= 0.20 || s.rawMad >= 0.014 || (lin >= 0.72 && s.rawMad >= minStep);
    };

    let runStart = -1;
    const flushCrossfade = (a, b) => {
      const midLen = b - a + 1;
      if (midLen < 2) return;
      const left = a - 1;
      const right = b + 1;
      let pathHist = 0, linSum = 0, edgeSum = 0, rawSum = 0;
      for (let k = left + 1; k <= right; k++) {
        pathHist += metrics[k].histDist;
        rawSum += metrics[k].rawMad;
      }
      for (let k = a; k <= b; k++) {
        linSum += Math.max(0, metrics[k].blendLinearity);
        edgeSum += metrics[k].edgeEnergy;
      }
      const avgLin = linSum / midLen;
      const avgEdge = edgeSum / midLen;
      const avgRaw = rawSum / (right - left);
      const e2eHist = metrics[left].slab && metrics[right].slab
        ? histDistanceAt(metrics[left].slab, metrics[left].off, metrics[right].slab, metrics[right].off) : pathHist;
      const e2eThumb = metrics[left].slab && metrics[right].slab
        ? thumbDistanceAt(metrics[left].slab, metrics[left].off, metrics[right].slab, metrics[right].off) : 0;
      const linearity = e2eHist / (pathHist + 1e-6);
      const lumaDrift = Math.abs(metrics[right].meanY - metrics[left].meanY);

      // 排除低对比度平滑云层/渐变天空缓慢平移（无直方图迁移、无亮度漂移、极低边缘且单步变化微弱）。
      if (e2eHist < 0.045 && lumaDrift < 5 && avgEdge < 4.5 && avgRaw < 0.0045) return;

      let confirmed = false;
      if (midLen === 2) {
        // 4 帧快速叠化（2 个中间混合帧）：要求更高线性混合度与明确的首尾差异。
        confirmed = avgLin >= 0.78 && (e2eThumb >= 0.10 || e2eHist >= 0.22);
      } else {
        confirmed =
          (e2eHist >= 0.20 && linearity >= 0.55) ||
          (e2eHist >= 0.14 && linearity >= 0.62 && avgLin >= 0.72 && lumaDrift >= 12) ||
          (avgLin >= 0.78 && lumaDrift >= 20) ||
          (avgLin >= 0.70 && e2eThumb >= 0.055);
      }

      if (confirmed) {
        for (let k = left; k <= right; k++) protectedFrames.add(k);
        for (let k = left + 1; k <= right; k++) noInterpolate.add(k);
        transitions.push({ from: left, to: right, kind: "crossfade" });
      }
    };

    for (let t = 1; t < n - 1; t++) {
      if (isBlendMid(t)) {
        if (runStart < 0) runStart = t;
      } else if (runStart >= 0) {
        flushCrossfade(runStart, t - 1);
        runStart = -1;
      }
    }
    if (runStart >= 0) flushCrossfade(runStart, n - 2);

    if (phase === "wipeFadeCrossfade") {
      // Step 2.5b：多尺度（4/8/16 帧跨步）慢速叠化补漏，完整保护 2~4 秒慢叠化首尾及全段。
      detectMultiScaleCrossfades(metrics, cuts, flashFrames, wipeFrames, protectedFrames, noInterpolate, transitions);
    }
    return;
  }

  if (phase === "blurWhipChaos") {
    const blurFrames = new Uint8Array(n);
    const whipFrames = new Uint8Array(n);
    scanBlurWhipRange(st, blurFrames, whipFrames, 1, n);
    finalizeBlurWhip(st, blurFrames, whipFrames);
    const chaosCand = new Uint8Array(n);
    const chaosEdges = [];
    scanChaosRange(st, chaosCand, chaosEdges, 1, n);
    finalizeChaos(st, chaosCand, chaosEdges);
  }
}

function scanBlurWhipRange(st, blurFrames, whipFrames, startIdx, endIdx) {
  const { metrics, n, cuts, wipeFrames, width, height } = st;
  const whipShiftLimit = Math.max(width, height) * 0.075;
  const windowEdges = [];
  for (let t = Math.max(1, startIdx); t < endIdx; t++) {
    const s = metrics[t];
    windowEdges.length = 0;
    // 仅在同镜头内（遇硬切 cuts 截断）估计基准边缘能量，防止高纹理镜头切入柔光低纹理镜头时跨镜头误报模糊。
    if (s.stdY >= 10) windowEdges.push(s.edgeEnergy);
    for (let k = t - 1; k >= Math.max(0, t - 16); k--) {
      if (cuts.has(k + 1)) break;
      if (metrics[k].stdY >= 10) windowEdges.push(metrics[k].edgeEnergy);
    }
    for (let k = t + 1; k <= Math.min(n - 1, t + 16); k++) {
      if (cuts.has(k)) break;
      if (metrics[k].stdY >= 10) windowEdges.push(metrics[k].edgeEnergy);
    }
    const refEdge = percentile(windowEdges, 0.75);
    const edgeDip = refEdge >= 8.5 && s.edgeEnergy < refEdge * 0.65;
    const strongEdgeDip = refEdge >= 8.5 && s.edgeEnergy < refEdge * 0.56;
    const blurCompRed = s.hasWarp && s.compMad >= 0 && s.rawMad > 0.004 ? 1 - s.compMad / s.rawMad : 0;
    const staticBlurOk =
      (s.rawMad >= 0.020 || s.rawUnsmoothedMad >= 0.024) &&
      (!s.hasWarp || s.compMad < 0 || s.compMad >= 0.020);
    const movingDefocusOk =
      strongEdgeDip && s.rawMad >= 0.010 && (!s.hasWarp || blurCompRed < 0.78);
    if (edgeDip && (staticBlurOk || movingDefocusOk) && s.stdY >= 6) {
      blurFrames[t] = 1;
    }
    if (!wipeFrames.has(t) && s.hasWarp && s.shiftMag >= whipShiftLimit &&
        (s.rawMad >= 0.12 || (refEdge >= 9 && s.edgeEnergy < refEdge * 0.78))) {
      whipFrames[t] = 1;
    }
  }
}

function finalizeBlurWhip(st, blurFrames, whipFrames) {
  const { metrics, n, cuts, flashFrames, noInterpolate, protectedFrames, transitions } = st;
  // 围绕已确认硬切（cuts）向两侧追踪最多 6 帧的单调失焦（A->blur）与回焦（blur->B）渐变模糊斜坡。
  for (const c of cuts) {
    if (c <= 0 || c >= n) continue;
    let leftStart = c - 1;
    const leftMinEdge = metrics[c - 1].edgeEnergy;
    let leftPeakEdge = leftMinEdge;
    let leftPeakStd = metrics[c - 1].stdY;
    while (leftStart > 0 && (c - 1 - leftStart) < 6) {
      if (cuts.has(leftStart) || flashFrames.has(leftStart)) break;
      const curE = metrics[leftStart].edgeEnergy;
      const prevE = metrics[leftStart - 1].edgeEnergy;
      const curStd = metrics[leftStart].stdY;
      const prevStd = metrics[leftStart - 1].stdY;
      const edgeRising = prevE > curE * 1.04;
      const deepBlurStep = curE < 6.5 && prevE >= curE * 0.92 && prevStd > curStd * 1.03;
      if (metrics[leftStart].rawMad >= 0.004 && (edgeRising || deepBlurStep)) {
        if (prevE > leftPeakEdge) leftPeakEdge = prevE;
        if (prevStd > leftPeakStd) leftPeakStd = prevStd;
        leftStart--;
      } else {
        break;
      }
    }
    const leftRampLen = (c - 1) - leftStart;
    const hasLeftRamp = leftRampLen >= 1 && leftPeakEdge >= 3.2 && leftPeakStd >= 12 && (
      leftPeakEdge >= leftMinEdge * 1.40 ||
      (leftRampLen >= 2 && leftPeakEdge >= leftMinEdge * 1.18)
    );

    let rightEnd = c;
    const rightMinEdge = metrics[c].edgeEnergy;
    let rightPeakEdge = rightMinEdge;
    let rightPeakStd = metrics[c].stdY;
    while (rightEnd + 1 < n && (rightEnd - c) < 6) {
      if (cuts.has(rightEnd + 1) || flashFrames.has(rightEnd + 1)) break;
      const curE = metrics[rightEnd].edgeEnergy;
      const nextE = metrics[rightEnd + 1].edgeEnergy;
      const curStd = metrics[rightEnd].stdY;
      const nextStd = metrics[rightEnd + 1].stdY;
      const edgeRising = nextE > curE * 1.04;
      const deepBlurStep = curE < 6.5 && nextE >= curE * 0.92 && nextStd > curStd * 1.03;
      if (metrics[rightEnd + 1].rawMad >= 0.004 && (edgeRising || deepBlurStep)) {
        if (nextE > rightPeakEdge) rightPeakEdge = nextE;
        if (nextStd > rightPeakStd) rightPeakStd = nextStd;
        rightEnd++;
      } else {
        break;
      }
    }
    const rightRampLen = rightEnd - c;
    const hasRightRamp = rightRampLen >= 1 && rightPeakEdge >= 3.2 && rightPeakStd >= 12 && (
      rightPeakEdge >= rightMinEdge * 1.40 ||
      (rightRampLen >= 2 && rightPeakEdge >= rightMinEdge * 1.18)
    );

    if (hasLeftRamp || hasRightRamp) {
      const rampA = hasLeftRamp ? leftStart + 1 : c;
      const rampB = hasRightRamp ? rightEnd : c;
      for (let k = Math.max(0, rampA - 1); k <= rampB; k++) protectedFrames.add(k);
      for (let k = rampA; k <= rampB; k++) noInterpolate.add(k);
      transitions.push({ from: Math.max(0, rampA - 1), to: rampB, kind: "blur" });
    }
  }

  const markRuns = (flags, kind) => {
    let start = -1;
    const flush = (a, b) => {
      const len = b - a + 1;
      const adjacentCut = cuts.has(a) || cuts.has(b + 1);
      if (len < 2 && !(adjacentCut && (metrics[a].rawMad >= 0.16 || kind === "blur"))) return;
      if (kind === "blur") {
        const startsAtTransition = a <= 1 || cuts.has(a) || cuts.has(a - 1) || noInterpolate.has(a) || noInterpolate.has(a - 1);
        const endsAtBoundary = b >= n - 1 || cuts.has(b + 1) || flashFrames.has(b + 1);
        if (startsAtTransition && endsAtBoundary) {
          const beforeIdx = Math.max(0, a - 1);
          const afterIdx = Math.min(n - 1, b + 1);
          const sameSceneReturn = b < n - 1 &&
            metrics[beforeIdx].slab && metrics[afterIdx].slab &&
            histDistanceAt(metrics[beforeIdx].slab, metrics[beforeIdx].off, metrics[afterIdx].slab, metrics[afterIdx].off) < 0.25;
          if (!sameSceneReturn) return;
        }
      }
      let extA = a;
      let extB = b;
      if (kind === "blur") {
        // 沿确认的模糊段向两侧追溯最多 3 帧单调失焦/回焦过渡斜坡（覆盖运动镜头渐强渐弱模糊首尾帧）。
        for (let step = 0; step < 3 && extA > 1; step++) {
          if (cuts.has(extA) || flashFrames.has(extA)) break;
          const prevE = metrics[extA - 1].edgeEnergy;
          const curE = metrics[extA].edgeEnergy;
          if (prevE > curE * 1.12 && metrics[extA].rawMad >= 0.005) extA--;
          else break;
        }
        for (let step = 0; step < 3 && extB + 1 < n; step++) {
          if (cuts.has(extB + 1) || flashFrames.has(extB + 1)) break;
          const curE = metrics[extB].edgeEnergy;
          const nextE = metrics[extB + 1].edgeEnergy;
          if (nextE > curE * 1.12 && metrics[extB + 1].rawMad >= 0.005) extB++;
          else break;
        }
      }
      for (let k = extA; k <= extB; k++) protectedFrames.add(k);
      if (extA > 0 && metrics[extA].rawMad >= 0.01) protectedFrames.add(extA - 1);
      const hasExitChange = extB + 1 < n && metrics[extB + 1].rawMad >= 0.015;
      const endEdge = hasExitChange ? extB + 1 : extB;
      for (let k = extA; k <= endEdge; k++) noInterpolate.add(k);
      transitions.push({ from: Math.max(0, extA - 1), to: endEdge, kind });
    };
    for (let t = 1; t < n; t++) {
      if (flags[t]) {
        if (start < 0) start = t;
      } else if (start >= 0) {
        flush(start, t - 1);
        start = -1;
      }
    }
    if (start >= 0) flush(start, n - 1);
  };
  markRuns(blurFrames, "blur");
  markRuns(whipFrames, "whip");
}

function scanChaosRange(st, chaosCand, chaosEdges, startIdx, endIdx) {
  const { metrics, noInterpolate } = st;
  // Step 2.7：故障风 / 连续高频混沌不可补帧检测（含跨分辨率频谱不变量 rawUnsmoothed/raw >= 1.95，覆盖 320p~1080p H.264 压缩灰度混沌）
  for (let t = Math.max(1, startIdx); t < endIdx; t++) {
    if (noInterpolate.has(t)) continue;
    const s = metrics[t];
    const compRed = s.hasWarp && s.compMad >= 0 && s.rawMad > 0.005 ? 1 - s.compMad / s.rawMad : 0;
    const noUsefulMotion = !s.hasWarp || compRed < 0.28 || (s.compMad >= 0 && s.compMad >= 0.042);
    const rawStrong = s.rawMad >= 0.14 || s.rawUnsmoothedMad >= 0.12;
    const structBroken = s.edgeChangeRatio >= 0.45 || s.normStructDiff >= 0.48;
    const hfRatio = s.rawUnsmoothedMad / (s.rawMad + 1e-6);
    const highFreqBurst =
      s.rawUnsmoothedMad >= 0.085 &&
      s.normStructDiff >= 0.54 &&
      (hfRatio >= 1.55 || s.edgeChangeRatio >= 0.38);
    const spectralChaos =
      compRed < 0.22 &&
      hfRatio >= 1.95 &&
      s.rawUnsmoothedMad >= 0.030 &&
      s.normStructDiff >= 0.24 &&
      s.histDist < 0.16 &&
      s.edgeChangeRatio >= 0.14 &&
      s.stdY < 48;
    // 低振幅彩色随机混沌（像素高频率剧烈抖动但平滑色度分布相近，连续 >= 2 帧即可与普通噪声区分）。
    const flatSpectralChaos =
      compRed < 0.24 &&
      hfRatio >= 1.65 &&
      s.rawUnsmoothedMad >= 0.018 &&
      s.normStructDiff >= 0.095 &&
      s.edgeChangeRatio >= 0.085 &&
      s.histDist < 0.08 &&
      s.stdY < 16;
    if (noUsefulMotion && ((rawStrong && structBroken) || highFreqBurst)) {
      chaosEdges.push(t);
      chaosCand[t] = 2;
    } else if (spectralChaos || flatSpectralChaos || (noUsefulMotion && s.rawUnsmoothedMad >= 0.075 && s.normStructDiff >= 0.50 && hfRatio >= 1.45)) {
      chaosCand[t] = 1;
    }
  }
}

function finalizeChaos(st, chaosCand, chaosEdges) {
  const { metrics, n, noInterpolate, protectedFrames, transitions } = st;
  // 连续 >= 2 帧高频结构破坏但未达单帧硬阈值（例如重压缩灰度混沌）时整段纳入不可补帧集合。
  for (let t = 1; t < n; t++) {
    if (chaosCand[t] === 1 && ((t > 1 && chaosCand[t - 1] > 0) || (t + 1 < n && chaosCand[t + 1] > 0))) {
      chaosEdges.push(t);
    }
  }
  for (const t of chaosEdges) {
    noInterpolate.add(t);
    protectedFrames.add(t);
    protectedFrames.add(t - 1);
    transitions.push({ from: t - 1, to: t, kind: "chaos" });
  }
  const heavy = chaosEdges.slice().sort((a, b) => a - b);
  for (let i = 0; i + 2 < heavy.length; i++) {
    if (heavy[i + 2] - heavy[i] <= 6) {
      for (let k = heavy[i]; k <= heavy[i + 2]; k++) {
        const mk = metrics[k];
        const cRed = mk.hasWarp && mk.compMad >= 0 && mk.rawMad > 0.005 ? 1 - mk.compMad / mk.rawMad : 0;
        const midSmooth = mk.hasWarp && cRed >= 0.45 && mk.normStructDiff < 0.25 && mk.rawUnsmoothedMad < 0.05;
        if (!midSmooth) {
          noInterpolate.add(k);
          protectedFrames.add(k);
        }
      }
    }
  }
}

function initDuplicateState(st) {
  const { n, profile, anime, cuts, noInterpolate } = st;
  // 预建镜头归属表：硬切与不可补帧边界严格隔断同镜头邻域搜索，杜绝跨镜头前景串扰。
  const shotId = new Int32Array(n);
  let curShot = 0;
  for (let t = 1; t < n; t++) {
    if (cuts.has(t) || noInterpolate.has(t)) curShot++;
    shotId[t] = curShot;
  }
  return {
    st,
    thresh: staticThresholds(profile),
    shotId,
    isStatic: new Uint8Array(n),
    bgKind: new Array(n).fill(null),
    bgPureGlobal: new Uint8Array(n),
    bgResid: new Float32Array(n),
    subjectMotion: new Float32Array(n),
    silAreas: new Float32Array(n),
    rawAnchorConfirm: new Uint8Array(n),
    anchorConfirmedSubject: new Uint8Array(n),
    compactSubjectFrame: new Uint8Array(n),
    panMeanLim: anime ? 0.011 : 0.0085,
    panBlockLim: anime ? 0.036 : 0.030,
    panEdgeLim: anime ? 0.15 : 0.12,
    fgStaticLim: anime ? 0.84 : 0.88,
    fgBlockLim: anime ? 0.020 : 0.016,
    fgEdgeLim: anime ? 0.020 : 0.015,
    bgShareLim: anime ? 0.68 : 0.76
  };
}

function stepDupStatic(ds, startIdx, endIdx) {
  const { st, thresh, isStatic } = ds;
  const { metrics, n, cuts, noInterpolate, protectedFrames, duplicateReasons } = st;
  for (let t = Math.max(1, startIdx); t < endIdx; t++) {
    if (protectedFrames.has(t) || cuts.has(t) || noInterpolate.has(t)) continue;
    const s = metrics[t];
    if (s.staticLocalActionBlocked) continue;

    // 缓慢连续运动保护：隔帧差显著累积时说明画面在持续均匀漂移，不按静态重复处理。
    const stepPrev = s.rawMad;
    const stepNext = t + 1 < n ? metrics[t + 1].rawMad : 0;
    const lag2Next = t + 1 < n ? metrics[t + 1].lag2Mad : -1;
    const lag2Prev = s.lag2Mad;
    const stepPrev2 = t >= 2 ? metrics[t - 1].rawMad : 0;
    const forwardDrift =
      stepPrev > 0.0012 && stepNext > 0.0012 &&
      stepNext <= stepPrev * 1.8 && stepPrev <= stepNext * 1.8 &&
      lag2Next >= 0 && lag2Next >= Math.min(stepPrev, stepNext) * 1.48;
    const backwardDrift =
      stepPrev > 0.0012 && stepPrev2 > 0.0012 &&
      stepPrev <= stepPrev2 * 1.8 && stepPrev2 <= stepPrev * 1.8 &&
      lag2Prev >= 0 && lag2Prev >= Math.min(stepPrev, stepPrev2) * 1.48;
    if (forwardDrift || backwardDrift) continue;

    // 低对比度持续慢移保护（如渐变天空/云层每帧 1px 移动）：利用 Slab 16x9 缩略图检查 4/8 帧跨度累计位移是否单调放大，
    // 静态随机噪点不随跨度累计（dS ≈ dHalf），不会误拒带噪静态重复帧。
    let longThumbDrift = false;
    if (s.slab && metrics[t - 1].slab) {
      const d1 = thumbDistanceAt(metrics[t - 1].slab, metrics[t - 1].off, s.slab, s.off);
      if (d1 >= 0.0005 && d1 < 0.012) {
        const checkSpan = (a, b, span) => {
          if (a < 0 || b >= n || !metrics[a].slab || !metrics[b].slab) return false;
          const mid = (a + b) >> 1;
          if (!metrics[mid].slab) return false;
          const dS = thumbDistanceAt(metrics[a].slab, metrics[a].off, metrics[b].slab, metrics[b].off);
          const dHalf = thumbDistanceAt(metrics[a].slab, metrics[a].off, metrics[mid].slab, metrics[mid].off);
          return dS >= Math.max(0.0040, d1 * (span * 0.58)) && dS >= dHalf * 1.45;
        };
        for (const span of [4, 8]) {
          if (checkSpan(t - span, t, span) || checkSpan(t, t + span, span) || checkSpan(t - (span >> 1), t + (span >> 1), span)) {
            longThumbDrift = true;
            break;
          }
        }
      }
    }
    if (longThumbDrift) continue;

    const effClean = s.hasAnchorStatic ? s.ancCleanMad : s.cleanMad;
    const effBlock = s.hasAnchorStatic ? s.ancBlockMax : s.blockMaxDiff;
    const effEdge = s.hasAnchorStatic ? s.ancEdgeRatio : s.edgeChangeRatio;
    const effBlockEdge = s.hasAnchorStatic ? s.ancBlockEdgeMax : 0;
    const effSpikes = s.hasAnchorStatic ? s.ancMaxSpikes : s.maxSpikePixels;
    if (effClean <= thresh.mean && effBlock <= thresh.block && effEdge <= thresh.edge &&
        effBlockEdge <= thresh.blockEdge && effSpikes < thresh.localSpikePixels) {
      isStatic[t] = 1;
      duplicateReasons.set(t, "static");
    }
  }
}

function stepDupPreScan(ds, startIdx, endIdx) {
  const { st, silAreas, rawAnchorConfirm, compactSubjectFrame } = ds;
  const { metrics, cuts, noInterpolate } = st;
  for (let t = Math.max(1, startIdx); t < endIdx; t++) {
    const s = metrics[t];
    silAreas[t] = s.hasSilhouette ? s.silFgArea : 0;
    if (!s.hasSilhouette || s.silLocalActionBlocked || s.isEdgeOverlayOnly || cuts.has(t) || noInterpolate.has(t)) continue;
    const ancRatio = s.silFgStrongEdges > 0 ? s.silFgAncMismatch / s.silFgStrongEdges : 0;
    const warpRatio = s.silFgStrongEdges > 0 ? s.silFgWarpMismatch / s.silFgStrongEdges : 0;
    const texSep = s.texturedCompMad >= 0 && s.texturedDualMad >= 0 && (
      s.texturedCompMad > s.texturedDualMad * 1.42 + 0.0011 ||
      (s.texturedCompMad - s.texturedDualMad >= 0.0024 && s.texturedCompMad > s.texturedDualMad * 1.26)
    );
    const strongNoiseAncConfirm =
      s.silFgAncMismatch >= 120 && ancRatio >= 0.16 && s.silFgWarpMismatch >= 14;
    // 多帧累计确认须具备真实抗模糊错位与双层纹理分离（或高密度累计错位抗噪底稀释），杜绝纯风景单帧共振。
    const hasAncConfirm = s.cumShiftMag >= 1.25 && s.silFgArea >= 0.004 && s.silFgArea <= 0.88 &&
      s.silFgStrongEdges >= 16 && (s.silFgEdgeMean >= 6.0 || s.silFgVar >= 150) &&
      ((s.silFgWarpMismatch >= 12 && s.silFgAncMismatch >= 20 && ancRatio >= 0.14 && (texSep || s.silFgArea < 0.08)) ||
       (s.silFgWarpMismatch >= 20 && warpRatio >= 0.16 && (texSep || s.silFgArea < 0.08)) ||
       strongNoiseAncConfirm);
    if (hasAncConfirm) rawAnchorConfirm[t] = 1;

    const isCompact = s.silFgArea >= 0.004 && s.silFgArea < 0.055 &&
      (s.silFgEdgeMean >= 7.0 || s.silFgVar >= 155) &&
      s.silFgStrongEdges >= 16 &&
      ((s.silFgWarpMismatch >= 12 && warpRatio >= 0.22) || (s.silFgAncMismatch >= 16 && ancRatio >= 0.26));
    if (isCompact) compactSubjectFrame[t] = 1;
  }
}

function stepDupConfirm(ds, startIdx, endIdx) {
  const { st, shotId, rawAnchorConfirm, anchorConfirmedSubject } = ds;
  const { metrics, n } = st;
  // 多帧持续性验证严格限定在同镜头 shotId[k] === shotId[t] 内，绝不跨越硬切或不可补帧边。
  for (let t = Math.max(1, startIdx); t < endIdx; t++) {
    if (!rawAnchorConfirm[t]) continue;
    const myShot = shotId[t];
    let confirmCount = 1;
    let collapsed = false;
    for (let k = t - 1; k >= Math.max(1, t - 2); k--) {
      if (shotId[k] !== myShot) break;
      if (rawAnchorConfirm[k]) confirmCount++;
      if (metrics[k].hasSilhouette && !metrics[k].silLocalActionBlocked && metrics[k].silFgArea < 0.003) collapsed = true;
    }
    for (let k = t + 1; k <= Math.min(n - 1, t + 2); k++) {
      if (shotId[k] !== myShot) break;
      if (rawAnchorConfirm[k]) confirmCount++;
      if (metrics[k].hasSilhouette && !metrics[k].silLocalActionBlocked && metrics[k].silFgArea < 0.003) collapsed = true;
    }
    if (!collapsed && (confirmCount >= 2 || metrics[t].silFgAncMismatch >= 150)) {
      anchorConfirmedSubject[t] = 1;
    }
  }
}

function stepDupBg(ds, startIdx, endIdx) {
  const {
    st, shotId, isStatic, bgKind, bgPureGlobal, bgResid, subjectMotion, silAreas,
    anchorConfirmedSubject, compactSubjectFrame,
    panMeanLim, panBlockLim, panEdgeLim, fgStaticLim, fgBlockLim, fgEdgeLim, bgShareLim
  } = ds;
  const { metrics, n, anime, cuts, noInterpolate, protectedFrames, duplicateReasons } = st;

  for (let t = Math.max(1, startIdx); t < endIdx; t++) {
    const s = metrics[t];
    const hasValidDual = Boolean(s.hasWarp && s.dualMinBlockMax >= 0);
    const baseDual = hasValidDual ? Math.min(s.blockMaxDiff, s.dualMinBlockMax) : s.blockMaxDiff;
    subjectMotion[t] = s.silLocalActionBlocked ? Math.max(baseDual, s.silLocalActionStrength) : baseDual;
    if (isStatic[t] || protectedFrames.has(t) || cuts.has(t) || noInterpolate.has(t)) continue;

    // 所有背景运动路径统一接受低分 + 高分双尺度主体局部微动复核（保护口型、眨眼与中远景肢体动作）。
    if (s.hasSilhouette && s.silLocalActionBlocked) continue;

    const myShot = shotId[t];
    const hasPanMotion =
      hasValidDual &&
      s.shiftMag >= 0.22 &&
      s.dualReduction >= 0.39 &&
      (
        (s.warpBetterFrac >= 0.10 && (s.borderWarpFrac >= 0.12 || s.borderMovingShare >= 0.32)) ||
        (s.borderWarpShare >= 0.40 && s.warpBetterFrac >= 0.032)
      );

    // 高速背景平移（shiftMag >= 7，等效 320p >= 14px/帧）存在宽背风露底块，在具备强独立静止前景证据且单块残差
    // 未达大幅换姿硬上限（<= 0.072）时，允许用 85% 分位块残差容忍单块露底，但仍保留高速同镜头相对跳峰否决。
    const strongFastPanSubject =
      hasPanMotion &&
      s.shiftMag >= 7.0 &&
      s.hasSilhouette &&
      s.silFgArea >= 0.04 &&
      s.silFgWarpMismatch >= 80 &&
      s.distinctFgCount >= 80 &&
      s.dualReduction >= 0.72 &&
      s.dualMinBlockP85 >= 0 &&
      s.dualMinBlockMax <= 0.072;
    const effDualBlock = strongFastPanSubject ? s.dualMinBlockP85 : s.dualMinBlockMax;

    const panAligned =
      hasPanMotion &&
      s.dualMinMad <= (strongFastPanSubject ? panMeanLim * 1.45 : panMeanLim) &&
      effDualBlock <= panBlockLim &&
      s.dualMinEdgeRatio <= panEdgeLim;

    // 仅在同镜头 shotId 内前后各最多 5 帧检查多帧累计主体确认，遇到硬切或禁补边立即终止该侧搜索。
    let nearAnchorConfirmed = anchorConfirmedSubject[t] === 1;
    if (!nearAnchorConfirmed) {
      for (let d = 1; d <= 5 && t + d < n; d++) {
        if (shotId[t + d] !== myShot) break;
        if (anchorConfirmedSubject[t + d]) { nearAnchorConfirmed = true; break; }
      }
      if (!nearAnchorConfirmed) {
        for (let d = 1; d <= 5 && t - d >= 1; d++) {
          if (shotId[t - d] !== myShot) break;
          if (anchorConfirmedSubject[t - d]) { nearAnchorConfirmed = true; break; }
        }
      }
    }

    const warpRatio = s.silFgStrongEdges > 0 ? s.silFgWarpMismatch / s.silFgStrongEdges : 0;
    const ancRatio = s.silFgStrongEdges > 0 ? s.silFgAncMismatch / s.silFgStrongEdges : 0;
    const texSeparated = s.texturedCompMad >= 0 && s.texturedDualMad >= 0 && (
      s.texturedCompMad > s.texturedDualMad * 1.42 + 0.0011 ||
      (s.texturedCompMad - s.texturedDualMad >= 0.0024 && s.texturedCompMad > s.texturedDualMad * 1.26)
    );
    const subpixelSlowPan = hasPanMotion && s.shiftMag < 1.15;

    // 独立静止前景特征：必须具备高浓度独立静止错位且与全局运动产生双层纹理分离（或高密度累计错位），隔绝纯风景单帧共振与亚像素慢移伪错位。
    const slowAncVerified = !subpixelSlowPan || s.cumShiftMag < 1.25 || s.silFgAncMismatch >= 12 || anchorConfirmedSubject[t] === 1;
    const hasDistinctStaticFg = slowAncVerified && (
      (s.distinctFgCount >= 24 && s.distinctFgFrac >= 0.0022 && texSeparated &&
        (!subpixelSlowPan || (s.hasSilhouette && s.silFgWarpMismatch >= 48 && warpRatio >= 0.06))) ||
      (s.hasSilhouette && s.silFgWarpMismatch >= 16 &&
        ((warpRatio >= 0.14 && (!subpixelSlowPan || texSeparated)) ||
         (s.silFgWarpMismatch >= (subpixelSlowPan ? 48 : 28) && (!subpixelSlowPan || warpRatio >= 0.06) && texSeparated))) ||
      (anchorConfirmedSubject[t] === 1 && s.silFgAncMismatch >= 24 && ancRatio >= 0.15) ||
      (compactSubjectFrame[t] === 1)
    );

    const slowPanVerifiedSubject = !subpixelSlowPan || hasDistinctStaticFg || nearAnchorConfirmed;

    // 纯风景刚体平移防护：当单层全局补偿就能极高精度解释全图每一块且无显著双层纹理分离时，说明不存在独立静止主体。
    const singleLayerCompRed = s.rawMad > 0.003 && s.compMad >= 0 ? clamp(1 - s.compMad / (s.rawMad + 0.0005), 0, 1) : 0;
    const strongTexSep = s.texturedCompMad >= 0 && s.texturedDualMad >= 0 &&
      s.texturedCompMad > s.texturedDualMad * 2.5 + 0.0012;
    const strongPureGlobal =
      hasValidDual &&
      !strongTexSep &&
      s.rawMad > 0.004 &&
      s.compMad >= 0 &&
      s.compMad <= 0.012 &&
      singleLayerCompRed >= 0.72 &&
      s.compBlockMax >= 0 &&
      s.compBlockMax <= 0.028;

    const pureGlobalMotion = strongPureGlobal || Boolean(s.isEdgeOverlayOnly) || (
      hasValidDual &&
      !hasDistinctStaticFg &&
      !(subpixelSlowPan && nearAnchorConfirmed) &&
      s.rawMad > 0.003 &&
      (s.texturedCompMad >= 0 ? s.texturedCompMad : s.compMad) <=
        Math.max(0.022, (s.texturedDualMad >= 0 ? s.texturedDualMad : s.dualMinMad) * 1.9)
    );

    // 同镜头局部双层残差相对尖峰检查：中高速平移下人物换姿时，该帧双层块残差显著高于前后安静移动背景帧；
    // 对近景大轮廓静止主体提高门槛避免亮窗干扰；对高速平移同样保留高块+高均值双重跳峰否决，防止大换姿帧被误删。
    let localDualSpike = false;
    const isLargeSil = s.hasSilhouette && s.distinctFgCount >= 400;
    const spikeMinBlk = isLargeSil ? 0.021 : 0.0068;
    const cleanDualParallax = Boolean(s.hasWarp2 && s.dualMinBlockP85 >= 0 && s.dualMinBlockP85 <= 0.008 && s.dualMinMad <= 0.0045);
    if (hasValidDual && s.shiftMag >= 1.2 && !cleanDualParallax) {
      let minNbDual = 1;
      let minNbMad = 1;
      for (const k of [t - 1, t + 1]) {
        if (k >= 1 && k < n && shotId[k] === myShot && metrics[k].hasWarp && metrics[k].dualMinBlockMax >= 0) {
          if (metrics[k].dualMinBlockMax < minNbDual) minNbDual = metrics[k].dualMinBlockMax;
          if (metrics[k].dualMinMad >= 0 && metrics[k].dualMinMad < minNbMad) minNbMad = metrics[k].dualMinMad;
        }
      }
      if (!strongFastPanSubject) {
        if (s.dualMinBlockMax >= spikeMinBlk && minNbDual < 0.0095 &&
            s.dualMinBlockMax >= minNbDual * (isLargeSil ? 1.85 : 1.75) + (isLargeSil ? 0.0025 : 0.0018)) {
          localDualSpike = true;
        }
      } else if (s.dualMinBlockMax >= 0.060 && s.dualMinBlockP85 >= 0.015 &&
          minNbMad < 1 && s.dualMinMad >= minNbMad * 1.38 + 0.0020 &&
          s.dualMinBlockMax >= minNbDual * 1.35 + 0.012) {
        localDualSpike = true;
      }
    }

    // 路径 2C：独立静止人物主体（含中远景小人物、偏心人物、上下黑边、高速与慢速带噪背景）+ 动背景，不限连续帧数。
    if (s.hasSilhouette && s.histDist < 0.28 && !pureGlobalMotion && slowPanVerifiedSubject && !localDualSpike) {
      const hasLargeSilhouette =
        s.silFgArea >= 0.055 && s.silFgArea <= 0.88 &&
        (s.silFgEdgeMean >= 6.0 || s.silFgVar >= 150) &&
        s.silFgStrongEdges >= 16;

      let compactConsistent = false;
      if (compactSubjectFrame[t]) {
        if (s.silFgWarpMismatch >= 16 || s.silFgAncMismatch >= 24) {
          compactConsistent = true;
        } else {
          for (let d = 1; d <= 2 && t + d < n; d++) {
            if (shotId[t + d] !== myShot) break;
            if (compactSubjectFrame[t + d] && Math.hypot(s.silFgCx - metrics[t + d].silFgCx, s.silFgCy - metrics[t + d].silFgCy) <= 0.16) {
              compactConsistent = true;
              break;
            }
          }
          if (!compactConsistent) {
            for (let d = 1; d <= 2 && t - d >= 1; d++) {
              if (shotId[t - d] !== myShot) break;
              if (compactSubjectFrame[t - d] && Math.hypot(s.silFgCx - metrics[t - d].silFgCx, s.silFgCy - metrics[t - d].silFgCy) <= 0.16) {
                compactConsistent = true;
                break;
              }
            }
          }
        }
      }

      const exteriorFastBg =
        s.silBgMotion >= 0.12 &&
        (s.silRimMove >= (anime ? 0.42 : 0.50) || s.silBorderMove >= (anime ? 0.38 : 0.46));

      const slowPanBg =
        panAligned && (hasDistinctStaticFg || nearAnchorConfirmed) &&
        (s.silBgMotion >= 0.02 || s.silAncBgMoved >= 0.03 || s.borderWarpShare >= 0.40);

      let localMaxSil = s.silFgArea;
      for (let k = t - 1; k >= Math.max(1, t - 3); k--) {
        if (shotId[k] !== myShot) break;
        if (silAreas[k] > localMaxSil) localMaxSil = silAreas[k];
      }
      for (let k = t + 1; k <= Math.min(n - 1, t + 3); k++) {
        if (shotId[k] !== myShot) break;
        if (silAreas[k] > localMaxSil) localMaxSil = silAreas[k];
      }
      const silhouetteIntact = hasPanMotion ? panAligned : (localMaxSil <= 0 || s.silFgArea >= localMaxSil * 0.85);

      if ((hasLargeSilhouette || compactConsistent) && silhouetteIntact && (exteriorFastBg || slowPanBg)) {
        duplicateReasons.set(t, "bg_motion");
        continue;
      }
    }

    if (s.histDist >= 0.14 || s.rawMad >= 0.16 || localDualSpike) continue;

    // 路径 2B：前景强线条主体静止 + 低边缘背景/粒子/云雾变化
    const bgLayerValid =
      !pureGlobalMotion &&
      s.fgBlockCount >= 2 &&
      s.fgBlockFrac >= 0.10 && s.fgBlockFrac <= 0.82 &&
      s.fgStaticFrac >= fgStaticLim &&
      s.fgMaxBlockDiff <= fgBlockLim &&
      s.fgEdgeDiff <= fgEdgeLim &&
      s.bgChangeShare >= bgShareLim &&
      s.newEdgeRatio <= 0.12 &&
      s.blockMaxDiff <= 0.065;

    if (panAligned) {
      // 整屏镜头平移/缩放（含一拍二/拍三中人物随镜头移动或小占比角色），送入镜头内作画节律护栏。
      bgKind[t] = "pan";
      bgPureGlobal[t] = pureGlobalMotion ? 1 : 0;
      bgResid[t] = effDualBlock;
    } else if (bgLayerValid) {
      bgKind[t] = "bg_layer";
      bgPureGlobal[t] = 0;
      bgResid[t] = s.fgMaxBlockDiff;
    }
  }
}

function processRhythmSegment(ds, shotStart, shotEnd, maxBgRun) {
  const { st, isStatic, bgKind, bgPureGlobal, bgResid, subjectMotion } = ds;
  const { metrics, anime, protectedFrames, duplicateReasons } = st;
  if (shotEnd - shotStart < 3) return;

  const runs = [];
  let from = -1;
  for (let t = shotStart + 1; t < shotEnd; t++) {
    if (bgKind[t]) {
      if (from < 0) from = t;
    } else if (from >= 0) {
      runs.push({ from, to: t });
      from = -1;
    }
  }
  if (from >= 0) runs.push({ from, to: shotEnd });
  if (!runs.length) return;

  const spikeFloor = anime ? 0.026 : 0.032;
  const spikeRatio = anime ? 1.9 : 2.2;

  const isGlobalCollapse = mk => {
    const cRed = mk.hasWarp && mk.compMad >= 0 && mk.rawMad > 0.004 ? 1 - mk.compMad / mk.rawMad : 0;
    return mk.changedBlockFrac >= 0.72 && (!mk.hasWarp || cRed < 0.28) && (!mk.hasSilhouette || mk.silFgArea < 0.02);
  };

  for (const run of runs) {
    const len = run.to - run.from;
    if (len > maxBgRun) continue;

    let resSum = 0;
    let isLayerOnly = true;
    let isPureGlobalPan = true;
    for (let t = run.from; t < run.to; t++) {
      resSum += bgResid[t];
      if (bgKind[t] !== "bg_layer") isLayerOnly = false;
      if (bgKind[t] !== "pan" || !bgPureGlobal[t]) isPureGlobalPan = false;
    }
    // 纯全局平移段（无独立静止主体，仅适用于随镜头平移的一拍二/拍三/拍四）：单段保持长度不超过 3 帧，防压缩纯风景空镜。
    if (isPureGlobalPan && len > 3) continue;
    const avgRes = resSum / len;

    const measureMotion = k => {
      if (isLayerOnly && metrics[k].fgBlockCount >= 2) {
        return Math.max(subjectMotion[k], metrics[k].fgMaxBlockDiff);
      }
      return subjectMotion[k];
    };
    const isSpike = k => {
      if (k <= shotStart || k >= shotEnd || isStatic[k] || bgKind[k] || protectedFrames.has(k)) return false;
      const mk = metrics[k];
      if (isGlobalCollapse(mk)) return false;
      // 若单层全局刚体补偿已极高精度解释整图每一块（无任何局部动作块），不因局部边缘偶发误报当作作画动作峰值。
      const singleRed = mk.hasWarp && mk.rawMad > 0.003 && mk.compMad >= 0 ? clamp(1 - mk.compMad / (mk.rawMad + 0.0005), 0, 1) : 0;
      const pureGlobalFrame = Boolean(mk.isEdgeOverlayOnly) || (
        mk.hasWarp && mk.compMad >= 0 && mk.compMad <= 0.012 &&
        singleRed >= 0.72 && mk.compBlockMax >= 0 && mk.compBlockMax <= 0.030
      );
      if (pureGlobalFrame) return false;
      if (mk.silLocalActionBlocked) return true;
      return measureMotion(k) >= Math.max(spikeFloor, avgRes * spikeRatio);
    };

    if (isPureGlobalPan) {
      // 纯全局平移必须处于真实多拍作画节奏中（同镜头至少存在 2 个局部动作峰值），避免单次孤立抖动或翻转压缩整段风景空镜。
      let shotSpikes = 0;
      for (let k = shotStart + 1; k < shotEnd; k++) {
        if (isSpike(k)) {
          shotSpikes++;
          if (shotSpikes >= 2) break;
        }
      }
      if (shotSpikes < 2) continue;
    }

    let hasAdjacentSpike = isSpike(run.to) || isSpike(run.from - 1);
    if (!hasAdjacentSpike && (run.to === shotEnd || run.from === shotStart + 1)) {
      const winStart = Math.max(shotStart + 1, run.from - 5);
      const winEnd = Math.min(shotEnd - 1, run.to + 4);
      for (let k = winStart; k <= winEnd; k++) {
        if (isSpike(k)) {
          hasAdjacentSpike = true;
          break;
        }
      }
    }

    if (hasAdjacentSpike) {
      for (let t = run.from; t < run.to; t++) {
        duplicateReasons.set(t, "bg_motion");
      }
    }
  }
}

function stepDupRhythm(ds) {
  const { n, frameRate, noInterpolate } = ds.st;
  const maxBgRun = clamp(Math.round(frameRate * 0.22), 3, 5);
  const boundaries = [0, ...[...noInterpolate].filter(i => i > 0 && i < n).sort((a, b) => a - b), n];
  for (let seg = 0; seg + 1 < boundaries.length; seg++) {
    processRhythmSegment(ds, boundaries[seg], boundaries[seg + 1], maxBgRun);
  }
}

async function stepDupRhythmAsync(ds, ensureAlive, yieldTick, chunkSize) {
  const { n, frameRate, noInterpolate } = ds.st;
  const maxBgRun = clamp(Math.round(frameRate * 0.22), 3, 5);
  const boundaries = [0, ...[...noInterpolate].filter(i => i > 0 && i < n).sort((a, b) => a - b), n];
  let processed = 0;
  for (let seg = 0; seg + 1 < boundaries.length; seg++) {
    ensureAlive();
    const a = boundaries[seg];
    const b = boundaries[seg + 1];
    processRhythmSegment(ds, a, b, maxBgRun);
    processed += b - a;
    if (processed >= chunkSize) {
      processed = 0;
      await yieldTick();
    }
  }
}

function stepDetectDuplicates(st, checkAbort) {
  const ds = initDuplicateState(st);
  const n = st.n;
  const CHUNK = 2048;
  for (let s = 1; s < n; s += CHUNK) { checkAbort(s); stepDupStatic(ds, s, Math.min(n, s + CHUNK)); }
  for (let s = 1; s < n; s += CHUNK) { checkAbort(s); stepDupPreScan(ds, s, Math.min(n, s + CHUNK)); }
  for (let s = 1; s < n; s += CHUNK) { checkAbort(s); stepDupConfirm(ds, s, Math.min(n, s + CHUNK)); }
  for (let s = 1; s < n; s += CHUNK) { checkAbort(s); stepDupBg(ds, s, Math.min(n, s + CHUNK)); }
  checkAbort(0);
  stepDupRhythm(ds);
}

function finalizeTimelineState(st) {
  const kept = new Set();
  for (let t = 0; t < st.n; t++) {
    if (!st.duplicateReasons.has(t)) kept.add(t);
  }
  return {
    frames: st.frames,
    kept,
    cuts: st.cuts,
    noInterpolate: st.noInterpolate,
    transitions: st.transitions,
    duplicateReasons: st.duplicateReasons,
    activeBox: st.activeBox,
    ...(st.transitionModel ? { transitionModel: st.transitionModel } : {}),
    ...(st.transitionFallback ? { transitionFallback: st.transitionFallback } : {})
  };
}

/**
 * 融合外部深度学习转场模型（TransNetV2 ONNX）的逐帧概率结果：
 * - 索引严格对齐：TransNetV2 索引 i 表示帧 i -> i+1 的切变，映射到边索引 t = i + 1；
 * - single[i] >= 0.50 标为硬切；all[i] 经双滞回阈值与单镜头平移/静止拖尾收束后标为渐变转场；
 * - 在去重决策之前注入 cuts / noInterpolate / protectedFrames，同时保护补帧与去重不跨镜、不误删转场。
 */
function applyExternalTransitions(st, external) {
  if (!external) return;
  const { single, all } = external;
  const n = st.n;
  const validSeq = v => Array.isArray(v) || ArrayBuffer.isView(v);
  if (!validSeq(single) || !validSeq(all) || single.length !== n || all.length !== n) {
    console.warn(
      `AeLocalizer: TransNetV2 frame count mismatch (expected ${n}, got ${single?.length}/${all?.length}), falling back to rule-based transitions.`
    );
    st.transitionFallback = "TransNetV2 输出帧数与视频不匹配，已自动回退至内置规则转场检测。";
    return;
  }
  const { metrics, cuts, noInterpolate, protectedFrames, transitions } = st;
  const maxEdgeIdx = n - 2; // 对应最后一条有效边 t = n - 1
  if (maxEdgeIdx < 0) return;

  // 1) 硬切注入
  for (let i = 0; i <= maxEdgeIdx; i++) {
    const sProb = Number(single[i]);
    if (Number.isFinite(sProb) && sProb >= 0.50) {
      const t = i + 1;
      const alreadyCut = cuts.has(t);
      cuts.add(t);
      noInterpolate.add(t);
      protectedFrames.add(t);
      protectedFrames.add(t - 1);
      if (!alreadyCut) {
        transitions.push({ from: t, to: t, kind: "transnet_cut" });
      }
    }
  }

  // 2) 渐变转场区间注入（双滞回阈值 + 正常单镜头平移/静止拖尾收束）
  const isSmoothOrQuietTail = idx => {
    const sProb = Number(single[idx]) || 0;
    const aProb = Number(all[idx]) || 0;
    if (aProb >= 0.72 || sProb >= 0.35) return false;
    const m = metrics[idx + 1];
    if (!m) return false;
    if (m.rawMad < 0.008) return true;
    if (m.hasWarp && m.compMad >= 0 && m.compMad < 0.010 && m.rawMad > 0.003) {
      const cRed = 1 - m.compMad / (m.rawMad + 1e-4);
      if (cRed > 0.78) return true;
    }
    return false;
  };

  let segStart = -1;
  let peakAll = 0;
  let peakSingle = 0;
  const flushGradual = (a, b) => {
    if (peakAll < 0.55 && peakSingle < 0.45) return;
    let lo = a;
    let hi = b;
    while (hi > lo && isSmoothOrQuietTail(hi)) hi--;
    while (lo < hi && isSmoothOrQuietTail(lo)) lo++;
    if (lo === hi && isSmoothOrQuietTail(lo)) return;
    let newlyBlocked = 0;
    for (let idx = lo; idx <= hi; idx++) {
      const t = idx + 1;
      if (!noInterpolate.has(t)) newlyBlocked++;
      noInterpolate.add(t);
      protectedFrames.add(t);
      protectedFrames.add(t - 1);
    }
    if (newlyBlocked > 0 || (hi > lo && !cuts.has(lo + 1))) {
      transitions.push({ from: lo + 1, to: hi + 1, kind: "transnet_gradual" });
    }
  };

  for (let i = 0; i <= maxEdgeIdx; i++) {
    const sProb = Number(single[i]) || 0;
    const aProb = Number(all[i]) || 0;
    if (aProb >= 0.45 || sProb >= 0.45) {
      if (segStart < 0) {
        segStart = i;
        peakAll = aProb;
        peakSingle = sProb;
      } else {
        if (aProb > peakAll) peakAll = aProb;
        if (sProb > peakSingle) peakSingle = sProb;
      }
    } else if (segStart >= 0) {
      flushGradual(segStart, i - 1);
      segStart = -1;
      peakAll = 0;
      peakSingle = 0;
    }
  }
  if (segStart >= 0) flushGradual(segStart, maxEdgeIdx);

  st.transitionModel = {
    provider: external.provider || "TransNetV2",
    ...(external.version ? { version: external.version } : {}),
    backend: external.backend || "CPU"
  };
}

/**
 * 同步时序决策引擎（兼容单测与直接内存调用）。
 */
function classifyTimeline(metrics, options = {}) {
  const st = initTimelineState(metrics, options);
  if (options.transitionFallback) st.transitionFallback = options.transitionFallback;
  if (st.n <= 1) return finalizeTimelineState(st);
  const checkAbort = index => {
    if ((index & 2047) === 0 && st.signal?.aborted) throw failure("canceled", "任务已取消。");
  };
  stepDetectTransitions(st, 1, st.n, "scores");
  checkAbort(0);
  stepDetectTransitions(st, 1, st.n, "flash");
  stepDetectTransitions(st, 1, st.n, "multiFlash");
  checkAbort(0);
  stepDetectTransitions(st, 1, st.n, "cuts");
  checkAbort(0);
  stepDetectTransitions(st, 1, st.n, "wipeFadeCrossfade");
  checkAbort(0);
  stepDetectTransitions(st, 1, st.n, "blurWhipChaos");
  checkAbort(0);
  applyExternalTransitions(st, options.externalTransitions);
  if (st.mode !== "transitions") {
    stepDetectDuplicates(st, checkAbort);
  }
  return finalizeTimelineState(st);
}

/**
 * 异步可中断时序决策引擎：全阶段（含擦除四向扫描、多尺度叠化、模糊/甩镜/混沌与作画节律）按块分片主动让出事件循环，
 * 确保长片分析期间取消信号与宿主请求能低延迟响应。
 */
async function classifyTimelineAsync(metrics, options = {}) {
  const st = initTimelineState(metrics, options);
  if (options.transitionFallback) st.transitionFallback = options.transitionFallback;
  if (st.n <= 1) return finalizeTimelineState(st);
  const yieldTick = () => new Promise(resolve => setImmediate(resolve));
  const ensureAlive = () => {
    if (st.signal?.aborted) throw failure("canceled", "任务已取消。");
  };
  const CHUNK = 1024;
  const shouldYield = st.n > CHUNK;

  for (const phase of ["scores", "flash", "multiFlash", "cuts"]) {
    for (let s = 1; s < st.n; s += CHUNK) {
      ensureAlive();
      stepDetectTransitions(st, s, Math.min(st.n, s + CHUNK), phase);
      if (shouldYield) await yieldTick();
    }
  }

  // 四向（水平/垂直/双对角）擦除分片扫描
  for (const axis of ["col", "row", "diag1", "diag2"]) {
    const ws = createWipeScanState(st.metrics, axis);
    for (let s = 1; s < st.n; s += CHUNK) {
      ensureAlive();
      scanWipeRange(st.metrics, st.cuts, st.flashFrames, ws, s, Math.min(st.n, s + CHUNK));
      if (shouldYield) await yieldTick();
    }
    ensureAlive();
    finalizeWipeScan(st.metrics, st.cuts, st.flashFrames, st.protectedFrames, st.noInterpolate, st.transitions, ws, st.wipeFrames);
    if (shouldYield) await yieldTick();
  }

  // 常规淡入淡出与单步叠化（线性轻扫描）
  ensureAlive();
  stepDetectTransitions(st, 1, st.n, "fadeAndCrossfade");
  if (shouldYield) await yieldTick();

  // 多尺度叠化分片扫描（含空间缩略图慢叠化与直方图运动叠化）
  if (st.n >= 6) {
    const midFlags = new Uint8Array(st.n);
    const histMidFlags = new Uint8Array(st.n);
    for (const stride of [2, 4, 8, 16]) {
      if (st.n <= stride * 2 + 1) continue;
      for (let s = stride; s < st.n - stride; s += CHUNK) {
        ensureAlive();
        scanMultiScaleCrossfadeRange(st.metrics, st.cuts, st.flashFrames, st.wipeFrames, stride, midFlags, histMidFlags, s, Math.min(st.n - stride, s + CHUNK));
        if (shouldYield) await yieldTick();
      }
    }
    ensureAlive();
    finalizeMultiScaleCrossfades(st.metrics, st.cuts, st.flashFrames, st.wipeFrames, st.protectedFrames, st.noInterpolate, st.transitions, midFlags, histMidFlags);
    if (shouldYield) await yieldTick();
  }

  // 模糊/甩镜与混沌分片扫描
  const blurFrames = new Uint8Array(st.n);
  const whipFrames = new Uint8Array(st.n);
  for (let s = 1; s < st.n; s += 512) {
    ensureAlive();
    scanBlurWhipRange(st, blurFrames, whipFrames, s, Math.min(st.n, s + 512));
    if (shouldYield) await yieldTick();
  }
  ensureAlive();
  finalizeBlurWhip(st, blurFrames, whipFrames);
  if (shouldYield) await yieldTick();

  const chaosCand = new Uint8Array(st.n);
  const chaosEdges = [];
  for (let s = 1; s < st.n; s += CHUNK) {
    ensureAlive();
    scanChaosRange(st, chaosCand, chaosEdges, s, Math.min(st.n, s + CHUNK));
    if (shouldYield) await yieldTick();
  }
  ensureAlive();
  finalizeChaos(st, chaosCand, chaosEdges);
  if (shouldYield) await yieldTick();

  ensureAlive();
  applyExternalTransitions(st, options.externalTransitions);

  if (st.mode !== "transitions") {
    ensureAlive();
    const ds = initDuplicateState(st);
    for (const pass of [stepDupStatic, stepDupPreScan, stepDupConfirm, stepDupBg]) {
      for (let s = 1; s < st.n; s += CHUNK) {
        ensureAlive();
        pass(ds, s, Math.min(st.n, s + CHUNK));
        if (shouldYield) await yieldTick();
      }
    }
    await stepDupRhythmAsync(ds, ensureAlive, yieldTick, CHUNK * 2);
  }
  return finalizeTimelineState(st);
}

/**
 * 满量程 BT.601 YUV420P 极速定点降采样为 48x27 RGB24（TransNetV2 标准输入），
 * 与主分析共享单次 FFmpeg 解码流（零二次解码、零临时落盘，每帧仅 3,888 字节）。
 */
function downsampleYuvToRgb48x27(yPlane, uPlane, vPlane, width, height) {
  return yuvToRgb(yPlane, uPlane, vPlane, width, height, 48, 27);
}

function yuvToRgb(yPlane, uPlane, vPlane, width, height, dstW, dstH) {
  const hw = width >> 1;
  const out = Buffer.allocUnsafe(dstW * dstH * 3);
  let off = 0;
  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.min(height - 1, Math.floor(((dy + 0.5) * height) / dstH));
    const yRow = sy * width;
    const cRow = (sy >> 1) * hw;
    for (let dx = 0; dx < dstW; dx++) {
      const sx = Math.min(width - 1, Math.floor(((dx + 0.5) * width) / dstW));
      const yVal = yPlane[yRow + sx];
      const uVal = uPlane[cRow + (sx >> 1)] - 128;
      const vVal = vPlane[cRow + (sx >> 1)] - 128;
      const r = yVal + ((359 * vVal + 128) >> 8);
      const g = yVal - ((88 * uVal + 183 * vVal + 128) >> 8);
      const b = yVal + ((454 * uVal + 128) >> 8);
      out[off++] = r < 0 ? 0 : r > 255 ? 255 : r;
      out[off++] = g < 0 ? 0 : g > 255 ? 255 : g;
      out[off++] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
  }
  return out;
}

/**
 * 启动并发 TransNetV2 ONNX 流式推理辅助进程：
 * 接收 stdin 喂入的 48x27 RGB24 帧流，增量消费每窗口 transition_chunk 写入紧凑 Float32Array，
 * 支持背压、停滞看门狗自动终止并回退内置规则以及取消双进程安全回收。
 */
function startTransNetV2Worker(detector, expectedFrames, signal, spawnChild, workerOptions = {}) {
  const launcher = typeof spawnChild === "function" ? spawnChild : spawn;
  const args = [
    "-B", "-X", "utf8", detector.scriptPath, detector.weight,
    "--expected-frames", String(expectedFrames || 0)
  ];
  const child = launcher(detector.executable, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const stallTimeoutMs = Math.max(
    100,
    Number(workerOptions.stallTimeoutMs ?? detector.stallTimeoutMs) || 25000
  );
  let stdoutCarry = "";
  let stderrTail = "";
  let unavailableReason = "";
  let backend = "CPU";
  let parsedResult = null;
  let chunkedDone = null;
  let cap = Math.max(64, expectedFrames || 64);
  let singleBuf = new Float32Array(cap);
  let allBuf = new Float32Array(cap);
  let receivedFrames = 0;
  let closed = false;
  let stdinClosed = false;
  let waitingDrain = false;
  let finishing = false;
  let stalled = false;
  let processError = null;
  let aborted = false;
  let killTimer = null;
  let closeFallbackTimer = null;
  let stallTimer = null;
  const drainListeners = [];

  const ensureCapacity = needed => {
    if (needed <= cap) return;
    let nextCap = cap;
    while (nextCap < needed) nextCap *= 2;
    const nextSingle = new Float32Array(nextCap);
    const nextAll = new Float32Array(nextCap);
    nextSingle.set(singleBuf.subarray(0, receivedFrames));
    nextAll.set(allBuf.subarray(0, receivedFrames));
    singleBuf = nextSingle;
    allBuf = nextAll;
    cap = nextCap;
  };

  const clearStallTimer = () => {
    if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
  };
  const clearTimers = () => {
    if (killTimer) { clearTimeout(killTimer); killTimer = null; }
    if (closeFallbackTimer) { clearTimeout(closeFallbackTimer); closeFallbackTimer = null; }
    clearStallTimer();
  };
  const safeKill = sig => {
    if (closed) return;
    try {
      child.kill(sig);
    } catch (err) {
      if (err && err.code !== "ESRCH") {
        console.error("AeLocalizer: failed to terminate TransNetV2 process:", err.message || err);
      }
    }
  };
  const notifyDrain = () => {
    waitingDrain = false;
    while (drainListeners.length) {
      const cb = drainListeners.shift();
      cb();
    }
  };
  const triggerStall = () => {
    if (closed || aborted || stalled) return;
    stalled = true;
    stdinClosed = true;
    clearStallTimer();
    processError = processError || failure(
      "transition_unavailable",
      `TransNetV2 推理进程连续 ${stallTimeoutMs}ms 无响应，已中止并自动回退。`,
      422
    );
    console.warn("AeLocalizer: TransNetV2 worker stalled, terminating process and releasing FFmpeg backpressure.");
    notifyDrain();
    try {
      child.stdin.destroy();
    } catch (err) {
      console.warn("AeLocalizer: failed to destroy stalled TransNetV2 stdin:", err.message || err);
    }
    safeKill("SIGTERM");
    if (!killTimer) {
      killTimer = setTimeout(() => safeKill("SIGKILL"), 400);
      killTimer.unref?.();
    }
    if (!closeFallbackTimer) {
      closeFallbackTimer = setTimeout(() => {
        if (!closed) {
          closed = true;
          clearTimers();
          resolveExit({ code: -1 });
        }
      }, 1500);
      closeFallbackTimer.unref?.();
    }
  };
  const armStallTimer = () => {
    clearStallTimer();
    if (closed || aborted || stalled || (!waitingDrain && !finishing)) return;
    stallTimer = setTimeout(triggerStall, stallTimeoutMs);
    stallTimer.unref?.();
  };
  const touchActivity = () => {
    if (waitingDrain || finishing) armStallTimer();
  };
  const endStdin = () => {
    if (stdinClosed) return;
    stdinClosed = true;
    try {
      child.stdin.end();
    } catch (err) {
      console.warn("AeLocalizer: failed to end TransNetV2 stdin:", err.message || err);
    }
  };

  let resolveExit;
  const exitPromise = new Promise(resolve => { resolveExit = resolve; });

  const handleStdoutLine = line => {
    if (!line) return;
    touchActivity();
    if (line.startsWith("transition_backend=")) {
      backend = line.slice("transition_backend=".length).trim() || backend;
    } else if (line.startsWith("transition_chunk=")) {
      try {
        const chunk = JSON.parse(line.slice("transition_chunk=".length));
        if (!chunk || !Number.isInteger(chunk.start) || chunk.start !== receivedFrames ||
            !Array.isArray(chunk.single) || !Array.isArray(chunk.all) || chunk.single.length !== chunk.all.length) {
          throw new Error("invalid chunk structure or index");
        }
        const len = chunk.single.length;
        ensureCapacity(receivedFrames + len);
        for (let i = 0; i < len; i++) {
          singleBuf[receivedFrames + i] = Number(chunk.single[i]) || 0;
          allBuf[receivedFrames + i] = Number(chunk.all[i]) || 0;
        }
        receivedFrames += len;
      } catch (err) {
        processError = failure("transition_unavailable", "TransNetV2 流式转场结果块无效：" + err.message, 422);
      }
    } else if (line.startsWith("transition_done=")) {
      try {
        chunkedDone = JSON.parse(line.slice("transition_done=".length));
      } catch (err) {
        processError = failure("transition_unavailable", "TransNetV2 完成摘要 JSON 无效：" + err.message, 422);
      }
    } else if (line.startsWith("transition_result=")) {
      try {
        parsedResult = JSON.parse(line.slice("transition_result=".length));
      } catch (err) {
        processError = failure("transition_unavailable", "TransNetV2 返回的转场结果 JSON 无效：" + err.message, 422);
      }
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    stdoutCarry += chunk;
    let nl;
    while ((nl = stdoutCarry.indexOf("\n")) >= 0) {
      const line = stdoutCarry.slice(0, nl).replace(/\r$/, "");
      stdoutCarry = stdoutCarry.slice(nl + 1);
      handleStdoutLine(line);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => {
    stderrTail = (stderrTail + chunk).slice(-1500);
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith("transition_unavailable=")) {
        unavailableReason = line.slice("transition_unavailable=".length).trim();
      }
    }
  });
  child.stdin.on("drain", () => {
    clearStallTimer();
    notifyDrain();
  });
  child.stdin.on("error", err => {
    stdinClosed = true;
    clearStallTimer();
    notifyDrain();
    if (!aborted && !stalled && !processError && err && err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") {
      processError = failure("transition_unavailable", "写入 TransNetV2 管道失败：" + err.message, 422);
    }
  });
  child.on("error", err => {
    closed = true;
    stdinClosed = true;
    clearTimers();
    notifyDrain();
    if (!processError) {
      processError = failure("transition_unavailable", "启动 TransNetV2 推理进程失败：" + err.message, 422);
    }
    resolveExit({ code: -1 });
  });
  child.once("close", code => {
    if (stdoutCarry) {
      handleStdoutLine(stdoutCarry.replace(/\r$/, ""));
      stdoutCarry = "";
    }
    closed = true;
    stdinClosed = true;
    clearTimers();
    notifyDrain();
    resolveExit({ code });
  });

  const abort = async () => {
    aborted = true;
    stdinClosed = true;
    clearStallTimer();
    notifyDrain();
    try {
      child.stdin.destroy();
    } catch (err) {
      console.warn("AeLocalizer: failed to destroy TransNetV2 stdin:", err.message || err);
    }
    if (!closed) {
      safeKill("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => safeKill("SIGKILL"), 400);
        killTimer.unref?.();
      }
      await Promise.race([
        exitPromise,
        new Promise(res => {
          closeFallbackTimer = setTimeout(() => {
            console.warn("AeLocalizer: timed out waiting for TransNetV2 process to exit.");
            res();
          }, 1500);
          closeFallbackTimer.unref?.();
        })
      ]);
      clearTimers();
    }
  };

  const onSignalAbort = () => { void abort(); };
  if (signal) signal.addEventListener("abort", onSignalAbort, { once: true });

  return {
    writeFrame(rgbBuf) {
      if (closed || stdinClosed || aborted || stalled || processError) return true;
      const ok = child.stdin.write(rgbBuf);
      if (!ok) {
        waitingDrain = true;
        armStallTimer();
      }
      return ok;
    },
    onDrain(cb) {
      if (closed || stdinClosed || aborted || stalled || processError) {
        cb();
        return;
      }
      drainListeners.push(cb);
      waitingDrain = true;
      armStallTimer();
    },
    async finish() {
      endStdin();
      finishing = true;
      armStallTimer();
      const { code } = await exitPromise;
      clearTimers();
      if (signal) signal.removeEventListener("abort", onSignalAbort);
      if (aborted || signal?.aborted) throw failure("canceled", "任务已取消。");
      if (processError) throw processError;
      if (code !== 0) {
        throw failure("transition_unavailable",
          unavailableReason || stderrTail.trim() || ("TransNetV2 推理异常退出（" + code + "）。"), 422);
      }
      if (chunkedDone) {
        const expectedTotal = Number(chunkedDone.frames);
        if (!Number.isInteger(expectedTotal) || expectedTotal !== receivedFrames) {
          throw failure("transition_unavailable",
            `TransNetV2 流式输出帧数不一致（声明 ${expectedTotal}，实收 ${receivedFrames}）。`, 422);
        }
        return {
          frames: receivedFrames,
          single: singleBuf.subarray(0, receivedFrames),
          all: allBuf.subarray(0, receivedFrames),
          backend: chunkedDone.backend || backend,
          provider: detector.provider || "TransNetV2",
          version: detector.version
        };
      }
      if (!parsedResult || !Array.isArray(parsedResult.single) || !Array.isArray(parsedResult.all)) {
        throw failure("transition_unavailable", "未收到有效的 TransNetV2 转场检测结果。", 422);
      }
      return {
        ...parsedResult,
        single: Float32Array.from(parsedResult.single),
        all: Float32Array.from(parsedResult.all),
        backend: parsedResult.backend || backend,
        provider: detector.provider || "TransNetV2",
        version: detector.version
      };
    },
    async abort() {
      if (signal) signal.removeEventListener("abort", onSignalAbort);
      await abort();
    }
  };
}

/**
 * 创建流式帧分析器：双尺度单管道（低分全图快检 + 高分 ROI 局部复核）+ 共享 Slab + 5 帧环形缓冲 + 稳定多帧平移锚点。
 */
function createFrameStreamAnalyzer(inWidth, inHeight, expectedFrames, profile = "general", progress, mode = "full", onLowFrame = null, onSample = null) {
  const transitionsOnly = mode === "transitions";
  const { loWidth: width, loHeight: height, hiScale } = inferLowDimensions(inWidth, inHeight);
  const inPixels = inWidth * inHeight;
  const inChromaPixels = (inWidth >> 1) * (inHeight >> 1);
  const frameBytes = inPixels + inChromaPixels * 2;
  const pixels = width * height;
  const useHiRes = !transitionsOnly && hiScale > 1;
  const hiW = useHiRes ? inWidth : 0;
  const hiH = useHiRes ? inHeight : 0;
  const grid = gridDimensions(width, height);
  const st = staticThresholds(profile);

  let ring = Array.from({ length: RING_SIZE }, () => createFrameBuffers(width, height, hiW, hiH));
  let anchorBuf = createFrameBuffers(width, height, hiW, hiH);
  let panAnchorBuf = createFrameBuffers(width, height, 0, 0);
  let anchorIndex = -1;
  let hasPanAnchor = false;
  let panCumDx = 0;
  let panCumDy = 0;
  let panCumScale = 1;
  let panCumSteps = 0;
  let prevPanDx = 0;
  let prevPanDy = 0;

  const panHistDx = new Float32Array(4);
  const panHistDy = new Float32Array(4);
  const panHistSc = new Float32Array(4).fill(1);
  let panHistLen = 0;
  let panHistPos = 0;

  const WIN_CAP = 24;
  const boundsTracker = {
    hasContent: false,
    top: height,
    bottom: -1,
    left: width,
    right: -1,
    winCap: WIN_CAP,
    winLen: 0,
    winIdx: 0,
    winTop: new Int16Array(WIN_CAP),
    winBottom: new Int16Array(WIN_CAP),
    winLeft: new Int16Array(WIN_CAP),
    winRight: new Int16Array(WIN_CAP),
    narrowRun: 0,
    narrowTop: 0,
    narrowBottom: 0,
    narrowLeft: 0,
    narrowRight: 0,
    rect: { x0: 0, y0: 0, x1: width, y1: height, width, height, cropped: false }
  };

  // 所有逐帧复用工作缓冲，避免在视频循环内反复分配 TypedArray。
  const actionPixels = useHiRes ? hiW * hiH : pixels;
  let scratch = {
    grid,
    chromaCol: new Uint8Array(width >> 1),
    blkSumG: new Float64Array(grid.count),
    blkPix: new Int32Array(grid.count),
    prevBlkEdge: new Float32Array(grid.count),
    curBlkEdge: new Float32Array(grid.count),
    thumbSum: new Float64Array(THUMB_Y_LEN),
    thumbCnt: new Int32Array(THUMB_Y_LEN),
    cThumbUSum: new Float64Array(CTHUMB_LEN),
    cThumbVSum: new Float64Array(CTHUMB_LEN),
    cThumbCnt: new Int32Array(CTHUMB_LEN),
    histFloat: new Float64Array(64),
    chromaDiff: new Uint16Array(ring[0].u.length),
    blkCleanSum: new Float64Array(grid.count),
    blkEdgeDiffSum: new Float64Array(grid.count),
    blkStrongEdges: new Int32Array(grid.count),
    blkStaticEdges: new Int32Array(grid.count),
    blkNewEdges: new Int32Array(grid.count),
    blkSpikePixels: new Int32Array(grid.count),
    blockEdges: new Float32Array(grid.count),
    blkCleanDiff: new Float32Array(grid.count),
    blkEdgeDiff: new Float32Array(grid.count),
    colDiffSum: new Float64Array(WIPE_COLS),
    colPix: new Int32Array(WIPE_COLS),
    rowDiffSum: new Float64Array(WIPE_ROWS),
    rowPix: new Int32Array(WIPE_ROWS),
    diag1DiffSum: new Float64Array(WIPE_DIAG),
    diag1Pix: new Int32Array(WIPE_DIAG),
    diag2DiffSum: new Float64Array(WIPE_DIAG),
    diag2Pix: new Int32Array(WIPE_DIAG),
    ancClean: new Float64Array(grid.count),
    ancEdge: new Float64Array(grid.count),
    ancSpikes: new Int32Array(grid.count),
    baseEval: { dual: 0, comp: 0 },
    fullObjRes: { dual: 0, comp: 0 },
    trial: { dual: 0, comp: 0 },
    warpX: new Float64Array(width),
    warpChromaX: new Float64Array(width),
    blockValues: new Float64Array(grid.count),
    blkDualSum: new Float64Array(grid.count),
    blkCompSum: new Float64Array(grid.count),
    blkDualPix: new Int32Array(grid.count),
    overlayBlkMask: new Uint8Array(grid.count),
    limbHighBlk: new Uint8Array(grid.count),
    pendingStaticMap: new Uint8Array(pixels),
    pendingPairStatic: new Uint8Array(pixels),
    pendingBlkDual: new Float64Array(grid.count),
    pendingBlkComp: new Float64Array(grid.count),
    pendingBlkPix: new Int32Array(grid.count),
    pendingLimbReady: null,
    lutX0: -1,
    lutX1: -1,
    colToBx: new Uint8Array(width),
    limbColToBx: new Uint8Array(width),
    colToTx: new Uint8Array(width),
    colToWipe: new Uint8Array(width),
    distinctFgMap: new Uint8Array(pixels),
    triDistinctFgMap: new Uint8Array(pixels),
    shiftsX: new Int8Array(3),
    shiftsY: new Int8Array(3),
    shiftScores: new Float64Array(SHIFT_COLUMNS),
    testedShifts: new Uint8Array(SHIFT_COLUMNS * (2 * MAX_SHIFT_Y + 1)),
    highBlkMask: new Uint8Array(grid.count),
    ptsX: new Int32Array(ring[0].yh.length),
    ptsY: new Int32Array(ring[0].yh.length),
    ptsCur: new Uint8Array(ring[0].yh.length),
    ptsD01: new Float64Array(ring[0].yh.length),
    triBlkSum: new Float64Array(grid.count),
    triCompBlkSum: new Float64Array(grid.count),
    baseBlkSum: new Float64Array(grid.count),
    triBlkPix: new Int32Array(grid.count),
    hasDistBounds: false,
    distRowMinX: new Int16Array(height),
    distRowMaxX: new Int16Array(height),
    distColMinY: new Int16Array(width),
    distColMaxY: new Int16Array(width),
    pairStatic: new Uint8Array(pixels),
    rawStatic: new Uint8Array(pixels),
    staticMap: new Uint8Array(pixels),
    staticEdgeMask: new Uint8Array(pixels),
    pairStaticClean: new Uint8Array(pixels),
    extMotion: new Uint8Array(pixels),
    visited: new Uint8Array(pixels),
    bfsQueue: new Int32Array(pixels),
    compBuf: new Int32Array(pixels),
    laEffExt: new Uint8Array(pixels),
    laEffTmp: new Uint8Array(pixels),
    laFlag: new Uint8Array(actionPixels),
    laSign: new Int8Array(actionPixels),
    laMag: new Uint8Array(actionPixels),
    laWarpBg: new Uint8Array(actionPixels),
    laCandidates: new Int32Array(actionPixels),
    laQueue: new Int32Array(actionPixels),
    laHistAbs: new Int32Array(64),
    hiToLowX: Uint16Array.from({ length: hiW }, (_, x) => Math.floor(x / hiScale))
  };

  const metrics = [];
  let columns, slab, slabUsed = SLAB_CHUNK_FRAMES;
  const features = Buffer.alloc(SLAB_STRIDE);
  let frameIndex = 0;
  let carryBuf = Buffer.allocUnsafe(frameBytes);
  let carryLen = 0;
  let lastMotion = null;
  let pendingLimb = null;

  const flushPendingLimb = (nextFrame, nextEntry) => {
    if (!pendingLimb) return;
    const p = pendingLimb;
    pendingLimb = null;
    const k = p.frameIdx;
    const targetEntry = metrics[k];
    if (!targetEntry || targetEntry.silLocalActionBlocked) return;
    const safeNext = nextFrame && nextEntry && nextEntry.rawMad < 0.25 && nextEntry.histDist < 0.25 ? nextFrame : null;
    const nextDualBlk = safeNext && nextEntry && nextEntry.dualMinBlockMax > 0 ? nextEntry.dualMinBlockMax : 0;
    const p2 = k >= 2 ? ring[(k - 2) % RING_SIZE] : null;
    const p1 = ring[(k - 1) % RING_SIZE];
    const pCur = ring[k % RING_SIZE];
    const hit = detectProtrudingLimb(
      p2, p1, pCur, safeNext, width, height, p.rect, targetEntry, p.prevDualBlk, nextDualBlk,
      p.fgBox, scratch.pendingStaticMap, scratch.pendingPairStatic,
      scratch.pendingBlkDual, scratch.pendingBlkComp, scratch.pendingBlkPix, scratch
    );
    if (hit) {
      targetEntry.silLocalActionBlocked = true;
      targetEntry.silLocalActionStrength = Math.max(targetEntry.silLocalActionStrength, localActionStrength(hit));
    }
  };

  const resetPanAnchor = frame => {
    copyFrameBuffers(panAnchorBuf, frame);
    hasPanAnchor = true;
    panCumDx = 0;
    panCumDy = 0;
    panCumScale = 1;
    panCumSteps = 0;
    prevPanDx = 0;
    prevPanDy = 0;
    panHistLen = 0;
    panHistPos = 0;
  };

  let prevY0 = -1, prevY1 = -1;
  function sample(index, final) {
    const frame = ring[index % RING_SIZE];
    onSample(index, width, height, () => yuvToRgb(frame.y, frame.u, frame.v, width, height, width, height), final);
  }
  function processRawFrame(buffer, offset) {
    const cur = ring[frameIndex % RING_SIZE];
    unpackAndDownsampleFrame(buffer, offset, inWidth, inHeight, width, height, hiScale, cur);
    if (onLowFrame) onLowFrame(cur, width, height);
    if (onSample && frameIndex % 12 === 0) sample(frameIndex, false);
    updateContentBounds(cur.y, width, height, boundsTracker);
    const rect = boundsTracker.rect;

    scratch.prevBlkEdge.set(scratch.curBlkEdge);
    const prev = frameIndex ? ring[(frameIndex - 1) % RING_SIZE] : null;
    // 仅复用相同画幅和低分 YUV 的特征，保留当前帧的高分亮度供细线复核。
    if (prev && scratch.lutX0 === rect.x0 && scratch.lutX1 === rect.x1 && prevY0 === rect.y0 && prevY1 === rect.y1 &&
        Buffer.compare(cur.y, prev.y) === 0 && Buffer.compare(cur.u, prev.u) === 0 && Buffer.compare(cur.v, prev.v) === 0) {
      copyFrameFeatures(cur, prev);
    } else {
      preprocessFrame(width, height, cur, rect, scratch);
      prevY0 = rect.y0;
      prevY1 = rect.y1;
    }

    const row = frameIndex % SLAB_CHUNK_FRAMES;
    if (!row) columns = Object.create(null);
    const entry = new FrameMetric(columns, row, features);
    features.set(cur.hist, SLAB_HIST_OFF);
    features.set(cur.thumb, SLAB_THUMB_OFF);
    entry.meanY = cur.meanY;
    entry.stdY = cur.stdY;
    entry.edgeEnergy = cur.edgeEnergy;

    if (frameIndex === 0) {
      copyFrameBuffers(anchorBuf, cur);
      anchorIndex = frameIndex;
      resetPanAnchor(cur);
    } else {
      compareFramesDirect(prev, cur, width, height, rect, scratch, entry);

      if (frameIndex >= 2) {
        const prev2 = ring[(frameIndex - 2) % RING_SIZE];
        const lag2 = computeLag2AndLinearity(prev2, prev, cur, width, height, rect);
        entry.lag2Mad = lag2.lag2Mad;
        entry.lag2HistDist = lag2.lag2HistDist;
        metrics[frameIndex - 1].blendLinearity = lag2.blendLinearity;
      }

      let confirmedStaticFrame = false;
      if (!transitionsOnly) {
        // 静态锚点复核 + 双尺度（低分 + 2x/3x 高分）局部微动复核（保护 1080p/540p 静态背景下的小口型、眨眼）
        if (entry.cleanMad <= st.mean * 2.5 && entry.histDist < 0.08) {
          const previousIsAnchor = anchorIndex === frameIndex - 1;
          const anc = compareAnchorStatic(anchorBuf, cur, width, height, rect, scratch);
          entry.hasAnchorStatic = true;
          entry.ancCleanMad = anc.cleanMad;
          entry.ancBlockMax = anc.blockMax;
          entry.ancEdgeRatio = anc.edgeRatio;
          entry.ancBlockEdgeMax = anc.blockEdgeMax;
          entry.ancMaxSpikes = anc.maxSpikePixels;
          const pairAction = entry.maxRawPixDiff >= 9
            ? measureLocalAction(prev, cur, width, height, rect, null, null, null, scratch)
            : null;
          let blocked = hasSignificantLocalAction(pairAction, profile);
          if (!blocked && !previousIsAnchor) {
            const ancAction = measureLocalAction(anchorBuf, cur, width, height, rect, null, null, null, scratch);
            blocked = hasSignificantLocalAction(ancAction, profile);
          }
          if (!blocked && useHiRes && prev.hiY && cur.hiY) {
            const hiPair = measureHiResLocalAction(
              prev.hiY, cur.hiY, width, height, hiScale, rect, rect, null, null, null, null, scratch
            );
            blocked = hasSignificantHiResAction(hiPair, hiScale, profile);
            if (!blocked && !previousIsAnchor) {
              const hiAnc = measureHiResLocalAction(
                anchorBuf.hiY, cur.hiY, width, height, hiScale, rect, rect, null, null, null, null, scratch
              );
              blocked = hasSignificantHiResAction(hiAnc, hiScale, profile);
            }
          }
          entry.staticLocalActionBlocked = blocked;
          const stillSameAnchor =
            !blocked &&
            anc.cleanMad <= st.mean &&
            anc.blockMax <= st.block &&
            anc.edgeRatio <= st.edge &&
            anc.blockEdgeMax <= st.blockEdge &&
            anc.maxSpikePixels < st.localSpikePixels;
          if (stillSameAnchor && entry.rawMad < 0.004 && entry.cleanMad <= st.mean) {
            confirmedStaticFrame = true;
          }
          if (!stillSameAnchor) {
            copyFrameBuffers(anchorBuf, cur);
            anchorIndex = frameIndex;
          }
        } else {
          copyFrameBuffers(anchorBuf, cur);
          anchorIndex = frameIndex;
        }
      }

      // 分层背景运动估计：仅转场模式看中低以上变化帧（支持 2px 运动擦除）；全模式下已确认静态重复帧直接跳过运动搜索提速。
      const needMotion = transitionsOnly
        ? (entry.rawMad >= 0.012 && entry.rawMad < 0.34 && entry.histDist < 0.38)
        : (!confirmedStaticFrame && (entry.cleanMad >= 0.0012 || entry.rawMad >= 0.0022) && entry.rawMad < 0.34 && entry.histDist < 0.38);

      let hasWarp = false;
      if (needMotion) {
        hasWarp = estimateGlobalAndDualLayer(prev, cur, width, height, rect, scratch, lastMotion, entry, transitionsOnly);
        lastMotion = hasWarp && entry.dualReduction >= 0.45 && entry.shiftMag >= 0.2
          ? { dx: entry.dx, dy: entry.dy, scale: entry.scale } : null;
      } else {
        lastMotion = null;
      }

      if (!transitionsOnly) {
        if (pendingLimb) {
          flushPendingLimb(cur, entry);
        }
        // 维护稳定多帧平移锚点：
        // - 持续同向平移时累加位移并记录最近 4 帧真实位移；窗口满后平滑回切 4 帧前锚点并累加真实 4 帧位移（告别恒速假设）；
        // - 背景平移方向或推拉方向反转时，立即以反转前上一帧 prev 重建锚点并从当前帧开始新方向累计，避免 cumShiftMag 锁死为 0。
        const isPanMove = hasWarp && entry.dualReduction >= 0.38 && entry.shiftMag >= 0.20 &&
          entry.histDist < 0.25 && entry.rawMad < 0.28;
        const samePanDir = panCumSteps === 0 ||
          (entry.dx * prevPanDx + entry.dy * prevPanDy >= -0.05 &&
            (entry.scale - 1) * (panCumScale - 1) >= -1e-4);

        if (isPanMove) {
          if (!samePanDir) {
            resetPanAnchor(prev);
          }
          panHistDx[panHistPos] = entry.dx;
          panHistDy[panHistPos] = entry.dy;
          panHistSc[panHistPos] = entry.scale;
          panHistPos = (panHistPos + 1) & 3;
          if (panHistLen < 4) panHistLen++;

          panCumDx += entry.dx;
          panCumDy += entry.dy;
          panCumScale *= entry.scale;
          panCumSteps++;
          prevPanDx = entry.dx;
          prevPanDy = entry.dy;
          const cumMag = Math.hypot(panCumDx, panCumDy) + Math.abs(panCumScale - 1) * Math.max(rect.width, rect.height) * 0.35;
          if (panCumSteps > 6 && cumMag > 5 && frameIndex >= 4 && panHistLen === 4) {
            copyFrameBuffers(panAnchorBuf, ring[(frameIndex - 4) % RING_SIZE]);
            panCumDx = panHistDx[0] + panHistDx[1] + panHistDx[2] + panHistDx[3];
            panCumDy = panHistDy[0] + panHistDy[1] + panHistDy[2] + panHistDy[3];
            panCumScale = panHistSc[0] * panHistSc[1] * panHistSc[2] * panHistSc[3];
            panCumSteps = 4;
          }
          entry.cumShiftMag = Math.hypot(panCumDx, panCumDy) + Math.abs(panCumScale - 1) * Math.max(rect.width, rect.height) * 0.35;
        } else if (entry.histDist >= 0.22 || entry.rawMad >= 0.25 || (!hasWarp && entry.rawMad < 0.002)) {
          resetPanAnchor(cur);
        }

        // 双尺度静态前景剪影、多帧累计平移分离与主体局部微动复核：
        // 已确认静态帧以及既无平移又无背景/前景静止线索的高动态画面直接跳过以保持分析速度。
        const worthSilhouette = !confirmedStaticFrame &&
          (entry.cleanMad >= 0.0012 || entry.rawMad >= 0.0022) && entry.histDist < 0.32 && hasPanAnchor &&
          (hasWarp || ((entry.rawMad < 0.14 || entry.fgStaticFrac >= 0.45) &&
            (entry.bgChangeShare >= 0.42 || entry.fgStaticFrac >= 0.55 || entry.changedBlockFrac <= 0.86)));
        if (worthSilhouette) {
          const cumMotion = panCumSteps >= 2
            ? { dx: panCumDx, dy: panCumDy, scale: panCumScale, shiftMag: entry.cumShiftMag }
            : null;
          const prev2Frame = frameIndex >= 2 ? ring[(frameIndex - 2) % RING_SIZE] : null;
          const prevEntry = frameIndex >= 1 ? metrics[frameIndex - 1] : null;
          const prevDualBlk = prevEntry && prevEntry.dualMinBlockMax > 0 ? prevEntry.dualMinBlockMax : 0;
          scratch.pendingLimbReady = null;
          analyzeStaticSilhouette(prev, cur, panAnchorBuf, cumMotion, width, height, rect, entry, profile, scratch, useHiRes ? hiScale : 1, prev2Frame, prevDualBlk);
          if (scratch.pendingLimbReady) {
            pendingLimb = { frameIdx: frameIndex, ...scratch.pendingLimbReady };
            scratch.pendingLimbReady = null;
          }
        }
      }
    }

    // 相邻静帧的直方图、缩略图和扫带常常完全相同，只共享逐字节相等的特征。
    const previous = metrics[frameIndex - 1];
    if (previous && features.compare(previous.slab, previous.off, previous.off + SLAB_STRIDE) === 0) {
      entry.slab = previous.slab;
      entry.off = previous.off;
    } else {
      if (slabUsed === SLAB_CHUNK_FRAMES) {
        slab = new Uint8Array(SLAB_CHUNK_FRAMES * SLAB_STRIDE);
        slabUsed = 0;
      }
      entry.slab = slab;
      entry.off = slabUsed++ * SLAB_STRIDE;
      slab.set(features, entry.off);
    }
    metrics.push(entry);
    frameIndex++;
    if (progress && (frameIndex % 12 === 0 || frameIndex === expectedFrames)) {
      progress(Math.min(1, frameIndex / Math.max(1, expectedFrames)));
    }
  }

  return {
    frameBytes,
    loWidth: width,
    loHeight: height,
    hiScale,
    pushChunk(chunk) {
      let offset = 0;
      const len = chunk.length;
      if (carryLen > 0) {
        const need = frameBytes - carryLen;
        if (len < need) {
          chunk.copy(carryBuf, carryLen, 0, len);
          carryLen += len;
          return;
        }
        chunk.copy(carryBuf, carryLen, 0, need);
        carryLen = 0;
        processRawFrame(carryBuf, 0);
        offset = need;
      }
      while (offset + frameBytes <= len) {
        processRawFrame(chunk, offset);
        offset += frameBytes;
      }
      if (offset < len) {
        carryLen = len - offset;
        chunk.copy(carryBuf, 0, offset, len);
      }
    },
    finish() {
      if (carryLen !== 0) {
        throw failure("truncated_frame_stream", "视频分析帧流不完整，尾部存在残缺帧数据。", 422);
      }
      if (pendingLimb) {
        flushPendingLimb(null, null);
      }
      // 短片可能在两次进度回报之间结束。释放环形缓冲前取实际收到的最后一帧。
      if (onSample && frameIndex) sample(frameIndex - 1, true);
      // 时间轴分类只读取特征列，先释放解码、运动搜索和双尺度图像缓冲。
      ring = anchorBuf = panAnchorBuf = scratch = carryBuf = null;
      const rect = boundsTracker.rect;
      return {
        metrics,
        grid,
        activeBox: rect.cropped ? { x0: rect.x0, y0: rect.y0, x1: rect.x1, y1: rect.y1 } : null
      };
    }
  };
}

/**
 * 从本地 YUV420P 文件流式提取特征（兼容独立工具与测试）。
 */
async function extractMetricsFromYuv(yuvPath, width, height, expectedFrames, signal, progress, profile = "general", mode = "full") {
  const analyzer = createFrameStreamAnalyzer(width, height, expectedFrames, profile, progress, mode);
  for await (const chunk of fs.createReadStream(yuvPath, { highWaterMark: analyzer.frameBytes * 16, signal })) {
    if (signal?.aborted) throw failure("canceled", "任务已取消。");
    analyzer.pushChunk(chunk);
  }
  return analyzer.finish();
}

/**
 * 通过 FFmpeg 二进制 stdout 管道直接流式解码并分析帧特征，零临时 YUV 文件落盘。
 * 取消时先终止子进程并等待退出（带强杀兜底超时），避免 Windows 下句柄未释放导致外层清理竞态。
 */
function streamYuvFromFfmpeg(ffmpeg, args, analyzer, signal, spawnChild, backpressure = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(failure("canceled", "任务已取消。"));
      return;
    }
    const launcher = spawnChild || spawn;
    const child = launcher(ffmpeg, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stderrTail = "";
    let settled = false;
    let processError = null;
    let killTimer = null;
    let abortFallbackTimer = null;

    if (backpressure) {
      backpressure.pause = () => {
        if (!settled && child.stdout && !child.stdout.isPaused()) child.stdout.pause();
      };
      backpressure.resume = () => {
        if (!settled && !signal?.aborted && child.stdout && child.stdout.isPaused()) child.stdout.resume();
      };
    }

    const clearTimers = () => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (abortFallbackTimer) { clearTimeout(abortFallbackTimer); abortFallbackTimer = null; }
    };

    const done = err => {
      if (settled) return;
      settled = true;
      clearTimers();
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };

    const safeKill = sig => {
      try {
        child.kill(sig);
      } catch (err) {
        if (err && err.code !== "ESRCH") {
          console.error("AeLocalizer: failed to terminate ffmpeg analysis process:", err.message || err);
        }
      }
    };

    const terminate = () => {
      safeKill("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => safeKill("SIGKILL"), 400);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      terminate();
      // 等待子进程 close 释放文件句柄后再返回 canceled，防止外层 finally 立即删除目录遇到占用竞态。
      if (!abortFallbackTimer) {
        abortFallbackTimer = setTimeout(() => done(failure("canceled", "任务已取消。")), 1500);
        abortFallbackTimer.unref?.();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", chunk => {
      if (settled || signal?.aborted) return;
      try {
        analyzer.pushChunk(chunk);
      } catch (err) {
        processError = err;
        terminate();
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", data => {
      stderrTail = (stderrTail + data).slice(-1500);
    });

    child.on("error", err => {
      processError = processError || err;
      done(processError);
    });

    child.once("close", code => {
      if (signal?.aborted) done(failure("canceled", "任务已取消。"));
      else if (processError) done(processError);
      else if (code === 0) done(null);
      else done(failure("media_process_failed", stderrTail.trim() || "媒体帧分析退出（" + code + "）。", 422));
    });
  });
}

/**
 * 端到端视频帧分析入口：FFmpeg 管道直出满量程低分 yuv420p，零磁盘临时文件、流式提取并执行可中断全场景决策。
 * 若传入已校验的 transitionDetector（TransNetV2 ONNX），在同一遍解码流中并发流式送入 48x27 RGB24 帧做主转场识别，
 * 运行异常时留日志自动回退至内置规则转场检测（绝不吞掉 canceled）。
 */
async function analyzeFrames(run, ffmpeg, input, frameRate, options = {}, progress = () => {}) {
  const {
    profile = "general",
    mode = "full",
    signal,
    spawnChild,
    transitionDetector,
    transitionStallTimeoutMs,
    initialTransitionFallback
  } = options;
  const { width, height, loWidth, loHeight } = analysisDimensions(input.width, input.height, mode);
  const expectedFrames = Math.max(1, Math.round(input.duration * frameRate));
  const filter = "fps=" + frameRate + ",scale=" + width + ":" + height +
    ":flags=fast_bilinear:out_range=pc,format=yuv420p";

  let transWorker = null;
  let transitionFallback = initialTransitionFallback;
  const backpressure = { pause: null, resume: null };
  if (transitionDetector?.executable && transitionDetector?.weight && transitionDetector?.scriptPath) {
    try {
      transWorker = startTransNetV2Worker(
        transitionDetector, expectedFrames, signal, spawnChild,
        transitionStallTimeoutMs ? { stallTimeoutMs: transitionStallTimeoutMs } : undefined
      );
    } catch (err) {
      if (err.code === "canceled" || signal?.aborted) throw err;
      console.warn("AeLocalizer: failed to start TransNetV2 worker, falling back to rule-based transitions:", err.message || err);
      transitionFallback = "TransNetV2 启动失败，已自动回退至内置规则转场检测。";
    }
  }

  const onLowFrame = transWorker
    ? (cur, loW, loH) => {
        const rgb = downsampleYuvToRgb48x27(cur.y, cur.u, cur.v, loW, loH);
        const ok = transWorker.writeFrame(rgb);
        if (!ok && backpressure.pause) {
          backpressure.pause();
          transWorker.onDrain(() => { if (backpressure.resume) backpressure.resume(); });
        }
      }
    : null;

  const analyzer = createFrameStreamAnalyzer(
    width, height, expectedFrames, profile,
    value => progress(value * 0.90),
    mode,
    onLowFrame,
    options.onSample
  );
  const args = [
    "-hide_banner", "-nostdin", "-nostats", "-y", "-loglevel", "error",
    ...readInput(input), "-map", input.videoMap || "0:V:0", "-an", "-sn", "-dn",
    "-vf", filter, "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"
  ];

  let externalTransitions = null;
  try {
    await streamYuvFromFfmpeg(ffmpeg, args, analyzer, signal, spawnChild, transWorker ? backpressure : null);
    const { metrics, grid, activeBox } = analyzer.finish();
    if (!metrics.length) {
      if (transWorker) await transWorker.abort();
      throw failure("empty_output", "处理区间内没有可检测的视频帧。", 422);
    }
    if (transWorker) {
      try {
        externalTransitions = await transWorker.finish();
      } catch (err) {
        if (err.code === "canceled" || signal?.aborted) throw err;
        console.warn("AeLocalizer: TransNetV2 inference failed, falling back to rule-based transitions:", err.message || err);
        transitionFallback = "TransNetV2 转场检测不可用（" + (err.message || "未知异常") + "），已自动回退至内置规则转场检测。";
      }
      transWorker = null;
    }

    const decision = await classifyTimelineAsync(metrics, {
      frameRate, profile, mode, grid, width: loWidth, height: loHeight, activeBox, signal,
      externalTransitions, transitionFallback
    });
    progress(1);
    return decision;
  } catch (err) {
    if (transWorker) {
      await transWorker.abort();
      transWorker = null;
    }
    throw err;
  }
}

module.exports = {
  analysisDimensions,
  analyzeFrames,
  applyExternalTransitions,
  classifyTimeline,
  classifyTimelineAsync,
  createFrameStreamAnalyzer,
  downsampleYuvToRgb48x27,
  extractMetricsFromYuv,
  gridDimensions,
  staticThresholds
};
