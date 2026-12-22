const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { buildSync } = require('esbuild')

test('curve dock fits both sizes and previews, drags, saves, reads and applies through React', t => {
  const browser = [
    process.env.AELOC_CEP_TEST_BROWSER,
    ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean).flatMap(dir =>
      ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map(file => path.join(dir, file))),
    ...['chromium', 'chromium-browser', 'google-chrome'].flatMap(name =>
      process.env.PATH.split(path.delimiter).map(dir => path.join(dir, name))),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(file => file && fs.existsSync(file))
  assert.ok(browser, 'Install Chromium/Edge or set AELOC_CEP_TEST_BROWSER')
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir(), 'curve-flow-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }))
  buildSync({
    bundle: true, jsx: 'automatic', outfile: path.join(root, 'panel.js'),
    stdin: { resolveDir: path.resolve(__dirname, '../src'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { Tools } from './tools'
      import './styles.css'
      window.writes = []
      window.ae = { x1: .33, y1: 0, x2: .67, y2: 1 }
      async function host(method, args) {
        if (method === 'toolSelection' && window.noKeys) return { token: '', properties: [] }
        if (method === 'toolSelection') return { token: 'selected', curve: window.ae,
          properties: [{ id: 'scale', name: '缩放', keys: [1, 2], canEase: true }] }
        if (method !== 'applyCurve') throw new Error(method)
        window.writes.push(args)
        if (window.holdWrite) await new Promise(resolve => { window.finishWrite = resolve })
        return { applied: 2 }
      }
      createRoot(document.getElementById('root')).render(
        <div className="app is-standalone"><div className="workspace-scroll">
          <div className="standalone-bar"><span>独立停靠</span>
            <div className="standalone-actions"><button className="icon-button">归位主面板</button></div></div>
          <main className="workspace workspace-curve"><Tools curvePage host={host} /></main>
        </div></div>)
    ` },
  })
  const fixture = path.join(root, 'index.html')
  const dock = '<!doctype html><meta charset=utf-8><link rel="stylesheet" href="panel.css"><div id="root"></div><script src="panel.js"></script>'
  const chrome99 = dock.replace('<script src=', `<script>
    Object.defineProperties(SVGSVGElement.prototype, {
      clientWidth: { get: () => 0 }, clientHeight: { get: () => 0 },
    })
    window.ResizeObserver = class {
      constructor(callback) { this.callback = callback }
      observe(target) {
        if (target.matches(".curve-stage, .curve-graph")) {
          window.observed = target
          window.resizeGraph = () => this.callback([{ target, contentRect: target.getBoundingClientRect() }])
        }
      }
      disconnect() {}
    }
  </script><script src=`)
  fs.writeFileSync(fixture, `<!doctype html><meta charset=utf-8><body>
    <iframe width="240" height="300" srcdoc='${dock}'></iframe>
    <iframe width="340" height="620" srcdoc='${dock}'></iframe>
    <iframe id="chrome99" width="310" height="500" srcdoc='${chrome99}'></iframe>
    <script>window.onload = () => (${exercise.toString()})().catch(error => document.body.dataset.error = error.stack)</script>`)
  const dom = execFileSync(browser, ['--headless=new', '--no-first-run', '--disable-gpu', '--disable-background-networking',
    '--user-data-dir=' + path.join(root, 'profile'), '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(fixture).href],
    { windowsHide: true, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(dom, /<body data-result="passed"/, dom.match(/<body[^>]*>/)?.[0])
})

async function exercise() {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  function check(condition, description) { if (!condition) throw new Error(description) }
  await wait(250)
  const cep = document.getElementById('chrome99').contentWindow
  const stage = cep.document.querySelector('.curve-stage')
  const graph = stage.querySelector('.curve-graph')
  check(graph.clientWidth === 0 && graph.clientHeight === 0, 'Chrome 99 SVG dimensions')
  function checkGraph() {
    const viewBox = graph.getAttribute('viewBox')
    check(stage.clientWidth > 0 && stage.clientHeight > 0 &&
      viewBox === '0 0 ' + stage.clientWidth + ' ' + stage.clientHeight, 'Chrome 99 viewBox: ' + viewBox)
    const line = graph.querySelector('.curve-line').getBoundingClientRect()
    const knobs = [...graph.querySelectorAll('.curve-knob')]
    check(line.width > 0 && line.height > 0 && knobs.length === 2 && knobs.every(knob => {
      const rect = knob.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }), 'Chrome 99 curve and handles')
    return viewBox
  }
  const beforeCollapse = checkGraph()
  check(cep.observed === stage, 'observe the curve stage')
  stage.style.display = 'none'
  check(stage.clientWidth === 0 && stage.clientHeight === 0, 'collapsed stage')
  cep.resizeGraph()
  await wait(10)
  check(graph.getAttribute('viewBox') === beforeCollapse, 'retain viewBox while collapsed')
  const down = new cep.PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
  check(graph.dispatchEvent(down), 'ignore drag on a collapsed graph')
  stage.style.display = ''
  stage.style.width = '260px'
  cep.resizeGraph()
  await wait(10)
  check(checkGraph() !== beforeCollapse, 'remeasure after expansion')
  stage.style.width = ''
  cep.resizeGraph()
  await wait(10)
  for (const frame of document.querySelectorAll('iframe')) {
    const doc = frame.contentDocument
    const box = doc.querySelector('.curve-unit-box').getBoundingClientRect()
    check(box.width === box.height && box.width > 100, 'square plot at ' + frame.width + 'px: ' + JSON.stringify(box))
    check(doc.querySelectorAll('.curve-preset svg').length === 12, 'preset grid')
    const controls = doc.querySelector('.curve-header').getBoundingClientRect()
    const coords = doc.querySelector('.curve-controls').getBoundingClientRect()
    check(coords.top >= controls.top && coords.bottom <= controls.bottom, 'inline coordinates')
    check(controls.top >= doc.querySelector('.curve-stage').getBoundingClientRect().bottom,
      'read and apply should follow the graph at ' + frame.width + 'px')
    if (frame.width < 540) {
      check(controls.bottom <= doc.querySelector('.curve-preset-grid').getBoundingClientRect().top,
        'read and apply should be above the preset grid')
    }
    for (const el of doc.querySelectorAll('.workspace-scroll, .curve-workspace, .curve-preset-grid, .curve-options, .curve-header, .curve-preset, .curve-controls')) {
      const rect = el.getBoundingClientRect()
      check(rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.left >= 0 &&
        rect.right <= frame.width && rect.bottom <= frame.height &&
        el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth, frame.width + ' overflow: ' + el.className)
    }
  }
  const win = frames[0], doc = win.document
  const get = selector => doc.querySelector(selector)
  const button = text => [...doc.querySelectorAll('button')].find(el => el.textContent === text)
  const formula = () => get('.curve-controls').value
  const initial = formula()
  win.noKeys = true
  get('[aria-label="读取所选关键帧曲线"]').click()
  await wait(10)
  button('回弹').click()
  await wait(10)
  check(formula().includes('1.56') && win.writes.length === 0, 'preview without writing')
  check(doc.body.textContent.includes('已预览'), 'preview hint without selected keys')
  win.noKeys = false
  get('[aria-label="收藏当前曲线"]').click()
  await wait(10)
  check(get('.curve-preset-grid').ariaLabel === '收藏' && button('收藏 1'), 'saved preset')
  get('[aria-label="显示常用预设"]').click()
  get('[aria-label="读取所选关键帧曲线"]').click()
  await wait(10)
  check(formula() === initial, 'manual read')
  const anchor = get('.curve-knob').getBoundingClientRect()
  function mouse(type, buttons, dx) {
    get('.curve-graph').dispatchEvent(new win.PointerEvent(type, {
      pointerId: 9, pointerType: 'mouse', bubbles: true, button: 0, buttons,
      clientX: anchor.x + anchor.width / 2 + dx, clientY: anchor.y + anchor.height / 2,
    }))
  }
  mouse('pointerdown', 1, 0)
  mouse('pointermove', 1, 7)
  mouse('pointermove', 0, -40)
  mouse('pointermove', 1, 10)
  mouse('pointerup', 0, 17)
  await wait(25)
  const expected = Number((.33 + 17 / get('.curve-unit-box').getBoundingClientRect().width).toFixed(3))
  check(formula() === expected + ',0,0.67,1', 'commit last point after a transient buttons=0: ' + formula())
  get('[aria-label="读取所选关键帧曲线"]').click()
  await wait(10)
  mouse('pointerdown', 1, 0)
  mouse('pointermove', 1, 7)
  mouse('pointercancel', 0, 7)
  await wait(25)
  check(formula() === initial && get('.curve-graph').dataset.dragging === 'false', 'cancel clears pending samples')
  function drag(index, dx, dy, mods) {
    const knob = doc.querySelectorAll('.curve-knob')[index].getBoundingClientRect()
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      const moving = type !== 'pointerdown'
      get('.curve-graph').dispatchEvent(new win.PointerEvent(type, {
        pointerId: 4, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
        clientX: knob.x + knob.width / 2 + (moving ? dx : 0),
        clientY: knob.y + knob.height / 2 + (moving ? dy : 0), ...mods,
      }))
    }
  }
  drag(0, 20, 6, { shiftKey: true, altKey: true })
  await wait(10)
  const values = () => formula().split(',').map(Number)
  const [x1, y1, x2, y2] = values()
  check(x1 > .33 && x1 + x2 === 1 && y1 === 0 && y2 === 1, 'horizontal mirror: ' + formula())
  drag(1, 6, -25, { shiftKey: true })
  await wait(10)
  check(values()[2] === x2 && values()[3] > 1 && !win.writes.length, 'vertical overshoot: ' + formula())
  const field = get('.curve-controls')
  field.focus()
  function enter(text) {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set.call(field, text)
    field.dispatchEvent(new win.Event('input', { bubbles: true }))
  }
  enter('1.2,0,0.5,1')
  await wait(10)
  check(get('[aria-label="应用曲线"]').disabled, 'invalid horizontal coordinate')
  enter('0.22,-0.1,0.61,1')
  await wait(10)
  field.blur()
  await wait(10)
  check(formula() === '0.22,-0.1,0.61,1', 'numerical entry: ' + formula())
  get('.curve-modes button:first-child').click()
  await wait(10)
  get('[aria-label="应用曲线"]').click()
  await wait(200)
  check(win.writes.length === 1 && win.writes[0].mode === 'out' && win.writes[0].curve.y1 === -.1 &&
    win.writes[0].token === 'selected' && win.writes[0].requireToken && values()[1] === -.1, 'out write and stale echo')
  win.ae = { x1: .22, y1: -.1, x2: .67, y2: 1 }
  win.dispatchEvent(new win.Event('focus'))
  await wait(200)
  check(values()[2] === .61, 'a partial readback must not overwrite the unused handle')
  get('.curve-modes button:nth-child(2)').click()
  await wait(10)
  const preset = button('五次缓动')
  preset.click()
  await wait(10)
  check(win.writes.length === 1 && values()[0] === .83, 'single click only previews')
  preset.click()
  preset.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }))
  await wait(10)
  check(win.writes.length === 1 && values()[0] === .83, 'double-click only previews')
  get('[aria-label="应用曲线"]').click()
  await wait(10)
  check(win.writes.length === 2 && win.writes[1].requireToken && win.writes[1].mode === 'in' &&
    win.writes[1].curve.x1 === .83, 'explicit in write')
  get('.curve-modes button:last-child').click()
  await wait(10)
  get('[aria-label="应用曲线"]').click()
  await wait(10)
  check(win.writes.length === 3 && win.writes[2].mode === 'both', 'both handles')
  for (const [key, name, count] of [['Enter', '回弹', 4], [' ', '五次缓动', 5]]) {
    const card = button(name)
    card.focus()
    for (const repeat of [false, true]) card.dispatchEvent(new win.KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true }))
    await wait(10)
    check(win.writes.length === count - 1 && values()[0] === (name === '回弹' ? .34 : .83), 'keyboard only previews ' + key)
    get('[aria-label="应用曲线"]').click()
    await wait(10)
    check(win.writes.length === count && win.writes.at(-1).curve.x1 === values()[0], 'apply keyboard preview ' + key)
  }
  for (const [mode, active] of [['out', 0], ['in', 1]]) {
    get('.curve-modes button:nth-child(' + (active + 1) + ')').click()
    await wait(10)
    const before = values(), inactive = 1 - active
    drag(inactive, 10, 8, {})
    await wait(10)
    check(values().every((v, i) => v === before[i]), mode + ' ignores the grey handle')
    drag(active, -10, -8, { altKey: true })
    await wait(10)
    const after = values()
    check(after[2 * active + 1] !== before[2 * active + 1] &&
      after[2 * inactive] === before[2 * inactive] && after[2 * inactive + 1] === before[2 * inactive + 1],
      mode + ' Alt drag changes only the enabled handle')
  }
  const submitted = formula()
  win.holdWrite = true
  get('[aria-label="应用曲线"]').click()
  await wait(10)
  check(win.writes.length === 6 && win.finishWrite && field.disabled, 'input locked during host write')
  drag(1, 12, 15, {})
  field.focus()
  enter('0.1,0.2,0.3,0.4')
  field.blur()
  await wait(10)
  check(formula() === submitted && doc.activeElement !== field, 'busy graph and coordinates are read-only')
  win.finishWrite()
  await wait(10)
  check(!field.disabled && formula() === submitted && get('.curve-summary [role="status"]').textContent.includes('已应用 2 关键帧'),
    'busy edits must not invalidate the write receipt')
  document.body.dataset.result = 'passed'
}
