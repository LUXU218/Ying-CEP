"use strict";
// Verify saved pixels independently of the ML runtime. An opaque source makes the repair boundary unambiguous.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const [root, result] = process.argv.slice(2);
const installed = name => require(require.resolve(name, { paths: [path.resolve(root, "integrations/layers")] }));
const { PNG } = installed("pngjs");
const psd = installed("ag-psd");
const read = filename => fs.readFileSync(path.join(result, filename));
psd.initializeCanvas(() => { throw new Error("Unexpected canvas use"); },
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }));
const doc = psd.readPsd(read("layers.psd"), { useImageData: true });
assert.deepEqual(doc.children.map(layer => layer.name), ["原图", "完整背景", "主体"]);
const [originalLayer, back, subject] = doc.children;
assert.ok(originalLayer.hidden);
assert.ok(!back.hidden && !subject.hidden && subject.mask);
const [original, foreground, background, mask, repair] = ["original", "foreground", "background", "mask", "repair-mask"]
  .map(name => {
    const image = PNG.sync.read(read(name + ".png"));
    assert.equal(image.width, doc.width);
    assert.equal(image.height, doc.height);
    return image.data;
  });
assert.deepEqual(Buffer.from(originalLayer.imageData.data), original);
assert.deepEqual(Buffer.from(back.imageData.data), background);
let restored = 0, unaffected = 0, subjectPixels = 0, soft = 0;
for (let i = 0; i < original.length; i += 4) {
  assert.equal(foreground[i + 3], mask[i]);
  assert.equal(subject.mask.imageData.data[i], mask[i]);
  if (mask[i] > 200) subjectPixels++;
  if (mask[i] > 0 && mask[i] < 255) soft++;
  const changed = original.readUInt32LE(i) !== background.readUInt32LE(i);
  if (repair[i] === 0) {
    assert.ok(!changed, "Unexpected change outside the repair mask at pixel " + i / 4);
    unaffected++;
  } else if (changed) restored++;
}
assert.ok(restored && unaffected && subjectPixels);
console.log(JSON.stringify({ width: doc.width, height: doc.height, restored, unaffected, subjectPixels, soft, layers: doc.children.length }));
