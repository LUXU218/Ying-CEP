import preview from './mock-assets/scene-preview.webm'
import workAreaPreview from './mock-assets/scene-work-area.webm'
import firstCut from './mock-assets/cut-1.jpg'
import secondCut from './mock-assets/cut-2.jpg'
import type { Adapter, Capabilities, Cue, Entry, Job, JobKind, LocalizationStatus, HostCallOptions, PanelViewId, Selection, TimerAuthority, TimerControlRequest, UiStateField, WorkspaceSyncConflict, WorkspaceUiState, WorkspaceUiStateReceipt } from './types'
import { acceptSelection, monotonicWallTime, nextSampleSequence, panelInstanceId } from './panel-sync'

const effectCatalog = [
  { match: 'ADBE Gaussian Blur 2', en: 'Gaussian Blur', zh: '高斯模糊', detail: 'Blur & Sharpen', plugin: 'adobe' },
  { match: 'CC Jaws', en: 'CC Jaws', zh: 'CC 锯齿开合', detail: 'Transition', plugin: 'cycore' },
  { match: 'CC Ball Action', en: 'CC Ball Action', zh: 'CC 球体动作', detail: 'Simulation', plugin: 'cycore' },
  { match: 'S_Light3D', en: 'S_Light3D', zh: 'S_3D 灯光', detail: 'Sapphire Lighting', plugin: 'continuum' },
]

