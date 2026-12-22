'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test, mock } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const read = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8')
function compile(fileName, source = read(fileName)) {
  return ts.transpileModule(source, { fileName, compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText
}
const tutorials = compile('tutorials.tsx')

function panelSession() {
  const source = read('adapter.ts')
  const part = source.slice(source.indexOf('function startTutorialBrowser('), source.indexOf('export const adapter ='))
  const exports = {}
  vm.runInNewContext(compile('adapter.ts', part + '\nexports.start = startTutorialBrowser'), {
    exports, console, window: { setTimeout: mock.fn() },
  })
  const { PassThrough } = require('node:stream')
  const child = new (require('node:events').EventEmitter)()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  const spawn = mock.fn(() => child)
  const modules = { fs: { mkdirSync: mock.fn() }, path, readline: require('node:readline'), child_process: { spawn } }
  const events = []
  const session = exports.start({ require: name => modules[name] }, 'AeLocalizerTutorialBrowser.exe', 'workspace',
    event => events.push(JSON.parse(JSON.stringify(event))), undefined, 314)
  return { child, events, session, spawn }
}

test('抖音在 AE 进程下启动独立站点目录，不能切到悬浮、外部登录或下载', () => {
  const { child, events, session, spawn } = panelSession()
  assert.equal(spawn.mock.calls.length, 1)
  const [exe, args, options] = spawn.mock.calls[0].arguments
  assert.equal(exe, 'AeLocalizerTutorialBrowser.exe')
  assert.deepEqual(Array.from(args), [path.join('workspace','douyin-panel','profile'),
    path.join('workspace','douyin-panel','downloads'), '--douyin-panel', '314'])
  assert.deepEqual(Array.from(options.stdio), ['pipe', 'pipe', 'ignore'])
  assert.equal(options.windowsHide, true)
  child.stdout.write('{"type":"rea')
  child.stdout.write('dy"}\r\n')
  assert.deepEqual(events, [{ type: 'ready' }])
  for (const command of ['float-login\thttps://www.douyin.com/', 'float-local', 'check-auth',
    'allow-download', 'open\tbilibili', 'rect\t1\nfloat']) assert.throws(() => session.send(command))
  session.send('open\tdouyin')
  session.send('hide')
  session.close()
  session.close()
  assert.equal(child.stdin.writableEnded, true)
  assert.equal(child.stdin.read().toString(), 'open\tdouyin\nhide\nclose\n')
  child.emit('exit', 0)
  assert.deepEqual(events, [{ type: 'ready' }])
})

test('关闭后忽略迟到事件，报告原始面板错误且不重复，拒收账号与元数据事件', () => {
  const cancelled = panelSession()
  cancelled.session.close()
  cancelled.child.stdout.write('{"type":"ready"}\n')
  cancelled.child.emit('exit', 0)
  assert.deepEqual(cancelled.events, [])
  const failed = panelSession()
  failed.child.stdout.write('{"type":"error","message":"未找到 AE 面板"}\n')
  failed.child.emit('exit', 1)
  assert.deepEqual(failed.events, [{ type: 'error', message: '未找到 AE 面板' }])
  for (const type of ['metadata', 'auth-state', 'float-closed', 'download']) {
    const invalid = panelSession()
    invalid.child.stdout.write(JSON.stringify({ type }) + '\n')
    assert.deepEqual(invalid.events, [{ type: 'error', message: '抖音面板组件版本不匹配，请更新映。' }])
    invalid.session.close()
  }
})

const bilibili = { id: 'bv', vendor: 'bilibili', progress: 0, title: '教程',
  url: 'https://www.bilibili.com/video/BV1xx411c7mD/', playerUrl: 'https://player.bilibili.com/player.html?bvid=BV1xx411c7mD' }
const local = { id: 'asset', vendor: 'local', localPath: 'clip.mp4', libraryAssetId: 'clip', progress: 0 }
const popOut = '弹出跨 AE 独立置顶悬浮窗'
const settle = () => new Promise(resolve => setImmediate(resolve))

// 分开渲染和提交 effect，保留原生浮窗启动前的 JSX，避免漏掉只存在一帧的媒体节点。
function player(lesson, overrides = {}) {
  const slots = [], pending = []
  let cursor, view
  const slot = create => slots[cursor++] ?? (slots[cursor - 1] = create())
  const hooks = {
    useRef: current => slot(() => ({ current })),
    useState(initial) {
      const state = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [state.value, next => { state.value = typeof next === 'function' ? next(state.value) : next }]
    },
    useEffect(run, deps) {
      const effect = slot(() => ({}))
      if (effect.deps && deps.every((value, i) => Object.is(value, effect.deps[i]))) return
      pending.push(() => {
        effect.cleanup?.()
        effect.deps = deps
        effect.cleanup = run()
      })
    },
  }
  const exports = {}, close = mock.fn(), session = { close: mock.fn(), open: mock.fn() }
  const adapter = { assetUrl: value => value, openFloatingPlayer: mock.fn(() => session), ...overrides }
  const warnings = mock.fn()
  vm.runInNewContext(tutorials, {
    exports, URL, console: { warn: warnings }, window: Object.assign(new EventTarget(), { innerWidth: 400, innerHeight: 600 }),
    document: { documentElement: { dataset: {} } },
    require: name => {
      if (name === './tutorials.css') return {}
      if (name === 'react') return hooks
      if (name === 'react/jsx-runtime') return require(name)
      if (name === './ui') return { IconButton: 'button', Notice: 'notice' }
      throw new Error(name)
    },
  })
  function* nodes(node) {
    if (Array.isArray(node)) { for (const child of node) yield* nodes(child) }
    else if (node?.props) { yield node; yield* nodes(node.props.children) }
  }
  return {
    adapter, close, session, warnings,
    render() {
      cursor = 0
      view = exports.LessonPlayer({ adapter, lesson, close })
      return view
    },
    commit() { for (const run of pending.splice(0)) run() },
    media: () => [...nodes(view)].filter(node => ['iframe', 'video'].includes(node.type)).map(node => node.type),
    embedded: () => [...nodes(view)].find(node => node.type === 'iframe')?.props,
    actions: () => [...nodes(view)].filter(node => node.type === 'button').map(node => node.props.label),
    click(label) {
      const button = [...nodes(view)].find(node => node.props.label === label)
      assert.ok(button, label)
      button.props.onClick()
    },
  }
}

test('B 站首帧仅显示原生控制条，启动前也能关闭', () => {
  const p = player(bilibili)
  assert.equal(p.render().props.className, 'lesson-native-bar')
  assert.deepEqual(p.media(), [])
  p.click('关闭悬浮窗')
  assert.equal(p.close.mock.callCount(), 1)
  assert.equal(p.adapter.openFloatingPlayer.mock.callCount(), 0)
})

for (const reason of ['null', 'onError', '切回面板内悬浮窗']) {
  test('B 站在 ' + reason + ' 后才挂载 iframe，重新弹出可重试', () => {
    const p = player(bilibili)
    const launch = p.adapter.openFloatingPlayer
    if (reason === 'null') launch.mock.mockImplementationOnce(() => null)
    p.render()
    assert.deepEqual(p.media(), [])
    p.commit()
    assert.equal(launch.mock.callCount(), 1)
    if (reason !== 'null') {
      p.render()
      assert.deepEqual(p.media(), [])
      p.commit()
      if (reason === 'onError') launch.mock.calls[0].arguments[1].onError('启动失败')
      else {
        p.click(reason)
        assert.equal(p.session.close.mock.callCount(), 1)
      }
    }
    p.render()
    assert.deepEqual(p.media(), ['iframe'])
    p.commit()
    assert.equal(launch.mock.callCount(), 1)
    p.click(popOut)
    p.render()
    assert.deepEqual(p.media(), [])
    p.commit()
    assert.equal(launch.mock.callCount(), 2)
  })
}

test('抖音只在面板内加载官方单条作品，拖入另一条作品不会显示旧画面', async () => {
  const lesson = { id: '1', vendor: 'douyin', progress: 0 }
  const request = mock.fn(async (_path, _verb, { id }) => ({
    status: 'available', playerUrl: 'https://open.douyin.com/player/video?vid=' + id,
  }))
  const openExternal = mock.fn()
  const p = player(lesson, { request, openExternal })
  for (const id of ['1', '2']) {
    lesson.id = id
    assert.match(p.render().props.className, /lesson-float-window/)
    assert.deepEqual(p.media(), [])
    p.commit()
    assert.equal(p.adapter.openFloatingPlayer.mock.callCount(), 0)
    await settle()
    assert.match(p.render().props.className, /lesson-float-window/)
    assert.deepEqual(p.media(), ['iframe'])
    assert.equal(p.embedded().src, 'https://open.douyin.com/player/video?vid=' + id + '&autoplay=0')
    assert.equal(p.embedded()['disable-nodejs'], 'true')
    assert.doesNotMatch(p.embedded().sandbox, /allow-popups|allow-top-navigation/)
    assert.equal(p.actions().includes(popOut), false)
    p.commit()
    assert.equal(p.adapter.openFloatingPlayer.mock.callCount(), 0)
    assert.equal(openExternal.mock.callCount(), 0)
  }
})

test('抖音原站、非公开作品和接口失败均留在面板，不触发外跳或登录', async () => {
  for (const result of [{ status: 'available', playerUrl: 'https://www.douyin.com/' },
    { status: 'not_public' }, { status: 'unavailable' }]) {
    const openExternal = mock.fn()
    const p = player({ id: 'dy', vendor: 'douyin', progress: 0 }, { request: async () => result, openExternal })
    p.render()
    p.commit()
    await settle()
    p.render()
    p.click('展开笔记与进度')
    p.render()
    p.commit()
    assert.deepEqual(p.media(), [])
    assert.equal(p.actions().includes('在原站打开'), false)
    assert.equal(p.adapter.openFloatingPlayer.mock.callCount(), 0)
    assert.equal(openExternal.mock.callCount(), 0)
  }
})

for (const reason of ['接口失败', '缺少地址', '无效地址']) {
  test('本地视频等待地址时不挂载 video，' + reason + '后可回退和重新解析', async () => {
    const url = 'http://127.0.0.1:8888/v1/local-player?id=clip'
    const request = mock.fn(async () => ({ url }))
    request.mock.mockImplementationOnce(async () => {
      if (reason === '接口失败') throw new Error(reason)
      return reason === '缺少地址' ? {} : { url: 'https://example.com/' }
    })
    const p = player(local, { request })
    assert.equal(p.render(), null)
    p.commit()
    assert.equal(request.mock.calls[0].arguments[0], '/library/float-player-url')
    assert.equal(p.render(), null)
    p.commit()
    await settle()
    p.render()
    assert.deepEqual(p.media(), ['video'])
    assert.equal(p.warnings.mock.callCount(), 1)
    assert.equal(p.adapter.openFloatingPlayer.mock.callCount(), 0)
    p.commit()
    p.click(popOut)
    assert.equal(p.render(), null)
    p.commit()
    assert.equal(request.mock.callCount(), 2)
    await settle()
    assert.equal(p.render(), null)
    p.commit()
    assert.equal(p.adapter.openFloatingPlayer.mock.calls[0].arguments[0], url)
    assert.equal(p.render(), null)
  })
}

test('本地地址有效但原生启动失败时回退，重试复用已解析的地址', async () => {
  const request = mock.fn(async () => ({ url: 'http://127.0.0.1:8888/v1/local-player?id=clip' }))
  const p = player(local, { request })
  const launch = p.adapter.openFloatingPlayer
  launch.mock.mockImplementationOnce(() => null)
  assert.equal(p.render(), null)
  p.commit()
  await settle()
  assert.equal(p.render(), null)
  p.commit()
  p.render()
  assert.deepEqual(p.media(), ['video'])
  p.commit()
  p.click(popOut)
  assert.equal(p.render(), null)
  p.commit()
  assert.equal(request.mock.callCount(), 1)
  assert.equal(launch.mock.callCount(), 2)
  launch.mock.calls[1].arguments[1].onError('无法播放')
  p.render()
  assert.deepEqual(p.media(), ['video'])
})

test('原生启动同步报错时，返回的会话不能覆盖失败状态', () => {
  const p = player(bilibili)
  p.adapter.openFloatingPlayer.mock.mockImplementationOnce((url, callbacks) => {
    callbacks.onError('无法启动')
    return p.session
  })
  p.render()
  p.commit()
  p.render()
  assert.deepEqual(p.media(), ['iframe'])
})

test('没有原生浮窗能力时直接使用内嵌播放器', () => {
  for (const [lesson, tag] of [[local, 'video'], [bilibili, 'iframe']]) {
    const p = player(lesson, { openFloatingPlayer: undefined })
    p.render()
    assert.deepEqual(p.media(), [tag])
    p.commit()
  }
})

test('公开包直接使用 CEP 接口打开外部页面和独立面板，并反馈浏览器错误', () => {
  const exports = {}, window = new EventTarget(), calls = []
  window.__adobe_cep__ = {
    getExtensionId: () => 'com.aelocalizer.cep.panel',
    requestOpenExtension: (id, params) => calls.push([id, params]),
  }
  window.cep = { util: { openURLInDefaultBrowser(url) { calls.push(url); return 0 } } }
  vm.runInNewContext(compile('adapter.ts'), { exports, window, AbortController, require: () => ({}) })
  assert.equal(exports.adapter.extensionId, 'com.aelocalizer.cep.panel')
  exports.adapter.openExternal('https://example.org/')
  exports.adapter.openPanel('curve')
  assert.deepEqual(calls, ['https://example.org/', ['com.aelocalizer.cep.curve', '']])
  window.cep.util.openURLInDefaultBrowser = () => 1
  assert.throws(() => exports.adapter.openExternal('https://example.org/'), /系统浏览器/)
})

test('closePanel 对 CSInterface 和 CEP 备用接口都只关闭一次，阻止同步重入', () => {
  const code = compile('adapter.ts')
  for (const hasBridge of [true, false]) {
    const exports = {}, window = new EventTarget()
    const calls = []
    const close = source => {
      calls.push(source)
      if (calls.length === 1) exports.adapter.closePanel()
    }
    window.__adobe_cep__ = { closeExtension: () => close('cep') }
    window.CSInterface = hasBridge ? class { closeExtension() { close('bridge') } } : class {}
    vm.runInNewContext(code, { exports, window, AbortController, require: () => ({}) })
    exports.adapter.closePanel()
    exports.adapter.closePanel()
    assert.deepEqual(calls, [hasBridge ? 'bridge' : 'cep'])
  }
})

const main = ts.createSourceFile('main.tsx', read('main.tsx'), ts.ScriptTarget.ES2022)
const app = main.statements.find(node => ts.isFunctionDeclaration(node) && node.name.text === 'App')
const restore = app.body.statements.find(node => ts.isFunctionDeclaration(node) && node.name.text === 'restorePanel')
const cleanup = app.body.statements.find(node => ts.isExpressionStatement(node) && node.getText(main).includes('clearTimeout(panelCloseTimer.current)'))
function panel(flush) {
  const calls = [], timers = new Map()
  let unmount
  const restorePanel = vm.runInNewContext(compile('restore.ts', restore.getText(main) + '\n' + cleanup.getText(main)) + '\nrestorePanel', {
    lockedPage: 'tutorials', closeInProgress: { current: false }, appRef: { current: {} },
    toastTimer: { current: null }, panelCloseTimer: { current: null },
    useEffect: run => { unmount = run() },
    pushSharedUiState() {}, flushSharedUiState: flush, setLesson: value => calls.push(value),
    errorText: String, showToast: () => calls.push('error'),
    adapter: { openPanel: target => calls.push(target), closePanel: () => calls.push('close') },
    window: { setTimeout(fn, delay) { timers.set(fn, delay); return fn }, clearTimeout: id => timers.delete(id) },
  })
  return { calls, timers, unmount, restore: () => restorePanel('tutorials', true) }
}

test('归位先卸载课程并保存，打开主面板后另一个宏任务才关闭，连点不重入', async () => {
  const flush = mock.fn(async () => true)
  const p = panel(flush)
  const first = p.restore()
  assert.deepEqual(p.calls, [null])
  await Promise.all([first, p.restore()])
  await p.restore()
  assert.deepEqual(p.calls, [null, 'panel'])
  assert.equal(p.timers.size, 1)
  const [[close, delay]] = p.timers
  assert.ok(delay > 0)
  close()
  await p.restore()
  assert.deepEqual(p.calls, [null, 'panel', 'close'])
  assert.equal(flush.mock.callCount(), 1)
})

test('归位保存失败可重试，卸载会取消待执行的关闭', async () => {
  const flush = mock.fn(async () => true)
  flush.mock.mockImplementationOnce(async () => false)
  const p = panel(flush)
  await p.restore()
  assert.deepEqual(p.calls, [null, 'error'])
  assert.equal(p.timers.size, 0)
  await p.restore()
  assert.deepEqual(p.calls, [null, 'error', null, 'panel'])
  assert.equal(p.timers.size, 1)
  p.unmount()
  assert.equal(p.timers.size, 0)
})
