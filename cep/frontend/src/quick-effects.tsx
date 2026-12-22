import { memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { errorText, Icon, IconButton, Notice } from './ui'
import type { Adapter } from './types'
import type { DockItem, DockLayout, WebView, PickerCommand, Preference } from './quick-effects-transport'
import { defaultDock, dockItems, effectPickerPath, isQuickShortcut, loadPreference, storePreference } from './quick-effects-transport'
import { displayEffect, effectGroup, effectCaption, effectSymbol } from './effect-names'
import './quick-effects.css'

type EffectMatch = {
  match?: string; instance?: number; matchName?: string; en: string; zh: string; group: string; detail: string; favorite?: boolean
  category?: 'script' | 'scriptui'; pinYin?: string; initials?: string; path?: string
}
type Script = { id: string; name: string; fileName: string; source: string; category: 'script' | 'scriptui'
  path: string; pinYin: string; initials: string }
type Picker = { results: EffectMatch[]; busy: boolean; error: boolean; status: string; canApply: boolean; applied?: string }
type Request = <T>(command: PickerCommand) => Promise<T>
type Filter = Exclude<DockItem, 'plugins'>
const dockLabels = {
  all: ['全部', 'grid'], effects: ['效果', 'spark'], scripts: ['脚本', 'code'],
  favorites: ['收藏', 'bookmark'], layer: ['当前图层', 'layers'], plugins: ['已选插件', 'plug'],
} as const

function badge(row: EffectMatch) {
  return row.category === 'scriptui' ? '面板脚本' : row.category ? '脚本' : '效果'
}

const pageSize = 60
const emptySearch = { query: '', filter: 'effects' as Filter, selectedPlugins: false, cursor: 0, limit: pageSize }

function initials(value: string) {
  return value.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^a-zA-Z0-9]+/).map(word => word[0]).join('').toLowerCase()
}

function caption(row: EffectMatch) {
  return row.category ? { name: row.zh || row.en, second: row.detail }
    : effectCaption({ match: row.match || row.matchName || '', displayName: row.en }, row)
}

function indexPicker(rows: EffectMatch[], { favorites, recent }: Preference) {
  const rank = new Map<string, number>()
  const add = (id: string) => { if (!rank.has(id)) rank.set(id, rank.size) }
  favorites.forEach(add)
  const pinned = rank.size
  recent.forEach(add)
  return rows.map(row => {
    const priority = rank.get(row.match!) ?? rank.size
    const favorite = priority < pinned
    const group = favorite ? '收藏' : priority < rank.size ? '最近使用' : ''
    const match = row.category ? '' : row.match ?? ''
    const names = [row.en, row.zh, match, row.pinYin, row.initials].map(value => value?.toLowerCase() ?? '')
    // 搜索词按空白拆分，换行能隔开字段，避免把相邻字段拼成一次命中。
    const aliases = row.category ? [] : [caption(row).name, displayEffect(row.en), displayEffect(row.zh || ''), effectGroup(row.detail).label]
    const keys = [...names, initials(row.en), initials(match), row.detail.toLowerCase(), badge(row), ...aliases.map(v => v.toLowerCase())].join('\n')
    return { row: { ...row, favorite, group }, names, keys, priority }
  })
}

function queryIndex(index: ReturnType<typeof indexPicker>, term: string, filter: Filter, selected = false) {
  if (!term) return { items: [], scriptCount: 0 }
  const tokens = term.split(/\s+/)
  const matches = []
  let scriptCount = 0
  for (const { row, names, keys, priority } of index) {
    if ((filter === 'favorites' && !row.favorite) || (filter === 'scripts' && !row.category)) continue
    if (selected && row.category && filter !== 'effects') continue
    if (!tokens.every(token => keys.includes(token))) continue
    if (row.category && filter === 'effects') {
      scriptCount++
      continue
    }
    const weight = names.includes(term) ? 0 : names.some(key => key.startsWith(term)) ? 1 : 2
    matches.push({ row, priority, weight })
  }
  matches.sort((a, b) => a.priority - b.priority || a.weight - b.weight)
  return { items: matches.map(item => item.row), scriptCount }
}

export function searchPicker(rows: EffectMatch[], query: string, filter: Filter, preference: Preference) {
  const term = query.trim().toLowerCase()
  return term ? queryIndex(indexPicker(rows, preference), term, filter).items : []
}

