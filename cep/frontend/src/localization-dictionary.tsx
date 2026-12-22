import { sameContent } from './panel-state'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { InlineError, inputField, LocalCard, PathField, SearchBox, useLocalAction, useLocalPoll, type LocalRequest } from './localization-controls'
import type { Entry } from './types'
import { Icon, IconButton, IconSummary, Notice, ToggleButton } from './ui'

const root = '/localization/'
type Status = { message?: string; path?: string; pack?: { name?: string } }
type Word = { key: string; zh: string; scopeLabel?: string; scopeKey?: string; kind?: string; gauge?: string }
type Name = { en: string; zh: string; suite: string; matchName: string; statusText: string }
type Option = { effect: string; parameter: string; en: string; zh: string; label: string }
type Row = Word | Name | Option
type Editor = { row?: Row; key: string; zh: string }
type Review = { preview: string; verified: boolean }
type SuiteCoverage = { id: string; label: string; total: number; translated: number; coverage: number }
type CoverageData = { totalEffects: number; translatedEffects: number; suites: SuiteCoverage[] }
const categories = [['dictionary', '通用与补译'], ['names', '效果名'], ['effect-options', '专属下拉']] as const
type Category = (typeof categories)[number][0]
const channelSets = [
  ['全开', '全部开启效果名与参数', true, true], ['仅效果', '全部仅汉化效果名', true, false],
  ['仅参数', '全部仅汉化参数与下拉项', false, true],
] as const

export const PluginSettings = memo(function PluginSettings({ request, engineBusy, canConfigure }: {
  request: LocalRequest; engineBusy: boolean; canConfigure: boolean
}) {
  type Plugin = {
    id: string; label: string; vendor: string; selected: boolean; effects: number; fileCount: number;
    effect: boolean; language: boolean; hasError: boolean
  }
  type Plugins = { groups: Plugin[]; scanned: boolean; pending: boolean; selectedCount: number; scanErrors: number }
  const [data, setData] = useState<Plugins>()
  const [filter, setFilter] = useState('')
  const { run, busy, error } = useLocalAction()
  const pollError = useLocalPoll(() => request<Plugins>(root + 'plugins'), next =>
    setData(prev => sameContent(prev, next)), !busy && (!data || data.pending), data?.pending ? 700 : 0)
  const disabled = busy || engineBusy || !canConfigure
  const send = (item: object, route = 'plugins') => run(async () => setData(await request<Plugins>(root + route, 'POST', item)))
  const search = filter.trim().toLowerCase()
  const groups = useMemo(() => data?.groups ?? [], [data])
  const index = useMemo(() => groups.map(({ label, vendor }) => (label + ' ' + vendor).toLowerCase()), [groups])
  const matches = useMemo(() => search ? groups.filter((_, i) => index[i].includes(search)) : groups, [groups, index, search])
  return <LocalCard title="插件与汉化通道">
    <div className="plugin-search-bar">
      <label className="plugin-search-input">
        <Icon name="search" />
        <input type="search" aria-label="筛选插件" placeholder="搜索插件名称或厂商" value={filter} onChange={event => setFilter(event.target.value)} />
      </label>
      <div className="plugin-head-actions">
        <IconButton icon="scan" label="扫描插件" className="quiet" disabled={disabled || data?.pending} onClick={() => send({ action: 'scan' })} />
        <IconButton icon="plug" label="选中第三方插件" className="quiet" disabled={disabled || !data?.scanned} onClick={() => send({ action: 'select-third-party' })} />
        <IconButton icon="close" label="清空选择" className="quiet" disabled={disabled || !data?.selectedCount} onClick={() => send({ action: 'clear' })} />
      </div>
    </div>
    <div className="plugin-batch-strip">
      <span className="plugin-summary time">已选 <strong>{data?.selectedCount ?? 0}</strong> / {groups.length}</span>
      <div className="plugin-batch-pills" role="group" aria-label="批量设置汉化通道">
        {channelSets.map(([label, tip, effect, language]) => <button type="button" key={label} disabled={disabled || !data?.scanned}
          data-tip={tip} onClick={() => send({ action: 'set', effect, language }, 'channels')}>{label}</button>)}
      </div>
    </div>
    <div className="local-rows">
      <InlineError error={error || pollError} />
      {data?.pending && <Notice>正在扫描当前 AE 的插件…</Notice>}
      {!!data?.scanErrors && <Notice error>有 {data.scanErrors} 个插件扫描失败。</Notice>}
      {data?.scanned && !matches.length && <Notice>没有匹配的插件。</Notice>}
      {matches.length > 0 && <ul className="plugin-deck" aria-label="插件列表">
        {matches.map(group => {
          const title = group.label.replace(/\s*[（(]\s*\d+\s*个效果\s*[）)]\s*$/, '')
          return <li key={group.id} className={'plugin-row' + (group.selected ? ' is-selected' : '')}>
            <button type="button" className="plugin-main" role="checkbox" aria-checked={group.selected}
              aria-disabled={disabled || undefined}
              onClick={() => { if (!disabled) send({ action: 'toggle', id: group.id }) }}>
              <span className="plugin-check" aria-hidden="true">{group.selected && <Icon name="check" />}</span>
              <span className="plugin-info">
                <strong className="plugin-title" data-tip={title}>{title}</strong>
                <span className="plugin-meta">{group.effects} 效果 · {group.fileCount} 文件{group.hasError ? ' · 部分失败' : ''}</span>
              </span>
            </button>
            <div className="plugin-channel-seg" role="group" aria-label={`${title}的汉化通道`}>
              <button type="button" aria-pressed={group.effect} disabled={disabled || !group.selected}
                onClick={() => send({ action: 'channels', id: group.id, effect: !group.effect, language: group.language })}>效果名</button>
              <button type="button" aria-pressed={group.language} disabled={disabled || !group.selected} aria-label="参数与下拉项"
                onClick={() => send({ action: 'channels', id: group.id, effect: group.effect, language: !group.language })}>参数</button>
            </div>
          </li>
        })}
      </ul>}
    </div>
  </LocalCard>
})

