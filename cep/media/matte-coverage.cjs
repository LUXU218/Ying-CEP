"use strict";

// 预览和写帧都按奇偶规则填充，每行采样 8 次。只遍历与当前扫描线相交的边。
function polygonCoverage(width, height, path, emit) {
  const samples = 8, edges = [], active = [], cuts = [];
  let bottom = 0;
  for (let i = 0; i < path.length; i++) {
    const [u, v] = path[i], [x, y] = path[(i + 1) % path.length];
    if (v === y) continue;
    const ax = u * width, ay = v * height, by = y * height;
    edges.push({ ax, ay, dx: x * width - ax, dy: by - ay, top: Math.min(ay, by), bottom: Math.max(ay, by) });
    bottom = Math.max(bottom, ay, by);
  }
  if (!edges.length) return;
  edges.sort((a, b) => a.top - b.top);
  const coverage = new Float64Array(width + 1), spans = new Int16Array(width + 1);
  let next = 0;
  for (let row = Math.floor(edges[0].top); row < bottom; row++) {
    let left = width, right = 0;
    for (let sub = 0; sub < samples; sub++) {
      const y = row + (sub + .5) / samples;
      while (next < edges.length && edges[next].top <= y) active.push(edges[next++]);
      cuts.length = 0;
      for (let i = active.length - 1; i >= 0; i--) {
        const edge = active[i];
        if (edge.bottom <= y) active.splice(i, 1);
        else cuts.push(edge.ax + edge.dx * ((y - edge.ay) / edge.dy));
      }
      cuts.sort((a, b) => a - b);
      for (let i = 0; i < cuts.length; i += 2) {
        const a = cuts[i], b = cuts[i + 1], start = Math.floor(a), end = Math.floor(b);
        left = Math.min(left, start);
        right = Math.max(right, Math.ceil(b));
        // 端点按覆盖长度累加，内部整段只标记起止位置。
        coverage[start] += Math.min(start + 1, b) - a;
        if (start < end) {
          coverage[end] += b - end;
          spans[start + 1]++;
          spans[end]--;
        }
      }
    }
    let full = 0;
    for (let x = left; x < right; x++) {
      full += spans[x];
      const alpha = Math.round(255 * (1 - (full + coverage[x]) / samples));
      if (alpha < 255) emit(x, row, alpha);
      spans[x] = coverage[x] = 0;
    }
    spans[right] = 0;
  }
}

// CEP 的混合上下文可同时提供 window 和 CommonJS。预览与写帧各自需要入口。
if (typeof window !== "undefined") window.aelocPolygonCoverage = polygonCoverage;
if (typeof module !== "undefined" && module.exports) module.exports.polygonCoverage = polygonCoverage;

// 在原透明帧中取色。只沿频繁出现的相邻色阶扩展，避免混入轮廓线与零星高光。
// 保存一组代表色，后续帧按像素重新匹配，前景移动时不会沿用旧帧的轮廓。
function sampleColors(pixels, width, height, point) {
  const x = Math.min(width - 1, Math.floor(point[0] * width));
  const y = Math.min(height - 1, Math.floor(point[1] * height));
  const offset = (y * width + x) * 4;
  if (!pixels[offset + 3]) return [];
  const seed = [pixels[offset], pixels[offset + 1], pixels[offset + 2]];
  const bins = new Uint32Array(4096);
  const step = Math.max(1, Math.floor(Math.sqrt(width * height / 100000)));
  let count = 0;
  for (let j = 0; j < height; j += step) {
    for (let i = j * width * 4; i < (j + 1) * width * 4; i += step * 4) {
      if (pixels[i + 3] < 128) continue;
      bins[(pixels[i] >> 4) * 256 + (pixels[i + 1] >> 4) * 16 + (pixels[i + 2] >> 4)]++;
      count++;
    }
  }
  const colors = [seed], nearby = [seed];
  let common, peak = 0;
  const minimum = Math.max(4, count * .002);
  for (let j = 0; j < nearby.length; j++) {
    const [r, g, b] = nearby[j];
    for (let k = 0; k < bins.length; k++) {
      if (bins[k] < minimum) continue;
      const u = (k >> 8) * 16 + 8, v = ((k >> 4) & 15) * 16 + 8, w = (k & 15) * 16 + 8;
      if (Math.max(Math.abs(r - u), Math.abs(g - v), Math.abs(b - w)) > 22) continue;
      if ((seed[0] - u) ** 2 + (seed[1] - v) ** 2 + (seed[2] - w) ** 2 > 180 ** 2) continue;
      if (bins[k] > peak) { common = [u, v, w]; peak = bins[k]; }
      bins[k] = 0;
      nearby.push([u, v, w]);
    }
  }
  if (common) colors.push(common);
  while (colors.length < 6 && common) {
    let far, gap = 24 * 24;
    for (const color of nearby.slice(1)) {
      const distance = Math.min(...colors.slice(1).map(([r, g, b]) =>
        (r - color[0]) ** 2 + (g - color[1]) ** 2 + (b - color[2]) ** 2));
      if (distance > gap) { gap = distance; far = color; }
    }
    if (!far) break;
    colors.push(far);
  }
  return colors;
}

