import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Adapter, Capabilities, EffectSummary, Entry, LocalizationStatus, Selection } from './types'
import { Icon, IconButton, IconSummary, IconTab, errorText, Notice, ToggleButton } from './ui'
import { InlineError, useLocalAction, type LocalRequest } from './localization-controls'
import { DictionaryWorkspace, PluginSettings } from './localization-dictionary'
import { CaptureControls, ManualTranslation, TranslationSettings } from './localization-translation'
import { PanelWorkspace } from './localization-targets'
import { PseudoEffectMaker } from './pseudo-effect'
import './localization.css'

const tabs = [
  ['overview', '实时', 'translate', '实时汉化与体检'],
  ['plugins', '插件', 'plug', '已装插件覆盖'],
  ['dictionary', '词典', 'book', '词典管理'],
  ['panels', '脚本', 'code', '脚本与面板汉化'],
  ['pseudo', '伪效果', 'sliders', '伪效果制作'],
] as const
type Tab = (typeof tabs)[number][0]
type Parameter = NonNullable<EffectSummary['parameters']>[number]
const channels = [['effect', 'effect', '效果名'], ['language', 'lang', '参数与下拉项']] as const
type ResolvedTerm = { original: string; translation: string }
type ParamExplain = ResolvedTerm & { cached: boolean; summary: string }
type Explanation = { open: boolean; note?: ParamExplain; busy?: boolean; error?: string }
type Search = { query: string; results?: Entry[]; error?: string; searching?: boolean }
type AuditEffect = { matchName: string; name: string; count: number; missing: boolean; parameters: string[] }
type HostAudit = { scope: 'activeComp' | 'project'; compCount: number; layerCount: number; truncated: boolean; effects: AuditEffect[] }
type AuditReport = {
  totalEffects: number; missingEffects: string[]; totalTerms: number; translatedTerms: number; coverage: number
  untranslated: { effect: string; matchName: string; term: string }[]
}
type EngineStatus = LocalizationStatus & {
  channels?: Record<'effect' | 'language', { requested: boolean; status: string }>
}

const stateText = {
  stopped: '已停用', starting: '正在启用', running: '运行中', stopping: '正在停用',
  unavailable: '当前构建不可用', error: '引擎异常',
} satisfies Record<LocalizationStatus['state'], string>

interface Props {
  adapter: Adapter
  capabilities: Capabilities | null
  state: EngineStatus | null
  updateState: (action: 'start' | 'stop') => Promise<LocalizationStatus>
  selection: Selection | null
  refresh: () => void
  refreshing: boolean
  request?: LocalRequest
}

