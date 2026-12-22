import type { Adapter, PanelViewId, UiStateField, UiStateFields, WorkspaceUiState, WorkspaceUiStatePatch, WorkspaceUiStateReceipt } from './types'
import { newPanelOperationId, onPanelEvent, panelInstanceId, panelOutbox, sendPanelEvent, workspaceFiles } from './panel-events'
import { readJsonPreference, writePreference } from './preferences'

type BootMetadata = 'workspaceEpoch' | 'fieldCommitTokens'
export type SharedUiState = Omit<WorkspaceUiState, BootMetadata> & Partial<Pick<WorkspaceUiState, BootMetadata>>
type UiPatch = Partial<UiStateFields>
type ReceiptStamp = Pick<WorkspaceUiStateReceipt, 'revision' | 'fieldVersions' | 'fieldCommitTokens' | 'appliedFields' | 'rejectedFields'>
type ReceiptLookup = { requestId: string; status: 'found' | 'expired' | 'missing'; receipt?: ReceiptStamp }
type AuthorityRead = { state: WorkspaceUiState; receiptLookup?: ReceiptLookup }
// 旧草稿可能早于首次同步，缺少工作区或字段版本。
type UiPatchMetadata = 'expectedWorkspaceEpoch' | 'baseVersions' | 'baseCommitTokens'
type UiPatchDraft = Omit<WorkspaceUiStatePatch, UiPatchMetadata> & Partial<Pick<WorkspaceUiStatePatch, UiPatchMetadata>>
const fields = ['appearance', 'detachedPages', 'clockPrefs', 'projectTime'] as const
const allowedPages = new Set<PanelViewId>(['localization', 'media', 'curve', 'library', 'tutorials', 'tools', 'clock'])
const fallbackKey = 'aelocalizer-cep-shared-ui-state-v1'
const statePath = '/workspace/ui-state'
const stateEvent = 'com.aelocalizer.cep.ui-state'
export const appearanceWallpaperKeys = ['backdropKind', 'backdropSource', 'backdropPath', 'backdropName', 'backdropAssetId'] as const
export const clockWallpaperKeys = ['bgKind', 'bgSource', 'bgPath', 'bgName', 'bgAssetId'] as const

export function sanitizeDetachedPages(value: unknown): PanelViewId[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((item): item is PanelViewId => allowedPages.has(item)))]
}
const settings = ['appearance', 'clockPrefs'] as const
const owns = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key)
const wallpaperKeys = (field: UiStateField): readonly string[] =>
  field === 'appearance' ? appearanceWallpaperKeys : field === 'clockPrefs' ? clockWallpaperKeys : []
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const validStamp = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const validToken = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 128
function normalizeState(raw: Partial<SharedUiState>): SharedUiState {
  const version = (n: unknown) => validStamp(n) ? n : 0, versions = raw.fieldVersions
  return { workspaceEpoch: raw.workspaceEpoch || undefined, revision: version(raw.revision),
    appearance: record(raw.appearance), detachedPages: sanitizeDetachedPages(raw.detachedPages),
    clockPrefs: record(raw.clockPrefs), projectTime: record(raw.projectTime), fieldCommitTokens: raw.fieldCommitTokens,
    fieldVersions: { appearance: version(versions?.appearance), detachedPages: version(versions?.detachedPages),
      clockPrefs: version(versions?.clockPrefs), projectTime: version(versions?.projectTime) } }
}
function loadBootState(): SharedUiState {
  try {
    const files = workspaceFiles()
    if (files) return normalizeState(JSON.parse(files.fs.readFileSync(files.path.join(files.root, 'ui-state.json'), 'utf8')) || {})
  } catch (error) {
    if ((error as { code?: string })?.code !== 'ENOENT') console.warn('Cannot read the workspace UI snapshot', error)
  }
  return normalizeState(readJsonPreference<Partial<SharedUiState>>(fallbackKey) ?? {})
}

type CommitBase = { epoch: string; version: number; token: string }
// 编辑值与比较基线必须来自同一次读取。
type Comparison = { key: string; before?: unknown; baseline?: CommitBase | 'boot' }
type Edit = Comparison & { value: unknown; group?: Comparison[]; legacyComparison?: Comparison }
// 重试会更换请求 ID，旧版队列依靠原批次 ID 和确切回执还原基线。
type LegacyCommit = {
  predecessorId: string; committedRequestId: string; base: CommitBase; commit: CommitBase
  cells: (Comparison & { value: unknown; legacyComparison?: Comparison })[]
}
const comparison = ({ key, before, baseline }: Comparison): Comparison => ({ key, before, baseline })
type Intents = Partial<Record<UiStateField, Edit[]>>
type Batch = {
  id: string; origin: string; order: number; attempt: number; workspaceEpoch?: string
  patch: UiPatchDraft; intents: Intents; deferredCas?: boolean
  baselineFormat?: 1
  legacyReceiptRecovery?: true
  legacyEvidence?: Partial<Record<UiStateField, LegacyCommit[]>>
  predecessors?: Partial<Record<UiStateField, Record<string, string>>>
}
const outbox = panelOutbox<Batch>('ui-state-pending')
const unsaved = new Map<string, Batch>()
const wallpaperDefault = (key: string) => key.endsWith('Kind') || key.endsWith('Source') ? 'none' : ''
const intentFields = (batch: Batch) => Object.keys(batch.intents) as UiStateField[]
const durableBatch = (id: string) => unsaved.get(id) ?? outbox.read(id)

function batches() {
  const queue = outbox.entries()
  const pending = unsaved.size ? queue.filter(batch => !unsaved.has(batch.id)).concat([...unsaved.values()]) : queue
  // 旧壁纸记录只在 group 中保留未改属性。只补齐读出的副本，原记录留给回执校验。
  for (const batch of pending) {
    if (batch.predecessors && batch.baselineFormat) continue
    for (const field of settings) {
      const edits = batch.intents[field], group = edits?.find(edit => edit.group?.length)?.group
      if (edits && group) for (const member of group) {
        if (!edits.some(edit => edit.key === member.key)) edits.push({ ...member, group, value: member.before ?? wallpaperDefault(member.key) })
      }
    }
  }
  return pending.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}
let lastOrder = 0
let confirmed: SharedUiState | undefined
let current: SharedUiState | undefined
let incarnation = 0
let snapshotSerial = 0
let requestSequence = 0

