import { memo, useEffect, useMemo, useState } from 'react'
import { InlineError, inputField, LocalCard, PathField, useLocalAction, useLocalPoll, type LocalRequest } from './localization-controls'
import { Icon, IconButton, IconSummary, Notice, ToggleButton } from './ui'
import { sameContent } from './panel-state'

const settingsPath = '/localization/translation-settings'
const translationPath = '/localization/translation'
const capturePath = '/localization/capture'
const numberFields = [
  ['batch', '批量词条数', { min: 1 }], ['concurrency', '并发数', { min: 1 }],
  ['budget', '预算上限（USD）', { min: 0, step: 0.01 }], ['temperature', '温度', { min: 0, max: 2, step: 0.1 }],
] as const
const messages = {
  save: '翻译设置已保存。', bundled: '已启用随包本地模型。', 'restore-key': '已恢复上一个密钥。',
  dictionary: '已迁入词典和专属译名。', translation: '已迁入翻译设置。',
}

type Provider = { key: string; label: string; baseUrl: string; model: string }
type Settings = {
  provider: string; baseUrl: string; model: string; temperature: number; batch: number; concurrency: number;
  budget: number; useCache: boolean; hasKey: boolean; keyMasked: string; keyCanRestore: boolean;
  providers: Provider[]; bundledAvailable: boolean; bundledSelected: boolean
  saved?: boolean; message?: string; error?: string
}
type Connection = { state: string; message?: string }

export const TranslationSettings = memo(function TranslationSettings({ request }: { request: LocalRequest }) {
  const [settings, setSettings] = useState<Settings>()
  const [key, setKey] = useState('')
  const [modified, setModified] = useState(false)
  const [status, setStatus] = useState('')
  const [connection, setConnection] = useState<Connection>()
  const [profile, setProfile] = useState('')
  const { run, busy, error } = useLocalAction()
  const load = () => request<Settings>(settingsPath)
  const test = async () => setConnection(await request<Connection>(settingsPath, 'POST', { action: 'test' }))
  const pollError = useLocalPoll(load, setSettings, !busy && !settings)
  const connectionError = useLocalPoll(() => request<Connection>(settingsPath, 'POST', { action: 'connection' }),
    data => setConnection(prev => sameContent(prev, data)), connection?.state === 'checking', 700)

  function edit(patch?: Partial<Settings>) {
    if (patch) setSettings(current => current && { ...current, ...patch })
    setModified(true)
    setConnection(undefined)
    setStatus('')
  }

  const send = (action: keyof typeof messages, fields: object = {}, check = false) => run(async () => {
    setStatus('')
    const migration = action === 'dictionary' || action === 'translation'
    const result = await request<Settings>(migration ? '/localization/migration' : settingsPath, 'POST', { action, ...fields })
    const message = result?.message?.trim()
    if (result?.saved === false) {
      const fallback = action === 'translation' ? '翻译设置迁入失败，未能写入配置文件。'
        : action === 'dictionary' ? '词典迁入失败。' : '翻译设置保存失败。'
      throw new Error(result.error?.trim() || message || fallback)
    }
    setStatus(message || messages[action])
    setSettings(migration || action === 'restore-key' ? await load() : result)
    setKey('')
    setModified(false)
    setConnection(undefined)
    if (check) await test()
  })

  function save(clear = false, check = false) {
    if (!settings) return
    const config = {
      provider: settings.provider, base_url: settings.baseUrl.trim(), model: settings.model.trim(),
      temperature: settings.temperature, batch_size: settings.batch, concurrency: settings.concurrency,
      budget_usd: settings.budget, use_cache: settings.useCache,
    }
    send('save', { config, ...(clear ? { key: '' } : key.trim() ? { key: key.trim() } : {}) }, check)
  }

  return <LocalCard title="翻译接口">
    {settings && <>
      <div className="button-row">
        {settings.bundledAvailable && <IconButton icon="package" label="使用随包本地模型" className={settings.bundledSelected ? 'primary' : undefined} disabled={busy}
          onClick={() => send('bundled')} />}
        <IconButton icon="plug" label={modified ? '保存并测试连接' : '测试当前连接'}
          disabled={busy || connection?.state === 'checking'} onClick={() => modified ? save(false, true) : void run(test)} />
      </div>
      {connection && connection.state !== 'idle' && <Notice error={connection.state === 'error'}>
        {connection.state === 'checking' ? '正在连接翻译服务…' : connection.message}
      </Notice>}
      <details className="local-details" open={!settings.bundledSelected || undefined}>
        <IconSummary icon="settings" label="自定义翻译服务">自定义翻译服务</IconSummary>
        <fieldset className="local-rows local-settings-fields" disabled={busy}>
          <label className="local-field">服务商
            <select value={settings.provider} onChange={(event) => {
              const provider = settings.providers.find(({ key: id }) => id === event.target.value)
              if (provider) edit({ provider: provider.key, baseUrl: provider.baseUrl, model: provider.model })
            }}>
              {settings.providers.map((provider) => <option key={provider.key} value={provider.key}>{provider.label}</option>)}
            </select>
          </label>
          {inputField('服务地址', settings.baseUrl, baseUrl => edit({ baseUrl }))}
          {inputField('模型', settings.model, model => edit({ model }))}
          {inputField('API Key', key, value => { setKey(value); edit() }, {
            type: 'password', autoComplete: 'off', placeholder: settings.hasKey ? settings.keyMasked : undefined,
          })}
          <div className="local-input-grid">
            {numberFields.map(([name, label, limits]) => inputField(label, settings[name],
              value => edit({ [name]: Number(value) }), { type: 'number', ...limits }))}
          </div>
          <ToggleButton pressed={settings.useCache} onPressedChange={useCache => edit({ useCache })}>重用翻译缓存</ToggleButton>
          <div className="button-row">
            <IconButton icon="save" label="保存翻译接口" className="primary" disabled={!modified} onClick={() => save()} />
            {settings.hasKey && <IconButton icon="trash" label="清除密钥" disabled={busy} onClick={() => save(true)} />}
            {settings.keyCanRestore && <IconButton icon="undo" label="恢复上一个密钥" disabled={busy} onClick={() => send('restore-key')} />}
          </div>
        </fieldset>
      </details>
    </>}
    <details className="local-details">
      <IconSummary icon="import" label="从旧版迁入">从旧版迁入</IconSummary>
      <div className="local-rows">
        <PathField label="AeLocalizer 数据目录" value={profile} change={setProfile} directory />
        <div className="button-row">
          {([['dictionary', 'import', '迁入词典'], ['translation', 'settings', '迁入翻译设置']] as const).map(([action, icon, label]) =>
            <IconButton key={action} icon={icon} label={label} disabled={!profile.trim() || busy}
              onClick={() => send(action, { path: profile.trim() })} />)}
        </div>
      </div>
    </details>
    {status && <Notice>{status}</Notice>}
    <InlineError error={error || pollError || connectionError} />
  </LocalCard>
})