function QuickEffects({ request, close, onResize, initialPreference, savePreference, confirming, focusRequest }: {
  confirming?: boolean
  focusRequest?: number
  request: Request
  close: () => void
  onResize?: (height: number) => void
  initialPreference: Preference
  savePreference: (preference: Preference) => void
}) {
  const [state, setState] = useState<Picker>()
  const [scripts, setScripts] = useState<EffectMatch[]>()
  const [catalog, setCatalog] = useState<EffectMatch[]>()
  const [scriptError, setScriptError] = useState('')
  const [notice, setNotice] = useState('')
  const [running, setRunning] = useState(false)
  const [unconfirmed, setUnconfirmed] = useState(false)
  const [reload, setReload] = useState(0)
  const [search, setSearch] = useState(emptySearch)
  const { query, filter, selectedPlugins, cursor, limit } = search
  const [preference, setPreference] = useState(initialPreference)
  const [editingDock, setEditingDock] = useState(false)
  const dock = preference.dock ?? defaultDock
  const [operation, setOperation] = useState<PickerCommand | null>({ action: 'open' })
  const [error, setError] = useState('')
  const root = useRef<HTMLElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const activeRow = useRef<HTMLLIElement>(null)
  const executing = useRef(false)
  const latest = useRef({ preference, close, request })
  latest.current = { preference, close, request }

  function finish(id: string) {
    const saved = latest.current.preference
    savePreference({ ...saved, recent: [id, ...saved.recent.filter(item => item !== id)].slice(0, 30) })
    latest.current.close()
  }

  function changeQuery(query: string, filter: Filter = 'effects', selectedPlugins = false) {
    setEditingDock(false)
    const scope = query.trim() ? { filter, selectedPlugins } : undefined
    setSearch(query ? { ...emptySearch, query, ...scope } : emptySearch)
    setNotice('')
    if (input.current !== document.activeElement) input.current?.focus()
  }

  // 只有显式唤起才清空上次搜索，窗口重新获得焦点时保留输入。
  useLayoutEffect(() => changeQuery(''), [focusRequest])
  useEffect(() => { activeRow.current?.scrollIntoView({ block: 'nearest' }) }, [cursor, query, filter, selectedPlugins])

  useEffect(() => {
    let canceled = false
    void request<Script[]>({ action: 'scripts' }).then(rows => {
      if (!canceled) setScripts(rows.map(row => ({ match: row.id, zh: row.name, en: row.fileName,
        category: row.category, group: '', detail: row.source, path: row.path, pinYin: row.pinYin, initials: row.initials })))
    }, failure => { if (!canceled) setScriptError(errorText(failure)) })
    return () => { canceled = true }
  }, [reload])

  useEffect(() => {
    if (!operation) return
    setError('')
    executing.current = true
    let timer = 0, canceled = false
    async function execute(command: PickerCommand) {
      let awaitingWrite = false
      try {
        await request(command)
        awaitingWrite = command.action === 'add' || command.action === 'remove'
        while (!canceled) {
          const result = await latest.current.request<Picker>({ action: 'view', layer: true })
          if (canceled) return
          setState(result)
          if (result.applied) return finish(result.applied)
          if (!result.busy) {
            if (!result.error) setUnconfirmed(false)
            break
          }
          await new Promise<void>(resolve => { timer = window.setTimeout(resolve, 150) })
        }
      } catch (failure) {
        if (canceled) return
        if (awaitingWrite || (failure as { outcomeUnknown?: boolean })?.outcomeUnknown) setUnconfirmed(true)
        setError(errorText(failure))
      }
      if (canceled) return
      executing.current = false
      setOperation(null)
    }
    void execute(operation)
    return () => { canceled = true; window.clearTimeout(timer) }
  }, [operation])

  useEffect(() => {
    if (operation || !state || state.error) return
    let canceled = false
    setCatalog(undefined)
    void request<EffectMatch[]>({ action: 'catalog', selected: selectedPlugins }).then(rows => {
      if (!canceled) setCatalog(rows)
    }, failure => { if (!canceled) setError(errorText(failure)) })
    return () => { canceled = true }
  }, [selectedPlugins, operation])

  const scriptBusy = running || confirming || unconfirmed || (!!operation && operation.action !== 'open')
  const busy = scriptBusy || !!operation || !!state?.busy
  const loading = (filter !== 'scripts' && filter !== 'layer' && !catalog && !error && !state?.error) ||
    (filter !== 'effects' && filter !== 'layer' && !selectedPlugins && !scripts && !scriptError)
  const warning = (confirming && '操作结果待确认，请等待 AE 返回。') ||
    (unconfirmed && '操作结果待确认，请核对 AE 后重新读取。') || notice || (filter !== 'scripts' && (error || (state?.error && state.status))) ||
    (filter !== 'effects' && filter !== 'layer' && scriptError)
  const term = query.trim().toLowerCase()
  const index = useMemo(() => indexPicker((catalog ?? []).concat(scripts ?? []), preference), [catalog, scripts, preference])
  const layer = filter === 'layer' ? state?.results : undefined
  const { items, scriptCount } = useMemo(() => {
    if (filter !== 'layer') return queryIndex(index, term, filter, selectedPlugins)
    const items = term ? layer?.filter(row => [row.zh, row.en, row.group, row.matchName, caption(row).name]
      .join(' ').toLowerCase().includes(term)) : []
    return { items: items ?? [], scriptCount: 0 }
  }, [index, term, filter, selectedPlugins, layer])
  const selected = items[Math.min(cursor, items.length - 1)]

  useLayoutEffect(() => {
    const el = root.current
    if (!el || !onResize) return
    let last = 0
    const emitHeight = () => {
      const height = Math.ceil(el.getBoundingClientRect().height)
      if (!height || height === last) return
      last = height
      onResize(height)
    }
    emitHeight()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(emitHeight)
      observer.observe(el)
      return () => observer.disconnect()
    }
    // CEP 9 无 ResizeObserver，列表内容更新和窗口缩放都可能改变浮窗高度。
    const observer = new MutationObserver(emitHeight)
    observer.observe(el, { childList: true, subtree: true, characterData: true })
    window.addEventListener('resize', emitHeight)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', emitHeight)
    }
  }, [])

  function act(result: EffectMatch) {
    if (scriptBusy) return
    if (result.category && result.match) {
      setRunning(true)
      setNotice('')
      void request<{ applied: string }>({ action: 'runScript', id: result.match }).then(
        receipt => finish(receipt.applied), failure => { setNotice(errorText(failure)); setRunning(false); input.current?.focus() })
    } else if (!busy && !executing.current) {
      if (!state?.canApply) {
        setNotice('请先在 AE 中选中至少一个图层')
        input.current?.focus()
        return
      }
      executing.current = true
      setOperation(result.match ? { action: 'add', id: result.match } : { action: 'remove', index: result.instance })
    }
  }

  function keys(event: KeyboardEvent) {
    if (event.target !== input.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (items.length) {
        const next = Math.max(0, Math.min(items.length - 1, cursor + (event.key === 'ArrowDown' ? 1 : -1)))
        if (next !== cursor) setSearch({ ...search, cursor: next, limit: next >= limit ? limit + pageSize : limit })
      }
    } else if (event.key === 'Enter' && !event.repeat && selected?.match) {
      event.preventDefault()
      act(selected)
    }
  }

  function updatePreference(next: Preference) {
    setPreference(next)
    savePreference(next)
  }

  function bookmark(id: string) {
    const { favorites } = preference
    updatePreference({ ...preference, favorites: favorites.includes(id) ? favorites.filter(item => item !== id) : [...favorites, id] })
    input.current?.focus()
  }

  function updateDock(next: DockLayout) {
    updatePreference({ ...preference, dock: next })
    // 收起正在使用的筛选后，避免结果继续受不可见条件限制。
    if ((filter !== 'effects' && !next.visible.includes(filter)) || (selectedPlugins && !next.visible.includes('plugins'))) {
      setSearch({ ...emptySearch, query, filter: next.visible.includes(filter) ? filter : 'effects',
        selectedPlugins: next.visible.includes('plugins') && selectedPlugins })
    }
  }

  function toggleDock() {
    setEditingDock(!editingDock)
    if (editingDock) input.current?.focus()
  }

  function retry() {
    if (executing.current) return
    setState(undefined)
    setCatalog(undefined)
    setScripts(undefined)
    setScriptError('')
    setNotice('')
    setReload(value => value + 1)
    setOperation({ action: 'open' })
    input.current?.focus()
  }

  return <section ref={root} className={term ? 'quick-effects is-expanded' : 'quick-effects is-compact'}
    aria-label="快找效果与脚本" onKeyDown={keys} onMouseDown={event => {
      if (event.button !== 0 || executing.current || confirming) return
      const el = event.target as Element
      if (!el.closest('button, label, input, .quick-effect-input, .quick-effect-results, .quick-effect-error, .quick-dock-settings')) close()
    }}>
    <div className="quick-effect-search-wrap">
      <div className="quick-effect-input">
        {query ? <button type="button" className="quick-lens" aria-label="清空输入" data-tip="清空输入"
          title={onResize ? undefined : '清空输入'} onClick={() => changeQuery('')}><Icon name="search" /></button>
          : <label className="quick-lens" htmlFor="quick-query"><Icon name="search" /></label>}
        <input id="quick-query" ref={input} type="search" maxLength={200} placeholder="搜索效果或脚本…" aria-label="搜索效果或脚本"
          onFocus={() => setEditingDock(false)}
          value={query} onChange={event => changeQuery(event.target.value, filter, selectedPlugins)} />
      </div>
    </div>
    {term && <div className="quick-effect-body" aria-busy={busy || loading}>
      <div className="quick-effect-drawer">
        {warning && <div className="quick-effect-error">
          <Notice error>{warning}</Notice>
          {!confirming && (!notice || unconfirmed) && <IconButton icon="retry" label="重新读取" className="quiet" onClick={retry} />}
        </div>}
        {!warning && (busy || loading) && !items.length && <div className="quick-effect-empty quick-effect-loading"
          role="status" aria-label={filter === 'scripts' ? '正在读取脚本' : '正在读取效果'}><Icon name="search" /></div>}
        {!warning && !busy && !loading && !items.length && <div className="quick-effect-empty">
          {filter === 'favorites' ? '暂无收藏' : filter === 'layer' ? '当前图层暂无效果' :
            scriptCount ? '未找到匹配的效果' : '未找到匹配项'}
        </div>}
        {items.length > 0 && <ul className="quick-effect-results" aria-label="快找结果" aria-busy={busy}
          onScroll={({ currentTarget: el }) => {
            if (limit < items.length && el.scrollHeight - el.scrollTop - el.clientHeight < 100) {
              setSearch({ ...search, limit: limit + pageSize })
            }
          }}>
          {items.slice(0, limit).map(result => <li key={result.match ?? result.instance} data-current={result === selected}
            ref={result === selected ? activeRow : undefined}>
            {result.match ? <button type="button" className="quick-effect-result" disabled={result.category ? scriptBusy : busy}
              title={result.path || result.en} aria-label={(result.category ? '运行 ' : '添加 ') + caption(result).name}
              onClick={() => act(result)}>
              <EffectName result={result} />
            </button> : <div className="quick-effect-result"><EffectName result={result} /></div>}
            {result.match && <IconButton icon="bookmark" label={result.favorite ? '取消收藏' : '收藏'} className="quiet"
              aria-pressed={Boolean(result.favorite)} disabled={running} onClick={() => bookmark(result.match!)} />}
            {result.instance !== undefined && <IconButton icon="trash" label="删除该效果" className="quiet" disabled={!state?.canApply || busy}
              onClick={() => act(result)} />}
          </li>)}
        </ul>}
      </div>
    </div>}

    {term && editingDock && <section className="quick-dock-settings" aria-label="底栏设置">
      <div className="quick-dock-heading">
        <strong>底栏图标</strong>
        <div role="group" aria-label="底栏位置">
          {(['left', 'right'] as const).map(side => <button key={side} type="button" aria-pressed={dock.side === side}
            onClick={() => updateDock({ ...dock, side })}>{side === 'left' ? '靠左' : '靠右'}</button>)}
        </div>
      </div>
      <div className="quick-dock-choices">
        {dockItems.map(id => {
          const [label, icon] = dockLabels[id]
          const visible = dock.visible.includes(id)
          return <button key={id} type="button" aria-pressed={visible} onClick={() => updateDock({
            ...dock, visible: visible ? dock.visible.filter(item => item !== id) : [...dock.visible, id],
          })}>
            <Icon name={icon} />{label}{visible && <Icon name="check" />}
          </button>
        })}
      </div>
    </section>}
    <footer className="quick-effect-dock" role="toolbar" aria-label="效果筛选" data-side={dock.side} hidden={!term}>
      {term && <div className="quick-effect-tabs" role="group" aria-label="搜索范围">
        {dockItems.map(mode => {
          if (mode === 'plugins' || !dock.visible.includes(mode)) return null
          const [label, icon] = dockLabels[mode]
          const tip = mode === 'scripts' && scriptCount ? label + ' · ' + scriptCount : label
          return <button key={mode} type="button" className="quick-dock-icon" aria-pressed={filter === mode}
            aria-label={label} data-tip={tip} data-tip-fast="" title={onResize ? undefined : tip}
            onClick={() => changeQuery(query, mode === filter ? 'effects' : mode)}><Icon name={icon} /></button>
        })}
      </div>}
      {dock.visible.includes('plugins') && <button type="button" className="quick-dock-icon quick-plugin-filter"
        aria-label="仅显示已选插件" data-tip="仅显示已选插件" data-tip-fast="" title={onResize ? undefined : '仅显示已选插件'}
        aria-pressed={selectedPlugins} disabled={filter === 'layer' || filter === 'scripts'}
        onClick={() => changeQuery(query, filter, !selectedPlugins)}><Icon name="plug" /></button>}
      <button type="button" className="quick-dock-icon quick-settings" aria-label="底栏设置" aria-expanded={editingDock}
        data-tip="底栏设置" data-tip-fast="" title={onResize ? undefined : '底栏设置'} onClick={toggleDock}>
        <Icon name="settings" />
      </button>
    </footer>
  </section>
}