export function Localization({ adapter, capabilities, state, updateState, selection, refresh, refreshing, request }: Props) {
  const [tab, setTab] = useState<Tab>('overview')
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set(['overview']))
  const [dictionaryQuery, setDictionaryQuery] = useState<{ entry?: Entry; revision: number }>({ revision: 0 })
  const [settingsOpen, setSettingsOpen] = useState<boolean>()
  const [draftRevision, setDraftRevision] = useState(0)
  const openDraft = useCallback(() => {
    setSettingsOpen(true)
    setDraftRevision(value => value + 1)
  }, [])
  const { channels: channelStatus, state: phase, restored } = state ?? {}
  const [channelOverride, setChannelOverride] = useState<EngineStatus['channels']>()
  const channelAction = useLocalAction()
  const canSearch = !!capabilities?.localization
  const available = canSearch && !!request
  const channelOptions = channelOverride ?? channelStatus

  useEffect(() => setChannelOverride(undefined), [channelStatus?.effect.requested, channelStatus?.language.requested])

  function open(next: Tab) {
    if (next !== 'overview') setChannelOverride(undefined)
    setTab(next)
    setVisited((current) => current.has(next) ? current : new Set([...current, next]))
  }

  function editTerm(entry: Entry) {
    setDictionaryQuery((current) => ({ entry, revision: current.revision + 1 }))
    open('dictionary')
  }

  const toggleSettings = useCallback(() => {
    setTab('overview')
    setSettingsOpen(current => tab !== 'overview' || !current)
  }, [tab])

  function changeChannel(kind: 'effect' | 'lang', on: boolean) {
    if (!request) return
    void channelAction.run(async () => {
      const result = await request<EngineStatus>('/localization/channels', 'POST', { action: 'toggle', kind, on })
      setChannelOverride(result.channels)
    })
  }

  const [{ query, results, searching, error: searchError }, setSearch] = useState<Search>({ query: '' })
  const searchRequest = useRef(0)
  const lookup = useCallback(async (query: string) => {
    const term = query.trim()
    if (!term) return
    const id = ++searchRequest.current
    setSearch({ query, searching: true })
    try {
      const results = await adapter.dictionary(term)
      if (id === searchRequest.current) setSearch({ query, results })
    } catch (failure) {
      if (id === searchRequest.current) setSearch({ query, error: errorText(failure) })
    }
  }, [adapter])

  const effects = selection?.effects
  const names = useMemo(() => [...new Set(effects?.map(effect => effect.name))], [effects])
  const engine = useLocalAction()
  const changeEngine = () => engine.run(async () => {
    const result = await updateState(restore ? 'stop' : 'start')
    if (result.state === 'error') throw new Error(result.message || '汉化引擎执行失败。')
  })

  const operating = engine.busy || phase === 'starting' || phase === 'stopping'
  const busy = operating || channelAction.busy
  const canConfigure = available && !busy && phase !== 'unavailable' && restored !== false
  const canStart = canSearch && (phase === 'stopped' || (phase === 'error' && restored !== false))
  const canStop = canSearch && (phase === 'running' || (phase === 'error' && restored === false))
  const restore = canStop || phase === 'stopping'
  const visiblePhase = engine.busy ? (restore ? 'stopping' : 'starting') : phase
  const stateLabel = visiblePhase ? stateText[visiblePhase] : canSearch ? '正在读取' : capabilities ? '当前构建不可用' : '等待服务连接'
  const empty = !selection ? '等待读取 AE 选区。' : !selection.composition ? '未打开合成。' :
    selection.layers.length ? '所选图层没有效果。' : '未选中图层。'
  const engineLabel = restore ? (operating ? '正在恢复原文' : '停用并恢复原文') : (operating ? '正在启用汉化' : '启用汉化')

  return <div className="localization-workspace">
    <h1 className="sr-only">汉化</h1>
    {available && <div className="compact-navbar">
      <nav className="tabs icon-tabs" aria-label="汉化功能">
        {tabs.map(([id, label, icon, tip]) => <IconTab key={id} icon={icon} tip={tip}
          aria-current={tab === id ? 'page' : undefined} onClick={() => open(id)}>{label}</IconTab>)}
      </nav>
      <IconButton icon="settings" label="汉化设置" className="quiet" aria-expanded={tab === 'overview' && !!settingsOpen}
        aria-controls="localization-settings" onClick={toggleSettings} />
    </div>}
    <div className="local-overview" hidden={available && tab !== 'overview'}>
      <section className="card local-live-group local-engine-card" aria-labelledby="engine-title">
        <div className="local-strip">
          <h2 id="engine-title">实时汉化</h2>
          <span className={'status-tag' + (visiblePhase === 'running' ? ' running' : visiblePhase === 'error' ? ' failed' : '')} role="status">{stateLabel}</span>
          <span className="time local-build"><span className="sr-only">AE 构建 </span>{state?.build || selection?.host.build || '—'}</span>
        </div>
        <div className="local-live-row local-engine-row">
          <div className="local-channel-options" role="group" aria-label="汉化通道">
            {channels.map(([name, kind, label]) => <ToggleButton key={name} pressed={channelOptions?.[name].requested ?? false}
              disabled={!canConfigure || !channelOptions} data-tip={channelStatus?.[name].status || undefined}
              aria-describedby={channelStatus?.[name].status ? name + '-channel-status' : undefined}
              onPressedChange={value => changeChannel(kind, value)}>{label}</ToggleButton>)}
            {channels.map(([name]) => channelStatus?.[name].status &&
              <span className="sr-only" key={name} id={name + '-channel-status'}>{channelStatus[name].status}</span>)}
          </div>
          <IconButton icon={restore ? 'stop' : 'play'} label={engineLabel} className={restore ? 'local-engine-action' : 'primary local-engine-action'}
            disabled={busy || !(restore ? canStop : canStart)} onClick={changeEngine}>
            {operating ? (restore ? '正在恢复' : '正在启用') : restore ? '恢复原文' : '启用汉化'}
          </IconButton>
        </div>
        <InlineError error={channelAction.error} />
        {engine.error ? <Notice error>{engine.error}</Notice> : !engine.busy && <>
          {restored === true && <Notice>已恢复原文。</Notice>}
          {restored === false && <Notice error>尚未确认恢复原文。</Notice>}
          {state?.message && <Notice error={phase === 'error'}>{state.message}</Notice>}
          {capabilities && !canSearch && !state?.message &&
            <Notice>{capabilities.localizationReason || '当前 AE 构建尚未适配。'}</Notice>}
        </>}
        {available && <CaptureControls request={request} active={tab === 'overview'}
          running={phase === 'running' && !channelAction.busy && (channelOptions?.language.requested ?? true)}
          status={state?.autoTranslation} settingsOpen={!!settingsOpen} toggleSettings={toggleSettings} />}
        <div id="localization-settings" className="local-rows translation-settings" hidden={!settingsOpen}>
          {settingsOpen !== undefined && request && <>
            <ManualTranslation request={request} names={names} revision={draftRevision} />
            <TranslationSettings request={request} />
          </>}
        </div>
      </section>
      <div className="local-inspect-col">
        <section className="local-search-strip" aria-label="词典查询">
          <form className="local-live-search local-live-row" onSubmit={(event) => { event.preventDefault(); void lookup(query) }}>
            <label className="local-dict-search"><Icon name="search" />
              <input id="dictionary-query" type="search" value={query} placeholder="查词典：输入原文或译文…" aria-label="输入原文或译文"
                onChange={event => { searchRequest.current++; setSearch({ query: event.target.value }) }} />
            </label>
            <IconButton icon="search" label="查词" type="submit" disabled={!canSearch || !query.trim() || searching} />
          </form>
          {searching && <Notice>正在查询…</Notice>}
          <InlineError error={searchError} />
          {results?.length === 0 && <Notice>未找到匹配词条。</Notice>}
          {!!results?.length && <ul className="local-live-list">
            {results.map((entry, index) => <li key={index} className="local-live-row">
              <div className="local-text-stack"><strong>{entry.translation}</strong>
                <small>{entry.original}{entry.kind && ' · ' + entry.kind}</small></div>
              {available && <IconButton icon="edit" label="编辑词条" className="quiet" onClick={() => editTerm(entry)} />}
            </li>)}
          </ul>}
        </section>
        <section className="card local-live-group local-effects-card" aria-labelledby="effect-title">
          <div className="local-strip">
            <h2 id="effect-title">所选图层的效果</h2>
            <IconButton icon="refresh" label="刷新 AE 选区" className="quiet" disabled={refreshing} onClick={refresh} />
          </div>
          <EffectList adapter={adapter} effects={effects} empty={empty} request={available ? request : undefined} state={phase}
            canSearch={canSearch} lookup={lookup} />
        </section>
      </div>
      {available && <ProjectAudit adapter={adapter} request={request} openDraft={openDraft} />}
    </div>
    {available && <>
      {visited.has('plugins') && <div hidden={tab !== 'plugins'}><PluginSettings request={request} engineBusy={busy} canConfigure={restored !== false} /></div>}
      {visited.has('dictionary') && <div hidden={tab !== 'dictionary'}><DictionaryWorkspace key={dictionaryQuery.revision}
        request={request} initialEntry={dictionaryQuery.entry} /></div>}
      {visited.has('panels') && <div hidden={tab !== 'panels'}><PanelWorkspace request={request} host={adapter.host} /></div>}
      {visited.has('pseudo') && <div hidden={tab !== 'pseudo'}><PseudoEffectMaker host={adapter.host} refresh={refresh} /></div>}
    </>}
  </div>
}

