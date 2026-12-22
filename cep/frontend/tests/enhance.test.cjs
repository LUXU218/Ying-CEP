const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { buildSync } = require('esbuild')

test('enhancement only runs on request, previews both sources and preserves video choices across stills', t => {
  const browser = [
    process.env.AELOC_CEP_TEST_BROWSER,
    ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean).flatMap(dir =>
      ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map(file => path.join(dir, file))),
  ].find(file => file && fs.existsSync(file))
  assert.ok(browser, 'Set AELOC_CEP_TEST_BROWSER to a Chromium executable')
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), 'enhance-ui-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }))
  const source = path.resolve(__dirname, '../src')
  for (const file of ['cut-1.jpg', 'cut-2.jpg', 'scene-preview.webm', 'scene-work-area.webm']) {
    fs.copyFileSync(path.join(source, 'mock-assets', file), path.join(root, file))
  }
  buildSync({
    bundle: true, jsx: 'automatic', outfile: path.join(root, 'panel.js'),
    stdin: { resolveDir: source, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { Processing } from './processing'
      import './styles.css'
      import './media.css'
      const root = createRoot(document.getElementById('root'))
      window.submissions = []
      window.render = (still, state, full = false) => {
        const selection = { project: { sessionId: 'local' }, composition: { id: 1, frameDuration: 1/24 },
          layers: [{ id: 1, name: '样片', rangeStart: 5, rangeEnd: 12, isStill: still, hasVideo: true, sourcePath: still ? 'a.png' : 'b.mp4' }] }
        const job = state && { kind: 'enhance', state, id: 'sample', options: { preview: !full }, selection,
          progress: 0.42, stage: 'interpolating', stageFrames: { done: 8, total: 20 }, stageModel: 'RIFE',
          enhancementFrame: state === 'running' && { layerId: 1, frameIndex: 2, compositionTime: 7.36, originalPath: 'cut-1.jpg', enhancedPath: 'cut-2.jpg' },
          results: state === 'completed' && [{ layerId: 1,
            originalPreviewPath: still || full ? 'cut-1.jpg' : 'scene-preview.webm',
            previewPath: still || full ? 'cut-2.jpg' : 'scene-work-area.webm',
            artifacts: full ? [{ path: 'scene-work-area.webm', mediaType: 'video' }] : [] }] || [] }
        const media = Object.fromEntries(['enhancement', 'deduplicate', 'upscaleGeneral', 'interpolation']
          .map(key => [key, { available: true }]))
        root.render(<Processing page="enhance" jobs={[]} job={job} selection={selection} capabilities={{ media }}
          adapter={{ assetUrl: file => file }} submit={(kind, options) => submissions.push(options)} />)
      }
      render(false)
    ` },
  })
  const fixture = path.join(root, 'index.html')
  fs.writeFileSync(fixture, `<!doctype html><meta charset=utf-8><link rel="stylesheet" href="panel.css">
    <body><main id="root" class="workspace-media" style="width:310px"></main><script src="panel.js"></script>
    <script>window.onload = () => (${exercise.toString()})().catch(e => document.body.dataset.error = e.stack)</script>`)
  const dom = execFileSync(browser, ['--headless=new', '--no-first-run', '--disable-gpu', '--disable-background-networking',
    '--user-data-dir=' + path.join(root, 'profile'), '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(fixture).href],
    { windowsHide: true, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(dom, /<body data-result="passed"/, dom.match(/<body[^>]*>/)?.[0])
})

async function exercise() {
  function check(condition, message) { if (!condition) throw new Error(message) }
  const wait = () => new Promise(resolve => setTimeout(resolve, 100))
  const el = selector => document.querySelector(selector)
  const preview = () => el('[aria-label="处理预览"]')
  const generate = () => el('.media-actions button.primary')
  async function input(field, value) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value)
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    await wait()
  }
  await wait()
  check(!submissions.length && el('select').value === 'remove', 'video default')
  check(!preview() && el('.live-view-toggle').innerText.includes('查看实时进度'), 'video uses the live monitor')
  el('.live-view-toggle').click()
  await wait()
  check(!submissions.length && el('.is-waiting').innerText.includes('00:05.00'), 'monitor does not submit a separate job')
  await input(el('option[value="custom"]').parentElement, 'custom')
  const field = el('input[type="number"]')
  check(generate().disabled, 'incomplete custom fps')
  await input(field, '1000')
  check(generate().disabled, 'over AE limit')
  await input(field, '300.25')
  generate().click()
  check(submissions.length === 1 && submissions[0].deduplicate === 'remove' &&
    submissions[0].fps === 300.25 && submissions[0].preview === false, 'combined full enhancement')
  render(false, 'running')
  await wait()
  check(el('progress').value === 0.42 && document.body.innerText.includes('8/20') &&
    document.body.innerText.includes('RIFE'), 'live progress')
  const live = document.querySelectorAll('.enhance-compare img')
  check(live.length === 2 && live[0].naturalWidth && live[1].naturalWidth && live[0].src !== live[1].src,
    'live before and after')
  check(el('.enhance-live').getBoundingClientRect().bottom <= el('.media-settings').getBoundingClientRect().top, 'progress above options')
  check(el('[aria-label="当前画面时间"]').innerText === '00:07.36', 'timestamp comes from the displayed source frame')
  el('.live-view-toggle').click()
  await wait()
  check(!el('.enhance-compare') && el('progress').value === 0.42, 'collapse retains job progress')
  el('.live-view-toggle').click()
  await wait()
  check(el('.enhance-compare') && submissions.length === 1, 'reopen the same live job')
  render(false, 'completed')
  await wait()
  const videos = document.querySelectorAll('video')
  check(videos.length === 2 && videos[0].src !== videos[1].src, 'two video sources')
  await input(el('.enhance-compare input'), '24')
  check(videos[0].style.clipPath.includes('76%') && videos[1].style.clipPath.includes('24%'), 'split')
  render(false, 'completed', true)
  await wait()
  const saved = el('.enhance-compare img')
  check(saved && saved.clientHeight > 0 && !saved.closest('details') && el('video[controls]'), 'visible final comparison and full video')
  el('[aria-label="放大到 2 倍"]').click()
  await wait()
  check(saved.style.transform === 'scale(2)' && el('.enhance-compare img:nth-child(2)').style.transform === 'scale(2)', 'shared zoom')
  render(true)
  await wait()
  check(!el('option[value="remove"]') && submissions.length === 1, 'switch to image without submission')
  preview().click()
  check(submissions.length === 2 && submissions[1].preview && submissions[1].deduplicate === 'off' && !submissions[1].fps &&
    submissions[1].scale === 2, 'image upscaling')
  render(true, 'completed')
  await wait()
  const images = document.querySelectorAll('img')
  check(images.length === 2 && images[0].src !== images[1].src && images[0].clientHeight > 0, 'image comparison')
  render(false)
  await wait()
  check(el('select').value === 'remove' && el('input[type=number]').value === '300.25' &&
    submissions.length === 2, 'restore video options')
  document.body.dataset.result = 'passed'
}

test('review mode preserves manual kept freeze spans when switching to remove/repair, labels multi-layer spans, and renders apply warnings', t => {
  const browser = [
    process.env.AELOC_CEP_TEST_BROWSER,
    ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean).flatMap(dir =>
      ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map(file => path.join(dir, file))),
  ].find(file => file && fs.existsSync(file))
  assert.ok(browser, 'Set AELOC_CEP_TEST_BROWSER to a Chromium executable')
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), 'enhance-review-ui-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }))
  const source = path.resolve(__dirname, '../src')
  for (const file of ['cut-1.jpg', 'cut-2.jpg', 'scene-preview.webm']) {
    fs.copyFileSync(path.join(source, 'mock-assets', file), path.join(root, file))
  }
  buildSync({
    bundle: true, jsx: 'automatic', outfile: path.join(root, 'review-panel.js'),
    stdin: { resolveDir: source, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { Processing } from './processing'
      import './styles.css'
      import './media.css'
      const root = createRoot(document.getElementById('root'))
      window.submissions = []
      const selection = {
        project: { sessionId: 'local' },
        composition: { id: 1, frameDuration: 1 / 24 },
        range: 'layer',
        layers: [
          { id: 10, name: '角色层 A', isStill: false, hasVideo: true, hasAudio: true, canReplace: true, sourcePath: 'a.mp4', rangeStart: 0, rangeEnd: 10 },
          { id: 20, name: '角色层 B', isStill: false, hasVideo: true, hasAudio: true, canReplace: true, sourcePath: 'b.mp4', rangeStart: 0, rangeEnd: 10 },
        ],
      }
      const reviewJob = {
        kind: 'enhance', state: 'completed', id: 'review-1',
        options: { deduplicate: 'review', preview: false },
        selection,
        results: [
          { layerId: 10, originalPreviewPath: 'scene-preview.webm', previewPath: 'scene-preview.webm',
            duplicateRuns: [{ start: 1, end: 1.5, frames: 12 }], artifacts: [] },
          { layerId: 20, originalPreviewPath: 'scene-preview.webm', previewPath: 'scene-preview.webm',
            duplicateRuns: [{ start: 1, end: 1.5, frames: 12 }], artifacts: [] },
        ],
      }
      const media = Object.fromEntries(['enhancement', 'deduplicate', 'repair', 'upscaleGeneral', 'upscaleGeneral2x', 'interpolation']
        .map(key => [key, { available: true }]))
      window.renderReview = (applied) => {
        root.render(<Processing page="enhance" jobs={[reviewJob]} job={reviewJob} selection={selection}
          capabilities={{ media }} autoApplyVisual={true} adapter={{ assetUrl: file => file }} applied={applied}
          submit={(kind, options) => submissions.push(options)} />)
      }
      renderReview(undefined)
    ` },
  })
  const fixture = path.join(root, 'index.html')
  fs.writeFileSync(fixture, `<!doctype html><meta charset=utf-8><link rel="stylesheet" href="review-panel.css">
    <body><main id="root" class="workspace-media" style="width:340px"></main><script src="review-panel.js"></script>
    <script>window.onload = () => (${exerciseReview.toString()})().catch(e => document.body.dataset.error = e.stack)</script>`)
  const dom = execFileSync(browser, ['--headless=new', '--no-first-run', '--disable-gpu', '--disable-background-networking',
    '--user-data-dir=' + path.join(root, 'profile'), '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(fixture).href],
    { windowsHide: true, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(dom, /<body data-result="passed"/, dom.match(/<body[^>]*>/)?.[0])
})

async function exerciseReview() {
  function check(condition, message) { if (!condition) throw new Error(message) }
  const wait = () => new Promise(resolve => setTimeout(resolve, 100))
  const el = selector => document.querySelector(selector)
  async function selectMode(val) {
    const field = el('.media-settings select')
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, val)
    field.dispatchEvent(new Event('change', { bubbles: true }))
    await wait()
  }
  await wait()
  // 1) 多图层复核列表区分图层名称
  const buttons = [...document.querySelectorAll('.media-freezes button')]
  check(buttons.length === 2, 'two duplicate span buttons expected')
  check(buttons[0].innerText.includes('角色层 A') && buttons[1].innerText.includes('角色层 B'), 'multi-layer buttons must display layer names')
  // 2) 在 review 模式下勾选角色层 B 的定格，切换为 remove 后保留该勾选，正式提交须带入 keepByLayer
  await selectMode('review')
  const btnsAfterReview = [...document.querySelectorAll('.media-freezes button')]
  btnsAfterReview[1].click()
  await wait()
  check(btnsAfterReview[1].getAttribute('aria-pressed') === 'true', 'layer B span pressed in review')
  await selectMode('remove')
  const btnsAfterRemove = [...document.querySelectorAll('.media-freezes button')]
  check(btnsAfterRemove[1].getAttribute('aria-pressed') === 'true', 'kept selection must survive review -> remove switch')
  const submitBtn = el('.media-actions button.primary')
  submitBtn.click()
  await wait()
  check(submissions.length === 1 && submissions[0].deduplicate === 'remove', 'submitted remove job')
  check(JSON.stringify(submissions[0].keepByLayer) === JSON.stringify({ 20: [1] }),
    'keepByLayer must preserve layer B start=1, got ' + JSON.stringify(submissions[0].keepByLayer))
  // 3) 切回 off 时清空勾选
  await selectMode('off')
  await selectMode('remove')
  const btnsAfterOff = [...document.querySelectorAll('.media-freezes button')]
  check(btnsAfterOff[1].getAttribute('aria-pressed') === 'false', 'switching to off clears kept spans')
  // 4) 宿主返回的 warnings 须通过 Notice 清晰展示
  renderReview({ applied: 1, warnings: ['图层「角色层 A」原音频含关键帧或表达式，已保留原层音频并静音叠加层。'] })
  await wait()
  check(document.body.innerText.includes('原音频含关键帧或表达式'), 'apply receipt warnings must be rendered in UI')
  // 5) 增强页替换素材前置校验：remove/review 禁用替换；repair 且不超分不静音时恢复允许；选 2x 超分或静音有声图层时禁用
  const hasReplaceToggle = () => [...document.querySelectorAll('button')].some(b => b.innerText.includes('替换来源图层素材'))
  await selectMode('remove')
  check(!hasReplaceToggle(), 'remove mode must disable replace source option')
  await selectMode('review')
  check(!hasReplaceToggle(), 'review mode must disable replace source option')
  await selectMode('repair')
  check(hasReplaceToggle(), 'repair mode without scale/mute must allow replace source option')
  const scaleSelect = [...document.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === '2'))
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(scaleSelect), 'value').set.call(scaleSelect, '2')
  scaleSelect.dispatchEvent(new Event('change', { bubbles: true }))
  await wait()
  check(!hasReplaceToggle(), '2x upscale must disable replace source option')
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(scaleSelect), 'value').set.call(scaleSelect, '0')
  scaleSelect.dispatchEvent(new Event('change', { bubbles: true }))
  await wait()
  check(hasReplaceToggle(), 'clearing scale restores replace source option')
  const muteBtn = [...document.querySelectorAll('button')].find(b => b.innerText.includes('生成静音结果'))
  muteBtn.click()
  await wait()
  check(!hasReplaceToggle(), 'muting a layer with audio must disable replace source option')
  document.body.dataset.result = 'passed'
}
