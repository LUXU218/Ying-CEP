import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type PointerEvent, type ReactNode } from 'react'
import type { Adapter, FloatingPlayerSession, LocalFloatAction, TutorialAuthState } from './types'
import { capturePointer, errorText, Icon, IconButton, IconTab, Notice, Tip, type IconName } from './ui'
import './tutorials.css'

export interface LessonNote { id: string; time: number; text: string; createdAt: string }

export interface Lesson {
  id: string
  title: string
  topic?: string
  url: string
  vendor: 'bilibili' | 'douyin' | 'local'
  author?: string
  playCount?: number
  curated?: boolean
  favorite?: boolean
  progress: number
  duration?: number
  notes?: LessonNote[]
  lastOpenedAt?: string
  watchUrl?: string
  playerUrl?: string
  cover?: string
  localPath?: string
  previewPath?: string
  libraryAssetId?: string
}

type Platform = Exclude<Lesson['vendor'], 'local'>
type DiscoverItem = Omit<Lesson, 'vendor' | 'progress'> & { vendor: Platform; progress?: number }
type AddedLesson = { items: Lesson[]; selectedId: string }

interface DiscoverResponse {
  accountKey?: string
  items: DiscoverItem[]
  source?: 'live' | 'curated' | 'personal' | 'recommended' | 'popular' | 'douyin'
  hasMore?: boolean
  notice?: string
}

type TutorialPlayback = { status: 'available'; playerUrl: string } | { status: 'not_public' | 'unavailable' }
type FloatBox = { x: number; y: number; width: number; height: number }
const resizeDirections = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const
type ResizeDir = typeof resizeDirections[number]

const biliLogin = 'https://passport.bilibili.com/login'

const topicIcons = new Map<string, IconName>([
  ['基础', 'layers'], ['入门基础', 'layers'], ['合成与跟踪', 'crosshair'], ['抠图跟踪', 'crosshair'],
  ['关键帧', 'curve'], ['曲线缓动', 'curve'], ['时间重映射', 'clock'], ['转场特效', 'spark'],
  ['文字动效', 'text'], ['表达式', 'code'],
])
const tutorialModes = [['curated', '片单', 'folder'], ['favorite', '收藏', 'bookmark'], ['recent', '继续观看', 'clock']] as const
const vendorName = (vendor: Lesson['vendor']) => vendor === 'local' ? '本地' : vendor === 'bilibili' ? 'B 站' : '抖音'

function formatPlayCount(count?: number) {
  if (!count || !Number.isFinite(count) || count <= 0) return ''
  if (count >= 100_000_000) return `${(count / 100_000_000).toFixed(1)}亿播放`
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)}万播放`
  return `${Math.round(count)}次播放`
}

function formatProgress(seconds: number) {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0')
  const s = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`
}

function artwork(name: string, start: string, end: string, drawing: ReactNode, line?: ReactNode) {
  const background = 'ta-' + name + '-bg'
  return <svg className="tutorial-art" viewBox="0 0 320 180" aria-hidden="true">
    <defs>
      <linearGradient id={background} x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stopColor={start} /><stop offset="100%" stopColor={end} />
      </linearGradient>
      {line}
    </defs>
    <rect width="320" height="180" fill={`url(#${background})`} />
    {drawing}
  </svg>
}

function tutorialArtwork(vendor: Lesson['vendor'], topic = '') {
  if (/关键帧|曲线/.test(topic)) return artwork('kf', '#35251a', '#17121c', <>
    <path d="M40 30v120M100 30v120M160 30v120M220 30v120M280 30v120M40 45h240M40 90h240M40 135h240"
      stroke="#ffffff" strokeOpacity="0.06" strokeWidth="1" />
    <path d="M52 138 C122 138 148 42 268 42 L268 138 Z" fill="#f3b668" fillOpacity="0.14" />
    <path d="M52 138 L122 138 M268 42 L198 42" stroke="#f3b668" strokeOpacity="0.55" strokeWidth="1.5" strokeDasharray="3 3" />
    <path d="M52 138 C122 138 148 42 268 42" fill="none" stroke="#f3b668" strokeOpacity="0.28" strokeWidth="9" strokeLinecap="round" />
    <path d="M52 138 C122 138 148 42 268 42" fill="none" stroke="url(#ta-kf-line)" strokeWidth="3" strokeLinecap="round" />
    <circle cx="122" cy="138" r="5" fill="#18141d" stroke="#fde6c4" strokeWidth="2.2" />
    <circle cx="198" cy="42" r="5" fill="#18141d" stroke="#fde6c4" strokeWidth="2.2" />
    <polygon points="52,131 59,138 52,145 45,138" fill="#fde6c4" />
    <polygon points="268,35 275,42 268,49 261,42" fill="#fde6c4" />
  </>, <linearGradient id="ta-kf-line" x1="0" y1="1" x2="1" y2="0">
    <stop offset="0%" stopColor="#f3b668" /><stop offset="100%" stopColor="#fde6c4" />
  </linearGradient>)
  if (/合成|跟踪|抠图/.test(topic)) return artwork('tr', '#2a1f45', '#12111d', <>
    <circle cx="160" cy="90" r="64" fill="#9b7df7" fillOpacity="0.10" />
    <polygon points="88,48 232,36 244,132 76,144" fill="#cbb8ff" fillOpacity="0.06" stroke="#cbb8ff" strokeOpacity="0.45" strokeWidth="1.5" />
    <path d="M160 28v24M160 128v24M98 90h24M198 90h24" stroke="#dfd4ff" strokeOpacity="0.7" strokeWidth="1.6" strokeLinecap="round" />
    <circle cx="160" cy="90" r="24" fill="none" stroke="#cbb8ff" strokeWidth="1.6" strokeDasharray="4 4" />
    <circle cx="160" cy="90" r="4" fill="#ffffff" />
    <rect x="84" y="44" width="8" height="8" rx="1.5" fill="#cbb8ff" />
    <rect x="228" y="32" width="8" height="8" rx="1.5" fill="#cbb8ff" />
    <rect x="240" y="128" width="8" height="8" rx="1.5" fill="#cbb8ff" />
    <rect x="72" y="140" width="8" height="8" rx="1.5" fill="#cbb8ff" />
  </>)
  if (/时间|转场/.test(topic)) return artwork('tm', '#14323c', '#10131c', <>
    <rect x="28" y="42" width="264" height="72" rx="8" fill="#0b141a" stroke="#7fe4f2" strokeOpacity="0.24" strokeWidth="1.2" />
    <rect x="40" y="54" width="46" height="48" rx="4" fill="#215362" fillOpacity="0.75" />
    <rect x="94" y="54" width="46" height="48" rx="4" fill="#2a6b7d" fillOpacity="0.75" />
    <rect x="148" y="54" width="46" height="48" rx="4" fill="#358699" fillOpacity="0.85" />
    <rect x="202" y="54" width="78" height="48" rx="4" fill="#1b3f4c" fillOpacity="0.6" />
    <path d="M36 140 Q105 140 156 122 T284 140" fill="none" stroke="#8ff0ff" strokeWidth="2.4" strokeLinecap="round" />
    <line x1="170" y1="30" x2="170" y2="152" stroke="#ffffff" strokeWidth="1.6" strokeOpacity="0.85" />
    <polygon points="164,30 176,30 170,39" fill="#8ff0ff" />
  </>)
  return artwork('base', vendor === 'douyin' ? '#2c1c36' : '#1b2644', '#11121c', <>
    <circle cx="256" cy="40" r="64" fill="#8eaaff" fillOpacity="0.10" />
    <rect x="34" y="34" width="164" height="72" rx="8" fill="#ffffff" fillOpacity="0.05" stroke="#b9caff" strokeOpacity="0.28" strokeWidth="1.2" />
    <rect x="210" y="34" width="76" height="72" rx="8" fill="#ffffff" fillOpacity="0.04" stroke="#b9caff" strokeOpacity="0.16" strokeWidth="1.2" />
    <rect x="34" y="118" width="252" height="12" rx="4" fill="#6f8df7" fillOpacity="0.34" />
    <rect x="74" y="136" width="176" height="12" rx="4" fill="#b49dff" fillOpacity="0.36" />
    <line x1="126" y1="112" x2="126" y2="154" stroke="#e2dcff" strokeWidth="1.6" />
    <polygon points="126,118 131,124 126,130 121,124" fill="#ffffff" />
  </>)
}

