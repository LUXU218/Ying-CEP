import { errorText } from './ui'
import { loadAppearance } from './appearance'
import { readJsonPreference, writePreference } from './preferences'
import { newPanelOperationId, onPanelEvent, sendPanelEvent } from './panel-events'
import type { LocalRequest } from './localization-controls'
import type { ApiRequest, HostCall } from './types'

export const effectPickerPath = '/localization/effects'
const preferenceKey = 'aelocalizer-cep-quick-effects'
export const dockItems = ['all', 'effects', 'scripts', 'favorites', 'layer', 'plugins'] as const
export type DockItem = typeof dockItems[number]
export type DockLayout = { side: 'left' | 'right'; visible: DockItem[] }
export const defaultDock: DockLayout = { side: 'right', visible: ['effects', 'scripts', 'favorites'] }
export type Preference = { favorites: string[]; recent: string[]; dock?: DockLayout }
export type PickerCommand = { action: 'open' | 'view' | 'add' | 'remove' | 'dismiss' | 'scripts' | 'catalog' | 'runScript'; [key: string]: unknown }
export type WebView = Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & {
  postMessage(data: object | string): void
}

function preference(value: Partial<Preference> | null | undefined): Preference {
  const ids = (list: string[] | undefined, limit: number) => Array.isArray(list)
    ? list.filter(id => typeof id === 'string' && id.length <= 256).slice(0, limit) : []
  const dock = value?.dock
  return {
    favorites: ids(value?.favorites, 1000), recent: ids(value?.recent, 30),
    dock: dock && Array.isArray(dock.visible) ? {
      side: dock.side === 'left' ? 'left' : 'right',
      visible: dockItems.filter(id => dock.visible.includes(id)),
    } : defaultDock,
  }
}

export function loadPreference() {
  return preference(readJsonPreference<Partial<Preference>>(preferenceKey))
}

export function storePreference(value: Preference) {
  writePreference(preferenceKey, JSON.stringify(preference(value)))
}

export function pickerView(): WebView | undefined {
  if (new URLSearchParams(window.location.search).get('quick-effects') !== '1') return
  return (window as Window & { chrome?: { webview?: WebView } }).chrome?.webview
}

export function editingControl(target: EventTarget | null) {
  const element = target as HTMLElement | null
  return Boolean(element?.isContentEditable || element?.closest?.('input, textarea, select, [role="textbox"]'))
}

export function isQuickShortcut(event: KeyboardEvent) {
  return !event.defaultPrevented && !event.isComposing && !event.repeat && event.ctrlKey &&
    !event.shiftKey && !event.altKey && !event.metaKey && (event.code === 'Space' || event.key === ' ') &&
    !editingControl(event.target)
}

interface QuickSelection {
  token: string
  layers: string[]
  instances: { layer: number; index: number; name: string; matchName: string }[]
}
type RegisteredEffect = { match: string; displayName: string; category: string }
type EffectTitle = { match: string; zh: string; selected: boolean; pinYin: string; initials: string }

