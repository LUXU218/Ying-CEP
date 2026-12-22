"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { createMedia } = require("./jobs.cjs");

const scratch = process.env.AELOC_CEP_TEST_ROOT;
const ffmpeg = process.env.AELOC_CEP_FFMPEG || path.join(__dirname, "../runtime/media/ffmpeg.exe");
const configured = scratch && fs.existsSync(ffmpeg);

function setup(t) {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, "beats-"));
  const media = createMedia({ cepRoot: path.join(__dirname, ".."), dataRoot: root,
    ffmpeg, ffprobe: path.join(root, "no-ffprobe.exe") });
  t.after(async () => {
    await media.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, media };
}

function generate(file, signal, duration) {
  const made = spawnSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
    "aevalsrc=" + signal + ":s=44100:d=" + duration, "-c:a", "pcm_s16le", file], { encoding: "utf8", windowsHide: true });
  assert.ifError(made.error);
  assert.equal(made.status, 0, made.stderr);
}

const pulses = "if(lt(mod(t\\,0.5)\\,0.035)\\,0.8*sin(2*PI*80*t)\\,0)";
const frameDuration = 1 / 24;

function selection(file, sourceIn = 0.875, duration = 4) {
  return {
    project: { sessionId: "beats" }, composition: { id: 3, frameDuration },
    layers: [{ id: 7, name: "节拍样片", eligible: false, hasAudio: true, mediaMode: "direct",
      sourcePath: file, sourceIn, sourceOut: sourceIn + duration, rangeStart: 3.5, rangeEnd: 3.5 + duration }]
  };
}

async function detect(media, selected, options) {
  const queued = media.handle("POST", "/jobs", { kind: "beatMarkers", selection: selected, options });
  const deadline = Date.now() + 12_000;
  let job = queued;
  while (["queued", "running"].includes(job.state) && Date.now() < deadline) {
    await delay(30);
    job = media.handle("GET", "/jobs/" + queued.id);
  }
  assert.equal(job.state, "completed", JSON.stringify(job.error));
  return job;
}

test("FFmpeg-only beat detection finds cropped 120 BPM pulses within one composition frame", {
  skip: !configured && "需要 AELOC_CEP_TEST_ROOT 和 FFmpeg"
}, async t => {
  const { root, media } = setup(t);
  assert.deepEqual(media.features.beatMarkers, { available: true });
  assert.equal(media.features.quickExport.available, false);
  const file = path.join(root, "鼓点.wav");
  generate(file, pulses, 6);
  const selected = selection(file);
  const receipt = await detect(media, selected);
  assert.deepEqual(receipt.options, { band: "bass", sensitivity: 0.55, minGap: 0.25 });
  const [result] = receipt.results;
  assert.deepEqual(Object.keys(result).sort(), ["bpm", "layerId", "markers", "waveform"]);
  assert.equal(result.layerId, 7);
  assert.ok(result.bpm >= 118 && result.bpm <= 122, String(result.bpm));
  assert.equal(result.waveform.length, 120);
  assert.equal(Math.max(...result.waveform), 1);
  assert.ok(result.waveform.some(value => value === 0));
  assert.ok(result.waveform.every(value => value >= 0 && value <= 1 && Number(value.toFixed(3)) === value));
  const expected = Array.from({ length: 8 }, (_, index) => 3.5 + 1 - 0.875 + 0.5 * index);
  assert.equal(result.markers.length, expected.length, JSON.stringify(result.markers));
  for (const [index, { time, strength }] of result.markers.entries()) {
    assert.ok(Math.abs(time - expected[index]) <= frameDuration, `${time} vs ${expected[index]}`);
    assert.ok(Math.abs(time / frameDuration - Math.round(time / frameDuration)) < 1e-6);
    assert.ok(strength > 0 && strength <= 1);
  }
  assert.ok(!fs.existsSync(path.join(root, "jobs", receipt.id, "layer-7", "beats.pcm")));
});

test("full-band detection includes high transients, respects minGap and returns null tempo for silence", {
  skip: !configured && "需要 AELOC_CEP_TEST_ROOT 和 FFmpeg"
}, async t => {
  const { root, media } = setup(t);
  const mixed = path.join(root, "mixed.wav");
  const highs = "if(lt(mod(t+0.25\\,0.5)\\,0.030)\\,0.75*sin(2*PI*1500*t)\\,0)";
  generate(mixed, pulses + "+" + highs, 5);
  const selected = selection(mixed);
  const bass = (await detect(media, selected, { band: "bass", sensitivity: 0.4, minGap: 0.15 })).results[0];
  const full = (await detect(media, selected, { band: "full", sensitivity: 0.8, minGap: 0.15 })).results[0];
  assert.equal(bass.markers.length, 8, JSON.stringify(bass.markers));
  assert.equal(full.markers.length, 16, JSON.stringify(full.markers));
  const spaced = (await detect(media, selected, { band: "full", sensitivity: 0.8, minGap: 0.34 })).results[0];
  assert.ok(spaced.markers.length < full.markers.length);
  assert.ok(spaced.markers.slice(1).every((marker, index) => marker.time - spaced.markers[index].time >= 0.34 - 1e-7));
  const silent = path.join(root, "silent.wav");
  generate(silent, "0", 2);
  assert.deepEqual((await detect(media, selection(silent, 0, 2), { band: "full" })).results[0],
    { layerId: 7, bpm: null, waveform: Array(120).fill(0), markers: [] });
  for (const options of [{ band: "treble" }, { sensitivity: 0.91 }, { minGap: 0.07 }, { audioJobId: "not-a-job" }]) {
    assert.throws(() => media.handle("POST", "/jobs", { kind: "beatMarkers", selection: selected, options }),
      { code: "invalid_options" });
  }
});

test("reuses a completed separation background stem at its own zero and rejects unrelated selections", {
  skip: !configured && "需要 AELOC_CEP_TEST_ROOT 和 FFmpeg"
}, async t => {
  const { root, media } = setup(t);
  const selected = selection(path.join(root, "original.wav"), 1.375, 2.5);
  selected.layers[0].rangeStart = 4;
  selected.layers[0].rangeEnd = 6.5;
  const original = selection(selected.layers[0].sourcePath);
  const id = "a".repeat(32);
  const directory = path.join(root, "jobs", id);
  fs.mkdirSync(directory);
  const background = path.join(directory, "background-aligned.wav");
  const vocals = path.join(directory, "vocals-aligned.wav");
  generate(background, pulses, 4);
  generate(vocals, "0", 4);
  const audioArtifact = (file, role) => ({ path: file, mediaType: "audio", role, start: 3.5, duration: 4 });
  fs.writeFileSync(path.join(directory, "job.json"), JSON.stringify({
    id, kind: "audio", state: "completed", options: { mode: "separate" }, selection: original,
    results: [{ layerId: 7, artifacts: [audioArtifact(vocals, "vocals"), audioArtifact(background, "background")] }]
  }));
  const receipt = await detect(media, selected, { band: "bass", audioJobId: id });
  assert.deepEqual(receipt.inputs, [{ layerId: 7, path: background, sourceIn: 0.5, sourceOut: 3 }]);
  assert.equal(receipt.options.audioJobId, id);
  const result = receipt.results[0];
  assert.equal(result.bpm, 120);
  assert.deepEqual(result.markers.map(marker => marker.time), [4, 4.5, 5, 5.5, 6]);
  assert.throws(() => media.handle("POST", "/jobs", { kind: "beatMarkers",
    selection: { ...selected, project: { sessionId: "other" } }, options: { audioJobId: id } }),
  { code: "background_audio_missing" });
});
