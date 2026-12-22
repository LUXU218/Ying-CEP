import type { Adapter, ApiRequestFailure, ApiRequestOptions, Capabilities, FloatingPlayerCallbacks, FloatingPlayerMode, HostCallOptions, HostSample, Selection, TutorialAccountProfile, TutorialAuthState, TutorialBrowser, TutorialBrowserEvent } from './types'
import { createMockAdapter } from './mock'
import { startLegacyRuntime, extensionDirectory, localFileUrl } from './legacy-runtime'
import { createPanelPicker, effectPickerPath, shareQuickWindow, startEffectShortcut } from './quick-effects-transport'
import { acceptSelection, flushSharedUiState, hostReadStamps, isHostBusyError, MAX_HOST_READ_AGE_MS, monotonicWallTime, nextSampleSequence, sendPanelEvent } from './panel-sync'

interface CepRuntime {
  baseUrl: string
  healthUrl?: string
  token: string
  hostPid?: number
  shared?: boolean
  legacy?: boolean
  close(options?: { deferWhileActive: boolean }): Promise<void> | void
}

interface CepBridge {
  evalScript(script: string, callback: (output: string) => void): void
  getSystemPath(path: string): string
  openURLInDefaultBrowser?(url: string): void
  getExtensionId?(): string
  getExtensionID?(): string
  requestOpenExtension?(extensionId: string, params: string): void
  closeExtension?(): void
}
interface CepWindow extends Window {
  __adobe_cep__?: CepBridge
  cep_node?: { require(path: string): any }
  cep?: { util?: { openURLInDefaultBrowser(url: string): number } }
  CSInterface?: new () => CepBridge
}
interface HostRead {
  sample: HostSample
  result: Promise<unknown>
  reject(error: unknown): void
  waits?: Map<number, Promise<unknown>>
}

const cepWindow = window as CepWindow
const maxHostReadAgeMs = MAX_HOST_READ_AGE_MS ?? 45_000
const finalWrites = new Set(['/workspace/ui-state', '/workspace/timer-checkpoint', '/workspace/timer-control'])
const describe = (error: unknown) => error instanceof Error ? error.message : String(error)
const failure = <T extends object>(message: string, details: T) => Object.assign(new Error(message), details)
const aborted = () => failure('面板正在关闭，已取消本机服务连接。', { code: 'aborted' })
const unconfirmed = (cause: unknown, details: Partial<ApiRequestFailure> = {}) => failure(
  `请求已发送但无法确认是否提交，操作结果待确认，请先核对后再决定是否重试。原始错误：${describe(cause)}` +
  (details.reconnectError === undefined ? '' : `；重连失败：${describe(details.reconnectError)}`),
  { code: 'operation_unconfirmed', outcomeUnknown: true, cause, ...details })

// 收到 HTTP 响应后只处理回执，解码失败不会触发请求重放。
async function readResponse<T>(response: Response, nonIdempotent: boolean): Promise<T> {
  const { status } = response
  let payload, parseError: { cause: unknown } | undefined
  try { payload = await response.json() }
  catch (cause) { parseError = { cause } }
  if (!parseError && response.ok && payload?.ok !== false) {
    if (nonIdempotent && (payload?.ok !== true || !Object.prototype.hasOwnProperty.call(payload, 'data'))) {
      throw unconfirmed(new Error('本机服务回执格式无效。'), { status })
    }
    return payload?.ok === true ? payload.data : payload
  }
  const header = response.headers?.get('X-AeLoc-Committed')
  const committed: ApiRequestFailure['committed'] =
    payload?.committed === 'partial' || header === 'partial' ? 'partial' :
    payload?.committed === false || header === 'false' ? false :
    payload?.committed === 'unknown' || header === 'unknown' ? 'unknown' : undefined
  const fallback = '本机服务请求失败（' + status + '）'
  if (parseError) {
    const { cause } = parseError
    if (nonIdempotent && committed !== false) throw unconfirmed(cause, { status, committed })
    if (response.ok && committed !== false) throw cause
    throw failure(fallback, { status, cause, committed })
  }
  const details = { status, committed, data: payload?.data }
  const error = failure(payload?.error?.message || fallback, { code: payload?.error?.code, ...details })
  throw nonIdempotent && committed !== false ? unconfirmed(error, details) : error
}

function deadline(ms: number, closing?: AbortSignal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = window.setTimeout(abort, ms)
  closing?.addEventListener('abort', abort, { once: true })
  return { signal: controller.signal, clear() {
    window.clearTimeout(timer)
    closing?.removeEventListener('abort', abort)
  } }
}