type CaptureRow = { kind: string; effect: string; parameter: string; en: string; zh: string; locked: boolean; reason?: string }
type Capture = {
  enabled: boolean; running: boolean; status: string; pending: CaptureRow[]; modelError?: string
  history?: { id: string; origin: string; count: number; rows: CaptureRow[] }[]
}

export const CaptureControls = memo(function CaptureControls({ request, running, active, status, settingsOpen, toggleSettings }: {
  request: LocalRequest; running: boolean; active: boolean; status?: string; settingsOpen: boolean; toggleSettings: () => void
}) {
  const [capture, setCapture] = useState<Capture>()
  const [notice, setNotice] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [batchId, setBatchId] = useState('')
  const [revision, setRevision] = useState(0)
  const { run, busy, error } = useLocalAction()
  const path = historyOpen ? capturePath : capturePath + '?view=summary'
  const pollError = useLocalPoll(() => request<Capture>(path), data => setCapture(prev => sameContent(prev, data)), active && !busy,
    historyOpen ? 1800 : running ? 1600 : 0, revision)
  const history = capture?.history ?? []
  const batch = history.find(item => item.id === batchId) ?? history[0]
  const send = (body: object) => run(async () => {
    const result = await request<(Capture | { status?: undefined }) & { message?: string }>(capturePath, 'POST', body)
    if (result.status !== undefined) setCapture(result)
    // 锁定和撤销只返回操作回执，统一由轮询刷新当前视图。
    setRevision(value => value + 1)
    setNotice(result.message || '')
  })
  return <div className="capture-controls" role="group" aria-label="补译当前合成">
    <div className="local-live-row capture-actions">
      <ToggleButton disabled={!capture || busy} pressed={!!capture?.enabled}
        data-tip={status || undefined} aria-describedby={status ? 'auto-translation-status' : undefined}
        onPressedChange={enabled => send({ action: 'configure', enabled })}>自动补译</ToggleButton>
      {status && <span id="auto-translation-status" className="sr-only">{status}</span>}
      <IconButton icon="spark" label={capture?.running ? '正在补译…' : '一键补译当前合成'}
        className="primary" disabled={!running || busy || capture?.running} onClick={() => send({ action: 'translate' })}>
        {capture?.running ? '正在补译' : '补译合成'}
      </IconButton>
    </div>
    {capture?.running && capture.status && <Notice>{capture.status}</Notice>}
    {notice && <Notice>{notice}</Notice>}
    <InlineError error={error || pollError || capture?.modelError} />
    <details className="capture-history" onToggle={event => setHistoryOpen(event.currentTarget.open)}>
      <summary className="local-fold-label"><Icon name="right" />补译记录与翻译设置</summary>
      {historyOpen && <div className="local-rows capture-history-body">
        <IconButton icon="settings" label="翻译设置" aria-expanded={settingsOpen} aria-controls="localization-settings"
          onClick={toggleSettings}>翻译设置</IconButton>
        {!!capture?.pending.length && <ul className="local-list local-scroll" aria-label="待补译词条">
          {capture.pending.map((row, index) => <li key={index}>{row.effect} / {row.parameter} / {row.en}
            {row.reason && <small>{row.reason}</small>}</li>)}
        </ul>}
        {batch ? <>
          <div className="local-path">
            <select aria-label="补译批次" value={batch.id} onChange={event => setBatchId(event.target.value)}>
              {history.map((item, index) => <option key={item.id} value={item.id}>{index + 1}. {item.origin} · {item.count} 条</option>)}
            </select>
            <IconButton icon="undo" label="撤销本批" disabled={busy || capture?.running} onClick={() => send({ action: 'undo', batchId: batch.id })} />
          </div>
          <ul className="local-list local-scroll">
            {batch.rows.map((row, index) => <li key={index}>
              <strong>{row.en} · {row.zh}</strong><small>{row.effect} / {row.parameter}</small>
              <IconButton icon="key" label={row.locked ? '已锁定' : '锁定译名'} disabled={row.locked || busy} onClick={() => send({
                action: 'lock', batchId: batch.id, kind: row.kind, effect: row.effect, parameter: row.parameter, en: row.en, zh: row.zh,
              })} />
            </li>)}
          </ul>
        </> : !capture?.pending.length && <Notice>暂无补译记录。</Notice>}
      </div>}
    </details>
  </div>
})