const EffectName = memo(function EffectName({ result }: { result: EffectMatch }) {
  const { name, second } = caption(result)
  const group = result.category ? badge(result) : result.detail && effectGroup(result.detail).label
  const symbol = result.category ? 'code' : effectSymbol(result.detail + ' ' + name)
  return <>
    <span className="effect-glyph" data-symbol={symbol}><Icon name={symbol} /></span>
    <strong className="quick-effect-title">
      {name}
      {(second || result.group) && <small>{[second, result.group].filter(Boolean).join(' · ')}</small>}
    </strong>
    {group && <span className="quick-effect-kind">{group}</span>}
  </>
})

export function NativeQuickEffectWindow({ view }: { view: WebView }) {
  const [session, setSession] = useState<{ id: number; preference: Preference; focusRequest: number; request: Request }>()
  const [confirming, setConfirming] = useState(false)

  useEffect(() => {
    let active = 0, nonce = 0, writing = '', composing = false
    const pending = new Map<string, (error?: Error, result?: unknown) => void>()
    function reset() {
      active = -Math.abs(active)
      composing = false
      for (const finish of pending.values()) finish(new Error('快速找效果已关闭。'))
    }

    function request<T>(session: number, command: PickerCommand) {
      return new Promise<T>((resolve, reject) => {
        if (session !== active) return reject(new Error('快找已关闭。'))
        const id = String(++nonce)
        if (['add', 'remove', 'runScript'].includes(command.action)) {
          if (writing) return reject(new Error('上一次操作结果待确认。'))
          writing = id
        }
        const deadline = Date.now() + 12000
        const timer = window.setTimeout(() => {
          if (writing !== id) return finish(new Error('快找请求超时，请检查 AE 是否正在等待操作。'))
          // 只有父进程能区分排队中的操作与已提交 AE 的操作，写请求必须等回执。
          setConfirming(true)
          view.postMessage({ type: 'cancel', session, id })
        }, 12000)
        function finish(error?: Error, result?: unknown) {
          window.clearTimeout(timer)
          pending.delete(id)
          if (writing === id) {
            writing = ''
            setConfirming(false)
          }
          if (error) reject(error)
          else resolve(result as T)
        }
        pending.set(id, finish)
        view.postMessage({ type: 'request', session, id, command, deadline })
      })
    }
    function receive(event: Event) {
      const data = (event as MessageEvent).data
      if (!Number.isSafeInteger(data?.session) || data.session <= 0) return
      const { type, session, id, theme, colorMode } = data
      if (type === 'open') {
        if (session <= Math.abs(active)) return
        reset()
        active = session
        const { dataset } = document.documentElement
        if (data.panelStyle === 'plain') dataset.panelStyle = 'plain'
        else delete dataset.panelStyle
        dataset.plainTone = data.plainTone === 'silver' || data.plainTone === 'rose' ? data.plainTone : 'apricot'
        if (typeof theme === 'string') {
          if (theme && theme !== 'violet') dataset.theme = theme
          else delete dataset.theme
        }
        if (colorMode === 'dark' || colorMode === 'light') dataset.colorMode = colorMode
        return setSession({ id: session, preference: data.preference, focusRequest: 0, request: command => request(session, command) })
      }
      if (session !== active) return
      if (type === 'focus') {
        setSession(current => current && { ...current, focusRequest: current.focusRequest + 1 })
      } else if (type === 'close') {
        reset()
        setSession(undefined)
      } else if (type === 'reply') {
        const error = data.error && Object.assign(new Error(data.error), { outcomeUnknown: data.outcomeUnknown })
        pending.get(id)?.(error, data.result)
      }
    }
    function composition(event: CompositionEvent) {
      if (active <= 0) return
      composing = event.type === 'compositionstart'
      view.postMessage({ type: 'composition', session: active, composing })
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (active <= 0 || event.key !== 'Escape' || composing || event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      view.postMessage({ type: 'close', session: active })
    }
    view.addEventListener('message', receive)
    window.addEventListener('compositionstart', composition, true)
    window.addEventListener('compositionend', composition, true)
    window.addEventListener('keydown', escape, true)
    view.postMessage({ type: 'ready', session: 0 })
    return () => {
      view.removeEventListener('message', receive)
      window.removeEventListener('compositionstart', composition, true)
      window.removeEventListener('compositionend', composition, true)
      window.removeEventListener('keydown', escape, true)
      reset()
    }
  }, [view])
  return session && <QuickEffects key={session.id} request={session.request} initialPreference={session.preference} confirming={confirming}
    focusRequest={session.focusRequest}
    onResize={height => view.postMessage({ type: 'resize', height, session: session.id })}
    savePreference={preference => view.postMessage({ type: 'preference', preference, session: session.id })}
    close={() => view.postMessage({ type: 'close', session: session.id })} />
}

export function QuickEffectPreview({ adapter, summonRef }: { adapter: Adapter; summonRef?: React.Ref<() => void> }) {
  const [preference, setPreference] = useState<Preference>()
  const dialog = useRef<HTMLDialogElement>(null)
  // 对话框的 close 事件可能晚于下一次唤起，关闭时立即清空会话。
  function close() {
    if (!dialog.current?.open) return
    dialog.current.close()
    setPreference(undefined)
    void adapter.request(effectPickerPath, 'POST', { action: 'dismiss' })
      .catch(error => console.warn('Cannot dismiss AeLocalizer quick effects', error))
  }
  function toggle() {
    if (dialog.current?.open) return close()
    dialog.current?.showModal()
    setPreference(loadPreference())
  }
  useImperativeHandle(summonRef, () => toggle, [adapter])
  useEffect(() => {
    function summon(event: globalThis.KeyboardEvent) {
      if (!isQuickShortcut(event)) return
      event.preventDefault()
      toggle()
    }
    window.addEventListener('keydown', summon)
    return () => window.removeEventListener('keydown', summon)
  }, [adapter])
  return <dialog ref={dialog} className="quick-effect-preview" aria-label="快捷效果搜索"
    onCancel={event => { event.preventDefault(); close() }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }}
    onMouseDown={event => { if (event.target === dialog.current) close() }}>
    {preference && <QuickEffects request={async <T,>(command: PickerCommand) => {
      if (command.action === 'scripts') return [] as T
      if (command.action === 'catalog') {
        const view = await adapter.request<Picker>(effectPickerPath, 'POST', { ...command, action: 'view' })
        return view.results as T
      }
      return adapter.request<T>(effectPickerPath, 'POST', command)
    }}
      initialPreference={preference} savePreference={storePreference} close={close} />}
  </dialog>
}