// 预览和实际写帧都直接修改原始 8 位 Alpha，不改 RGB。容差为零时只去掉完全匹配的颜色。
function removeColors(pixels, width, height, { tolerance, colors }) {
  const [r, g, b] = colors[0];
  if (tolerance === 0) {
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] === r && pixels[i + 1] === g && pixels[i + 2] === b) pixels[i + 3] = 0;
    }
    return;
  }
  const palette = colors.filter(([u, v, w]) =>
    (r - u) ** 2 + (g - v) ** 2 + (b - w) ** 2 <= (tolerance * 5) ** 2);
  const n = width * height;
  const mask = new Uint8Array(n);
  const queue = new Int32Array(n);
  const near = (tolerance * .61) ** 2, outer = (tolerance * 1.34) ** 2;
  const weak = 1, strong = 2, visited = 2, erase = 5, transparent = 6;
  function distance(i) {
    let closest = Infinity;
    for (let j = 0; j < palette.length; j++) {
      const color = palette[j];
      const dr = pixels[i] - color[0], dg = pixels[i + 1] - color[1], db = pixels[i + 2] - color[2];
      closest = Math.min(closest, dr * dr + dg * dg + db * db);
    }
    return closest;
  }
  for (let p = 0; p < n; p++) {
    if (!pixels[p * 4 + 3]) { mask[p] = transparent; continue; }
    const d = distance(p * 4);
    mask[p] = d <= near ? strong : d <= outer ? weak : 0;
  }

  // 分别从各处相似色出发。相邻像素落差过大时停在边缘，细线不会连接两侧的色块。
  function visit(i, j, end) {
    if (mask[j] !== weak && mask[j] !== strong) return end;
    const k = j * 4;
    const dr = pixels[i] - pixels[k], dg = pixels[i + 1] - pixels[k + 1], db = pixels[i + 2] - pixels[k + 2];
    if (dr * dr + dg * dg + db * db > near) return end;
    mask[j] += visited;
    queue[end++] = j;
    return end;
  }
  const minSize = Math.min(256, Math.floor(n / 11000));
  for (let start = 0; start < n; start++) {
    if (mask[start] !== strong) continue;
    let end = 1, core = 0;
    queue[0] = start;
    mask[start] += visited;
    for (let k = 0; k < end; k++) {
      const p = queue[k], i = p * 4;
      if (mask[p] === strong + visited) core++;
      const x = p % width;
      if (x) end = visit(i, p - 1, end);
      if (x < width - 1) end = visit(i, p + 1, end);
      if (p >= width) end = visit(i, p - width, end);
      if (p < n - width) end = visit(i, p + width, end);
    }
    // 大块纹理允许更多过渡色，小块要求更纯，减少误删前景高光。
    const match = (end >= minSize * 14 && core >= end * .32) || (end >= minSize * .07 && core >= end * .64);
    for (let k = 0; k < end; k++) mask[queue[k]] = match ? erase : 0;
  }

  // 只在确认的背景附近过渡；用固定的邻域掩码，避免刷写顺序改变边缘。
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (mask[p] === transparent) continue;
    if (mask[p] === erase) { pixels[i + 3] = 0; continue; }
    const d = distance(i);
    if (d > outer * 2.5) continue;
    let count = 0, local = 0, blank = 0;
    const x = p % width;
    for (let dy = -9; dy <= 9; dy += 3) {
      for (let dx = -9; dx <= 9; dx += 3) {
        const k = p + dy * width + dx;
        if (x + dx < 0 || x + dx >= width || k < 0 || k >= n) continue;
        if (mask[k] === transparent) blank++;
        if (mask[k] !== erase) continue;
        count++;
        local += pixels[k * 4] + pixels[k * 4 + 1] + pixels[k * 4 + 2];
      }
    }
    if (count < 3) continue;
    const contrast = Math.abs(local / count - pixels[i] - pixels[i + 1] - pixels[i + 2]) / 3;
    const weight = Math.min(1, (count - 1) / 15);
    const delta = Math.max(Math.sqrt(d), contrast * 1.35) * (count + blank >= 32 ? .69 : 1);
    const alpha = Math.max(0, Math.min(1, (delta / tolerance - (.48 + 1.02 * weight)) / .4));
    pixels[i + 3] = Math.round(pixels[i + 3] * alpha);
  }
}

if (typeof window !== "undefined") window.aelocColorPick = { sampleColors, removeColors };
if (typeof module !== "undefined" && module.exports) Object.assign(module.exports, { sampleColors, removeColors });