// 轮询的 JSON 可能包含整个项目账本或数千条字幕。逐项短路，内容相同时复用原引用。
export function sameContent<T>(previous: T, next: T): T {
  return equal(previous, next) ? previous : next
}
export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!equal(a[i], b[i])) return false
    return true
  }
  if (Array.isArray(b)) return false
  // 草稿落盘后会省略 undefined 属性，比较时也忽略这些缺省值。
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>
  for (const key in left) if (owns(left, key) && !equal(left[key], right[key])) return false
  for (const key in right) if (owns(right, key) && right[key] !== undefined && !owns(left, key)) return false
  return true
}
const disk = () => confirmed ??= loadBootState()
const cell = (state: SharedUiState, field: UiStateField, key: string) => field === 'detachedPages'
  ? state.detachedPages.includes(key as PanelViewId)
  : field === 'projectTime' ? state.projectTime : state[field]?.[key]
function materialize(queue: Batch[], base = disk()): SharedUiState {
  if (!queue.length) return base
  const result = { ...base }
  let pages: Set<PanelViewId> | undefined
  for (const { intents } of queue) {
    if (intents.projectTime?.length) result.projectTime = record(intents.projectTime[0].value)
    if (intents.detachedPages?.length) {
      pages ??= new Set(base.detachedPages)
      for (const { key, value } of intents.detachedPages) value ? pages.add(key as PanelViewId) : pages.delete(key as PanelViewId)
    }
    for (const field of settings) {
      const edits = intents[field]
      if (!edits?.length) continue
      if (result[field] === base[field]) result[field] = { ...base[field] }
      for (const { key, value } of edits) result[field]![key] = value
    }
  }
  if (pages) result.detachedPages = [...pages]
  return result
}
export function readInitialSharedUiState(): SharedUiState { return current ??= materialize(batches()) }
export function readConfirmedUiState(): SharedUiState { return disk() }
export function hasPendingUiField(field: UiStateField) { return batches().some(batch => batch.intents[field]?.length) }

function subscribe<T>(set: Set<T>, listener: T) {
  set.add(listener)
  return () => { set.delete(listener) }
}
const listeners = new Set<(state: UiPatch) => void>()
const confirmedListeners = new Set<(state: SharedUiState) => void>()
export function subscribeSharedUiState(listener: (patch: UiPatch) => void) { return subscribe(listeners, listener) }
export function subscribeConfirmedUiState(listener: (state: SharedUiState) => void) { return subscribe(confirmedListeners, listener) }

function publishCache(notifyConfirmed = true, queue = batches(), previous = disk()) {
  const next = materialize(queue)
  const before = current ?? (previous === disk() ? next : materialize(queue, previous))
  current = next
  const changed = fields.filter(field => !equal(before[field], next[field]))
  if (changed.length) {
    const patch = Object.fromEntries(changed.map(field => [field, next[field]]))
    for (const listener of listeners) listener(patch)
  }
  if (notifyConfirmed) for (const listener of confirmedListeners) listener(disk())
  return queue.length > 0
}
function isAuthority(raw: unknown): raw is WorkspaceUiState {
  const state = raw as Partial<WorkspaceUiState> | null
  return !!state && validToken(state.workspaceEpoch) && validStamp(state.revision) && fields.every(field =>
    validToken(state.fieldCommitTokens?.[field]) && validStamp(state.fieldVersions?.[field]) &&
    (field === 'detachedPages' ? Array.isArray(state[field]) && state[field].every(page => allowedPages.has(page)) :
      state[field] === null || !!record(state[field])))
}
function fieldsRolledBack(incoming: SharedUiState, previous: SharedUiState, candidates: readonly UiStateField[] = fields) {
  return candidates.some(field => incoming.fieldVersions[field] < previous.fieldVersions[field] ||
    (incoming.fieldVersions[field] === previous.fieldVersions[field] &&
      ((validToken(previous.fieldCommitTokens?.[field]) && incoming.fieldCommitTokens?.[field] !== previous.fieldCommitTokens?.[field]) ||
        !equal(incoming[field], previous[field]))))
}

// 同一工作区中也可能恢复旧备份，不能只比较全局 revision。
function confirm(raw: WorkspaceUiState, force = true) {
  const previous = disk(), remote = normalizeState(raw) as WorkspaceUiState
  const newEpoch = remote.workspaceEpoch !== previous.workspaceEpoch
  const rollback = newEpoch || remote.revision < previous.revision || fieldsRolledBack(remote, previous)
  if (!force && !newEpoch && rollback) return
  ++snapshotSerial
  if (rollback) ++incarnation
  else if (raw.revision === previous.revision && fields.every(field => sameFieldCommit(raw, previous, field))) return previous as WorkspaceUiState
  confirmed = remote
  writePreference(fallbackKey, JSON.stringify(remote))
  return remote
}

type SaveError = { text: string; fields: UiStateField[] }
let saveError: SaveError | null = null
const saveListeners = new Set<() => void>()
export const getSharedUiSaveError = () => saveError
export function subscribeSharedUiSaveError(listener: () => void) { return subscribe(saveListeners, listener) }
function reportSaveError(value: SaveError | null) {
  if (equal(saveError, value)) return
  saveError = value
  for (const listener of saveListeners) listener()
}
export function withTimeout<T>(promise: Promise<T>, ms: number, message = '本机服务响应超时，请稍后重试。'): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error(message)), ms)
    void promise.then(resolve, reject).finally(() => window.clearTimeout(timeout))
  })
}

let saveTimer = 0
let saveAdapter: Adapter | null = null
let writing: Promise<boolean> | undefined
let leaving = false
let retryDelay = 220
let flush: Promise<boolean> | undefined
const beforeFlush = new Set<(leaving: boolean) => void | Promise<boolean>>()
export function registerBeforeFlushHook(hook: (leaving: boolean) => void | Promise<boolean>) { return subscribe(beforeFlush, hook) }
export function resetSharedUiCache() {
  confirmed = current = undefined
  ++incarnation
  ++snapshotSerial
  lastFetch = 0
}
function scheduleSave(delay: number, pending?: boolean) {
  window.clearTimeout(saveTimer)
  if (!leaving && !flush && !writing && !resync && saveAdapter && (pending ?? batches().length)) {
    saveTimer = window.setTimeout(() => { void savePending() }, delay)
  }
}

