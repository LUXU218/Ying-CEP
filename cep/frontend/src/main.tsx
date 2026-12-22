import { Component, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ReactNode, type RefObject } from 'react'
import { createRoot } from 'react-dom/client'
import { readPreference, readJsonPreference, writePreference } from './preferences'
import { adapter } from './adapter'
import { onPanelEvent, sendPanelEvent, forPanelHost } from './panel-events'
import { confirmDelivery, deliverOnce, deliveryProject, deliveryReady, pendingDelivery } from './job-delivery'
import { NativeBrushWindow } from './matte-editor'
import { brushId } from './brush-link'
import { AppearanceBackdrop, AppearanceDialog, useAppearance } from './appearance'
import { StorageDialog } from './storage'
import { launchIntegration } from './studio'
import { ClockStudio as ClockPage, resetProjectTimerCache, useClockWallpaperKind, useProjectTimerTracker, type ClockVideoState } from './clock'
import { createMediaInputGeneration, equal as samePayload, flushSharedUiState, getSharedUiSaveError,
  isHostBusyError, MAX_HOST_READ_AGE_MS, monotonicWallTime, permanentMediaHandoffError, runtimeInterval, samplePanelSelection,
  panelInstanceId, pushSharedUiState, readInitialSharedUiState, resetSelectionCache, resetSharedUiCache, sameContent, sanitizeDetachedPages,
  sendLibraryHandoff, sendMediaHandoff, subscribeLibraryHandoffs, subscribeMediaHandoffs, subscribeSelection, subscribeSharedUiSaveError,
  subscribeSharedUiState, useCompositorWake, waitForHostRead, withTimeout,
  type HandoffResult, type MediaHandoffPayload, type SelectionUpdate } from './panel-sync'
import { Localization as LocalizationPanel } from './localization'
import { Library as AssetLibrary, type AutoSplitRequest, type LibraryAsset, type LocalFloatingVideo } from './library'
import { LessonPlayer as FloatingPlayer, Tutorials as TutorialPanel, type Lesson } from './tutorials'
import { Tools as ProjectTools, type ToolTab } from './tools'
import { NativeQuickEffectWindow, QuickEffectPreview } from './quick-effects'
import { editingControl, followQuickWindow, isQuickShortcut, pickerView } from './quick-effects-transport'
import { Media as MediaPanel, pageForJob, type Edits, type MediaPage } from './media'
import { audioCaptionInputs, captionJob, captionOutputs, captionRows, captionTrack, sameSubtitleSelection, validCaptions,
  type CaptionApplyReceipt, type CaptionDrafts, type CaptionOutput, type TranslationLanguage } from './subtitles'
import type { MarkerWriteArgs } from './processing'
import type { Adapter, ApiRequestFailure, Capabilities, Cue, Job, JobCursor, JobInput, JobKind, LocalFloatAction, LocalizationStatus, MediaResult, PanelViewId as Page, Range,
  JobDelivery, MatteTarget, SceneResult, Selection, SourceProbe } from './types'
import { activeJob, DelayedTips, errorText, Icon, IconButton, IconLink, jobNames, jobState, JobStatus, Notice, Progress, useEvent } from './ui'
import { DeskFooter, DeskStyles, Glyph, Home, TimerControls, deskName, mediaIds, toolIds, useDesk, type DeskId } from './workbench'
import './styles.css'
import './workbench.css'
import './media-desk.css'
import './effects.css'
import './plain.css'

const pages = [
  { id: 'localization', icon: 'translate', label: '汉化', panelName: '映 · 汉化', desc: '实时汉化与词典' },
  { id: 'media', icon: 'film', label: '媒体', panelName: '映 · 媒体', desc: '超分、补帧、分段、抠图与字幕' },
  { id: 'curve', icon: 'curve', label: '曲线', panelName: '映 · 曲线', desc: '关键帧缓动曲线与预设' },
  { id: 'library', icon: 'folder', label: '素材', panelName: '映 · 素材', desc: '大文件夹素材库与图层预设' },
  { id: 'tutorials', icon: 'book', label: '教程', panelName: '映 · 教程', desc: 'B 站 / 抖音跟练教程流' },
  { id: 'tools', icon: 'tools', label: '工具', panelName: '映 · 工具', desc: '图层、表达式与工程工具' },
  { id: 'clock', icon: 'clock', label: '时光', panelName: '映 · 时光', desc: '实时时钟、日期与壁纸' },
] as const

// 选区和任务独立轮询。只有当前页的输入改变时才重绘该页。
const Library = memo(AssetLibrary)
const ClockStudio = memo(ClockPage)
const Media = memo(MediaPanel)
const Tutorials = memo(TutorialPanel)
const Localization = memo(LocalizationPanel)
const Tools = memo(ProjectTools)
const LessonPlayer = memo(FloatingPlayer)

type Shortcut = Page | 'matte' | 'layers' | 'blender'
const deskTabEvent = 'com.aelocalizer.cep.workbench-tab'
type DeskTarget = { hostKey?: string; at: number } & (
  { page: 'tools'; tab: ToolTab } | { page: 'library'; tab: 'all' | 'preset' | 'effect' }
)
const railKey = 'aelocalizer-rail-v1'
const railItems = [
  ...pages.filter(item => item.id !== 'clock'),
  { id: 'matte', label: '抠图', icon: 'eye' },
  { id: 'layers', label: '拆图', icon: 'layers' },
  { id: 'blender', label: '三维', icon: 'cube' },
] as const
const defaultRail = pages.filter(item => item.id !== 'clock').map(item => item.id)
const railById = new Map<Shortcut, typeof railItems[number]>(railItems.map(item => [item.id, item] as const))
const pageById = (id?: string | null) => pages.find(item => item.id === id)
const mediaShortcut = (id: Shortcut) => id === 'matte' || id === 'layers'
const shortcutPage = (id: Shortcut) => mediaShortcut(id) ? 'media' : id

function loadRail() {
  const saved = readJsonPreference<Shortcut[]>(railKey)
  const ids = Array.isArray(saved) && saved.filter(id => railById.has(id))
  return ids && ids.length ? [...new Set(ids)] : defaultRail
}

function resolveStandalonePage(adapter: Adapter) {
  const view = new URLSearchParams(window.location.search).get('view')
  const prefix = 'com.aelocalizer.cep.'
  return pageById(view)?.id ?? (adapter.extensionId?.startsWith(prefix) ? pageById(adapter.extensionId.slice(prefix.length))?.id : undefined)
}

type ApplyReceipt = CaptionApplyReceipt & { segments?: number; matteItemId?: number; matteReplaced?: boolean; timeMapped?: number; warnings?: string[] }
type DeliveryMode = 'split' | 'overlay' | 'replace' | 'replaceMatte'
type SubtitleRun = 'original' | TranslationLanguage[]
type ToastOptions = { error?: boolean; actionLabel?: string; onAction?: () => void; duration?: number }
const mediaPageStorageKey = 'aelocalizer-cep-last-media-page-v1'
const validMediaPages: MediaPage[] = ['enhance', 'matte', 'layers', 'audio', 'subtitles']

function loadSavedMediaPage(): MediaPage {
  const saved = readPreference(mediaPageStorageKey)
  return validMediaPages.find(id => id === saved) ?? 'subtitles'
}

export type SubmitContext = {
  job?: Job
  selection?: Selection
  inputs?: JobInput[]
  delivery?: DeliveryMode | 'originalCaption'
  matteTarget?: MatteTarget
  matteProject?: Selection['project']
  captionTargets?: TranslationLanguage[]
}
export type SubtitleRequest = { recognition: string; targets: TranslationLanguage[]; audioJob?: Job; transcript?: Job; asrModel?: string }

// 旧服务只支持完整数组，按 ID 找回未变化的记录。
function mergeJobs(previous: Job[], items: Job[]) {
  if (!previous.length) return items.length ? items : previous
  let byId: Map<string, Job> | undefined
  let next = previous.length === items.length ? previous : previous.slice(0, items.length)
  for (let i = 0; i < items.length; i++) {
    const job = items[i]
    let old: Job | undefined = previous[i]
    if (old?.id !== job.id) {
      byId ??= new Map(previous.map(item => [item.id, item]))
      old = byId.get(job.id)
    }
    const value = old && old.progress === job.progress && samePayload(old, job) ? old : job
    if (value === previous[i]) continue
    if (next === previous) next = previous.slice()
    next[i] = value
  }
  return next
}

// 主工具只读取可复用的历史结果，当前任务的进度由 job 单独传递。
const emptyJobs: Job[] = []
function useMediaHistory(jobs: Job[], page: MediaPage | null) {
  const history = useRef<Job[]>(emptyJobs)
  const items = useMemo(() => {
    if (!page || page === 'enhance') return emptyJobs
    const next = jobs.filter(job => {
      if (page === 'subtitles' && job.kind === 'transcribe') return !activeJob(job)
      if (job.state !== 'completed') return false
      if (job.kind === 'audio') return page === 'audio' || page === 'subtitles'
      return job.kind === 'matte' && (page === 'matte' || page === 'layers')
    })
    const prev = history.current
    return prev.length === next.length && next.every((job, i) => job === prev[i]) ? prev : next
  }, [jobs, page])
  useLayoutEffect(() => { history.current = items }, [items])
  return items
}

function useDialog(settings: RefObject<HTMLDialogElement>) {
  const ref = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const show = useCallback(() => {
    settings.current?.close()
    ref.current?.showModal()
    setOpen(true)
  }, [settings])
  return useMemo(() => ({ ref, open, show, onClose: () => setOpen(false) }), [open, show])
}

function listenPanelEvents(...bindings: [EventTarget | null, string, () => void][]) {
  for (const [target, name, fn] of bindings) target?.addEventListener(name, fn)
  return () => { for (const [target, name, fn] of bindings) target?.removeEventListener(name, fn) }
}