// 限定在创建浮窗的 CEP 连接中。选区凭据只留在面板与宿主之间，浮窗只传效果 ID 或列表序号。
export function createPanelPicker(host: HostCall, api: ApiRequest): LocalRequest {
  let selection: QuickSelection | undefined
  let registered = new Map<string, RegisteredEffect>()
  let applied: string | undefined
  let titles: EffectTitle[] | undefined

  async function catalog(selected: boolean) {
    if (!titles) {
      const rows = Array.from(registered.values(), ({ match, displayName }) => ({ match, en: displayName }))
      const loaded: EffectTitle[] = []
      for (let i = 0; i < rows.length; i += 500) {
        const batch = await api<EffectTitle[]>('/quick-effects/catalog', 'POST', { effects: rows.slice(i, i + 500) },
          { retryable: true, timeoutMs: 6000 })
        loaded.push(...batch)
      }
      titles = loaded
    }
    return titles.filter(title => !selected || title.selected).map(title => {
      const effect = registered.get(title.match)!
      return { ...title, en: effect.displayName, detail: effect.category }
    })
  }

  async function route(path: string, command: Partial<PickerCommand>) {
    const { action } = command
    if (action === 'dismiss' || action === 'open') {
      const previous = selection
      selection = undefined
      applied = titles = undefined
      registered.clear()
      if (action === 'dismiss') {
        if (previous) await host('quickEffect', { action, token: previous.token }, { timeoutMs: 6000 })
        return {}
      }
      const read = await host<QuickSelection & { effects: RegisteredEffect[] }>('quickEffect',
        { action, deadline: Date.now() + 6000 }, { timeoutMs: 6000 })
      registered = new Map(read.effects.map(row => [row.match, row]))
      selection = read
      return {}
    }
    if (!selection) throw new Error('选区已失效，请重新打开快找。')
    if (path === '/quick-effects/catalog') return catalog(command.selected === true)
    const { token, layers, instances } = selection
    if (action === 'view') {
      const results = instances.map(({ layer, index, name, matchName }, instance) => {
        const en = registered.get(matchName)?.displayName ?? ''
        return { instance, matchName, zh: name, en: en === name ? '' : en, group: layers[layer], detail: '第 ' + index + ' 个效果' }
      })
      return { results, busy: false, error: false, status: '', canApply: layers.length > 0, applied }
    }
    if (action !== 'add' && action !== 'remove') throw new Error('快找操作无效。')
    const { deadline, id, index } = command
    if (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline <= Date.now()) throw new Error('快找请求已过期，未执行。')
    if (!layers.length) throw new Error('请先在 AE 中选择图层。')
    if (action === 'add' && (typeof id !== 'string' || !registered.has(id))) throw new Error('效果已不可用。')
    if (action === 'remove' && (typeof index !== 'number' || !Number.isInteger(index) || !instances[index])) throw new Error('效果实例已变化。')
    const options = { timeoutMs: Math.max(1, deadline - Date.now()) }
    if (action === 'add') {
      const result = await host<{ applied: string; changed: number }>('quickEffect', { action, token, id, deadline }, options)
      if (result.applied !== id || result.changed !== layers.length) throw Object.assign(
        new Error('AE 未确认全部图层，请核对效果控件。'), { outcomeUnknown: true })
      applied = result.applied
    } else {
      const result = await host<QuickSelection>('quickEffect', { action, token, index, deadline }, options)
      if (result.token !== token || result.instances.length !== instances.length - 1) throw Object.assign(
        new Error('未能核对删除结果，请检查效果控件。'), { outcomeUnknown: true })
      selection = result
    }
    return {}
  }
  return <T>(path: string, _method?: 'GET' | 'POST', body?: object) => route(path, body ?? {}) as Promise<T>
}

const pickerVisibility = 'com.aelocalizer.cep.quick-window'
const pickerOutside = 'com.aelocalizer.cep.quick-outside'

// 先连上本机服务的面板持有快找进程。独立面板可能晚于浮窗打开，
// 或没有收到 CEP 广播，此时由同一宿主的本机服务按点击时间核对。
export function followQuickWindow(unannounced?: (pressedAt: number) => void) {
  let active = ''
  function press(event: MouseEvent) {
    if (event.button !== 0) return
    if (active) sendPanelEvent(pickerOutside, { id: active })
    else unannounced?.(Date.now())
  }
  const stop = onPanelEvent<{ id: string; open: boolean }>(pickerVisibility, event => {
    if (event.open) active = event.id
    else if (active === event.id) active = ''
  })
  window.addEventListener('mousedown', press, true)
  return () => { stop(); window.removeEventListener('mousedown', press, true) }
}

export function shareQuickWindow(dismiss: () => void) {
  const id = newPanelOperationId()
  const stop = onPanelEvent<{ id: string }>(pickerOutside, event => {
    if (event.id === id) dismiss()
  })
  sendPanelEvent(pickerVisibility, { id, open: true })
  return () => { stop(); sendPanelEvent(pickerVisibility, { id, open: false }) }
}