export const DictionaryWorkspace = memo(function DictionaryWorkspace({ request, initialEntry }: { request: LocalRequest; initialEntry?: Entry }) {
  const initialQuery = initialEntry?.original ?? ''
  const [category, setCategory] = useState<Category>('dictionary')
  const [query, setQuery] = useState(initialQuery)
  const [searchTerm, setSearchTerm] = useState(initialQuery)
  const [rows, setRows] = useState<Row[]>([])
  const [undoAvailable, setUndoAvailable] = useState(false)
  const [editor, setEditor] = useState<Editor>()
  const selected = editor?.row
  const scopeKey = selected && 'scopeKey' in selected ? selected.scopeKey : undefined
  const [status, setStatus] = useState('')
  const [packPath, setPackPath] = useState('')
  const [exportPath, setExportPath] = useState('')
  const [backup, setBackup] = useState(false)
  const [review, setReview] = useState<Review>()
  const [clearing, setClearing] = useState(false)
  const [coverage, setCoverage] = useState<CoverageData>()
  const [suiteFilter, setSuiteFilter] = useState<SuiteCoverage | null>(null)
  const [showAllSuites, setShowAllSuites] = useState(false)
  const focus = useRef<HTMLInputElement>(null)
  const { run, busy, error } = useLocalAction()
  const pick = useCallback((row?: Row) => {
    setEditor({ row, key: row ? ('key' in row ? row.key : row.en) : '', zh: row?.zh ?? '' })
    setStatus('')
  }, [])

  async function load(type: Category, term: string, edit?: Entry, suite = suiteFilter) {
    const path = root + type + '?q=' + encodeURIComponent(term.trim())
    if (type === 'effect-options') {
      const { options, message } = await request<{ options: Option[]; message?: string }>(path)
      setRows(options)
      setStatus(message || '')
    } else if (type === 'names') {
      const url = suite ? path + '&suite=' + encodeURIComponent(suite.id) : path
      setRows((await request<{ rows: Name[] }>(url)).rows.slice(0, 100))
    } else {
      const { rows, canUndoClear } = await request<{ rows: Word[]; canUndoClear: boolean }>(path)
      setRows(rows)
      setUndoAvailable(canUndoClear)
      if (edit) {
        const matches = rows.filter(row => row.key === edit.original && row.zh === edit.translation &&
          (row.scopeLabel || row.kind || undefined) === edit.kind)
        if (matches.length === 1) pick(matches[0])
      }
    }
  }

  function refreshCoverage() {
    void request<CoverageData>(root + 'coverage').then(setCoverage)
      .catch(error => console.warn('Cannot load translation coverage', error))
  }

  useEffect(() => {
    void run(() => load('dictionary', initialQuery, initialEntry))
    refreshCoverage()
  }, [initialEntry, initialQuery])

  useEffect(() => { focus.current?.focus() }, [selected, !!editor])

  const search = (type = category, term = query, suite = type === 'names' ? suiteFilter : null) => run(async () => {
    setStatus('')
    setEditor(undefined)
    if (type !== category || suite?.id !== suiteFilter?.id) setRows([])
    setCategory(type)
    setSuiteFilter(suite)
    setQuery(term)
    setSearchTerm(term)
    await load(type, term, undefined, suite)
  })

  async function reload(message: string) {
    await load(category, searchTerm)
    refreshCoverage()
    setStatus(message)
  }

  const save = ({ key, zh, row }: Editor, clear = false) => run(async () => {
    const fields = row && 'parameter' in row ? { effect: row.effect, parameter: row.parameter, en: row.en } : { key: scopeKey || key }
    const result = await request<Status>(root + category, 'POST', {
      action: scopeKey ? 'save-scoped' : 'save', ...fields, zh: clear ? '' : zh,
    })
    await reload(result.message || (clear ? '已移除自定义译名。' : '已保存译名。'))
    if (clear) setEditor(undefined)
  })

  const extensions = backup ? ['json'] : ['aeloc']
  const exportAction = backup ? 'export-backup' : 'export-pack'
  const manage = (action: 'preview-pack' | 'import-pack' | 'export-pack' | 'import-backup' | 'export-backup' | 'clear' | 'undo',
    path = (action === exportAction ? exportPath : packPath).trim()) => run(async () => {
    const body = { action, path }
    if (action === 'preview-pack') {
      setReview(await request<Review>(root + 'dictionary', 'POST', body))
      setStatus('')
      return
    }
    const result = await request<Status>(root + 'dictionary', 'POST', body)
    setReview(undefined)
    setClearing(false)
    const message = result.message || (result.path ? '已导出 ' + result.path : result.pack?.name || '词典已更新。')
    if (action === exportAction) {
      setExportPath('')
      setStatus(message)
    } else {
      if (action.startsWith('import-')) setPackPath('')
      await reload(message)
    }
  })

  function changePack(path: string) {
    setPackPath(path)
    setReview(undefined)
  }

  const records = useMemo(() => rows.map((row, index) => {
    const [id, detail, label]: [string | number, string, string] = 'key' in row
      ? [row.scopeKey || row.key, [row.key, row.scopeLabel || row.gauge || row.kind].filter(Boolean).join(' · '), '编辑词条']
      : 'parameter' in row ? [index, row.label, '编辑下拉译名']
      : [row.matchName + ':' + index, [row.zh && row.en, row.suite, row.statusText].filter(Boolean).join(' · '), '编辑效果名']
    return <li key={id}>
      <div className="local-text-stack"><strong>{'key' in row ? row.zh : row.zh || row.en}</strong><small>{detail}</small></div>
      <IconButton icon="edit" label={label} disabled={busy} onClick={() => pick(row)} />
    </li>
  }), [rows, busy, pick])
  const overallPct = coverage?.totalEffects ? Math.round(coverage.translatedEffects / coverage.totalEffects * 100) : 0

  return <LocalCard title="词典">
    {!!coverage?.totalEffects && <div className="coverage-board" aria-label="插件套件汉化覆盖率">
      <div className="coverage-board-head">
        <span className="coverage-title">已装效果覆盖率</span>
        <span className="coverage-stat time">{coverage.translatedEffects}/{coverage.totalEffects} · <strong>{overallPct}%</strong></span>
      </div>
      <div className="audit-meter" aria-hidden="true"><span style={{ width: `${overallPct}%` }} /></div>
      {coverage.suites.length > 0 && <>
        <div className="coverage-suite-grid">
          {(showAllSuites ? coverage.suites : coverage.suites.slice(0, 8)).map(suite => {
            const pct = Math.round(suite.coverage * 100)
            return <button key={suite.id} type="button" className="coverage-suite-tile"
              data-tip={`查看「${suite.label}」效果译名（${suite.translated}/${suite.total}）`}
              disabled={busy} aria-pressed={suiteFilter?.id === suite.id}
              onClick={() => search('names', '', suite)}>
              <span className="coverage-suite-top">
                <strong className="ellipsis">{suite.label}</strong><span className="time">{pct}%</span>
              </span>
              <span className="coverage-suite-bar" aria-hidden="true"><span style={{ width: `${pct}%` }} /></span>
            </button>
          })}
        </div>
        {coverage.suites.length > 8 && <button type="button" className="coverage-suite-more"
          onClick={() => setShowAllSuites(prev => !prev)}>
          {showAllSuites ? '收起插件列表' : `展开全部 ${coverage.suites.length} 个套件`}
        </button>}
      </>}
    </div>}
    <div className="local-inline-actions" role="group" aria-label="词典类别">
      {categories.map(([type, label]) => <button type="button" key={type} aria-pressed={category === type}
        disabled={busy} onClick={() => search(type)}>{label}</button>)}
    </div>
    <div className="local-rows">
      {suiteFilter && <button type="button" className="coverage-suite-filter" disabled={busy}
        aria-label={'清除套件筛选「' + suiteFilter.label + '」'} onClick={() => search('names', query, null)}>
        <span className="ellipsis">{suiteFilter.label}</span><Icon name="close" />
      </button>}
      <SearchBox label="查找原文、译名或效果" value={query} change={setQuery} search={search} disabled={busy}>
        {category === 'dictionary' && <IconButton icon="add" label="新增词条" disabled={busy} onClick={() => pick()} />}
      </SearchBox>
      <ul className="local-list local-scroll local-records">{records}</ul>
      {!rows.length && !busy && <Notice>未找到匹配词条。</Notice>}
      {editor && <form className="local-editor" onSubmit={event => { event.preventDefault(); save(editor) }}>
        {selected && 'scopeLabel' in selected && selected.scopeLabel && <small>{selected.scopeLabel}</small>}
        {selected && 'parameter' in selected && <small>{selected.label}</small>}
        {inputField('原文', editor.key, key => setEditor({ ...editor, key }), { ref: selected ? null : focus, readOnly: !!selected })}
        {inputField('译名', editor.zh, zh => setEditor({ ...editor, zh }), { ref: selected ? focus : null })}
        <div className="button-row">
          <IconButton icon="save" label="保存译名" type="submit" className="primary" disabled={!editor.key.trim() || !editor.zh.trim() || busy} />
          {selected && !scopeKey && <IconButton icon="trash" label="移除自定义译名" disabled={busy} onClick={() => save(editor, true)} />}
          <IconButton icon="close" label="取消编辑" onClick={() => setEditor(undefined)} />
        </div>
      </form>}
      <details className="local-details">
        <IconSummary icon="tools" label="导入、导出与清空">导入、导出与清空</IconSummary>
        <div className="local-rows">
          <ToggleButton pressed={backup} onPressedChange={value => { setBackup(value); changePack(''); setExportPath('') }}>
            完整备份（含专属译名）
          </ToggleButton>
          <PathField label={backup ? '词典备份文件' : '词典包文件'} value={packPath} disabled={busy}
            change={changePack} browseLabel={backup ? '选择并导入备份' : '选择并预览词典包'} browseIcon={backup ? 'import' : 'eye'}
            choosePath={path => { changePack(path); manage(backup ? 'import-backup' : 'preview-pack', path) }}
            extensions={extensions} />
          {packPath.trim() && <div className="button-row">
            <IconButton icon="import" label={backup ? '导入备份' : '导入词典包'} className="primary" disabled={busy}
              onClick={() => manage(backup ? 'import-backup' : 'import-pack')} />
            {!backup && !review && <IconButton icon="eye" label="预览词典包" disabled={busy} onClick={() => manage('preview-pack')} />}
          </div>}
          {review && <Notice error={!review.verified}>{review.preview}</Notice>}
          <PathField label="导出到" value={exportPath} change={setExportPath} disabled={busy}
            choosePath={(path) => { setExportPath(path); manage(exportAction, path) }}
            browseLabel={backup ? '选择位置并导出词典备份' : '选择位置并导出词典包'} browseIcon="export"
            saveName={backup ? '词典备份.json' : '词典包.aeloc'} extensions={extensions} />
          <div className="button-row">
            {exportPath.trim() && <IconButton icon="export" label={backup ? '导出词典备份' : '导出词典包'} disabled={busy}
              onClick={() => manage(exportAction)} />}
            <IconButton icon={clearing ? "close" : "trash"} label={clearing ? '取消清空' : '清空个人词典'} disabled={busy} onClick={() => setClearing(!clearing)} />
            {clearing && <IconButton icon="check" label="确认清空个人词典（保留内置基础参数规则）" disabled={busy} onClick={() => manage('clear')} />}
            <IconButton icon="undo" label="撤销清空" disabled={busy || !undoAvailable} onClick={() => manage('undo')} />
          </div>
        </div>
      </details>
      {status && <Notice>{status}</Notice>}
      <InlineError error={error} />
    </div>
  </LocalCard>
})