const EffectList = memo(function EffectList({ adapter, effects, empty, request, state, canSearch, lookup }: {
  adapter: Adapter; effects?: EffectSummary[]; empty: string; request?: LocalRequest; state?: LocalizationStatus['state']
  canSearch: boolean; lookup: (query: string) => void
}) {
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const [terms, setTerms] = useState<Record<string, ResolvedTerm>>({})
  const [notes, setNotes] = useState<Record<string, Explanation>>({})
  const query = useMemo(() => {
    if (!effects?.length || !request) return
    // AE 刷新可能只改变图层引用。只用接口接收的前 200 个词条和效果判断是否需要重查。
    const names = new Set<string>()
    for (const { name, matchName, parameters = [] } of effects) {
      if (name) names.add(name)
      if (matchName) names.add(matchName)
      for (const param of parameters) {
        if (names.size >= 200) break
        if (param.name) names.add(param.name)
      }
      if (names.size >= 200) break
    }
    const pairs = effects.slice(0, 200).map(({ name, matchName }) => ({ name, matchName }))
    const body = { terms: [...names].slice(0, 200), effects: pairs }
    return { body, key: JSON.stringify(body) }
  }, [effects, request])

  useEffect(() => {
    if (!request || !query) return
    let active = true
    void request<{ map: Record<string, ResolvedTerm> }>('/localization/resolve-terms', 'POST', query.body)
      .then(result => { if (active) setTerms(result.map) })
      .catch(error => {
        if (!active) return
        console.warn('Cannot resolve selected effect terms', error)
        setTerms({})
      })
    return () => { active = false }
  }, [request, query?.key, state])

  async function explain(key: string, effect: EffectSummary, parameter: Parameter) {
    if (!request) return
    const current = notes[key]
    const update = (value: Explanation) => setNotes(prev => ({ ...prev, [key]: value }))
    if (current?.open || current?.note) return update({ ...current, open: !current.open })
    update({ open: true, busy: true })
    try {
      const note = await request<ParamExplain>('/localization/explain', 'POST', {
        effectName: effect.name, effectMatchName: effect.matchName,
        parameterName: parameter.name, parameterMatchName: parameter.matchName,
      })
      update({ open: true, note })
    } catch (error) { update({ open: true, error: errorText(error) }) }
  }

  async function locate({ layerId, index, matchName, refId, name }: EffectSummary, parameter?: Parameter) {
    setNotice(undefined)
    try {
      if (!refId || !name.trim()) throw new Error('效果引用无效，请刷新后重试。')
      const result = await adapter.locateEffect({ layerId, index, matchName, refId, name,
        parameterPath: parameter?.path, parameterMatchName: parameter?.matchName })
      if (!result.selected) throw new Error('AE 未选中该效果。')
      setNotice({ text: '已定位「' + (parameter?.name || name) + '」。' })
    } catch (error) { setNotice({ text: errorText(error), error: true }) }
  }

  function title(item: EffectSummary | Parameter) {
    const effect = 'layerId' in item
    const pair = (effect && item.matchName && terms[item.matchName]) || terms[item.name]
    const primary = pair?.translation || item.name
    const secondary = pair && pair.original !== primary ? pair.original : effect && item.name !== primary ? item.name : ''
    return <div className="local-text-stack">
      {effect ? <strong>{primary}</strong> : <span>{primary}</span>}
      {secondary && <small>{secondary}</small>}
    </div>
  }

  const actions = (effect: EffectSummary, parameter?: Parameter) => <>
    <IconButton icon="search" label="查词" className="quiet" disabled={!canSearch} onClick={() => lookup((parameter ?? effect).name)} />
    <IconButton icon="target" label={parameter ? '定位参数' : '定位效果'} className="quiet" onClick={() => void locate(effect, parameter)} />
  </>

  return <>
    {effects?.length ? <ul className="local-live-list">
      {effects.map(effect => <li className={'local-effect' + (effect.parameters?.length ? ' has-parameters' : '')}
        key={effect.layerId + ':' + effect.index}>
        <div className="local-live-row local-effect-heading">{title(effect)}{actions(effect)}</div>
        {!!effect.parameters?.length && <details className="local-effect-details">
          <IconSummary icon="sliders" label={`查看 ${effect.parameters.length} 个效果参数`} />
          <ul className="local-list local-scroll">
            {effect.parameters.map(parameter => {
              const key = `${effect.matchName || effect.name}::${parameter.matchName || parameter.name}`
              const { open, busy, note, error } = notes[key] ?? {}
              return <li key={parameter.path.join('.')} className="local-param-row">
                <div className="local-param-main">
                  {title(parameter)}
                  <div className="local-inline-actions">
                    {request && <IconButton icon="spark" label="AI 白话参数说明" className="quiet"
                      aria-pressed={!!open} disabled={busy} onClick={() => void explain(key, effect, parameter)} />}
                    {actions(effect, parameter)}
                  </div>
                </div>
                {open && <div className="param-explain-card">
                  {busy && <small>正在生成白话说明…</small>}
                  <InlineError error={error} />
                  {note && <>
                    <div className="param-explain-head">
                      <strong>{note.translation || note.original}</strong>
                      <span className="param-explain-badge">{note.cached ? '本地缓存' : 'AI 说明'}</span>
                    </div>
                    <p>{note.summary}</p>
                  </>}
                </div>}
              </li>
            })}
          </ul>
        </details>}
      </li>)}
    </ul> : <Notice>{empty}</Notice>}
    {notice && <Notice error={notice.error}>{notice.text}</Notice>}
  </>
})