function TutorialCover({ vendor, topic, cover, large }: Pick<Lesson, 'vendor' | 'topic' | 'cover'> & { large: boolean }) {
  const fallback = useMemo(() => large ? tutorialArtwork(vendor, topic) :
    <Icon name={topicIcons.get(topic ?? '') ?? (vendor === 'local' ? 'film' : vendor)} />, [large, vendor, topic])
  return <span className={'tutorial-cover' + (large ? ' is-large' : '')} data-topic={topic} aria-hidden="true">
    {fallback}
    {cover && <img key={cover} src={cover} alt="" draggable={false} referrerPolicy="no-referrer"
      loading="lazy" decoding="async" onError={event => { event.currentTarget.hidden = true }} />}
  </span>
}

const submit = (action: () => void) => (event: FormEvent) => { event.preventDefault(); action() }

function droppedLink(event: DragEvent) {
  event.preventDefault()
  return event.dataTransfer.getData('text/uri-list').split(/\r?\n/).find(line => line && !line.startsWith('#')) ||
    event.dataTransfer.getData('text/plain')
}

function acceptLink(event: DragEvent) {
  if (!Array.from(event.dataTransfer.types).some(type => type === 'text/uri-list' || type === 'text/plain')) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'link'
}

function dragLink(event: DragEvent<HTMLElement>, link: string) {
  if (!link) return
  event.dataTransfer.setData('text/uri-list', link)
  event.dataTransfer.setData('text/plain', link)
  event.dataTransfer.effectAllowed = 'link'
  const { width, height } = event.currentTarget.getBoundingClientRect()
  event.dataTransfer.setDragImage(event.currentTarget, Math.min(width / 2, 36), Math.min(height / 2, 24))
}

function openOriginal(adapter: Adapter, lesson: Pick<Lesson, 'url' | 'watchUrl' | 'vendor'>) {
  if (lesson.vendor !== 'bilibili') return
  try {
    const url = new URL(lesson.watchUrl || lesson.url)
    if (url.protocol === 'https:' && /^(?:(?:www\.|m\.)?bilibili\.com|b23\.tv)$/.test(url.hostname)) {
      adapter.openExternal(url.href)
    }
  } catch (error) { console.warn('Cannot open the original lesson link', error instanceof Error ? error.name : 'unknown') }
}

const canPlayInPanel = (item: Lesson | DiscoverItem) => Boolean(item.localPath || item.playerUrl || item.vendor === 'douyin')

function TutorialCard({ item, view, favorite, disabled, onPlay, onFavorite, onOpen, onRemove }: {
  item: Lesson | DiscoverItem; view: 'feed' | 'grid' | 'list'; favorite: boolean; disabled?: boolean
  onPlay(): void; onFavorite(): void; onOpen(): void; onRemove?(): void
}) {
  const { vendor, title, topic, cover, duration } = item
  const feed = view === 'feed'
  const large = view !== 'list'
  const progress = feed ? 0 : item.progress ?? 0
  const playLabel = feed ? (vendor === 'douyin' ? '面板播放' : '浮窗播放') : item.playerUrl && progress > 0 ? '继续播放' : '播放'
  const favoriteLabel = feed ? (favorite ? '已收藏' : '收藏视频') : favorite ? '取消收藏' : '收藏'
  const source = feed ? [vendorName(vendor), item.author || topic, formatPlayCount(item.playCount)].filter(Boolean).join(' · ')
    : <>{vendorName(vendor)}{topic ? ' · ' + topic : ''}{large && item.notes?.length ? ` · ${item.notes.length} 条笔记` : ''}</>
  const image = <TutorialCover vendor={vendor} topic={topic} cover={cover} large={large} />
  const info = <div className="tutorial-card-info">
    <Tip label={title}><h2>{title}</h2></Tip>
    <span className="tutorial-source">{source}</span>
  </div>
  const actions = <>
    <IconButton icon="bookmark" label={favoriteLabel} className={favorite ? '' : 'quiet'}
      aria-pressed={favorite} disabled={disabled} onClick={onFavorite} />
    {vendor === 'bilibili' && <IconButton icon="open" label="在原站打开" className="quiet" disabled={disabled} onClick={onOpen} />}
    {onRemove && <IconButton icon="trash" label="移除" className="quiet" disabled={disabled} onClick={onRemove} />}
  </>
  const hasDuration = duration && duration > 0
  const time = large && hasDuration ? formatProgress(duration) : ''
  return <li className={'tutorial-card' + (large ? ' is-visual' : '')} draggable
    onDragStart={event => dragLink(event, feed ? item.url : item.watchUrl || item.url)}>
    {large ? <>
      <button type="button" className="tutorial-visual-stage" disabled={disabled}
        aria-label={`${playLabel} ${title}`} onClick={onPlay}>
        {image}
        <span className="tutorial-cover-scrim" aria-hidden="true" />
        <span className="tutorial-badges" aria-hidden="true">
          <span className={'tutorial-vendor-pill is-' + vendor}>{vendorName(vendor)}</span>
          {topic && <span className="tutorial-topic-pill">{topic}</span>}
        </span>
        <span className="tutorial-play-badge" aria-hidden="true"><Icon name="play" /></span>
        {(progress > 0 || hasDuration) && <span className="tutorial-progress-pill time" aria-hidden="true">
          {progress > 0 ? (time ? `${formatProgress(progress)} / ${time}` : `续播 ${formatProgress(progress)}`) : time}
        </span>}
        {progress > 0 && <span className="tutorial-progress-bar" aria-hidden="true">
          <span style={{ width: Math.min(100, hasDuration
            ? Math.max(4, Math.round(progress / duration * 100)) : Math.max(12, Math.round(progress % 300 / 3))) + '%' }} />
        </span>}
      </button>
      <div className="tutorial-card-foot">
        {info}
        <div className="tutorial-card-actions">{actions}</div>
      </div>
    </> : <>
      {image}{info}
      {canPlayInPanel(item) && <IconButton icon="play" label={playLabel} className="tutorial-play" disabled={disabled} onClick={onPlay} />}
      {actions}
    </>}
  </li>
}

const postLesson = (adapter: Adapter, id: string, changes: object) =>
  adapter.request<Lesson[]>('/tutorials/update', 'POST', { id, ...changes })

async function addLesson(adapter: Adapter, url: string, details?: object) {
  const { items, selectedId } = await adapter.request<AddedLesson>('/tutorials/add', 'POST', { url, ...details })
  return { items, selected: items.find(item => item.id === selectedId) }
}

async function watch(adapter: Adapter, open: (lesson: Lesson) => void, item: Lesson, inPanel = canPlayInPanel(item)) {
  if (!inPanel) openOriginal(adapter, item)
  const items = await postLesson(adapter, item.id, { opened: true })
  if (inPanel) open(items.find(row => row.id === item.id) ?? item)
  return items
}

const importToComp = (adapter: Adapter, paths: string[]) =>
  adapter.host<{ addedToComp?: number }>('importFiles', { paths, addToComp: true })

