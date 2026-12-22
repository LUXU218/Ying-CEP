import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { Adapter, HostSample, Selection, TimerAuthority, TimerCheckpointRequest, TimerControlRequest, TimerLeaseRequest } from './types'
import { newPanelOperationId, onPanelEvent, panelOutbox } from './panel-events'
import { readJsonPreference, readPreference, writePreference } from './preferences'
import { monotonicWallTime, readConfirmedUiState, readInitialSharedUiState, registerBeforeFlushHook, withTimeout } from './panel-sync'

interface ProjectTimeEntry {
  key: string
  name: string
  path: string | null
  totalSeconds: number
  lastComp?: string
  updatedAt: number
}
interface Ledger {
  projects: Record<string, ProjectTimeEntry>
  daily: Record<string, number>
}
interface TimerSnapshot {
  identity: ReturnType<typeof projectIdentity>
  compName: string
  ledger: Ledger
  cursor: number
  sessionId: string
  sessionEpoch: number
  sessionSeconds: number
  paused: boolean
}

const legacyKey = 'aelocalizer-cep-project-time-v1'
const migratedKey = `${legacyKey}.migrated`
const pollMs = 1500, hostTimeoutMs = 1800, maxSampleGapMs = 2800
const maxProjects = 40, maxDays = 30, maxLedgerBytes = 26_000
const safeNumber = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER
const stamp = (value: unknown) => safeNumber(value) && Number.isInteger(value) ? value : 0
const validCommitToken = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 128
const dict = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}

const recent = (projects: ProjectTimeEntry[]) => projects.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, maxProjects)
function normalizeLedger(source: Record<string, unknown>): Ledger {
  const projects: ProjectTimeEntry[] = []
  for (const [key, item] of Object.entries(dict(source.projects))) {
    if (!key.startsWith('path:') && !key.startsWith('session:')) continue
    const row = dict(item)
    if (typeof row.name !== 'string' || (row.path !== null && typeof row.path !== 'string') ||
        !safeNumber(row.totalSeconds) || !safeNumber(row.updatedAt)) continue
    projects.push({ key, name: row.name.slice(0, 160), path: row.path, totalSeconds: row.totalSeconds, updatedAt: row.updatedAt,
      lastComp: typeof row.lastComp === 'string' ? row.lastComp.slice(0, 120) : undefined })
  }
  return {
    projects: Object.fromEntries(recent(projects).map(row => [row.key, row])),
    daily: Object.fromEntries(Object.entries(dict(source.daily)).filter(([key, seconds]) => /^\d{4}-\d{2}-\d{2}$/.test(key) && safeNumber(seconds))
      .sort(([a], [b]) => b.localeCompare(a)).slice(0, maxDays)) as Ledger['daily'],
  }
}
function encodeCheckpoint({ ledger, sessionId, sessionEpoch, sessionSeconds, paused, identity, compName }: TimerSnapshot, cursor: number) {
  const timer = { cursor, sessionId, sessionEpoch, sessionSeconds, paused, path: identity.path, compName }
  const projects: Record<string, Omit<ProjectTimeEntry, 'key'>> = {}
  for (const { key, ...row } of recent(Object.values(ledger.projects))) projects[key] = row
  const result = { timer, daily: ledger.daily, projects }
  const encoder = new TextEncoder()
  const bytes = (value: object) => encoder.encode(JSON.stringify(value)).length
  if (bytes(result) <= maxLedgerBytes) return result
  // 超限时按新近程度保留能放下的记录。空对象已含括号，首条记录不需要逗号。
  let remaining = maxLedgerBytes - bytes({ ...result, projects: {} }) + 1
  for (const [key, row] of Object.entries(projects)) {
    const size = bytes({ [key]: row }) - 1
    if (size > remaining) delete projects[key]
    else remaining -= size
  }
  return result
}
function todayKey(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}
function projectIdentity(project?: Selection['project'], compName?: string) {
  const sessionId = typeof project?.sessionId === 'string' ? project.sessionId.trim().slice(0, 256) : ''
  const path = typeof project?.path === 'string' ? project.path.trim() || null : null
  if (sessionId && path) return { sessionId, key: 'path:' + path.toLowerCase(), name: (path.split(/[\\/]/).pop() || path).slice(0, 160), path }
  if (sessionId) return { sessionId, key: 'session:' + sessionId,
    name: compName ? `未保存工程 · ${compName}`.slice(0, 160) : '未保存 AE 工程', path: null }
  return { sessionId: '', key: 'idle:ae', name: '等待连接 AE 工程', path: null }
}