// 回执过期后队列可能已空，仍需单独重试同步。
let resync: { delay: number; timer: number; notice: SaveError; pending?: Promise<boolean> } | undefined
function syncAfterExpiry(): Promise<boolean> {
  const task = resync, adapter = saveAdapter
  if (!task || !adapter) return Promise.resolve(!task)
  if (task.pending) return task.pending
  window.clearTimeout(task.timer)
  task.pending = fetchSharedUiState(adapter, true).then(state => {
    if (!state) {
      if (!leaving) task.timer = window.setTimeout(() => { void syncAfterExpiry() }, task.delay)
      task.delay = Math.min(8000, task.delay * 2)
      return false
    }
    resync = undefined
    retryDelay = 220
    if (saveError === task.notice) reportSaveError(null)
    sendPanelEvent(stateEvent, {})
    scheduleSave(0)
    return true
  }).finally(() => { task.pending = undefined })
  return task.pending
}
function discardAndSync(batch: Batch, sent: UiStateField[], data?: unknown) {
  if (stillQueued(batch)) {
    // 过期后无法判断是否写入，后续编辑也不能沿用该基线。
    advanceSuccessors(batch, sent, () => undefined)
    removeBatch(batch)
  }
  outbox.notify()
  if (isAuthority(data) && data.workspaceEpoch === batch.patch.expectedWorkspaceEpoch) {
    const previous = disk()
    confirm(data)
    return Promise.resolve(finishSave(true, previous))
  }
  // 等待确认后再允许清理旧壁纸。
  publishCache(false)
  const notice = { text: '旧界面编辑已终止，正在重新同步本机工作区。', fields: sent }
  resync ??= { delay: 800, timer: 0, notice }
  reportSaveError(resync.notice)
  return syncAfterExpiry()
}
function persist(batch: Batch) {
  try { outbox.put(batch.id, batch); unsaved.delete(batch.id); return true }
  catch (error) {
    unsaved.set(batch.id, batch)
    reportSaveError({ text: `无法保存面板待写队列：${String(error)}`, fields: intentFields(batch) })
    return false
  }
}
function validGroup(field: UiStateField, edits: Edit[], edit: Edit, checkBase: boolean) {
  const keys = wallpaperKeys(field), group = edit.group
  if (!keys.includes(edit.key)) return checkBase ? group === undefined : !group?.length
  return Array.isArray(group) && group.length === keys.length && keys.every(key => {
    const member = group.find(item => item.key === key), target = edits.find(item => item.key === key)
    return member && target && equal(member.before, target.before) && (!checkBase || equal(member.baseline, target.baseline))
  })
}
function restoreLegacyPredecessors(queue: Batch[]) {
  const legacy = queue.filter(batch => batch.predecessors === undefined)
  if (!legacy.length) return queue[0]
  const ambiguous = () => new Error('旧面板待写记录的来源、顺序或字段组不明确，未保存；待写记录已保留。')
  if (queue.some(batch => !validToken(batch.origin) || !validStamp(batch.order))) throw ambiguous()
  const migrated = legacy.map(batch => {
    if (!batch.baselineFormat && !legacyPayloadMatches(durableBatch(batch.id))) throw legacyUnconfirmed()
    const predecessors: NonNullable<Batch['predecessors']> = {}
    for (const field of intentFields(batch)) {
      const edits = batch.intents[field]!
      if (!fields.includes(field) || !edits?.length || new Set(edits.map(edit => edit.key)).size !== edits.length) throw ambiguous()
      const links = edits.flatMap(edit => {
        if (!validGroup(field, edits, edit, false)) throw ambiguous()
        const previous = queue.filter(candidate => candidate.id !== batch.id && candidate.origin === batch.origin &&
          candidate.order <= batch.order && candidate.intents[field]?.some(member => member.key === edit.key))
        const last = previous.pop()
        if (!last) return []
        if (last.order === batch.order || last.order === previous[previous.length - 1]?.order) throw ambiguous()
        return [[edit.key, last.id]]
      })
      predecessors[field] = Object.fromEntries(links)
    }
    if (!Object.keys(predecessors).length) throw ambiguous()
    return { ...batch, predecessors }
  })
  // 整条链通过检查后再落盘，核实回执前始终沿用原请求和比较值。
  for (const batch of migrated) {
    const live = outbox.read(batch.id)
    if (live && live.predecessors === undefined && equal(live.patch, batch.patch)) outbox.put(batch.id, batch)
  }
  return batches()[0]
}
function stamp(epoch?: string, version?: number, token?: string): CommitBase | undefined {
  if (validToken(epoch) && validStamp(version) && validToken(token)) return { epoch, version, token }
}
type Stamped = Pick<SharedUiState, 'workspaceEpoch' | 'fieldVersions' | 'fieldCommitTokens'>
const commitBase = (state: Stamped, field: UiStateField) =>
  stamp(state.workspaceEpoch, state.fieldVersions?.[field], state.fieldCommitTokens?.[field])
const originalBase = ({ patch }: Batch, field: UiStateField) =>
  stamp(patch.expectedWorkspaceEpoch, patch.baseVersions?.[field], patch.baseCommitTokens?.[field])
