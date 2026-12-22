'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { buildSync } = require('esbuild');
const { retouchOptions } = require('../../media/matte-retouch.cjs');
const { paintPixels } = require('../../media/matte-paint.cjs');
const editor = { exports: {} };
const code = buildSync({ entryPoints: [path.join(__dirname, '../src/paint-track.ts')], bundle: true,
  platform: 'node', format: 'cjs', write: false }).outputFiles[0].text;
require('node:vm').compileFunction(code, ['module', 'exports'])(editor, editor.exports);
const { blank, change, paintPlan } = editor.exports;

const polygon = (index, x) => ({ polygon: true, restore: false, index, size: 1,
  path: [[x / 64, .25], [(x + 4) / 64, .25], [(x + 4) / 64, .75], [x / 64, .75]] });
const brush = { size: 3, path: [[.5, .25]], index: 7, restore: false };
const apply = (history, action, frame = 7) => change(history, action, frame, 15);
const draw = apply(blank, { type: 'paint', stroke: polygon(0, 12), range: [0, 14] }, 0);
const animated = apply(draw, { type: 'setKey', id: 1, stroke: polygon(14, 40) }, 14);

test('15-frame moving gap uses the same strokes for preview and export and preserves both edges', () => {
  const strokes = paintPlan(animated, 0).strokes;
  const output = retouchOptions({ strokes }, { mode: 'paint' }, 15);
  assert.equal(output.ranges.length, 15);
  for (let i = 0; i < 15; i++) {
    const plan = paintPlan(animated, i);
    const frame = output.strokes.filter(s => s.index === i);
    assert.deepEqual(frame, plan.visible);
    const left = 12 + 2 * i;
    assert.deepEqual(frame, [polygon(i, left)]);
    const rgba = Buffer.alloc(64 * 16 * 4, 133);
    paintPixels(rgba, undefined, 64, 16, frame);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 64; x++) {
      const cleared = x >= left && x < left + 4 && y >= 4 && y < 12;
      assert.equal(rgba.readUInt32BE((y * 64 + x) * 4), cleared ? 0x85858500 : 0x85858585);
    }
  }
});

test('a keyframe can change a single vertex and can be removed, undone and redone', () => {
  const stroke = polygon(7, 26);
  stroke.path[0] = [.5, .5];
  const adjusted = apply(animated, { type: 'setKey', id: 1, stroke });
  assert.deepEqual(paintPlan(adjusted, 7).visible, [stroke]);
  assert.deepEqual(paintPlan(adjusted, 7).selection.keys, [0, 7, 14]);
  assert.deepEqual(paintPlan(adjusted, 4).visible[0].path.slice(1), polygon(4, 20).path.slice(1));
  const removed = apply(adjusted, { type: 'removeKey', id: 1 });
  assert.deepEqual(paintPlan(removed, 7), paintPlan(animated, 7));
  const back = apply(removed, { type: 'undo' });
  assert.deepEqual(paintPlan(back, 7), paintPlan(adjusted, 7));
  assert.deepEqual(paintPlan(apply(back, { type: 'redo' }), 7), paintPlan(animated, 7));
});

test('range clipping and clearing one frame do not move surviving strokes', () => {
  const trimmed = apply(animated, { type: 'setRange', range: [3, 10], id: 1 });
  const cleared = apply(trimmed, { type: 'clear' });
  const expected = [3, 4, 5, 6, 8, 9, 10];
  assert.deepEqual(paintPlan(cleared, 7).annotated, expected);
  for (const index of expected) assert.deepEqual(paintPlan(cleared, index).visible, [polygon(index, 12 + index * 2)]);
  assert.deepEqual(paintPlan(cleared, 7).visible, []);
  assert.deepEqual(paintPlan(apply(cleared, { type: 'undo' }), 7), paintPlan(trimmed, 7));
  const layered = apply(trimmed, { type: 'paint', stroke: brush, range: [5, 7] });
  assert.deepEqual(paintPlan(layered, 7).visible, [polygon(7, 26), brush]);
  assert.deepEqual(paintPlan(layered, 8).visible, [polygon(8, 28)]);
  assert.deepEqual(paintPlan(apply(layered, { type: 'removePaint', id: 2 }), 7).visible, [polygon(7, 26)]);
});

test('invalid scopes and malformed polygons cannot be submitted', () => {
  for (const range of [[0, 15], [-1, 7], [12, 9], [2, 3], [0, 8.5]]) {
    assert.equal(apply(blank, { type: 'paint', range, stroke: brush }), blank);
  }
  for (const invalid of [{ polygon: 'yes' }, { restore: true }, { path: [[.2, .2], [.3, .3]] }]) {
    assert.throws(() => retouchOptions({ strokes: [{ ...polygon(0, 8), ...invalid }] }, { mode: 'paint' }, 15),
      { code: 'invalid_options' });
  }
  const triangle = { ...polygon(0, 0), path: [[0, 0], [1, 0], [0, 1]] };
  const rgba = Buffer.alloc(4 * 4 * 4, 200);
  paintPixels(rgba, undefined, 4, 4, [triangle]);
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++)
    assert.equal(rgba[(y * 4 + x) * 4 + 3], x + y < 3 ? 0 : x + y === 3 ? 100 : 200);
});