function createLocalizationMock(entries: Entry[]) {
  const plugins = [
    { id: 'adobe', label: 'Adobe 原生效果', vendor: 'Adobe', selected: true, effect: true, language: true, effects: 56, fileCount: 14 },
    { id: 'continuum', label: 'Continuum (478 个效果)', vendor: 'BorisFX', selected: true, effect: true, language: true, effects: 476, fileCount: 478 },
    { id: 'mocha-ae', label: 'MochaAE', vendor: 'BorisFX', selected: true, effect: true, language: true, effects: 1, fileCount: 1 },
    { id: 'mocha-aegp', label: 'MochaAEAEGP', vendor: 'BorisFX', selected: false, effect: true, language: true, effects: 1, fileCount: 1 },
    { id: 'cycore', label: 'CycoreFX', vendor: 'Cycore', selected: true, effect: true, language: false, effects: 18, fileCount: 6 },
  ]
  let opened = false
  let pickerAdded: string | undefined
  let undo: Entry[] | undefined
  const scoped = { effect: 'CC Jaws', parameter: 'Direction', en: 'Center', zh: '中心', label: 'CC Jaws / Direction / Center' }
  let draft: { en: string; zh: string; reason: string; status: string }[] = []
  let automatic = false
  let sampleHistory = false
  let locked = false
  const autoRow = { kind: 'enum', effect: 'CC Jaws', parameter: 'Direction', en: 'Center', zh: '中心' }
  const translationSettings = {
    provider: 'custom', baseUrl: '', model: '', temperature: .1, batch: 25, concurrency: 3,
    budget: .5, useCache: true, hasKey: false, keyMasked: '', keyCanRestore: false, bundledAvailable: true,
    bundledSelected: false,
    providers: [{ key: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', model: '' }],
  }
  const panel = {
    targets: [{ id: 'sample', label: '界面样例 · JSX' }], targetIndex: 0, targetPath: '样例.jsx',
    usesSignedCopy: false, hasCepSigner: false, isScript: true, canRead: true, canRestore: false,
    busy: false, error: false, statusText: '',
  }
  const panelRows = [{ sourceText: 'Apply', origin: 'button', translation: '应用', selected: true }]
  const match = (term: string, ...fields: string[]) => fields.some((field) => field.toLowerCase().includes(term))
  function channels() {
    return {
      effect: { requested: plugins.some(group => group.selected && group.effect), status: '已就绪' },
      language: { requested: plugins.some(group => group.selected && group.language), status: '已就绪' },
    }
  }

  function saveWord(key = '', translation = '') {
    const row = entries.find((item) => item.original === key)
    if (row && translation) row.translation = translation
    else if (row) entries.splice(entries.indexOf(row), 1)
    else if (key && translation) entries.push({ original: key, translation })
  }

  function request(target: string, method: string, raw?: object) {
    const [path, query] = target.split('?', 2)
    const params = new URLSearchParams(query)
    const term = (params.get('q') || '').trim().toLowerCase()
    const body = (raw ?? {}) as {
      action?: string; id?: string; effect?: boolean; language?: boolean; key?: string; zh?: string; path?: string;
      enabled?: boolean; index?: number; names?: string[]; labels?: string[]; selected?: boolean | Record<string, string>;
      query?: string; words?: Record<string, string>; output?: string; favorites_only?: boolean; layer?: boolean; favorites?: string[];
      terms?: string[]; effectName?: string; effectMatchName?: string; parameterName?: string; parameterMatchName?: string;
      effects?: { matchName: string; name: string; count: number; missing: boolean; parameters: string[] }[];
      config?: { provider: string; base_url: string; model: string; temperature: number; batch_size: number; concurrency: number;
        budget_usd: number; use_cache: boolean }
    }
    const action = method === 'POST' ? body.action : undefined
    switch (path) {
      case '/localization/plugins':
      case '/localization/channels':
        for (const group of plugins) {
          if (action === 'clear') group.selected = false
          if (action === 'select-third-party') group.selected = group.vendor !== 'Adobe'
          if (action === 'toggle' && group.id === body.id) group.selected = !group.selected
          if (action === 'set' || (action === 'channels' && group.id === body.id)) {
            group.effect = Boolean(body.effect)
            group.language = Boolean(body.language)
          }
        }
        return { groups: plugins.map((group) => ({ ...group })), scanned: true, pending: false,
          selectedCount: plugins.filter((group) => group.selected).length, scanErrors: 0 }
      case '/localization/dictionary':
        if (action === 'save' || action === 'save-scoped') saveWord(body.key, body.zh)
        if (action === 'clear') undo = entries.splice(0)
        if (action === 'undo' && undo) {
          for (const row of undo) if (!entries.some(({ original }) => original === row.original)) entries.push(row)
          undo = undefined
        }
        if (action === 'preview-pack') return { preview: '模拟词典包 · 新增 1 条词条', verified: true }
        if (action === 'import-pack' || action === 'import-backup') {
          saveWord('Alpha Channel', 'Alpha 通道')
          return { message: '已模拟导入 1 条词条。' }
        }
        if (action === 'export-pack' || action === 'export-backup') return { message: '已模拟导出词典。' }
        return { canUndoClear: Boolean(undo), rows: entries.filter((row) => match(term, row.original, row.translation))
          .map((row) => ({ key: row.original, zh: row.translation, kind: row.kind })) }
      case '/localization/names':
        if (action === 'save') saveWord(body.key, body.zh)
        return { rows: effectCatalog.filter((row) => match(term, row.en, row.zh, row.match))
          .map((row) => ({ ...row, zh: entries.find((entry) => entry.original === row.en)?.translation || '',
            suite: row.detail, matchName: row.match, statusText: '模拟效果' })) }
      case '/localization/effect-options':
        if (action === 'save') scoped.zh = body.zh ?? ''
        return { options: match(term, scoped.label, scoped.zh) ? [{ ...scoped }] : [] }
      case '/localization/translation':
        if (action === 'start') draft = (body.names ?? []).map((en) => ({
          en, zh: entries.find((row) => row.original === en)?.translation ?? '', reason: '模拟草稿，可填写译名', status: '',
        }))
        if (action === 'edit') draft = draft.map((row) => row.en === body.key ? { ...row, zh: body.zh ?? '' } : row)
        if (action === 'accept') for (const row of draft.filter(({ zh }) => zh.trim())) saveWord(row.en, row.zh)
        if (action === 'accept' || action === 'discard') draft = []
        return { running: false, progress: 100, draft, draftAcceptableCount: draft.filter(({ zh }) => zh.trim()).length }
      case '/localization/translation-settings': {
        if (action === 'bundled') translationSettings.bundledSelected = true
        if (action === 'save' && body.config) {
          const { provider, base_url, model, temperature, batch_size, concurrency, budget_usd, use_cache } = body.config
          Object.assign(translationSettings, { provider, baseUrl: base_url, model, temperature, batch: batch_size,
            concurrency, budget: budget_usd, useCache: use_cache, bundledSelected: false })
          if (body.key !== undefined) {
            translationSettings.hasKey = Boolean(body.key)
            translationSettings.keyMasked = body.key ? '••••••••' : ''
          }
        }
        if (action === 'test' || action === 'connection') return { state: 'ok', message: '模拟连接成功。' }
        return { ...translationSettings }
      }
      case '/localization/capture':
        if (action === 'configure') automatic = Boolean(body.enabled)
        if (action === 'translate') {
          sampleHistory = true
          locked = false
        }
        if (action === 'lock') locked = true
        if (action === 'undo') sampleHistory = false
        return { enabled: automatic, running: false, pending: [], status: automatic ? '正在模拟监听当前合成。' : '',
          ...(params.get('view') === 'summary' ? {} : {
            history: sampleHistory ? [{ id: 'sample', origin: '模拟补译', count: 1, rows: [{ ...autoRow, locked }] }] : [],
          }) }
      case '/localization/visual-effects': return effectCatalog
      case '/localization/resolve-terms': {
        const map: Record<string, { original: string; translation: string }> = {}
        const reqEffects = (body.effects ?? []) as { name?: string; matchName?: string }[]
        for (const eff of reqEffects.slice(0, 200)) {
          const hit = effectCatalog.find(item =>
            (eff.matchName && item.match.toLowerCase() === eff.matchName.toLowerCase()) ||
            (eff.name && (item.en.toLowerCase() === eff.name.toLowerCase() || item.zh === eff.name)))
          if (hit) {
            const pair = { original: hit.en, translation: hit.zh }
            if (eff.matchName) map[eff.matchName] = pair
            if (eff.name) map[eff.name] = pair
          }
        }
        for (const term of (body.terms ?? []).slice(0, 200)) {
          if (map[term]) continue
          const effHit = effectCatalog.find(item => item.match === term || item.en === term || item.zh === term)
          if (effHit) {
            map[term] = { original: effHit.en, translation: effHit.zh }
            continue
          }
          const hit = entries.find(item => item.original === term || item.translation === term)
          if (hit) map[term] = { original: hit.original, translation: hit.translation }
        }
        return { map }
      }
      case '/localization/explain': {
        const param = body.parameterName || '参数'
        const hit = entries.find(item => item.original === param || item.translation === param)
        const notes: Record<string, string> = {
          Blurriness: '控制高斯模糊的扩散半径，数值越高画面越柔和虚化。',
          'Repeat Edge Pixels': '开启后自动补齐画面边缘像素，防止模糊时出现黑边透明。',
        }
        return {
          cached: false,
          original: hit?.original || param,
          translation: hit?.translation || param,
          summary: notes[hit?.original || param] || `调节「${hit?.translation || param}」的强度与作用范围，数值越大效果越明显。`,
        }
      }
      case '/localization/audit': {
        const scanned = body.effects ?? []
        const missingEffects = scanned.filter(item => item.missing).map(item => item.name)
        const untranslated: { effect: string; matchName: string; term: string }[] = []
        let totalTerms = 0
        let translatedTerms = 0
        for (const eff of scanned) {
          for (const term of new Set(eff.parameters)) {
            totalTerms += 1
            if (entries.some(row => row.original === term || row.translation === term)) translatedTerms += 1
            else untranslated.push({ effect: eff.name, matchName: eff.matchName, term })
          }
        }
        return {
          totalEffects: scanned.length, missingEffects, totalTerms, translatedTerms,
          coverage: totalTerms ? translatedTerms / totalTerms : 0, untranslated,
        }
      }
      case '/localization/coverage': {
        return {
          totalEffects: 1193,
          translatedEffects: 976,
          suites: [
            { id: '3dstroke', label: '3DStroke', total: 12, translated: 12, coverage: 1 },
            { id: 'adobe', label: 'Adobe 原生效果', total: 56, translated: 52, coverage: 52 / 56 },
            { id: 'anywhere2', label: 'Anywhere2', total: 4, translated: 0, coverage: 0 },
            { id: 'cepmanager', label: 'CEPManager', total: 2, translated: 2, coverage: 1 },
            { id: 'cineware', label: 'Cineware', total: 6, translated: 3, coverage: 0.5 },
            { id: 'colorista', label: 'Colorista-IV', total: 8, translated: 0, coverage: 0 },
            { id: 'continuum', label: 'Continuum', total: 478, translated: 478, coverage: 1 },
            { id: 'cmv', label: 'CreateMotionVectors_64', total: 1, translated: 1, coverage: 1 },
            { id: 'cycore', label: 'CycoreFX', total: 18, translated: 14, coverage: 14 / 18 },
            { id: 'optical', label: 'OpticalFlares_SuperLongSuiteName', total: 10, translated: 8, coverage: 0.8 },
          ],
        }
      }
      case '/localization/migration':
        if (action === 'dictionary') saveWord('Alpha Channel', 'Alpha 通道')
        if (action === 'translation') translationSettings.bundledSelected = false
        return { message: '已模拟迁入。' }
      case '/localization/panels':
        if (action === 'extract') return { ...panel, rows: panelRows.map((row) => ({ ...row })) }
        if (action === 'scan' && body.path) panel.targetPath = body.path
        if (action === 'translate') return { ...panel, translations: { Apply: '应用' } }
        if (action === 'save') {
          panelRows[0].translation = body.words?.Apply ?? ''
          panel.statusText = '已保存模拟译名。'
        }
        if (action === 'preview') return { ...panel, preview: {
          mode: body.output ? 'export' : 'apply', targetName: panel.targetPath,
          termCount: Object.keys(body.selected ?? {}).length, files: [body.output || panel.targetPath],
        } }
        if (action === 'commit' || action === 'restore') {
          panel.canRestore = action === 'commit'
          return { ...panel, rows: [], statusText: action === 'commit' ? '已模拟应用。' : '已模拟恢复。' }
        }
        return { ...panel }
      case '/localization/effects': {
        const host = getEffectHost()
        const applied = [...host.applied]
        if (action === 'open') opened = true
        if (action === 'dismiss') opened = false
        if (action === 'add') {
          const row = effectCatalog.find(({ match: id }) => id === body.id)
          if (row && opened) {
            applied.push(row)
            saveEffectHost(applied, host.parameters)
            pickerAdded = row.match
            opened = false
          }
        }
        if (action === 'remove' && opened && typeof body.index === 'number' &&
            Number.isInteger(body.index) && body.index >= 0 && body.index < applied.length) {
          applied.splice(body.index, 1)
          saveEffectHost(applied, host.parameters)
        }
        const text = body.query?.trim().toLowerCase() ?? term
        const result = opened ? (body.layer
          ? applied.map((row, index) => ({ ...row, match: undefined, instance: index, group: '图层 1' }))
          : effectCatalog.filter((row) => (!body.selected || plugins.some((group) => group.id === row.plugin && group.selected)) &&
            (!body.favorites_only || body.favorites?.includes(row.match))).map((row) => ({
            ...row, favorite: Boolean(body.favorites?.includes(row.match)), group: '搜索结果',
          }))).filter((row) => match(text, row.en, row.zh, row.match ?? '')) : []
        const receipt = action === 'view' || method === 'GET' ? pickerAdded : undefined
        if (receipt) pickerAdded = undefined
        return { results: result, busy: false, error: false, status: opened ? '已选中 1 个模拟图层。' : '', canApply: opened, applied: receipt }
      }
      default:
        throw new Error('浏览器模拟暂未提供此操作。')
    }
  }

  function toggleChannel(kind: 'effect' | 'lang', on: boolean) {
    const channel = kind === 'effect' ? 'effect' : 'language'
    for (const group of plugins) group[channel] = on
  }

  return { request, channels, toggleChannel }
}

const mockUiKey = 'aelocalizer-cep-mock-workspace-ui-state-v2'
const mockSyncKey = `${mockUiKey}-commit`
const mockEffectKey = 'aelocalizer-cep-mock-effect-host-v2'
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
const validId = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 128
const stamp = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const jsonEqual = (a: unknown, b: unknown) => {
  const encode = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return encode(a) === encode(b)
}
function mockEpoch() {
  const crypto = globalThis.crypto
  if (crypto?.randomUUID) return crypto.randomUUID()
  if (crypto?.getRandomValues) {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
  }
  return `${Date.now()}-${Math.random()}` // only for mock environments without Web Crypto
}
const receiptWindow = 64
const timerQueueLimit = 32
const cursorRotation = Number.MAX_SAFE_INTEGER - 1000
const own = (record: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(record, key)
const syncConflict = (code: WorkspaceSyncConflict['code'], message: string, data: WorkspaceSyncConflict['data']) =>
  Object.assign(new Error(message), { status: 409, code, data, committed: false })
const expiredReceipt = (data: WorkspaceSyncConflict['data']) =>
  syncConflict('receipt_expired', '该同步请求回执已过期，请同步最新状态。', data)
function checkWorkspaceEpoch(expected: unknown, current: WorkspaceSyncConflict['data']) {
  if (!validId(expected) || expected !== current.workspaceEpoch) {
    throw syncConflict('workspace_epoch_mismatch', '工作区代号已变更，请先同步最新快照。', current)
  }
}
function appendReceipt<T>(receipts: T[], receipt: T) {
  const recent = [...receipts.slice(1 - receiptWindow), receipt]
  while (bytes(recent) > 2 * 1024 * 1024) recent.shift()
  return recent
}
type MockCommand = { commandId: string; action: TimerControlRequest['action']; projectKey?: string; clientCommandSeq?: number }
type MockCommandQueue = { commandStreamEpoch?: string; nextExpectedSeq: number | null; stagedCommands: MockCommand[] }
type MockTimer = Pick<TimerAuthority, 'ownerId' | 'epoch' | 'expiresAt' | 'cursor' | 'paused' | 'controlAck'> & {
  priority: number; processedCommands?: string[]; controlReceipts?: TimerAuthority[]; commandClients?: Record<string, MockCommandQueue>
}
type MockWorkspace = { ui: WorkspaceUiState; receipts: WorkspaceUiStateReceipt[];
  timer?: MockTimer; processedRequests?: string[]; syncCommit?: string }
const uiFields = ['appearance', 'detachedPages', 'clockPrefs', 'projectTime'] as const
function normalizeMockTokens(ui: MockWorkspace['ui'], seed: string) {
  const tokens = ui.fieldCommitTokens
  ui.fieldCommitTokens = Object.fromEntries(uiFields.map(field => [field, validId(tokens?.[field]) ? tokens[field] :
    `legacy:${seed.slice(0, 64)}:${field}:${ui.fieldVersions[field]}`])) as WorkspaceUiState['fieldCommitTokens']
}
let mockWorkspace: MockWorkspace | undefined
let pendingWorkspaceEpoch: string | undefined
function workspaceStorage() {
  try { localStorage.getItem(mockUiKey); return localStorage }
  catch (error) { console.warn('模拟面板无法访问本地存储，设置仅保存在内存中', error) }
}
function storeMockWorkspace(workspace: MockWorkspace) {
  const storage = workspaceStorage()
  workspace.syncCommit = mockEpoch()
  if (storage) {
    const previous = storage.getItem(mockSyncKey)
    storage.setItem(mockSyncKey, workspace.syncCommit)
    try { storage.setItem(mockUiKey, JSON.stringify(workspace)) }
    catch (error) {
      // Never acknowledge a private write that other windows could execute again.
      try { storage.setItem(mockSyncKey, previous ?? '') }
      catch (failure) { console.warn('模拟面板无法还原同步标记', failure) }
      throw error
    }
  } else mockWorkspace = copy(workspace)
  pendingWorkspaceEpoch = undefined
}
function mockSnapshot(storage: Storage | undefined) {
  const witness = storage ? storage.getItem(mockSyncKey) || undefined : mockWorkspace?.syncCommit
  let workspace = !storage && mockWorkspace ? copy(mockWorkspace) : undefined
  if (storage) {
    try {
      const parsed = JSON.parse(storage.getItem(mockUiKey) ?? 'null')
      if (parsed?.ui?.fieldVersions) workspace = parsed
      else if (parsed?.fieldVersions) workspace = { ui: parsed, receipts: [] }
    } catch (error) { console.warn('模拟面板读取工作区失败', error) }
  }
  workspace ??= { ui: { workspaceEpoch: '', revision: 0,
    fieldVersions: { appearance: 0, detachedPages: 0, clockPrefs: 0, projectTime: 0 },
    fieldCommitTokens: { appearance: '', detachedPages: '', clockPrefs: '', projectTime: '' },
    appearance: null, detachedPages: [], clockPrefs: null, projectTime: null }, receipts: [] }
  return { workspace, witness }
}
async function readMockWorkspace(readOnly = false) {
  const storage = workspaceStorage()
  let { workspace, witness } = mockSnapshot(storage)
  if (storage && workspace.syncCommit !== witness) {
    // 跨窗口的提交标记和内容分两次送达。只在两者不符时等候同次提交的
    // 内容事件。若一帧内仍无更新，按原规则处理持久化状态回滚。
    await new Promise<void>(resolve => {
      function finish() {
        window.clearTimeout(timer)
        window.removeEventListener('storage', changed)
        resolve()
      }
      function changed(event: StorageEvent) {
        if (event.key === mockUiKey) finish()
      }
      const timer = window.setTimeout(finish, 16)
      window.addEventListener('storage', changed)
    })
    const latest = mockSnapshot(storage)
    workspace = latest.workspace
    witness = latest.witness
  }
  if (!Array.isArray(workspace.receipts)) workspace.receipts = []
  const restored = workspace.syncCommit !== witness
  const initialize = restored || !validId(workspace.ui.workspaceEpoch) || !witness ||
    uiFields.some(field => !validId(workspace.ui.fieldCommitTokens?.[field]))
  if (readOnly && initialize) {
    throw Object.assign(new Error('请先读取本机工作区状态。'), { status: 409, code: 'ui_state_not_initialized', committed: false })
  }
  if (restored) workspace.ui.workspaceEpoch = `restore:${witness ?? ''}/${workspace.syncCommit ?? ''}`
  else if (!validId(workspace.ui.workspaceEpoch)) workspace.ui.workspaceEpoch = pendingWorkspaceEpoch ??= mockEpoch()
  normalizeMockTokens(workspace.ui, workspace.syncCommit ?? workspace.ui.workspaceEpoch)
  if (restored) {
    workspace.processedRequests = [...new Set([...(workspace.processedRequests ?? []),
      ...workspace.receipts.flatMap(receipt => receipt.requestId ? [receipt.requestId] : [])])]
    workspace.receipts = []
    const lease = workspace.timer
    if (lease) {
      lease.processedCommands = [...new Set([...(lease.processedCommands ?? []), ...(lease.controlAck ?? []),
        ...(lease.controlReceipts ?? []).flatMap(receipt => receipt.commandId ? [receipt.commandId] : []),
        ...Object.values(lease.commandClients ?? {}).flatMap(client => client.stagedCommands.map(command => command.commandId))])]
      lease.ownerId = null
      lease.priority = 0
      lease.expiresAt = 0
      lease.controlAck = []
      delete lease.controlReceipts
      delete lease.commandClients
    }
  }
  return { workspace, initialize }
}
function withMockLock<T>(key: string, operation: () => T): T | Promise<T> {
  return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request(key, operation) : operation()
}

type MockEffectHost = { id: string; applied: typeof effectCatalog; parameters: boolean; rows: NonNullable<Selection['effects']> }
let effectHost: MockEffectHost | undefined
function persistEffectHost(host: MockEffectHost) {
  workspaceStorage()?.setItem(mockEffectKey, JSON.stringify(host))
  return effectHost = host
}
function enrichEffectHost(host: MockEffectHost) {
  if (host.parameters) return host
  const rows = host.rows.map(row => row.matchName === effectCatalog[0].match ? { ...row, parameters: [
    { name: 'Blurriness', matchName: 'ADBE Gaussian Blur 2-0001', path: [1] },
    { name: 'Repeat Edge Pixels', matchName: 'ADBE Gaussian Blur 2-0003', path: [3] },
  ] } : row)
  return persistEffectHost({ ...host, parameters: true, rows })
}
function saveEffectHost(applied: typeof effectCatalog, parameters: boolean) {
  const id = mockEpoch()
  const rows = applied.map((row, i) => ({
    name: row.en, matchName: row.match, layerId: 1, index: i + 1, refId: `${id}:${i}`,
  }))
  const host = { id, applied, parameters: false, rows }
  return parameters ? enrichEffectHost(host) : persistEffectHost(host)
}
function getEffectHost() {
  try {
    const raw = localStorage.getItem(mockEffectKey)
    if (raw) return JSON.parse(raw) as MockEffectHost
  } catch (error) { console.warn('模拟面板读取效果失败，使用内存记录', error) }
  return effectHost ?? saveEffectHost([effectCatalog[0], effectCatalog[2], effectCatalog[3]], false)
}

async function mockTimerOperation(path: string, raw: unknown = {}) {
  const invalid = () => Object.assign(new Error('工程计时请求无效。'), { code: 'invalid_timer_state', status: 400, committed: false })
  if (!isRecord(raw)) throw invalid()
  const { workspace, initialize } = await readMockWorkspace(), saved = workspace.ui
  const record = (value: unknown) => isRecord(value) ? value : {}
  const legacy = record(saved.projectTime?.timer)
  const lease: MockTimer = workspace.timer ?? { ownerId: null, priority: 0, epoch: 0, expiresAt: 0,
    cursor: typeof legacy.cursor === 'number' && legacy.cursor >= 0 ? legacy.cursor : 0,
    paused: legacy.paused === true, controlAck: [] }
  if (!Array.isArray(lease.controlAck)) lease.controlAck = []
  const { clientId, epoch, expectedCursor, nextCursor, paused, commandId, action, projectKey, priority = 0,
    clientCommandSeq, expectedWorkspaceEpoch, expectedProjectTimeCommitToken, commandStreamEpoch, resetCommandStream } = raw
  const initialStream = `${saved.workspaceEpoch}:initial`
  const commandClient = () => validId(clientId) && own(lease.commandClients ?? {}, clientId) ? lease.commandClients![clientId] : undefined
  const stream = () => {
    const client = commandClient()
    return { commandStreamEpoch: client?.commandStreamEpoch ?? initialStream, nextExpectedSeq: client ? client.nextExpectedSeq : 1,
      stagedSeqs: (client?.stagedCommands ?? []).map(command => command.clientCommandSeq!).sort((a, b) => a - b) }
  }
  const authority = (): TimerAuthority => ({ workspaceEpoch: saved.workspaceEpoch, ownerId: lease.ownerId,
    epoch: lease.epoch, expiresAt: lease.expiresAt, cursor: lease.cursor, paused: lease.paused,
    projectTime: saved.projectTime, projectTimeCommitToken: saved.fieldCommitTokens.projectTime, controlAck: lease.controlAck, ...stream() })
  const checkCommandStream = (expected: unknown) => {
    const current = authority()
    if (expected !== current.commandStreamEpoch) {
      throw syncConflict('timer_command_stream_mismatch', '工程计时命令流已废止，请同步当前命令流。', current)
    }
  }
  function commit(receipt = authority(), write = true) {
    if (write || initialize) storeMockWorkspace({ ...workspace, timer: lease })
    return { ...receipt, ...stream() }
  }
  function advanceEpoch() {
    lease.epoch = stamp(lease.epoch) && lease.epoch < Number.MAX_SAFE_INTEGER ? lease.epoch + 1 : 1
  }
  function advanceCursor() {
    if (!stamp(lease.cursor) || lease.cursor >= cursorRotation) {
      advanceEpoch()
      lease.cursor = 0
      return true
    }
    lease.cursor++
    return false
  }
  function updateLedger(value: unknown, preserveHistory = false, command?: MockCommand) {
    const source = record(value), timer = record(source.timer), daily = record(source.daily)
    const ledger = { ...(preserveHistory ? source : {}),
      timer: { ...(preserveHistory || bytes(timer) <= 4096 ? timer : {}), cursor: lease.cursor, paused: lease.paused,
        ...(command?.action === 'reset' ? { sessionSeconds: 0, sessionEpoch: lease.cursor } : {}) },
      daily: preserveHistory || bytes(daily) <= 4096 ? daily : {},
      projects: preserveHistory ? { ...record(source.projects) } : Object.create(null) as Record<string, unknown> }
    if (!preserveHistory) {
      const entries = Object.entries(record(source.projects)).filter((row): row is [string, Record<string, unknown>] => isRecord(row[1]))
      const updated = (row: Record<string, unknown>) => typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
      entries.sort(([a, left], [b, right]) => updated(right) - updated(left) || (a < b ? -1 : 1))
      for (const [key, row] of entries.slice(0, 40)) {
        ledger.projects[key] = row
        if (bytes(ledger) > 26000) delete ledger.projects[key]
      }
    }
    if (command?.action === 'removeProject') delete ledger.projects[command.projectKey!]
    saved.projectTime = copy(ledger)
    saved.revision++
    saved.fieldVersions.projectTime++
    saved.fieldCommitTokens.projectTime = mockEpoch()
  }
  if (path.endsWith('/timer-lease')) {
    if (!validId(clientId) || !stamp(priority) || (resetCommandStream !== undefined && typeof resetCommandStream !== 'boolean')) throw invalid()
    if (resetCommandStream || expectedWorkspaceEpoch !== undefined) checkWorkspaceEpoch(expectedWorkspaceEpoch, authority())
    if (resetCommandStream) {
      checkCommandStream(commandStreamEpoch)
      lease.processedCommands = [...new Set([...(lease.processedCommands ?? lease.controlAck),
        ...(commandClient()?.stagedCommands ?? []).map(command => command.commandId)])]
      lease.commandClients = { ...lease.commandClients, [clientId]: {
        commandStreamEpoch: mockEpoch(), nextExpectedSeq: 1, stagedCommands: [],
      } }
      return commit()
    }
    const now = Date.now()
    if (lease.expiresAt <= now || lease.ownerId === null || (lease.ownerId !== clientId && priority > lease.priority)) {
      lease.ownerId = clientId
      advanceEpoch()
    } else if (lease.ownerId !== clientId) return commit(authority(), false)
    lease.priority = priority
    lease.expiresAt = now + 5000
    if (!stamp(lease.cursor) || lease.cursor === Number.MAX_SAFE_INTEGER) updateLedger(saved.projectTime, advanceCursor())
    return commit()
  }
  checkWorkspaceEpoch(expectedWorkspaceEpoch, authority())
  if (path.endsWith('/timer-checkpoint')) {
    if (expectedProjectTimeCommitToken !== saved.fieldCommitTokens.projectTime) {
      throw syncConflict('timer_lease_stale', '工程计时账本已更新。', authority())
    }
    if (!validId(clientId) || !isRecord(raw.projectTime) ||
        (paused !== undefined && typeof paused !== 'boolean') || (commandId !== undefined && !validId(commandId))) throw invalid()
    if (!stamp(epoch)) throw invalid()
    if (!stamp(expectedCursor) || !stamp(nextCursor) || nextCursor !== expectedCursor + 1) {
      throw Object.assign(new Error('工程计时游标必须逐次递增。'), { code: 'invalid_timer_cursor', status: 400, committed: false })
    }
    if (lease.ownerId !== clientId || lease.epoch !== epoch || lease.cursor !== expectedCursor || lease.expiresAt <= Date.now()) {
      throw syncConflict('timer_lease_stale', '工程计时租约或检查点已更新。', authority())
    }
    if (advanceCursor()) {
      updateLedger(saved.projectTime, true)
      return commit({ ...authority(), cursorRotated: true })
    }
    lease.paused = paused ?? lease.paused
    updateLedger(raw.projectTime)
    return commit({ ...authority(), ...(commandId === undefined ? {} : { commandId }) })
  }
  if (!validId(commandId) || (action !== 'pause' && action !== 'resume' && action !== 'reset' && action !== 'removeProject') ||
      (action === 'removeProject' && (typeof projectKey !== 'string' || !projectKey.trim() || projectKey.length > 4096)) ||
      (clientId !== undefined && !validId(clientId)) ||
      (clientCommandSeq !== undefined && (!validId(clientId) || !stamp(clientCommandSeq) || !clientCommandSeq)) ||
      (commandStreamEpoch !== undefined && (!validId(clientId) || clientCommandSeq === undefined))) throw invalid()
  checkCommandStream(commandStreamEpoch === undefined ? initialStream : commandStreamEpoch)
  const receipts = lease.controlReceipts ?? []
  const existing = receipts.find(receipt => receipt.commandId === commandId)
  if (existing) {
    if ((existing.commandStreamEpoch ?? initialStream) !== (commandStreamEpoch ?? initialStream)) throw expiredReceipt(authority())
    return commit({ ...authority(), status: 'applied', commandId }, false)
  }
  const processed = lease.processedCommands ?? lease.controlAck
  if (processed.includes(commandId)) throw expiredReceipt(authority())

  const clients = lease.commandClients ?? {}
  const conflict = () => syncConflict('timer_command_conflict', '工程计时命令 ID 或序号已被占用。', authority())
  const sequence = stamp(clientCommandSeq) && validId(clientId) ? { clientId, seq: clientCommandSeq } : undefined
  const command: MockCommand = { commandId, action, ...(action === 'removeProject' ? { projectKey: projectKey as string } : {}),
    clientCommandSeq: sequence?.seq }
  const staged = (): TimerAuthority => ({ ...authority(), status: 'staged', commandId })
  const client: MockCommandQueue | undefined = sequence && (commandClient() ??
    { commandStreamEpoch: initialStream, nextExpectedSeq: 1, stagedCommands: [] })
  if (sequence && client && (client.nextExpectedSeq === null || sequence.seq < client.nextExpectedSeq)) throw expiredReceipt(authority())
  for (const [owner, queue] of Object.entries(clients)) {
    const prior = queue.stagedCommands.find(item => item.commandId === commandId)
    if (!prior) continue
    if (owner !== clientId || prior.clientCommandSeq !== sequence?.seq || prior.action !== action || prior.projectKey !== command.projectKey) {
      throw conflict()
    }
    return commit(staged(), false)
  }
  if (sequence && client && !own(clients, sequence.clientId)) {
    Object.defineProperty(clients, sequence.clientId, { value: client, enumerable: true })
    lease.commandClients = clients
  }
  if (sequence && client && client.nextExpectedSeq !== null && sequence.seq > client.nextExpectedSeq) {
    if (client.stagedCommands.some(item => item.clientCommandSeq === sequence.seq)) throw conflict()
    if (client.stagedCommands.length >= timerQueueLimit) {
      throw syncConflict('timer_queue_full', '工程计时乱序队列已满，请先补交缺失的命令。', authority())
    }
    if (!stamp(lease.cursor)) updateLedger(saved.projectTime, advanceCursor())
    client.stagedCommands.push(command)
    return commit(staged())
  }
  const apply = (executed: MockCommand) => {
    if (executed.action === 'pause' || executed.action === 'resume') lease.paused = executed.action === 'pause'
    advanceCursor()
    updateLedger(saved.projectTime, true, executed)
    lease.controlAck = [...lease.controlAck.slice(1 - receiptWindow), executed.commandId]
    if (client) {
      const seq = executed.clientCommandSeq!
      client.nextExpectedSeq = seq < Number.MAX_SAFE_INTEGER ? seq + 1 : null
    }
  }
  const receipt = (id: string): TimerAuthority => ({ ...authority(), status: 'applied', commandId: id })
  const ids = [commandId]
  let recent = receipts
  apply(command)
  while (client) {
    const next = client.stagedCommands.findIndex(item => item.clientCommandSeq === client.nextExpectedSeq)
    if (next === -1) break
    const [ready] = client.stagedCommands.splice(next, 1)
    apply(ready)
    recent = appendReceipt(recent, receipt(ready.commandId))
    ids.push(ready.commandId)
  }
  const result = receipt(commandId)
  lease.controlReceipts = appendReceipt(recent, result)
  lease.processedCommands = [...processed, ...ids]
  return commit(result)
}

const previewProject = { path: 'E:/工程样例/片头合成_主工程.aep', sessionId: 'preview' }
const previewCompName = '片头_01'

export function createMockAdapter(): Adapter {
  const capabilities: Capabilities = {
    version: 1, mode: 'mock', localization: true, sceneDetection: true,
    media: Object.fromEntries(['sceneDetection', 'sceneExport', 'enhancement', 'deduplicate', 'repair', 'interpolation',
      'interpolationAnime', 'upscaleGeneral', 'upscaleAnime', 'upscaleAnime2x', 'mattePerson', 'matteSubject', 'matteTrack',
      'matteVideoFine', 'audioExtract', 'audioSeparate', 'transcribe', 'subtitleTranslation',
      'subtitleExport', 'beatMarkers', 'quickExport'].map(key => [key, { available: true }])),
    mediaModels: {
      interpolation: [
        { id: 'auto', label: '自动推荐', tier: 'auto', hardware: '按素材优先高画质，异常自动回退', available: true },
        { id: 'pg104', label: 'GMFSS PG104 · Fortuna', tier: 'high', hardware: 'CUDA 高配（动漫流畅）', available: true },
        { id: 'rife426', label: 'Practical-RIFE 4.26', tier: 'high', hardware: 'CUDA / PyTorch 通用高画质', available: true },
        { id: 'rife', label: 'RIFE NCNN', tier: 'light', hardware: 'Vulkan 轻量（低显存 / A卡适用）', available: true },
        { id: 'ffmpeg', label: 'FFmpeg 运动插帧', tier: 'cpu', hardware: '纯 CPU · 零显存兼容', available: true },
      ],
      upscale: [
        { id: 'auto', label: '自动推荐', tier: 'auto', hardware: '通用 Real-ESRGAN，动漫优先 Real-CUGAN', available: true, scales: [2, 4] },
        { id: 'esrganGeneral', label: 'Real-ESRGAN x4plus', tier: 'high', hardware: 'Vulkan · 实拍/通用高清', available: true, scales: [2, 4] },
        { id: 'cuganAnime', label: 'Real-CUGAN Pro/SE', tier: 'high', hardware: 'Vulkan · 动漫锐利高精', available: true, scales: [2, 4] },
        { id: 'esrganAnime', label: 'Real-ESRGAN AnimeVideo', tier: 'light', hardware: 'Vulkan · 动漫轻量高速', available: true, scales: [2, 4] },
      ],
      transcribe: [
        { id: 'auto', label: '自动推荐', tier: 'auto', hardware: '优先 Qwen3-ASR 逐词对齐', available: true },
        { id: 'qwen3Asr:vulkan', label: 'Qwen3-ASR-0.6B（Vulkan）', tier: 'high', hardware: 'GPU 加速 · 字级对齐', available: true },
        { id: 'qwen3Asr:cpu', label: 'Qwen3-ASR-0.6B（CPU）', tier: 'balanced', hardware: '纯 CPU · 字级对齐', available: true },
        { id: 'whisper', label: 'whisper.cpp', tier: 'light', hardware: '轻量省显存 · 广泛兼容', available: true },
      ],
      matte: [
        { id: 'person', model: 'MODNet', label: 'MODNet · 轻量快速', tier: 'light', hardware: 'CPU/低显存 · 人物视频/图片', available: true },
        { id: 'subject', model: 'BiRefNet', label: 'BiRefNet-matting', tier: 'high', hardware: '高精度边缘 · 静态图片主体', available: true },
        { id: 'track', model: 'SAM 2.1', label: 'SAM 2.1 · 点选跟踪', tier: 'balanced', hardware: 'CPU/内存 · 指定视频主体', available: true },
        { id: 'videoFine', model: 'MAM2', label: 'Matting Anything 2', tier: 'high', hardware: 'CUDA BF16 高配 · 视频精细抠图', available: true },
      ],
      audioSeparate: [
        { id: 'auto', label: '自动推荐', tier: 'auto', hardware: '优先 CUDA 加速，无 CUDA 运行库时自动切 CPU', available: true },
        { id: 'roformer:cuda', label: 'Mel-Band RoFormer（CUDA）', tier: 'high', hardware: 'NVIDIA CUDA FP32 · 高速分离', available: true },
        { id: 'roformer:cpu', label: 'Mel-Band RoFormer（CPU）', tier: 'cpu', hardware: '纯 CPU 兼容 · 无需 CUDA（耗时较长）', available: true },
      ],
    },
    tutorials: { metadata: { available: true }, notes: { available: true }, discover: { available: true } },
    localizationFeatures: {
      resolveTerms: { available: true }, explain: { available: true }, audit: { available: true }, coverage: { available: true },
    },
    library: { renderPresetPreview: { available: true } },
  }
  const entries: Entry[] = [
    { original: 'Gaussian Blur', translation: '高斯模糊', kind: '效果' },
    { original: 'Blurriness', translation: '模糊度', kind: '参数' },
    { original: 'Repeat Edge Pixels', translation: '重复边缘像素', kind: '参数' },
  ]
  const localization = createLocalizationMock(entries)
  const jobs = new Map<string, Job>()
  const mockJobPrefix = 'aelocalizer-cep-mock-job:'
  const mockView = new URLSearchParams(window.location.search).get('view') ?? 'panel'
  const mockWindowName = (view: string) => 'aelocalizerMock_' + view
  window.name = mockWindowName(mockView)
  function rememberJob(job: Job) {
    jobs.set(job.id, job)
    try { localStorage.setItem(mockJobPrefix + job.id, JSON.stringify(job)) }
    catch (error) { console.warn('模拟任务仅保存在内存中', error) }
  }
  function listJobs() {
    const shared = new Map(jobs)
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (key?.startsWith(mockJobPrefix)) {
          const job = JSON.parse(localStorage.getItem(key) || 'null') as Job | null
          if (job?.id && job.selection) shared.set(job.id, job)
        }
      }
    } catch (error) { console.warn('模拟面板读取共享任务失败，保留已加载的任务', error) }
    return [...shared.values()].sort((a, b) => b.id.localeCompare(a.id))
  }
  let engine: LocalizationStatus = { state: 'stopped', build: '25.6.0.101' }
  const directories: Record<string, string> = {}
  const folderLists: Record<'all' | 'video' | 'image' | 'audio' | 'preset', string[]> = {
    all: ['E:/素材样例'],
    video: ['E:/素材样例/转场视频'],
    image: ['E:/素材样例/人物立绘'],
    audio: ['E:/素材样例/音效人声'],
    preset: ['E:/素材样例/常用预设'],
  }
  const mockPresets = new Map<string, object>()
  let mockFolderPickIndex = 0
  const mockFolderChoices = ['E:/素材库/实拍转场', 'E:/素材库/粒子光效', 'E:/素材库/动效预设', 'E:/素材库/音效合集']
  const fixtureFolders = { video: '视频', audio: '音频', image: '图片', preset: '预设' }
  let nextPresetVideo = preview
  let mockCurve = { x1: 0.33, y1: 0, x2: 0.67, y2: 1 }
  const stale = () => Object.assign(new Error('AE 选区已变化，请刷新后重试。'), { code: 'stale_selection' })
  const toolTokens = new Map<string, string>()
  let toolGeneration = 0
  function checkToolToken(scope: string, raw?: object) {
    const args = raw as { token?: string; applyToCurrent?: boolean } | undefined
    if (args?.token !== undefined ? ![toolTokens.get(scope), toolTokens.get('legacy')].includes(args.token)
      : args?.applyToCurrent !== true) throw stale()
  }
  const snippets = [
    { id: 'sn_demo_1', name: '轻微呼吸缩放', code: 'var s = 100 + Math.sin(time * 3) * 3;\n[s, s];', updatedAt: '2026-12-06T12:00:00Z' },
  ]
  const files = [
    { id: 'fixture', name: '镜头检测样片.webm', path: preview, kind: 'video',
      folderPath: 'E:/素材样例/转场视频', folder: '转场视频', folderName: '转场视频',
      modified: 4, size: 0, tags: ['转场', '样片'], favorite: true, presetVideoPath: null as string | null, presetImagePath: null as string | null },
    { id: 'fixture-2', name: '版本PV_01_缩拉里斯.mp4', path: workAreaPreview, kind: 'video',
      folderPath: 'E:/素材样例/转场视频', folder: '转场视频', folderName: '转场视频',
      modified: 5, size: 0, tags: ['PV', '转场'], favorite: false, presetVideoPath: null as string | null, presetImagePath: null as string | null },
    { id: 'cut-still', name: '灯光遮罩_01.jpg', path: secondCut, kind: 'image',
      folderPath: 'E:/素材样例/人物立绘', folder: '人物立绘', folderName: '人物立绘',
      modified: 3, size: 0, tags: ['贴图'], favorite: false, presetVideoPath: null as string | null, presetImagePath: null as string | null },
    { id: 'cut-still-2', name: '8k千校.png', path: firstCut, kind: 'image',
      folderPath: 'E:/素材样例/人物立绘', folder: '人物立绘', folderName: '人物立绘',
      modified: 3, size: 0, tags: ['立绘'], favorite: true, presetVideoPath: null as string | null, presetImagePath: null as string | null },
    { id: 'audio-sample', name: '访谈_人声轨.wav', path: preview, kind: 'audio',
      folderPath: 'E:/素材样例/音效人声', folder: '音效人声', folderName: '音效人声',
      modified: 2, size: 0, tags: ['人声'], favorite: false, presetVideoPath: null as string | null, presetImagePath: null as string | null },
    { id: 'preset-fade', name: '文字淡入.ffx', path: '素材样例/文字淡入.ffx', kind: 'preset',
      folderPath: 'E:/素材样例/常用预设', folder: '常用预设', folderName: '常用预设',
      modified: 1, size: 0, tags: ['文字', '动效'], favorite: true, presetVideoPath: preview as string | null, presetImagePath: firstCut as string | null },
    { id: 'preset-glow', name: '扫光辉光_样例.aelocpreset', path: 'E:/素材样例/常用预设/扫光辉光_样例.aelocpreset', kind: 'preset',
      folderPath: 'E:/素材样例/常用预设', folder: '常用预设', folderName: '常用预设',
      modified: 2, size: 1480, tags: ['发光', '图层预设'], favorite: false, presetVideoPath: null as string | null, presetImagePath: secondCut as string | null },
  ]
  mockPresets.set('preset-glow', {
    version: 1,
    effects: [
      { matchName: 'ADBE Gaussian Blur 2', name: '高斯模糊', enabled: true, props: [] },
      { matchName: 'ADBE Glow2', name: '发光', enabled: true, props: [] },
    ],
    transforms: [{ matchName: 'ADBE Scale', name: '缩放', keys: [] }],
  })
  const previewEffects = effectCatalog.map(({ match }) => ({
    ...files[0], kind: 'preset', id: 'effect:' + match, name: match, effectMatch: match, path: '',
    tags: [] as string[], favorite: false, presetVideoPath: null as string | null, presetImagePath: null as string | null,
  }))
  function buildLibraryResponse() {
    const folderMap = new Map<string, { path: string; name: string; count: number; kinds: Set<string> }>()
    for (const item of files) {
      const fp = item.folderPath || '素材样例'
      const fn = item.folderName || '素材样例'
      const entry = folderMap.get(fp) ?? { path: fp, name: fn, count: 0, kinds: new Set<string>() }
      entry.count += 1
      entry.kinds.add(item.kind)
      folderMap.set(fp, entry)
    }
    const folders = [...folderMap.values()].map(row => ({
      path: row.path, name: row.name, count: row.count, kinds: [...row.kinds],
    })).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    return {
      directories: { ...directories },
      folderLists: {
        all: [...folderLists.all],
        video: [...folderLists.video],
        image: [...folderLists.image],
        audio: [...folderLists.audio],
        preset: [...folderLists.preset],
      },
      folders,
      items: files.map(item => ({ ...item })),
    }
  }
  const lessons = [
    {
      id: 'https://www.bilibili.com/video/BV16g411H7AX/', url: 'https://www.bilibili.com/video/BV16g411H7AX/',
      title: 'After Effects 入门课程', topic: '基础', vendor: 'bilibili', progress: 0, duration: 1520, favorite: false,
      notes: [] as { id: string; time: number; text: string; createdAt: string }[],
      playerUrl: 'https://player.bilibili.com/player.html?bvid=BV16g411H7AX&autoplay=0', curated: true,
      lastOpenedAt: '',
    },
    {
      id: 'https://www.bilibili.com/video/BV1QR4y1n7pM/', url: 'https://www.bilibili.com/video/BV1QR4y1n7pM/',
      title: 'Adobe AE 教程中文字幕合集', topic: '合成与跟踪', vendor: 'bilibili', progress: 142, duration: 860, favorite: true,
      notes: [
        { id: 'n_demo_1', time: 45, text: '3D 摄像机跟踪前先预合成稳定画面', createdAt: '2026-12-06T12:00:00Z' },
        { id: 'n_demo_2', time: 142, text: '选择 3 个共面点创建实底与摄像机', createdAt: '2026-12-06T12:05:00Z' },
      ],
      playerUrl: 'https://player.bilibili.com/player.html?bvid=BV1QR4y1n7pM&autoplay=0', curated: true,
      lastOpenedAt: '2026-12-06T12:00:00Z',
    },
    {
      id: 'https://www.douyin.com/video/7297211253997489446', url: 'https://www.douyin.com/video/7297211253997489446',
      title: '认识关键帧曲线与丝滑缓动', topic: '关键帧', vendor: 'douyin', progress: 48, duration: 185, favorite: false,
      notes: [] as { id: string; time: number; text: string; createdAt: string }[],
      playerUrl: '', curated: true, lastOpenedAt: '2026-12-06T11:30:00Z',
    },
    {
      id: 'https://www.douyin.com/video/7405470500589194550', url: 'https://www.douyin.com/video/7405470500589194550',
      title: 'AE 时间重映射与黑帧处理实战', topic: '时间重映射', vendor: 'douyin', progress: 0, duration: 240, favorite: false,
      notes: [] as { id: string; time: number; text: string; createdAt: string }[],
      playerUrl: '', curated: true, lastOpenedAt: '',
    },
  ]

  function schedule(job: Job) {
    for (const progress of [0.2, 0.65, 1]) {
      window.setTimeout(() => {
        if (listJobs().find(item => item.id === job.id)?.state !== 'running') return
        job.progress = progress
        if (progress < 1) { rememberJob(job); return }
        job.state = 'completed'
        // The generated six-second fixture cuts at two and four source seconds.
        const workArea = job.selection.range === 'workArea'
        const layers = job.selection.layers.length ? job.selection.layers
          : [{ id: 0, rangeStart: 0, rangeEnd: 6 }]
        job.results = layers.map(layer => {
          const layerId = layer.id
          const previewUrl = workArea ? workAreaPreview : preview
          const previewDuration = workArea ? 4 : 6
          if (job.kind === 'sceneDetection') {
            const fixed = Number(job.options.seconds || 3)
            const cuts = job.options.mode === 'fixed' && Number.isFinite(fixed) && fixed > 0
              ? Array.from({ length: Math.min(100, Math.max(0, Math.ceil((layer.rangeEnd - layer.rangeStart) / fixed) - 1)) },
                (_, index) => layer.rangeStart + fixed * (index + 1)) : [5.5, 7.5]
            return { layerId, cuts, previewUrl, previewDuration,
              thumbnails: cuts.map((time, index) => ({ time, path: index ? secondCut : firstCut })) }
          }
          if (job.kind === 'sceneExport') {
            return {
              layerId, previewUrl, previewDuration,
              artifacts: [
                { path: preview, name: 'clip_001.mp4', mediaType: 'video' as const, duration: 2 },
                { path: workAreaPreview, name: 'clip_002.mp4', mediaType: 'video' as const, duration: 2 },
                { path: preview, name: 'clip_003.mp4', mediaType: 'video' as const, duration: 2 },
              ],
            }
          }
          if (job.kind === 'transcribe' || job.kind === 'subtitleTranslation' || job.kind === 'subtitleExport') {
            const captions = (job.options.captionsByLayer as Record<number, Cue[]> | undefined)?.[layerId] ??
              [{ start: 0.5, end: 1.75, text: '第一段样片' }, { start: 2.25, end: 3.75, text: '第二段样片' }]
            const selected = (job.options.languages as string[] | undefined) ?? []
            const srt = selected.length ? selected : [String(job.options.language ?? 'source')]
            return { layerId, previewUrl, previewDuration, captions,
              versions: selected.map(language => ({ language, captions: captions.map(cue => ({ ...cue, text: '[' + language + '] ' + cue.text })) })),
              artifacts: srt.map(language => ({ path: 'sample.' + language + '.srt', mediaType: 'srt' as const,
                name: '样片 · ' + language, language })) }
          }
          if (job.kind === 'enhance' && job.options.deduplicate === 'review') {
            return { layerId, previewUrl, previewDuration, duplicateRuns: [{ start: layer.rangeStart, end: layer.rangeStart + 1, frames: 24 }] }
          }
          if (job.kind === 'matte' && job.options.pickFrame) {
            const idx = typeof job.options.frameIndex === 'number' ? job.options.frameIndex : 0
            return { layerId, previewPath: idx % 2 === 1 ? secondCut : firstCut, frameIndex: idx, totalFrames: 8, artifacts: [] }
          }
          if (job.kind === 'matte' && job.options.mode === 'videoFine') {
            return { layerId, previewUrl, previewDuration, matteModel: { provider: 'Matting Anything 2（模拟）' },
              artifacts: [{ path: secondCut, name: '模拟结果', mediaType: 'sequence', duration: previewDuration }] }
          }
          if (job.kind === 'beatMarkers') {
            const start = layer.rangeStart
            const dur = Math.max(0.5, layer.rangeEnd - start)
            const waveform = Array.from({ length: 120 }, (_, i) => {
              const beat = i % 10 === 0 ? 0.88 : i % 5 === 0 ? 0.56 : 0.16 + ((i * 17) % 10) * 0.025
              return Number(beat.toFixed(3))
            })
            const step = 0.5
            const markers = []
            for (let t = start + 0.5; t < start + dur - 0.1; t += step) {
              markers.push({ time: Number(t.toFixed(3)), strength: markers.length % 2 === 0 ? 0.94 : 0.72 })
            }
            return { layerId, bpm: 120, waveform, markers }
          }
          if (job.kind === 'quickExport') {
            const fmt = String(job.options.format || 'mp4_hq')
            const gif = fmt === 'gif'
            const ext = gif ? 'gif' : fmt === 'alpha_webm' ? 'webm' : fmt === 'alpha_mov' ? 'mov' : 'mp4'
            return {
              layerId, previewUrl, previewDuration,
              artifacts: [{
                path: gif ? secondCut : preview,
                name: `${job.selection.composition?.name || '导出'}_${fmt}.${ext}`,
                mediaType: gif ? 'image' as const : 'video' as const,
                duration: previewDuration, width: 1920, height: 1080, frameRate: gif ? 15 : 24,
              }],
            }
          }
          const mediaType = job.kind === 'audio' ? 'audio' : job.kind === 'matte' ? 'image' : 'video'
          return { layerId, previewUrl, previewDuration,
            originalPreviewPath: job.kind === 'enhance' ? previewUrl : undefined,
            artifacts: [{ path: mediaType === 'image' ? secondCut : preview, name: '模拟结果', mediaType, duration: previewDuration }] }
        })
        rememberJob(job)
      }, progress * 1350)
    }
  }

  async function createJob(selection: Selection, kind: JobKind, options: Job['options'], inputs?: Job['inputs'], delivery?: Job['delivery']) {
    const job: Job = {
      id: `${nextSampleSequence()}-${panelInstanceId}`, kind, state: 'running', progress: 0,
      selection, options, inputs, delivery,
    }
    rememberJob(job)
    schedule(job)
    return { ...job }
  }

  function detect(selection: Selection, threshold: number) {
    return createJob(selection, 'sceneDetection', { threshold })
  }

  let temporaryBytes = 97_000_000
  const oldRender = { id: 'a'.repeat(64), name: 'input-1.avi', folder: 'ae-nKy30v', modified: Date.now() - 86_400_000, size: 2_560_000_000, reason: 'legacy' }
  let legacyBytes = oldRender.size
  const request: Adapter['request'] = async <T>(pathname: string, method = 'GET', raw?: object) => {
    if (pathname === '/localization/channels' && method === 'POST') {
      const body = raw as { action?: string; kind?: 'effect' | 'lang'; on?: boolean } | undefined
      if (body?.action === 'toggle' && body.kind && typeof body.on === 'boolean') {
        localization.toggleChannel(body.kind, body.on)
        return { ...engine, channels: localization.channels() } as T
      }
    }
    if (pathname.startsWith('/localization/')) {
      const operation = () => localization.request(pathname, method, raw) as T
      return pathname.split('?', 1)[0] === '/localization/effects' ? await withMockLock(mockEffectKey, operation) : operation()
    }
    const body = (raw ?? {}) as { kind?: JobKind; selection?: Selection; options?: Job['options']; inputs?: Job['inputs'];
      delivery?: Job['delivery']; claim?: string; previousClaim?: string;
      path?: string; id?: string; ids?: string[]; paths?: string[]; favorite?: boolean; tags?: string[]; url?: string; title?: string;
      name?: string; code?: string; opened?: boolean; progress?: number; addNote?: { time: number; text: string }; removeNoteId?: string;
      count?: number; extension?: string; presetVideoPath?: string; presetImagePath?: string; imagePath?: string; rawPath?: string; folderName?: string; sourceAssetId?: string;
      category?: 'all' | keyof typeof fixtureFolders; preset?: object; effectMatch?: string; compact?: boolean; source?: object;
      platform?: 'bilibili' | 'douyin'; query?: string; page?: number; suggestedTitle?: string; suggestedCover?: string }
    const output = (value: unknown) => value as T
    if (pathname.startsWith('/project-tools/')) {
      const job = raw as { path?: string; inputPath?: string; outputPath?: string; targetVersion?: number; includeFootage?: boolean
        includeProject?: boolean; includeFonts?: boolean; includeProxies?: boolean; includeManifest?: boolean
        footage?: { missing?: boolean }[]; outputDir?: string; packageName?: string } | undefined
      const versions = [
        [2018, 15, 92, 6], [2019, 16, 93, 5], [2020, 17, 93, 20], [2021, 18, 93, 27], [2022, 22, 93, 43],
        [2023, 23, 94, 1], [2024, 24, 95, 1], [2025, 25, 96, 1], [2026, 26, 97, 7], [2027, 27, 98, 6],
      ].map(([year, major, fileFormatVersion, fileFormatMinor]) => ({
        year, major, fileFormatVersion, fileFormatMinor, label: 'AE ' + year + ' (' + major + '.x)',
      }))
      if (pathname === '/project-tools/versions') return output(versions)
      if (pathname === '/project-tools/reveal') return output({ revealed: true })
      if (pathname === '/project-tools/package') {
        const { includeProject = true, includeFonts = true, includeProxies = false, includeFootage = true, includeManifest = true } = job || {}
        const collected = includeFootage && job?.footage?.some(row => !row.missing) ? 1 : 0
        const missing = includeFootage && job?.footage?.some(row => row.missing) ? 1 : 0
        return output({ outputDir: job?.outputDir + '/' + job?.packageName, includeFootage, includeProxies, includeFonts, includeProject, includeManifest,
          fileCount: Number(includeProject) + Number(includeFonts) + collected + Number(includeManifest) * 2,
          totalBytes: Number(includeProject) * 1000000 + Number(includeFonts) * 280000 + Number(includeManifest) * 5284 + collected * 29543840,
          fonts: { missing: includeFonts ? [{ name: 'SampleCloud-Bold', reason: '未找到对应的本地字体文件。' }] : [] },
          footage: { missing: missing ? [{ sourcePath: 'E:/素材/背景.png', reason: '文件缺失' }] : [] },
          counts: { resolvedFonts: Number(includeFonts), missingFonts: Number(includeFonts), fontFiles: Number(includeFonts),
            collectedFootage: collected, missingFootage: missing },
          warnings: includeProject && collected ? [{ level: 'warning', title: '工程保留原素材引用', detail: '迁移后请在 AE 中检查并重新链接素材。' }] : [],
        })
      }
      const preset = (job?.path || job?.inputPath)?.endsWith('.ffx')
      const kind = preset ? 'preset' : 'project'
      const version = versions[preset ? 6 : 7]
      const warnings = [{ level: 'warning', title: preset ? 'OCIO 效果' : '3D 模型',
        detail: preset ? '请检查目标版本中是否有对应效果。' : '旧版可能无法读取模型图层。' }]
      if (pathname === '/project-tools/inspect') return output({ kind, version, warnings })
      if (pathname === '/project-tools/downgrade') {
        const targetVersion = versions.find(v => v.major === job?.targetVersion)
        if (!targetVersion || targetVersion.major >= version.major) throw new Error('请选择更低版本。')
        return output({ kind, targetVersion, sourceVersion: version, warnings,
          outputPath: job?.outputPath ?? job?.inputPath?.replace(/\.[^.]+$/, '_AE' + targetVersion.year + '$&') })
      }
      throw new Error('未知的工程工具操作。')
    }
    if (pathname === '/jobs' && method === 'POST' && body.kind && body.selection) {
      return output(await createJob(body.selection, body.kind, body.options ?? {}, body.inputs, body.delivery))
    }
    const deliveryRoute = /^\/jobs\/([^/]+)\/(claim|delivered)$/.exec(pathname)
    if (method === 'POST' && deliveryRoute) {
      const id = decodeURIComponent(deliveryRoute[1])
      return withMockLock(mockJobPrefix + id, () => {
        const job = listJobs().find(item => item.id === id)
        if (job?.state !== 'completed') throw new Error('找不到已完成的任务。')
        if (deliveryRoute[2] === 'claim') {
          if (job.deliveryCompleted || job.deliveredToAe || job.deliveryClaim !== body.previousClaim) return output({ claimed: false })
          const claim = String(nextSampleSequence()) + '-' + panelInstanceId
          rememberJob({ ...job, deliveryClaim: claim })
          return output({ claimed: true, claim })
        }
        if (job.delivery && (!job.deliveryClaim || job.deliveryClaim !== body.claim)) throw new Error('交付状态已变化。')
        const deliveredToAe = job.delivery?.mode !== 'archive' &&
          !(job.kind === 'transcribe' && job.delivery?.mode === 'captions' && job.delivery.targets !== 'original')
        rememberJob({ ...job, deliveredToAe, deliveryCompleted: true, deliveryClaim: undefined })
        return output({ id, deliveredToAe, deliveryCompleted: true })
      })
    }
    if (method === 'GET' && pathname.startsWith('/jobs/')) {
      const job = listJobs().find(item => item.id === decodeURIComponent(pathname.slice('/jobs/'.length)))
      if (!job) throw Object.assign(new Error('找不到此任务。'), { code: 'job_missing', status: 404 })
      return output({ ...job })
    }
    if (pathname === '/media/probe') return output({ duration: 6, frameRate: 24, width: 480, height: 270, hasVideo: true, hasAudio: true, isImage: false })
    if (pathname === '/workspace/paths') return output({
      paths: Array.from({ length: body.count ?? 1 }, (_, i) => body.extension === 'png' ? (i % 2 ? secondCut : firstCut) : preview),
    })
    if (pathname === '/workspace/export') return output({ paths: body.paths })
    if (method === 'POST' && ['/workspace/timer-lease', '/workspace/timer-checkpoint', '/workspace/timer-control'].includes(pathname)) {
      return output(await withMockLock(mockUiKey, () => mockTimerOperation(pathname, raw)))
    }
    if (pathname.startsWith('/workspace/ui-state?')) {
      const query = pathname.slice('/workspace/ui-state?'.length)
      const separator = query.indexOf('=')
      const invalid = () => Object.assign(new Error('回执核对只接受一个有效的原请求 ID。'), {
        status: 400, code: 'invalid_query', committed: false,
      })
      if (method !== 'GET' || separator < 0 || /[&?\uD800-\uDFFF]/u.test(query)) throw invalid()
      let key, requestId
      try {
        key = decodeURIComponent(query.slice(0, separator))
        requestId = decodeURIComponent(query.slice(separator + 1))
      } catch { throw invalid() }
      if (key !== 'receipt' || !validId(requestId)) throw invalid()
      const { workspace } = await withMockLock(mockUiKey, () => readMockWorkspace(true)), saved = workspace.ui
      const found = workspace.receipts.find(receipt => receipt.requestId === requestId && receipt.workspaceEpoch === saved.workspaceEpoch)
      if (!found) return output({ ...saved, receiptLookup: { requestId,
        status: workspace.processedRequests?.includes(requestId) ? 'expired' : 'missing' } })
      const { revision, fieldVersions, fieldCommitTokens, appliedFields, rejectedFields } = found
      return output({ ...saved, receiptLookup: { requestId, status: 'found', receipt: {
        revision, fieldVersions, fieldCommitTokens, appliedFields, rejectedFields,
      } } })
    }
    if (pathname === '/workspace/ui-state') {
      const applyUiState = async () => {
        const { workspace, initialize } = await readMockWorkspace(), saved = workspace.ui
        if (method === 'GET') {
          if (initialize) storeMockWorkspace(workspace)
          return saved
        }
        const invalid = (text: string) => Object.assign(new Error(text), { code: 'invalid_ui_state', status: 400, committed: false })
        checkWorkspaceEpoch(isRecord(raw) ? raw.expectedWorkspaceEpoch : undefined, saved)
        if (!isRecord(raw)) throw invalid('界面状态应为 JSON 对象。')
        const { requestId, clientId, clientRequestSeq, baseVersions = {}, baseCommitTokens = {} } = raw
        if (own(raw, 'requestId') && !validId(requestId)) throw invalid('requestId 应为 1 到 128 字符的非空字符串。')
        if (raw.receiptOnly === true) {
          if (!validId(requestId) || Object.keys(raw).some(key => !['requestId', 'expectedWorkspaceEpoch', 'receiptOnly'].includes(key))) {
            throw invalid('回执核对只接受原请求 ID 和工作区代号。')
          }
          const existing = workspace.receipts.find(receipt => receipt.requestId === requestId)
          if (existing) return { ...existing, replayed: true }
          if (workspace.processedRequests?.includes(requestId)) throw expiredReceipt(saved)
          return null
        }
        if ((clientId !== undefined && !validId(clientId)) ||
            (clientRequestSeq !== undefined && (!requestId || !validId(clientId) || !stamp(clientRequestSeq) || !clientRequestSeq))) {
          throw invalid('界面状态客户端序号无效。')
        }
        const allowed = new Set<PanelViewId>(['localization', 'media', 'curve', 'library', 'tutorials', 'tools', 'clock'])
        function pages(value: unknown) {
          if (!Array.isArray(value) || value.some(page => !allowed.has(page))) throw invalid('无效的独立面板页面。')
          return [...new Set(value)] as PanelViewId[]
        }
        function checkObject(field: UiStateField, value: unknown) {
          if (value === null) return
          if (!isRecord(value) || new TextEncoder().encode(JSON.stringify(value)).length > (field === 'projectTime' ? 65536 : 16384)) {
            throw invalid(`${field} 不是有效的界面状态对象，或超出大小限制。`)
          }
        }
        const fields: readonly string[] = uiFields
        const updates = new Map<UiStateField, () => WorkspaceUiState[UiStateField]>()
        function add(field: UiStateField, get: () => WorkspaceUiState[UiStateField]) {
          if (updates.has(field)) throw invalid(`${field} 不能同时提交整字段与增量更新。`)
          updates.set(field, get)
        }
        for (const [field, value] of Object.entries(raw)) {
          if (['requestId', 'expectedWorkspaceEpoch', 'clientId', 'clientRequestSeq', 'baseVersions', 'baseCommitTokens'].includes(field)) continue
          if (field === 'detachedPagesOps') {
            if (!isRecord(value) || Object.keys(value).some(key => key !== 'add' && key !== 'remove')) throw invalid('detachedPagesOps 仅支持 add 和 remove。')
            const plus = 'add' in value ? pages(value.add) : [], minus = 'remove' in value ? pages(value.remove) : []
            add('detachedPages', () => [...new Set([...saved.detachedPages, ...plus])].filter(page => !minus.includes(page)))
          } else if (field === 'appearancePatch' || field === 'clockPrefsPatch') {
            const target = field === 'appearancePatch' ? 'appearance' : 'clockPrefs'
            if (!isRecord(value)) throw invalid(`${field} 应为 JSON 对象。`)
            checkObject(target, value)
            add(target, () => Object.keys(value).length ? { ...saved[target], ...value } : saved[target])
          } else if (field === 'detachedPages') {
            const list = pages(value)
            add(field, () => list)
          } else if (field === 'appearance' || field === 'clockPrefs' || field === 'projectTime') {
            checkObject(field, value)
            add(field, () => value as WorkspaceUiState[typeof field])
          } else throw invalid('界面状态包含不支持的字段。')
        }
        const existing = requestId && workspace.receipts.find(receipt => receipt.requestId === requestId)
        if (existing) return { ...existing, replayed: true }
        const processed = workspace.processedRequests ?? workspace.receipts.flatMap(receipt => receipt.requestId ? [receipt.requestId] : [])
        if (validId(requestId) && processed.includes(requestId)) throw expiredReceipt(saved)
        const hasCasMaps = isRecord(baseVersions) && isRecord(baseCommitTokens)
        if (!hasCasMaps && !updates.size) throw invalid('字段版本与提交令牌应为 JSON 对象。')
        if (hasCasMaps) {
          if (Object.entries(baseVersions).some(([field, version]) =>
            !fields.includes(field) || (!updates.has(field as UiStateField) && !stamp(version)))) {
            throw invalid('baseVersions 应为有效的字段版本号。')
          }
          if (Object.entries(baseCommitTokens).some(([field, token]) =>
            !fields.includes(field) || (!updates.has(field as UiStateField) && (!validId(token) || !own(baseVersions, field))))) {
            throw invalid('baseCommitTokens 必须与相应的字段版本一起提交。')
          }
        }
        const appliedFields: UiStateField[] = [], rejectedFields: UiStateField[] = []
        let changed = false
        for (const [field, update] of updates) {
          if (!hasCasMaps || (field === 'projectTime' && workspace.timer) ||
              !own(baseVersions, field) || !stamp(baseVersions[field]) || baseVersions[field] !== saved.fieldVersions[field] ||
              !own(baseCommitTokens, field) || !validId(baseCommitTokens[field]) || baseCommitTokens[field] !== saved.fieldCommitTokens[field]) {
            rejectedFields.push(field)
            continue
          }
          const value = update()
          if (field !== 'detachedPages') checkObject(field, value)
          appliedFields.push(field)
          if (jsonEqual(saved[field], value)) continue
          Object.assign(saved, { [field]: value })
          saved.fieldVersions[field]++
          saved.fieldCommitTokens[field] = mockEpoch()
          changed = true
        }
        if (changed) saved.revision++
        const receipt: WorkspaceUiStateReceipt = { ...saved, appliedFields, rejectedFields }
        if (validId(requestId)) {
          receipt.requestId = requestId
          workspace.processedRequests = [...processed, requestId]
          workspace.receipts = appendReceipt(workspace.receipts, receipt)
        }
        if (initialize || changed || receipt.requestId) storeMockWorkspace(workspace)
        return receipt
      }
      // Browser windows share the same simulated service and CAS ordering.
      return output(await withMockLock(mockUiKey, applyUiState))
    }
    if (pathname === '/library/root') {
      if (!body.category || !Object.prototype.hasOwnProperty.call(fixtureFolders, body.category) || !body.path) {
        throw new Error('请选择要设置目录的素材分类。')
      }
      directories[body.category] = body.path
      if (!folderLists[body.category].includes(body.path)) folderLists[body.category].push(body.path)
    }
    if (pathname === '/library/folders/add') {
      const cat = body.category && Object.prototype.hasOwnProperty.call(folderLists, body.category) ? body.category : 'all'
      const folderPath = String(body.path || '').trim()
      if (!folderPath) throw new Error('请选择要添加的文件夹。')
      if (!folderLists[cat].includes(folderPath)) folderLists[cat].push(folderPath)
      if (cat !== 'all' && !directories[cat]) directories[cat] = folderPath
      const folderName = folderPath.split(/[\\/]/).filter(Boolean).pop() || folderPath
      if (!files.some(item => item.folderPath === folderPath)) {
        const sampleKind = cat === 'all' ? 'video' : cat
        files.push({
          id: 'folder-' + Date.now() + '-' + files.length,
          name: sampleKind === 'preset' ? `${folderName}_动效.ffx` : sampleKind === 'audio' ? `${folderName}_音效.wav` : sampleKind === 'image' ? `${folderName}_贴图.png` : `${folderName}_样片.mp4`,
          path: sampleKind === 'image' ? firstCut : preview,
          kind: sampleKind,
          folderPath, folder: folderName, folderName,
          modified: Date.now(), size: 0, tags: [folderName], favorite: false, presetVideoPath: null, presetImagePath: null,
        })
      }
      return output(buildLibraryResponse())
    }
    if (pathname === '/library/folders/remove') {
      const cat = body.category && Object.prototype.hasOwnProperty.call(folderLists, body.category) ? body.category : 'all'
      const folderPath = String(body.path || '').trim()
      folderLists[cat] = folderLists[cat].filter(p => p !== folderPath)
      if (cat !== 'all' && directories[cat] === folderPath) directories[cat] = folderLists[cat][0] || ''
      return output(buildLibraryResponse())
    }
    if (pathname === '/library/presets/save') {
      const rawName = String(body.name || '图层预设').trim().replace(/[<>:"/\\|?*]+/g, '_') || '图层预设'
      const fileName = rawName + ((body.preset as { layer?: unknown })?.layer ? '.图层' : '') + '.aelocpreset'
      const savedPath = `E:/素材样例/常用预设/${fileName}`
      const savedId = 'preset-' + Date.now()
      mockPresets.set(savedId, body.preset ?? { version: 1, effects: [], transforms: [] })
      mockPresets.set(savedPath, body.preset ?? { version: 1, effects: [], transforms: [] })
      files.unshift({
        id: savedId, name: fileName, path: savedPath, kind: 'preset',
        folderPath: 'E:/素材样例/常用预设', folder: '常用预设', folderName: '常用预设',
        modified: Date.now(), size: 1024, tags: ['图层预设'], favorite: false, presetVideoPath: null, presetImagePath: null,
      })
      return output({ library: buildLibraryResponse(), savedPath, savedId })
    }
    if (pathname === '/library/presets/read') {
      const preset = mockPresets.get(body.id || '') || mockPresets.get(body.path || '') || { version: 1, effects: [], transforms: [] }
      return output({ preset })
    }
    if (pathname === '/library/save-folder') {
      const folderName = String(body.folderName || '分段素材').trim().replace(/[<>:"/\\|?*]+/g, '_') || '分段素材'
      const folderPath = `E:/素材样例/${folderName}`
      if (!folderLists.video.includes(folderPath)) folderLists.video.push(folderPath)
      const paths = body.paths ?? []
      paths.forEach((file, index) => {
        files.unshift({
          id: `clip-${Date.now()}-${index}`,
          name: `${folderName}_${String(index + 1).padStart(3, '0')}.mp4`,
          path: file,
          kind: 'video',
          folderPath, folder: folderName, folderName,
          modified: Date.now() + index, size: 1024 * 512, tags: ['自动分段', folderName], favorite: false,
          presetVideoPath: null, presetImagePath: null,
        })
      })
      return output({ folderPath, folderName, count: paths.length, savedCount: paths.length, library: buildLibraryResponse() })
    }
    if (pathname === '/library/effects') return output(previewEffects.map(item => ({ ...item })))
    if (pathname === '/library/preview-source') return output(body)
    const previewItems = body.effectMatch ? previewEffects : files
    if (pathname === '/library/save-preset-image') {
      const item = previewItems.find(row => row.id === body.id)
      if (item && item.kind === 'preset') {
        item.presetImagePath = body.rawPath || body.imagePath || firstCut
        Object.assign(item, { samplePath: undefined, backgroundPath: undefined, presetPreviewKind: 'image' }, body.source)
      }
      return output(body.effectMatch || body.compact ? { item: { ...item } } : buildLibraryResponse())
    }
    if (pathname === '/library/reveal') {
      return output({ revealed: true })
    }
    if (pathname === '/library/float-player-url') {
      return output({ url: '' })
    }
    if (pathname === '/library/add' || pathname === '/library/save') {
      for (const file of body.paths ?? []) {
        const kind = /\.(?:ffx|aelocpreset)$/i.test(file) ? 'preset' : /\.(png|jpe?g|webp|gif|bmp|tiff?|exr|psd)$/i.test(file) ? 'image' :
          /\.(wav|mp3|m4a|aac|flac|ogg|opus|aiff?)$/i.test(file) ? 'audio' : 'video'
        if (!files.some(item => item.path === file)) files.push({
          id: file, name: file.split(/[\\/]/).pop() || '素材', path: file, kind,
          folderPath: 'E:/素材样例/新添加', folder: '新添加', folderName: '新添加',
          modified: Date.now(), size: 0, tags: [], favorite: false, presetVideoPath: null, presetImagePath: null,
        })
      }
    }
    if (pathname === '/library/update') {
      const item = previewItems.find(row => row.id === body.id)
      if (item) {
        if (body.tags) item.tags = body.tags
        if (typeof body.favorite === 'boolean') item.favorite = body.favorite
        if (item.kind === 'preset' && typeof body.presetVideoPath === 'string') item.presetVideoPath = body.presetVideoPath
        if (item.kind === 'preset' && typeof body.presetImagePath === 'string') item.presetImagePath = body.presetImagePath
        if (body.effectMatch) return output({ item: { ...item } })
      }
    }
    if (pathname === '/library/thumbnail') {
      const item = previewItems.find(file => file.id === body.id)
      const path = item?.kind === 'image' ? item.path
        : item?.kind === 'preset' ? (item.presetImagePath || (item.presetVideoPath ? firstCut : null))
        : item?.kind === 'video' ? firstCut : null
      return output({ path })
    }
    if (pathname === '/library/preview') {
      const item = previewItems.find(file => file.id === body.id)
      if (item?.kind === 'preset') {
        if ('presetPreviewKind' in item && item.presetPreviewKind === 'image') return output({ kind: 'preset', mediaKind: 'image', path: item.presetImagePath })
        if (item.presetVideoPath) return output({ kind: 'preset', mediaKind: 'video', path: item.presetVideoPath })
        if (item.presetImagePath) return output({ kind: 'preset', mediaKind: 'image', path: item.presetImagePath })
        throw new Error('请先渲染或选择预览素材。')
      }
      return output({ kind: 'video', mediaKind: 'video', path: preview })
    }
    if (pathname === '/library/render-preset-preview') {
      const item = previewItems.find(row => row.id === body.id)
      if (item && item.kind === 'preset') {
        item.presetVideoPath = nextPresetVideo
        item.presetImagePath = firstCut
        Object.assign(item, { samplePath: undefined, backgroundPath: undefined, presetPreviewKind: 'video' }, body.source)
        nextPresetVideo = nextPresetVideo === preview ? workAreaPreview : preview
      }
      return output(body.effectMatch || body.compact ? { item: { ...item } } : buildLibraryResponse())
    }
    if (pathname === '/library' || ['/library/root', '/library/add', '/library/save', '/library/update'].includes(pathname)) {
      return output(buildLibraryResponse())
    }
    if (pathname === '/tutorials/discover') {
      const platform = body.platform === 'douyin' ? 'douyin' : 'bilibili'
      const tokens = (body.query || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
      const mockFeed = platform === 'bilibili' ? [
        { id: 'https://www.bilibili.com/video/BV16g411H7AX/', url: 'https://www.bilibili.com/video/BV16g411H7AX/', title: 'After Effects 零基础全套入门课程（表达式·轨道遮罩·MG动画）', author: 'AE视觉学院', playCount: 428600, duration: 45865, cover: '', vendor: 'bilibili', topic: '入门基础', playerUrl: 'https://player.bilibili.com/player.html?bvid=BV16g411H7AX&autoplay=0' },
        { id: 'https://www.bilibili.com/video/BV1QR4y1n7pM/', url: 'https://www.bilibili.com/video/BV1QR4y1n7pM/', title: 'AE 丝滑曲线缓动与速度图表深度解析（附 Flow 实战节奏）', author: '剪辑与动效实验室', playCount: 185200, duration: 1124, cover: '', vendor: 'bilibili', topic: '曲线缓动', playerUrl: 'https://player.bilibili.com/player.html?bvid=BV1QR4y1n7pM&autoplay=0' },
        { id: 'https://www.bilibili.com/video/BV1a44y1S7kP/', url: 'https://www.bilibili.com/video/BV1a44y1S7kP/', title: '电影级无缝运镜转场与动态模糊全流程教学', author: '后期调色师老K', playCount: 96300, duration: 785, cover: '', vendor: 'bilibili', topic: '转场特效', playerUrl: 'https://player.bilibili.com/player.html?bvid=BV1a44y1S7kP&autoplay=0' },
        { id: 'https://www.bilibili.com/video/BV1xW4y1M7Q2/', url: 'https://www.bilibili.com/video/BV1xW4y1M7Q2/', title: 'AE 3D 摄像机跟踪、实景合成与 Roto 抠图实战', author: 'VFX合成工坊', playCount: 132000, duration: 1460, cover: '', vendor: 'bilibili', topic: '抠图跟踪', playerUrl: 'https://player.bilibili.com/player.html?bvid=BV1xW4y1M7Q2&autoplay=0' },
        { id: 'https://www.bilibili.com/video/BV1bN411E7D5/', url: 'https://www.bilibili.com/video/BV1bN411E7D5/', title: '20 个高频 AE 表达式模板：弹性、循环、数字滚动一次掌握', author: '动效极客', playCount: 210400, duration: 940, cover: '', vendor: 'bilibili', topic: '表达式', playerUrl: 'https://player.bilibili.com/player.html?bvid=BV1bN411E7D5&autoplay=0' },
      ] : [
        { id: 'https://www.douyin.com/video/7297211253997489446', url: 'https://www.douyin.com/video/7297211253997489446', title: '3 分钟学会 AE 丝滑关键帧曲线与速度图表节奏', author: 'AE动效小课堂', playCount: 89400, duration: 185, cover: '', vendor: 'douyin', topic: '曲线缓动', playerUrl: '' },
        { id: 'https://www.douyin.com/video/7405470500589194550', url: 'https://www.douyin.com/video/7405470500589194550', title: 'AE 时间重映射卡点与黑帧补齐避坑指南', author: '卡点后期日记', playCount: 64100, duration: 240, cover: '', vendor: 'douyin', topic: '时间重映射', playerUrl: '' },
        { id: 'https://www.douyin.com/video/7355129004123456789', url: 'https://www.douyin.com/video/7355129004123456789', title: '高级感文字动效与扫光辉光预设一键复刻', author: '视觉包装指南', playCount: 51200, duration: 162, cover: '', vendor: 'douyin', topic: '文字动效', playerUrl: '' },
        { id: 'https://www.douyin.com/video/7388451200987654321', url: 'https://www.douyin.com/video/7388451200987654321', title: '短视频丝滑无缝拉镜转场与动态模糊参数分享', author: '后期特效菌', playCount: 73800, duration: 198, cover: '', vendor: 'douyin', topic: '转场特效', playerUrl: '' },
      ]
      const filtered = tokens.length ? mockFeed.filter(item => {
        const hay = `${item.title} ${item.topic} ${item.author} ae after effects`.toLowerCase()
        return tokens.every(tok => hay.includes(tok))
      }) : mockFeed
      return output({
        items: filtered,
        source: platform === 'bilibili' ? 'live' : 'curated',
        hasMore: false,
        notice: platform === 'douyin' ? '已展示抖音 AE 精选教程，也可直接粘贴任意抖音视频链接加入收藏。' : undefined,
      })
    }
    if (pathname === '/tutorials/add' && body.url) {
      const parsed = new URL(body.url)
      const isBili = /(^|\.)bilibili\.com$/.test(parsed.hostname)
      if (!isBili && !/(^|\.)douyin\.com$/.test(parsed.hostname)) throw new Error('请输入 B 站或抖音的视频分享链接。')
      const id = parsed.origin + parsed.pathname
      const bvid = /^\/video\/(BV[a-zA-Z0-9]+)\/?$/.exec(parsed.pathname)?.[1]
      if (!lessons.some(row => row.id === id)) lessons.push({ id, url: id, title: body.title || body.suggestedTitle || '跟练教程', topic: '',
        vendor: isBili ? 'bilibili' : 'douyin', progress: 0, duration: 0, favorite: false, notes: [],
        playerUrl: isBili && bvid ? 'https://player.bilibili.com/player.html?bvid=' + bvid + '&autoplay=0' : '',
        curated: false, lastOpenedAt: '' })
      return output({ items: lessons.map(item => ({ ...item, notes: [...item.notes] })), selectedId: id })
    }
    if (pathname === '/tutorials/metadata') {
      return output(lessons.map(item => ({ ...item, notes: [...item.notes] })))
    }
    if (pathname === '/tutorials/update') {
      const item = lessons.find(row => row.id === body.id)
      if (item) {
        if (typeof body.favorite === 'boolean') item.favorite = body.favorite
        if (typeof body.progress === 'number') {
          item.progress = body.progress
          if (item.playerUrl) {
            const url = new URL(item.playerUrl)
            if (body.progress > 0) url.searchParams.set('t', String(Math.floor(body.progress)))
            else url.searchParams.delete('t')
            item.playerUrl = url.href
          }
        }
        if (body.opened) item.lastOpenedAt = new Date().toISOString()
        if (body.addNote) {
          const text = body.addNote.text.trim()
          if (!Number.isFinite(body.addNote.time) || body.addNote.time < 0 || !text || text.length > 200) {
            throw new Error('请填写有效的时间点与 1–200 字的笔记内容。')
          }
          item.notes = [...item.notes, {
            id: 'n_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            time: body.addNote.time, text, createdAt: new Date().toISOString(),
          }].sort((a, b) => a.time - b.time)
        }
        if (body.removeNoteId) {
          item.notes = item.notes.filter(note => note.id !== body.removeNoteId)
        }
      }
    }
    if (pathname === '/tutorials/remove') {
      const index = lessons.findIndex(row => row.id === body.id && !row.curated)
      if (index >= 0) lessons.splice(index, 1)
    }
    if (pathname === '/snippets') return output(snippets.map(item => ({ ...item })))
    if (pathname === '/snippets/save' && body.name && body.code) {
      const existing = body.id ? snippets.find(item => item.id === body.id) : undefined
      if (existing) {
        existing.name = body.name.trim()
        existing.code = body.code
        existing.updatedAt = new Date().toISOString()
      } else {
        snippets.unshift({ id: 'sn_' + Date.now(), name: body.name.trim(), code: body.code, updatedAt: new Date().toISOString() })
      }
      return output(snippets.map(item => ({ ...item })))
    }
    if (pathname === '/snippets/remove' && body.id) {
      const index = snippets.findIndex(item => item.id === body.id)
      if (index >= 0) snippets.splice(index, 1)
      return output(snippets.map(item => ({ ...item })))
    }
    if (pathname === '/storage/info') {
      return output({
        configFile: 'C:\\Users\\Demo\\AppData\\Local\\AeLocalizer-CEP\\install-paths.json',
        configExists: true,
        configValid: true,
        paths: {
          dataRoot: 'D:\\AeLocalizerData',
          modelsRoot: 'D:\\AeLocalizerData\\models',
          mediaModelsRoot: 'D:\\AeLocalizerData\\media-models',
          workspaceRoot: 'D:\\AeLocalizerData\\workspace',
          mediaCacheRoot: 'D:\\AeLocalizerData\\cache',
        },
        sources: { workspaceRoot: 'config', mediaCacheRoot: 'config', mediaModelsRoot: 'config', modelsRoot: 'config' },
        usage: {
          llmModelsBytes: 2_555_000_000,
          mediaModelsBytes: 10_600_000_000,
          modelsBytes: 13_155_000_000,
          mediaJobsBytes: 420_000_000,
          previewsBytes: temporaryBytes ? 85_000_000 : 0,
          thumbnailsBytes: temporaryBytes ? 12_000_000 : 0,
          rendersBytes: legacyBytes,
          cacheBytes: 420_000_000 + temporaryBytes + legacyBytes,
          workspaceDataBytes: 18_500_000,
          totalBytes: 13_593_500_000 + temporaryBytes + legacyBytes,
          truncated: false,
        },
        breakdown: {
          temporaryBytes, legacyBytes, retainedBytes: 420_000_000, linked: [],
          renders: legacyBytes ? [oldRender] : [],
          jobs: [{ id: '1'.repeat(32), size: 420_000_000, reason: 'output', name: '镜头检测样片', kind: 'enhance', createdAt: new Date().toISOString() }],
        },
        disk: { mount: 'D:\\', freeBytes: 141_200_000_000, totalBytes: 512_000_000_000 },
        packs: [
          { id: 'asr', name: 'AI 语音转字幕', available: true, detail: 'Qwen3-ASR 已就绪' },
          { id: 'translate', name: 'AI 离线字幕翻译', available: true, detail: 'Qwen3-4B 本地模型已就绪' },
          { id: 'separation', name: 'AI 人声与伴奏分离', available: true, detail: 'RoFormer CUDA 极速模式' },
          { id: 'matte', name: 'AI 视频/图片抠图', available: true, detail: '含 MAM2 视频精细抠图' },
          { id: 'enhance', name: 'AI 超分与高帧率补帧', available: true, detail: '含 CUDA 高画质补帧' },
        ],
        manager: { available: true, path: 'D:\\AeLocalizerData\\AeLocalizerSetup.exe' },
      })
    }
    if (pathname === '/storage/clear-cache' || pathname === '/storage/clear-old-renders') {
      const remove = pathname.endsWith('old-renders')
      const selection = raw as { confirm?: boolean; ids?: string[] }
      if (remove && (!selection.confirm || !selection.ids?.includes(oldRender.id))) throw new Error('请确认要删除的文件。')
      const freedBytes = remove ? legacyBytes : temporaryBytes
      if (remove) legacyBytes = 0
      else temporaryBytes = 0
      const storage = await request('/storage/info', 'GET')
      return output({ freedBytes, removedFiles: remove ? 1 : 24, skippedFiles: 0, removedJobs: 0, skippedActiveJobs: 0, storage })
    }
    if (pathname === '/storage/open-dir') return output({ opened: true, path: 'D:\\AeLocalizerData' })
    if (pathname === '/storage/launch-manager') return output({ launched: true, path: 'D:\\AeLocalizerData\\AeLocalizerSetup.exe' })
    if (pathname.startsWith('/tutorials')) return output(lessons.map(item => ({ ...item, notes: [...item.notes] })))
    throw new Error('浏览器模拟暂未提供此操作。')
  }

  let looseItems = [{ name: previewCompName, kind: '01 合成', format: '01 合成' },
    { name: '背景.png', kind: '03 图片', format: 'PNG' }]
  let folderPreview = ''
  const dispatch: Adapter['host'] = async <T>(method: string, raw?: object, options?: HostCallOptions) => {
    options?.onSample?.(Object.freeze({ seq: nextSampleSequence(), capturedAt: monotonicWallTime() }))
    const body = (raw ?? {}) as { kind?: string; selection?: Selection; paths?: string[]; addToComp?: boolean; category?: keyof typeof fixtureFolders }
    const output = (value: unknown) => value as T
    if (method === 'checkRenderUsage') return output({ checked: (raw as { files: string[] }).files.length })
    if (method === 'organizeProject') {
      const { action, byFormat, onlySelected, token } = raw as { action: string; byFormat: boolean; onlySelected: boolean; token?: string }
      const rows = onlySelected ? looseItems.slice(0, 1) : looseItems
      const signature = JSON.stringify([byFormat, onlySelected, rows])
      if (action === 'preview') {
        folderPreview = signature
        return output({ token: signature, count: rows.length, groups: rows.map(item => ({
          name: byFormat ? item.format : item.kind, count: 1, names: [item.name], existing: false,
        })) })
      }
      if (action !== 'apply' || token !== signature || token !== folderPreview) throw new Error('请刷新整理预览。')
      looseItems = looseItems.slice(rows.length)
      folderPreview = ''
      return output({ moved: rows.length })
    }
    if (method === 'projectIdentity') return output({ project: { ...previewProject }, compName: previewCompName })
    if (method === 'collectProjectPackageData') return output({
      saved: true, dirty: false, projectPath: previewProject.path, warnings: [],
      fonts: [{ postScriptName: 'MicrosoftYaHei' }, { postScriptName: 'SampleCloud-Bold' }],
      footage: [{ path: preview }, { path: 'E:/素材/背景.png', missing: true }],
      compSummary: [{ name: previewCompName, width: 1920, height: 1080, duration: 6, layerCount: 4 }],
    })
    if (method === 'prepareMedia') return output({ selection: body.selection })
    if (method === 'verifyMediaSelection') return output({ verified: true })
    if (method === 'importFiles') {
      const count = body.paths?.length ?? 0
      return output({ imported: count, itemIds: Array.from({ length: count }, (_, i) => i + 100), addedToComp: body.addToComp ? count : 0 })
    }
    if (method === 'captureLayerPreset') {
      const layer = (raw as { includeLayer?: boolean })?.includeLayer
        ? { name: '镜头检测样片', kind: 'file', duration: 6, start: 0, stretch: 100, groups: [], switches: {} } : undefined
      return output({
        version: layer ? 2 : 1, layerName: '镜头检测样片', effectCount: 2, transformCount: 1,
        preset: {
          version: layer ? 2 : 1, layer,
          effects: [
            { matchName: 'ADBE Gaussian Blur 2', name: '高斯模糊', enabled: true, props: [] },
            { matchName: 'ADBE Glow2', name: '发光', enabled: true, props: [] },
          ],
          transforms: [{ matchName: 'ADBE Scale', name: '缩放', keys: [] }],
        },
      })
    }
    if (method === 'applyLayerPreset' || method === 'applyPreset') {
      const target = raw as { selection?: Selection; applyToCurrent?: boolean; preset?: { layer?: { name: string } } } | undefined
      if (method === 'applyLayerPreset' && target?.preset?.layer && target.selection?.composition)
        return output({ applied: 1, effectsAdded: 2, addedLayer: target.preset.layer.name, skipped: [] })
      if (target?.selection === undefined ? target?.applyToCurrent !== true : !target.selection?.layers?.length) throw stale()
      return output(method === 'applyLayerPreset' ? { applied: 1, effectsAdded: 2, skipped: [] } : { applied: 1 })
    }
    if (method === 'saveFfxPreset') return output({ triggered: true })
    if (method === 'visualEffects') return output(effectCatalog.map(row => ({ match: row.match, displayName: row.en, category: row.detail })))
    if (method === 'pickFiles') {
      if (body.kind === 'image') return output({ paths: [secondCut] })
      if (body.kind === 'aep') return output({ paths: ['E:/工程样例/动画工程.aep'] })
      if (body.kind === 'ffx') return output({ paths: ['E:/素材样例/文字淡入.ffx'] })
      if (body.kind === 'folder') {
        const folder = mockFolderChoices[mockFolderPickIndex % mockFolderChoices.length]
        mockFolderPickIndex += 1
        return output({ paths: [folder] })
      }
      if (body.kind === 'video' || body.kind === 'sample') {
        const chosen = nextPresetVideo
        nextPresetVideo = chosen === preview ? workAreaPreview : preview
        return output({ paths: [chosen] })
      }
      if (body.kind === 'backdrop') {
        return output({ paths: [preview] })
      }
      return output({ paths: [body.kind === 'preset' ? '素材样例/文字淡入.ffx' : preview] })
    }
    if (method === 'toolSelection') {
      const { scope = 'legacy', includeCurve } = (raw ?? {}) as { scope?: string; includeCurve?: boolean }
      const token = (scope === 'legacy' ? undefined : toolTokens.get(scope)) ?? `mock-tool:${++toolGeneration}`
      toolTokens.set(scope, token)
      return output({ token, properties: [{
        id: '1', layer: '镜头检测样片', name: '位置', keys: [1, 2], canEase: scope !== 'expression', canExpress: scope !== 'curve', hasExpression: false,
      }], curve: scope === 'expression' || includeCurve === false ? null : { ...mockCurve } })
    }
    if (method === 'applyMarkers') {
      const args = (raw ?? {}) as { results?: { markers?: unknown[] }[] }
      const applied = (args.results ?? []).reduce((sum, row) => sum + (row.markers?.length ?? 0), 0)
      return output({ applied })
    }
    if (method === 'renderCompositionRange') {
      const args = (raw ?? {}) as { outputPath?: string }
      return output({ path: args.outputPath || preview, duration: 6, frameRate: 24 })
    }
    if (method === 'applyExpression') {
      checkToolToken('expression', raw)
      const args = (raw ?? {}) as { bindSliders?: boolean; preset?: string; controls?: object[] }
      if (args.preset === 'pseudo') return output({ applied: 1, controlsCreated: args.controls?.length })
      return output({ applied: 1, ...(args.bindSliders ? { slidersCreated: 2 } : {}) })
    }
    if (method === 'renderPresetPreview') {
      const args = (raw ?? {}) as { outputPath?: string }
      return output({ path: args.outputPath || preview, duration: 2, frameRate: 24 })
    }
    if (method === 'capturePresetFrame') {
      const args = (raw ?? {}) as { outputPath?: string }
      return output({ path: args.outputPath || firstCut, width: 480, height: 270 })
    }
    if (method === 'auditProjectEffects') {
      const args = (raw ?? {}) as { scope?: 'activeComp' | 'project' }
      return output({
        scope: args.scope || 'activeComp', compCount: args.scope === 'project' ? 4 : 1, layerCount: args.scope === 'project' ? 18 : 5,
        truncated: false,
        effects: [
          { matchName: 'ADBE Gaussian Blur 2', name: 'Gaussian Blur', count: 2, missing: false, parameters: ['Blurriness', 'Repeat Edge Pixels', 'Blur Dimensions'] },
          { matchName: 'CC Jaws', name: 'CC Jaws', count: 1, missing: false, parameters: ['Completion', 'Direction'] },
        ],
      })
    }
    if (method === 'applyCurve') {
      checkToolToken('curve', raw)
      const args = (raw ?? {}) as { curve?: typeof mockCurve }
      if (args.curve) mockCurve = { ...args.curve }
      return output({ applied: 2 })
    }
    if (method === 'applyLayerTool') {
      const args = (raw ?? {}) as { action?: string; parentSelected?: boolean }
      if (args.action === 'createNull') {
        return output({ applied: 1, parented: args.parentSelected ? 1 : 0 })
      }
      return output({ applied: 1 })
    }
    return output({ applied: 1 })
  }

  return {
    mode: 'mock',
    async selection(range, includeParameters, options) {
      const { rows, selectionToken, sample } = await withMockLock(mockEffectKey, () => {
        const sample = Object.freeze({ seq: nextSampleSequence(), capturedAt: monotonicWallTime() })
        const prior = getEffectHost()
        const host = includeParameters ? enrichEffectHost(prior) : prior
        const rows = includeParameters ? copy(host.rows) : host.rows.map(({ parameters: _parameters, ...row }) => row)
        return { rows, selectionToken: host.id, sample }
      })
      options?.onSample?.(sample)
      const snapshot: Selection = {
        range,
        host: { appId: 'AEFT', version: '25.6.0', build: '25.6.0.101' },
        project: { ...previewProject },
        composition: { id: 1, name: previewCompName, width: 1920, height: 1080, duration: 24, displayStartTime: 0, frameDuration: 1 / 24 },
        layers: [{
          id: 1, index: 1, name: '镜头检测样片', startTime: 3.5, stretch: 100, sourcePath: null,
          inPoint: 3.5, outPoint: 9.5, rangeStart: range === 'layer' ? 3.5 : 4.5,
          rangeEnd: range === 'layer' ? 9.5 : 8.5, sourceIn: range === 'layer' ? 0 : 1,
          sourceOut: range === 'layer' ? 6 : 5, eligible: true, mediaMode: 'direct', hasVideo: true, hasAudio: true,
        }],
        effects: rows, selectionToken,
      }
      if (options?.publish !== false) acceptSelection({ range, includeParameters: includeParameters === true,
        ...sample, snapshot, priority: -1, nextPollAt: 0 })
      return snapshot
    },
    async connect() { return capabilities },
    async localization(action) {
      if (action === 'start') engine = { ...engine, state: 'running', restored: undefined }
      if (action === 'stop') engine = { ...engine, state: 'stopped', restored: true }
      return { ...engine, channels: localization.channels() }
    },
    async dictionary(query) {
      const normalized = query.trim().toLowerCase()
      return entries.filter(({ original, translation }) =>
        original.toLowerCase().includes(normalized) || translation.includes(normalized))
    },
    async locateEffect(target) {
      if (typeof target.refId !== 'string' || !target.refId.trim() || typeof target.name !== 'string' || !target.name.trim()) throw stale()
      const row = await withMockLock(mockEffectKey, () => getEffectHost().rows.find(effect =>
        effect.layerId === target.layerId && effect.index === target.index && effect.matchName === target.matchName &&
        effect.name === target.name && effect.refId === target.refId))
      if (!row || (target.parameterPath && !row.parameters?.some(parameter => parameter.matchName === target.parameterMatchName &&
        jsonEqual(parameter.path, target.parameterPath)))) throw stale()
      return { selected: true }
    },
    async jobs() { return listJobs().map(job => ({ ...job })) },
    detect,
    async updateJob(id, action) {
      const job = listJobs().find(item => item.id === id)
      if (!job) throw new Error('找不到这项任务。')
      if (action === 'retry') return createJob(job.selection, job.kind, job.options, job.inputs, job.delivery)
      job.state = 'canceled'
      rememberJob(job)
      return { ...job }
    },
    async apply(_selection, results) {
      const split = results.filter(({ cuts }) => cuts.length > 0)
      return { applied: split.length, segments: split.reduce((sum, item) => sum + item.cuts.length + 1, 0) }
    },
    assetUrl: (path) => path,
    checkTutorialAuth(onAuthState) {
      onAuthState({
        bilibili: true,
        douyin: false,
        bilibiliUser: { name: '小雨studio', avatar: firstCut },
        douyinUser: null,
      })
      return () => {}
    },
    openPanel(view) {
      const target = new URL(window.location.href)
      target.searchParams.set('mock', '1')
      if (view === 'panel') target.searchParams.delete('view')
      else target.searchParams.set('view', view)
      const pane = window.open('', mockWindowName(view))
      if (!pane) return
      if (pane.location.href === 'about:blank') pane.location.href = target.href
      pane.focus()
    },
    closePanel() {
      const target = new URL(window.location.href)
      target.searchParams.delete('view')
      window.location.href = target.href
    },
    request,
    host: dispatch,
    openExternal: (url) => void window.open(url, '_blank', 'noopener,noreferrer'),
  }
}