function makePatch(requestId: string, intents: Intents, state: SharedUiState) {
  const patch: UiPatchDraft = { requestId, expectedWorkspaceEpoch: isAuthority(state) ? state.workspaceEpoch : undefined,
    clientId: panelInstanceId, clientRequestSeq: ++requestSequence, baseVersions: {}, baseCommitTokens: {} }
  let deferredCas = false
  for (const field of fields) {
    const edits = intents[field]
    if (!edits?.length) continue
    const base = edits[0].baseline
    if (base && base !== 'boot' && base.epoch === patch.expectedWorkspaceEpoch && edits.every(edit => equal(edit.baseline, base))) {
      patch.baseVersions![field] = base.version
      patch.baseCommitTokens![field] = base.token
    } else deferredCas = true
    if (field === 'projectTime') patch.projectTime = record(edits[0].value)
    else if (field === 'detachedPages') {
      const add: PanelViewId[] = [], remove: PanelViewId[] = []
      for (const { key, value } of edits) (value ? add : remove).push(key as PanelViewId)
      patch.detachedPagesOps = { add, remove }
    } else patch[field === 'appearance' ? 'appearancePatch' : 'clockPrefsPatch'] = Object.fromEntries(edits.map(edit => [edit.key, edit.value]))
  }
  return { patch, deferredCas }
}
function groupWallpapers(edits: Edit[]) {
  const grouped = edits.filter(edit => edit.group)
  const group = grouped.map(comparison)
  for (const edit of grouped) edit.group = group
}
function stillQueued(batch: Batch) {
  const live = durableBatch(batch.id)
  return !!live && equal(live.patch, batch.patch)
}
function removeBatch(batch: Batch) {
  outbox.remove(batch.id)
  unsaved.delete(batch.id)
}
function baselineChanged(batch: Batch, state: SharedUiState, field: UiStateField) {
  return batch.patch.expectedWorkspaceEpoch !== state.workspaceEpoch ||
    batch.patch.baseVersions?.[field] !== state.fieldVersions[field] ||
    batch.patch.baseCommitTokens?.[field] !== state.fieldCommitTokens?.[field]
}
// 一组壁纸共用一份比较结果，任一成员冲突时整组放弃。
function matchesBefore(batch: Batch, field: UiStateField, state: SharedUiState, empty = false, required?: CommitBase) {
  const edits = batch.intents[field]!, keys = wallpaperKeys(field)
  const valid = ({ key, baseline, before }: Edit) => !!baseline &&
    (baseline === 'boot' ? empty : validToken(baseline.epoch) && validStamp(baseline.version) && validToken(baseline.token)) &&
    (!required || equal(baseline, required)) && (empty || equal(before, cell(state, field, key)))
  let groupValid: boolean | undefined
  return (edit: Edit) => {
    if (!keys.includes(edit.key)) return !edit.group && valid(edit)
    return groupValid ??= validGroup(field, edits, edit, false) && edit.group!.every(({ key }) => {
      const member = edits.find(item => item.key === key)!
      return valid(member) && equal(member.group, edit.group)
    })
  }
}
const legacyUnconfirmed = () => new Error('旧界面编辑未保存：无法安全确认原请求或比较字段基线，待写记录已保留。')
// 面板入队、旧版校验和历史回执都按同一规则将请求展开为逐键改动。
function patchValues({ appearancePatch, clockPrefsPatch, detachedPagesOps, projectTime }: UiPatchDraft) {
  const changes: Partial<Record<UiStateField, Record<string, unknown>>> = {}
  if (appearancePatch) changes.appearance = appearancePatch
  if (clockPrefsPatch) changes.clockPrefs = clockPrefsPatch
  if (detachedPagesOps) {
    const pages: Record<string, boolean> = {}
    for (const page of sanitizeDetachedPages(detachedPagesOps.add)) pages[page] = true
    for (const page of sanitizeDetachedPages(detachedPagesOps.remove)) pages[page] = false
    changes.detachedPages = pages
  }
  if (projectTime !== undefined) changes.projectTime = { '': projectTime }
  return changes
}
const legacyKeys = new Set(['requestId', 'expectedWorkspaceEpoch', 'clientId', 'clientRequestSeq', 'baseVersions',
  'baseCommitTokens', 'appearancePatch', 'clockPrefsPatch', 'projectTime', 'detachedPagesOps'])
