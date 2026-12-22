import { useEffect } from 'react'
import type { Adapter, HostSample, Range, Selection } from './types'
import { forPanelHost, newPanelOperationId, onPanelEvent, panelHostSlot, panelInstanceId, panelOutbox, sendPanelEvent, type PanelHost, type Sender } from './panel-events'
import { wireSharedUiState } from './panel-state'
export { onPanelEvent, panelInstanceId, sendPanelEvent } from './panel-events'
export * from './panel-state'

const panelAwakeEvent = 'com.aelocalizer.cep.panel-awake'
const selectionEvent = 'com.aelocalizer.cep.selection'
let sequence = 0
const timeOrigin = performance.timeOrigin || Date.now() - performance.now()
export const monotonicWallTime = () => timeOrigin + performance.now()

export const MAX_HOST_READ_AGE_MS = 45_000
// Timed-out waiters and manual curve reads share the original dispatch time.
export const hostReadStamps = new WeakMap<Promise<unknown>, HostSample>()

export async function waitForHostRead<T>(result: Promise<T>, maxAgeMs: number, capturedAt = hostReadStamps.get(result)?.capturedAt) {
  const age = capturedAt === undefined ? 0 : monotonicWallTime() - capturedAt
  return new Promise<T | 'expired'>((resolve, reject) => {
    const timer = window.setTimeout(() => resolve('expired'), Math.max(0, maxAgeMs - age))
    void result.then(resolve, reject).finally(() => window.clearTimeout(timer))
  })
}

// Reserve at the start of a read, not when a delayed evalScript callback arrives.
export function nextSampleSequence() {
  return sequence = Math.max(sequence + 1, Math.floor(monotonicWallTime() * 1000))
}
export interface SelectionUpdate extends HostSample {
  range: Range
  includeParameters: boolean
  snapshot: Selection
  nextPollAt: number
  priority: number
}

type HostBusyError = { code: 'host_read_timeout' | 'host_read_pending'; result?: Promise<unknown> }
export function isHostBusyError(error: unknown): error is HostBusyError {
  const code = (error as { code?: string } | null)?.code
  return code === 'host_read_timeout' || code === 'host_read_pending'
}

let lastSelection: (SelectionUpdate & Sender) | undefined
let selectionFloor = 0
const selectionListeners = new Set<(event: SelectionUpdate & Sender) => void>()
export function acceptSelection(update: SelectionUpdate, senderId = panelInstanceId) {
  ensureCrossPanelEventBridge()
  if (!Number.isSafeInteger(update.seq) || update.seq <= selectionFloor || !Number.isFinite(update.capturedAt) ||
      !update.snapshot?.host || !update.snapshot.project || !Array.isArray(update.snapshot.layers) ||
      (update.range !== 'layer' && update.range !== 'workArea') || typeof update.includeParameters !== 'boolean') return false
  if (lastSelection && (update.seq < lastSelection.seq ||
      (update.seq === lastSelection.seq && senderId <= lastSelection.senderId))) return false
  sequence = Math.max(sequence, update.seq)
  lastSelection = { ...update, senderId }
  for (const listener of selectionListeners) listener(lastSelection)
  if (senderId === panelInstanceId) sendPanelEvent(selectionEvent, update)
  return true
}
export async function samplePanelSelection(adapter: Adapter, range: Range, includeParameters: boolean, manual: boolean,
  stillCurrent: () => boolean, schedule: () => Pick<SelectionUpdate, 'nextPollAt' | 'priority'>) {
  let stamp: HostSample | undefined
  const snapshot = await adapter.selection(range, includeParameters, { publish: false,
    ...(manual ? {} : { timeoutMs: 10000 }), onSample: sample => { stamp = sample } })
  return !!stamp && stillCurrent() && acceptSelection({ ...stamp, range, includeParameters, snapshot, ...schedule() })
}
export function runtimeInterval(fast: boolean, enabled: boolean) { return fast ? 900 : enabled ? 5000 : null }

export function subscribeSelection(listener: (event: SelectionUpdate & Sender) => void) {
  ensureCrossPanelEventBridge()
  selectionListeners.add(listener)
  if (lastSelection) listener(lastSelection)
  return () => { selectionListeners.delete(listener) }
}
export function resetSelectionCache() {
  selectionFloor = Math.max(selectionFloor, lastSelection?.seq ?? 0)
  lastSelection = undefined
}

let wired = false
export function ensureCrossPanelEventBridge() {
  if (wired) return
  wired = true
  wireSharedUiState()
  onPanelEvent<SelectionUpdate & { targetId?: string }>(selectionEvent, incoming => {
    if (!incoming.targetId || incoming.targetId === panelInstanceId) acceptSelection(incoming, incoming.senderId)
  })
  onPanelEvent(panelAwakeEvent, ({ senderId: targetId }) => {
    if (!document.hidden && lastSelection?.senderId === panelInstanceId && monotonicWallTime() - lastSelection.capturedAt <= 1600) {
      sendPanelEvent(selectionEvent, { ...lastSelection, targetId })
    }
  })
}