const ProjectAudit = memo(function ProjectAudit({ adapter, request, openDraft }: {
  adapter: Adapter; request: LocalRequest; openDraft: () => void
}) {
  const [scope, setScope] = useState<HostAudit['scope']>('activeComp')
  const [report, setReport] = useState<AuditReport & Omit<HostAudit, 'effects'>>()
  const [notice, setNotice] = useState('')
  const { run, busy, error } = useLocalAction()
  const percent = report && Math.round(report.coverage * 100) + '%'

  const scan = () => run(async () => {
    setNotice('')
    const { effects, ...meta } = await adapter.host<HostAudit>('auditProjectEffects', { scope })
    const result = await request<AuditReport>('/localization/audit', 'POST', { effects })
    setReport({ ...meta, ...result })
  })

  const translate = (untranslated: AuditReport['untranslated']) => run(async () => {
    const names = [...new Set(untranslated.map(item => item.term).filter(Boolean))].slice(0, 120)
    if (!names.length) return
    await request('/localization/translation', 'POST', { action: 'start', names })
    openDraft()
    setNotice(`已将 ${names.length} 条缺失词条送入翻译草稿，请在上方「翻译设置 / 手动翻译」查看并写入词典。`)
  })

  return <section className="card local-live-group audit-card" aria-labelledby="audit-title">
    <div className="local-strip">
      <h2 id="audit-title">工程插件体检</h2>
      <div className="audit-controls">
        <select aria-label="体检范围" value={scope} disabled={busy}
          onChange={event => setScope(event.target.value === 'project' ? 'project' : 'activeComp')}>
          <option value="activeComp">当前合成</option>
          <option value="project">整个工程</option>
        </select>
        <IconButton icon="scan" label="开始工程插件体检" disabled={busy} onClick={scan}>{busy ? '体检中' : '开始体检'}</IconButton>
      </div>
    </div>
    <InlineError error={error} />
    {notice && <Notice>{notice}</Notice>}
    {report && <div className="audit-body">
      <div className="audit-coverage-row"><span>词条汉化覆盖率</span><strong className="time">{percent}</strong></div>
      <div className="audit-meter" aria-hidden="true"><span style={{ width: percent }} /></div>
      <div className="audit-metrics">
        <div className="audit-metric"><small>已用效果</small><strong>{report.totalEffects}</strong></div>
        <div className="audit-metric"><small>已译词条</small><strong>{report.translatedTerms}/{report.totalTerms}</strong></div>
        <div className={'audit-metric' + (report.missingEffects.length ? ' is-warn' : '')}>
          <small>缺失插件</small><strong>{report.missingEffects.length}</strong>
        </div>
      </div>
      <small>已扫描 {report.compCount} 个合成 · {report.layerCount} 个图层{report.truncated ? '（已达扫描上限）' : ''}</small>
      {report.missingEffects.length > 0 && <div className="audit-missing-box">
        <small>以下效果在本机未安装：</small>
        <div className="audit-pill-wrap">
          {report.missingEffects.map(name => <span key={name} className="status-tag failed">{name}</span>)}
        </div>
      </div>}
      {report.untranslated.length > 0 && <div className="audit-untranslated">
        <div className="local-strip">
          <small>待补译词条（{report.untranslated.length} 条）</small>
          <IconButton icon="spark" label="一键生成翻译草稿" className="primary" disabled={busy}
            onClick={() => translate(report.untranslated)}>一键补译</IconButton>
        </div>
        <ul className="local-list local-scroll">
          {report.untranslated.slice(0, 20).map((item, idx) => <li key={`${item.matchName}:${item.term}:${idx}`}>
            <strong>{item.term}</strong><small>{item.effect}</small>
          </li>)}
        </ul>
      </div>}
    </div>}
  </section>
})