function DouyinPanel({ adapter, suspended, exit, retry }: {
  adapter: Adapter; suspended: boolean; exit(): void; retry(): void
}) {
  const slot = useRef<HTMLDivElement>(null)
  const browser = useRef<ReturnType<NonNullable<Adapter['openTutorialBrowser']>>>(null)
  const refresh = useRef<() => void>()
  const paused = useRef(suspended)
  const [issue, setIssue] = useState('')
  const [ready, setReady] = useState(false)
  const [loginZoom, setLoginZoom] = useState(false)
  const [nav, setNav] = useState({ back: false, forward: false, zoom: 0 })
  useLayoutEffect(() => {
    paused.current = suspended
    refresh.current?.()
  }, [suspended])

  useLayoutEffect(() => {
    const element = slot.current!
    const scroll = element.closest('.workspace-scroll')
    if (scroll) scroll.scrollTop = 0
    const panel = adapter.extensionId === 'com.aelocalizer.cep.tutorials' ? 'tutorials' : 'main'
    const oldFocus = element.parentElement?.querySelector('button')
    let previous = ''
    let active = true
    function stop(message: string) {
      browser.current?.close()
      browser.current = null
      setIssue(message)
      setReady(false)
    }
    function position() {
      const session = browser.current
      if (!session) return
      const area = scroll?.getBoundingClientRect()
      const bottom = Math.min(window.innerHeight, area?.bottom ?? window.innerHeight)
      let rect = element.getBoundingClientRect()
      const height = Math.max(80, Math.floor(bottom - rect.top - (scroll?.scrollTop ?? 0) - 16)) + 'px'
      if (element.style.height !== height) {
        element.style.height = height
        rect = element.getBoundingClientRect()
      }
      const left = Math.max(0, rect.left, area?.left ?? 0)
      const top = Math.max(0, rect.top, area?.top ?? 0)
      const right = Math.min(window.innerWidth, rect.right, area?.right ?? window.innerWidth)
      const base = Math.min(rect.bottom, bottom)
      const hidden = paused.current || document.hidden || right - left < 32 || base - top < 48
      const cmd = hidden ? 'hide' : ['rect', rect.left, rect.top, rect.right, rect.bottom,
        left, top, right, base, window.innerWidth, window.innerHeight, window.devicePixelRatio,
        window.screenX, window.screenY, -1, -1, -1, -1, panel].join('\t')
      if (cmd !== previous) session.send(cmd)
      previous = cmd
    }
    try {
      browser.current = adapter.openTutorialBrowser?.(event => {
        if (!active) return
        if (event.type === 'error') stop(event.message)
        if (event.type === 'ready') setReady(true)
        if (event.type === 'state') {
          const { canGoBack: back, canGoForward: forward } = event
          const zoom = Math.round((event.zoom ?? 1) * 100)
          setNav(old => old.back === back && old.forward === forward && old.zoom === zoom ? old : { back, forward, zoom })
        }
        if (event.type === 'focus') oldFocus?.focus()
      }) ?? null
      if (!browser.current) {
        setIssue('请在 Windows 版 AE 的映面板中打开抖音。')
        return
      }
      browser.current.send('open\tdouyin')
      position()
    } catch (err) {
      stop(errorText(err))
      return
    }
    refresh.current = position
    let frame = 0
    function schedulePosition() {
      if (!frame) frame = window.requestAnimationFrame(() => { frame = 0; position() })
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedulePosition) : undefined
    for (const target of [element, scroll, element.previousElementSibling]) if (target) observer?.observe(target)
    document.addEventListener('scroll', schedulePosition, true)
    document.addEventListener('visibilitychange', position)
    window.addEventListener('resize', schedulePosition)
    return () => {
      active = false
      refresh.current = undefined
      window.cancelAnimationFrame(frame)
      observer?.disconnect()
      document.removeEventListener('scroll', schedulePosition, true)
      document.removeEventListener('visibilitychange', position)
      window.removeEventListener('resize', schedulePosition)
      browser.current?.close()
      browser.current = null
    }
  }, [adapter])

  const command = (cmd: string) => {
    if (cmd.startsWith('zoom-')) setLoginZoom(cmd === 'zoom-login')
    browser.current?.send(cmd)
  }
  return <section className="douyin-site" aria-label="抖音网页版">
    <div className="douyin-controls">
      <div className="douyin-navigation">
        <button type="button" className="quiet douyin-return" onClick={exit}>返回</button>
        <IconButton icon="left" className="quiet" label="上一页" disabled={!nav.back} onClick={() => command('back')} />
        <IconButton icon="right" className="quiet" label="下一页" disabled={!nav.forward} onClick={() => command('forward')} />
        <IconButton icon="refresh" className="quiet" label="刷新抖音" disabled={!ready} onClick={() => command('reload')} />
      </div>
      <div className="douyin-scale">
        <button type="button" className="quiet douyin-login-zoom" disabled={!ready} aria-pressed={loginZoom}
          onClick={() => command(loginZoom ? 'zoom-reset' : 'zoom-login')}>{loginZoom ? '适宽' : '放大扫码'}</button>
        <IconButton icon="remove" className="quiet" label="缩小" disabled={!ready || nav.zoom <= 25} onClick={() => command('zoom-out')} />
        <button type="button" className="quiet douyin-percent" title="适合面板宽度" disabled={!ready}
          onClick={() => command('zoom-reset')}>{nav.zoom ? nav.zoom + '%' : '适宽'}</button>
        <IconButton icon="add" className="quiet" label="放大" disabled={!ready || nav.zoom >= 150} onClick={() => command('zoom-in')} />
      </div>
    </div>
    <div className="douyin-viewport" ref={slot} tabIndex={ready ? 0 : -1}
      onFocus={() => command('focus')} aria-label="抖音官网">
      {issue ? <div role="alert">{issue}<button type="button" onClick={retry}>重试</button></div>
        : !ready && <span role="status">正在打开抖音…</span>}
    </div>
  </section>
}