function legacyPayloadMatches(batch?: Batch): batch is Batch {
  if (!batch || Object.keys(batch.patch).some(key => !legacyKeys.has(key))) return false
  const { appearancePatch, clockPrefsPatch, projectTime, detachedPagesOps: ops } = batch.patch
  if ([appearancePatch, clockPrefsPatch, ops].some(value => value !== undefined && !record(value)) ||
      (projectTime != null && !record(projectTime))) return false
  const payload = patchValues(batch.patch), sent = intentFields(batch)
  // 规范化会剔除非法页和重复页，旧请求必须能无损还原。
  if (ops && (Object.entries(ops).some(([key, list]) => (key !== 'add' && key !== 'remove') || !Array.isArray(list)) ||
      Object.keys(payload.detachedPages!).length !== (ops.add?.length ?? 0) + (ops.remove?.length ?? 0))) return false
  if (!sent.length || sent.length !== Object.keys(payload).length) return false
  for (const field of sent) {
    const edits = batch.intents[field], values = payload[field]
    if (!owns(payload, field) || !values || !Array.isArray(edits) || !edits.length || edits.length !== Object.keys(values).length ||
        new Set(edits.map(edit => edit.key)).size !== edits.length || !edits.every(edit =>
          owns(values, edit.key) && equal(edit.value, values[edit.key]) && validGroup(field, edits, edit, true))) return false
  }
  return Object.entries(batch.predecessors ?? {}).every(([field, links]) => {
    const values = payload[field as UiStateField]
    return owns(payload, field) && !!values && !!record(links) && Object.entries(links).every(([key, id]) =>
      owns(values, key) && validToken(id) && id !== batch.id)
  })
}
function legacyCommitChain(evidence: readonly LegacyCommit[], current: CommitBase) {
  const chain: LegacyCommit[] = []
  for (let stamp = current; ;) {
    const atStamp = evidence.filter(entry => validToken(entry.committedRequestId) && equal(entry.commit, stamp))
    const writes = atStamp.filter(({ base }) => base.epoch === stamp.epoch && base.version === stamp.version - 1 &&
      validToken(base.token) && base.token !== stamp.token)
    if (writes.length > 1) return // Conflicting evidence at one stamp.
    chain.push(...atStamp.filter(({ base }) => equal(base, stamp))) // Accepted no-op requests.
    if (!writes.length) return chain
    chain.push(writes[0])
    stamp = writes[0].base
  }
}
function proveLegacyBaseline(batch: Batch, state: WorkspaceUiState, receipts: ReadonlyMap<string, ReceiptStamp>): Batch | undefined {
  const live = durableBatch(batch.id)
  if (!legacyPayloadMatches(live) || live.baselineFormat || !equal(live.patch, batch.patch) ||
      !validToken(live.patch.requestId) || live.patch.expectedWorkspaceEpoch !== state.workspaceEpoch) return
  const intents: Intents = {}
  let linked = false
  for (const field of fields) {
    const edits = live.intents[field]
    if (!edits) continue
    const original = originalBase(live, field), current = commitBase(state, field)!
    if (!original) return
    const links = live.predecessors?.[field] ?? {}
    const evidence = live.legacyEvidence?.[field] ?? [], chain = legacyCommitChain(evidence, current)
    if (!chain) return
    const crossedCommit = !equal(original, current)
    if (crossedCommit && (!Object.keys(links).length || !chain.some(entry => equal(entry.base, original)))) return
    const upgraded = [] as Edit[]
    for (const edit of edits) {
      const before = cell(state, field, edit.key), id = links[edit.key]
      const source = id && chain.find(entry => entry.predecessorId === id)
      if (source) {
        const prior = source.cells.find(member => member.key === edit.key)
        if (!prior || !equal(prior.value, before) ||
            chain.some(entry => entry.commit.version > source.commit.version && entry.cells.some(member => member.key === edit.key))) return
        // v9 可能先落盘比较值再出队。原请求、前序回执和当前字段必须指向同一次提交。
        const alreadyAdvanced = equal(edit.before, before) && equal(original, source.commit) && equal(source.commit, current)
        if (!alreadyAdvanced && (!equal(edit.before, (prior.legacyComparison ?? prior).before) ||
            (equal(source.base, source.commit) && !equal(edit.before, before)))) return
        linked = true
      } else {
        // 已出队的前序只剩回执，不能借它跨版本还原字段值。
        if (id) {
          const receipt = receipts.get(id)
          if (crossedCommit || evidence.some(entry => entry.predecessorId === id) || !receipt?.appliedFields.includes(field) ||
              receipt.rejectedFields.includes(field) || !sameFieldCommit(receipt, state, field)) return
          linked = true
        } else if (crossedCommit && chain.some(entry => entry.commit.version > original.version &&
            entry.cells.some(member => member.key === edit.key))) return
        if (!equal(edit.before, before)) return
      }
      if (edit.baseline && !equal(edit.baseline, current)) return
      upgraded.push({ ...edit, before, baseline: current, legacyComparison: comparison(edit) })
    }
    groupWallpapers(upgraded)
    intents[field] = upgraded
  }
  return { ...live, intents, baselineFormat: 1, ...(linked && { legacyReceiptRecovery: true }) }
}
async function restoreLegacyBaseline(adapter: Adapter, batch: Batch, state: WorkspaceUiState): Promise<Batch> {
  const receipts = new Map<string, ReceiptStamp>(), started = incarnation
  const ids = new Set(fields.flatMap(field => Object.values(batch.predecessors?.[field] ?? {}).filter(id =>
    !batch.legacyEvidence?.[field]?.some(entry => entry.predecessorId === id))))
  let current = state
  for (const id of ids) {
    // 旧版首个请求使用批次 ID，重试生成的 ID 无法反推。
    if (!validToken(batch.origin) || !id.startsWith(`${batch.origin}-`) || !/^[0-9a-z]+$/.test(id.slice(batch.origin.length + 1))) return batch
    const checked = await readAuthority(adapter, true, receiptPath(id))
    const receipt = checked && historicalReceipt(checked, id)
    if (!receipt || !matchesLookup(checked, batch, id, started)) return batch
    receipts.set(id, receipt)
    current = checked.state
  }
  const migrated = proveLegacyBaseline(batch, current, receipts)
  if (!migrated) return batch
  if (!persist(migrated)) throw legacyUnconfirmed()
  return migrated
}
function rebase(batch: Batch, candidates: readonly UiStateField[], receiptMissing = false) {
  if (!stillQueued(batch)) return
  if (!candidates.length) return removeBatch(batch)
  if (!batch.baselineFormat) throw legacyUnconfirmed()
  const state = disk(), attempt = batch.attempt + 1, requestId = `${batch.id}-r${attempt}-${panelInstanceId}`
  if (batch.legacyReceiptRecovery) {
    const sent = intentFields(batch)
    if (!isAuthority(state) || candidates.length !== sent.length || !sent.some(field => baselineChanged(batch, state, field)) ||
        !matchesCommit(batch, state, sent)) throw legacyUnconfirmed()
    if (!persist({ ...batch, attempt, ...makePatch(requestId, batch.intents, state) })) throw legacyUnconfirmed()
    return
  }
  const intents: Intents = {}
  for (const field of candidates) {
    const sent = batch.intents[field]
    if (!sent || field === 'projectTime' || (!receiptMissing && !baselineChanged(batch, state, field))) continue
    const empty = batch.workspaceEpoch !== state.workspaceEpoch && state.fieldVersions[field] === 0 &&
      (state[field] === null || (field === 'detachedPages' && !state.detachedPages.length))
    const baseline = commitBase(state, field)
    const changed = (edit: Edit) => !equal(edit.value, cell(state, field, edit.key))
    const wallpaperChanged = sent.some(edit => edit.group && changed(edit))
    const matches = matchesBefore(batch, field, state, empty)
    const edits = sent.filter(edit => (edit.group ? wallpaperChanged : changed(edit)) && matches(edit))
      .map(edit => ({ ...edit, before: cell(state, field, edit.key), baseline }))
    if (!edits.length) continue
    groupWallpapers(edits)
    intents[field] = edits
  }
  if (!Object.keys(intents).length) return removeBatch(batch)
  persist({ ...batch, attempt, intents, workspaceEpoch: state.workspaceEpoch, ...makePatch(requestId, intents, state) })
}
function matchesCommit(batch: Batch, state: WorkspaceUiState, sent: readonly UiStateField[]) {
  return sent.every(field => batch.intents[field]?.every(matchesBefore(batch, field, state, false, commitBase(state, field))))
}
function sameFieldCommit(a: Pick<ReceiptStamp, 'fieldVersions' | 'fieldCommitTokens'>, b: Stamped, field: UiStateField) {
  return a.fieldVersions?.[field] === b.fieldVersions[field] && a.fieldCommitTokens?.[field] === b.fieldCommitTokens?.[field]
}