function useHostSelection(adapter: Adapter, page: Page, appRef: RefObject<HTMLDivElement>) {
  const [range, setRange] = useState<Range>('layer')
  const [selectionData, setSelection] = useState<Pick<SelectionUpdate, 'range' | 'includeParameters' | 'snapshot'> | null>(null)
  const needsParameters = page === 'localization'
  const [refreshCount, setRefreshCount] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [selectionError, setSelectionError] = useState('')
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null)
  const [connectCount, setConnectCount] = useState(0)
  const [connectError, setConnectError] = useState('')
  const lastManualRefresh = useRef(0)
  const selectionWake = useRef<() => void>()
  const host = selectionData?.snapshot.host
  const selection = selectionData?.range === range && (!needsParameters || selectionData.includeParameters) ? selectionData.snapshot : null
  const refresh = useCallback((source?: 'afterWrite') => {
    if (source === 'afterWrite') selectionWake.current?.()
    else setRefreshCount(count => count + 1)
  }, [])
  const reconnect = () => { refresh(); setConnectCount(count => count + 1) }

  useEffect(() => {
    let valid = true, busy = false, timer = 0, pointerAt = 0
    let retryAt = 0, busyDelay = 0
    let manual = refreshCount !== lastManualRefresh.current
    lastManualRefresh.current = refreshCount
    let preempt = manual
    let peer: SelectionUpdate | undefined
    const root = appRef.current
    const interval = () => page === 'tutorials' ? 12000 : page === 'clock' ? 4500 : document.hasFocus() ? 1000 : 2400
    const priority = () => page === 'tutorials' ? -1 : page === 'clock' ? 0 : document.hasFocus() ? 2 : 1
    function schedule(delay: number) {
      window.clearTimeout(timer)
      if (valid && !document.hidden) timer = window.setTimeout(readSelection, Math.max(delay, retryAt - monotonicWallTime()))
    }
    const unsubscribe = subscribeSelection(event => {
      const local = event.senderId === panelInstanceId
      if (!local) peer = undefined
      if (document.hidden || event.range !== range || (needsParameters && !event.includeParameters) ||
          monotonicWallTime() - event.capturedAt > (local ? 18000 : 1600)) return
      if (!local) peer = event
      retryAt = busyDelay = 0
      // 轮询时间每次都会变，只比较页面显示的选区及参数范围。
      const { includeParameters, snapshot } = event
      setSelection(previous => sameContent(previous, { range, includeParameters, snapshot }))
      setSelectionError('')
    })
    async function readSelection() {
      if (!valid || busy || document.hidden) return
      if (!manual && page === 'curve' && root?.querySelector('.curve-graph[data-dragging="true"]')) return schedule(interval())
      const now = monotonicWallTime()
      if (!preempt && !manual && peer) {
        const wait = Math.max(peer.capturedAt + 1600, peer.priority >= priority() ? peer.nextPollAt + 400 : 0) - now
        if (wait > 0) return schedule(Math.max(100, wait))
      }
      preempt = false
      busy = true
      if (manual) setRefreshing(true)
      try {
        // 手动刷新可能复用上一次的请求，超时仍从首次发送计算。
        let capturedAt: number | undefined
        const source: Adapter = manual ? { ...adapter, selection: (range, parameters, options) =>
          adapter.selection(range, parameters, { ...options, onSample(sample) {
            capturedAt = sample.capturedAt
            options?.onSample?.(sample)
          } }) } : adapter
        const read = samplePanelSelection(source, range, needsParameters, manual, () => valid && !document.hidden,
          () => ({ nextPollAt: monotonicWallTime() + interval(), priority: priority() }))
        if (manual) {
          if (await waitForHostRead(read, MAX_HOST_READ_AGE_MS, capturedAt) === 'expired') preempt = true
        } else await read.catch(async failure => {
          if (!isHostBusyError(failure) || !failure.result) throw failure
          // 等宿主释放或原请求到期后重新取样，避免采用过期回调。
          await waitForHostRead(failure.result, MAX_HOST_READ_AGE_MS)
          preempt = true
        })
      } catch (failure) {
        if (!manual && isHostBusyError(failure)) {
          busyDelay = Math.min(5000, busyDelay ? busyDelay * 2 : interval())
          retryAt = monotonicWallTime() + busyDelay
        } else if (valid && !document.hidden) {
          retryAt = busyDelay = 0
          setSelectionError(errorText(failure))
        }
      } finally {
        busy = false
        if (valid) {
          if (manual) setRefreshing(false)
          manual = false
          schedule(preempt ? 0 : interval())
        }
      }
    }
    function resume() {
      window.clearTimeout(timer)
      if (document.hidden) return
      preempt = true
      if (!busy) schedule(0)
    }
    function enter() {
      if (monotonicWallTime() - pointerAt < 600) return
      pointerAt = monotonicWallTime()
      resume()
    }
    const blur = () => { if (!busy && !preempt) schedule(interval()) }
    selectionWake.current = resume
    schedule(manual || document.hasFocus() ? 0 : 40 + Math.random() * 100)
    const stop = listenPanelEvents([window, 'focus', resume], [window, 'blur', blur],
      [document, 'visibilitychange', resume], [root, 'pointerenter', enter])
    return () => {
      valid = false
      selectionWake.current = undefined
      if (manual) setRefreshing(false)
      window.clearTimeout(timer)
      unsubscribe()
      stop()
    }
  }, [adapter, range, refreshCount, page, needsParameters])

  // 连接取决于 AE 版本，切换图层时保持原连接。
  useEffect(() => {
    if (!host) return
    let valid = true
    setConnectError('')
    adapter.connect(host).then(result => {
      if (valid) setCapabilities(result)
    }).catch(failure => {
      if (!valid) return
      setConnectError(errorText(failure))
      setCapabilities(null)
    })
    return () => { valid = false }
  }, [adapter, host?.appId, host?.build, host?.version, connectCount])
  return { capabilities, host, selection, range, setRange, refresh, refreshing, reconnect, connectionError: selectionError || connectError }
}

function useRuntime(adapter: Adapter, capabilities: Capabilities | null, page: Page, background: boolean, scope: MediaPage | 'tasks') {
  const [localization, setLocalization] = useState<LocalizationStatus | null>(null)
  const [localizationReadError, setLocalizationReadError] = useState('')
  const [jobs, setJobs] = useState<Job[]>([])
  const [jobReadError, setJobReadError] = useState('')
  const [currentJobId, setCurrentJobId] = useState<string | null>(null)
  const [jobError, setJobError] = useState<{ page: MediaPage | 'tasks'; text: string } | null>(null)
  const [working, setWorking] = useState(false)
  const localizationOperation = useRef({ running: false, revision: 0, switchingSince: null as number | null }).current
  const jobOperation = useRef({ running: false, revision: 0 }).current
  const taskOpen = scope === 'tasks'
  const jobsRunning = useMemo(() => jobs.reduce((count, job) => count + Number(activeJob(job)), 0), [jobs])
  const jobsFast = jobsRunning > 0
  const policy = useRef({ page, jobsFast, background })
  policy.current = { page, jobsFast, background }
  const runtimeWake = useRef<((immediate: boolean, engineOnly?: boolean) => void) | null>(null)

  function receiveEngine(status: LocalizationStatus) {
    // 轮询在 React 下一次渲染之前就会排期，必须同步记下刚收到的状态。
    if (status.state === 'starting' || status.state === 'stopping') {
      localizationOperation.switchingSince ??= performance.now()
    } else {
      localizationOperation.switchingSince = null
    }
    setLocalization(previous => sameContent(previous, status))
  }

  useEffect(() => {
    if (!capabilities) return
    let valid = true
    let initial = Boolean(capabilities.localization)
    const needsEngine = () => capabilities.localization && (initial || policy.current.page === 'localization')

    // 每类轮询最多一个在途请求。写入递增版本号，使先前发出的读请求失效。
    function poll<T>(operation: typeof jobOperation, read: () => Promise<T>, commit: (value: T) => void,
      setError: (text: string) => void, label: string, interval: () => number | null, enabled = () => true) {
      let timer = 0, busy = false, queued = false
      function schedule(immediate: boolean) {
        window.clearTimeout(timer)
        if (!valid || document.hidden || !enabled()) return
        if (busy) { queued ||= immediate; return }
        const delay = immediate ? 0 : interval()
        if (delay !== null) timer = window.setTimeout(tick, delay)
      }
      async function tick() {
        if (!valid || document.hidden || !enabled()) return
        if (operation.running) return schedule(false)
        const { revision } = operation
        busy = true
        try {
          const value = await withTimeout(read(), 8000, `读取${label}超时，将自动重试。`)
          if (valid && revision === operation.revision) {
            commit(value)
            setError('')
          }
        } catch (failure) {
          if (valid && revision === operation.revision) setError(errorText(failure))
        } finally {
          busy = false
          schedule(queued)
          queued = false
        }
      }
      return { schedule, stop: () => window.clearTimeout(timer) }
    }

    const enginePoll = poll(localizationOperation, () => {
      initial = false
      return adapter.localization()
    }, receiveEngine, setLocalizationReadError, '汉化状态', () => {
      const since = localizationOperation.switchingSince
      if (since === null) return runtimeInterval(policy.current.jobsFast, true)
      // Rust 在查询时提交准备好的启动任务。切换完成后立即恢复普通频率。
      const elapsed = performance.now() - since
      return elapsed < 6000 ? 32 : elapsed < 15000 ? 120 : 900
    }, needsEngine)
    let cursor: JobCursor | undefined = { revision: 0 }
    let cached = new Map<string, Job>()
    const readJobs = async () => {
      try { return await adapter.jobs(cursor) }
      catch (failure) {
        if (!cursor || (failure as ApiRequestFailure)?.code !== 'unexpected_input') throw failure
        console.warn('本机服务不支持任务版本查询，改用完整列表。', failure)
        cursor = undefined
        return adapter.jobs()
      }
    }
    const jobsPoll = poll(jobOperation, readJobs, page => {
      if (Array.isArray(page)) {
        cursor = undefined
        setJobs(prev => mergeJobs(prev, page))
        return
      }
      if (page.unchanged) return
      // 仅已采纳的响应推进游标，过期的在途读取不能跳过写操作期间的变化。
      for (const job of page.jobs) cached.set(job.id, job)
      const items = page.order ? page.order.map(id => {
        const job = cached.get(id)
        if (!job) {
          cursor = { revision: 0 }
          throw new Error('任务列表增量缺少记录，将重新同步。')
        }
        return job
      }) : page.jobs
      cached = new Map(items.map(job => [job.id, job]))
      cursor = { revision: page.revision, instance: page.instance }
      setJobs(items)
    },
      setJobReadError, '任务列表', () => runtimeInterval(policy.current.jobsFast, policy.current.background))
    runtimeWake.current = (immediate, engineOnly) => {
      if (!engineOnly) jobsPoll.schedule(immediate)
      enginePoll.schedule(immediate)
    }
    const onResume = () => runtimeWake.current?.(true)
    const stop = listenPanelEvents([window, 'focus', onResume], [document, 'visibilitychange', onResume])
    onResume()
    return () => {
      valid = false
      runtimeWake.current = null
      jobsPoll.stop()
      enginePoll.stop()
      stop()
    }
  }, [adapter, capabilities])

  useEffect(() => { runtimeWake.current?.(false) }, [jobsFast, background])
  useEffect(() => { runtimeWake.current?.(true) }, [page, taskOpen])

  async function write<T>(operation: typeof jobOperation, action: () => Promise<T>) {
    operation.running = true
    operation.revision++
    try { return await action() }
    finally {
      operation.running = false
      runtimeWake.current?.(true, operation === localizationOperation)
    }
  }
  const updateEngine = useEvent(async (action: 'start' | 'stop') => {
    if (localizationOperation.running) throw new Error('汉化引擎正在处理。')
    const status = await write(localizationOperation, () => adapter.localization(action))
    receiveEngine(status)
    setLocalizationReadError('')
    return status
  })
  const runJobAction = useEvent(async (action: () => Promise<void>) => {
    if (jobOperation.running) return
    setWorking(true)
    setJobError(null)
    try { await write(jobOperation, action) }
    catch (failure) { setJobError({ page: scope, text: errorText(failure) }) }
    finally { setWorking(false) }
  })

  function updateJob(updated: Job, followId?: string) {
    jobOperation.revision++
    setJobs(previous => {
      const index = previous.findIndex(job => job.id === updated.id)
      if (index === -1) return [updated, ...previous]
      if (samePayload(previous[index], updated)) return previous
      const next = previous.slice()
      next[index] = updated
      return next
    })
    setCurrentJobId(previous => !followId || previous === followId ? updated.id : previous)
    if (!jobOperation.running) runtimeWake.current?.(true)
  }
  const removeJob = useCallback(() => { setCurrentJobId(null); setJobError(null) }, [])
  function receiveJob(job: Job | null) {
    removeJob()
    if (job) updateJob(job)
    else runtimeWake.current?.(true)
  }
  return { jobs, jobsRunning, currentJobId, jobReadError, working, jobError, runJobAction, updateJob, removeJob, receiveJob,
    jobOperation, localization, localizationReadError, updateEngine }
}

