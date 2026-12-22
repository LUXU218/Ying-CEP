const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { buildSync } = require('esbuild')

function browserFixture(t) {
  const browser = [
    process.env.AELOC_CEP_TEST_BROWSER,
    ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean).flatMap(dir =>
      ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map(file => path.join(dir, file))),
    '/usr/bin/chromium', '/usr/bin/google-chrome',
  ].find(file => file && fs.existsSync(file))
  assert.ok(browser, '需要 Edge、Chrome 或 AELOC_CEP_TEST_BROWSER')
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir(), 'project-ui-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 }))
  return { root, browser }
}

function exerciseBrowser({ root, browser }, html) {
  const fixture = path.join(root, 'index.html')
  fs.writeFileSync(fixture, html)
  const dom = execFileSync(browser, ['--headless=new', '--no-first-run', '--disable-gpu', '--disable-background-networking',
    '--user-data-dir=' + path.join(root, 'profile'), '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(fixture).href],
    { windowsHide: true, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(dom, /<body data-result="passed"/, dom.match(/<body[^>]*>/)?.[0])
}

test('工程工具在独立停靠与主面板的深浅主题下完成扫描、自定义打包和两类降级', t => {
  const fixture = browserFixture(t)
  const { root } = fixture
  buildSync({
    bundle: true, jsx: 'automatic', outfile: path.join(root, 'panel.js'),
    loader: { '.jpg': 'file', '.webm': 'file' },
    stdin: { resolveDir: path.resolve(__dirname, '../src'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { Tools } from './tools'
      import { createMockAdapter } from './mock'
      import './styles.css'
      const mock = createMockAdapter()
      window.calls = []
      async function request(path, method, body) {
        window.calls.push({ path, method, body })
        if (window.ambiguous && path === '/project-tools/inspect') {
          return { version: { label: 'AE 2019–2022', fileFormatVersion: 93, fileFormatMinor: 9, major: null }, warnings: [] }
        }
        return mock.request(path, method, body)
      }
      async function host(method, args) {
        const result = await mock.host(method, args)
        if (method === 'collectProjectPackageData') {
          if (window.unsaved) return { saved: false, projectPath: '' }
          if (window.switched) result.projectPath = 'D:/other.aep'
          if (window.unknown) return { ...result, dirty: null }
          if (window.dirty) return { ...result, dirty: true, warnings: [{ title: '未保存', detail: '请按 Ctrl+S 保存。' }] }
        }
        return result
      }
      const main = innerWidth > 400
      createRoot(document.getElementById('root')).render(
        <div className={main ? 'app' : 'app is-standalone'}>
          {main && <aside className="panel-rail">映</aside>}
          <div className="workspace-scroll">
            {!main && <div className="standalone-bar"><span>映 · 工具</span></div>}
            <main className="workspace workspace-tools"><Tools host={host} request={request} /></main>
          </div>
        </div>)
    ` },
  })
  const dock = '<!doctype html><meta charset=utf-8><link rel="stylesheet" href="panel.css"><div id="root"></div><script src="panel.js"></script>'
  const frames = [260, 340, 940].flatMap(width => ['dark', 'light'].map(mode =>
    `<iframe width="${width}" height="660" srcdoc='${dock.replace('<meta', '<html data-color-mode="' + mode + '"><meta')}'></iframe>`))
  exerciseBrowser(fixture, `<!doctype html><meta charset=utf-8><body>${frames.join('')}
    <script>window.onload = () => (${exercise.toString()})().catch(error => document.body.dataset.error = error.stack)</script>`)
})

async function exercise() {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  await wait(250)
  await Promise.all([...document.querySelectorAll('iframe')].map(async frame => {
    const win = frame.contentWindow, doc = frame.contentDocument
    function check(ok, description) {
      if (!ok) throw new Error(frame.width + ' ' + doc.documentElement.dataset.colorMode + ' ' + description)
    }
    const button = (node, label) => [...node.querySelectorAll('button')].find(b => b.textContent === label)
    const click = async (node, label) => {
      const b = button(node, label)
      check(b && !b.disabled && b.clientWidth, label + ' 不可用 ' + (node.textContent ?? doc.body.textContent).slice(0, 160))
      b.click()
      await wait(20)
    }
    const calls = name => win.calls.filter(c => c.path === '/project-tools/' + name)
    function fits() {
      const tabs = [...doc.querySelectorAll('.ae-tools-topbar .tabs button')]
      check(tabs.map(b => b.textContent).join() === '图层,表达式,工程打包,整理工程' && tabs.every(b => b.offsetTop === tabs[0].offsetTop), '子标签或换行')
      for (const el of doc.querySelectorAll('.workspace-scroll, .workspace, .ae-tools-topbar, .tabs, .tabs button, .project-tools, .project-card, .project-card *')) {
        if (!el.clientWidth || el.tagName === 'INPUT') continue
        const rect = el.getBoundingClientRect()
        check(rect.left >= 0 && rect.right <= win.innerWidth && el.scrollWidth <= el.clientWidth,
          el.tagName + '.' + el.className + ' 横向溢出 ' + el.scrollWidth + '/' + el.clientWidth)
      }
    }
    await click(doc, '图层')
    check(doc.querySelector('.ae-layer-stack') && !doc.querySelector('.project-card'), '图层页独立显示图层工具')
    await click(doc, '工程打包')
    check(doc.querySelectorAll('.project-card').length === 3 && !doc.querySelector('.ae-layer-stack'), '工程打包页同时显示三种工程工具')
    const [pack, project, preset] = doc.querySelectorAll('.project-card')
    fits()
    const option = label => [...pack.querySelectorAll('.project-options label')].find(el => el.textContent === label).querySelector('input')
    const options = [...pack.querySelectorAll('.project-options label')]
    check(options.length === 4 && options[0].offsetTop === options[1].offsetTop &&
      options[2].offsetTop === options[3].offsetTop, '四项打包内容应对齐')
    const toggle = option('素材')
    check(toggle.checked, '素材应默认勾选')
    win.unsaved = true
    await click(pack, '扫描当前工程')
    check(pack.textContent.includes('Ctrl+S') && !button(pack, '开始打包'), '未保存提示')
    win.unsaved = false
    await click(pack, '扫描当前工程')
    check(pack.textContent.includes('合成 1 · 字体 2 · 外部素材 2'), '扫描数量')
    check(pack.querySelector('.project-field input').value === '片头合成_主工程_打包', '默认名称')
    check(button(pack, '开始打包').disabled, '未选目录')
    await click(pack, '选择输出目录')
    win.dirty = true
    await click(pack, '开始打包')
    check(!calls('package').length && pack.textContent.includes('Ctrl+S') && button(pack, '开始打包').disabled, '工程修改未保存')
    win.dirty = false
    await click(pack, '扫描当前工程')
    win.switched = true
    await click(pack, '开始打包')
    check(!calls('package').length && pack.textContent.includes('已切换'), '切换工程后拒绝旧清单')
    win.switched = false
    await click(pack, '扫描当前工程')
    await click(pack, '开始打包')
    check(calls('package')[0].body.includeFootage && pack.textContent.includes('SampleCloud-Bold') &&
      pack.textContent.includes('缺失素材') && pack.textContent.includes('MB'), '完整打包结果')
    await click(pack, '打开打包目录')
    fits()
    toggle.click()
    await wait(20)
    check(pack.textContent.includes('仅打包工程副本 + 字体 + 清单'), '仅字体开关')
    await click(pack, '选择输出目录')
    await click(pack, '开始打包')
    check(calls('package')[1].body.includeFootage === false && pack.textContent.includes('未打包素材'), '关闭素材')
    await click(pack, '扫描当前工程')
    win.unknown = true
    await click(pack, '开始打包')
    const confirmation = () => pack.querySelector(':scope > .project-check input[type=checkbox]')
    check(pack.querySelector('[role=alert]')?.textContent.includes('无法自动确认工程是否已保存，请确认已按 Ctrl+S 保存最新修改后再打包') &&
      calls('package').length === 2 && button(pack, '开始打包').disabled && !confirmation().checked, '复查时保存状态未知')
    fits()
    confirmation().click()
    await wait(20)
    check(!button(pack, '开始打包').disabled, '确认保存后应可打包')
    await click(pack, '扫描当前工程')
    check(!confirmation().checked && button(pack, '开始打包').disabled, '重新扫描须再次确认')
    confirmation().click()
    await wait(20)
    win.unknown = false
    win.dirty = true
    await click(pack, '开始打包')
    check(calls('package').length === 2 && button(pack, '开始打包').disabled, '确认不能覆盖明确未保存状态')
    win.unknown = true
    win.dirty = false
    await click(pack, '扫描当前工程')
    confirmation().click()
    await wait(20)
    await click(pack, '开始打包')
    check(calls('package').length === 3 && pack.textContent.includes('已打包'), '保存状态未知时显式确认打包')
    win.unknown = false
    await click(pack, '扫描当前工程')
    for (const optionName of ['工程副本', '字体', '清单']) {
      option(optionName).click()
      await wait(20)
    }
    check(button(pack, '开始打包').disabled && pack.textContent.includes('请至少选择一项'), '禁止空包')
    toggle.click()
    await wait(20)
    pack.querySelector('.project-sources').open = true
    pack.querySelectorAll('.project-sources input')[1].click()
    await wait(20)
    await click(pack, '开始打包')
    const onlyFile = calls('package')[3].body
    check(!onlyFile.includeProject && !onlyFile.includeFonts && !onlyFile.includeManifest && !onlyFile.fonts.length &&
      onlyFile.includeFootage && onlyFile.footage.length === 1 && !onlyFile.footage[0].missing && pack.textContent.includes('已打包 · 1 个文件'), '仅一项素材')
    await click(project, '使用当前工程')
    check(calls('inspect')[0].body.path.endsWith('主工程.aep'), '使用当前工程')
    win.ambiguous = true
    await click(preset, '选择 .ffx')
    check(preset.querySelector('select').options.length === 1 && preset.querySelector('select').value === '15',
      '格式 93 发行版不明确时只能降到格式 92')
    win.ambiguous = false
    for (const [card, ext, label, source, feature] of [[project, 'aep', '工程', 25, '3D 模型'], [preset, 'ffx', '预设', 24, 'OCIO']]) {
      await click(card, '选择 .' + ext)
      check(card.textContent.includes('AE 20' + source) && card.textContent.includes(feature), '原版本与风险')
      const select = card.querySelector('select')
      check(+select.value === source - 1 && [...select.options].every(o => +o.value < source), '过滤目标版本')
      select.value = '22'
      select.dispatchEvent(new win.Event('change', { bubbles: true }))
      await wait(20)
      if (ext === 'ffx') await click(card, '另选目录')
      fits()
      await click(card, '生成降级' + label)
      check(card.textContent.includes('_AE2022.' + ext), '降级副本')
      if (ext === 'ffx') check(calls('downgrade')[1].body.outputPath.endsWith('/动效预设/文字淡入_AE2022.ffx'), '自选输出位置')
      await click(card, '打开所在位置')
      fits()
    }
    check(calls('reveal').length === 3 && calls('downgrade').every(c => c.method === 'POST' && c.body.targetVersion === 22),
      '生成与打开位置')
    await click(doc, '表达式')
    await click(doc, '图层')
    check(doc.querySelector('.ae-layer-stack'), '恢复图层页')
  }))
  document.body.dataset.result = 'passed'
}

test('表达式模拟参数联动、伪效果保存复用和显式写入选区', t => {
  const fixture = browserFixture(t)
  buildSync({
    bundle: true, jsx: 'automatic', outfile: path.join(fixture.root, 'panel.js'),
    loader: { '.jpg': 'file', '.webm': 'file' },
    stdin: { resolveDir: path.resolve(__dirname, '../src'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { Tools } from './tools'
      import { PseudoEffectMaker } from './pseudo-effect'
      import { createMockAdapter } from './mock'
      import './styles.css'
      const mock = createMockAdapter()
      window.writes = []
      const host = (method, args) => {
        if (method === 'applyExpression') window.writes.push(args)
        return mock.host(method, args)
      }
      createRoot(document.getElementById('root')).render(
        <div style={{ width: '250px' }}>
          <Tools host={host} request={mock.request} />
          <PseudoEffectMaker host={host} />
        </div>)
    ` },
  })
  exerciseBrowser(fixture, `<!doctype html><meta charset=utf-8><body><link rel="stylesheet" href="panel.css">
    <div id="root"></div><script src="panel.js"></script>
    <script>window.onload = () => (${exerciseExpressions.toString()})().catch(error => document.body.dataset.error = error.stack)</script>`)
})

async function exerciseExpressions() {
  const wait = () => new Promise(resolve => setTimeout(resolve, 40))
  const check = (ok, reason) => { if (!ok) throw new Error(reason) }
  const click = async (node, text) => {
    const b = [...node.querySelectorAll('button')].find(item => item.textContent === text)
    check(b && !b.disabled, '不可用 ' + text)
    b.click()
    await wait()
  }
  const change = async (input, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value)
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    await wait()
  }
  await wait()
  await click(document, '表达式')
  for (const b of document.querySelectorAll('.expr-preset-chip')) {
    b.click()
    await wait()
    check(document.querySelector('.expr-stage'), '缺少预览 ' + b.textContent)
  }
  await click(document, '数字滚动')
  await change(document.querySelector('.expr-transport input'), '1')
  check(document.querySelector('.expr-stage').textContent === '50', '一秒时计数')
  await change(document.querySelectorAll('.ae-tool-fields input')[1], '200')
  check(document.querySelector('.expr-stage').textContent === '100', '计数随参数变化')
  await click(document, '个人代码片段')
  check(!document.querySelector('.expr-stage'), '个人片段不自动预览')
  const maker = document.querySelector('.pseudo-maker')
  const presets = maker.querySelector('select')
  await change(presets, 'new')
  const code = maker.querySelector('textarea')
  const style = getComputedStyle(code)
  check(style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.color !== style.backgroundColor, '表达式编辑器应使用可读的主题底色与文字')
  await change(maker.querySelector('label input'), '平移')
  await change(code, 'value + 35')
  code.setSelectionRange(8, 10)
  await change(maker.querySelector('[aria-label="新控件名称"]'), '距离')
  await click(maker, '插入控件')
  check(code.value === 'value + {{距离}}' && maker.querySelector('.pseudo-control input').value === '35', '插入数值控件')
  await click(maker, '保存预设')
  await change(presets, 'example-1')
  await change(presets, 'saved-平移')
  check(!window.writes.length && maker.scrollWidth <= maker.clientWidth, '写入前不可操作 AE 或横向溢出')
  await click(maker, '读取所选属性')
  await click(maker, '创建并绑定')
  const args = window.writes[0]
  check(window.writes.length === 1 && args.token && args.preset === 'pseudo' && args.effectName === '平移' &&
    args.code === 'value + {{距离}}' && args.controls[0].value === 35 && !args.replace, '伪效果写入')
  document.body.dataset.result = 'passed'
}

test('CEP 覆盖层只读取目标自己的词典，刷新和恢复不改动输入值', t => {
  const fixture = browserFixture(t)
  const overlay = fs.readFileSync(path.join(__dirname, '../../../native/rust/panels/src/panel_overlay.js'), 'utf8')
  const write = (target, words) => overlay.replace('/*DICTIONARY*/{}', () =>
    'JSON.parse(' + JSON.stringify(JSON.stringify([target, words])) + ')')
  fs.writeFileSync(path.join(fixture.root, '.ae-localizer-ui.js'), write('one', { Apply: '应用', Next: '下一项' }))
  fs.writeFileSync(path.join(fixture.root, 'events.js'), `
    const replies = [], listeners = {}
    window.__adobe_cep__ = {
      addEventListener(type, fn) { listeners[type] = fn },
      removeEventListener(type) { delete listeners[type] },
      dispatchEvent(event) { replies.push(JSON.parse(event.data)) }
    }
    let data = ${JSON.stringify(write('two', { Apply: '错误' }))}
    const update = ${JSON.stringify(write('one', { Apply: '执行', Next: '继续' }))}
    window.cep = { fs: {
      ERR_NOT_FOUND: 3,
      readFile(file) { return data && file.endsWith('.ae-localizer-ui.js') ? { err: 0, data } : { err: 3 } }
    } }
  `)
  exerciseBrowser(fixture, `<!doctype html><meta charset=utf-8><body>
    <button title="Next">Apply</button><input value="Apply" placeholder="Next"><pre>Apply</pre>
    <script src="events.js"></script><script src=".ae-localizer-ui.js"></script>
    <script>window.onload = () => (${exerciseOverlay.toString()})().catch(error => document.body.dataset.error = error.stack)</script>`)
})

async function exerciseOverlay() {
  const check = (ok, reason) => { if (!ok) throw new Error(reason) }
  const call = (target, restore = false) => listeners['com.aelocalizer.cep.panel.refresh']({
    data: JSON.stringify({ target, id: 'abc', restore, dict: { Apply: '伪造' } }),
  })
  const button = document.querySelector('button'), input = document.querySelector('input')
  check(button.textContent === '应用' && input.placeholder === '下一项', '初始词典')
  call('other')
  check(!replies.length, '忽略其他面板')
  call('one')
  check(replies[0].ok === false && button.textContent === '应用', '拒绝不匹配的文件')
  data = update
  call('one')
  check(replies[1].ok && button.textContent === '执行' && button.title === '继续' && input.placeholder === '继续', '即时刷新')
  check(input.value === 'Apply' && document.querySelector('pre').textContent === 'Apply', '保留输入和代码')
  const added = document.createElement('div')
  added.textContent = 'Apply'
  document.body.appendChild(added)
  await new Promise(resolve => setTimeout(resolve, 100))
  check(added.textContent === '执行', '动态文字')
  data = null
  call('one', true)
  check(replies[2].ok && button.textContent === 'Apply' && button.title === 'Next' &&
    added.textContent === 'Apply' && input.placeholder === 'Next', '恢复原文')
  document.body.dataset.result = 'passed'
}

test('教程推荐切换同名账号、未读昵称、旧分页晚到及分页账号变化', t => {
  const fixture = browserFixture(t)
  buildSync({
    bundle: true, jsx: 'automatic', outfile: path.join(fixture.root, 'feed.js'),
    loader: { '.jpg': 'file', '.webm': 'file' },
    stdin: { resolveDir: path.resolve(__dirname, '../src'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { Tutorials } from './tutorials'
      window.pending = []
      const adapter = {
        checkTutorialAuth(listener) { window.auth = listener },
        async request(path, method, body) {
          if (path === '/tutorials') return []
          if (path !== '/tutorials/discover') throw new Error(path)
          return new Promise(resolve => window.pending.push({ body, resolve }))
        }
      }
      createRoot(document.getElementById('root')).render(<Tutorials adapter={adapter} ready open={() => {}} />)
    ` },
  })
  exerciseBrowser(fixture, `<!doctype html><meta charset=utf-8><body><div id="root"></div><script src="feed.js"></script>
    <script>window.onload = () => (${exerciseFeed.toString()})().catch(error => document.body.dataset.error = error.stack)</script>`)
})

async function exerciseFeed() {
  const wait = () => new Promise(resolve => setTimeout(resolve, 40))
  const check = (ok, text) => { if (!ok) throw new Error(text) }
  const account = (key, name) => window.auth({ bilibili: true, douyin: false, accountKey: key, bilibiliUser: name ? { name } : null })
  const take = page => {
    const request = window.pending.shift()
    check(request?.body.page === page && request.body.refresh === 0, '分页请求应为 ' + page)
    return (accountKey, title) => request.resolve({ accountKey, hasMore: true, source: 'personal',
      items: [{ id: title, title, url: 'https://www.bilibili.com/video/BV15LCLz8E9i/', vendor: 'bilibili' }] })
  }
  const cards = () => document.querySelector('.tutorial-feed-list')?.textContent || ''
  await wait()
  take(1)('A', '旧推荐')
  await wait()
  account('A', '同名')
  await wait()
  document.querySelector('.tutorial-feed-more').click()
  await wait()
  const late = take(2)
  account('B', '同名')
  await wait()
  check(!cards(), '切换同名账号后立即清空旧列表')
  take(1)('B', '新推荐')
  await wait()
  late('A', '迟到的旧分页')
  await wait()
  check(cards().includes('新推荐') && !cards().includes('旧'), '旧请求不得覆盖新列表')
  account(undefined, null)
  await wait()
  take(1)('C', '未知昵称')
  await wait()
  account(undefined, null)
  await wait()
  check(!cards(), '未读出昵称的会话也必须刷新')
  take(1)('D', '其他账号')
  await wait()
  document.querySelector('.tutorial-feed-more').click()
  await wait()
  take(2)('E', '不可追加')
  await wait()
  check(!cards(), '不同账号的分页不得合并')
  take(1)('E', '最新首页')
  await wait()
  check(cards().includes('最新首页') && !cards().includes('不可追加'), '账号变化后应恢复第一页')
  window.auth({ bilibili: false, douyin: false })
  await wait()
  check(!cards() && window.pending.length === 1, '退出登录时刷新')
  take(1)
  document.body.dataset.result = 'passed'
}