function decodeCheckpoint(raw: unknown, authority?: TimerAuthority): TimerSnapshot {
  const source = dict(raw), timer = dict(source.timer)
  const compName = typeof timer.compName === 'string' ? timer.compName : ''
  const sessionId = typeof timer.sessionId === 'string' ? timer.sessionId.slice(0, 256) : ''
  const path = typeof timer.path === 'string' ? timer.path : null
  return {
    ledger: normalizeLedger(source), identity: projectIdentity({ sessionId, path }, compName), compName, sessionId,
    cursor: authority?.cursor ?? stamp(timer.cursor), sessionEpoch: stamp(timer.sessionEpoch), paused: authority?.paused ?? timer.paused === true,
    sessionSeconds: safeNumber(timer.sessionSeconds) ? timer.sessionSeconds : 0,
  }
}

let snapshot: (TimerSnapshot & { error: string; warning: string }) | undefined
const listeners = new Set<() => void>()
function getSnapshot() {
  if (!snapshot) {
    let raw: unknown = readInitialSharedUiState().projectTime
    if (!raw && !readPreference(migratedKey)) raw = readJsonPreference(legacyKey)
    snapshot = { ...decodeCheckpoint(raw), error: '', warning: '' }
  }
  return snapshot
}
function publishTimer(next: TimerSnapshot, error = '', warning = snapshot?.warning ?? '') {
  if (next === snapshot && error === snapshot.error && warning === snapshot.warning) return
  snapshot = { ...next, error, warning }
  for (const listener of listeners) listener()
}
function subscribeTimer(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function resetProjectTimerCache() { snapshot = undefined }

type IdentityRead = { project: Selection['project']; compName: string }
type Point = HostSample & { sessionId: string }
type Checkpoint = { id: string; at: number; workspaceEpoch: string; migration?: true; body: TimerCheckpointRequest }
type Control = { id: string; at: number; body: TimerControlRequest }
const checkpoints = panelOutbox<Checkpoint>('timer-checkpoint-pending')
const controls = panelOutbox<Control>('timer-control-pending')
type RetiredStream = { clientId: string; workspaceEpoch: string; commandStreamEpoch: string; confirmed?: true }
const retiredStreams = panelOutbox<RetiredStream>('timer-control-retired')
const streamEpochOf = (body: TimerControlRequest) => body.commandStreamEpoch ?? `${body.expectedWorkspaceEpoch}:initial`
const streamId = (clientId: string) => /^[a-z0-9-]+$/.test(clientId)
const retiredWarning = '旧工程计时命令流缺少前序或已失效，未确认的操作已丢弃。工程采样不受影响，如需该操作请重新执行。'
const byOrder = (a: { id: string; at: number }, b: { id: string; at: number }) => a.at - b.at || a.id.localeCompare(b.id)
const orderedNow = () => Math.floor(monotonicWallTime() * 1000)
type ControlInput = { action: 'pause' | 'resume' | 'reset' } | { action: 'removeProject'; projectKey: string }
let command: ((input: ControlInput | { action: 'togglePause' }) => void) | undefined

type TimerConflict = { status: 409; code: string; data?: TimerAuthority }
function conflict(error: unknown, ...codes: string[]): error is TimerConflict {
  const failure = error as TimerConflict
  return failure?.status === 409 && codes.includes(failure.code)
}

function nextSnapshot(state: TimerSnapshot, sample: IdentityRead, endpoint: HostSample, previous: Point | undefined): TimerSnapshot {
  const compName = sample.compName.slice(0, 120), identity = projectIdentity(sample.project, compName)
  const sameSession = state.sessionId === identity.sessionId
  const gap = previous ? endpoint.capturedAt - previous.capturedAt : 0
  const elapsed = !state.paused && identity.sessionId && sameSession && previous?.sessionId === identity.sessionId &&
    gap > 0 && gap <= maxSampleGapMs ? gap / 1000 : 0
  const unsavedKey = 'session:' + identity.sessionId
  const prior = identity.path ? state.ledger.projects[unsavedKey] : undefined
  if (!prior && !elapsed && sameSession && compName === state.compName && identity.path === state.identity.path) return state

  let { projects, daily } = state.ledger
  if (prior || elapsed) {
    const existing = projects[identity.key]
    projects = { ...projects, [identity.key]: {
      key: identity.key, name: identity.name, path: identity.path, lastComp: compName || existing?.lastComp || prior?.lastComp,
      totalSeconds: (existing?.totalSeconds ?? 0) + (prior?.totalSeconds ?? 0) + elapsed,
      updatedAt: elapsed ? endpoint.capturedAt : Math.max(existing?.updatedAt ?? 0, prior?.updatedAt ?? 0),
    } }
    if (prior) delete projects[unsavedKey]
  }
  if (elapsed) {
    const day = todayKey(new Date(endpoint.capturedAt))
    daily = { ...daily, [day]: (daily[day] ?? 0) + elapsed }
    if (!(day in state.ledger.daily)) {
      const days = Object.keys(daily)
      if (days.length > maxDays) delete daily[days.sort()[0]]
    }
  }
  // 未保存工程首次落盘只迁移归档键，保留本次会话。
  return { ...state, identity, compName, sessionId: identity.sessionId, ledger: { projects, daily },
    sessionEpoch: sameSession ? state.sessionEpoch : endpoint.seq,
    sessionSeconds: (sameSession ? state.sessionSeconds : 0) + elapsed }
}

export function useProjectTimerTracker(adapter: Adapter, ready: boolean) {
  useEffect(() => {
    if (!ready) return
    const clientId = newPanelOperationId()
    let commandClient = clientId, commandEpoch: string | undefined, commandSequence = 0, lastControlOrder = 0
    let migrationConfirmed = false, controlWarning = ''
    let ownStream: TimerAuthority | undefined, authority: TimerAuthority | undefined
    let active = true, leaving = false, deferredWake = false
    let visibilityGen = 0, timer = 0, busy: Promise<boolean> | undefined
    let renewLease = true, retireBusy = false, previous: Point | undefined
    let identityFloor = monotonicWallTime(), lastSampleSeq = 0
    const eligible = (generation = visibilityGen) => generation === visibilityGen && active && !leaving && !document.hidden
    const request = (route: 'lease' | 'checkpoint' | 'control', body: TimerLeaseRequest | TimerCheckpointRequest | TimerControlRequest) =>
      withTimeout(adapter.request<TimerAuthority>('/workspace/timer-' + route, 'POST', body, { retryable: true, timeoutMs: 2600 }), 2800)
    function invalidateInterval(renew = false) {
      previous = undefined
      identityFloor = monotonicWallTime()
      if (renew) renewLease = true
    }
    function adopt(raw: TimerAuthority, ownCheckpoint = false) {
      if (!raw?.workspaceEpoch || !Number.isSafeInteger(raw.cursor) || !validCommitToken(raw.projectTimeCommitToken)) {
        throw new Error('本机服务未返回有效的计时状态。')
      }
      // 续租可复用已解码的账本，回滚后游标可能相同，提交令牌仍会变化。
      const newWorkspace = raw.workspaceEpoch !== authority?.workspaceEpoch
      const changed = newWorkspace || raw.projectTimeCommitToken !== authority?.projectTimeCommitToken ||
        raw.cursor !== authority.cursor || raw.paused !== authority.paused
      if (newWorkspace || raw.epoch !== authority?.epoch || raw.ownerId !== authority?.ownerId || (changed && !ownCheckpoint)) invalidateInterval()
      authority = raw
      if (active) publishTimer(changed || !snapshot ? decodeCheckpoint(raw.projectTime, raw) : snapshot, '', controlWarning)
    }
    async function syncLease() {
      const generation = visibilityGen
      const pending = controls.entries()
      const raw = await request('lease', { clientId })
      adopt(raw)
      ownStream = raw
      renewLease = generation !== visibilityGen
      inspectStream(clientId, raw, pending)
    }
    const matches = (body: TimerControlRequest, stream: RetiredStream) => body.clientId === stream.clientId &&
      body.expectedWorkspaceEpoch === stream.workspaceEpoch && streamEpochOf(body) === stream.commandStreamEpoch
    function retire(stream: RetiredStream) {
      // 先记录命令流已作废，避免其他面板继续发送手头的旧队列。
      if (!retiredStreams.read(stream.clientId)) retiredStreams.put(stream.clientId, stream)
      controlWarning = retiredWarning
      invalidateInterval(true)
      if (active) publishTimer(getSnapshot(), snapshot?.error, controlWarning)
      for (const entry of controls.entries()) if (matches(entry.body, stream)) controls.remove(entry.id)
      void retireOnServer()
    }
    function inspectStream(owner: string, raw: TimerAuthority, beforeRequest: Control[]) {
      const expected = stamp(raw.nextExpectedSeq)
      if (!beforeRequest.length || !expected || !streamId(owner) || !raw.commandStreamEpoch) return
      const stream = { clientId: owner, workspaceEpoch: raw.workspaceEpoch, commandStreamEpoch: raw.commandStreamEpoch }
      const missingPredecessor = (entries: Control[]) => {
        const pending = entries.filter(entry => matches(entry.body, stream))
        return pending.length > 0 && pending.every(({ body }) => (body.clientCommandSeq ?? 0) > expected)
      }
      // 请求期间其他面板可能刚确认前序命令，只有前后都缺失才废弃命令流。
      if (missingPredecessor(beforeRequest) && missingPredecessor(controls.entries())) retire(stream)
    }
    async function retireOnServer() {
      if (retireBusy || !active) return
      retireBusy = true
      try {
        for (const stream of retiredStreams.entries()) {
          if (!active) break
          if (stream.confirmed || !streamId(stream.clientId)) continue
          try {
            const raw = await request('lease', { clientId: stream.clientId, resetCommandStream: true,
              expectedWorkspaceEpoch: stream.workspaceEpoch, commandStreamEpoch: stream.commandStreamEpoch })
            if (raw.workspaceEpoch !== stream.workspaceEpoch || !raw.commandStreamEpoch || raw.commandStreamEpoch === stream.commandStreamEpoch ||
                raw.nextExpectedSeq !== 1 || raw.stagedSeqs?.length !== 0) throw new Error('未收到对应的工程计时命令流回执。')
          } catch (error) {
            if (!conflict(error, 'workspace_epoch_mismatch', 'timer_command_stream_mismatch')) {
              console.warn('Timer stream reset deferred', error)
              continue
            }
          }
          retiredStreams.put(stream.clientId, { ...stream, confirmed: true })
        }
      } catch (error) { console.warn('Cannot persist the timer stream reset, keeping it pending', error) }
      finally { retireBusy = false }
    }
    function confirmMigration() {
      migrationConfirmed = true
      writePreference(migratedKey, '1')
    }
    async function sendCheckpoint({ id, workspaceEpoch, body, migration }: Checkpoint) {
      let ack: TimerAuthority
      try { ack = await request('checkpoint', body) }
      catch (error) {
        if (!conflict(error, 'timer_lease_stale', 'workspace_epoch_mismatch', 'receipt_expired')) throw error
        // 被拒的检查点不能换用新租约重发。
        checkpoints.remove(id)
        invalidateInterval(true)
        const live = error.data
        if (!live) await syncLease()
        else {
          adopt(live)
          if (migration && live.workspaceEpoch === workspaceEpoch && live.cursor === body.nextCursor &&
              JSON.stringify(decodeCheckpoint(live.projectTime)) === JSON.stringify(decodeCheckpoint(body.projectTime))) confirmMigration()
        }
        return false
      }
      if (ack?.workspaceEpoch !== workspaceEpoch) throw new Error('未收到对应的工程计时工作区回执。')
      const rotated = ack.cursorRotated && ack.cursor === 0 && ack.epoch !== body.epoch
      if (!rotated && (ack.commandId !== id || ack.cursor !== body.nextCursor)) throw new Error('未收到对应的工程计时检查点回执。')
      adopt(ack, !rotated)
      if (migration && !rotated) confirmMigration()
      checkpoints.remove(id)
      return !rotated
    }
    async function drain() {
      // 只用原租约和提交令牌恢复检查点。
      for (const entry of checkpoints.entries().sort(byOrder)) {
        if (!active) return false
        if (entry.workspaceEpoch && entry.body?.expectedWorkspaceEpoch === entry.workspaceEpoch &&
            validCommitToken(entry.body.expectedProjectTimeCommitToken)) await sendCheckpoint(entry)
        else {
          checkpoints.remove(entry.id)
          invalidateInterval(true)
        }
      }
      const batch = controls.entries().sort(byOrder)
      if (!batch.length) return true
      let staged = false, syncControls = false
      for (const { id, body } of batch) {
        if (!active) return false
        const { clientId: owner, expectedWorkspaceEpoch: workspaceEpoch } = body
        if (!workspaceEpoch || !body.clientCommandSeq || !owner || !streamId(owner)) {
          controls.remove(id)
          syncControls = true
          continue
        }
        const retired = retiredStreams.read(owner)
        if (retired && matches(body, retired)) { controls.remove(id); continue }
        const pending = batch.length === 1 ? batch : controls.entries()
        let ack: TimerAuthority | undefined
        try {
          ack = await request('control', body)
          if (ack?.commandId !== id || ack.workspaceEpoch !== workspaceEpoch || ack.commandStreamEpoch !== streamEpochOf(body) ||
              (ack.status !== 'staged' && ack.status !== 'applied')) throw new Error('未收到对应的工程计时控制回执。')
          if (ack.status === 'applied') {
            if (owner === commandClient && !retiredStreams.read(owner)) controlWarning = ''
            adopt(ack)
            controls.remove(id)
            syncControls = true
            continue
          }
        } catch (error) {
          if (!conflict(error, 'workspace_epoch_mismatch', 'receipt_expired', 'timer_command_conflict',
            'timer_command_stream_mismatch', 'timer_queue_full')) throw error
          ack = error.data
          if (error.code !== 'timer_queue_full') {
            if (error.code === 'timer_command_stream_mismatch') retire({ clientId: owner, workspaceEpoch,
              commandStreamEpoch: streamEpochOf(body), confirmed: true })
            else controls.remove(id)
            invalidateInterval()
            if (!ack) await syncLease()
            syncControls = false
          }
        }
        // 暂存和冲突回执都可能包含最新的命令流。
        if (ack) { adopt(ack); inspectStream(owner, ack, pending) }
        if (controls.read(id)) staged = true
      }
      if (syncControls) {
        invalidateInterval(true)
        await syncLease()
        // 前序命令可能已触发暂存命令，使用原 ID 补取回执。
        if (staged) deferredWake = true
      }
      return !controls.entries().length
    }
    function queueCheckpoint(lease: TimerAuthority, next: TimerSnapshot, migration?: true) {
      const id = newPanelOperationId(), nextCursor = lease.cursor + 1
      const entry: Checkpoint = { id, at: orderedNow(), workspaceEpoch: lease.workspaceEpoch, migration,
        body: { clientId, expectedWorkspaceEpoch: lease.workspaceEpoch, epoch: lease.epoch, expectedCursor: lease.cursor,
          expectedProjectTimeCommitToken: lease.projectTimeCommitToken,
          nextCursor, projectTime: encodeCheckpoint(next, nextCursor), commandId: id } }
      // 发送前落盘，关闭面板后其他实例可以继续提交。
      checkpoints.put(id, entry)
      return sendCheckpoint(entry)
    }
    function migrationFor(lease: TimerAuthority): Ledger | undefined {
      if (migrationConfirmed) return
      const skipKey = `${migratedKey}.nonempty.${lease.workspaceEpoch}`
      // 读不到标志时无法确认是否迁移过，延后处理。
      try { if (localStorage.getItem(migratedKey) || localStorage.getItem(skipKey)) return }
      catch (error) { console.warn('Cannot check project time migration', error); return }
      const raw = readJsonPreference(legacyKey)
      if (!raw) return
      const legacy = normalizeLedger(dict(raw))
      if (!Object.values(legacy.projects).some(row => row.totalSeconds > 0) && !Object.values(legacy.daily).some(seconds => seconds > 0)) return
      const ledger = dict(lease.projectTime)
      if (Object.keys(dict(ledger.projects)).length || Object.keys(dict(ledger.daily)).length) {
        // 已有账本的工作区清空后也不再从旧数据恢复。
        writePreference(skipKey, '1')
        return
      }
      return legacy
    }
    async function tick(sampleHost: boolean) {
      void retireOnServer()
      const drained = await drain()
      if (!sampleHost || !eligible()) return drained
      const generation = visibilityGen
      if (renewLease || authority?.ownerId !== clientId || authority.expiresAt - Date.now() < maxSampleGapMs) await syncLease()
      const lease = authority!
      if (!eligible(generation) || lease.ownerId !== clientId || lease.expiresAt <= Date.now()) return true
      if (lease.cursor >= Number.MAX_SAFE_INTEGER) { renewLease = true; return true }
      const state = getSnapshot()
      const legacy = migrationFor(lease)
      if (legacy) {
        await queueCheckpoint(lease, { ...state, ledger: legacy }, true)
        return true
      }
      let endpoint: HostSample | undefined
      const selected = await adapter.host<IdentityRead>('projectIdentity', {}, { timeoutMs: hostTimeoutMs, onSample: sample => { endpoint = sample } })
      if (!eligible(generation) || !endpoint || endpoint.seq <= lastSampleSeq || endpoint.capturedAt < identityFloor ||
          monotonicWallTime() - endpoint.capturedAt > hostTimeoutMs || lease.expiresAt <= Date.now()) {
        invalidateInterval()
        return true
      }
      lastSampleSeq = endpoint.seq
      const next = nextSnapshot(state, selected, endpoint, previous)
      const point = { ...endpoint, sessionId: next.sessionId }
      if (next === state || (await queueCheckpoint(lease, next) && eligible(generation))) previous = point
      else invalidateInterval()
      return true
    }
    function run(sampleHost = true): Promise<boolean> {
      if (busy) return busy
      busy = tick(sampleHost).catch(failure => {
        invalidateInterval()
        if (active) publishTimer(getSnapshot(), failure instanceof Error ? failure.message : String(failure))
        return false
      }).finally(() => {
        busy = undefined
        window.clearTimeout(timer)
        if (eligible()) timer = window.setTimeout(() => { void run() }, deferredWake ? 0 : pollMs)
        deferredWake = false
      })
      return busy
    }
    function wake() {
      window.clearTimeout(timer)
      if (!eligible()) return
      if (busy) deferredWake = true
      else void run()
    }
    function visibility() {
      ++visibilityGen
      invalidateInterval(true)
      wake()
    }
    const pageshow = () => { leaving = false; visibility() }
    const offControls = onPanelEvent(controls.event, wake)
    const offCheckpoints = onPanelEvent(checkpoints.event, wake)
    command = input => {
      const expectedWorkspaceEpoch = authority?.workspaceEpoch ?? readConfirmedUiState().workspaceEpoch
      if (!expectedWorkspaceEpoch) return publishTimer(getSnapshot(), '尚未取得工程计时状态，请稍后再试。')
      const retired = retiredStreams.read(commandClient)
      if (retired?.workspaceEpoch === expectedWorkspaceEpoch) controlWarning = retiredWarning
      if (expectedWorkspaceEpoch !== commandEpoch || commandSequence === Number.MAX_SAFE_INTEGER || retired) {
        if (commandEpoch || retired) commandClient = newPanelOperationId()
        commandEpoch = expectedWorkspaceEpoch
        commandSequence = 0
      }
      if (input.action === 'togglePause') {
        const pending = controls.entries().sort((a, b) => byOrder(b, a)).find(({ body }) => body.clientId === commandClient &&
          body.expectedWorkspaceEpoch === expectedWorkspaceEpoch && (body.action === 'pause' || body.action === 'resume'))
        const paused = pending ? pending.body.action === 'pause' : authority?.paused ?? getSnapshot().paused
        input = { action: paused ? 'resume' : 'pause' }
      }
      const commandId = newPanelOperationId(), body: TimerControlRequest = { ...input, commandId,
        expectedWorkspaceEpoch, clientId: commandClient, clientCommandSeq: commandSequence + 1,
        ...(commandClient === clientId && ownStream?.workspaceEpoch === expectedWorkspaceEpoch
          ? { commandStreamEpoch: ownStream.commandStreamEpoch } : {}) }
      try {
        lastControlOrder = Math.max(lastControlOrder + 1, orderedNow())
        controls.put(commandId, { id: commandId, at: lastControlOrder, body })
        ++commandSequence
        controls.notify()
        wake()
      } catch (error) { publishTimer(getSnapshot(), `无法保存计时命令：${String(error)}`) }
    }
    const offFlush = registerBeforeFlushHook(async final => {
      if (final) {
        leaving = true
        visibility()
        for (const box of [checkpoints, controls]) if (box.entries().length) box.notify()
      }
      // 关闭面板时只提交已有记录，避免推算未采样的时长。
      if (busy) await busy
      return run(false)
    })
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pageshow', pageshow)
    wake()
    return () => {
      active = false
      ++visibilityGen
      command = undefined
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pageshow', pageshow)
      offControls(); offCheckpoints(); offFlush()
    }
  }, [adapter, ready])
}

export function useProjectTimerSnapshot() {
  const state = useSyncExternalStore(subscribeTimer, getSnapshot)
  const { ledger, identity } = state
  const recentProjects = useMemo(() => Object.values(ledger.projects).filter(entry => entry.totalSeconds > 0).slice(0, 8), [ledger.projects])
  return { ...state, recentProjects,
    currentProjectTotal: ledger.projects[identity.key]?.totalSeconds ?? 0,
    todayTotal: ledger.daily[todayKey()] ?? 0,
    resetSession: () => command?.({ action: 'reset' }),
    togglePause: () => command?.({ action: 'togglePause' }),
    removeProjectRecord: (projectKey: string) => command?.({ action: 'removeProject', projectKey }),
  }
}