function usePanelShortcuts(adapter: Adapter, ready: boolean, reportError: (error: unknown) => void) {
  useEffect(() => {
    if (!ready || !adapter.summonQuickEffects) return
    // 系统热键先于 Chromium 收到键盘事件，输入框聚焦时要先释放快捷键。
    let editing = false
    let pending = Promise.resolve()
    function update(active: boolean) {
      if (editing === active) return
      editing = active
      pending = pending.then(() => adapter.request<void>('/quick-effects/editing', 'POST',
        { active, panel: panelInstanceId }, { timeoutMs: 2000 })).catch(error => console.warn('无法同步快找输入状态', error))
    }
    const focus = () => update(document.hasFocus() && editingControl(document.activeElement))
    const blur = () => update(false)
    const stop = listenPanelEvents([document, 'focusin', focus], [document, 'focusout', blur], [window, 'focus', focus], [window, 'blur', blur])
    const stopFollowing = followQuickWindow(adapter.quickOutside)
    focus()
    return () => { stop(); stopFollowing(); blur() }
  }, [adapter, ready])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (adapter.summonQuickEffects && isQuickShortcut(event)) {
        event.preventDefault()
        void adapter.summonQuickEffects()
      } else if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        const input = document.querySelector<HTMLInputElement>('.workspace input[type="search"]')
        if (!input) return
        event.preventDefault()
        input.focus()
        input.select()
      }
    }
    const unsubscribe = adapter.subscribeQuickErrors?.(reportError)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      unsubscribe?.()
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [adapter, reportError])
}

