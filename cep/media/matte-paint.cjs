"use strict";

const fs = require("fs");
const path = require("path");
const { common, failure } = require("./ffmpeg.cjs");

const { polygonCoverage, removeColors } = require("./matte-coverage.cjs");

// Coordinates describe the displayed image edges. Measure coverage at pixel centres in source pixels.
function paintPixels(pixels, original, width, height, strokes) {
  let coverage;
  for (const stroke of strokes) {
    if (stroke.colorKey) {
      removeColors(pixels, width, height, stroke.colorKey);
      continue;
    }
    if (stroke.polygon) {
      polygonCoverage(width, height, stroke.path, (x, y, alpha) => {
        const offset = (y * width + x) * 4 + 3;
        pixels[offset] = Math.round(pixels[offset] * alpha / 255);
      });
      continue;
    }
    if (!coverage) coverage = new Uint8Array(width * height);
    const r = stroke.size / 2 + 0.5;
    let [ax, ay] = stroke.path[0];
    ax *= width;
    ay *= height;
    const touched = [];
    for (const [u, v] of stroke.path) {
      const bx = u * width, by = v * height;
      const dx = bx - ax, dy = by - ay;
      const length2 = dx * dx + dy * dy;
      const top = Math.max(0, Math.floor(Math.min(ay, by) - r));
      const bottom = Math.min(height, Math.ceil(Math.max(ay, by) + r));
      for (let y = top; y < bottom; y++) {
        const t1 = dy ? (y + .5 - ay - r) / dy : 0;
        const t2 = dy ? (y + .5 - ay + r) / dy : 1;
        const a = ax + dx * Math.max(0, Math.min(t1, t2));
        const b = ax + dx * Math.min(1, Math.max(t1, t2));
        const left = Math.max(0, Math.floor(Math.min(a, b) - r));
        const right = Math.min(width, Math.ceil(Math.max(a, b) + r));
        for (let x = left; x < right; x++) {
          const sx = x + .5 - ax, sy = y + .5 - ay;
          const t = length2 ? Math.min(1, Math.max(0, (sx * dx + sy * dy) / length2)) : 0;
          const weight = Math.round(255 * Math.min(1, r - Math.sqrt((sx - t * dx) ** 2 + (sy - t * dy) ** 2)));
          const i = y * width + x;
          if (weight > coverage[i]) {
            if (!coverage[i]) touched.push(i);
            coverage[i] = weight;
          }
        }
      }
      ax = bx;
      ay = by;
    }
    for (const i of touched) {
      const k = 4 * i, w = coverage[i] / 255;
      coverage[i] = 0;
      if (!stroke.restore) {
        pixels[k + 3] = Math.round(pixels[k + 3] * (1 - w));
        continue;
      }
      const old = pixels[k + 3] * (1 - w), add = original[k + 3] * w;
      if (old + add > 0) {
        for (let c = k; c < k + 3; c++) pixels[c] = Math.round((pixels[c] * old + original[c] * add) / (old + add));
      }
      pixels[k + 3] = Math.round(old + add);
    }
  }
}

async function paintFrame({ run, ffmpeg, job }, work, previous, original, output, strokes) {
  const { width, height } = job.matteSequence;
  const raw = path.join(work, "paint.rgba");
  async function decode(file) {
    const fd = fs.openSync(file, "r"), header = Buffer.alloc(26);
    try { fs.readSync(fd, header, 0, header.length, 0); }
    finally { fs.closeSync(fd); }
    if (header.toString("ascii", 1, 4) !== "PNG" || header.readUInt32BE(16) !== width || header.readUInt32BE(20) !== height ||
        (file === previous && (header[24] !== 8 || header[25] !== 6))) {
      throw failure("invalid_matte", "帧尺寸不符或原抠图不是 8 位 RGBA PNG，无法局部修补。", 422);
    }
    await run(ffmpeg, [...common, "-i", file, "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", raw]);
    const data = await fs.promises.readFile(raw);
    if (data.length !== width * height * 4) throw failure("incomplete_frames", "无法完整读取修补帧。", 422);
    return data;
  }
  const pixels = await decode(previous);
  paintPixels(pixels, original && await decode(original), width, height, strokes);
  await fs.promises.writeFile(raw, pixels);
  await run(ffmpeg, [...common, "-f", "rawvideo", "-pix_fmt", "rgba", "-s", width + "x" + height,
    "-i", raw, "-frames:v", "1", "-update", "1", output]);
}

module.exports = { paintFrame, paintPixels };