function PlatformFeed({ adapter, platform, savedIds, auth, onLogin, onToggleAccount, onDiscover, suspended }: {
  suspended: boolean; adapter: Adapter; platform: Platform; savedIds: Set<string>; auth?: TutorialAuthState
  onLogin(address?: string): void; onToggleAccount(): void
  onDiscover(item: DiscoverItem, bookmark?: boolean): Promise<boolean>
}) {
  const [site, setSite] = useState(0)
  const openSite = () => setSite(n => n + 1)
  const [queryInput, setQueryInput] = useState('')
  const [activeQuery, setActiveQuery] = useState('')
  const [feed, setFeed] = useState<DiscoverResponse & { page: number }>({ items: [], page: 1 })
  const { items, hasMore, page, source, notice, accountKey } = feed
  const [loading, setLoading] = useState<'first' | 'more'>()
  const [error, setError] = useState('')
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteUrl, setPasteUrl] = useState('')
  const requestSeq = useRef(0)
  const refresh = useRef(0)
  const douyin = platform === 'douyin'
  const signedIn = auth?.bilibili
  const previousAccount = useRef(auth)

  async function fetchFeed(query = '', targetPage = 1) {
    const initialAuth = previousAccount.current
    const seq = ++requestSeq.current
    const append = targetPage > 1
    setLoading(append ? 'more' : 'first')
    setError('')
    if (!append) setFeed({ items: [], page: 1 })
    try {
      const res = await adapter.request<DiscoverResponse>('/tutorials/discover', 'POST', {
        platform, query, page: targetPage, refresh: refresh.current, ...(douyin ? { catalog: true } : {}),
      })
      if (seq !== requestSeq.current) return
      if (!douyin && !query) {
        if (append && accountKey !== res.accountKey) return resetFeed()
        const current = previousAccount.current
        if (res.source === 'personal' && current && (!current.bilibili ||
            (current.accountKey && current.accountKey !== res.accountKey))) {
          // 首次登录状态可能晚于首个推荐请求到达。
          if (!initialAuth) return void fetchFeed()
          throw new Error('B 站登录状态已变化，请刷新推荐。')
        }
      }
      if (append && source !== res.source) {
        setError('视频来源已变化，请重新搜索或刷新推荐。')
        setFeed(current => ({ ...current, hasMore: false }))
        return
      }
      const seen = append && new Set(items.map(row => row.id))
      setFeed({
        ...res, page: targetPage, notice: douyin && !res.items.length ? '' : res.notice,
        items: seen ? [...items, ...res.items.filter(row => !seen.has(row.id))] : res.items,
      })
    } catch (failure) {
      if (seq === requestSeq.current) setError(errorText(failure))
    } finally {
      if (seq === requestSeq.current) setLoading(undefined)
    }
  }

  useEffect(() => {
    void fetchFeed()
    return () => { ++requestSeq.current }
  }, [adapter, platform])

  useLayoutEffect(() => {
    const previous = previousAccount.current
    previousAccount.current = auth
    if (douyin || activeQuery || !auth || previous === auth) return
    // 旧适配器先清空资料再补昵称，同名或尚无昵称的会话也要废弃旧分页。
    const resetProfile = !auth.accountKey && auth.accountEpoch == null && signedIn &&
      (!auth.bilibiliUser || (previous?.bilibiliUser && previous.bilibiliUser.name !== auth.bilibiliUser.name))
    const changed = previous
      ? previous.bilibili !== signedIn || previous.accountKey !== auth.accountKey ||
        previous.accountEpoch !== auth.accountEpoch || resetProfile
      : accountKey && (auth.accountKey ? accountKey !== auth.accountKey : (accountKey !== 'guest') !== signedIn)
    if (changed) resetFeed()
  }, [auth])

  function resetFeed() {
    refresh.current = 0
    void fetchFeed()
  }

  async function playLink(link: string) {
    if (!link || !await onDiscover({ id: link, url: link, title: '', vendor: platform })) return
    if (pasteOpen) {
      setPasteOpen(false)
      setPasteUrl('')
    }
    if (queryInput.trim() === link) setQueryInput(activeQuery)
  }

  function submitSearch(nextQuery: string) {
    const clean = nextQuery.trim()
    if (/https?:\/\//i.test(clean)) return void playLink(clean)
    if (Array.from(clean).length > 80) return setError('搜索关键词最多 80 字。')
    if (!clean && !douyin) refresh.current += page
    setQueryInput(clean)
    setActiveQuery(clean)
    void fetchFeed(clean)
  }

  const cards = useMemo(() => items.map(item => <TutorialCard key={item.id} item={item} view="feed"
    favorite={savedIds.has(item.id)} onPlay={() => void onDiscover(item)} onFavorite={() => void onDiscover(item, true)}
    onOpen={() => openOriginal(adapter, item)} />), [items, savedIds, adapter, onDiscover])

  const action = /https?:\/\//i.test(queryInput) ? '播放' : queryInput.trim() ? '搜索' :
    douyin ? '精选' : activeQuery ? '推荐' : '换一换'
  if (douyin && site) return <DouyinPanel key={site} adapter={adapter} suspended={suspended} exit={() => setSite(0)} retry={openSite} />
  return <section className="tutorial-feed" aria-label={`${vendorName(platform)}视频`}>
    <div className="tutorial-sticky">
      <form className="tutorial-feed-search" onSubmit={submit(() => submitSearch(queryInput))}>
        <label className="tutorial-feed-input">
          <Icon name="search" />
          <input type="search" maxLength={4096}
            aria-label={`搜索${vendorName(platform)}或粘贴视频链接`}
            placeholder={douyin ? '筛选片单或粘贴抖音链接' : '搜索或粘贴链接'}
            value={queryInput} onChange={event => setQueryInput(event.target.value)} />
          {(queryInput || activeQuery) && <button type="button" className="tutorial-feed-clear" aria-label="返回推荐"
            onClick={() => submitSearch('')}><Icon name="close" /></button>}
        </label>
        <IconButton type="submit" icon={action === '播放' ? 'play' : action === '换一换' ? 'retry' : 'search'}
          className="primary" label={action} disabled={loading === 'first' && action !== '播放'}>{action}</IconButton>
        <IconButton icon="link" className={pasteOpen ? '' : 'quiet'} label="粘贴视频链接"
          aria-expanded={pasteOpen} onClick={() => setPasteOpen(!pasteOpen)} />
        {!douyin && <IconButton icon="open" className="quiet" label="在系统浏览器打开B 站"
          onClick={() => adapter.openExternal('https://www.bilibili.com/')} />}
      </form>
      {pasteOpen && <form className="tutorial-feed-paste" onSubmit={submit(() => playLink(pasteUrl.trim()))}>
        <input autoFocus aria-label="粘贴视频链接" placeholder="B 站 / 抖音视频链接" maxLength={4096}
          value={pasteUrl} onChange={event => setPasteUrl(event.target.value)} />
        <IconButton type="submit" icon="play" className="primary" label="播放该链接" disabled={!pasteUrl.trim()}>播放</IconButton>
      </form>}
    </div>

    {douyin ? <button type="button" className="douyin-launch" onClick={openSite}>
      <Icon name="douyin" />刷抖音<span>登录 / 私信</span><Icon name="right" />
    </button> : <div className="tutorial-auth-banner">
      <button type="button" className={'tutorial-auth-pill' + (signedIn ? ' is-logged-in' : '')}
        onClick={onToggleAccount}>
        {signedIn && auth.bilibiliUser?.avatar
          ? <img className="tutorial-auth-avatar" src={auth.bilibiliUser.avatar} alt="" referrerPolicy="no-referrer" />
          : <Icon name="user" />}
        <span className="ellipsis">{signedIn ? auth.bilibiliUser?.name || 'B 站已登录' : '登录 B 站'}</span>
      </button>
      <button type="button" className="quiet" onClick={() => onLogin('https://message.bilibili.com/#/whisper')}>私信</button>
      <span className="tutorial-feed-source">{activeQuery ? '搜索结果' : source === 'personal' ? '个人推荐' : source === 'popular' ? '热门' :
        source === 'curated' ? '本地精选' : '推荐'}</span>
    </div>}
    {notice && <p className="tutorial-feed-note">{notice}</p>}

    {error && <Notice error>{error}</Notice>}

    {loading === 'first' ? <div className="tutorial-feed-loading">
      <Notice>正在获取{vendorName(platform)}视频…</Notice>
    </div> : items.length > 0 ? <>
      <ul className="tutorial-feed-list" aria-label={`${vendorName(platform)}视频列表`}>
        {cards}
      </ul>
      {hasMore && <button type="button" className="tutorial-feed-more" disabled={loading === 'more'}
        onClick={() => void fetchFeed(activeQuery, page + 1)}>
        {loading === 'more' ? '正在加载更多…' : activeQuery ? '加载更多搜索结果' : '加载更多推荐'}
      </button>}
    </> : !error && <Notice>{douyin ? '片单中没有匹配的视频，可粘贴抖音分享链接播放。' : '没有找到匹配的视频。'}</Notice>}
  </section>
}