export function useCompositorWake() {
  useEffect(() => {
    let frame = 0
    const cleanup: (() => void)[] = []
    const cancel = () => {
      window.cancelAnimationFrame(frame)
      frame = 0
      for (const restore of cleanup) restore()
      cleanup.length = 0
    }
    const wake = () => {
      if (document.hidden) return cancel()
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        if (document.hidden) return
        document.querySelectorAll<HTMLElement>('.app-backdrop > img, .app-backdrop > video, .clock-wallpaper > img, .clock-wallpaper > video').forEach(target => {
          const bounds = target.getBoundingClientRect()
          if (!bounds.width || !bounds.height) return
          const style = getComputedStyle(target)
          if (style.visibility !== 'visible') return
          // 只提升媒体叶节点，避免改变磨砂卡片的背景采样范围。
          const old = target.style.getPropertyValue('will-change')
          const priority = target.style.getPropertyPriority('will-change')
          target.style.setProperty('will-change', style.willChange === 'auto' ? 'opacity' : `${style.willChange}, opacity`)
          cleanup.push(() => old ? target.style.setProperty('will-change', old, priority) : target.style.removeProperty('will-change'))
        })
        if (cleanup.length) frame = window.requestAnimationFrame(cancel)
      })
    }
    ensureCrossPanelEventBridge()
    const unsubscribe = onPanelEvent(panelAwakeEvent, wake)
    const events = [[document, 'visibilitychange'], [window, 'focus'], [window, 'resize']] as const
    for (const [target, type] of events) target.addEventListener(type, wake)
    wake()
    sendPanelEvent(panelAwakeEvent, {})
    return () => {
      unsubscribe()
      for (const [target, type] of events) target.removeEventListener(type, wake)
      cancel()
    }
  }, [])
}

const handoffEvent = 'com.aelocalizer.cep.media-handoff'
const libraryHandoffEvent = 'com.aelocalizer.cep.library-handoff'
export type MediaHandoffPage = 'enhance' | 'scene' | 'matte' | 'audio' | 'subtitles' | 'export' | 'layers'
export type MediaHandoffPayload = { jobId: string; mediaPage: Exclude<MediaHandoffPage, 'layers'> }
  | { asset: { id: string; name: string; path: string }; mediaPage: 'scene' }
  | { mediaPage: MediaHandoffPage }