function createCepAdapter(): Adapter {
  const cep = cepWindow.__adobe_cep__!
  const bridge = cepWindow.CSInterface ? new cepWindow.CSInterface() : cep
  let runtimePromise: Promise<CepRuntime> | undefined
  let runtime: CepRuntime | undefined
  let lastHost: Selection['host'] | undefined
  let nativeDrag: Adapter['startNativeDrag']
  let launchTutorial: Adapter['openTutorialBrowser']
  let launchFloatingPlayer: Adapter['openFloatingPlayer']
  let requestTutorialAuth: Adapter['checkTutorialAuth']
  let browser: TutorialBrowser | null = null, floatingBrowser: TutorialBrowser | null = null
  let floating: { callbacks?: FloatingPlayerCallbacks } | undefined
  const authListeners = new Set<(state: TutorialAuthState) => void>()
  let lastAuthState: TutorialAuthState | null = null
  let effectShortcut: { token: string; handle: ReturnType<typeof startEffectShortcut> } | undefined
  let launchEffectShortcut: ((instance: CepRuntime) => ReturnType<typeof startEffectShortcut>) | undefined
  const shortcutErrors = new Set<(message: string) => void>()
  function reportShortcutError(message: string) {
    console.error('AeLocalizer quick effects', message)
    if (!closing) for (const listener of shortcutErrors) listener(message)
  }
  function ownedShortcut() {
    if (!runtime || runtime.shared || !launchEffectShortcut || closing) throw new Error('快找主会话已关闭，请重新连接。')
    if (!effectShortcut || effectShortcut.handle.closed) {
      effectShortcut = { token: runtime.token, handle: launchEffectShortcut(runtime) }
    }
    return effectShortcut.handle
  }
  let recovery: { instance: CepRuntime; promise: Promise<CepRuntime | undefined> } | undefined
  const startupAbort = new AbortController()
  const pendingReads = new Map(['selection', 'toolSelection', 'projectIdentity'].map(method => [method, new Map<string, HostRead>()]))
  let lateIdentityFailure: { error: unknown } | undefined
  let closing = false, panelCloseRequested = false
  function close(instance: CepRuntime) {
    void Promise.resolve().then(() => instance.close({ deferWhileActive: true })).catch(error => console.error('AeLocalizer service close failed', error))
  }
  function retireEffectShortcut() {
    const shortcut = effectShortcut
    effectShortcut = undefined
    try { shortcut?.handle.stop() } catch (error) { console.error('AeLocalizer quick effects', error) }
  }
  function closeTutorialBrowsers() {
    floating = undefined
    browser?.close()
    browser = null
    floatingBrowser?.close()
    floatingBrowser = null
  }
  window.addEventListener('pagehide', () => {
    closing = true
    const finalFlush = flushSharedUiState(true).catch(error => console.warn('Cannot flush panel settings before close', error))
    startupAbort.abort()
    retireEffectShortcut()
    closeTutorialBrowsers()
    if (!runtime) return
    const instance = runtime
    // 为关闭前的检查点和 keepalive 请求留出有限等待时间。
    let timer = 0
    const timeout = new Promise<void>(resolve => { timer = window.setTimeout(resolve, 4500) })
    void Promise.race([finalFlush, timeout]).finally(() => { window.clearTimeout(timer); close(instance) })
  }, { once: true })

  function evaluate(input: string, reads?: Map<string, HostRead>): HostRead {
    let resolve!: (value: unknown) => void, reject!: (error: unknown) => void
    const result = new Promise<unknown>((ok, fail) => { resolve = ok; reject = fail })
    const sample = Object.freeze({ seq: nextSampleSequence(), capturedAt: monotonicWallTime() })
    const call = { sample, result, reject }
    if (reads) {
      hostReadStamps?.set(result, sample)
      reads.set(input, call)
    }
    // 参数作为单个字符串传入 ExtendScript，复用中的读取无需再次转义。
    const quoted = JSON.stringify(input).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
    try {
      bridge.evalScript('$._aelocCep.dispatch(' + quoted + ')', output => {
        if (reads && reads.get(input) !== call) return
        reads?.delete(input)
        try {
          const response = JSON.parse(output)
          if (!response.ok) throw failure(response.error.message, { code: response.error.code })
          resolve(response.data)
        } catch (error) { reject(error instanceof SyntaxError ? new Error('AE 脚本未加载或无法执行。') : error) }
      })
    } catch (error) { reads?.delete(input); reject(error) }
    return call
  }

  function timedHostCall({ result, sample }: HostRead, method: string, read: boolean, timeout: number) {
    // 超时只结束本次等待，手动刷新仍可复用原读取。
    return new Promise<unknown>((resolve, reject) => {
      let expired = false
      const timer = window.setTimeout(() => {
        expired = true
        reject(read
          ? failure('AE 暂未响应，将自动重试同步。', { code: 'host_read_timeout', result, capturedAt: sample.capturedAt })
          : failure('AE 操作超时，结果尚未确认，请先核对后再重试。', { code: 'host_write_timeout', outcomeUnknown: true }))
      }, timeout)
      void result.then(resolve, error => {
        if (expired && method === 'projectIdentity' && !isHostBusyError(error)) lateIdentityFailure = { error }
        reject(error)
      }).finally(() => window.clearTimeout(timer))
    })
  }

  function dispatch<T>(method: string, args: object = {}, options?: HostCallOptions): Promise<T> {
    const input = JSON.stringify({ method, args }), timeout = options?.timeoutMs
    const reads = pendingReads.get(method)
    if (reads?.size) {
      const now = monotonicWallTime()
      for (const [key, pending] of reads) {
        const { capturedAt } = pending.sample
        if (now - capturedAt < maxHostReadAgeMs) continue
        reads.delete(key)
        pending.reject(failure('AE 同步未返回，请重新读取。', { code: 'host_read_timeout', capturedAt }))
      }
      if (timeout !== undefined && reads.size && !reads.has(input)) {
        return Promise.reject(failure('AE 仍在处理上一次同步。', { code: 'host_read_pending' }))
      }
    }
    const call = reads?.get(input) ?? evaluate(input, reads)
    options?.onSample?.(call.sample)
    if (timeout === undefined) return call.result as Promise<T>
    if (!reads) return timedHostCall(call, method, false, timeout) as Promise<T>
    const waits = call.waits ??= new Map()
    if (!waits.has(timeout)) waits.set(timeout, timedHostCall(call, method, true, timeout))
    return waits.get(timeout) as Promise<T>
  }

  function host<T>(method: string, args?: object, options?: HostCallOptions): Promise<T> {
    if (method === 'capturePresetFrame') {
      return dispatch<{ path: string; pending?: boolean; warnings?: string[] }>(method, { ...args, waitInPanel: true }, options)
        .then(async result => {
          if (!result.pending) return result as T
          const frame = await api<{ path: string }>('/workspace/preset-frame', 'POST', { rawPath: result.path }, { retryable: true })
          return (result.warnings?.length ? { ...frame, warnings: result.warnings } : frame) as T
        })
    }
    if (method !== 'projectIdentity' || !options?.onSample || options.timeoutMs === undefined) return dispatch<T>(method, args, options)
    // AE 忙时不提交采样时间，计时器可跳过该区间并继续处理暂停和重置。
    if (lateIdentityFailure) {
      const { error } = lateIdentityFailure
      lateIdentityFailure = undefined
      return Promise.reject(error)
    }
    let stamp: HostSample
    return dispatch<T>(method, args, { timeoutMs: options.timeoutMs, onSample: sample => { stamp = sample } }).then(value => {
      options.onSample?.(stamp)
      return value
    }, error => {
      if (!isHostBusyError(error)) throw error
      return undefined as T
    })
  }

  function adopt(instance: CepRuntime) {
    if (closing) {
      close(instance)
      throw aborted()
    }
    const previous = runtime
    // 重连到同一服务时保留原句柄，注销多余租约，避免它持续续期阻止服务退出。
    if (previous?.token === instance.token) {
      if (instance !== previous && (instance.shared || instance.legacy)) close(instance)
      instance = previous
    }
    runtime = instance
    if (instance.shared || effectShortcut?.token !== instance.token) retireEffectShortcut()
    if (previous && previous !== instance) close(previous)
    if (!instance.shared) {
      try { ownedShortcut() }
      catch (error) { reportShortcutError((error as Error).message) }
    }
    return instance
  }

  function startRuntime() {
    if (closing) throw aborted()
    if (!lastHost) throw new Error('请先连接本机服务。')
    return start(lastHost).then(adopt).catch(error => { retireEffectShortcut(); throw error })
  }

  async function disconnected(instance: CepRuntime) {
    for (let attempt = 0; attempt < 2 && !closing; attempt++) {
      const probe = deadline(1500, startupAbort.signal)
      try {
        const response = await fetch(instance.healthUrl ?? instance.baseUrl + '/health', {
          headers: { Authorization: 'Bearer ' + instance.token }, signal: probe.signal, redirect: 'error',
        })
        // 服务忙或响应体无法读取也能证明连接存在。
        if (!response.ok) return false
        const payload = await response.json().catch(error => { console.warn('Invalid service health response', error) })
        return payload?.ok === true && payload.data?.version === 1 && payload.data?.draining === true
      } catch (error) {
        if (!closing) console.warn('Local service health probe failed', describe(error))
      } finally { probe.clear() }
    }
    return !closing
  }

  function reconnect(instance: CepRuntime) {
    if (runtime !== instance) return Promise.resolve(runtime)
    if (recovery?.instance === instance) return recovery.promise
    const promise = disconnected(instance).then(async lost => {
      if (!lost) return
      const replacement = await startRuntime()
      runtimePromise = Promise.resolve(replacement)
      return replacement
    }).finally(() => { if (recovery?.promise === promise) recovery = undefined })
    recovery = { instance, promise }
    return promise
  }

  async function recover(instance: CepRuntime, cause: unknown, nonIdempotent: boolean, signal?: AbortSignal) {
    const name = (cause as Error)?.name
    if (closing || signal?.aborted || (name !== 'TypeError' && name !== 'NetworkError')) {
      throw nonIdempotent ? unconfirmed(cause) : cause
    }
    let replacement: CepRuntime | undefined
    try { replacement = await reconnect(instance) }
    catch (reconnectError) {
      if (nonIdempotent) throw unconfirmed(cause, { reconnectError })
      throw failure('本机服务请求失败：' + describe(cause) + '；重连失败：' + describe(reconnectError),
        { code: 'reconnect_failed', cause, reconnectError })
    }
    if (nonIdempotent) throw unconfirmed(cause)
    if (!replacement || closing || signal?.aborted) throw cause
    return replacement
  }

  async function api<T>(path: string, method = 'GET', body?: object, options?: ApiRequestOptions): Promise<T> {
    const finalLedger = method === 'POST' && finalWrites.has(path)
    if (closing && (!finalLedger || !runtime)) throw aborted()
    const timeout = options?.timeoutMs === undefined ? undefined : deadline(options.timeoutMs)
    const signal = timeout?.signal
    try {
      const instance = await (runtimePromise ??= startRuntime().catch(error => { runtimePromise = undefined; throw error }))
      if (closing && !finalLedger) throw aborted()
      if (signal?.aborted) throw signal.reason
      const nonIdempotent = method !== 'GET' && !options?.retryable
      const encoded = body && JSON.stringify(body)
      // 每个 UTF-16 码元最多占三个 UTF-8 字节，短请求不需要再编码一次。
      const keepalive = finalLedger && !!encoded && (encoded.length < 16000 ||
        (encoded.length < 48000 && new TextEncoder().encode(encoded).length < 48000))
      const send = (target: CepRuntime) => fetch(target.baseUrl.replace(/\/$/, '') + path, {
        method, redirect: 'error', body: encoded, signal, keepalive,
        headers: { Authorization: 'Bearer ' + target.token, 'Content-Type': 'application/json' },
      })
      let response: Response
      try { response = await send(instance) }
      catch (cause) { response = await send(await recover(instance, cause, nonIdempotent, signal)) }
      const data = await readResponse<T>(response, nonIdempotent)
      if (path === '/storage/clear-cache' || path === '/storage/clear-old-renders') {
        const event = 'com.aelocalizer.cep.cache-cleared'
        window.dispatchEvent(new Event(event))
        sendPanelEvent(event, {})
      }
      return data
    } catch (cause) {
      const error = cause as ApiRequestFailure
      if (signal?.aborted && !error?.outcomeUnknown && error?.status === undefined) {
        throw failure('本机服务响应超时。', { code: 'read_timeout', cause })
      }
      throw cause
    } finally { timeout?.clear() }
  }

  async function start(host: Selection['host']): Promise<CepRuntime> {
    const node = cepWindow.cep_node
    if (!node) throw new Error('CEP 未启用 Node.js。')
    const path = node.require('path')
    const extensionRoot = extensionDirectory(bridge.getSystemPath('extension'))
    const dragExecutable = path.join(extensionRoot, 'runtime', 'drag', 'AeLocalizerDragFile.exe')
    const process = node.require('process')
    const fs = node.require('fs')
    if (process.platform === 'win32' && fs.existsSync(dragExecutable)) {
      const { spawn } = node.require('child_process')
      nativeDrag = (assetPath) => new Promise<void>((resolve, reject) => {
        const child = spawn(dragExecutable, ['--drag', assetPath], { windowsHide: true, stdio: 'ignore' })
        child.once('error', reject)
        child.once('exit', (code: number | null) => {
          if (code === 0 || code === 5) resolve()
          else reject(new Error('Windows 文件拖放未完成。'))
        })
      })
    }
    const browserExecutable = path.join(extensionRoot, 'runtime', 'tutorial-browser', 'AeLocalizerTutorialBrowser.exe')
    let workspaceRoot: string | undefined
    const resolvedWorkspaceRoot = (): string => {
      if (workspaceRoot) return workspaceRoot
      let installPaths
      try {
        installPaths = node.require(path.join(extensionRoot, 'local', 'install-paths.cjs'))
      } catch (error) {
        if ((error as { code?: string })?.code !== 'MODULE_NOT_FOUND') throw error
        console.warn('AeLocalizer install path resolver is unavailable. Using the default workspace.')
      }
      return workspaceRoot = installPaths
        ? installPaths.resolveWorkspaceRoot({ cepRoot: extensionRoot })
        : process.env.AELOC_CEP_WORKSPACE_ROOT ||
          path.join(process.env.LOCALAPPDATA || node.require('os').homedir(), 'AeLocalizer-CEP', 'workspace')
    }
    if (process.platform === 'win32' && fs.existsSync(browserExecutable)) {
      const workspace = resolvedWorkspaceRoot()
      launchTutorial = (update) => {
        if (closing) return null
        if (!runtime?.hostPid) throw new Error('未连接到 AE，请重新连接面板。')
        browser?.close()
        browser = startTutorialBrowser(node, browserExecutable, workspace, update, undefined, runtime.hostPid)
        return browser
      }
      const profile = (user?: TutorialAccountProfile | null) => user?.name ? { name: user.name, avatar: user.avatar || undefined } : null
      function onPlayerEvent(event: TutorialBrowserEvent) {
        const callbacks = floating?.callbacks
        if (event.type === 'auth-state') {
          const auth: TutorialAuthState = {
            bilibili: Boolean(event.bilibili), douyin: Boolean(event.douyin),
            bilibiliUser: profile(event.bilibiliUser), douyinUser: profile(event.douyinUser),
          }
          if (typeof event.accountKey === 'string' && event.accountKey) auth.accountKey = event.accountKey
          if (Number.isInteger(event.accountEpoch)) auth.accountEpoch = event.accountEpoch
          lastAuthState = auth
          callbacks?.onAuthState?.(auth)
          for (const listener of authListeners) listener(auth)
        } else if (event.type === 'local-action') {
          const { action, assetId, mode, threshold, seconds, folderName } = event
          callbacks?.onLocalAction?.({ action, assetId, mode, threshold, seconds, folderName })
        } else if (event.type === 'float-closed' && event.reason !== 'command') {
          floating = undefined
          callbacks?.onClose?.()
        } else if (event.type === 'float-error' || event.type === 'error') {
          floating = undefined
          if (event.type === 'float-error') callbacks?.onError?.(event.message || '无法在独立悬浮窗打开此地址。')
          else (callbacks?.onError ?? callbacks?.onClose)?.(event.message)
        }
      }
      const ensureFloatingBrowser = () => {
        if (floatingBrowser) return floatingBrowser
        try {
          const spawned = startTutorialBrowser(node, browserExecutable, workspace, event => {
            if (floatingBrowser && floatingBrowser !== spawned) return
            if (event.type === 'error') floatingBrowser = null
            onPlayerEvent(event)
          }, () => { if (floatingBrowser === spawned) floatingBrowser = null })
          return floatingBrowser = spawned
        } catch (error) {
          console.warn('Cannot open the tutorial player', error)
          return null
        }
      }
      requestTutorialAuth = onAuthState => {
        if (closing) return () => {}
        authListeners.add(onAuthState)
        if (lastAuthState) onAuthState(lastAuthState)
        ensureFloatingBrowser()?.send('check-auth')
        return () => { authListeners.delete(onAuthState) }
      }
      const validUrl = (url: string) => !closing && !!url && !/[\r\n\t]/.test(url)
      const play = (url: string, mode: FloatingPlayerMode) => {
        const target = ensureFloatingBrowser()
        if (!target) return false
        const command = mode === 'login' ? 'float-login' : mode === 'local' ? 'float-local' : 'float'
        target.send(command + '\t' + url)
        return true
      }
      launchFloatingPlayer = (url, callbacks, mode = 'video') => {
        if (!validUrl(url)) return null
        const session = floating = { callbacks }
        if (!play(url, mode)) {
          floating = undefined
          return null
        }
        return {
          open(nextUrl, nextMode = mode) {
            if (floating !== session || !validUrl(nextUrl)) return
            if (!play(nextUrl, nextMode)) {
              floating = undefined
              callbacks?.onError?.('无法重新启动独立悬浮窗。')
            }
          },
          close() {
            if (floating !== session) return
            floating = undefined
            floatingBrowser?.send('float-close')
          },
        }
      }
    }
    const quickEffects = path.join(extensionRoot, 'runtime', 'quick-effects', 'AeLocalizerQuickEffects.exe')
    launchEffectShortcut = instance => {
      if (!instance.hostPid) throw new Error('快找无法识别当前 AE 进程，请重新连接面板。')
      if (!fs.existsSync(quickEffects)) throw new Error('缺少 AeLocalizerQuickEffects.exe，请修复快找运行库。')
      const workspace = resolvedWorkspaceRoot()
      let picker: ReturnType<typeof createPanelPicker> | undefined
      const request: Adapter['request'] = (path, method, body, options) => {
        if (closing || runtime?.token !== instance.token || effectShortcut?.handle !== handle) return Promise.reject(aborted())
        if (path === effectPickerPath || path === '/quick-effects/catalog') {
          picker ??= createPanelPicker(dispatch, api)
          return picker(path, method, body)
        }
        return api(path, method, body, options)
      }
      const handle: ReturnType<typeof startEffectShortcut> = startEffectShortcut(node, quickEffects, extensionRoot,
        path.join(workspace, 'quick-effects', 'profile'), instance.hostPid, request, dispatch, reportShortcutError, shareQuickWindow)
      return handle
    }
    if (closing) throw aborted()
    const actions = {
      summon: () => ownedShortcut().summon(),
      outside: (pressedAt: number) => effectShortcut?.handle.outside(pressedAt),
      editing: (active: boolean) => { effectShortcut?.handle.editing(active) },
      directories: () => dispatch('scriptDirectories', {}, { timeoutMs: 4000 }),
      effectIds: () => dispatch('quickEffectIds', {}, { timeoutMs: 6000 }),
    }
    // 旧版 CEP 只负责启动随包 Node，宿主识别和本地服务模块都交给该进程加载。
    if (Number(process.versions.node.split('.')[0]) < 15) {
      return startLegacyRuntime(node, extensionRoot, host, startupAbort.signal, actions)
    }
    let resolvedHost = host
    if (process.platform === 'win32' && host.appId === 'AEFT' && !host.pid) {
      let scriptsModule
      try { scriptsModule = node.require(path.join(extensionRoot, 'local', 'scripts.cjs')) }
      catch (error) {
        if ((error as { code?: string })?.code !== 'MODULE_NOT_FOUND') throw error
        console.warn('找不到 AE 宿主识别模块，继续使用当前宿主信息', error)
      }
      if (typeof scriptsModule?.resolveCurrentAeHost === 'function') {
        const ae = await scriptsModule.resolveCurrentAeHost().catch((error: unknown) => {
          console.warn('读取 AE 进程信息失败，继续使用当前宿主信息', error)
        })
        if (ae?.pid) resolvedHost = { ...host, pid: ae.pid, created: ae.created || undefined }
      }
    }
    if (closing) throw aborted()
    const local = node.require(path.join(extensionRoot, 'local', 'index.cjs'))
    let mediaClient: {
      resolveDaemonNodeExecutable?: (root: string) => string | null
      connectOrStartMediaDaemon?: (opts: Record<string, unknown>) => Promise<unknown>
    } | undefined
    try { mediaClient = node.require(path.join(extensionRoot, 'local', 'media-client.cjs')) }
    catch (error) {
      if ((error as { code?: string })?.code !== 'MODULE_NOT_FOUND') throw error
      console.warn('未找到独立媒体客户端，改用进程内媒体引擎', error)
    }
    return local.connectOrStart({
      cepRoot: extensionRoot, host: resolvedHost, signal: startupAbort.signal, quickEffects: actions, trackClient: true,
      sampleMenuProject: host.build === '25.5.0.4'
        ? () => dispatch('localizationRevision', {}, { timeoutMs: 180 }) : undefined,
      deferCloseWhileActive: true,
      media: async ({ hostKey, hostPid, runtimeRoot }: { hostKey: string; hostPid?: number; runtimeRoot?: string }) => {
        const nodeExecutable = mediaClient?.resolveDaemonNodeExecutable?.(extensionRoot)
        if (nodeExecutable && mediaClient?.connectOrStartMediaDaemon) {
          try {
            return await mediaClient.connectOrStartMediaDaemon({
              cepRoot: extensionRoot, hostKey, hostPid, runtimeRoot, nodeExecutable, signal: startupAbort.signal,
            })
          } catch (error) {
            if ((error as { code?: string })?.code === 'aborted') throw error
            console.warn('AeLocalizer 独立媒体守护进程启动失败，回退至进程内媒体引擎', (error as Error)?.message || error)
          }
        } else if (mediaClient) {
          console.warn('独立媒体运行库不可用，改用进程内媒体引擎')
        }
        return node.require(path.join(extensionRoot, 'media', 'jobs.cjs')).createMedia({ cepRoot: extensionRoot })
      },
    })
  }

  return {
    mode: 'cep',
    extensionId: bridge.getExtensionID?.() || cep.getExtensionId?.() || 'com.aelocalizer.cep.panel',
    async selection(range, includeParameters, options) {
      const args = { range, includeParameters }
      if (options?.publish === false) return dispatch<Selection>('selection', args, options)
      let stamp!: HostSample
      const snapshot = await dispatch<Selection>('selection', args, { timeoutMs: options?.timeoutMs, onSample(sample) {
        stamp = sample
        options?.onSample?.(sample)
      } })
      acceptSelection({ range, includeParameters: includeParameters === true, snapshot, ...stamp, nextPollAt: 0, priority: -1 })
      return snapshot
    },
    async connect(host) {
      lastHost = host
      const capabilities = await api<Capabilities>('/capabilities')
      if (capabilities.version !== 1) throw new Error('本机服务接口版本不兼容。')
      const pid = runtime?.hostPid ?? host.pid
      return pid ? { ...capabilities, hostKey: String(pid) } : capabilities
    },
    async localization(action) {
      if (!action) return api('/localization/status', 'GET', undefined, { timeoutMs: 7800 })
      let project: { session: string, revision: number } | null = null
      if (lastHost?.build === '25.5.0.4') {
        // Each click needs its own sample. A pending selection poll may predate a layer edit.
        try { project = await dispatch('localizationRevision', {}, { timeoutMs: 180 }) }
        catch (error) { console.warn('读取工程修订号失败，将完整核对菜单', error) }
      }
      return api('/localization/' + action, 'POST', project ? { project } : undefined)
    },
    dictionary: (query) => api('/dictionary?q=' + encodeURIComponent(query)),
    async locateEffect({ layerId, index, matchName, refId, name, parameterPath, parameterMatchName }) {
      if (typeof refId !== 'string' || !refId.trim() || typeof name !== 'string' || !name.trim()) {
        throw failure('效果引用无效，请刷新后重试。', { code: 'stale_selection' })
      }
      return host('locateEffect', { layerId, index, matchName, refId, name, parameterPath, parameterMatchName })
    },
    jobs: cursor => {
      const query = cursor ? '?since=' + cursor.revision + (cursor.instance ? '&delta=' + encodeURIComponent(cursor.instance) : '') : ''
      return api('/jobs' + query, 'GET', undefined, { timeoutMs: 7800 })
    },
    detect: (selection, threshold) => api('/jobs', 'POST', { kind: 'sceneDetection', selection, options: { threshold } }),
    updateJob: (id, action) => api('/jobs/' + encodeURIComponent(id) + '/' + action, 'POST'),
    apply: (selection, results) => host('applySceneCuts', {
      selection,
      results: results.map(({ layerId, cuts }) => ({ layerId, cuts })),
    }),
    assetUrl: (assetPath) => localFileUrl(cepWindow.cep_node!, assetPath),
    get startNativeDrag() { return nativeDrag },
    get openTutorialBrowser() { return launchTutorial },
    get openFloatingPlayer() { return launchFloatingPlayer },
    get checkTutorialAuth() { return requestTutorialAuth },
    subscribeQuickErrors(listener) {
      shortcutErrors.add(listener)
      return () => { shortcutErrors.delete(listener) }
    },
    quickOutside(pressedAt) {
      if (closing || !runtime?.shared) return
      void api('/quick-effects/outside', 'POST', { pressedAt }, { timeoutMs: 1500 })
        .catch(error => console.warn('无法转发独立面板的快找关闭操作', error))
    },
    async summonQuickEffects() {
      try {
        if (closing) return
        if (!lastHost) lastHost = await host<Selection['host']>('hostInfo', {}, { timeoutMs: 4000 })
        // 唤起操作可重放，独立面板重载后可重新选出主会话。
        await api('/quick-effects/summon', 'POST', {}, { retryable: true, timeoutMs: 18000 })
      } catch (error) { reportShortcutError('无法打开快找：' + (error as Error).message) }
    },
    openPanel(view) {
      const target = bridge.requestOpenExtension ? bridge : cep
      target.requestOpenExtension?.('com.aelocalizer.cep.' + view, '')
    },
    closePanel() {
      if (panelCloseRequested || closing) return
      panelCloseRequested = true
      closeTutorialBrowsers()
      const target = bridge.closeExtension ? bridge : cep
      target.closeExtension?.()
    },
    host,
    request: api,
    openExternal(url) {
      if (bridge.openURLInDefaultBrowser) {
        bridge.openURLInDefaultBrowser(url)
        return
      }
      const util = cepWindow.cep?.util
      if (!util?.openURLInDefaultBrowser || util.openURLInDefaultBrowser(url) !== 0) {
        throw new Error('无法打开系统浏览器，请检查默认浏览器设置。')
      }
    },
  }
}

