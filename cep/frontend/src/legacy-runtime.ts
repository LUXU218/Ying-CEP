import type { Selection } from './types'
type NodeBridge = { require(path: string): any }
type Actions = { summon(): unknown; outside(pressedAt: number): unknown; editing(active: boolean): unknown; directories(): unknown; effectIds(): unknown }
type Service = { baseUrl: string; healthUrl?: string; token: string; hostPid?: number; shared?: boolean; legacy?: boolean; close(): void }
export function extensionDirectory(raw: string) {
  if (!/^file:/i.test(raw)) return raw
  const { hostname, pathname } = new URL(raw)
  return decodeURIComponent(hostname ? '//' + hostname + pathname : pathname.replace(/^\/(?=[a-z]:)/i, ''))
}
export function localFileUrl(node: NodeBridge, path: string) {
  const { pathToFileURL } = node.require('url')
  if (pathToFileURL) return pathToFileURL(path).href
  const native = path.replace(/\\/g, '/')
  return encodeURI((native.startsWith('//') ? 'file:' : 'file:///') + native).replace(/#/g, '%23').replace(/\?/g, '%3F')
}

// CEP 9/10 的 Node 缺少本机服务所需的文件系统和异步接口。
// 媒体服务运行在随包 Node 中，汉化进程仍由 CEP 直接启动并验证宿主。
export function startLegacyRuntime(node: NodeBridge, root: string, host: Selection['host'], signal: AbortSignal, actions: Actions) {
  return new Promise<Service>((resolve, reject) => {
    const { spawn } = node.require('child_process')
    const path = node.require('path')
    const worker = spawn(path.join(root, 'runtime', 'node', 'node.exe'), [path.join(root, 'local', 'legacy-service.cjs')], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    let native: any, stopping = false, diagnostic = ''
    const send = (value: unknown) => { if (worker.connected) worker.send(value) }
    const close = () => {
      if (stopping) return
      stopping = true
      send({ type: 'close' })
      reject(new Error('旧版面板已关闭。'))
    }
    const stopNative = () => { if (native?.stdin.writable) native.stdin.end() }
    worker.stderr.setEncoding('utf8').on('data', (s: string) => { diagnostic = (diagnostic + s).slice(-600); console.warn(s) })
    worker.on('error', (error: Error) => { stopNative(); reject(error) })
    worker.once('exit', () => {
      signal.removeEventListener('abort', close)
      stopNative()
      if (!stopping) reject(new Error(diagnostic || '旧版面板服务提前退出。'))
    })
    worker.on('message', async (msg: any) => {
      if (msg.type === 'native-in') { native?.stdin.write(msg.line); return }
      if (msg.type === 'native-end') { stopNative(); return }
      if (msg.type === 'native-kill') { native?.kill(); return }
      if (msg.type === 'ready') { resolve({ ...msg.service, legacy: true, close }); return }
      if (msg.type === 'failed') { reject(new Error(msg.message)); close(); return }
      if (msg.type !== 'call') return
      try {
        const { method, arg, id } = msg
        if (method === 'native') {
          if (native || stopping) throw new Error('汉化服务已启动或正在退出。')
          const cwd = path.join(root, 'runtime', 'localization')
          const parent = node.require('process').env
          const env = arg === undefined ? parent : { ...parent, AELOC_DATA_ROOT: arg }
          native = spawn(path.join(cwd, 'AeLocalizerService.exe'), ['--serve', '--cep-host', host.build],
            { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
          const failed = ({ message }: Error) => send({ type: 'native-error', message })
          native.on('error', failed)
          native.stdin.on('error', failed)
          native.stdout.setEncoding('utf8').on('data', (line: string) => send({ type: 'native-out', line }))
          native.once('close', (code: number) => send({ type: 'native-exit', code }))
          return send({ type: 'reply', id, value: native.pid })
        }
        if (!Object.prototype.hasOwnProperty.call(actions, method)) throw new Error('未知面板操作。')
        const value = method === 'outside' ? actions.outside(arg) : actions[method as Exclude<keyof Actions, 'outside'>](arg)
        send({ type: 'reply', id, value: await value })
      } catch (error) { send({ type: 'reply', id: msg.id, error: String(error) }) }
    })
    signal.addEventListener('abort', close, { once: true })
    if (signal.aborted) close()
    else send({ type: 'start', host })
  })
}