// POST 返回的可能是旧快照。独立读取对应的提交，回退或并发写入后还要核对原请求。
async function verifyReceipt(adapter: Adapter, receipt: WorkspaceUiStateReceipt & WorkspaceUiState, requestId: string) {
  const current = await readAuthority(adapter, true, statePath)
  if (!current) return
  if (!receipt.rejectedFields.length && current.state.workspaceEpoch === receipt.workspaceEpoch &&
      receipt.appliedFields.every(field => sameFieldCommit(current.state, receipt, field))) {
    return disk() === current.state ? snapshotSerial : undefined
  }
  const checked = await readAuthority(adapter, true, receiptPath(requestId))
  if (!checked || checked.state.workspaceEpoch !== receipt.workspaceEpoch || disk() !== checked.state ||
      fieldsRolledBack(checked.state, receipt, receipt.appliedFields)) return
  const lookup = checked.receiptLookup, historical = lookup?.receipt
  if (lookup?.requestId === requestId && lookup.status === 'found' && historical &&
      historical.revision === receipt.revision && equal(historical.appliedFields, receipt.appliedFields) &&
      equal(historical.rejectedFields, receipt.rejectedFields) && fields.every(field => sameFieldCommit(historical, receipt, field))) {
    return snapshotSerial
  }
}
const successors = (batch: Batch) => batches().filter(next => next.origin === batch.origin && next.order > batch.order)
function advanceSuccessors(batch: Batch, applied: readonly UiStateField[],
  proven: (field: UiStateField, key: string) => { before: unknown; baseline: CommitBase } | undefined, queue = successors(batch)) {
  if (!queue.length || !applied.length) return
  // 按键推进整条后继链，避免中间请求被拒后仍使用过期基线。
  const reached = new Map(applied.map(field => [field, new Map(batch.intents[field]?.map(({ key }) => [key, new Set([batch.id])]))]))
  for (const next of queue) {
    if (!next.baselineFormat || next.legacyReceiptRecovery) continue
    let changed = false
    for (const [field, keys] of reached) {
      const edits = next.intents[field] ?? [], links = next.predecessors?.[field]
      let changedField = false
      for (const edit of edits) {
        const chain = keys.get(edit.key), predecessor = links?.[edit.key]
        if (!chain || !predecessor || !chain.has(predecessor)) continue
        chain.add(next.id)
        const source = proven(field, edit.key)
        edit.baseline = source?.baseline
        if (source) edit.before = source.before
        changed = changedField = true
      }
      if (changedField) for (const edit of edits) {
        if (edit.group) edit.group = edit.group.map(grouped => comparison(edits.find(member => member.key === grouped.key) ?? grouped))
      }
    }
    if (changed && !persist(next)) throw new Error('无法保存后续编辑的核实基线；原写入回执仍待处理。')
  }
}
function receiptCovers(receipt: ReceiptStamp, sent: readonly UiStateField[]) {
  return Array.isArray(receipt.appliedFields) && Array.isArray(receipt.rejectedFields) &&
    receipt.appliedFields.length + receipt.rejectedFields.length === sent.length &&
    sent.every(field => receipt.appliedFields.includes(field) !== receipt.rejectedFields.includes(field))
}
function preserveLegacyEvidence(queue: Batch[], batch: Batch, receipt: ReceiptStamp & { workspaceEpoch: string }, state: WorkspaceUiState) {
  const successors = queue.filter(next => !next.baselineFormat &&
    Object.values(next.predecessors ?? {}).some(links => Object.values(links).includes(batch.id)))
  const durable = successors.length ? durableBatch(batch.id) : undefined
  if (!durable || !legacyPayloadMatches(durable) || !validToken(durable.patch.requestId)) return
  const committedRequestId = durable.patch.requestId
  for (const next of successors) {
    const live = durableBatch(next.id)
    if (!live || !legacyPayloadMatches(live) || live.patch.expectedWorkspaceEpoch !== receipt.workspaceEpoch) continue
    const evidence = { ...live.legacyEvidence }
    let changed = false
    for (const field of receipt.appliedFields) {
      if (!Object.values(live.predecessors?.[field] ?? {}).includes(batch.id) || !sameFieldCommit(receipt, state, field)) continue
      const base = originalBase(durable, field), commit = commitBase(receipt, field), edits = durable.intents[field]
      if (!base || !commit || base.epoch !== commit.epoch ||
          !(equal(base, commit) || (commit.version === base.version + 1 && commit.token !== base.token)) ||
          !edits?.every(edit => equal(edit.value, cell(state, field, edit.key)))) continue
      const step: LegacyCommit = { predecessorId: batch.id, committedRequestId, base, commit,
        cells: edits.map(edit => ({ ...comparison(edit), value: edit.value, legacyComparison: edit.legacyComparison })) }
      // 重建的请求要连同先前已核实的提交一起传给后继。
      const prior = legacyCommitChain(durable.legacyEvidence?.[field] ?? [], base) ?? []
      evidence[field] = [...new Map([...(evidence[field] ?? []), ...prior, step].map(entry => [entry.committedRequestId, entry])).values()]
      changed = true
    }
    if (changed && !persist({ ...live, legacyEvidence: evidence })) throw legacyUnconfirmed()
  }
}
function acknowledge(batch: Batch, receipt: ReceiptStamp & { workspaceEpoch: string }, values?: WorkspaceUiState) {
  if (!stillQueued(batch)) return
  const state = disk(), queue = successors(batch)
  if (queue.length && isAuthority(state) && state.workspaceEpoch === receipt.workspaceEpoch) preserveLegacyEvidence(queue, batch, receipt, state)
  const payload = values ? undefined : patchValues(batch.patch)
  advanceSuccessors(batch, receipt.appliedFields, (field, key) => {
    const baseline = commitBase(receipt, field)
    if (!baseline) return
    if (values) return { baseline, before: cell(values, field, key) }
    const delta = payload?.[field]
    if (delta && owns(delta, key)) return { baseline, before: delta[key] }
  }, queue)
  rebase(batch, receipt.rejectedFields)
}
function canSendOriginal(batch: Batch, state: WorkspaceUiState, sent: readonly UiStateField[]) {
  if (!batch.deferredCas && !batch.attempt && sent.every(field => !Object.keys(batch.predecessors?.[field] ?? {}).length &&
    batch.intents[field]?.every(edit => edit.baseline && edit.baseline !== 'boot'))) return true
  return sent.every(field => !baselineChanged(batch, state, field)) && matchesCommit(batch, state, sent)
}
function historicalReceipt(checked: AuthorityRead, requestId: string) {
  const lookup = checked.receiptLookup, receipt = lookup?.receipt
  if (lookup?.requestId !== requestId || lookup.status !== 'found' || !receipt || !validStamp(receipt.revision) ||
      receipt.revision > checked.state.revision || !Array.isArray(receipt.appliedFields) || !Array.isArray(receipt.rejectedFields)) return
  const result = [...receipt.appliedFields, ...receipt.rejectedFields]
  if (new Set(result).size !== result.length || result.some(field => !fields.includes(field))) return
  if (fields.some(field => {
    const base = stamp(checked.state.workspaceEpoch, receipt.fieldVersions?.[field], receipt.fieldCommitTokens?.[field])
    return !base || base.version > checked.state.fieldVersions[field] ||
      (base.version === checked.state.fieldVersions[field] && base.token !== checked.state.fieldCommitTokens[field])
  })) return
  return receipt
}
const receiptPath = (id: string) => `${statePath}?receipt=${encodeURIComponent(id)}`
function matchesLookup(read: AuthorityRead | null, batch: Batch, id: string, started: number): read is AuthorityRead {
  return read?.receiptLookup?.requestId === id && started === incarnation && disk() === read.state &&
    read.state.workspaceEpoch === batch.patch.expectedWorkspaceEpoch && equal(batches()[0], batch)
}
function finishSave(notify = true, previous = disk()) {
  publishCache(true, batches(), previous)
  if (notify) sendPanelEvent(stateEvent, {})
  retryDelay = 220
  if (!unsaved.size) reportSaveError(null)
  return true
}
async function reconcileWithoutEdits(adapter: Adapter, batch: Batch, sent: UiStateField[], started: number) {
  const { requestId } = batch.patch
  const failure = (text: string) => batch.baselineFormat ? new Error(text) : legacyUnconfirmed()
  if (!validToken(requestId)) throw failure('待写记录缺少有效的原请求 ID。')
  const checked = await readAuthority(adapter, true, receiptPath(requestId))
  if (!matchesLookup(checked, batch, requestId, started)) throw failure('暂无法安全核对原请求，待写记录已保留。')
  const status = checked.receiptLookup!.status
  if (!batch.baselineFormat && status !== 'found') throw legacyUnconfirmed()
  if (status === 'expired') return discardAndSync(batch, sent, checked.state)
  if (status === 'missing') rebase(batch, sent, true)
  else {
    const receipt = historicalReceipt(checked, requestId)
    if (!receipt || !receiptCovers(receipt, sent)) throw failure('原请求回执与本机工作区不相容，待写记录已保留。')
    if (!batch.baselineFormat && receipt.rejectedFields.length) throw legacyUnconfirmed()
    acknowledge(batch, { ...receipt, workspaceEpoch: checked.state.workspaceEpoch })
  }
  return finishSave()
}

