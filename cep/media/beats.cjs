"use strict";

const fs = require("fs");
const path = require("path");
const { failure, readInput, sourceFile, withProgress } = require("./ffmpeg.cjs");

const sampleRate = 22050;
const hopSeconds = 0.01;
const hopSamples = sampleRate * hopSeconds;
const meanRadius = 25;
const waveformPoints = 120;
const rounded = value => Number(value.toFixed(3));

async function measure(file, duration, signal) {
  const waveform = Array(waveformPoints).fill(0);
  const flux = [];
  const expectedSamples = Math.max(1, Math.round(duration * sampleRate));
  const pcm = new Int16Array(128 * 1024);
  let sample = 0, energy = 0, previousEnergy = 0, previousRms = 0, maxFlux = 0;

  function finishHop() {
    // Adjacent 10 ms blocks form a 20 ms window centered on the start of the later block.
    const rms = Math.sqrt((previousEnergy + energy) / (2 * hopSamples));
    const onset = Math.max(0, rms - previousRms);
    flux.push(onset);
    maxFlux = Math.max(maxFlux, onset);
    previousEnergy = energy;
    previousRms = rms;
    energy = 0;
  }

  const source = await fs.promises.open(file, "r");
  try {
    for (;;) {
      if (signal?.aborted) throw failure("canceled", "任务已取消。");
      // Windows 的 Int16Array 与 s16le 字节序一致。短读从最后一个完整采样后继续。
      const { bytesRead } = await source.read(pcm, 0, pcm.byteLength, sample * 2);
      if (!bytesRead) break;
      if (bytesRead === 1) throw failure("invalid_pcm", "节拍音频末尾缺少一个字节。", 422);
      const base = sample, limit = base + (bytesRead >> 1);
      while (sample < limit) {
        const point = Math.min(waveformPoints - 1, Math.floor(sample * waveformPoints / expectedSamples));
        const nextPoint = point === waveformPoints - 1 ? limit : Math.ceil((point + 1) * expectedSamples / waveformPoints);
        const nextHop = Math.round((flux.length + 1) * hopSamples);
        const end = Math.min(limit, nextPoint, nextHop);
        let peak = waveform[point], sum = 0;
        for (; sample < end; sample++) {
          const value = pcm[sample - base];
          peak = Math.max(peak, Math.abs(value));
          sum += value * value;
        }
        waveform[point] = peak;
        energy += sum;
        if (sample === nextHop) finishHop();
      }
    }
  } finally {
    await source.close();
  }
  if (sample > Math.round(flux.length * hopSamples)) finishHop();
  const maxAmplitude = Math.max(...waveform);
  return { flux, maxFlux, waveform: waveform.map(value => maxAmplitude ? rounded(value / maxAmplitude) : 0) };
}

function selectPeaks(flux, maxFlux, layer, frameDuration, { sensitivity, minGap }) {
  const candidates = [];
  const epsilon = 1e-7;
  const firstFrame = Math.ceil((layer.rangeStart - epsilon) / frameDuration);
  const lastFrame = Math.ceil((layer.rangeEnd - epsilon) / frameDuration) - 1;
  if (lastFrame < firstFrame || maxFlux < 1) return candidates;
  const floor = Math.max(1, maxFlux * 0.18 * (1 - sensitivity));
  const scale = 5 - 4 * sensitivity;
  let sum = flux.slice(0, meanRadius).reduce((total, value) => total + value, 0);
  for (let i = 0; i < flux.length; i++) {
    sum += (flux[i + meanRadius] || 0) - (flux[i - meanRadius - 1] || 0);
    const value = flux[i];
    if (value < floor || value <= (flux[i - 1] || 0) || value < (flux[i + 1] || 0)) continue;
    const count = Math.min(flux.length, i + meanRadius + 1) - Math.max(0, i - meanRadius);
    if (value < sum / count * scale) continue;
    const offset = i * hopSeconds;
    const frame = Math.max(firstFrame, Math.min(lastFrame, Math.round((layer.rangeStart + offset) / frameDuration)));
    candidates.push({ offset, time: Number((frame * frameDuration).toFixed(8)), strength: value / maxFlux });
  }

  // 拍点和对齐后的帧时间都单调递增。按强度从两侧排除过近的点，保留原时间顺序。
  const ranked = candidates.map((_, i) => i).sort((a, b) => candidates[b].strength - candidates[a].strength || a - b);
  const blocked = new Uint8Array(candidates.length);
  const gap = minGap - epsilon;
  for (const i of ranked) {
    if (blocked[i]) continue;
    const peak = candidates[i];
    for (const step of [-1, 1]) {
      for (let j = i + step; j >= 0 && j < candidates.length; j += step) {
        const other = candidates[j];
        if (Math.abs(peak.offset - other.offset) >= gap && Math.abs(peak.time - other.time) >= gap) break;
        blocked[j] = 1;
      }
    }
  }
  return candidates.filter((_, i) => !blocked[i]);
}

function tempo(peaks) {
  const n = peaks.length - 1;
  if (n < 1) return null;
  // 匀速拍点落在相邻的 10 ms 格上，用首尾间距消除量化偏差。漏拍或变速时保留中位数。
  let period = (peaks[n].offset - peaks[0].offset) / n;
  const gaps = new Float64Array(n);
  for (let i = 0; i < n; i++) gaps[i] = peaks[i + 1].offset - peaks[i].offset;
  if (gaps.some(gap => Math.abs(gap - period) > hopSeconds + 1e-7)) {
    gaps.sort();
    period = (gaps[Math.floor((n - 1) / 2)] + gaps[Math.floor(n / 2)]) / 2;
  }
  let bpm = 60 / period;
  while (Math.round(bpm) > 180) bpm /= 2;
  while (Math.round(bpm) < 60) bpm *= 2;
  return Math.round(bpm);
}

async function detectBeats({ run, ffmpeg, job, layer, directory, progress, signal }) {
  const duration = layer.sourceOut - layer.sourceIn;
  const input = { file: sourceFile(layer.sourcePath), start: layer.sourceIn, duration };
  const pcm = path.join(directory, "beats.pcm");
  const filter = ["aresample=22050:async=1:first_pts=0",
    ...(job.options.band === "bass" ? ["lowpass=f=180", "highpass=f=35"] : []), "apad"].join(",");
  try {
    await withProgress(run, ffmpeg, [...readInput(input), "-map", "0:a:0", "-vn", "-sn", "-dn",
      "-af", filter, "-t", duration.toFixed(8), "-ac", "1", "-ar", String(sampleRate),
      "-c:a", "pcm_s16le", "-f", "s16le", pcm], duration, fraction => progress(fraction * 0.8));
    const { flux, maxFlux, waveform } = await measure(pcm, duration, signal);
    const peaks = selectPeaks(flux, maxFlux, layer, job.selection.composition.frameDuration, job.options);
    return { bpm: tempo(peaks), waveform, markers: peaks.map(({ time, strength }) => ({ time, strength: rounded(strength) })) };
  } finally {
    await fs.promises.rm(pcm, { force: true });
  }
}

module.exports = { detectBeats };
