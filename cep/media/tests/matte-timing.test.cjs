"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { test } = require("node:test");
const { matte, mattePreviewWindow } = require("../visual.cjs");
const { probe } = require("../ffmpeg.cjs");

const ffmpeg = process.env.AELOC_CEP_FFMPEG || "ffmpeg";
const ffprobe = process.env.AELOC_CEP_FFPROBE || "ffprobe";
function run(bin, args, line) {
  const stdout = execFileSync(bin, args, { windowsHide: true, encoding: "utf8" });
  for (const row of stdout.trimEnd().split(/\r?\n/)) line?.(row, "stdout");
  return stdout;
}

function workspace(t) {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "matte-timing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("delayed video reference frames equal the corresponding frames of the full fps sequence", async t => {
  const root = workspace(t), sourcePath = path.join(root, "delayed.mp4");
  run(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=3",
    "-itsoffset", "1", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=25:duration=2",
    "-map", "1:v", "-map", "0:a", "-fps_mode", "passthrough", "-c:v", "libx264", "-c:a", "aac", sourcePath]);
  const info = await probe(run, ffprobe, sourcePath);
  assert.equal(info.videoStartOffset, 1);
  assert.equal(info.videoDuration, 3);
  const layer = { sourcePath, sourceIn: 0, sourceOut: 3, rangeStart: 5, rangeEnd: 8 };
  const originals = [];
  const context = { run, ffmpeg, ffprobe, directory: root, layer, progress() {}, job: { options: { mode: "track" } },
    models: { async track(_, input, output) {
      for (const file of fs.readdirSync(input).sort()) originals.push(fs.readFileSync(path.join(input, file)));
      run(ffmpeg, ["-v", "error", "-i", path.join(input, "frame-%08d.png"), "-pix_fmt", "rgba", path.join(output, "frame-%08d.png")]);
    } } };
  const full = await matte(context);
  assert.equal(originals.length, 50);
  assert.equal(full.artifacts[0].frames, 50);
  assert.equal(full.artifacts[0].start, 6);
  assert.equal(full.duration, 2);
  assert.notDeepEqual(originals[0], originals[25]);
  for (const frameIndex of [0, 25, 49]) {
    const directory = path.join(root, String(frameIndex));
    fs.mkdirSync(directory);
    const pick = await matte({ ...context, directory, job: { options: { mode: "track", pickFrame: true, frameIndex } } });
    assert.equal(pick.totalFrames, 50);
    assert.deepEqual(fs.readFileSync(pick.previewPath), originals[frameIndex]);
  }
  await assert.rejects(matte({ ...context, job: { options: { mode: "track", pickFrame: true, frameIndex: 50 } } }),
    { code: "invalid_range" });
  const partial = mattePreviewWindow({ ...info, start: 0.5, duration: 2.5 }, 25);
  assert.equal(partial.input.start, 1);
  assert.equal(partial.info.previewEndFrame, 49);
  assert.equal(mattePreviewWindow({ ...info, start: 1.4, duration: 1.6 }, 25).input.start, 1.4);
});

test("3000 nonadjacent restore strokes use a temporary FFmpeg script and remove it on failure", async t => {
  const directory = workspace(t), sourcePath = path.join(directory, "sample.mp4");
  fs.writeFileSync(sourcePath, "");
  const strokes = Array.from({ length: 3000 }, (_, i) => ({ restore: true, index: i * 2 }));
  const failure = new Error("stop after filter validation");
  let script;
  await assert.rejects(matte({
    ffmpeg, ffprobe, directory, progress() {}, layer: { sourcePath, sourceIn: 0, sourceOut: 240 },
    job: { options: { mode: "paint", retouch: { strokes } }, matteSequence: { frameRate: 25, frames: 6000 } },
    run(bin, args, line) {
      if (bin === ffprobe) {
        line(JSON.stringify({ streams: [{ codec_type: "video", duration: 240, avg_frame_rate: "25/1" }] }), "stdout");
        return;
      }
      assert.ok(args.join(" ").length < 2048);
      assert.ok(!args.includes("-vf"));
      assert.ok(args.includes("-filter_script:v"));
      script = args[args.indexOf("-filter_script:v") + 1];
      assert.equal(path.dirname(script), path.join(directory, "paint-restore-src"));
      const graph = fs.readFileSync(script, "utf8");
      assert.equal(graph.match(/eq\(n/g).length, 3000);
      assert.ok(graph.includes("eq(n\\,5998)"));
      const output = run(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=16x16:r=25:d=0.16",
        "-filter_script:v", script, "-fps_mode", "passthrough", "-f", "framehash", "-"]);
      assert.equal(output.split(/\r?\n/).filter(row => row.startsWith("0,")).length, 2);
      throw failure;
    },
  }), error => error === failure);
  assert.equal(fs.existsSync(script), false);
});
