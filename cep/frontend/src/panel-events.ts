interface PanelWindow extends Window {
  __adobe_cep__?: {
    getSystemPath(name: string): string
    dispatchEvent?(event: { type: string; scope: string; data: string }): void
    addEventListener?(type: string, listener: (event: { data?: string }) => void): void
    removeEventListener?(type: string, listener: (event: { data?: string }) => void): void
  }
  cep_node?: { require(name: string): any }
}

export const panelInstanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
let operationSequence = 0
export const newPanelOperationId = () => `${panelInstanceId}-${(++operationSequence).toString(36)}`
export type Sender = { senderId: string }
export type PanelHost = { hostKey?: string }
export const forPanelHost = (message: PanelHost, hostKey?: string) =>
  message.hostKey === undefined || message.hostKey === hostKey

// 顺序记录和回执使用独立文件，宿主键编码为文件名允许的字符。
export function panelHostSlot(target: string, hostKey?: string) {
  return hostKey ? target + '-' + Array.from(hostKey, char => char.codePointAt(0)!.toString(16)).join('-') : target
}
const cepWindow = window as PanelWindow

export function sendPanelEvent<T extends object>(type: string, payload: T) {
  const cep = cepWindow.__adobe_cep__
  try {
    const data = JSON.stringify({ ...payload, senderId: panelInstanceId })
    if (cep) cep.dispatchEvent?.({ type, scope: 'APPLICATION', data })
    else {
      localStorage.setItem(type, data)
      localStorage.removeItem(type)
    }
  } catch (error) { console.warn('Cannot send panel event', type, error) }
}

export function onPanelEvent<T extends object>(type: string, listener: (event: T & Sender) => void) {
  function receive(data?: string | null) {
    if (!data) return
    try {
      const incoming = JSON.parse(data) as T & Sender
      if (typeof incoming?.senderId === 'string' && incoming.senderId !== panelInstanceId) listener(incoming)
    } catch (error) { console.warn('Cannot process panel event', type, error) }
  }
  const cep = cepWindow.__adobe_cep__
  if (!cep) {
    const storage = (event: StorageEvent) => { if (event.key === type) receive(event.newValue) }
    window.addEventListener('storage', storage)
    return () => window.removeEventListener('storage', storage)
  }
  const handler = (event: { data?: string }) => receive(event.data)
  function bind(method: 'addEventListener' | 'removeEventListener') {
    try { cep?.[method]?.(type, handler) }
    catch (error) { console.warn('Panel event subscription failed', method, type, error) }
  }
  bind('addEventListener')
  return () => bind('removeEventListener')
}

function fileUrlToLocalPath(node: NonNullable<typeof cepWindow.cep_node>, location: string) {
  const url = node.require('url')
  if (typeof url.fileURLToPath === 'function') return url.fileURLToPath(location)
  const { hostname, pathname } = new URL(location)
  const local = hostname ? '//' + hostname + pathname : pathname.replace(/^\/(?=[a-z]:)/i, '')
  return decodeURIComponent(local).replace(/\//g, '\\')
}

// Node 8.6 没有递归 mkdir。正常写入只检查现有工作区，首次创建时逐级补目录。
function ensureDirSync(fs: any, path: any, dir: string) {
  if (fs.existsSync(dir)) return
  const parent = path.dirname(dir)
  if (parent !== dir) ensureDirSync(fs, path, parent)
  try { fs.mkdirSync(dir) }
  catch (error) { if ((error as { code?: string })?.code !== 'EEXIST') throw error }
}

export function workspaceFiles() {
  const node = cepWindow.cep_node
  if (!node) return
  const path = node.require('path')
  const fs = node.require('fs')
  const root = node.require('process').env.AELOC_CEP_WORKSPACE_ROOT
  if (root?.trim() && !root.includes('\0')) return { path, root: path.resolve(root), fs }

  // 每次操作重新解析迁移后的目录，同一次扫描共用一个根路径。
  const location = cepWindow.__adobe_cep__?.getSystemPath('extension')
  if (!location) return
  const cepRoot = /^file:/i.test(location) ? fileUrlToLocalPath(node, location) : location
  const installPaths = node.require(path.join(cepRoot, 'local', 'install-paths.cjs'))
  return { path, root: installPaths.resolveWorkspaceRoot({ cepRoot }), fs }
}

function warnFileError(message: string, error: unknown) {
  if ((error as { code?: string })?.code !== 'ENOENT') console.warn(message, error)
}

// 每条操作单独原子替换，避免面板并发追加时互相覆盖。
export function panelOutbox<T>(namespace: string) {
  const prefix = namespace + '.'
  const event = `com.aelocalizer.cep.outbox.${namespace}`
  const key = (id: string) => prefix + id
  const fileName = (id: string) => key(id) + '.json'
  function read(id: string, files = workspaceFiles()): T | undefined {
    try {
      const raw = files ? files.fs.readFileSync(files.path.join(files.root, fileName(id)), 'utf8') : localStorage.getItem(key(id))
      return raw ? JSON.parse(raw) as T : undefined
    } catch (error) {
      warnFileError('Cannot read a pending panel operation', error)
    }
  }
  return {
    event,
    read,
    put(id: string, value: T) {
      const encoded = JSON.stringify(value), files = workspaceFiles()
      if (!files) localStorage.setItem(key(id), encoded)
      else {
        const { fs, path, root } = files
        ensureDirSync(fs, path, root)
        const file = path.join(root, fileName(id)), tmp = `${file}.${newPanelOperationId()}.tmp`
        try {
          fs.writeFileSync(tmp, encoded, 'utf8')
          fs.renameSync(tmp, file)
        } catch (error) {
          try { fs.unlinkSync(tmp) }
          catch (cleanupError) { warnFileError('Cannot remove temporary panel operation', cleanupError) }
          throw error
        }
      }
    },
    remove(id: string) {
      const files = workspaceFiles()
      if (!files) localStorage.removeItem(key(id))
      else try { files.fs.unlinkSync(files.path.join(files.root, fileName(id))) }
      catch (error) { if ((error as { code?: string }).code !== 'ENOENT') throw error }
    },
    entries(): T[] {
      const results: T[] = []
      try {
        const files = workspaceFiles()
        const names: string[] | undefined = files?.fs.readdirSync(files.root)
        const count = names ? names.length : localStorage.length
        for (let i = 0; i < count; i++) {
          const name = names ? names[i] : localStorage.key(i)
          if (!name?.startsWith(prefix) || (names && !name.endsWith('.json'))) continue
          const id = name.slice(prefix.length, names ? -5 : undefined)
          if (!/^[a-z0-9-]+$/.test(id)) continue
          const value = read(id, files)
          if (value) results.push(value)
        }
      } catch (error) { warnFileError('Cannot list pending panel operations', error) }
      return results
    },
    notify() { sendPanelEvent(event, {}) },
  }
}