function App({ adapter }: { adapter: Adapter }) {
  const lockedPage = useMemo(() => resolveStandalonePage(adapter), [adapter])
  const [detachedPages, setDetachedPages] = useState(() => sanitizeDetachedPages(readInitialSharedUiState().detachedPages))
  const [pageState, setPageState] = useState<Page | null>(null)
  const atHome = !lockedPage && (!pageState || detachedPages.includes(pageState))
  const page = lockedPage ?? (atHome ? 'tools' : pageState!)
  const desk = useDesk()
  const [toolTab, setToolTab] = useState<ToolTab>('layers')
  const [libraryTab, setLibraryTab] = useState<'all' | 'preset' | 'effect'>('all')
  const [titleSlot, setTitleSlot] = useState<HTMLSpanElement | null>(null)
  const switcher = useRef<HTMLDialogElement>(null)
  const previewQuick = useRef<() => void>(null)
  const openQuick = adapter.summonQuickEffects ?? (adapter.mode === 'mock' ? () => previewQuick.current?.() : undefined)
  const scroll = useRef<HTMLDivElement>(null)
  const setPage = useEvent((next: Page) => {
    if (lockedPage === next) return
    if (lockedPage || detachedPages.includes(next)) adapter.openPanel?.(next)
    else setPageState(next)
  })
  const [mediaPage, setMediaPage] = useState<MediaPage>(loadSavedMediaPage)
  const primaryMediaPage = useRef<Exclude<MediaPage, 'scene' | 'export'>>('enhance')
  if (mediaPage !== 'scene' && mediaPage !== 'export') primaryMediaPage.current = mediaPage
  const appRef = useRef<HTMLDivElement>(null)
  const { capabilities, host, selection, range, setRange, refresh, refreshing, reconnect, connectionError } =
    useHostSelection(adapter, page, appRef)
  const handoffHost = capabilities?.hostKey ?? host?.pid?.toString()
  const [samplingAudio, setSamplingAudio] = useState(false)
  const [renderingExport, setRenderingExport] = useState(false)
  const [edits, setEdits] = useState<Edits>({})
  const [receipts, setReceipts] = useState<Record<string, ApplyReceipt>>({})
  const [autoApplyVisual, setAutoApplyVisual] = useState(true)
  const [deliveryErrors, setDeliveryErrors] = useState<Record<string, string>>({})
  const [detached, setDetached] = useState<Selection | null>(null)
  const detachedMatte = useMemo(() => {
    if (!detached?.layers.some(layer => layer.videoRange)) return detached
    const layers = detached.layers.map(layer => {
      if (!layer.videoRange) return layer
      const { sourceIn, sourceOut } = layer.videoRange
      const duration = sourceOut - sourceIn
      return { ...layer, sourceIn, sourceOut, rangeEnd: duration, outPoint: duration }
    })
    return { ...detached, layers }
  }, [detached])
  const [lesson, setLesson] = useState<Lesson | null>(null)
  const [rail, setRail] = useState<Shortcut[]>(loadRail)
  const settingsDialog = useRef<HTMLDialogElement>(null)
  const tasks = useDialog(settingsDialog), detach = useDialog(settingsDialog)
  const theme = useDialog(settingsDialog), storage = useDialog(settingsDialog)
  const timer = useDialog(settingsDialog)
  const taskOpen = tasks.open
  const [drafts, setDrafts] = useState<CaptionDrafts>({})
  const [libraryReloadRev, setLibraryReloadRev] = useState(0)
  const [jumpToFolder, setJumpToFolder] = useState<string | null>(null)
  const [toast, setToast] = useState<({ text: string } & ToastOptions) | null>(null)
  const showToast = useCallback((text: string, options?: ToastOptions) => setToast({ text, ...options }), [])
  const reportError = useCallback((error: unknown) => showToast(errorText(error), { error: true }), [showToast])
  const sharedSaveError = useSyncExternalStore(subscribeSharedUiSaveError, getSharedUiSaveError)
  const showSharedSaveError = sharedSaveError && !(page === 'clock' && sharedSaveError.fields.every(field => field === 'projectTime'))
  const visiblePage = atHome ? null : page
  const clockWallpaperKind = useClockWallpaperKind()
  const [clockVideo, setClockVideo] = useState<ClockVideoState>({ generation: 0, phase: 'idle' })
  const onClockVideoState = useCallback((next: ClockVideoState) => {
    setClockVideo(current => next.generation < current.generation ||
      (next.generation === current.generation && next.phase === current.phase) ? current : next)
  }, [])
  const clockVisible = visiblePage === 'clock' || timer.open
  // 时光页首帧就绪或开始接管后再撤下底层视频，避免黑帧和双重播放。
  const clockVideoGrant = clockVisible && (clockVideo.phase === 'taking-over' || clockVideo.phase === 'active' ||
    clockVideo.phase === 'paused-ready') ? clockVideo.generation : undefined
  const clockHasOwnBackdrop = clockVideoGrant !== undefined || (lockedPage === 'clock' && clockWallpaperKind === 'image')
  const appearance = useAppearance(adapter, Boolean(capabilities), !clockHasOwnBackdrop, theme.open, desk.style === 'c')
  const plain = appearance.state.panelStyle === 'plain'
  const attemptedDeliveries = useRef(new Set<string>()).current
  const closeInProgress = useRef(false)
  const panelCloseTimer = useRef<number | null>(null)
  const [mediaInput] = useState(createMediaInputGeneration)
  const mediaHandoffs = useRef<ReturnType<typeof subscribeMediaHandoffs>>()
  const jobsInBackground = !lockedPage || page === 'localization' || page === 'media' || page === 'library'
  const { jobs, jobsRunning, currentJobId, jobReadError, working, jobError, jobOperation, runJobAction, updateJob, removeJob,
    receiveJob, localization, localizationReadError, updateEngine } = useRuntime(adapter, capabilities, page, jobsInBackground,
      taskOpen ? 'tasks' : mediaPage)
  const history = useMediaHistory(jobs, visiblePage === 'media' ? primaryMediaPage.current : null)
  const current = currentJobId && jobs.find(job => job.id === currentJobId)
  const mediaJob = current && pageForJob(current.kind) === mediaPage ? current : undefined
  const activeSplitJob = jobs.find(job => job.delivery?.mode === 'archive' && activeJob(job)) ?? null
  const activePageMeta = pageById(page)!
  useCompositorWake()
  useProjectTimerTracker(adapter, Boolean(capabilities))
  usePanelShortcuts(adapter, !!capabilities, reportError)

  useEffect(() => subscribeSharedUiState(({ detachedPages }) => {
    if (detachedPages !== undefined) setDetachedPages(prev => sameContent(prev, sanitizeDetachedPages(detachedPages)))
  }), [])

  const detachPanel = useEvent((target: Page) => {
    if (!detachedPages.includes(target)) {
      pushSharedUiState(adapter, { detachedPagesOps: { add: [target] } })
      if (!lockedPage && pageState === target) setPageState(null)
    }
    adapter.openPanel?.(target)
    showToast(`已将「${pageById(target)!.label}」拆出为独立面板（可从独立面板点「归位」收回）`)
  })

  async function restorePanel(target: Page | 'all', closeCurrent = false) {
    if (closeInProgress.current) return
    pushSharedUiState(adapter, { detachedPagesOps: { remove: target === 'all' ? detachedPages : [target] } })
    if (!lockedPage) {
      setPageState(target === 'all' || target === 'clock' ? null : target)
      showToast(target === 'all' ? '已恢复全部页签到主面板' : `已将「${pageById(target)!.label}」恢复到主面板`)
      return
    }
    if (closeCurrent) {
      closeInProgress.current = true
      setLesson(null)
    }
    try {
      if (!await flushSharedUiState()) throw new Error('面板状态尚未保存，暂不关闭。请稍后重试归位。')
      if (!appRef.current) return
      adapter.openPanel?.('panel')
      // 等主面板的打开消息处理完，再让 CEP 销毁当前浏览器窗口。
      if (closeCurrent) panelCloseTimer.current = window.setTimeout(() => adapter.closePanel?.(), 120)
    } catch (failure) {
      closeInProgress.current = false
      showToast(errorText(failure), { error: true })
    }
  }

  useEffect(() => () => {
    if (panelCloseTimer.current !== null) window.clearTimeout(panelCloseTimer.current)
  }, [])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(current => current === toast ? null : current),
      toast.duration ?? (toast.actionLabel ? 6800 : 4200))
    return () => window.clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (appearance.backdropError) reportError(appearance.backdropError)
  }, [appearance.backdropError, reportError])

  useEffect(() => { writePreference(mediaPageStorageKey, primaryMediaPage.current) }, [mediaPage])

  async function prepareDelivery(kind: JobKind, options: Job['options'], selection: Selection, context: SubmitContext): Promise<JobDelivery | undefined> {
    const { delivery, matteTarget, matteProject, captionTargets } = context
    if (delivery === 'replaceMatte') {
      if (!matteTarget || !matteProject || matteTarget.projectSessionId !== matteProject.sessionId)
        throw new Error('请重新选择原抠图序列图层。')
      return { mode: delivery, ...deliveryProject(matteProject), matteTarget }
    }
    if (selection.detached && kind === 'subtitleTranslation') return
    const project = selection.detached || options.retouch
      ? (await adapter.selection('layer', false, { publish: false })).project : selection.project
    const target = deliveryProject(project)
    if (captionTargets || delivery === 'originalCaption') return { mode: 'captions', ...target, targets: captionTargets ?? 'original' }
    if (delivery) return { mode: delivery, ...target }
  }

  async function outputPaths(count: number, extension: string) {
    return count ? (await adapter.request<{ paths: string[] }>('/workspace/paths', 'POST', { count, extension })).paths : []
  }

  function releaseReservedPaths(paths: string[]) {
    if (!paths.length) return
    void adapter.request('/workspace/paths/release', 'POST', { paths }).catch(error => {
      console.warn('无法释放已取消的渲染预留', error)
    })
  }

  async function prepareExport(options: Job['options']) {
    const scope = options.scope === 'layer' ? 'layer' : 'workArea'
    // 单独读取导出区间，避免把公共选区裁剪过的时长用于整层渲染。
    const live = await adapter.selection(scope, false, { publish: false })
    if (!live.composition) throw new Error('请在 AE 中打开合成或选择独立文件。')
    if (scope === 'layer' && live.layers.length !== 1) {
      throw new Error('按图层区间导出时请在 AE 中选中单个图层，或切换为导出合成工作区。')
    }
    const selection = scope === 'layer' ? live : { ...live, layers: [] }
    const withAlpha = options.format === 'alpha_webm' || options.format === 'alpha_mov'
    const reserved = await outputPaths(1, withAlpha ? 'mov' : 'avi')
    const [outputPath] = reserved
    setRenderingExport(true)
    try {
      const { path, duration } = await adapter.host<{ path: string; duration: number }>('renderCompositionRange',
        { selection, scope, withAlpha, outputPath })
      return { selection, inputs: [{ layerId: selection.layers[0]?.id ?? 0, path, sourceIn: 0, sourceOut: duration }], reserved }
    } catch (error) {
      releaseReservedPaths(reserved)
      throw error
    } finally { setRenderingExport(false) }
  }

  async function prepareMedia(kind: JobKind, options: Job['options'], context: SubmitContext):
    Promise<{ selection: Selection; inputs?: JobInput[]; reserved?: string[] }> {
    const saved = context.job?.selection ?? (kind === 'matte' ? detachedMatte : detached)
    if (saved) return { selection: saved, inputs: context.inputs ?? context.job?.inputs }
    if (kind === 'quickExport') return prepareExport(options)
    const selection = context.selection ?? await adapter.selection(range)
    if (!selection.composition || !selection.layers.length) throw new Error('请在 AE 中选中图层或选择独立文件。')
    if (kind === 'beatMarkers' && options.audioJobId) return { selection }

    const subtitleAudio = kind === 'transcribe' || kind === 'beatMarkers'
    const audio = kind === 'audio' || subtitleAudio
    const matteStill = kind === 'matte' && options.mode !== 'track' && options.mode !== 'videoFine'
    const still = matteStill || (kind === 'enhance' && !options.fps && options.deduplicate === 'off')
    const render = selection.layers.filter(layer => layer.mediaMode === 'render' && !(subtitleAudio && layer.subtitleSource))
    const paths = await outputPaths(render.length, audio ? 'wav' : 'avi')
    const sampling = subtitleAudio && render.length > 0
    if (sampling) setSamplingAudio(true)
    try {
      const prepared = await adapter.host<{ selection: Selection; inputs?: JobInput[] }>('prepareMedia', {
        selection, kinds: [audio ? 'audio' : still ? 'image' : 'video'], subtitleAudio,
        matteStill: matteStill ? options.mode === 'subject' ? 'subject' : 'person' : undefined,
        outputs: render.map((layer, index) => ({ layerId: layer.id, path: paths[index] })),
      })
      return { ...prepared, reserved: paths }
    } catch (error) {
      releaseReservedPaths(paths)
      throw error
    } finally { if (sampling) setSamplingAudio(false) }
  }

  async function createMediaJob(kind: JobKind, options: Job['options'], context: SubmitContext = {}) {
    const { selection, inputs, reserved } = await prepareMedia(kind, options, context)
    const { mode, seedId, retouch, pickFrame, format, maxWidth, fps } = options
    try {
      // 修补读取已保存的素材，原图层可能已移除。替换时另行核对目标序列。
      const reusedSaved = Boolean(context.job && !selection.detached && !retouch && !pickFrame)
      if (!selection.detached && !retouch && !pickFrame && (
        (kind === 'matte' && (mode === 'track' || ((mode === 'videoFine' || mode === 'subject') && seedId))) ||
        (reusedSaved && (kind === 'enhance' || kind === 'matte'))
      )) {
        await adapter.host('verifyMediaSelection', { selection })
      }
      if (kind === 'quickExport') options = { format, ...(maxWidth ? { maxWidth } : {}), ...(fps ? { fps } : {}) }
      const delivery = context.delivery || context.captionTargets
        ? await prepareDelivery(kind, options, selection, context) : undefined
      return await adapter.request<Job>('/jobs', 'POST', { kind, selection, options, inputs, delivery })
    } catch (error) {
      if (reserved?.length) releaseReservedPaths(reserved)
      throw error
    }
  }

  const submit = useEvent((kind: JobKind, options: Record<string, unknown>, context: SubmitContext = {}) => {
    return runJobAction(async () => {
      const updated = await createMediaJob(kind, options, context)
      updateJob(updated)
    })
  })

  async function verifyCaptionSource(selection: Selection) {
    if (selection.detached) {
      try {
        for (const layer of selection.layers) {
          if (!layer.sourcePath || (layer.sourceModified == null && layer.sourceFileSize == null)) return false
          const latest = await adapter.request<SourceProbe>('/media/probe', 'POST', { path: layer.sourcePath }, { retryable: true, timeoutMs: 8000 })
          if (latest.sourceModified !== layer.sourceModified || latest.sourceFileSize !== layer.sourceFileSize) return false
        }
        return true
      } catch (failure) {
        console.warn('无法核对独立字幕来源文件版本，重新识别', failure)
        return false
      }
    }
    try {
      await adapter.host('verifyMediaSelection', { selection })
      return true
    } catch (failure) {
      console.warn('无法复用已有字幕来源，重新识别', failure)
      return false
    }
  }

  async function queueSubtitleTranslation(transcription: Job, targets: TranslationLanguage[], preferred?: Job, followId?: string) {
    const transcript = preferred ?? transcription
    const rows = captionRows(transcript)
    if (!rows.length) return
    const context = captionJob(transcript, rows)
    const captionsByLayer = Object.fromEntries(rows.map(row => [row.layerId, captionTrack(transcript, row, 'original', drafts)]))
    if (!rows.every(row => validCaptions(context.selection, row.layerId, captionsByLayer[row.layerId]))) {
      throw new Error('请填写字幕文字，并在来源区间内按顺序设置互不重叠的时间。')
    }
    const existing = jobs.find(job => job.kind === 'subtitleTranslation' && job.state === 'completed' &&
      job.options.transcriptionId === transcription.id && samePayload(job.options.languages, targets) &&
      samePayload(job.options.captionsByLayer, captionsByLayer))
    const translated = existing ?? await createMediaJob('subtitleTranslation', {
      languages: targets, captionsByLayer, transcriptionId: transcription.id,
    }, { job: context, captionTargets: targets })
    updateJob(translated, followId)
    if (existing && !pendingDelivery(existing)) await deliverCaptions(existing, targets)
  }

  const translateCaptions = useEvent(({ recognition, targets, audioJob, transcript, asrModel }: SubtitleRequest) => {
    return runJobAction(async () => {
      const live = audioJob?.selection ?? detached ?? await adapter.selection(range)
      const language = recognition || 'auto'
      const requestedModel = asrModel || 'auto'
      const preferredId = transcript?.kind === 'transcribe' ? transcript.id : transcript?.options.transcriptionId
      const candidates = jobs.filter(job => job.kind === 'transcribe' && job.state === 'completed' &&
        (job.options.language ?? 'auto') === language && job.options.audioJobId === audioJob?.id &&
        (job.options.asrModel ?? 'auto') === requestedModel && job.results?.some(row => row.captions?.length) &&
        sameSubtitleSelection(live, job.selection))
      const prior = candidates.find(job => job.id === preferredId) ?? candidates[0]
      if (prior && await verifyCaptionSource(prior.selection)) {
        await queueSubtitleTranslation(prior, targets, prior.id === preferredId ? transcript : undefined)
        return
      }
      const transcribed = await createMediaJob('transcribe', {
        language, audioJobId: audioJob?.id, ...(requestedModel !== 'auto' ? { asrModel: requestedModel } : {}),
      }, {
        job: audioJob, selection: live, inputs: audioCaptionInputs(audioJob), captionTargets: targets,
      })
      updateJob(transcribed)
    })
  })

  async function deliverCaptions(job: Job, targets: SubtitleRun) {
    if (job.kind === 'transcribe' && targets !== 'original') return queueSubtitleTranslation(job, targets, undefined, job.id)
    if (job.selection.detached) return
    const rows = captionRows(job)
    if (!rows.length) return
    const results = captionOutputs(job, targets === 'original' ? [targets] : targets, targets === 'original' ? targets : targets[0], drafts)
    if (!results.every(row => validCaptions(job.selection, row.layerId, row.cues))) {
      throw new Error('字幕已生成，未能写入 AE。请检查字幕文字和时间。')
    }
    await writeCaptions(captionJob(job, rows), results)
  }

  function beginManualMediaInput() {
    const generation = mediaInput.begin()
    mediaHandoffs.current?.supersede()
    return generation
  }

  async function probeFiles(source: string[] | AutoSplitRequest['asset']): Promise<Selection> {
    const forSplit = !Array.isArray(source)
    const paths = forSplit ? [source.path] : source
    const layers = await Promise.all(paths.map(async (file, index) => {
      const probe = await adapter.request<SourceProbe>('/media/probe', 'POST', { path: file },
        forSplit ? { retryable: true, timeoutMs: 12000 } : undefined)
      if (forSplit && (!probe.hasVideo || probe.isImage)) {
        throw Object.assign(new Error('该文件没有可用于分段的视频流。'), { code: 'missing_video' })
      }
      const duration = probe.duration || (probe.isImage ? 1 / (probe.frameRate || 24) : 0)
      if (!(duration > 0)) {
        if (forSplit) throw Object.assign(new Error('无法读取该视频的时长信息。'), { code: 'invalid_media_duration' })
        throw new Error('无法读取所选文件的时长。')
      }
      const name = (forSplit && source.name) || file.split(/[\\/]/).pop() || file
      // 探测返回的视频时长包含流起始偏移。仅抠图使用有效视频区间，音频仍保留完整时间轴。
      const sourceIn = probe.videoStartOffset ?? 0
      const sourceOut = probe.videoDuration ?? duration
      const videoRange = probe.hasVideo && !probe.isImage && (sourceIn > 0 || sourceOut < duration)
        ? { sourceIn, sourceOut } : undefined
      return { id: index + 1, index: index + 1, name, inPoint: 0, outPoint: duration, startTime: 0, stretch: 100,
        videoRange,
        sourcePath: file, sourceModified: probe.sourceModified, sourceFileSize: probe.sourceFileSize,
        sourceIn: 0, sourceOut: duration, rangeStart: 0, rangeEnd: duration,
        eligible: true, mediaMode: 'direct' as const, hasVideo: probe.hasVideo, hasAudio: probe.hasAudio,
        isStill: probe.isImage, canReplace: false, frameRate: probe.frameRate }
    }))
    return {
      host: host ?? { appId: 'AEFT', version: '0', build: '0' },
      project: { path: null, sessionId: 'independent' }, range: 'layer', detached: true, layers,
      composition: { id: 0, name: forSplit ? layers[0].name : '独立文件', frameDuration: 1 / (layers[0].frameRate || 24), displayStartTime: 0 },
    }
  }

  const selectFiles = useEvent(() => {
    return runJobAction(async () => {
      const generation = beginManualMediaInput()
      if (!host) throw new Error('请先连接 AE。')
      const { paths } = await adapter.host<{ paths: string[] }>('pickFiles', { kind: 'media', multiple: true })
      if (!paths.length || !mediaInput.isCurrent(generation)) return
      const input = await probeFiles(paths)
      if (mediaInput.isCurrent(generation)) {
        setDetached(input)
        // 切换独立素材时清除已完成/旧预览的绑定任务，避免后续按旧预览误导出上一个文件。
        if (!current || !activeJob(current)) removeJob()
      }
    })
  })

  const changeJob = useEvent((id: string, action: 'cancel' | 'retry') => {
    return runJobAction(async () => {
      updateJob(await adapter.updateJob(id, action))
    })
  })

  function recordDelivery(job: Job, receipt: ApplyReceipt) {
    setReceipts(previous => ({ ...previous, [job.id]: receipt }))
    setDeliveryErrors(previous => previous[job.id] ? { ...previous, [job.id]: '' } : previous)
    refresh('afterWrite')
  }

  async function splitLayers(job: Job, cuts: SceneResult[]) {
    if (cuts.length) recordDelivery(job, await adapter.apply(job.selection, cuts))
  }

  async function writeOutputs(job: Job, results: MediaResult[], mode: 'overlay' | 'replace' | 'replaceMatte', projectSessionId?: string, target?: MatteTarget) {
    let applied: ApplyReceipt
    const enhanced = job.kind === 'enhance' && !job.options.preview &&
      (Number(job.options.fps) > 0 || Number(job.options.scale) > 1 || job.options.deduplicate === 'repair')
    if (mode === 'replaceMatte') {
      applied = await adapter.host<ApplyReceipt>('replaceMatteLayer', {
        original: job.matteSequence, corrected: results[0]?.artifacts?.find(item => item.mediaType === 'sequence'),
        itemId: receipts[job.id]?.matteItemId, target,
      })
      if (!applied.matteReplaced || applied.applied !== 1) throw new Error('未确认所选抠图层已更新，请检查 AE 时间线。')
    } else if (job.selection.detached || job.options?.retouch) {
      const artifacts = results.flatMap(result => result.artifacts ?? []).filter(item => item.mediaType !== 'srt')
      const sequences = artifacts.filter(item => item.mediaType === 'sequence')
      const receipt = await adapter.host<{ imported: number; itemIds: number[]; timeMapped?: number }>('importFiles', {
        paths: artifacts.map(item => item.path),
        sequences: sequences.map(item => item.path),
        sequenceFrameRates: Object.fromEntries(sequences.map(item => [item.path, item.frameRate])),
        ...(enhanced ? { enhanced: true } : {}),
        projectSessionId,
      })
      applied = { applied: receipt.imported, ...(receipt.timeMapped ? { timeMapped: receipt.timeMapped } : {}),
        ...(job.options?.retouch ? { matteItemId: receipt.itemIds[0] } : {}) }
    } else {
      const trimmedVideoLayerIds = job.kind === 'enhance' ? results.filter(row => row.removedRuns?.length).map(row => row.layerId) : []
      const trimmedAudioLayerIds = job.kind === 'audio'
        ? results.map(row => row.layerId)
        : (job.options?.mute ? [] : trimmedVideoLayerIds)
      applied = await adapter.host<ApplyReceipt>('applyMediaOutputs', {
        selection: job.selection, results, mode, preserveSourceAudio: job.kind !== 'audio',
        ...(enhanced ? { enhanced: true } : {}),
        trimmedVideoLayerIds, trimmedAudioLayerIds,
      })
    }
    if (!(applied.applied > 0)) throw new Error('AE 未确认写入任何素材，请核对结果。')
    recordDelivery(job, applied)
    if (!job.delivery) void adapter.request(`/jobs/${encodeURIComponent(job.id)}/delivered`, 'POST', {})
      .catch(error => console.warn('无法记录媒体写入状态', job.id, error))
  }

  const importOutputs = useEvent((job: Job, results: MediaResult[], replaceMatte = false) => {
    return runJobAction(() => deliverOnce(adapter, job, () =>
      writeOutputs(job, results, replaceMatte ? 'replaceMatte' : 'overlay', pendingDelivery(job)?.projectSessionId,
        replaceMatte && job.delivery?.mode === 'replaceMatte' ? job.delivery.matteTarget : undefined)))
  })

  async function applyDelivery(job: Job, delivery: JobDelivery) {
    const rows = job.results ?? []
    if (delivery.mode === 'captions') return deliverCaptions(job, delivery.targets)
    if (delivery.mode === 'split') {
      const cuts = rows.filter((row): row is SceneResult => !!row.cuts?.length)
      return splitLayers(job, cuts)
    }
    const outputs = rows.flatMap(row => {
      const artifacts = row.artifacts?.filter(item => item.mediaType !== 'srt')
      return artifacts?.length ? [{ ...row, artifacts }] : []
    })
    if (delivery.mode === 'archive') {
      const { folderName, sourceAssetId } = delivery.splitFolder
      const paths = outputs.flatMap(row => row.artifacts.map(item => item.path))
      return saveClipsToFolder(paths, folderName, sourceAssetId)
    }
    return writeOutputs(job, outputs, delivery.mode, delivery.projectSessionId,
      delivery.mode === 'replaceMatte' ? delivery.matteTarget : undefined)
  }

  async function writeCaptions(job: Job, results: CaptionOutput[], corrections = false) {
    const applied = await adapter.host<ApplyReceipt>('applySubtitles', { selection: job.selection, results, corrections })
    setReceipts(previous => {
      const keep = previous[job.id]?.captionTracks?.filter(track =>
        !results.some(row => row.layerId === track.layerId && row.locale === track.locale)) ?? []
      return { ...previous, [job.id]: { ...applied, captionTracks: [...keep, ...results] } }
    })
    refresh('afterWrite')
  }

  const writeSubtitleTracks = useEvent((job: Job, results: CaptionOutput[], corrections: boolean) => {
    return runJobAction(() => deliverOnce(adapter, job, () => writeCaptions(job, results, corrections)))
  })

  const saveFiles = useEvent((paths: string[], library: boolean, sequences: string[] = []) => {
    return runJobAction(async () => {
      if (library) {
        await adapter.request('/library/save', 'POST', { paths })
        setLibraryReloadRev(count => count + 1)
        showToast(`已将 ${paths.length} 个文件加入素材库`)
        return
      }
      const answer = await adapter.host<{ paths: string[] }>('pickFiles', { kind: 'folder' })
      if (answer.paths[0]) await adapter.request('/workspace/export', 'POST', { paths, sequences, directory: answer.paths[0] })
    })
  })

  const saveClipsToFolder = useEvent(async (paths: string[], name: string, sourceAssetId?: string) => {
    if (!paths.length) return
    const folderName = name.trim() || '分段素材'
    const result = await adapter.request<{ folderPath?: string; folderName?: string; count?: number; savedCount?: number }>(
      '/library/save-folder', 'POST', { paths, folderName, sourceAssetId })
    setLibraryReloadRev(count => count + 1)
    const count = result.count ?? result.savedCount ?? paths.length
    const target = `文件夹「${result.folderName || folderName}」`
    showToast(sourceAssetId ? `分段完成：已将 ${count} 个片段塞入${target}` : `已将 ${count} 个片段存入${target}`, {
      actionLabel: sourceAssetId ? '打开文件夹' : '查看文件夹',
      onAction: () => {
        const folderPath = result.folderPath
        const libraryDetached = lockedPage !== 'library' && (Boolean(lockedPage) || detachedPages.includes('library'))
        if (folderPath && libraryDetached) {
          const target = detachedPages.includes('library') ? 'library' : 'panel'
          sendLibraryHandoff(folderPath, target, handoffHost)
          adapter.openPanel?.(target)
          return
        }
        setPage('library')
        if (folderPath) setJumpToFolder(folderPath)
      },
    })
  })

  const autoSplitLibraryVideo = useEvent(async ({ asset, mode, seconds, threshold, folderName }: AutoSplitRequest) => {
    const project = (await adapter.selection('layer', false, { publish: false })).project
    const selection = await probeFiles(asset)
    const options = mode === 'fixed' ? { mode, seconds: Math.max(0.5, Number(seconds) || 3) }
      : { mode, threshold: Math.max(0.05, Math.min(0.95, Number(threshold) || 0.32)) }
    const folder = folderName.trim() || `${asset.name.replace(/\.[^.]+$/, '').trim() || '视频'}_片段`
    const delivery: JobDelivery = { mode: 'archive', ...deliveryProject(project), splitFolder: { folderName: folder, sourceAssetId: asset.id } }
    const created = await adapter.request<Job>('/jobs', 'POST', { kind: 'sceneExport', selection, options, delivery })
    updateJob(created)
    if (readInitialSharedUiState().detachedPages.includes('media')) navigateMedia({ jobId: created.id, mediaPage: 'scene' })
    showToast(`正在自动分段「${asset.name}」，完成后将自动塞入文件夹「${folder}」`)
  })

  const receiveMedia = useEvent(async (payload: MediaHandoffPayload, generation: number): Promise<HandoffResult> => {
    if (!mediaInput.isCurrent(generation)) return 'superseded'
    if (!capabilities) return 'retry'
    try {
      const hasJob = 'jobId' in payload
      const hasAsset = 'asset' in payload
      const job = hasJob ? await adapter.request<Job>(`/jobs/${encodeURIComponent(payload.jobId)}`, 'GET', undefined, { timeoutMs: 7800 }) : null
      const input = hasAsset ? await probeFiles(payload.asset) : null
      if (!mediaInput.isCurrent(generation)) return 'superseded'
      if (job && pageForJob(job.kind) !== payload.mediaPage) throw Object.assign(new Error('该任务不属于要打开的媒体工具。'), { code: 'job_missing' })
      setPageState('media')
      setMediaPage(payload.mediaPage)
      if (hasJob || hasAsset) {
        receiveJob(job)
        setDetached(input)
      }
      if (hasAsset) showToast(`已载入「${payload.asset.name}」到自动分段，可直接检出并调整切点`)
      return 'done'
    } catch (failure) {
      if (!mediaInput.isCurrent(generation)) return 'superseded'
      if (!permanentMediaHandoffError(failure)) return 'retry'
      reportError(failure)
      return 'invalid'
    }
  })

  function navigateMedia(payload: MediaHandoffPayload) {
    try {
      const target = lockedPage === 'media' || readInitialSharedUiState().detachedPages.includes('media') ? 'media' : 'panel'
      sendMediaHandoff(payload, target, handoffHost)
      if (lockedPage === 'media' || (!lockedPage && target === 'panel')) mediaHandoffs.current?.drain()
      else adapter.openPanel?.(target)
    } catch (failure) { showToast(`无法交接到媒体页：${errorText(failure)}`, { error: true }) }
  }

  const sendLibraryVideoToScene = useEvent(async (asset: AutoSplitRequest['asset']) => navigateMedia({ asset, mediaPage: 'scene' }))

  useEffect(() => {
    if (lockedPage && lockedPage !== 'media') return
    let latest: { id: string; generation: number } | undefined
    const subscription = subscribeMediaHandoffs(lockedPage ?? 'panel', message => {
      if (latest?.id !== message.handoffId) latest = { id: message.handoffId, generation: mediaInput.begin() }
      return receiveMedia(message, latest.generation)
    }, handoffHost)
    mediaHandoffs.current = subscription
    return () => { mediaInput.begin(); subscription.close(); mediaHandoffs.current = undefined }
  }, [lockedPage, mediaInput, receiveMedia, handoffHost])

  useEffect(() => { if (capabilities) mediaHandoffs.current?.drain() }, [capabilities])

  useEffect(() => {
    if (lockedPage && lockedPage !== 'library') return
    const subscription = subscribeLibraryHandoffs(lockedPage ?? 'panel', folderPath => {
      if (!lockedPage) setPageState('library')
      setJumpToFolder(folderPath)
    }, handoffHost)
    return () => subscription.close()
  }, [lockedPage, handoffHost])

  const handleLocalFloatAction = useEvent(async (event: LocalFloatAction) => {
    if (event.action === 'close') return setLesson(null)
    try {
      let asset: AutoSplitRequest['asset'] | undefined
      if (lesson?.vendor === 'local' && lesson.localPath && (!event.assetId || lesson.libraryAssetId === event.assetId)) {
        asset = { id: lesson.libraryAssetId || lesson.id, name: lesson.title, path: lesson.localPath }
      } else if (event.assetId) {
        const { items } = await adapter.request<{ items: LibraryAsset[] }>('/library')
        const item = items.find(item => item.id === event.assetId)
        if (item) asset = { id: item.id, name: item.name, path: item.path }
      }
      if (!asset) throw new Error('找不到对应的素材视频，请回到素材页重试。')
      if (event.action === 'import-timeline') {
        await adapter.host('importFiles', { paths: [asset.path], addToComp: true })
        showToast(`已将「${asset.name}」加入 AE 时间轴`)
      } else if (event.action === 'auto-split') {
        const { mode = 'scene', threshold = 0.32, seconds = 3, folderName = '' } = event
        await autoSplitLibraryVideo({ asset, mode, threshold, seconds, folderName })
      } else if (event.action === 'open-media-scene') await sendLibraryVideoToScene(asset)
    } catch (failure) { reportError(failure) }
  })

  const resumeDelivery = useEvent((job: Job, confirmOnly = false) => runJobAction(async () => {
    const delivery = pendingDelivery(job)
    if (!delivery) return
    attemptedDeliveries.add(job.id)
    try {
      if (confirmOnly && job.deliveryClaim) {
        if (!window.confirm('确认这项任务已经交付？确认后将停止自动交付。')) return
        await confirmDelivery(adapter, job, job.deliveryClaim)
      } else {
        await deliverOnce(adapter, job, () => applyDelivery(job, delivery))
      }
      setDeliveryErrors(previous => previous[job.id] ? { ...previous, [job.id]: '' } : previous)
    } catch (failure) {
      const message = '待交付。' + errorText(failure)
      setDeliveryErrors(previous => ({ ...previous, [job.id]: message }))
      reportError(message)
    }
  }))

  useEffect(() => {
    if (!capabilities || working || jobOperation.running || !jobsInBackground) return
    for (const job of jobs) {
      if (!job.delivery || activeJob(job) || job.deliveryCompleted || job.deliveredToAe || attemptedDeliveries.has(job.id)) continue
      if (job.deliveryClaim) continue
      if (deliveryReady(job)) {
        void resumeDelivery(job)
        break
      }
      attemptedDeliveries.add(job.id)
      if (job.delivery.mode === 'archive') reportError(job.error?.message ||
        (job.state === 'completed' ? '未检测到有效镜头片段，可在「媒体 → 分段」中调低敏感度后重试。' : '自动分段未完成。'))
    }
  }, [capabilities, jobs, working, jobsInBackground, jobOperation, resumeDelivery, attemptedDeliveries, reportError])

  const edit = useCallback((jobId: string, layerId: number, cuts: number[]) => {
    setEdits((previous) => ({ ...previous, [jobId]: { ...previous[jobId], [layerId]: cuts } }))
  }, [])

  const editCues = useCallback((jobId: string, layerId: number, language: string, cues: Cue[]) => {
    setDrafts(previous => ({
      ...previous,
      [jobId]: { ...previous[jobId], [layerId]: { ...previous[jobId]?.[layerId], [language]: cues } },
    }))
  }, [])

  const openJob = useEvent((job: Job) => {
    navigateMedia({ jobId: job.id, mediaPage: pageForJob(job.kind) })
    tasks.ref.current?.close()
  })

  const clearFiles = useEvent(() => {
    setDetached(null)
    try { beginManualMediaInput() } catch (failure) { reportError(failure) }
  })
  const split = useEvent((job: Job, results: SceneResult[]) =>
    runJobAction(() => deliverOnce(adapter, job, () => splitLayers(job, results.filter(row => row.cuts.length)))))
  const applyMarkers = useEvent((job: Job, args: MarkerWriteArgs) => runJobAction(async () =>
    recordDelivery(job, await adapter.host('applyMarkers', { selection: job.selection, ...args }))))
  const captionReceipt = useCallback((jobId: string) => receipts[jobId], [receipts])
  const closeLesson = useCallback(() => setLesson(null), [])
  const notifyLibrary = useEvent((text: string, error?: boolean) => {
    // 预设库自身显示操作回执。离开页面后完成的操作才需要全局通知。
    if (visiblePage !== 'library') showToast(text, { error })
  })
  const libraryActions = useMemo(() => ({
    onJumpedFolder: () => setJumpToFolder(null),
    onToast: notifyLibrary,
    openLocalVideo: ({ id, title, path, poster, previewPath }: LocalFloatingVideo) => setLesson({
      id: 'local:' + id, title, url: '', vendor: 'local', progress: 0, cover: poster, localPath: path, previewPath, libraryAssetId: id,
    }),
  }), [notifyLibrary])

  const openIntegration = useCallback((id: Parameters<typeof launchIntegration>[0]) => {
    settingsDialog.current?.close()
    void launchIntegration(id).catch(reportError)
  }, [reportError])
  const openSettings = () => settingsDialog.current?.showModal()
  const showSwitcher = () => switcher.current?.showModal()
  const home = useEvent((search = false) => {
    setPageState(null)
    if (scroll.current) scroll.current.scrollTop = 0
    if (search) window.requestAnimationFrame(() => {
      const field = appRef.current?.querySelector<HTMLInputElement>('#desk-search')
      field?.focus()
      field?.select()
    })
  })
  useEffect(() => {
    if (lockedPage) return
    function keyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !event.altKey &&
          !event.isComposing && !appRef.current?.querySelector('dialog[open]')) {
        event.preventDefault()
        home(true)
      }
    }
    window.addEventListener('keydown', keyDown)
    return () => window.removeEventListener('keydown', keyDown)
  }, [home, lockedPage])
  const activeTool: DeskId | undefined = visiblePage === 'media' ? mediaIds[mediaPage]
    : visiblePage === 'library' ? (libraryTab === 'all' ? 'assets' : libraryTab)
    : visiblePage === 'tools' ? toolIds[toolTab] : visiblePage === 'curve' ? 'curve'
    : visiblePage === 'tutorials' ? 'lesson' : visiblePage === 'localization' ? 'localize' : undefined
  const recordTool = useEvent((id: DeskId) => desk.record(id))
  useEffect(() => {
    if (activeTool) recordTool(activeTool)
    if (scroll.current) scroll.current.scrollTop = 0
  }, [activeTool, recordTool])
  // 初次打开独立面板时 CEP 事件监听尚未挂上，保留最近一次跳转到该面板完成连接。
  useEffect(() => {
    if (lockedPage !== 'tools' && lockedPage !== 'library') return
    const key = deskTabEvent + '.' + lockedPage
    function receive(target: DeskTarget) {
      if (target.page !== lockedPage || !forPanelHost(target, handoffHost) || Date.now() - target.at > 15000) return
      if (target.page === 'tools' && Object.prototype.hasOwnProperty.call(toolIds, target.tab)) setToolTab(target.tab)
      if (target.page === 'library' && ['all', 'preset', 'effect'].includes(target.tab)) setLibraryTab(target.tab)
    }
    const pending = readJsonPreference<DeskTarget>(key)
    if (pending) receive(pending)
    return onPanelEvent<DeskTarget>(key, receive)
  }, [lockedPage, handoffHost])
  function sendTab(target: DeskTarget) {
    const key = deskTabEvent + '.' + target.page
    writePreference(key, JSON.stringify(target))
    sendPanelEvent(key, target)
  }
  const openTool = useEvent((id: DeskId) => {
    switcher.current?.close()
    if (id === 'link') { desk.record(id); openSettings(); return }
    const media = (Object.keys(mediaIds) as MediaPage[]).find(tab => mediaIds[tab] === id)
    const tool = (Object.keys(toolIds) as ToolTab[]).find(tab => toolIds[tab] === id)
    if (media) {
      if (detachedPages.includes('media')) return navigateMedia({ mediaPage: media })
      setMediaPage(media)
      setPage('media')
    } else if (tool) {
      if (detachedPages.includes('tools')) sendTab({ page: 'tools', tab: tool, hostKey: handoffHost, at: Date.now() })
      else setToolTab(tool)
      setPage('tools')
    } else if (id === 'assets' || id === 'preset' || id === 'effect') {
      const tab = id === 'assets' ? 'all' : id
      if (detachedPages.includes('library')) sendTab({ page: 'library', tab, hostKey: handoffHost, at: Date.now() })
      else setLibraryTab(tab)
      setPage('library')
    } else if (id === 'localize') setPage('localization')
    else if (id === 'lesson') setPage('tutorials')
    else setPage('curve')
  })
  const openShortcut = useEvent((id: Shortcut) => {
    switcher.current?.close()
    if (id === 'blender') return openIntegration(id)
    settingsDialog.current?.close()
    if (mediaShortcut(id)) {
      if (lockedPage !== 'media' && detachedPages.includes('media')) {
        navigateMedia({ mediaPage: id })
      } else {
        setMediaPage(id)
        setPage('media')
      }
    } else setPage(id)
  })
  const activeShortcut = page === 'media' && (mediaPage === 'matte' || mediaPage === 'layers') && rail.includes(mediaPage) ? mediaPage : page
  const navigation = useMemo(() => !lockedPage && <aside className="panel-rail" onClick={event => {
    if ((event.target as Element).closest('button')) switcher.current?.close()
  }}>
    <button type="button" className="rail-brand" data-tip="页面与联动设置" data-tip-fast="" aria-label="打开页面与联动"
      onClick={() => settingsDialog.current?.showModal()}>映</button>
    <nav className="side-nav" aria-label="主要功能">
      {rail.map(key => {
        const { id, icon, label } = railById.get(key)!
        const target = shortcutPage(id)
        if (target !== 'blender' && detachedPages.includes(target)) return null
        return <IconButton key={id} icon={icon} data-tip-fast=""
          label={adapter.openPanel && pageById(id) ? `${label}（右键拆出为独立面板）` : label}
          aria-current={id === activeShortcut ? 'page' : undefined} onClick={() => openShortcut(id)}
          onContextMenu={event => {
            if (!adapter.openPanel || target === 'blender') return
            event.preventDefault()
            switcher.current?.close()
            detachPanel(target)
          }}><span>{label}</span></IconButton>
      })}
    </nav>
    <div className="rail-footer">
      {adapter.openPanel && detachedPages.length > 0 && <IconButton icon="popout" label={`独立面板（已拆出 ${detachedPages.length} 个）`}
        data-tip-fast="" className="rail-util-button" aria-haspopup="dialog" onClick={detach.show}>
        <span className="task-count" aria-hidden="true">{detachedPages.length}</span>
        <span className="sr-only">面板</span>
      </IconButton>}
      {adapter.mode === 'cep' && <IconButton icon="search" label="快找效果与脚本（Ctrl+Space）" data-tip-fast="" className="rail-util-button"
        onClick={() => adapter.summonQuickEffects?.()}><span className="sr-only">快找</span></IconButton>}
      <IconButton icon="tasks" label={jobsRunning ? `任务中心（${jobsRunning} 个进行中）` : '任务中心'}
        data-tip-fast="" className={'tasks-button' + (jobsRunning > 0 ? ' has-running' : '')} aria-haspopup="dialog" onClick={tasks.show}>
        {jobsRunning > 0 && <span className="task-count" aria-hidden="true">{jobsRunning}</span>}
        <span className="sr-only">任务</span>
      </IconButton>
      <IconButton icon="settings" label="设置、外观与存储" data-tip-fast="" className="rail-util-button" aria-haspopup="dialog"
        onClick={() => settingsDialog.current?.showModal()}><span className="sr-only">设置</span></IconButton>
    </div>
  </aside>,
    [lockedPage, rail, detachedPages, activeShortcut, openShortcut, adapter, detachPanel, detach.show, jobsRunning, tasks.show])
  const settings = useMemo(() => {
    const changeRail = (ids: Shortcut[]) => {
      if (!ids.length) return
      setRail(ids)
      writePreference(railKey, JSON.stringify(ids))
    }
    return <dialog ref={settingsDialog} className="detach-dialog ying-settings" aria-label="设置">
      <div className="card-heading"><h2>设置</h2>
        <form method="dialog"><IconButton type="submit" icon="close" label="关闭设置" className="quiet" /></form></div>
      <DeskStyles desk={desk} plain={plain} />
      <div className="ying-options">
        <IconButton icon="spark" label="主题与背景" onClick={theme.show}>主题</IconButton>
        <IconButton icon="package" label="模型换盘与缓存管理" onClick={storage.show}>模型与缓存</IconButton>
        <IconButton icon="clock" label="工程计时与时钟设置" onClick={timer.show}>计时</IconButton>
        <IconButton icon="layers" label="独立面板管理" onClick={detach.show}>面板</IconButton>
      </div>
      <div className="card-heading"><h2>联动</h2></div>
      <div className="ying-options">{([['blender', 'Blender'], ['anchors', '角色锚点'], ['editors', 'PR / 剪映'], ['scripts', '脚本目录']] as const)
        .map(([id, label]) => <button key={id} onClick={() => openIntegration(id)}>{label}</button>)}</div>
      <div className="card-heading"><h2>快捷导航</h2><button className="quiet" onClick={() => changeRail(defaultRail)}>恢复默认</button></div>
      <div className="ying-rail-list">{[...rail, ...railItems.map(p => p.id).filter(id => !rail.includes(id))].map((id, i) => {
        const item = railById.get(id)!
        const pinned = i < rail.length
        const move = (by: number) => {
          const next = [...rail]
          next.splice(i, 1)
          next.splice(i + by, 0, id)
          changeRail(next)
        }
        return <div key={id}>
          <button className="quiet" onClick={() => openShortcut(id)}><Icon name={item.icon}/>{item.label}</button>
          {pinned && <><IconButton icon="up" label={'上移' + item.label} className="quiet" disabled={!i} onClick={() => move(-1)} />
            <IconButton icon="down" label={'下移' + item.label} className="quiet" disabled={i === rail.length - 1} onClick={() => move(1)} /></>}
          <IconButton icon={pinned ? 'check' : 'add'} aria-pressed={pinned} label={(pinned ? '隐藏' : '固定') + item.label}
            disabled={pinned && rail.length === 1} onClick={() => changeRail(pinned ? rail.filter(key => key !== id) : [...rail,id])} />
        </div>
      })}</div>
    </dialog>
  }, [desk.style, plain, timer.show, rail, openShortcut, openIntegration, theme.show, storage.show, detach.show])

  const background = useMemo(() => <>
    {!clockHasOwnBackdrop && <AppearanceBackdrop state={appearance.state} url={appearance.backdropUrl}
      onError={appearance.handleBackdropError} onReady={appearance.handleBackdropReady} />}
    <DelayedTips />
    {adapter.mode === 'mock' && <QuickEffectPreview adapter={adapter} summonRef={previewQuick} />}
  </>, [clockHasOwnBackdrop, appearance, adapter])
  const preferences = useMemo(() => <>
    <AppearanceDialog open={theme.open} dialogRef={theme.ref} adapter={adapter} appearance={appearance}
      saveError={sharedSaveError?.fields.includes('appearance') ? sharedSaveError.text : undefined} onClose={theme.onClose} />
    <StorageDialog open={storage.open} dialogRef={storage.ref} adapter={adapter} ready={!!capabilities} onClose={storage.onClose} onToast={showToast} />
  </>, [theme, storage, adapter, appearance, sharedSaveError, capabilities, showToast])

  return <div ref={appRef} data-desk={desk.style} className={'app ying-desk' + (adapter.mode === 'mock' ? ' is-mock' : '') + (lockedPage ? ' is-standalone' : '')}>
    {background}
    {adapter.mode === 'mock' && <header className="mock-chrome">
      <span className="mock-chrome-brand"><span className="mock-chrome-dot" aria-hidden="true" />{lockedPage ? activePageMeta.panelName : 'AeLocalizer · 映'}</span>
      <span className="mock-chrome-badge">{lockedPage ? '独立可停靠面板预览' : '浏览器模拟 · Ctrl+Space'}</span>
    </header>}
    {!lockedPage && <dialog ref={switcher} className="desk-switcher" aria-label="快捷导航">
      <div className="card-heading"><h2>快捷导航</h2>
        <form method="dialog"><IconButton type="submit" icon="close" label="关闭导航" className="quiet" /></form>
      </div>
      {navigation}
    </dialog>}
    <div className="desk-shell">
    {!lockedPage && desk.style === 'c' && <nav className="desk-side" aria-label="工作台导航">
      <button onClick={() => home()} aria-pressed={atHome}><Glyph name="home"/>首页</button>
      <button onClick={() => openTool('matte')} aria-pressed={visiblePage === 'media'}><Glyph name="video"/>媒体</button>
      <button onClick={() => openTool('curve')} aria-pressed={visiblePage === 'curve'}><Glyph name="curve"/>动画</button>
      <button onClick={() => openTool('assets')} aria-pressed={visiblePage === 'library'}><Glyph name="assets"/>资源</button>
      <button onClick={() => openTool('organize')} aria-pressed={visiblePage === 'tools'}><Glyph name="organize"/>工程</button>
      <button onClick={openSettings} aria-label="设置"><Glyph name="settings"/></button>
    </nav>}
    <div className="desk-stack" data-workspace={visiblePage}>
    {!lockedPage && activeTool && <header className="desk-bar">
      <button aria-label="返回首页" onClick={() => home()}><Glyph name="back" size={19} /></button>
      <h1>{visiblePage === 'library' ? deskName(activeTool) : activePageMeta.label}</h1>
      <span className="desk-context" ref={setTitleSlot} />
      {openQuick && (visiblePage === 'library' || visiblePage === 'media') && <button aria-label="快找效果与脚本（Ctrl+Space）"
        data-tip="快找效果与脚本（Ctrl+Space）" onClick={openQuick}><Glyph name="search" /></button>}
      <button aria-label={desk.pins.includes(activeTool) ? '取消固定' : '固定到常用工具'} aria-pressed={desk.pins.includes(activeTool)}
        disabled={desk.pins.length >= 8 && !desk.pins.includes(activeTool)} onClick={() => desk.pin(activeTool)}
        title={deskName(activeTool)}><Glyph name="pin" /></button>
      <button aria-label="快捷导航" onClick={showSwitcher}><Glyph name="grid" size={18}/></button>
    </header>}
    {lockedPage && <div className="standalone-bar">
      <span className="standalone-title">
        <Icon name={activePageMeta.icon} />
        <span>{activePageMeta.label}</span>
      </span>
      <div className="standalone-actions">
        {jobsInBackground && <IconButton icon="tasks" label="任务中心" className="quiet" aria-haspopup="dialog" onClick={tasks.show} />}
        {openQuick && <IconButton icon="search" label="快找效果与脚本（Ctrl+Space）" className="quiet"
          onClick={openQuick}><span>快找</span></IconButton>}
        <IconButton icon="spark" label="切换主题、亮暗模式与壁纸磨砂" className="quiet" onClick={theme.show} />
        <IconButton icon="left" label={`将「${activePageMeta.label}」恢复回主面板并关闭此独立窗口`} className="quiet"
          onClick={() => restorePanel(lockedPage, true)}>归位主面板</IconButton>
      </div>
    </div>}
    <div className="workspace-scroll" ref={scroll}>
    <main className={'workspace workspace-' + (atHome ? 'home' : page)}>
      {showSharedSaveError && <Notice>共享状态尚未保存，面板会自动重试：{sharedSaveError.text}</Notice>}
      {connectionError && <div className="connection-error">
        <Notice error>{connectionError}</Notice>
        <IconButton icon="retry" label="重新连接" onClick={reconnect} />
      </div>}
      {atHome && <Home key={desk.style} desk={desk} selection={selection} settings={openSettings} open={openTool}
        openQuick={openQuick} plain={plain} backdrop={plain || appearance.backdropUrl ? theme.show : undefined}
        menu={showSwitcher} refresh={refresh} refreshing={refreshing} />}
      {visiblePage === 'localization' && <>
        {localizationReadError && <Notice error>{localizationReadError}</Notice>}
        <Localization adapter={adapter} request={capabilities ? adapter.request : undefined} capabilities={capabilities} state={localization} updateState={updateEngine}
          selection={selection} refresh={refresh} refreshing={refreshing} />
      </>}
      {visiblePage === 'media' && <Media adapter={adapter} capabilities={capabilities} page={mediaPage} primaryPage={primaryMediaPage.current} deskStyle={desk.style}
        hasBackdrop={plain || Boolean(appearance.backdropUrl)}
        changePage={setMediaPage} job={mediaJob}
        jobs={history} selection={(mediaPage === 'matte' ? detachedMatte : detached) ?? selection} detached={!!detached}
        selectFiles={selectFiles} clearFiles={clearFiles} range={range} changeRange={setRange} refresh={refresh} refreshing={refreshing}
        submit={submit} jobAction={changeJob} working={working} edits={edits} edit={edit} split={split}
        samplingAudio={samplingAudio} renderingExport={renderingExport} applyMarkers={applyMarkers}
        importOutputs={importOutputs} writeSubtitleTracks={writeSubtitleTracks} translateCaptions={translateCaptions}
        captionReceipt={captionReceipt} saveFiles={saveFiles} saveClipsToFolder={saveClipsToFolder} drafts={drafts} editCues={editCues}
        autoApplyVisual={autoApplyVisual} changeAutoApplyVisual={setAutoApplyVisual}
        error={(jobError?.page === mediaPage ? jobError.text : '') ||
          (mediaJob && pendingDelivery(mediaJob) && deliveryErrors[mediaJob.id]) || jobReadError}
        applied={mediaJob && receipts[mediaJob.id]}
        removeJob={removeJob} />}
      {visiblePage === 'tutorials' && <Tutorials adapter={adapter} ready={!!capabilities} open={setLesson} activeLesson={lesson}
        suspended={taskOpen || theme.open || storage.open || !!lesson} />}
      {visiblePage === 'library' && <Library {...libraryActions} initialCategory={libraryTab} onCategory={setLibraryTab} adapter={adapter} ready={!!capabilities} selection={selection}
        canRenderPresetPreview={capabilities?.library?.renderPresetPreview?.available ?? false}
        onAutoSplitVideo={autoSplitLibraryVideo} onSendVideoToScene={sendLibraryVideoToScene}
        activeSplitJob={activeSplitJob} reloadRevision={libraryReloadRev} jumpToFolder={jumpToFolder} />}
      {(visiblePage === 'tools' || visiblePage === 'curve') && <Tools key={page} curvePage={page === 'curve'}
        initialTool={toolTab} onTool={setToolTab} titleSlot={titleSlot}
        host={adapter.host} request={capabilities ? adapter.request : undefined} selection={selection} refresh={refresh} />}
      {visiblePage === 'clock' && <ClockStudio adapter={adapter} ready={Boolean(capabilities)} selection={selection}
        standalone plain={plain} onVideoState={onClockVideoState} videoGrant={clockVideoGrant} />}
    </main>
    </div>
    {!lockedPage && <DeskFooter home={atHome} open={openTool} running={jobsRunning} tasks={tasks.show} timer={timer.show} />}
    </div>
    </div>
    <dialog className="desk-timer" ref={timer.ref} onClose={timer.onClose} aria-label="工程计时">
      <div className="card-heading"><h2>工程计时</h2>
        <form method="dialog"><IconButton type="submit" icon="close" label="关闭计时" className="quiet" /></form>
      </div>
      {timer.open && <><TimerControls /><ClockStudio adapter={adapter} ready={Boolean(capabilities)} selection={selection}
        plain={plain} onVideoState={onClockVideoState} videoGrant={clockVideoGrant} /></>}
    </dialog>
    {lesson && <LessonPlayer key={lesson.id} adapter={adapter} lesson={lesson} close={closeLesson} open={setLesson} onLocalAction={handleLocalFloatAction} />}
    {toast && <div className={'app-toast' + (toast.error ? ' is-error' : '')} role="status" aria-live="polite">
      <span className="app-toast-text">{toast.text}</span>
      <span className="app-toast-actions">
        {toast.actionLabel && toast.onAction && <button type="button" className="primary" onClick={() => {
          setToast(null)
          toast.onAction?.()
        }}>{toast.actionLabel}</button>}
        <IconButton icon="close" label="关闭提示" className="quiet" onClick={() => setToast(null)} />
      </span>
    </div>}
    {settings}
    {preferences}
    <dialog ref={detach.ref} className="detach-dialog" aria-labelledby="detach-title" onClose={detach.onClose}>
      <div className="card-heading">
        <h2 id="detach-title">独立面板管理</h2>
        <form method="dialog"><IconButton type="submit" icon="close" label="关闭面板管理窗口" className="quiet" /></form>
      </div>
      {detach.open && <><p className="detach-hint">点击功能可拆出独立面板，再点一次归位。</p>
      <div className="detach-grid">
        {pages.filter(item => item.id !== 'clock' || detachedPages.includes('clock')).map(({ id, icon, panelName, desc }) => {
          const isDetached = detachedPages.includes(id)
          return <button key={id} type="button" className={'detach-card' + (isDetached ? ' is-detached' : '')}
            onClick={() => {
              detach.ref.current?.close()
              if (isDetached) restorePanel(id)
              else detachPanel(id)
            }}>
            <span className="detach-card-icon"><Icon name={icon} /></span>
            <span className="detach-card-text">
              <strong>{panelName}</strong>
              <small>{desc}</small>
            </span>
            <span className="detach-card-badge">{isDetached ? '已拆出 · 归位' : '拆出'}</span>
          </button>
        })}
      </div>
      {detachedPages.length > 0 && <div className="button-row" style={{ marginTop: 10, justifyContent: 'flex-end' }}>
        <IconButton icon="retry" className="primary" label="全部恢复回主面板" onClick={() => { detach.ref.current?.close(); restorePanel('all') }}>
          全部归位
        </IconButton>
      </div>}</>}
    </dialog>
    <dialog ref={tasks.ref} className="task-dialog" aria-labelledby="tasks-title" onClose={tasks.onClose}>
      <div className="card-heading">
        <h2 id="tasks-title">任务</h2>
        {jobsRunning > 0 && <span className="status-tag running">{jobsRunning} 个进行中</span>}
        <form method="dialog"><IconButton type="submit" icon="close" label="关闭任务区" className="quiet" /></form>
      </div>
      {taskOpen && <>{jobReadError && <Notice error>{jobReadError}</Notice>}
      {jobError?.page === 'tasks' && <Notice error>{jobError.text}</Notice>}
      {!jobs.length && <Notice>暂无任务。</Notice>}
      {jobs.length > 0 && <ul className="job-list">
        {jobs.map((job) => <JobRow key={job.id} job={job} receipt={receipts[job.id]}
          deliveryError={pendingDelivery(job) && deliveryErrors[job.id]}
          working={working} openJob={openJob} changeJob={changeJob} resumeDelivery={resumeDelivery} />)}
      </ul>}</>}
    </dialog>
  </div>
}

