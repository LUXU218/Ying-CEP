import { useEffect, useRef, useState } from 'react'
import { newPanelOperationId, onPanelEvent, panelOutbox, sendPanelEvent } from './panel-events'
import type { MatteBox, MattePoint } from './types'

export const brushId = 'com.aelocalizer.cep.brush'
export const brushHost = (window as Window & { __adobe_cep__?: {
  requestOpenExtension?(id: string, params: string): void
  closeExtension?(): void
  resizeContent?(width: number, height: number): void
} }).__adobe_cep__

export type ColorKey = { colors: [number, number, number][]; tolerance: number }
export type PaintStroke = { index: number; size: number; restore: boolean; path: [number, number][]; polygon?: boolean; colorKey?: ColorKey }
export type PaintRange = [number, number]
export type PaintSelection = { id: number; range: PaintRange; keys: number[]; stroke: PaintStroke }
export interface BrushView {
  paint?: { sequence: string; strokes: PaintStroke[]; original?: string; width: number; height: number
    tolerance?: number; assist?: { running?: boolean; message: string; error?: boolean }
    items: { id: number; title: string }[]; selection?: PaintSelection }
  title: string; seed?: string; src?: string; previous?: string
  index: number; total: number; annotated: number[]
  points: MattePoint[]; box?: MatteBox; overlay?: string; alpha?: string
  frozen: boolean; busy: boolean; canRead: boolean; canFreeze: boolean
  canUndo: boolean; canRedo: boolean
  status: string; limit?: string; error?: string
}
export type BrushAction = { type: 'pick'; index?: number } | { type: 'stroke'; points: MattePoint[] }
  | { type: 'paint'; stroke: PaintStroke; range?: PaintRange }
  | { type: 'selectPaint' | 'removePaint' | 'removeKey'; id: number }
  | { type: 'setKey'; id: number; stroke: PaintStroke }
  | { type: 'insertVertex'; id: number; after: number; t: number; point: [number, number] }
  | { type: 'removeVertex'; id: number; vertex: number }
  | { type: 'region'; point: [number, number]; range?: PaintRange }
  | { type: 'tolerance'; value: number; id?: number } | { type: 'draft'; active: boolean }
  | { type: 'track'; id: number; range?: PaintRange }
  | { type: 'setRange'; id: number; range: PaintRange }
  | { type: 'box'; box: MatteBox }
  | { type: 'retry' | 'undo' | 'redo' | 'clear' | 'clearAll' | 'freeze' | 'invalid' | 'stopTrack' | 'readOriginal' }
export type BrushLink = { view: BrushView; act: (action: BrushAction) => void }

const update = brushId + '.update'
const request = brushId + '.request'
type Snapshot = { owner: string; view: BrushView }
type Command = { owner: string; id: string; seed?: string; action: BrushAction }
const views = panelOutbox<Snapshot>('brush-view')
const commands = panelOutbox<Command>('brush-action')
const active = panelOutbox<{ owner: string; revision: string }>('brush-current')
const status = panelOutbox<{ connected: boolean }>('brush-status')

// AE 可能把无模式窗口放在另一个 CEP 进程中，两边不一定能收到应用事件。
// 工作区原子记录保存当前画布和待处理操作，事件仅用于提前唤醒读取。
function listen(event: string, receive: () => void, release: () => void) {
  const stop = onPanelEvent(event, receive)
  const poll = window.setInterval(receive, 100)
  window.addEventListener('beforeunload', release)
  return () => {
    stop()
    window.clearInterval(poll)
    window.removeEventListener('beforeunload', release)
    release()
  }
}

function drain(owner: string, target?: BrushLink) {
  const pending = commands.entries().filter(c => c.owner === owner && /^[a-z0-9-]+$/.test(c.id))
  // 同一次轮询可能收齐多次编辑，文件名的字典序不等于操作顺序。
  const order = (id: string) => parseInt(id.slice(id.lastIndexOf('-') + 1), 36)
  for (const command of pending.sort((a, b) => order(a.id) - order(b.id))) {
    commands.remove(command.id)
    if (target && command.seed === target.view.seed) target.act(command.action)
  }
}