type MediaHandoffTarget = 'panel' | 'media'
export type MediaHandoff = MediaHandoffPayload & PanelHost & { target: MediaHandoffTarget; handoffId: string; seq: number }
const handoffs = panelOutbox<MediaHandoff>(handoffEvent)
type LibraryHandoffTarget = 'panel' | 'library'
export type LibraryHandoff = PanelHost & { folderPath: string; target: LibraryHandoffTarget; handoffId: string; seq: number }
const libraryHandoffs = panelOutbox<LibraryHandoff>(libraryHandoffEvent)
type MediaOrder = Pick<MediaHandoff, 'seq' | 'handoffId' | 'hostKey'>
const mediaWatermarks = panelOutbox<MediaOrder & { superseded?: true }>('media-handoff-watermark')
const mediaReceipts = panelOutbox<MediaOrder & { result: 'done' | 'invalid' }>('media-handoff-receipt')
const mediaOrder = (a: MediaOrder, b: MediaOrder) => a.seq - b.seq || (a.handoffId === b.handoffId ? 0 : a.handoffId < b.handoffId ? -1 : 1)
export function sendMediaHandoff(payload: MediaHandoffPayload, target: MediaHandoffTarget = 'media', hostKey?: string) {
  const handoffId = newPanelOperationId()
  // 其他面板的时钟可能更快，序号必须越过已落盘的输入和手动选择。
  const floor = handoffs.entries().reduce((latest, entry) => entry.target === target && forPanelHost(entry, hostKey) && Number.isSafeInteger(entry.seq)
    ? Math.max(latest, entry.seq) : latest, mediaWatermarks.read(panelHostSlot(target, hostKey))?.seq ?? 0)
  sequence = Math.max(nextSampleSequence(), floor + 1)
  handoffs.put(handoffId, { ...payload, target, seq: sequence, handoffId, hostKey })
  sendPanelEvent(handoffEvent, { target, hostKey })
}
export function createMediaInputGeneration() {
  let inputGen = 0
  return { begin: () => ++inputGen, isCurrent: (generation: number) => generation === inputGen }
}
export function permanentMediaHandoffError(error: unknown) {
  const { code, status } = (error ?? {}) as { code?: string; status?: number }
  return ['invalid_source', 'source_missing', 'media_process_failed', 'missing_video', 'invalid_media_duration', 'job_missing'].includes(code ?? '') ||
    status === 404 || status === 422
}
export type HandoffResult = 'done' | 'invalid' | 'retry' | 'superseded'
export function subscribeMediaHandoffs(target: MediaHandoffTarget, consume: (message: MediaHandoff) => Promise<HandoffResult>, hostKey?: string) {
  let closed = false, timer = 0
  const slot = panelHostSlot(target, hostKey)
  const inFlight = new Set<string>()
  const pending = () => handoffs.entries().filter(message => message.target === target && forPanelHost(message, hostKey) && /^[a-z0-9-]+$/.test(message.handoffId) &&
    Number.isSafeInteger(message.seq) && ['enhance', 'scene', 'matte', 'audio', 'subtitles', 'export', 'layers'].includes(message.mediaPage) &&
    ('asset' in message ? typeof message.asset?.path === 'string' : 'jobId' in message ? typeof message.jobId === 'string' : true)).sort(mediaOrder)
  function obsolete(message: MediaOrder, mark = mediaWatermarks.read(slot)) {
    if (mark) {
      const order = mediaOrder(message, mark)
      if (order < 0 || (order === 0 && mark.superseded)) return true
    }
    const receipt = mediaReceipts.read(slot)
    return !!receipt && mediaOrder(message, receipt) <= 0
  }
  function retry() {
    window.clearTimeout(timer)
    if (!closed && !document.hidden) timer = window.setTimeout(drain, 2000)
  }
  async function deliverLatest() {
    const messages = pending(), newest = messages.pop()
    if (!newest) return
    const { handoffId, seq } = newest
    let mark = mediaWatermarks.read(slot)
    // 先记录最新输入，探测中关闭面板也不会重新采用旧输入。
    if (!mark || mediaOrder(newest, mark) > 0) {
      mark = { seq, handoffId, hostKey }
      mediaWatermarks.put(slot, mark)
    }
    for (const older of messages) handoffs.remove(older.handoffId)
    if (obsolete(newest, mark)) return handoffs.remove(handoffId)
    if (inFlight.has(handoffId)) return
    inFlight.add(handoffId)
    try {
      const result = await consume(newest)
      if (closed) return
      if (!obsolete(newest)) {
        if (result === 'retry') return retry()
        if (result === 'superseded') mediaWatermarks.put(slot, { seq, handoffId, hostKey, superseded: true })
        else mediaReceipts.put(slot, { seq, handoffId, hostKey, result })
      }
      handoffs.remove(handoffId)
    } finally { inFlight.delete(handoffId) }
  }
  function drain() {
    window.clearTimeout(timer)
    if (closed || document.hidden) return
    void deliverLatest().catch(error => { console.warn('Cannot process media handoff', error); retry() })
  }
  function supersede() {
    const messages = pending()
    sequence = Math.max(nextSampleSequence(), mediaWatermarks.read(slot)?.seq ?? 0, messages[messages.length - 1]?.seq ?? 0)
    mediaWatermarks.put(slot, { seq: sequence, handoffId: '~', hostKey, superseded: true })
    for (const message of messages) handoffs.remove(message.handoffId)
  }
  const off = onPanelEvent<PanelHost & { target: string }>(handoffEvent, event => {
    if (event.target === target && forPanelHost(event, hostKey)) drain()
  })
  document.addEventListener('visibilitychange', drain)
  drain()
  return { drain, supersede, close() { closed = true; window.clearTimeout(timer); off(); document.removeEventListener('visibilitychange', drain) } }
}

export function sendLibraryHandoff(folderPath: string, target: LibraryHandoffTarget = 'library', hostKey?: string) {
  const handoffId = newPanelOperationId()
  const floor = libraryHandoffs.entries().reduce((latest, entry) => entry.target === target && forPanelHost(entry, hostKey) && Number.isSafeInteger(entry.seq)
    ? Math.max(latest, entry.seq) : latest, 0)
  sequence = Math.max(nextSampleSequence(), floor + 1)
  libraryHandoffs.put(handoffId, { folderPath, target, seq: sequence, handoffId, hostKey })
  sendPanelEvent(libraryHandoffEvent, { target, hostKey })
}

export function subscribeLibraryHandoffs(target: LibraryHandoffTarget, consume: (folderPath: string) => void, hostKey?: string) {
  let closed = false
  function drain() {
    if (closed) return
    const messages = libraryHandoffs.entries().filter(message => message.target === target && forPanelHost(message, hostKey) &&
      /^[a-z0-9-]+$/.test(message.handoffId) && Number.isSafeInteger(message.seq) && typeof message.folderPath === 'string').sort(mediaOrder)
    const newest = messages.pop()
    for (const older of messages) libraryHandoffs.remove(older.handoffId)
    if (!newest) return
    libraryHandoffs.remove(newest.handoffId)
    consume(newest.folderPath)
  }
  const off = onPanelEvent<PanelHost & { target: string }>(libraryHandoffEvent, event => {
    if (event.target === target && forPanelHost(event, hostKey)) drain()
  })
  document.addEventListener('visibilitychange', drain)
  drain()
  return { drain, close() { closed = true; off(); document.removeEventListener('visibilitychange', drain) } }
}