const JobRow = memo(function JobRow({ job, receipt, deliveryError, working, openJob, changeJob, resumeDelivery }: {
  job: Job; receipt?: ApplyReceipt; deliveryError?: string; working: boolean
  openJob(job: Job): void; changeJob(id: string, action: 'cancel' | 'retry'): Promise<void>
  resumeDelivery(job: Job, confirmOnly?: boolean): Promise<void>
}) {
  const pending = deliveryReady(job)
  const delivered = receipt || job.deliveredToAe
  const updatedMatte = receipt?.matteReplaced || job.delivery?.mode === 'replaceMatte' && job.deliveredToAe
  return <li>
    <div className="job-title">
      <div className="job-description">
        <strong>{jobNames[job.kind]}</strong>
        {job.selection.composition?.name && <small className="ellipsis">{job.selection.composition.name}</small>}
        {(job.kind === 'enhance' || job.kind === 'audio') && activeJob(job) &&
          <small className="job-stage"><JobStatus job={job} /></small>}
      </div>
      {activeJob(job) ? <Progress job={job} /> :
        <span className={'status-tag' + (job.state === 'failed' ? ' failed' : receipt ? ' running' : '')}>
          {pending ? '待交付' : delivered ? job.kind === 'sceneDetection' ? '已分段' : updatedMatte ? '已更新图层'
            : job.options.retouch ? '仅导入项目' : '已写入 AE'
            : job.deliveryCompleted && job.delivery?.mode === 'archive' ? '已归档' : jobState[job.state]}
        </span>}
      <div className="job-actions">
        <IconButton icon="eye" className="quiet" label={job.state === 'completed' ? '查看结果' : '查看任务'} onClick={() => openJob(job)} />
        {pending && <IconButton icon="retry" label="核对并交付" disabled={working} onClick={() => void resumeDelivery(job)} />}
        {pending && job.deliveryClaim && <IconButton icon="save" label="确认已交付" disabled={working} onClick={() => void resumeDelivery(job, true)} />}
        {activeJob(job) && <IconButton icon="stop" className="quiet" label="取消任务" disabled={working} onClick={() => void changeJob(job.id, 'cancel')} />}
        {(job.state === 'failed' || job.state === 'canceled') &&
          <IconButton icon="retry" className="quiet" label="重试任务" disabled={working} onClick={() => void changeJob(job.id, 'retry')} />}
      </div>
    </div>
    {job.error && <Notice error>{job.error.message}</Notice>}
    {deliveryError && <Notice error>{deliveryError}</Notice>}
    {pending && job.deliveryClaim && !deliveryError && <Notice>交付结果尚未确认，请先检查 AE 或素材库，避免重复写入。</Notice>}
  </li>
})