export function startEffectShortcut(node: { require(path: string): any }, executable: string,
  root: string, profile: string, pid: number, request: LocalRequest, host: HostCall,
  report: (message: string) => void, share?: typeof shareQuickWindow) {
  const child = node.require('child_process').spawn(executable, [String(pid), root, profile], {
    cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stderr?.on('data', (data: unknown) => console.warn('AeLocalizer quick effects', String(data)))
  const lines = node.require('readline').createInterface({ input: child.stdout, crlfDelay: Infinity })
  let closed = false, opened = false, activeSession = 0, openedAt = 0
  let stopSharing: (() => void) | undefined
  let previous = Promise.resolve()
  let write: { id: string; session: number; sent: boolean } | undefined
  let pending: { promise: Promise<void>; resolve(): void; reject(error: Error): void; timer: number } | undefined

  function complete(message?: string) {
    if (!pending) return message ? report(message) : undefined
    window.clearTimeout(pending.timer)
    if (message !== undefined) pending.reject(new Error(message))
    else pending.resolve()
    pending = undefined
  }
  function stop(message?: string) {
    if (closed) return
    stopSharing?.()
    window.removeEventListener?.('mousedown', outsidePress, true)
    closed = true
    opened = false
    if (message !== undefined || pending) complete(message ?? '快找进程已停止。')
    lines.close()
    if (child.stdin.writable) child.stdin.end()
    const running = () => child.exitCode === null && child.signalCode === null
    if (running()) window.setTimeout(() => { if (running()) child.kill() }, 2000)
  }
  function send(type: string, body?: object) {
    if (closed) return
    if (!child.stdin.writable) return stop('快找进程的通信管道已断开。')
    const line = JSON.stringify({ type, session: activeSession, ...body })
    // 每个 UTF-16 码元最多占 3 个 UTF-8 字节，小消息无需再编码一遍。
    const maxBytes = 1024 * 1024
    if (line.length * 3 > maxBytes && new TextEncoder().encode(line).length > maxBytes) {
      throw new Error('快找结果超过 1 MiB，无法传送。')
    }
    child.stdin.write(line + '\n')
  }

  function dismiss() {
    if (opened && !pending && !write) send('dismiss')
  }
  function outsidePress(event: MouseEvent) {
    if (event.button === 0) dismiss()
  }
  function enqueue(session: number, id: string, command: PickerCommand, deadline: number) {
    const action = command?.action
    const writing = action === 'add' || action === 'remove' || action === 'runScript'
    if (!writing && !['open', 'view', 'scripts', 'catalog'].includes(action)) return
    const reply = (body: object) => send('reply', { id, ...body })
    if (writing && write) {
      if (write.session !== session || write.id !== id) reply({ error: '上一次操作结果待确认，请核对 AE 后重试。' })
      return
    }
    const ticket = writing ? { id, session, sent: false } : undefined
    if (ticket) write = ticket
    const current = () => opened && session === activeSession && (!ticket || ticket === write)
    function checkDeadline() {
      if (!current() || !Number.isSafeInteger(deadline) || Date.now() >= deadline) {
        throw new Error('快找请求已取消或过期，未执行。')
      }
    }
    async function run() {
      if (action === 'scripts') return request('/quick-effects/scripts')
      if (action === 'catalog') return request('/quick-effects/catalog', 'POST', { selected: command.selected })
      if (!ticket) return request(effectPickerPath, 'POST', command)
      checkDeadline()
      if (action !== 'runScript') {
        ticket.sent = true
        return request(effectPickerPath, 'POST', { ...command, deadline })
      }
      const scriptId = command.id as string
      const script = await request<{ path: string; menuUnique: boolean }>('/quick-effects/resolve-script', 'POST', { id: scriptId })
      checkDeadline()
      ticket.sent = true
      const result = await host<{ fallbackReason?: string }>('runScript', { path: script.path, menuUnique: script.menuUnique === true })
      if (current()) {
        if (result.fallbackReason) report(result.fallbackReason)
        const saved = loadPreference()
        storePreference({ ...saved, recent: [scriptId, ...saved.recent.filter(value => value !== scriptId)] })
      }
      return { applied: scriptId }
    }
    async function handle() {
      try {
        if (!current()) return
        const result = await run()
        if (current()) reply({ result })
      } catch (error) {
        if (current()) reply({ error: errorText(error), outcomeUnknown: !!(error as { outcomeUnknown?: boolean })?.outcomeUnknown })
        else if (ticket?.sent) console.warn('已关闭的快找请求失败', error)
      } finally {
        if (write === ticket) write = undefined
      }
    }
    // 脚本扫描和执行与效果选择器互相独立，效果请求仍需串行处理。
    if (action === 'scripts' || action === 'runScript') void handle()
    else previous = previous.then(handle)
  }

  lines.on('line', (line: string) => {
    if (closed) return
    if (line.length > 320000) return console.warn('AeLocalizer quick effects message exceeds the size limit')
    let data
    try { data = JSON.parse(line) }
    catch { return console.warn('Invalid JSON from AeLocalizer quick effects') }
    if (typeof data?.type !== 'string') return console.warn('Invalid AeLocalizer quick effects message')
    const { type, session, id } = data
    if (!Number.isSafeInteger(session) || session < activeSession) return
    if (type === 'failure') return stop(data.reason)
    if (type === 'warning') return report(data.reason)
    if (!session) return
    if (type === 'activationFailed') {
      if (!opened && session === activeSession) return
      activeSession = session
      return complete('快找未获得前台焦点，已收起。请返回 AE 再次打开快找。')
    }
    if (type === 'opened') {
      if (session <= activeSession) return
      stopSharing?.()
      opened = true
      activeSession = session
      openedAt = Date.now()
      stopSharing = share?.(dismiss)
      window.addEventListener?.('mousedown', outsidePress, true)
      const { panelStyle, plainTone, theme, colorMode } = loadAppearance()
      send('open', { preference: loadPreference(), panelStyle, plainTone, theme: panelStyle === 'plain' ? 'graphite' : theme, colorMode })
      return complete()
    }
    if (!opened || session !== activeSession) return
    if (type === 'focused') {
      send('focus')
      complete()
    } else if (type === 'closed') {
      stopSharing?.()
      stopSharing = undefined
      window.removeEventListener?.('mousedown', outsidePress, true)
      opened = false
      if (!write?.sent) write = undefined
      send('close')
      previous = previous.then(async () => {
        if (opened || session !== activeSession) return
        await request(effectPickerPath, 'POST', { action: 'dismiss' })
          .catch(error => console.warn('Cannot dismiss AeLocalizer quick effects', error))
      })
    } else if (type === 'cancel' && write && write.session === session && write.id === id && !write.sent) {
      write = undefined
      send('reply', { id, error: '请求超时，未执行。' })
    } else if (type === 'preference') storePreference(data.preference)
    else if (type === 'request' && typeof id === 'string') enqueue(session, id, data.command, data.deadline)
  })
  child.on('error', (reason: Error) => stop('无法启动快找：' + reason.message))
  child.on('exit', (code: number | null) => stop('快找进程已退出，退出码 ' + code + '。请重新打开快找。'))
  child.stdin.on('error', (error: Error) => stop('快找通信中断：' + error.message))
  return {
    get closed() { return closed },
    outside(pressedAt: number) {
      if (Number.isSafeInteger(pressedAt) && pressedAt > openedAt && pressedAt <= Date.now()) dismiss()
    },
    editing(active: boolean) { send(active ? 'editing' : 'idle') },
    summon() {
      if (closed) return Promise.reject(new Error('快找进程已退出。'))
      if (pending) return pending.promise
      let resolve!: () => void, reject!: (error: Error) => void
      const promise = new Promise<void>((ok, no) => { resolve = ok; reject = no })
      pending = { promise, resolve, reject, timer: window.setTimeout(() => stop('快找页面启动超时，请检查 WebView2 和扩展文件。'), 12000) }
      send('summon')
      return promise
    },
    stop: () => stop(),
  }
}
