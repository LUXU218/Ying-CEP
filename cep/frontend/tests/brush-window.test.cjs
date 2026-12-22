'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { buildSync } = require('esbuild');

// Each CEP renderer owns its hooks and module globals. Only the event channel and outbox are shared.
function renderer(bundle, root, bus, host) {
  const window = Object.assign(new EventTarget(), {
    setTimeout, clearTimeout, setInterval, clearInterval,
    __adobe_cep__: {
      ...host,
      addEventListener: (type, fn) => bus.on(type, fn),
      removeEventListener: (type, fn) => bus.off(type, fn),
      dispatchEvent: event => bus.emit(event.type, event),
    },
    cep_node: { require: name => name === 'process' ? { env: { AELOC_CEP_WORKSPACE_ROOT: root } } : require(name) },
  });
  let slots, effects, cursor;
  const slot = init => slots[cursor++] ?? (slots[cursor - 1] = init());
  const react = {
    useState(initial) {
      const state = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [state.value, next => { state.value = typeof next === 'function' ? next(state.value) : next; }];
    },
    useRef: value => slot(() => ({ current: value })),
    useEffect(run, deps) {
      const effect = slot(() => ({}));
      if (!deps || !effect.deps || deps.some((v, i) => !Object.is(v, effect.deps[i]))) {
        effects.push(() => { effect.off?.(); effect.deps = deps; effect.off = run(); });
      }
    },
  };
  react.useLayoutEffect = react.useEffect;
  const mod = { exports: {} };
  vm.runInNewContext(bundle, {
    window, console, module: mod, screen: { availWidth: 1920, availHeight: 1080 },
    localStorage: { getItem: () => null },
    require: name => name === 'react' ? react : require(name),
  });
  function mount(component) {
    const state = [];
    return {
      render(props) {
        slots = state; cursor = 0; effects = [];
        const tree = component(props);
        effects.forEach(run => run());
        return tree;
      },
      unmount() { for (const hook of state.splice(0)) hook.off?.(); },
    };
  }
  return { ...mod.exports, window, mount };
}

function find(tree, predicate) {
  if (!tree || typeof tree !== 'object') return;
  if (Array.isArray(tree)) return tree.map(child => find(child, predicate)).find(Boolean);
  return predicate(tree) ? tree : find(tree.props?.children, predicate);
}

function click(tree, name) {
  const node = find(tree, child => child.props?.label === name || child.props?.children === name);
  assert.ok(node, 'missing control ' + name);
  assert.ok(!node.props.disabled, 'disabled control ' + name);
  node.props.onClick();
}

const frame = tree => find(tree, node => node.type?.name === 'SubjectFrame')?.props;
const plain = value => JSON.parse(JSON.stringify(value));

async function exerciseBrush(t, childBus) {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), 'brush-window-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundle = buildSync({
    stdin: { contents: "export { Processing } from './processing'; export { MaskEditor, NativeBrushWindow } from './matte-editor'",
      resolveDir: path.resolve(__dirname, '../src') },
    jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', bundle: true, write: false, outdir: root,
  }).outputFiles[0].text;
  const bus = new EventEmitter(), opened = [], jobs = [], previews = [];
  const parent = renderer(bundle, root, bus, { requestOpenExtension: id => opened.push(id) });
  const child = renderer(bundle, root, childBus ?? bus, { closeExtension: () => child.window.dispatchEvent(new Event('beforeunload')) });
  const selection = { project: { sessionId: 'one' }, composition: { id: 1, frameDuration: 1 / 24 }, range: 'layer',
    layers: [{ id: 3, isStill: false, hasVideo: true, mediaMode: 'render', rangeStart: 0, rangeEnd: 1 }] };
  const props = { page: 'matte', selection, jobs, working: false,
    capabilities: { media: { mam2: { available: true }, matteVideoFine: { available: true }, matteVideoFineManual: { available: true } } },
    adapter: { async request(url, method, body) { previews.push(plain({ url, method, body })); return {}; } },
    submit(kind, options) {
      jobs.push({ kind, options, selection, id: 'seed', state: 'completed',
        results: [{ layerId: 3, frameIndex: 0, totalFrames: 24, previewUrl: 'file:///reference.png' }] });
    },
  };
  const panel = parent.mount(parent.Processing(props).type);
  const editor = parent.mount(parent.MaskEditor);
  const surface = child.mount(child.NativeBrushWindow);
  t.after(() => { surface.unmount(); editor.unmount(); panel.unmount(); });
  const render = () => {
    const tree = panel.render(props);
    const mask = find(tree, node => node.type === parent.MaskEditor);
    return { tree, editor: editor.render(mask.props), link: mask.props.link };
  };
  const initialPanel = panel.render(props);
  assert.equal(find(initialPanel, node => node.type === parent.MaskEditor), undefined);
  click(initialPanel, '手选主体');
  const inline = render();
  assert.equal(opened.length, 0);
  assert.equal(inline.link.view.canRead, true);
  click(inline.editor, '独立窗口');
  assert.deepEqual(opened, ['com.aelocalizer.cep.brush']);
  render();
  // The opening update can precede the modeless window's event listeners.
  surface.render();
  const initial = surface.render();
  assert.equal(jobs.length, 0);
  assert.equal(previews.length, 0);
  assert.ok(fs.readdirSync(root).some(name => /^brush-view\..+\.json$/.test(name)));
  const transfer = () => childBus ? new Promise(resolve => setTimeout(resolve, 150)) : Promise.resolve();
  click(initial, '读取参考帧');
  await transfer();
  assert.equal(jobs.length, 1);
  assert.deepEqual(plain(jobs[0].options), { mode: 'videoFine', preview: true, pickFrame: true });
  render();
  await transfer();
  const canvas = frame(surface.render());
  assert.equal(canvas.src, 'file:///reference.png');
  const stroke = [{ x: 0.25, y: 0.3, label: 1 }, { x: 0.32, y: 0.4, label: 1 }];
  canvas.onBrush(stroke);
  await transfer();
  const edited = render();
  assert.deepEqual(plain(edited.link.view.points), stroke);
  await transfer();
  assert.deepEqual(plain(frame(surface.render()).points), stroke);
  const box = [0.1, 0.2, 0.7, 0.8];
  edited.link.act({ type: 'box', box });
  render();
  await transfer();
  assert.deepEqual(plain(frame(surface.render()).box), box);
  click(surface.render(), '返回面板');
  surface.unmount();
  await transfer();
  const restored = render();
  assert.deepEqual(plain(frame(restored.editor).points), stroke);
  assert.deepEqual(plain(frame(restored.editor).box), box);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(jobs.length, 1);
}

test('native brush opens without sampling, reads once and returns edits to the media panel on close', t => exerciseBrush(t));
test('independent CEP renderers exchange frames and strokes without application events', t => exerciseBrush(t, new EventEmitter()));