function NoHost() {
  const mock = new URL(window.location.href)
  mock.searchParams.set('mock', '1')
  return <main className="workspace no-host">
    <div className="no-host-card">
      <div className="wordmark"><span className="brand-icon" aria-hidden="true">映</span><span>AeLocalizer</span></div>
      <h1>请在 After Effects 中打开面板</h1>
      <p>当前未检测到 After Effects 宿主环境。你可以在浏览器模拟模式下预览全部页面与交互。</p>
      <DelayedTips />
      <IconLink icon="open" label="打开浏览器模拟" className="primary" href={mock.href}>打开浏览器模拟</IconLink>
    </div>
  </main>
}

class PanelErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null }

  static getDerivedStateFromError(failure: unknown) {
    return { error: errorText(failure) || '未知界面错误' }
  }

  render() {
    if (this.state.error === null) return this.props.children
    return <main className="workspace no-host">
      <div className="no-host-card">
        <h1>面板渲染中断</h1>
        <Notice error>{this.state.error}</Notice>
        <IconButton icon="retry" className="primary" label="重新渲染面板" onClick={() => {
          resetSharedUiCache()
          resetSelectionCache()
          resetProjectTimerCache()
          this.setState({ error: null })
        }}>重新渲染面板</IconButton>
      </div>
    </main>
  }
}

const quickEffectsView = pickerView()
if (quickEffectsView) document.documentElement.dataset.quickEffects = 'native'
createRoot(document.getElementById('root')!).render(<PanelErrorBoundary>{quickEffectsView
  ? <><DelayedTips /><NativeQuickEffectWindow view={quickEffectsView} /></>
  : adapter?.extensionId === brushId ? <><DelayedTips /><NativeBrushWindow /></>
  : adapter ? <App adapter={adapter} /> : <NoHost />}</PanelErrorBoundary>)