function startTutorialBrowser(node: NonNullable<CepWindow['cep_node']>, executable: string, workspace: string,
  update: (event: TutorialBrowserEvent) => void, onExit?: () => void, douyinHost?: number): TutorialBrowser {
  const path = node.require('path')
  // 抖音的独立站点数据只交给内嵌视图，B 站浮窗的登录检查不能访问该目录。
  const folder = douyinHost === undefined ? 'tutorial-browser' : 'douyin-panel'
  const profile = path.join(workspace, folder, 'profile')
  const downloads = path.join(workspace, folder, 'downloads')
  // CEP 9 的 Node 8.6 不支持递归 mkdir。浏览器启动前按需补齐父目录。
  const fs = node.require('fs')
  function mkdir(dir: string, parents = true) {
    try { fs.mkdirSync(dir) }
    catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'EEXIST') return
      const parent = path.dirname(dir)
      if (!parents || code !== 'ENOENT' || parent === dir) throw error
      mkdir(parent)
      mkdir(dir, false)
    }
  }
  mkdir(downloads)
  const args = [profile, downloads]
  if (douyinHost !== undefined) args.push('--douyin-panel', String(douyinHost))
  const child = node.require('child_process').spawn(executable, args, {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lines = node.require('readline').createInterface({ input: child.stdout, crlfDelay: Infinity })
  let closed = false
  let reported = false
  const report = (message: string) => {
    if (closed || reported) return
    reported = true
    update({ type: 'error', message })
  }
  lines.on('line', (line: string) => {
    if (closed || line.length > 16_384) return
    let event: TutorialBrowserEvent
    try { event = JSON.parse(line) }
    catch { return console.warn('Invalid JSON from AeLocalizer tutorial browser') }
    if (!event || typeof event.type !== 'string') return console.warn('Invalid AeLocalizer tutorial browser event')
    if (douyinHost !== undefined && !['ready', 'state', 'error', 'focus'].includes(event.type)) {
      report('抖音面板组件版本不匹配，请更新映。')
      return
    }
    if (event.type === 'error') reported = true
    if (event.type === 'download' && event.path) {
      const relative = path.relative(downloads, event.path)
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return
    }
    update(event)
  })
  child.once('error', () => { onExit?.(); report('无法启动面板浏览器。') })
  child.once('exit', () => { onExit?.(); report('面板浏览器已关闭。') })
  child.stdin.on('error', () => report('面板浏览器连接已断开。'))
  return {
    send(command) {
      if (douyinHost !== undefined && !/^(?:rect\t[^\r\n]+|open\tdouyin|hide|home|back|forward|reload|zoom-(?:in|out|reset|login)|focus)$/.test(command)) {
        throw new Error('抖音面板不支持此操作。')
      }
      if (!closed && child.stdin.writable && !/[\r\n]/.test(command)) child.stdin.write(command + '\n')
    },
    close() {
      if (closed) return
      closed = true
      lines.close()
      if (child.stdin.writable) child.stdin.end('close\n')
      window.setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill() }, 2500)
    },
  }
}

declare const __BROWSER_PREVIEW__: boolean

export const adapter = cepWindow.__adobe_cep__
  ? createCepAdapter()
  : typeof __BROWSER_PREVIEW__ !== 'undefined' && __BROWSER_PREVIEW__ && new URLSearchParams(window.location.search).get('mock') === '1'
    ? createMockAdapter()
    : null