export function Tutorials({ adapter, ready, open, activeLesson, suspended = false }: {
  adapter: Adapter; ready: boolean; suspended?: boolean; open(lesson: Lesson): void; activeLesson?: Lesson | null
}) {
  const [rows, setRows] = useState<Lesson[]>([])
  const [auth, setAuth] = useState<TutorialAuthState>()
  const [loginMenuOpen, setLoginMenuOpen] = useState(false)
  const signedIn = auth?.bilibili
  const profile = auth?.bilibiliUser
  const displayName = profile?.name || 'B 站已登录'
  const toggleAccount = () => setLoginMenuOpen(prev => !prev)

  useEffect(() => {
    if (ready) return adapter.checkTutorialAuth?.(setAuth)
  }, [adapter, ready])

  function openAccountLogin(address = biliLogin) {
    setLoginMenuOpen(false)
    setError('')
    setReceipt('')
    if (adapter.openFloatingPlayer?.(address, { onAuthState: setAuth, onError: setError }, 'login')) return
    setReceipt(adapter.openFloatingPlayer ? '浮窗不可用，已改用系统浏览器。' : '系统浏览器的登录状态不会同步到面板。')
    adapter.openExternal(address)
  }

  useEffect(() => {
    if (!activeLesson || activeLesson.vendor === 'local') return
    setRows(current => {
      const index = current.findIndex(item => item.id === activeLesson.id)
      if (index < 0 || current[index] === activeLesson) return current
      const next = current.slice()
      next[index] = activeLesson
      return next
    })
  }, [activeLesson])
  const [vendor, setVendor] = useState('all')
  const [mode, setMode] = useState<'curated' | 'favorite' | 'recent'>('curated')
  const [platform, setPlatform] = useState<Platform | undefined>('bilibili')
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [showOptions, setShowOptions] = useState(false)
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid')
  const [droppingLink, setDroppingLink] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState('')
  const [pending, setPending] = useState(false)
  const fetchedMeta = useRef(new Set<string>())

  useEffect(() => {
    if (!ready) return
    let active = true
    void adapter.request<Lesson[]>('/tutorials').then(items => {
      if (!active) return
      setRows(items)
      if (platform) return
      const missing = items.filter(item => item.vendor === 'bilibili' && !item.cover && !fetchedMeta.current.has(item.id)).slice(0, 8).map(item => item.id)
      if (!missing.length) return
      for (const id of missing) fetchedMeta.current.add(id)
      void adapter.request<Lesson[]>('/tutorials/metadata', 'POST', { ids: missing })
        .then(updated => { if (active && Array.isArray(updated)) setRows(updated) })
        .catch(reason => console.warn('无法补全视频封面', errorText(reason)))
    }).catch(reason => { if (active) setError(errorText(reason)) })
    return () => { active = false }
  }, [adapter, ready, platform])

  const action = useCallback(async (work: () => Promise<void>) => {
    setPending(true)
    setError('')
    setReceipt('')
    try { await work(); return true }
    catch (failure) { setError(errorText(failure)); return false }
    finally { setPending(false) }
  }, [])

  function addToList(link: string) {
    if (!ready || pending || !link.trim()) return
    void action(async () => {
      setRows((await addLesson(adapter, link, { title })).items)
      setUrl('')
      setTitle('')
      setMode('curated')
      setVendor('all')
    })
  }

  const discover = useCallback((item: DiscoverItem, bookmark = false) => action(async () => {
    let target = rows.find(row => row.id === item.id || row.url === item.url)
    if (bookmark || !target) {
      const added = await addLesson(adapter, item.url, { suggestedTitle: item.title, suggestedCover: item.cover })
      target = added.selected
      if (!target) {
        if (bookmark) throw new Error('已添加链接，可从教程列表打开。')
        console.warn('新增教程未返回详情，使用推荐信息播放。')
        target = { ...item, title: item.title || '视频', progress: 0 }
      }
    }
    if (bookmark) {
      setRows(await postLesson(adapter, target.id, { favorite: !target.favorite }))
      setReceipt(target.favorite ? '已取消收藏。' : '已收藏到教程列表。')
    } else {
      setRows(await watch(adapter, open, { ...item, ...target, title: target.title || item.title,
        playerUrl: target.playerUrl || item.playerUrl, cover: target.cover || item.cover, duration: target.duration || item.duration }))
    }
  }), [action, rows, adapter, open])

  function pickFiles(kind: 'video' | 'media') {
    void action(async () => {
      const { paths } = await adapter.host<{ paths: string[] }>('pickFiles', { kind, multiple: kind === 'media' })
      if (!paths.length) return
      if (kind === 'video') {
        const localPath = paths[0]
        open({ id: 'local:' + localPath, title: localPath.split(/[\\/]/).pop() || '本地教程视频',
          url: '', vendor: 'local', progress: 0, localPath })
      } else {
        const res = await importToComp(adapter, paths)
        setReceipt(res.addedToComp ? '已导入跟练素材并添加到当前合成时间轴。' : '已导入跟练素材到 AE 项目面板。')
      }
    })
  }

  const savedFavoriteIds = useMemo(() => new Set(rows.filter(row => row.favorite).map(row => row.id)), [rows])
  const cards = useMemo(() => {
    if (platform) return null
    const visible = rows.filter(item => (vendor === 'all' || vendor === item.vendor) &&
      (mode === 'curated' || (mode === 'favorite' ? item.favorite : item.lastOpenedAt)))
    if (mode === 'recent') visible.sort((a, b) => b.lastOpenedAt!.localeCompare(a.lastOpenedAt!))
    if (!visible.length) return <Notice>{ready ? '此筛选下暂无教程。' : '等待本机服务。'}</Notice>
    const change = (request: () => Promise<Lesson[]>) => action(async () => setRows(await request()))
    return <ul className={'tutorial-list' + (viewMode === 'grid' ? ' is-grid' : '')} aria-label="教程列表">
      {visible.map(item => <TutorialCard key={item.id} item={item} view={viewMode} favorite={!!item.favorite} disabled={pending}
        onPlay={() => change(() => watch(adapter, open, item))}
        onOpen={() => change(() => watch(adapter, open, item, false))}
        onFavorite={() => change(() => postLesson(adapter, item.id, { favorite: !item.favorite }))}
        onRemove={item.curated ? undefined : () => change(() => adapter.request('/tutorials/remove', 'POST', { id: item.id }))} />)}
    </ul>
  }, [platform, rows, mode, vendor, viewMode, pending, ready, adapter, open, action])

  return <section className="tutorials-panel" aria-label="教程">
    <div className="compact-navbar">
      <nav className="tabs spread icon-tabs" aria-label="教程子页面">
        {(['bilibili', 'douyin'] as const).map(id => <IconTab key={id} icon={id}
          aria-current={platform === id ? 'page' : undefined} disabled={!ready}
          onClick={() => { setPlatform(id); setLoginMenuOpen(false); setReceipt(''); setError('') }}>{vendorName(id)}</IconTab>)}
        {tutorialModes.map(([id, label, icon]) => <IconTab key={id} icon={icon}
          aria-current={!platform && mode === id ? 'page' : undefined}
          onClick={() => { setPlatform(undefined); setMode(id); setReceipt('') }}>{label}</IconTab>)}
      </nav>
      {!platform && (signedIn
        ? <button type="button" className="tutorial-account-chip" aria-expanded={loginMenuOpen} disabled={!ready}
          data-tip={`${displayName}（点击查看或切换账号）`} onClick={toggleAccount}>
          {profile?.avatar
            ? <img className="tutorial-account-avatar" src={profile.avatar} alt="" referrerPolicy="no-referrer" />
            : <span className="tutorial-account-fallback" aria-hidden="true">{displayName.slice(0, 1).toUpperCase()}</span>}
          <span className="tutorial-account-name ellipsis">{displayName}</span>
        </button>
        : <IconButton icon="user" label="管理 B 站账号" className="tutorial-login-btn quiet"
          aria-expanded={loginMenuOpen} disabled={!ready} onClick={toggleAccount} />)}
      <IconButton icon="film" label="打开本地视频浮窗播放（可长按中央拖入时间轴）" className="quiet"
        disabled={!ready || pending} onClick={() => pickFiles('video')} />
      <IconButton icon="import" label="导入跟练素材到当前合成时间轴" className="quiet"
        disabled={!ready || pending} onClick={() => pickFiles('media')} />
    </div>
    {loginMenuOpen && <div className="tutorial-login-panel" role="group" aria-label="平台账号登录">
      <div className="tutorial-login-head"><strong>平台账号</strong></div>
      <div className="tutorial-account-cards">
        <div className={'tutorial-account-row' + (signedIn ? ' is-signed' : '')}>
          {signedIn && profile?.avatar
            ? <img className="tutorial-account-avatar lg" src={profile.avatar} alt="" referrerPolicy="no-referrer" />
            : <span className="tutorial-account-badge"><Icon name="bilibili" /></span>}
          <div className="tutorial-account-meta">
            <strong className="ellipsis">{signedIn ? displayName : 'B 站 · 未登录'}</strong>
            <small>登录后可获取个人推荐</small>
          </div>
          <button type="button" className={signedIn ? 'quiet' : 'primary'} onClick={() => openAccountLogin()}>
            {signedIn ? '管理' : '登录'}
          </button>
        </div>
      </div>
    </div>}
    {receipt && <Notice>{receipt}</Notice>}
    {error && <Notice error>{error}</Notice>}
    {platform ? ready ? <PlatformFeed key={platform} adapter={adapter} platform={platform} savedIds={savedFavoriteIds} suspended={suspended}
      auth={auth} onLogin={openAccountLogin} onToggleAccount={toggleAccount}
      onDiscover={discover} /> : <Notice>等待本机服务。</Notice> : <>
      <section className="tutorial-sticky tutorial-list-tools" data-dropping-link={droppingLink || undefined}
        onDragOver={event => {
          if (!ready || pending) return
          acceptLink(event)
          if (event.defaultPrevented) setDroppingLink(true)
        }}
        onDragLeave={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDroppingLink(false)
        }}
        onDrop={event => { setDroppingLink(false); addToList(droppedLink(event)) }}>
        <form id="tutorial-link-form" className="tutorial-link-form" onSubmit={submit(() => addToList(url))}>
          <div className="tutorial-link-row">
            <div className="tutorial-link-field">
              <IconButton icon="search" label="教程标题与平台筛选" className="quiet" aria-expanded={showOptions}
                aria-controls="tutorial-list-options" onClick={event => {
                  const scroll = event.currentTarget.closest('.workspace-scroll')
                  if (!showOptions && scroll) scroll.scrollTop = scroll.scrollLeft = 0
                  setShowOptions(!showOptions)
                }} />
              <input aria-label="教程链接" placeholder="粘贴或拖入 B 站 / 抖音链接" value={url} onChange={event => setUrl(event.target.value)} />
            </div>
            <IconButton type="submit" icon="add" label="添加链接" disabled={!ready || pending || !url.trim()} />
            <IconButton icon={viewMode === 'grid' ? 'list' : 'grid'} label={viewMode === 'grid' ? '切换列表视图' : '切换视觉封面流'}
              className="quiet" onClick={() => setViewMode(viewMode === 'grid' ? 'list' : 'grid')} />
          </div>
        </form>
      </section>
      <div id="tutorial-list-options" className="tutorial-list-options" hidden={!showOptions}>
        <input form="tutorial-link-form" aria-label="视频标题" placeholder="自定义标题" value={title} onChange={event => setTitle(event.target.value)} />
        <select aria-label="教程平台筛选" value={vendor} onChange={event => setVendor(event.target.value)}>
          <option value="all">全部平台</option>
          <option value="bilibili">B 站</option>
          <option value="douyin">抖音</option>
        </select>
      </div>
      {cards}
    </>}
  </section>
}