type Draft = { en: string; zh: string; status: string; reason: string }
type Translation = {
  running: boolean; progress: number; progressText: string; draft: Draft[]; draftIssue: string
  draftSummary: string; draftStale: boolean
}

export const ManualTranslation = memo(function ManualTranslation({ request, names, revision = 0 }: {
  request: LocalRequest; names: string[]; revision?: number
}) {
  const [terms, setTerms] = useState('')
  const [data, setData] = useState<Translation & { revision?: number }>()
  const [edits, setEdits] = useState(() => new Map<string, string>())
  const { run, busy: sending, error } = useLocalAction()
  const commit = (draft: Translation) => setData(prev => sameContent(prev, { ...draft, revision }))
  const pollError = useLocalPoll(() => request<Translation>(translationPath), commit,
    !sending && (data?.revision !== revision || data.running), data?.running ? 800 : 0, revision)
  useEffect(() => setEdits(current => current.size ? new Map() : current), [revision])
  const busy = sending || data?.running
  const canAccept = useMemo(() => data?.draft.some(({ en, zh, status }) =>
    edits.has(en) ? !!edits.get(en)?.trim() : !!zh && status !== 'conflict'), [data, edits])

  const draftRows = useMemo(() => data?.draft.map(({ en, zh, reason }) => <li key={en}>
    {inputField(en, edits.get(en) ?? zh, value => setEdits(current => new Map(current).set(en, value)),
      { disabled: busy || data.draftStale })}
    {reason && <small>{reason}</small>}
  </li>), [data, edits, busy])

  const send = (action: 'start' | 'cancel' | 'accept' | 'discard', names?: string[]) => run(async () => {
    if (action === 'accept' && data) {
      for (const { en: key } of data.draft) {
        if (edits.has(key)) await request(translationPath, 'POST', { action: 'edit', key, zh: edits.get(key) })
      }
    }
    const result = await request<Translation>(translationPath, 'POST', names ? { action, names } : { action })
    // 启动和取消返回任务快照，后台结果要在 poll-translation 时才会写入草稿。
    if (action === 'start' || action === 'cancel') setData(result)
    else commit(result)
    if (action !== 'cancel') setEdits(new Map())
  })

  return <LocalCard title="手动翻译词条">
    <label className="local-field">每行一个原文<textarea value={terms} rows={4} onChange={event => setTerms(event.target.value)} /></label>
    <div className="button-row">
      <IconButton icon="layers" label="翻译所选图层效果名" disabled={!names.length || busy}
        onClick={() => { setTerms(names.join('\n')); void send('start', names) }} />
      <IconButton icon="translate" label="生成翻译草稿" className="primary" disabled={!terms.trim() || busy}
        onClick={() => send('start', terms.split(/\r?\n/).map(word => word.trim()).filter(Boolean))} />
      {data?.running && <IconButton icon="stop" label="取消翻译" disabled={sending} onClick={() => send('cancel')} />}
    </div>
    {data?.running && <progress max={100} value={data.progress} aria-label="翻译进度" />}
    {data?.progressText && <Notice>{data.progressText}</Notice>}
    <InlineError error={data?.draftIssue} />
    {data?.draftSummary && <Notice>{data.draftSummary}</Notice>}
    <InlineError error={error || pollError} />
    {!!data?.draft.length && <>
      <ul className="local-list local-scroll">{draftRows}</ul>
      <div className="button-row">
        <IconButton icon="book" label="写入词典" className="primary" disabled={busy || !canAccept || data.draftStale}
          onClick={() => send('accept')} />
        <IconButton icon="trash" label="丢弃草稿" disabled={busy} onClick={() => send('discard')} />
      </div>
    </>}
  </LocalCard>
})