async function sendBatch(adapter: Adapter, batch: Batch, sent: UiStateField[]) {
  const state = disk(), started = incarnation, sentAt = snapshotSerial
  if (!isAuthority(state) || !stillQueued(batch)) throw legacyUnconfirmed()
  const { requestId, expectedWorkspaceEpoch } = batch.patch
  if (expectedWorkspaceEpoch !== state.workspaceEpoch) {
    rebase(batch, sent)
    return finishSave(false)
  }
  // 回执查询先于版本检查。丢失响应时必须使用原请求，缺少提交令牌的旧记录只能查回执。
  const legacy = !batch.deferredCas && sent.some(field => !originalBase(batch, field))
  if (!batch.baselineFormat || (!legacy && !canSendOriginal(batch, state, sent))) return reconcileWithoutEdits(adapter, batch, sent, started)
  const payload = legacy ? { receiptOnly: true, requestId, expectedWorkspaceEpoch } : batch.patch
  // 另一个面板可能已拿到回执并移除同一批次。只认原工作区中完整应用的原请求，
  // 队列为空或最终值相同都不能用作保存成功的依据。
  async function confirmedByPeer() {
    if (legacy || !validToken(requestId) || durableBatch(batch.id) || started !== incarnation) return false
    const read = await readAuthority(adapter, true, receiptPath(requestId))
    if (!read || read.state.workspaceEpoch !== expectedWorkspaceEpoch || read.state !== disk() ||
      started !== incarnation || durableBatch(batch.id)) return false
    const receipt = historicalReceipt(read, requestId)
    return !!receipt && !receipt.rejectedFields.length && receiptCovers(receipt, sent)
  }
  let raw: WorkspaceUiStateReceipt | null
  try {
    raw = await withTimeout(adapter.request<WorkspaceUiStateReceipt | null>(statePath, 'POST', payload, { retryable: true }), 8000)
  } catch (failure) {
    const error = failure as { status?: number; code?: string; data?: unknown }
    if (error.status === 409 && error.code === 'receipt_expired') return discardAndSync(batch, sent, sentAt === snapshotSerial ? error.data : undefined)
    if (await confirmedByPeer()) return finishSave(false)
    if (error.status !== 409 || error.code !== 'workspace_epoch_mismatch') throw legacy ? legacyUnconfirmed() : failure
    if (!await fetchSharedUiState(adapter, true)) throw new Error('暂无法重新同步本机工作区。')
    if (expectedWorkspaceEpoch === disk().workspaceEpoch) throw new Error('工作区仍在切换，待写记录已保留。')
    rebase(batch, sent)
    publishCache()
    return true
  }
  if (!isAuthority(raw) || !validToken(requestId) || raw.requestId !== requestId || raw.workspaceEpoch !== expectedWorkspaceEpoch || !receiptCovers(raw, sent)) {
    throw legacy ? legacyUnconfirmed() : new Error('本机服务未确认这一批界面状态写入。')
  }
  if (await verifyReceipt(adapter, raw, requestId) !== snapshotSerial || started !== incarnation) {
    if (await confirmedByPeer()) return finishSave(false)
    throw legacy ? legacyUnconfirmed() : new Error('暂无法核对本机写入回执，待写记录已保留。')
  }
  const authority = disk()
  if (legacy && raw.rejectedFields.some(field => {
    const base = batch.patch.baseVersions?.[field]
    return field === 'projectTime' || !validStamp(base) || base > authority.fieldVersions[field] ||
      !batch.intents[field]?.every(matchesBefore(batch, field, authority))
  })) throw legacyUnconfirmed()
  acknowledge(batch, raw, raw)
  return finishSave()
}
function savePending(queued = batches()[0]): Promise<boolean> {
  if (writing) return writing
  if (resync) return syncAfterExpiry()
  if (!queued) { publishCache(false, []); return Promise.resolve(true) }
  const adapter = saveAdapter
  if (!adapter) return Promise.resolve(false)
  let sent = intentFields(queued)
  writing = (async () => {
    if (!queued.baselineFormat) {
      // 旧版记录必须独立读取当前工作区，关闭面板也不能使用启动镜像。
      if (!await readAuthority(adapter, true)) throw legacyUnconfirmed()
    } else {
      if (!leaving && !await fetchSharedUiState(adapter)) throw new Error('暂无法读取本机工作区，待写记录已保留。')
      if (!isAuthority(disk()) && !await fetchSharedUiState(adapter, true)) throw new Error('暂无法确认本机工作区代号。')
    }
    const head = restoreLegacyPredecessors(batches())
    if (!head) { publishCache(false, []); return true }
    sent = intentFields(head)
    if (head.baselineFormat) return sendBatch(adapter, head, sent)
    if (queued.baselineFormat) return true
    const initial = disk()
    if (!isAuthority(initial) || !legacyPayloadMatches(durableBatch(head.id))) throw legacyUnconfirmed()
    return sendBatch(adapter, await restoreLegacyBaseline(adapter, head, initial), sent)
  })().catch(error => {
    lastFetch = 0
    retryDelay = Math.min(8000, Math.max(800, retryDelay * 2))
    reportSaveError({ text: error instanceof Error ? error.message : String(error), fields: sent })
    return false
  }).finally(() => {
    writing = undefined
    syncInvalidation()
    refreshVisiblePanel()
    scheduleSave(retryDelay === 220 ? 0 : retryDelay)
  })
  return writing
}

// pagehide 可能立即销毁渲染进程，先同步写入待发队列。显式关闭还要等服务回执。
export function flushSharedUiState(final = false): Promise<boolean> {
  const alreadyLeaving = leaving
  leaving ||= final
  window.clearTimeout(saveTimer)
  for (const batch of unsaved.values()) persist(batch)
  const hooks = alreadyLeaving ? [] : [...beforeFlush].map(hook => hook(final))
  if (final && batches().length) outbox.notify()
  if (flush) return final ? Promise.all([flush, ...hooks]).then(results => results.every(value => value !== false)) : flush
  flush = (async () => {
    const previousWrite = writing
    const results = await Promise.all(hooks)
    if (previousWrite && !await previousWrite) return false
    let head = batches()[0]
    for (let attempt = 0; head && attempt < 64; attempt++) {
      if (!await savePending(head)) return false
      head = batches()[0]
    }
    return !head && results.every(value => value !== false) && (!resync || await syncAfterExpiry())
  })().finally(() => { flush = undefined; scheduleSave(retryDelay) })
  return flush
}