function releaseView(id: string) {
  if (active.read('current')?.owner === id) active.remove('current')
  views.remove(id)
  status.remove(id)
  drain(id)
  sendPanelEvent(update, {})
}

export function useBrushDialog(link: BrushLink, warn: (error: string) => void) {
  const current = useRef(link)
  current.current = link
  const [owner, setOwner] = useState('')
  const last = useRef<{ id: string; overlay?: string; alpha?: string; data: string }>()
  function publish(id: string) {
    const { view } = current.current
    const { overlay, alpha, ...rest } = view
    const prev = last.current, data = JSON.stringify(rest)
    if (prev?.id === id && prev.overlay === overlay && prev.alpha === alpha && prev.data === data) return
    views.put(id, { owner: id, view })
    active.put('current', { owner: id, revision: newPanelOperationId() })
    last.current = { id, overlay, alpha, data }
    sendPanelEvent(update, {})
  }
  function open() {
    if (!brushHost?.requestOpenExtension) return false
    const id = owner || newPanelOperationId()
    try {
      last.current = undefined
      publish(id)
      brushHost.requestOpenExtension(brushId, '')
      setOwner(id)
      return true
    } catch (reason) {
      setOwner('')
      releaseView(id)
      warn('无法打开独立画布。' + String(reason))
      return false
    }
  }
  useEffect(() => {
    if (!owner) return
    const timer = window.setTimeout(() => {
      setOwner('')
      warn('独立画布未响应，请重新打开映面板。')
    }, 5000)
    function receive() {
      const signal = status.read(owner)
      if (signal?.connected) window.clearTimeout(timer)
      drain(owner, current.current)
      if (signal?.connected === false || active.read('current')?.owner !== owner) setOwner('')
    }
    return listen(request, receive, () => {
      window.clearTimeout(timer)
      last.current = undefined
      releaseView(owner)
    })
  }, [owner])
  useEffect(() => {
    if (!owner) return
    try { publish(owner) }
    catch (reason) { warn('画布同步失败。' + String(reason)) }
  }, [owner, link.view])
  return { open, close: () => setOwner(''), active: !!owner }
}

export function useBrushSurface() {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [issue, setIssue] = useState('')
  const owner = useRef('')
  function release() {
    if (!owner.current) return
    if (active.read('current')?.owner === owner.current) {
      status.put(owner.current, { connected: false })
      sendPanelEvent(request, {})
    }
    owner.current = ''
  }
  function close() {
    release()
    brushHost?.closeExtension?.()
  }
  useEffect(() => {
    let revision = ''
    function receive() {
      const pointer = active.read('current')
      if (!pointer) return owner.current ? close() : undefined
      if (pointer.revision === revision || !/^[a-z0-9-]+$/.test(pointer.owner)) return
      const next = views.read(pointer.owner)
      if (!next || next.owner !== pointer.owner) return
      if (owner.current !== next.owner) {
        owner.current = next.owner
        status.put(next.owner, { connected: true })
        sendPanelEvent(request, {})
      }
      revision = pointer.revision
      setSnapshot(next)
    }
    const stop = listen(update, receive, release)
    receive()
    try { brushHost?.resizeContent?.(Math.min(1680, Math.round(screen.availWidth * .85)), Math.min(1100, Math.round(screen.availHeight * .82))) }
    catch (reason) { console.warn('无法调整画布尺寸', reason) }
    return stop
  }, [])
  function act(action: BrushAction) {
    if (!snapshot || snapshot.owner !== owner.current) return
    const id = newPanelOperationId()
    try {
      commands.put(id, { id, owner: snapshot.owner, seed: snapshot.view.seed, action })
      sendPanelEvent(request, {})
      setIssue('')
    } catch (reason) { setIssue('标注未送达。' + String(reason)) }
  }
  return { view: snapshot?.view, act, issue, close }
}