function viewportBounds() {
  const root = document.documentElement
  return { vw: Math.min(window.innerWidth, root.clientWidth || window.innerWidth), vh: Math.min(window.innerHeight, root.clientHeight || window.innerHeight) }
}

function initialFloatBox(vertical: boolean): FloatBox {
  const { vw, vh } = viewportBounds()
  const width = Math.max(220, Math.min(420, vw - 20))
  const height = Math.min(vh - 24, Math.round(width * (vertical ? 16 / 9 : 9 / 16)) + 36)
  return { x: Math.max(8, vw - width - 10), y: Math.max(8, vh - height - 10), width, height }
}

function clampFloatBox(box: FloatBox, extraHeight = 0): FloatBox {
  const { vw, vh } = viewportBounds()
  const width = Math.max(220, Math.min(vw - 16, box.width))
  const height = Math.max(150, Math.min(vh - 16, box.height))
  const effectiveHeight = Math.min(vh - 16, height + extraHeight)
  const x = Math.max(8, Math.min(vw - width - 8, box.x))
  const y = Math.max(8, Math.min(vh - effectiveHeight - 8, box.y))
  return { x, y, width, height }
}

function playerAddress(value?: string) {
  if (!value) return
  try { return new URL(value) }
  catch (reason) { console.warn('无法识别播放器地址', reason) }
}

function playerSources(lesson: Lesson, playback?: TutorialPlayback): { native?: string; frame?: string } {
  const resolved = playback?.status === 'available' ? playback.playerUrl : undefined
  if (lesson.vendor === 'local') return { native: resolved }
  if (lesson.vendor === 'douyin') {
    const u = playerAddress(resolved)
    if (!u || u.origin !== 'https://open.douyin.com' || u.pathname !== '/player/video' || u.username || u.password) return {}
    const ids = u.searchParams.getAll('vid')
    if (ids.length !== 1 || !/^\d+$/.test(ids[0])) return {}
    return { frame: 'https://open.douyin.com/player/video?vid=' + ids[0] + '&autoplay=0' }
  }
  const player = playerAddress(lesson.playerUrl)
  player?.searchParams.set('autoplay', '1')
  if (player?.hostname === 'player.bilibili.com') player.searchParams.set('high_quality', '1')
  // 原生浮窗优先走官方视频页，以复用登录状态和高清画质。
  const watch = playerAddress(lesson.watchUrl || lesson.url)
  const official = watch && /^(?:www\.|m\.)?bilibili\.com$/.test(watch.hostname)
  if (official) {
    watch.hostname = 'www.bilibili.com'
    if (lesson.progress > 0 && !watch.searchParams.has('t')) watch.searchParams.set('t', String(Math.floor(lesson.progress)))
  }
  const url = official ? watch : player ?? watch
  const allowed = url && url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    /^(?:player|www|m|passport)\.bilibili\.com$/.test(url.hostname)
  return { native: allowed ? url.href : undefined, frame: player?.href }
}

type Drag = { mode: 'move' | ResizeDir; pointerId: number; x: number; y: number; box: FloatBox }
type NativePlayer = { session?: FloatingPlayerSession }