export function pushSharedUiState(adapter: Adapter | null, changes: UiPatchDraft) {
  wireSharedUiState()
  if (adapter) saveAdapter = adapter
  const state = disk(), visible = readInitialSharedUiState()
  let queue: Batch[] | undefined
  const intents: Intents = {}, predecessors: NonNullable<Batch['predecessors']> = {}
  const delta = patchValues(changes)
  for (const field of Object.keys(delta) as UiStateField[]) {
    const values = delta[field]!, keys = wallpaperKeys(field)
    const changed = Object.keys(values).filter(key => !equal(cell(visible, field, key), values[key]))
    if (!changed.length) continue
    const pending = queue ??= batches()
    const keysToWrite = changed.filter(key => !keys.includes(key))
    if (keysToWrite.length < changed.length) keysToWrite.push(...keys)
    const links: [string, string][] = [], baseline = commitBase(state, field) ?? 'boot'
    const group: Comparison[] = []
    intents[field] = keysToWrite.map(key => {
      // 普通 GET 可能先于写入回执到达，连续编辑仍要继承前序的比较值。
      let base: Comparison = { key, before: cell(state, field, key), baseline }
      for (let i = pending.length - 1; i >= 0; i--) {
        const batch = pending[i]
        if (batch.origin !== panelInstanceId) continue
        const prior = batch.intents[field]?.find(edit => edit.key === key)
        if (!prior) continue
        links.push([key, batch.id])
        base = comparison(prior)
        break
      }
      if (!keys.includes(key)) return { ...base, value: values[key] }
      group.push(base)
      return { ...base, group, value: values[key] ?? cell(visible, field, key) ?? wallpaperDefault(key) }
    })
    predecessors[field] = Object.fromEntries(links)
  }
  if (!queue) return
  const id = newPanelOperationId()
  lastOrder = Math.max(Date.now() * 1000, lastOrder + 1, (queue[queue.length - 1]?.order ?? 0) + 1)
  const batch: Batch = { id, origin: panelInstanceId, order: lastOrder, attempt: 0, workspaceEpoch: state.workspaceEpoch,
    predecessors, intents, baselineFormat: 1, ...makePatch(id, intents, state) }
  persist(batch)
  queue.push(batch)
  publishCache(true, queue)
  outbox.notify()
  scheduleSave(retryDelay, true)
}

let fetching: Promise<AuthorityRead | null> | undefined
let lastFetch = 0
let visibleRefetch = false
function refreshVisiblePanel() {
  if (!visibleRefetch || fetching || writing) return
  visibleRefetch = false
  if (!document.hidden && !leaving) void fetchSharedUiState(saveAdapter, true)
}
// 合并连续失效事件。读取期间若有新事件，完成后再读一次。
let invalidation: { generation: number; delay: number; timer: number; reading: boolean } | undefined
function syncInvalidation() {
  const task = invalidation, adapter = saveAdapter
  // 兄弟面板可能同时提交同一条记录，等本次回执核验完再读取事件通知的快照。
  if (!task || !adapter || leaving || writing || task.timer || task.reading) return
  const generation = task.generation
  task.reading = true
  void fetchSharedUiState(adapter, true).then(state => {
    task.reading = false
    if (state && generation === task.generation) { invalidation = undefined; return }
    if (leaving) return
    if (state) { task.delay = 800; syncInvalidation(); return }
    task.timer = window.setTimeout(() => { task.timer = 0; syncInvalidation() }, task.delay)
    task.delay = Math.min(8000, task.delay * 2)
  })
}
export async function fetchSharedUiState(adapter: Adapter | null, force = false): Promise<SharedUiState | null> {
  if (!adapter) return null
  wireSharedUiState()
  saveAdapter = adapter
  if (!force && !fetching && lastFetch && Date.now() - lastFetch < 1000) return readInitialSharedUiState()
  return await readAuthority(adapter, force) ? readInitialSharedUiState() : null
}
function readAuthority(adapter: Adapter, force: boolean, verificationPath?: string): Promise<AuthorityRead | null> {
  if (!force && fetching) return fetching
  const started = snapshotSerial
  let pending: boolean | undefined
  const get = async () => withTimeout(adapter.request<WorkspaceUiState & { receiptLookup?: ReceiptLookup }>(
    verificationPath ?? statePath, 'GET', undefined, { timeoutMs: 2400 }), 2500)
  const read: Promise<AuthorityRead | null> = get().then(raw => {
    // 普通读取可合并，核对回执只能使用对应请求的响应。
    if (!verificationPath && fetching && fetching !== read) return fetching
    if (fetching !== read || started !== snapshotSerial) return null
    if (!isAuthority(raw)) throw new Error('本机服务未返回有效的界面状态。')
    const previous = disk(), state = confirm(raw, force)
    if (!state) return readAuthority(adapter, true)
    pending = publishCache(true, batches(), previous)
    lastFetch = Date.now()
    return { state, receiptLookup: raw.receiptLookup }
  }).catch(error => {
    if (!leaving && fetching === read) console.warn('Cannot refresh the shared panel state', error)
    return null
  }).finally(() => {
    if (fetching !== read) return
    fetching = undefined
    scheduleSave(retryDelay, pending)
    syncInvalidation()
    refreshVisiblePanel()
  })
  return fetching = read
}

let wired = false
export function wireSharedUiState() {
  if (wired) return
  wired = true
  // 事件只触发重新读取，旧面板携带的高版本号可能早于工作区回滚。
  onPanelEvent(stateEvent, () => {
    publishCache(false)
    invalidation ??= { generation: 0, delay: 800, timer: 0, reading: false }
    ++invalidation.generation
    syncInvalidation()
  })
  onPanelEvent(outbox.event, () => scheduleSave(retryDelay, publishCache(false)))
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || leaving) return
    visibleRefetch = true
    refreshVisiblePanel()
  })
  window.addEventListener('pagehide', () => {
    if (resync) window.clearTimeout(resync.timer)
    if (invalidation) { window.clearTimeout(invalidation.timer); invalidation.timer = 0 }
    if (!leaving) void flushSharedUiState(true)
  })
  window.addEventListener('pageshow', () => { leaving = false; void syncAfterExpiry(); syncInvalidation(); scheduleSave(0) })
}
