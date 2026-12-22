"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { detectBeats } = require("../beats.cjs");
const { analyzeContour } = require("../matte-assist.cjs");
const { polygonCoverage } = require("../matte-coverage.cjs");
const { alignedCues } = require("../qwen-asr.cjs");
const { parseSrt, subtitleTranslation } = require("../subtitles.cjs");

function scratch(t) {
  const parent = process.env.AELOC_CEP_TEST_ROOT || require("node:os").tmpdir();
  const directory = fs.mkdtempSync(path.join(parent, "media-processing-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("regular 173 BPM transients span PCM blocks without rounding the period to 350 ms", async t => {
  const directory = scratch(t);
  const samples = new Int16Array(22050 * 30);
  const times = [];
  for (let i = 0; i * 60 / 173 < 30; i++) {
    const time = i * 60 / 173;
    times.push(3.5 + time);
    samples[Math.round(time * 22050)] = 30000;
  }
  const layer = { sourcePath: __filename, sourceIn: 0, sourceOut: 30, rangeStart: 3.5, rangeEnd: 33.5 };
  const job = { options: { band: "full", minGap: .25, sensitivity: .55 }, selection: { composition: { frameDuration: 1 / 24 } } };
  const run = (_, args) => fs.writeFileSync(args.at(-1), samples);
  const result = await detectBeats({ directory, job, layer, run, progress() {} });
  assert.equal(result.bpm, 173);
  assert.equal(result.markers.length, times.length);
  result.markers.forEach(({ time }, i) => assert.ok(Math.abs(time - times[i]) <= 1 / 24));
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("SRT accepts blank lines containing spaces, preserves line breaks and clips the padded tail", () => {
  const srt = "\uFEFF1\r00:00:00,100 --> 00:00:01,000\r甲\r乙\r \t\r2\r00:00:01.000 --> 00:00:03.000\r丙";
  assert.deepEqual(parseSrt(srt, 1.25), [{ start: .1, end: 1, text: "甲\n乙" }, { start: 1, end: 1.25, text: "丙" }]);
  for (const bad of ["00:00:60,000", "00:60:00,000", "00:00:05,000"]) {
    assert.throws(() => parseSrt("1\n" + bad + " --> 00:00:04,000\nx", 10), { code: "invalid_srt" });
  }
});

test("Qwen keeps opening quotes with the next cue and never splits an expanded ligature", () => {
  const words = ["甲", "f", "i"].map((word, i) => ({ word, start_sample: i * 16000, end_sample: i * 16000 + 4000 }));
  assert.deepEqual(alignedCues("「甲。」「ﬁ！」", JSON.stringify(words), 3), [
    { start: 0, end: .25, text: "「甲。」" }, { start: 1, end: 2.25, text: "「ﬁ！」" }
  ]);
});

test("skipped subtitles still separate translation clauses and keep their original times", async t => {
  const original = ["Don't move", "停；", "Move", "123"].map((text, start) => ({ start, end: start + 1, text }));
  const job = { options: { languages: ["zh"], captionsByLayer: { 1: original } } };
  const calls = [];
  const models = { translate(_, lines) { calls.push(lines); return lines.map(text => text === "Move" ? "动" : "别动"); } };
  const result = await subtitleTranslation({ directory: scratch(t), layer: { id: 1 }, job, models, stage() {}, progress() {} });
  assert.deepEqual(calls, [["Don't move"], ["Move"]]);
  assert.equal(original[0].text, "Don't move");
  assert.deepEqual(result.versions[0].captions, original.map((row, i) => ({ ...row, text: ["别动", "停；", "动", "123"][i] })));
});

test("a single edited frame needs no inference and still validates every coordinate", async () => {
  const sequence = { path: __filename, frames: 3, width: 32, height: 32 };
  const body = { command: "track", index: 1, start: 1, end: 1, path: [[0, 0], [1, 0], [1, 1]] };
  assert.deepEqual(await analyzeContour(body, sequence), { frames: [{ index: 1, path: body.path }], stops: [] });
  body.path[1][0] = 2;
  await assert.rejects(analyzeContour(body, sequence), { code: "invalid_options" });
});

test("fractional spans reset across scanlines and respect the right edge", () => {
  const pixels = new Uint8Array(12).fill(255);
  polygonCoverage(4, 3, [[.125, 0], [1, 0], [1, 1 / 3], [.5, 1 / 3], [.5, 1], [.125, 1]],
    (x, y, alpha) => { pixels[y * 4 + x] = alpha; });
  assert.deepEqual([...pixels], [128, 0, 0, 0, 128, 0, 255, 255, 128, 0, 255, 255]);
});