export function LessonPlayer({ adapter, lesson, close, open, onLocalAction }: {
  adapter: Adapter; lesson: Lesson; close(): void; open(lesson: Lesson): void; onLocalAction?(event: LocalFloatAction): void
}) {
  const { id, vendor, localPath, libraryAssetId } = lesson
  const isLocal = vendor === 'local' && !!localPath
  const douyin = vendor === 'douyin'
  const [progress, setProgress] = useState(String(lesson.progress))
  const [noteText, setNoteText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState('')
  const [showDrawer, setShowDrawer] = useState(false)
  const [box, setBox] = useState(() => initialFloatBox(douyin))
  const [drag, setDrag] = useState<Drag>()
  const [holdArmed, setHoldArmed] = useState(false)
  const [transcoded, setTranscoded] = useState<string>()
  const preview = lesson.previewPath || transcoded
  const [docked, setDocked] = useState(false)
  const [resolved, setResolved] = useState<{ id: string; playback: TutorialPlayback }>()
  const playback = resolved?.id === id ? resolved.playback : undefined
  const { native, frame } = playerSources(lesson, playback)
  const canFloat = !!(adapter.openFloatingPlayer && (native || (isLocal && libraryAssetId)))
  // 原生地址解析期间也不挂载媒体节点，避免 CEP 在首帧启动另一个播放器。
  const showNative = canFloat && !docked
  const mountedLesson = useRef(id)
  const callbacks = useRef({ close, onLocalAction })
  callbacks.current = { close, onLocalAction }
  const player = useRef<NativePlayer>()
  const videoRef = useRef<HTMLVideoElement>(null)
  const hold = useRef<{ x: number; y: number; timer: number; triggered?: boolean }>()

  function stopNative() {
    const current = player.current
    player.current = undefined
    current?.session?.close()
  }

  useEffect(() => {
    mountedLesson.current = id
    return () => {
      mountedLesson.current = ''
      if (hold.current) window.clearTimeout(hold.current.timer)
      stopNative()
    }
  }, [id])
  useEffect(() => setProgress(String(lesson.progress)), [lesson.progress, id])

  useEffect(() => {
    if (playback || (!douyin && !(isLocal && showNative))) return
    let active = true
    async function resolve(): Promise<TutorialPlayback> {
      if (douyin) return adapter.request('/tutorials/player', 'POST', { id })
      const theme = document.documentElement.dataset.theme || 'violet'
      const result = await adapter.request<{ url: string }>('/library/float-player-url', 'POST', { id: libraryAssetId, theme })
      if (!/^http:\/\/127\.0\.0\.1:\d+\/v1\/local-player\?/.test(result.url)) throw new Error('本地悬浮窗播放地址无效。')
      return { status: 'available', playerUrl: result.url }
    }
    void resolve().then(result => {
      if (active) setResolved({ id, playback: result })
    }).catch(failure => {
      if (!active) return
      console.warn(douyin ? '抖音播放器加载失败' : '无法获取本地悬浮窗地址', failure)
      if (douyin) setResolved({ id, playback: { status: 'unavailable' } })
      else setDocked(true)
    })
    return () => { active = false }
  }, [adapter, id, libraryAssetId, douyin, isLocal, showNative, playback])

  useEffect(() => {
    if (!showNative || !native || !adapter.openFloatingPlayer) return
    const mode = isLocal ? 'local' : 'video'
    if (player.current?.session) return player.current.session.open(native, mode)
    const current: NativePlayer = {}
    player.current = current
    function finish(message?: string) {
      if (player.current !== current) return
      player.current = undefined
      if (message === undefined) return callbacks.current.close()
      setDocked(true)
      setError(message)
    }
    const session = adapter.openFloatingPlayer(native, {
      onClose: finish, onError: finish,
      onLocalAction(event) {
        if (player.current !== current) return
        if (event.action === 'close') callbacks.current.close()
        else if (event.action === 'import-timeline' && localPath) void addLocalToTimeline(localPath)
        else callbacks.current.onLocalAction?.(event)
      },
    }, mode)
    // 同步失败、手动切回或已更换会话时，忽略旧句柄及其迟到事件。
    if (player.current !== current) return
    if (session) current.session = session
    else {
      console.warn('原生悬浮窗启动失败，已切回面板。')
      finish('')
    }
  }, [adapter, id, showNative, native, isLocal, localPath])

  useEffect(() => {
    function onResize() { setBox(prev => clampFloatBox(prev)) }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  function beginWindowDrag(mode: Drag['mode'], event: PointerEvent<HTMLElement>) {
    if (event.button !== 0 || (mode === 'move' && (event.target as HTMLElement).closest('button, input, a'))) return
    event.preventDefault()
    event.stopPropagation()
    capturePointer(event.currentTarget, event.pointerId)
    setDrag({ mode, pointerId: event.pointerId, x: event.clientX, y: event.clientY, box })
  }

  const endDrag = (event: PointerEvent) => { if (drag?.pointerId === event.pointerId) setDrag(undefined) }
  function moveWindow(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointerId) return
    const { mode, box: start } = drag
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y
    if (mode === 'move') return setBox(clampFloatBox({ ...start, x: start.x + dx, y: start.y + dy }))
    const width = mode.includes('w') ? Math.max(220, start.width - dx) : start.width + (mode.includes('e') ? dx : 0)
    const height = mode.includes('n') ? Math.max(150, start.height - dy) : start.height + (mode.includes('s') ? dy : 0)
    setBox(clampFloatBox({ width, height, x: start.x + (mode.includes('w') ? start.width - width : 0),
      y: start.y + (mode.includes('n') ? start.height - height : 0) }))
  }

  function toggleDrawer() {
    if (!showDrawer && !showNative) setBox(current => clampFloatBox(current, 210))
    setShowDrawer(!showDrawer)
  }

  function stepZoom(delta: number) {
    setBox(prev => {
      const { vw, vh } = viewportBounds()
      const width = Math.max(220, Math.min(vw - 16, prev.width + delta))
      const height = Math.max(150, Math.min(vh - 16, Math.round(width * (douyin ? 16 / 9 : 9 / 16)) + 36))
      return clampFloatBox({ width, height, x: prev.x - Math.round((width - prev.width) / 2),
        y: prev.y - Math.round((height - prev.height) / 2) }, showDrawer ? 210 : 0)
    })
  }

  async function run(work: () => Promise<void>, block = false) {
    if (block) setBusy(true)
    setError('')
    try { await work() }
    catch (failure) { if (mountedLesson.current === id) setError(errorText(failure)) }
    finally { if (block && mountedLesson.current === id) setBusy(false) }
  }

  function retryLocalPreview(message: string) {
    if (!libraryAssetId || preview) return setError(message)
    if (busy) return
    void run(async () => {
      const asset = await adapter.request<{ path: string }>('/library/preview', 'POST', { id: libraryAssetId })
      if (mountedLesson.current === id) setTranscoded(asset.path)
    }, true)
  }

  function addLocalToTimeline(path: string) {
    setReceipt('')
    return run(async () => {
      const res = await importToComp(adapter, [path])
      setReceipt(res.addedToComp ? '已直接添加到当前合成时间轴。' : '已导入 AE 项目面板（请打开合成以自动入轨）。')
    })
  }

  function cancelCenterHold() {
    if (hold.current) window.clearTimeout(hold.current.timer)
    hold.current = undefined
    setHoldArmed(false)
  }

  function beginCenterHold(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !localPath) return
    cancelCenterHold()
    const timer = window.setTimeout(() => {
      if (hold.current) hold.current.triggered = true
      setHoldArmed(true)
      const task = adapter.startNativeDrag ? run(() => adapter.startNativeDrag!(localPath)) : addLocalToTimeline(localPath)
      void task.finally(() => setHoldArmed(false))
    }, 340)
    hold.current = { x: event.clientX, y: event.clientY, timer }
  }

  function moveCenterHold(event: PointerEvent<HTMLDivElement>) {
    const start = hold.current
    if (start && !start.triggered && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 9) cancelCenterHold()
  }

  function endCenterHold() {
    const video = videoRef.current
    const clicked = !hold.current?.triggered
    cancelCenterHold()
    if (!clicked || !video) return
    if (!video.paused) return video.pause()
    void video.play().catch(error => {
      if (videoRef.current === video && error.name !== 'AbortError') setError(errorText(error))
    })
  }

  function updateLesson(body: object, clearNote = false) {
    void run(async () => {
      const rows = await postLesson(adapter, id, body)
      if (mountedLesson.current !== id) return
      const row = rows.find(item => item.id === id)
      if (row) open(row)
      if (clearNote) setNoteText('')
    }, true)
  }

  function saveTime(note = false) {
    const time = Number(progress)
    if (!Number.isFinite(time) || time < 0) return setError('请填写有效的时间点（秒）。')
    if (!note) return updateLesson({ progress: time })
    const text = noteText.trim()
    if (text) updateLesson({ addNote: { time, text } }, true)
  }

  if (showNative && isLocal) return null
  const localSrc = preview || localPath
  const notes = lesson.notes ?? []
  const noteDrawer = !isLocal && showDrawer && <div className={showNative
    ? 'lesson-controls lesson-native-drawer' : 'lesson-controls lesson-float-drawer'}>
    <div className="module-fields">
      {lesson.vendor === 'bilibili' && <IconButton icon="open" label="在原站打开" onClick={() => openOriginal(adapter, lesson)} />}
      <form className="module-fields lesson-progress-form" onSubmit={submit(saveTime)}>
        <label className="lesson-time-field">
          <span>时间点（秒）</span>
          <input type="number" min="0" step="1" value={progress} disabled={busy} onChange={event => setProgress(event.target.value)} />
        </label>
        <IconButton type="submit" icon="save" label="保存续播进度" disabled={busy} />
      </form>
    </div>
    <div className="lesson-notes">
      <form className="lesson-note-form" onSubmit={submit(() => saveTime(true))}>
        <input aria-label="时间点笔记内容" maxLength={200} placeholder="记录当前时间点笔记…" value={noteText}
          disabled={busy} onChange={event => setNoteText(event.target.value)} />
        <IconButton type="submit" icon="add" label="添加时间点笔记" className="primary"
          disabled={busy || !noteText.trim()}>记笔记</IconButton>
      </form>
      {notes.length > 0 && <ul className="lesson-note-list" aria-label="时间点笔记列表">
        {notes.map(note => <li key={note.id} className="lesson-note-item">
          <button type="button" className="lesson-note-time time" disabled={busy}
            aria-label={`跳转到 ${formatProgress(note.time)}`}
            onClick={() => { setProgress(String(note.time)); void updateLesson({ progress: note.time }) }}>
            {formatProgress(note.time)}
          </button>
          <span className="lesson-note-text">{note.text}</span>
          <IconButton icon="trash" label="删除笔记" className="quiet" disabled={busy}
            onClick={() => void updateLesson({ removeNoteId: note.id })} />
        </li>)}
      </ul>}
    </div>
  </div>

  const editButton = !isLocal && <IconButton icon="edit" className={showDrawer ? '' : 'quiet'}
    label={showNative ? (showDrawer ? '收起笔记与进度' : '展开时间点笔记') : showDrawer ? '隐藏笔记栏' : '展开笔记与进度'}
    aria-expanded={showDrawer} onClick={toggleDrawer} />
  const closeButton = <IconButton icon="close" className="quiet" label={showNative ? '关闭悬浮窗' : '关闭悬浮播放窗'}
    onClick={() => { stopNative(); close() }} />

  if (showNative) {
    return <aside className={'lesson-native-bar' + (showDrawer ? ' has-drawer' : '')} aria-label="独立悬浮窗控制条">
      {noteDrawer}
      <div className="lesson-native-head">
        <span className="lesson-native-dot" aria-hidden="true" />
        <span className="lesson-native-title ellipsis" title={`独立置顶窗播放中：${lesson.title}`}>{lesson.title}</span>
        <div className="lesson-float-actions">
          {lesson.vendor === 'bilibili' && <IconButton icon="user" label="登录B 站以观看高清画质" className="quiet"
            onClick={() => player.current?.session?.open(biliLogin, 'login')} />}
          {editButton}
          <IconButton icon="fit" label="切回面板内悬浮窗" className="quiet" onClick={() => { stopNative(); setDocked(true) }} />
          {closeButton}
        </div>
      </div>
      {error && <Notice error>{error}</Notice>}
    </aside>
  }

  return <aside
    className={'lesson-float-window' + (drag ? ' is-interacting' : '') + (showDrawer ? ' has-drawer' : '')}
    aria-label="可拖动缩放教程悬浮窗" style={{ left: box.x, top: box.y, width: box.width, height: showDrawer ? undefined : box.height }}
    onPointerMove={moveWindow} onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
    onDragOver={acceptLink} onDrop={event => {
      const link = droppedLink(event)
      if (link) void run(async () => {
        const { selected } = await addLesson(adapter, link)
        if (!selected) throw new Error('已添加链接，可从教程列表打开。')
        await watch(adapter, open, selected)
      })
    }}>
    <div className="lesson-float-head" onPointerDown={event => beginWindowDrag('move', event)}
      title="按住拖动窗口位置，拖四周边缘可放大缩小">
      <span className="lesson-float-grip" aria-hidden="true" />
      <h2 className="ellipsis">{lesson.title}</h2>
      <div className="lesson-float-actions">
        {isLocal && localPath && <IconButton icon="import" label="直接添加到当前合成时间轴" className="quiet"
          onClick={() => void addLocalToTimeline(localPath)} />}
        {isLocal && libraryAssetId && onLocalAction && <IconButton icon="cut" label="自动分割视频并建文件夹" className="quiet"
          onClick={() => onLocalAction({ action: 'auto-split', assetId: libraryAssetId })} />}
        {canFloat && <IconButton icon="popout" label="弹出跨 AE 独立置顶悬浮窗" className="quiet"
          onClick={() => { setError(''); setDocked(false) }} />}
        <IconButton icon="remove" label="缩小播放窗" className="quiet" onClick={() => stepZoom(-56)} />
        <IconButton icon="add" label="放大播放窗" className="quiet" onClick={() => stepZoom(56)} />
        {editButton}
        {closeButton}
      </div>
    </div>

    <div className="lesson-float-stage">
      {isLocal && localSrc ? <>
        <video ref={videoRef} key={localSrc} className="lesson-float-video" controls playsInline autoPlay
          poster={lesson.cover} src={adapter.assetUrl(localSrc)} aria-label="本地教程视频播放"
          onLoadedMetadata={event => {
            if (!event.currentTarget.videoWidth) retryLocalPreview('当前视频编码无画面，可直接点上方按钮添加到时间轴。')
          }}
          onError={() => retryLocalPreview('无法直接播放该视频编码，可直接点上方按钮添加到时间轴。')} />
        {busy && <span className="video-transcode-badge">正在转为兼容画面…</span>}
        <div className={'video-center-drag-zone' + (holdArmed ? ' is-armed' : '')}
          title="长按画面中央拖入 AE 时间轴，单击切换播放"
          onPointerDown={beginCenterHold} onPointerMove={moveCenterHold} onPointerUp={endCenterHold}
          onPointerCancel={cancelCenterHold} onPointerLeave={cancelCenterHold}>
          <span className="video-hold-pill">{holdArmed ? '拖动到 AE 时间轴释放…' : '长按中央拖入时间轴'}</span>
        </div>
      </> : frame ? <iframe key={frame} src={frame} title={lesson.title}
        sandbox="allow-scripts allow-same-origin allow-presentation" allow="autoplay; fullscreen; picture-in-picture"
        allowFullScreen {...{ 'disable-nodejs': 'true' }} />
        : <div className="lesson-float-empty">
          <Notice>
            {douyin
              ? (!playback ? '正在加载抖音播放器…' : playback.status === 'not_public' ? '此视频未公开。' : '无法载入公开作品，请检查链接或选择其他视频。')
              : '暂时无法加载播放器，请点下方按钮在原站打开。'}
          </Notice>
          {lesson.vendor === 'bilibili' && <IconButton icon="open" className="primary" label="在原站打开" onClick={() => openOriginal(adapter, lesson)}>在原站打开</IconButton>}
        </div>}
    </div>

    {receipt && <div className="lesson-float-msg"><Notice>{receipt}</Notice></div>}
    {error && <div className="lesson-float-msg"><Notice error>{error}</Notice></div>}

    {noteDrawer}

    {resizeDirections.map(direction => <span key={direction} className={'lesson-resize lesson-resize-' + direction}
      onPointerDown={event => beginWindowDrag(direction, event)} />)}
  </aside>
}
