import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type RefObject } from 'react'
import { readPreference, writePreference } from './preferences'
import { displayEffect, effectGroup, effectCaption, effectSymbol } from './effect-names'
import type { Adapter, Job, Selection } from './types'
import { withTimeout } from './panel-state'
import { onPanelEvent } from './panel-events'
import { activeJob, cacheByItem, errorText, Icon, IconButton, IconTab, Notice, Progress, Tip } from './ui'
import './library.css'

type AssetKind = 'video' | 'audio' | 'image' | 'preset'
type FolderScope = 'all' | AssetKind
type LibraryCategory = FolderScope | 'favorites' | 'effect'
type PresetAutoPreviewMode = 'video' | 'frame' | 'none'
type PresetSample = 'text' | 'shape' | 'selectedLayer' | 'video'
interface PreviewSource { sampleKind: PresetSample; samplePath?: string; backgroundPath?: string }
type PresetTarget = Pick<LibraryAsset, 'id' | 'path' | 'effectMatch'>
type PresetSummary = { effects: string[]; transformCount: number; layer?: LayerSource; keyCount: number }
interface LayerSource {
  kind: 'text' | 'shape' | 'solid' | 'null' | 'file' | 'comp' | 'camera' | 'light'
  name: string; duration: number; switches?: { adjustmentLayer?: boolean }; source?: { name: string; path?: string }
}
const layerKinds = { text: '文字', shape: '形状', solid: '纯色', null: '空对象', file: '素材', comp: '预合成', camera: '摄像机', light: '灯光' }
type OperationError = { code?: string; outcomeUnknown?: boolean }
interface LiveEffect { match: string; displayName: string; category: string }
interface EffectTitle { match: string; en: string; zh: string }
export interface LibraryAsset extends Partial<PreviewSource> {
  id: string; name: string; path: string; kind: AssetKind
  size: number; modified: number; tags: string[]; favorite: boolean
  presetVideoPath: string | null; presetImagePath?: string | null; presetPreviewKind?: 'image' | 'video'
  effectMatch?: string; effectTitle?: EffectTitle; effectCategory?: string
  effectNative?: string; effectSecondary?: string
  folderPath?: string; folder?: string; folderName?: string
}
type Asset = LibraryAsset
interface LibraryData {
  directories: Partial<Record<AssetKind, string | null>>
  folderLists?: Partial<Record<FolderScope, string[]>>
  items: Asset[]
}
type PreviewUpdate = (LibraryData | { item: Asset }) & { cleanupWarning?: string }
type FolderGroup = { key: string; name: string; items: Asset[]; kinds: AssetKind[] }
export interface LocalFloatingVideo extends Pick<Asset, 'id' | 'path'> { title: string; previewPath?: string; poster?: string }
export interface AutoSplitRequest {
  asset: Pick<Asset, 'id' | 'name' | 'path'>
  mode: 'scene' | 'fixed'; threshold: number; seconds: number; folderName: string
}

const previewId = ({ id, effectMatch }: PresetTarget) => effectMatch ? { id, effectMatch } : { id }
const layerFile = (item?: PresetTarget) => !!item && /\.图层\.aelocpreset$/i.test(item.path)
const assetName = (item: Asset) => item.kind === 'preset' ? item.name.replace(/\.(ffx|(?:图层\.)?aelocpreset)$/i, '') : item.name
const assetVersionKey = ({ id, size, modified }: Asset) => `${id}:${size}:${modified}`
const customPreset = (item: PresetTarget) => item.path.toLowerCase().endsWith('.aelocpreset')
const prefersImage = (item: Asset) => !!item.presetImagePath && (item.presetPreviewKind === 'image' || !item.presetVideoPath)
const defaultSplitFolderName = (name: string) => (name.replace(/\.[^.]+$/, '').trim() || '视频') + '_片段'

function savedSample(item?: Asset): PreviewSource {
  return { sampleKind: item?.sampleKind || (layerFile(item) ? 'selectedLayer' : 'text'), samplePath: item?.samplePath, backgroundPath: item?.backgroundPath }
}

async function loadEffects(adapter: Adapter, active: () => boolean) {
  const rows = await adapter.host<LiveEffect[]>('visualEffects')
  const live = new Map(rows.map(row => [row.match, row]))
  const matches = [...live.keys()]
  const items: Asset[] = []
  let warning = ''
  // 每批最多 500 项以满足本机请求体上限，同一批的元数据与译名可并行读取。
  for (let i = 0; i < matches.length && active(); i += 500) {
    const batch = matches.slice(i, i + 500)
    const effects = batch.map(match => ({ match, displayName: live.get(match)!.displayName }))
    const [assets, pairs] = await Promise.all([
      adapter.request<Asset[]>('/library/effects', 'POST', { matches: batch }, { retryable: true }),
      adapter.request<EffectTitle[]>('/localization/visual-effects', 'POST', { effects }, { retryable: true })
        .catch(error => {
          warning = '部分效果仅显示 AE 名称，词典读取失败。' + errorText(error)
          return []
        }),
    ])
    const titles = new Map(pairs.map(title => [title.match, title]))
    for (const asset of assets) {
      const host = live.get(asset.effectMatch!)!
      const title = titles.get(host.match)
      const { name, second } = effectCaption(host, title)
      items.push({ ...asset, effectTitle: title, effectCategory: host.category?.trim() || '未分类',
        name, effectNative: host.displayName, effectSecondary: second })
    }
  }
  return { items, warning }
}

type PresetSkipEntry = string | { matchName?: string; name?: string }
interface ParsedLayerPreset {
  version?: number; layer?: LayerSource; effects?: { name?: string; matchName?: string; properties?: unknown[] }[]
  transforms?: unknown[]; skipped?: PresetSkipEntry[]
}

function countPresetKeys(value: unknown): number {
  if (!value || typeof value !== 'object') return 0
  return Object.entries(value).reduce((sum, [key, part]) =>
    sum + (key === 'keys' && Array.isArray(part) ? part.length :
      key === 'value' ? 0 : countPresetKeys(part)), 0)
}

function formatSkippedEntries(skipped: PresetSkipEntry[] = []) {
  const labels = [...new Set(skipped.map(entry =>
    typeof entry === 'string' ? entry : (entry?.name || entry?.matchName || '未支持属性')).filter(Boolean))]
  return labels.length ? `（跳过：${labels.slice(0, 4).join('、')}${labels.length > 4 ? ` 等 ${labels.length} 项` : ''}）` : ''
}

const compareAssetNames = new Intl.Collator().compare
const compareFolderNames = new Intl.Collator('zh-Hans-CN').compare
const folderBaseName = (path: string, fallback = path) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || fallback
const assetFolderLabel = (item: Asset) => item.folderName || item.folder || folderBaseName(assetFolderKey(item), '未分类')

function assetFolderKey(item: Asset) {
  if (item.folderPath) return item.folderPath
  const slash = Math.max(item.path.lastIndexOf('/'), item.path.lastIndexOf('\\'))
  return slash > 0 ? item.path.slice(0, slash) : '未分类'
}

interface AssetPreview { kind: AssetKind; mediaKind?: 'video' | 'image' | 'audio'; path: string }
interface PreviewState { key: string; asset?: AssetPreview; error?: string }

type CepFile = File & { path?: string }
type CardPlayback = { video: HTMLVideoElement; mode: 'hover' | 'click'; intent: number }
type ObserveCard = (element: Element, update: (visible: boolean) => void) => () => void
type ThumbnailListener = (url: string | null) => void
type LoadThumbnail = (item: Asset, update: ThumbnailListener, maxWidth?: number) => (() => void) | undefined

const kinds = { video: '视频', image: '图片', audio: '音频', preset: '预设' }
const kindIcons = { video: 'film', image: 'image', audio: 'audio', preset: 'keyframe' } as const
const categories = [
  ['favorites', '收藏', 'bookmark'], ['all', '全部', 'grid'],
  ...(Object.keys(kinds) as AssetKind[]).map(id => [id, kinds[id], kindIcons[id]] as const),
  ['effect', '效果', 'spark'],
] as const
const CARD_BATCH = 96
const increment = (value: number) => value + 1
const dragMedia = { video: 'video/mp4', audio: 'audio/wav', image: 'image/png', preset: 'application/octet-stream' }
const presetPreviewPrefKey = 'aelocalizer-cep-preset-autopreview-v1'

function loadPresetAutoPreviewPref(): PresetAutoPreviewMode {
  const stored = readPreference(presetPreviewPrefKey)
  return stored === 'frame' || stored === 'none' ? stored : 'video'
}

function useVisibleCards(): ObserveCard {
  const observer = useMemo(() => {
    const updates = new Map<Element, (visible: boolean) => void>()
    const intersection = new IntersectionObserver(entries => {
      for (const entry of entries) updates.get(entry.target)?.(entry.isIntersecting)
    })
    const observe: ObserveCard = (element, update) => {
      updates.set(element, update)
      intersection.observe(element)
      return () => { intersection.unobserve(element); updates.delete(element) }
    }
    return { observe, intersection }
  }, [])
  useEffect(() => () => observer.intersection.disconnect(), [observer])
  return observer.observe
}

function createThumbnailLoader(adapter: Adapter): LoadThumbnail {
  const MAX_CACHE = 1500
  const cache = new Map<string, string | null>()
  const requests = new Map<string, { item: Asset; maxWidth: number; listeners: Set<ThumbnailListener>; started: boolean }>()
  let active = 0

  async function loadNext() {
    // 最多四个读取任务从同一张请求表顺序取项，切出视口时可移除尚未开始的请求。
    if (active >= 4) return
    for (const [key, entry] of requests) {
      if (entry.started) continue
      entry.started = true
      active++
      const { item, maxWidth } = entry
      let url = null
      try {
        const { path } = await adapter.request<{ path: string | null }>('/library/thumbnail', 'POST',
          { ...previewId(item), path: item.path, maxWidth }, { timeoutMs: 12000 })
        url = path && adapter.assetUrl(path)
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!)
        cache.set(key, url)
      } catch (error) {
        console.warn('Cannot load an asset thumbnail', item.id, error)
      }
      requests.delete(key)
      active--
      for (const update of entry.listeners) update(url)
    }
  }

  return (item, update, maxWidth = 360) => {
    const key = JSON.stringify([assetVersionKey(item), item.presetVideoPath, item.presetImagePath, item.presetPreviewKind, maxWidth])
    const cached = cache.get(key)
    if (cached !== undefined) { update(cached); return }
    const request = requests.get(key) ?? { item, maxWidth, listeners: new Set(), started: false }
    request.listeners.add(update)
    requests.set(key, request)
    void loadNext()
    return () => {
      request.listeners.delete(update)
      if (!request.started && !request.listeners.size) requests.delete(key)
    }
  }
}

function folderCoverAsset(items: Asset[]) {
  return items.find(item => item.kind === 'image')
    ?? items.find(item => item.kind === 'video')
    ?? items.find(item => item.kind === 'preset' && (item.presetVideoPath || item.presetImagePath))
}

function useCardThumbnail(ref: RefObject<Element>, item: Asset | undefined, observe: ObserveCard, load: LoadThumbnail,
  video?: RefObject<HTMLVideoElement>, stop?: (video: HTMLVideoElement) => void) {
  const [poster, setPoster] = useState<{ item: Asset; url: string }>()
  useEffect(() => {
    const element = ref.current
    if (!element || !item) return
    let cancel: (() => void) | undefined
    const disconnect = observe(element, visible => {
      cancel?.()
      if (visible) cancel = load(item, url => setPoster(url ? { item, url } : undefined))
      else {
        setPoster(undefined)
        const media = video?.current
        if (media?.hasAttribute('src')) {
          stop?.(media)
          media.removeAttribute('src')
          media.load()
        }
      }
    })
    return () => { cancel?.(); disconnect() }
  }, [ref, item, observe, load, video, stop])
  const src = poster && poster.item === item ? poster.url : null
  return src ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => {
    console.warn('Cannot display asset thumbnail', item?.id)
    setPoster(undefined)
  }} /> : null
}

const FolderCard = memo(function FolderCard({ group, selected, observe, loadThumbnail, onSelect, onOpen, onReveal }: {
  group: FolderGroup; selected: boolean; observe: ObserveCard; loadThumbnail: LoadThumbnail
  onSelect(): void; onOpen(): void; onReveal(): void
}) {
  const cardRef = useRef<HTMLDivElement>(null)
  const cover = useMemo(() => folderCoverAsset(group.items), [group.items])
  const image = useCardThumbnail(cardRef, cover, observe, loadThumbnail)
  const kindBadges = group.kinds.slice(0, 2).map(k => kinds[k]).join(' · ')

  return <li className="library-folder-card-item" data-selected={selected || undefined}>
    <div ref={cardRef} className="library-folder-card" role="button" tabIndex={0}
      aria-label={`文件夹 ${group.name}，共 ${group.items.length} 项，双击打开`}
      data-tip={`${group.key}（双击打开文件夹）`} onClick={onSelect} onDoubleClick={onOpen}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onOpen()
      }}>
      <div className="library-folder-cover">
        {image || <Icon name="folder" />}
        <div className="library-folder-overlay" aria-hidden="true">
          <span className="library-folder-tab-pill">{kindBadges || '素材'}</span>
          <span className="library-folder-count-badge time">{group.items.length}</span>
        </div>
        <span className="library-folder-dbl-hint" aria-hidden="true">双击打开</span>
      </div>
      <div className="library-folder-foot">
        <span className="library-folder-title-row"><Icon name="folder" /><strong className="ellipsis">{group.name}</strong></span>
      </div>
    </div>
    <div className="library-folder-card-actions">
      <IconButton icon="folder-open" label="在系统资源管理器中打开" className="quiet"
        onClick={event => { event.stopPropagation(); onReveal() }} />
    </div>
  </li>
})

const AssetButton = memo(function AssetButton({
  item, source, selected, dragging, disabled, ready, observe, loadThumbnail, select, play, stop,
  popOut, toggleFavorite, importAsset, startDrag, endDrag, generatePreview, checked, gallery, inspectCard,
}: {
  item: Asset; source?: string; selected: boolean; disabled: boolean; ready: boolean; dragging: boolean; checked?: boolean
  observe: ObserveCard; loadThumbnail: LoadThumbnail; select(): void; gallery?: boolean; inspectCard(): void
  play(video: HTMLVideoElement, mode: CardPlayback['mode']): void; stop(video: HTMLVideoElement, hoverOnly?: boolean): void
  popOut?: () => void; generatePreview?: () => void; toggleFavorite(): void; importAsset(): void
  startDrag(event: DragEvent): void; endDrag(): void
}) {
  const button = useRef<HTMLButtonElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const [playingSource, setPlayingSource] = useState<string>()
  const imageFirst = item.kind === 'preset' && prefersImage(item)
  const image = useCardThumbnail(button, source || imageFirst || item.kind === 'image' ? item : undefined, observe, loadThumbnail, video, stop)
  const stopHover = () => { if (video.current) stop(video.current, true) }
  useEffect(() => {
    const media = video.current
    return () => { if (media) stop(media) }
  }, [source, stop])

  function start(mode: CardPlayback['mode']) {
    const media = video.current
    if (disabled || !media || !source) return
    if (!media.hasAttribute('src')) media.src = source
    play(media, mode)
  }

  const playing = Boolean(source && playingSource === source)
  const playbackLabel = !playing ? '播放预览' : item.kind === 'preset' ? '正在播放动效' : '暂停预览'
  const batch = checked !== undefined
  const effect = item.effectMatch
  const symbol = effect && !source && !imageFirst ? effectSymbol(item.effectCategory + ' ' + item.name) : undefined
  const info = effect ? [item.effectSecondary, effectGroup(item.effectCategory || '').label] : [kinds[item.kind]]
  const label = [item.name, ...info, ...item.tags].filter(Boolean).join(' · ')
  const extensionStart = item.name.lastIndexOf('.')
  const rawFormat = extensionStart > 0 ? item.name.slice(extensionStart + 1).toUpperCase() : kinds[item.kind]
  const format = effect ? item.effectCategory || '效果' : layerFile(item) ? '图层' : rawFormat === 'AELOCPRESET' ? '动画' : rawFormat
  let description = item.tags.join(' · ')
  if (item.kind === 'preset') {
    if (item.presetVideoPath) description = imageFirst ? '动效 · 参考图' : '动效预览'
    else description = imageFirst ? '参考图' : description || '待生成预览'
  }
  return <li className={'library-asset' + (effect ? ' is-effect' : '') + (symbol ? ' is-unrendered' : '')} data-selected={selected || undefined} data-dragging={dragging || undefined}
    data-playing={playing || undefined} data-batch={batch || undefined}
    onPointerEnter={event => { if (event.pointerType !== 'touch') start('hover') }}
    onPointerLeave={stopHover} onPointerCancel={stopHover}
    draggable={!effect && !batch} onDragStart={effect || batch ? undefined : startDrag} onDragEnd={endDrag}>
    <Tip label={label}>
      <button ref={button} type="button" className="library-asset-button" disabled={disabled} aria-pressed={selected}
        aria-label={gallery ? (effect ? '应用效果 ' : layerFile(item) ? '添加图层 ' : '应用预设 ') + item.name : source ? label + '，' + playbackLabel : label}
        onClick={event => {
          if (gallery) {
            if (ready && event.detail <= 1) importAsset()
            return
          }
          if (!batch) start(item.kind === 'preset' ? 'hover' : 'click')
          select()
        }}
        onDoubleClick={batch || gallery ? undefined : item.kind === 'preset' && ready ? importAsset : popOut}
        onBlur={() => { if (video.current) stop(video.current) }}>
        <span className="library-poster" data-kind={item.kind} data-symbol={symbol} aria-hidden="true">
          {image || <Icon name={symbol || kindIcons[item.kind]} />}
          {source && <video key={source} ref={video} className={playing ? 'playing' : undefined}
            preload="none" playsInline muted loop={gallery} draggable={false} onPlaying={() => setPlayingSource(source)}
            onPause={() => setPlayingSource(undefined)} onEnded={event => { setPlayingSource(undefined); stop(event.currentTarget) }} />}
          {!effect && <span className="library-kind-pill ellipsis">{format}</span>}
          {source && <span className="library-play-icon"><Icon name={playing && item.kind !== 'preset' ? 'pause' : 'play'} /></span>}
        </span>
        <span className="library-asset-meta" aria-hidden="true">
          <span className="library-asset-name">{assetName(item)}</span>
          {effect ? <>
            {item.effectSecondary && <span className="library-asset-format">{item.effectSecondary}</span>}
            <span className="fx-origin">{effectGroup(format).label}</span>
          </> : <span className="library-asset-format">{format}{description && ' · ' + description}</span>}
        </span>
      </button>
    </Tip>
    {batch ? <input className="preview-check" type="checkbox" checked={checked} aria-label={'选择 ' + item.name}
      disabled={disabled} onChange={select} /> : <div className="library-asset-actions">
      {gallery && <IconButton icon="fit" className="library-zoom quiet" label={'放大查看 ' + item.name}
        disabled={disabled} onClick={() => { start('hover'); inspectCard() }}>{!generatePreview && '放大'}</IconButton>}
      {generatePreview && <IconButton className="quiet library-generate" icon="spark"
        label={'为 ' + item.name + ' 生成预览'} disabled={disabled || !ready} onClick={generatePreview}>
        {gallery && '生成预览'}</IconButton>}
      {popOut && <IconButton className="quiet" icon="popout"
        label={`拖出浮窗观看 ${item.name}`} disabled={disabled} onClick={popOut} />}
      <IconButton className={item.favorite ? 'library-favorite' : 'library-favorite quiet'} icon="bookmark"
        label={`${item.favorite ? '取消收藏' : '收藏'} ${item.name}`} aria-pressed={item.favorite}
        disabled={disabled} onClick={toggleFavorite} />
      {!gallery && <IconButton className="library-import quiet" icon="import"
        label={effect ? '将效果 ' + item.name + ' 应用到所选图层' : item.kind === 'preset' ? `将预设 ${item.name} 应用到所选图层` : `将 ${item.name} 添加到当前合成时间轴`}
        disabled={!ready || disabled} onClick={importAsset} />}
    </div>}
  </li>
})

type EffectGroup = ReturnType<typeof effectGroup> & { id: string; count: number }

function EffectCategories({ groups, selected, onSelect, locked, open, searching }: {
  groups: EffectGroup[]; selected: string; onSelect(id: string): void
  locked: boolean; open: boolean; searching: boolean
}) {
  const [expanded, setExpanded] = useState<string[]>(() => {
    const brand = effectGroup(selected).brand
    return brand ? [brand] : []
  })
  const [collapsed, setCollapsed] = useState<string[]>([])
  const list = useRef<HTMLElement>(null)
  const revealMatches = searching && (!selected || selected === '*')
  useEffect(() => {
    if (!open) return
    const rail = list.current
    const current = rail?.querySelector('button[aria-pressed=true]')
    if (current) current.scrollIntoView({ block: 'nearest' })
  }, [open, selected, searching])
  const { brands, other } = useMemo(() => {
    const brands = new Map<string, EffectGroup[]>()
    const other: EffectGroup[] = []
    for (const row of groups.slice(2)) {
      if (!row.brand) other.push(row)
      else if (brands.has(row.brand)) brands.get(row.brand)!.push(row)
      else brands.set(row.brand, [row])
    }
    return { brands: [...brands], other }
  }, [groups])

  function category({ id, name, label, count, brand }: EffectGroup) {
    return <button type="button" key={id} disabled={locked} aria-pressed={selected === id}
      data-tip={label} aria-label={label} onClick={() => {
        if (brand && revealMatches && !expanded.includes(brand)) setExpanded(prev => [...prev, brand])
        onSelect(id)
      }}>
      <span>{id === '*' && <Icon name="bookmark" />}{name}</span><em>{count}</em>
    </button>
  }

  return <nav ref={list} id="fx-rail" className="fx-rail" aria-label="效果分类" hidden={!open}>
    {groups.slice(0, 2).map(category)}
    {brands.map(([brand, rows]) => {
      const show = revealMatches ? !collapsed.includes(brand) : expanded.includes(brand)
      const toggle = revealMatches ? setCollapsed : setExpanded
      return <div key={brand} className="fx-family">
        <button type="button" aria-expanded={show} disabled={locked}
          data-active={rows.some(row => row.id === selected) || undefined}
          onClick={() => toggle(list => list.includes(brand) ? list.filter(item => item !== brand) : [...list, brand])}>
          <span>{brand}</span><Icon name={show ? 'down' : 'right'} />
        </button>
        {show && <div>{rows.map(category)}</div>}
      </div>
    })}
    {other.map(category)}
  </nav>
}

export function Library({
  adapter, ready, selection, canRenderPresetPreview = false, openLocalVideo, onAutoSplitVideo, onSendVideoToScene,
  activeSplitJob, reloadRevision = 0, jumpToFolder, onJumpedFolder, onToast, initialCategory = 'all', onCategory,
}: {
  initialCategory?: 'all' | 'preset' | 'effect'; onCategory?: (category: 'all' | 'preset' | 'effect') => void
  adapter: Adapter; ready: boolean; selection: Selection | null; canRenderPresetPreview?: boolean
  openLocalVideo?: (video: LocalFloatingVideo) => void
  onAutoSplitVideo?: (request: AutoSplitRequest) => Promise<void>
  onSendVideoToScene?: (asset: AutoSplitRequest['asset']) => Promise<void>
  activeSplitJob?: Job | null; reloadRevision?: number; jumpToFolder?: string | null
  onJumpedFolder?: () => void; onToast?: (text: string, error?: boolean) => void
}) {
  const [data, setData] = useState<LibraryData>({ directories: {}, items: [] })
  const [category, updateCategory] = useState<LibraryCategory>(initialCategory)
  function setCategory(next: LibraryCategory) {
    updateCategory(next)
    onCategory?.(next === 'preset' || next === 'effect' ? next : 'all')
  }
  const [search, setSearch] = useState('')
  const [order, setOrder] = useState('name')
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid')
  const [folderGridEnabled, setFolderGridEnabled] = useState(true)
  const [activeFolder, setActiveFolder] = useState('')
  const [selectedFolderKey, setSelectedFolderKey] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const tagText = useRef('')
  const [presetName, setPresetName] = useState('')
  const [preferredPreview, setPreferredPreview] = useState(loadPresetAutoPreviewPref)
  const presetAutoPreview = preferredPreview === 'video' && !canRenderPresetPreview ? 'frame' : preferredPreview
  const [source, setSource] = useState<PreviewSource>({ sampleKind: 'text' })
  const { sampleKind, samplePath: sampleVideo, backgroundPath } = source
  const [effects, setEffects] = useState<Asset[]>([])
  const [effectFilter, setEffectFilter] = useState('')
  const [railOpen, setRailOpen] = useState(() => readPreference('ying-effect-rail') !== 'closed')
  const [effectRevision, setEffectRevision] = useState(0)
  const [loadingEffects, setLoadingEffects] = useState(false)
  const [effectNotice, setEffectNotice] = useState('')
  const [batchIds, setBatchIds] = useState<Set<string> | null>(null)
  const [batchIssues, setBatchIssues] = useState<string[]>([])
  const isEffects = category === 'effect'
  const previewPage = category === 'preset' || isEffects
  const [compareTime, setCompareTime] = useState(0.5)
  const [compareSplit, setCompareSplit] = useState(50)
  const [comparison, setComparison] = useState<{ id: string; before: string; after: string }>()
  const [presetSummary, setPresetSummary] = useState<PresetSummary & { key: string }>()
  const [showPresetEffects, setShowPresetEffects] = useState(false)
  const [showPresetWorkshop, setShowPresetWorkshop] = useState(false)
  const [detailExpanded, setDetailExpanded] = useState(false)
  const [splitDrawerOpen, setSplitDrawerOpen] = useState(false)
  const [splitMode, setSplitMode] = useState<'scene' | 'fixed'>('scene')
  const [splitThreshold, setSplitThreshold] = useState(0.32)
  const [splitSeconds, setSplitSeconds] = useState(3)
  const [splitFolderName, setSplitFolderName] = useState('')
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [transcodes, setTranscodes] = useState<Record<string, { path?: string; error?: string }>>({})
  const [detailThumbnail, setDetailThumbnail] = useState<{ item: Asset; url: string | null }>()
  const [previewRevision, setPreviewRevision] = useState(0)
  const [thumbnailRevision, setThumbnailRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState('')
  const [dropActive, setDropActive] = useState(false)
  const [draggingId, setDraggingId] = useState('')
  const pending = useRef(false)
  const needsReload = useRef(false)
  const [reload, setReload] = useState(0)
  const libraryRead = useRef(0)
  const presetMetaCache = useMemo(() => new Map<string, PresetSummary>(), [adapter])
  const cardPlayback = useRef<CardPlayback | null>(null)
  const playbackIntentRef = useRef(0)
  const detailIntent = useRef(0)
  const detailPlayback = useRef<HTMLMediaElement | null>(null)
  const observeCard = useVisibleCards()
  const loadThumbnail = useMemo(() => createThumbnailLoader(adapter), [adapter, thumbnailRevision])
  const directoryKind = category === 'all' || category === 'favorites' || category === 'effect' ? undefined : category
  const targets = selection?.layers ?? []
  const toolbar = useRef<HTMLDivElement>(null)
  const cancelRepair = useRef(false)
  const [repairProgress, setRepairProgress] = useState('')
  useEffect(() => {
    if (!ready || !isEffects) return
    let active = true
    setLoadingEffects(true)
    setEffectNotice('')
    void loadEffects(adapter, () => active).catch(error => ({ items: [], warning: errorText(error) }))
      .then(({ items, warning }) => {
        if (!active) return
        setEffects(items)
        setEffectFilter(prev => prev === '*' || items.some(item => item.effectCategory === prev) ? prev : '')
        setEffectNotice(warning)
        setLoadingEffects(false)
      })
    return () => { active = false }
  }, [adapter, ready, isEffects, effectRevision])
  const locked = busy || (isEffects && loadingEffects)
  const unavailable = !ready || locked

  function closeMenus(except?: EventTarget | null) {
    toolbar.current?.querySelectorAll('details[open]').forEach(menu => {
      if (!except || !menu.contains(except as Node)) menu.removeAttribute('open')
    })
  }
  function changePresetAutoPreview(mode: PresetAutoPreviewMode) {
    setPreferredPreview(mode)
    closeMenus()
    writePreference(presetPreviewPrefKey, mode)
  }

  // 老版本只有 directories。新版本中它包含从“全部”继承的路径，只显示 folderLists 的实际绑定。
  const boundFolders = useMemo(() => {
    const scopes: FolderScope[] = directoryKind ? [directoryKind] : ['all', 'video', 'image', 'audio', 'preset']
    const entries: { scope: FolderScope; path: string }[] = []
    for (const scope of scopes) {
      const paths = data.folderLists ? data.folderLists[scope] : scope !== 'all' ? [data.directories[scope]] : []
      for (const path of paths ?? []) if (path) entries.push({ scope, path })
    }
    return entries
  }, [data.directories, data.folderLists, directoryKind])

  const stopCard = useCallback((video?: HTMLVideoElement, hoverOnly = false) => {
    const current = cardPlayback.current
    if (!current || (video && current.video !== video) || (hoverOnly && current.mode !== 'hover')) return
    cardPlayback.current = null
    current.video.pause()
    if (current.mode === 'hover' && current.video.readyState >= HTMLMediaElement.HAVE_METADATA) current.video.currentTime = 0
  }, [])

  function pausePreviews() {
    stopCard()
    detailPlayback.current?.pause()
  }

  useEffect(() => {
    const outside = (event: Event) => closeMenus(event.target)
    const stopHover = () => stopCard(undefined, true)
    const visibilityChanged = () => { if (document.hidden) pausePreviews() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    document.addEventListener('visibilitychange', visibilityChanged)
    window.addEventListener('blur', stopHover)
    return () => {
      cancelRepair.current = true
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      document.removeEventListener('visibilitychange', visibilityChanged)
      window.removeEventListener('blur', stopHover)
    }
  }, [stopCard])

  const playCard = useCallback((video: HTMLVideoElement, mode: CardPlayback['mode']) => {
    const current = cardPlayback.current
    if (current?.video !== video) stopCard()
    else if (mode === 'hover') return
    else if (current.mode === 'click' && !video.ended) return stopCard(video)
    detailPlayback.current?.pause()
    const playback = { video, mode, intent: ++playbackIntentRef.current }
    cardPlayback.current = playback
    video.muted = mode === 'hover'
    video.loop = mode === 'hover'
    video.playsInline = true
    void video.play().catch(error => {
      if (cardPlayback.current !== playback) return
      stopCard(video)
      if (mode === 'click') setFailure('无法播放此视频。')
      else console.warn('Cannot play card preview', error)
    })
  }, [stopCard])

  // 写操作和新通知都会作废在途读取。只有最新 GET 成功后，才消费待刷新的通知和待核实的保存。
  const readLibrary = useCallback(async (manual = false) => {
    if (pending.current) return
    const stamp = ++libraryRead.current
    try {
      const result = await withTimeout(adapter.request<LibraryData>('/library', 'GET', undefined, { timeoutMs: 8000 }), 8000)
      if (stamp !== libraryRead.current) return
      needsReload.current = false
      setData(result)
      if (manual) reloadPresetPreview(true)
    } catch (error) {
      if (stamp === libraryRead.current) setFailure(errorText(error))
    }
  }, [adapter])

  useEffect(() => {
    if (!ready) return
    needsReload.current = true
    void readLibrary()
    return () => { ++libraryRead.current }
  }, [readLibrary, ready, reloadRevision, reload])

  useEffect(() => {
    const event = 'com.aelocalizer.cep.cache-cleared'
    function invalidateCache() {
      setThumbnailRevision(increment)
      setReload(increment)
    }
    window.addEventListener(event, invalidateCache)
    const unsubscribe = onPanelEvent(event, invalidateCache)
    return () => { window.removeEventListener(event, invalidateCache); unsubscribe() }
  }, [])

  useEffect(() => {
    if (!jumpToFolder) return
    setBatchIds(null)
    setCategory('all')
    setSearch('')
    openFolder(jumpToFolder)
    onJumpedFolder?.()
  }, [jumpToFolder, onJumpedFolder])

  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (toolbar.current?.querySelector('details[open]')) return closeMenus()
      const target = event.target as HTMLElement | null
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return
      if (selectedId) inspect()
      else setActiveFolder('')
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [selectedId])

  // 先按未搜索的分类全量计算文件夹列表，防止搜索无结果时隐式跳出当前文件夹
  const baseCategoryItems = useMemo(() => {
    const results = isEffects ? effects.filter(item => !effectFilter || (effectFilter === '*'
      ? item.favorite : item.effectCategory === effectFilter)) : data.items.filter(item =>
      (!directoryKind || item.kind === directoryKind) && (category !== 'favorites' || item.favorite))
    return results.sort((left, right) => order === 'recent' ? right.modified - left.modified : compareAssetNames(left.name, right.name))
  }, [data.items, category, directoryKind, order, isEffects, effects, effectFilter])

  const allFolderGroups = useMemo(() => {
    if (isEffects) return []
    const groups = new Map<string, FolderGroup>()
    for (const item of baseCategoryItems) {
      const key = assetFolderKey(item)
      const group: FolderGroup = groups.get(key) ?? { key, name: assetFolderLabel(item), items: [], kinds: [] }
      if (!group.items.length) groups.set(key, group)
      group.items.push(item)
      if (!group.kinds.includes(item.kind)) group.kinds.push(item.kind)
    }
    return [...groups.values()].sort((a, b) => compareFolderNames(a.name, b.name))
  }, [baseCategoryItems, isEffects])

  const activeFolderObj = useMemo(() => {
    const key = activeFolder.toLowerCase()
    return key ? allFolderGroups.find(group => group.key.toLowerCase() === key) : undefined
  }, [activeFolder, allFolderGroups])
  const effectiveFolder = activeFolderObj?.key

  // 首次搜索才索引当前目录，分隔符避免匹配跨字段的文本。
  const searchText = useMemo(() => cacheByItem((item: Asset) =>
    [item.name, item.effectMatch, item.effectNative, item.effectTitle?.en, item.effectTitle?.zh,
      item.effectSecondary, item.effectNative && displayEffect(item.effectNative),
      item.effectCategory, item.effectCategory && effectGroup(item.effectCategory).label, assetFolderLabel(item), ...item.tags]
      .join('\0').toLocaleLowerCase()), [])
  const query = search.trim().toLocaleLowerCase()
  const groups = useMemo(() => {
    const counts = new Map<string, number>([['', 0], ['*', 0]])
    for (const item of effects) {
      if (query && !searchText(item).includes(query)) continue
      const key = item.effectCategory!
      counts.set(key, (counts.get(key) || 0) + 1)
      counts.set('', counts.get('')! + 1)
      if (item.favorite) counts.set('*', counts.get('*')! + 1)
    }
    if (effectFilter && !counts.has(effectFilter)) counts.set(effectFilter, 0)
    const rows = [...counts].map(([id, count]) => ({ id, count, ...effectGroup(id === '' ? '全部效果' : id === '*' ? '收藏' : id) }))
    return rows.slice(0, 2).concat(rows.slice(2).sort((a, b) => a.label.localeCompare(b.label, 'zh-CN', { numeric: true })))
  }, [effects, query, searchText, effectFilter])
  const activeGroup = groups.find(group => group.id === effectFilter)
  const visible = useMemo(() => {
    const items = activeFolderObj?.items ?? baseCategoryItems
    if (!query) return items
    return items.filter(item => searchText(item).includes(query))
  }, [baseCategoryItems, activeFolderObj, query, searchText])

  // 单目录预设直接展示卡片。
  const folderView = category !== 'favorites' && allFolderGroups.length > (category === 'preset' ? 1 : 0) && !effectiveFolder && !query
  const showBigFolderGrid = !batchIds && folderGridEnabled && folderView
  const batchItems = useMemo(() => batchIds ? visible.filter(row => batchIds.has(row.id)) : [], [batchIds, visible])
  const [cardLimit, setCardLimit] = useState(CARD_BATCH)
  const remaining = (showBigFolderGrid ? allFolderGroups : visible).length - cardLimit
  const resultsPane = useRef<HTMLElement>(null)
  const loadMore = () => setCardLimit(current => current + CARD_BATCH)
  useEffect(() => {
    if (cardLimit !== CARD_BATCH) setCardLimit(CARD_BATCH)
    if (resultsPane.current) resultsPane.current.scrollTop = 0
  }, [category, search, effectFilter, effectiveFolder, showBigFolderGrid])

  const selected = useMemo(() => !showBigFolderGrid && selectedId
    ? visible.find(item => item.id === selectedId) : undefined, [visible, selectedId, showBigFolderGrid])
  const selectedKey = selected ? assetVersionKey(selected) : ''
  const selectedVideo = selected?.kind === 'video'
  const preset = selected?.kind === 'preset' ? selected : undefined
  const { presetVideoPath: linkedVideoPath, presetImagePath: linkedImagePath } = preset ?? {}
  const imageFirst = preset && prefersImage(preset)
  const linkedKey = (linkedVideoPath || linkedImagePath) && JSON.stringify([selectedId, linkedVideoPath, linkedImagePath, imageFirst])
  const currentPreview = linkedKey && preview?.key === linkedKey ? preview : null
  const detailError = currentPreview?.error || (selectedVideo && transcodes[selectedKey]?.error)
  const player = preset ? currentPreview?.asset : selectedVideo ? undefined : selected
  const summary = presetSummary?.key === selectedKey && (presetSummary.effects.length || presetSummary.transformCount || presetSummary.layer)
    ? presetSummary : undefined
  const createsLayer = presetSummary?.key === selectedKey ? !!summary?.layer : layerFile(preset)

  useEffect(() => {
    if (activeFolder && !effectiveFolder && data.items.length > 0) setActiveFolder('')
  }, [activeFolder, data.items.length, effectiveFolder])

  useEffect(() => {
    setSplitDrawerOpen(false)
    if (selected?.kind === 'video') setSplitFolderName(defaultSplitFolderName(selected.name))
  }, [selected?.id, selected?.kind, selected?.name])

  useEffect(() => {
    if (!ready || !preset || !customPreset(preset)) return
    const cached = presetMetaCache.get(selectedKey)
    if (cached) return setPresetSummary({ key: selectedKey, ...cached })
    let active = true
    void readPreset(preset).then(data => {
      if (!active) return
      const { effects = [], transforms = [], layer } = data
      const names = effects.map(item => item.name || item.matchName || '').filter(Boolean)
      const summary = { effects: names, transformCount: transforms.length, layer, keyCount: countPresetKeys(data) }
      presetMetaCache.set(selectedKey, summary)
      setPresetSummary({ key: selectedKey, ...summary })
    }).catch(error => console.warn('Cannot read preset summary', preset.path, error))
    return () => { active = false }
  }, [adapter, ready, selectedKey])

  useEffect(() => {
    if (!ready || !preset || !linkedKey) return
    let active = true
    void adapter.request<AssetPreview>('/library/preview', 'POST', previewId(preset)).then(asset => {
      if (active) setPreview({ key: linkedKey, asset })
    }, error => {
      if (active) setPreview({ key: linkedKey, error: errorText(error) })
    })
    return () => { active = false }
  }, [adapter, linkedKey, previewRevision, ready])

  useEffect(() => {
    if (!ready || (selected?.kind !== 'image' && selected?.kind !== 'video')) return
    return loadThumbnail(selected, url => setDetailThumbnail({ item: selected, url }), selected.kind === 'image' ? 960 : 640)
  }, [loadThumbnail, ready, selected])
  const thumbnailUrl = detailThumbnail?.item === selected ? detailThumbnail?.url : undefined
  const detailImageUrl = selected?.kind === 'image'
    ? thumbnailUrl || (selected.size > 0 && selected.size <= 1_500_000 ? adapter.assetUrl(selected.path) : undefined)
    : currentPreview?.asset && (currentPreview.asset.mediaKind === 'image' || currentPreview.asset.kind === 'image')
      ? adapter.assetUrl(currentPreview.asset.path) : undefined

  function operation<Args extends unknown[]>(task: (...args: Args) => Promise<void>) {
    return async (...args: Args) => {
      if (pending.current) return
      closeMenus()
      pending.current = true
      ++libraryRead.current
      setBusy(true)
      setFailure('')
      setMessage('')
      try { await task(...args) }
      catch (error) {
        const text = errorText(error)
        setFailure(text)
        onToast?.(text, true)
      } finally {
        pending.current = false
        setBusy(false)
        if (needsReload.current) setReload(increment)
      }
    }
  }

  function notify(message: string, warning?: string) {
    const text = warning ? `${message} ${warning}` : message
    setMessage(text)
    onToast?.(text)
  }

  const newerCardPlaying = () => (cardPlayback.current?.intent ?? 0) > detailIntent.current

  function inspect(item?: Asset, id = item?.id ?? '') {
    setSelectedId(id)
    setSplitDrawerOpen(false)
    setShowPresetEffects(false)
    setPreview(null)
    if (!id) return
    detailIntent.current = ++playbackIntentRef.current
    setSource(savedSample(item))
    setComparison(undefined)
    tagText.current = item?.tags.join('，') || ''
    setMessage('')
  }

  const bindDetail = useCallback((media: HTMLMediaElement | null) => { detailPlayback.current = media }, [])
  function playDetail(event: { currentTarget: HTMLMediaElement }) {
    if (document.hidden || (preset && newerCardPlaying())) event.currentTarget.pause()
    else stopCard()
  }

  function toggleBatchItem(id: string, removeOnly = false) {
    setBatchIds(current => {
      if (!current) return null
      const next = new Set(current)
      if (!next.delete(id) && !removeOnly) next.add(id)
      return next
    })
  }

  function select(item: Asset) {
    if (batchIds) toggleBatchItem(item.id)
    else inspect(selectedId === item.id ? undefined : item)
  }

  function selectCategory(next: LibraryCategory) {
    if (next === category) return
    setBatchIds(null)
    setBatchIssues([])
    setMessage('')
    setFailure('')
    if (isEffects || next === 'effect') setSearch('')
    setSource(savedSample())
    openFolder('')
    setCategory(next)
  }

  useEffect(() => {
    if (initialCategory !== 'all' || category === 'preset' || category === 'effect') selectCategory(initialCategory)
  }, [initialCategory])

  function inspectCard(item: Asset) {
    inspect(item)
    setDetailExpanded(true)
  }

  function stepPreview(direction: number) {
    if (!selected || !visible.length) return
    const index = visible.indexOf(selected)
    inspect(visible[(index + direction + visible.length) % visible.length])
  }

  function openFolder(folderKey: string) {
    setActiveFolder(folderKey)
    setSelectedFolderKey(folderKey)
    inspect()
  }

  function reloadPresetPreview(thumbnails = false) {
    if (thumbnails) setThumbnailRevision(increment)
    setPreview(null)
    setPreviewRevision(increment)
  }

  function publishPreview(updated: PreviewUpdate) {
    if (!('item' in updated)) return setData(updated)
    const { item } = updated
    // 单项回执不含目录、译名，已清除的样本和背景也会被省略。
    const merge = (row: Asset) => row.id === item.id ? {
      ...row, ...item, name: item.effectMatch ? row.name : item.name,
      samplePath: item.samplePath, backgroundPath: item.backgroundPath,
    } : row
    if (item.effectMatch) setEffects(rows => rows.map(merge))
    else setData(current => ({ ...current, items: current.items.map(merge) }))
  }

  async function pickFiles(kind: string, options?: object) {
    const { paths } = await adapter.host<{ paths: string[] }>('pickFiles', { kind, ...options })
    return paths
  }

  async function changeLibrary(route: string, body: object) {
    publishPreview(await adapter.request<PreviewUpdate>(route, 'POST', body))
  }

  const choose = operation(async () => {
    const paths = await pickFiles(category === 'preset' ? 'preset' : 'media', { multiple: true })
    if (paths.length) await changeLibrary('/library/add', { paths })
  })

  const saveNativeFfx = operation(async () => {
    await adapter.host('saveFfxPreset')
    notify('已唤起 AE 原生「保存动画预设 (.ffx)」对话框。')
  })

  const changeFolder = operation(async (scope: FolderScope, removed?: string) => {
    const path = removed ?? (await pickFiles('folder', scope === 'all' ? {} : { category: scope }))[0]
    if (!path) return
    const route = removed ? '/library/folders/remove' : '/library/folders/add'
    await changeLibrary(route, { category: scope, path })
    if (removed && activeFolder.toLowerCase() === path.toLowerCase()) setActiveFolder('')
    const name = folderBaseName(path)
    notify(removed ? `已移除「${name}」目录绑定（本地文件保留）。` : `已添加文件夹「${name}」。`)
  })

  function revealPath(targetPath: string) {
    void adapter.request('/library/reveal', 'POST', { path: targetPath })
      .catch(error => setFailure(errorText(error)))
  }

  async function readPreset({ id, path }: PresetTarget) {
    const { preset } = await adapter.request<{ preset: ParsedLayerPreset }>('/library/presets/read', 'POST', { id, path })
    return preset
  }

  async function previewRecipe(item: PresetTarget, preset?: object) {
    if (item.effectMatch) return { effectMatch: item.effectMatch }
    return customPreset(item) ? { preset: preset ?? await readPreset(item) } : { presetPath: item.path }
  }

  async function renderPaths(extension: 'avi' | 'png', count = 1) {
    const { paths } = await adapter.request<{ paths: string[] }>('/workspace/paths', 'POST', { count, extension })
    return paths
  }

  async function generateMedia(item: PresetTarget, video: boolean, sample: PreviewSource | 'currentFrame', preset?: object) {
    const recipe = sample === 'currentFrame' ? {} : await previewRecipe(item, preset)
    const paths = await renderPaths(video ? 'avi' : 'png')
    const rendered = await adapter.host<{ path: string; warnings?: string[] }>(video ? 'renderPresetPreview' : 'capturePresetFrame', {
      ...recipe, ...(sample === 'currentFrame' ? { sampleKind: sample } : sample),
      outputPath: paths[0], ...(video ? { duration: 2 } : {}),
    })
    const updated = await adapter.request<PreviewUpdate>(video ? '/library/render-preset-preview' : '/library/save-preset-image', 'POST', {
      ...previewId(item), rawPath: rendered.path, compact: true, source: sample === 'currentFrame' ? undefined : sample,
    })
    if (!rendered.warnings?.length) return updated
    return { ...updated, cleanupWarning: [...rendered.warnings, updated.cleanupWarning].filter(Boolean).join('；') }
  }

  const saveSelectedLayerPreset = operation(async (includeLayer = false) => {
    const frozen = includeLayer ? await adapter.selection('layer') : undefined
    if (frozen && (frozen.layers.length !== 1 || frozen.layers[0].id !== targets[0]?.id ||
        frozen.composition?.id !== selection?.composition?.id || frozen.project.sessionId !== selection?.project.sessionId)) {
      throw new Error('所选图层已变化，请核对后重新保存。')
    }
    const { layerName, preset, effectCount, transformCount } = await adapter.host<{
      layerName: string; effectCount: number; transformCount: number; preset: ParsedLayerPreset
    }>('captureLayerPreset', includeLayer ? { includeLayer, selection: frozen } : {})
    if (includeLayer && (!preset.layer || preset.version !== 2)) throw new Error('请重新打开面板后保存图层，当前 AE 桥尚未更新。')
    const name = presetName.trim() || layerName || '图层预设'
    const { library, savedId: id, savedPath: path } = await adapter.request<{
      library: LibraryData; savedPath: string; savedId: string
    }>('/library/presets/save', 'POST', { name, preset })
    let updated: PreviewUpdate = library
    let status = ''
    const modes = presetAutoPreview === 'video' ? ['video', 'frame'] : presetAutoPreview === 'frame' ? ['frame'] : []
    for (const mode of modes) {
      const video = mode === 'video'
      try {
        updated = await generateMedia({ id, path }, video, video ? { sampleKind: 'selectedLayer' } : 'currentFrame', preset)
        status += video ? '，并已自动渲染 2 秒动态参考预览' : (status ? '，已' : '，并已') + '自动截取当前帧参考图'
        break
      } catch (error) {
        const { code, outcomeUnknown } = error as OperationError
        // 保存结果不明时只回读核对，不能重放写入或再操作 AE。
        if (outcomeUnknown && code !== 'undo_required') {
          needsReload.current = true
          status = `，但${video ? '预览' : '参考图'}结果待确认，请刷新核对后再决定是否重新生成`
          break
        }
        status += `，${video ? '动效' : '参考图'}生成失败（${errorText(error)}）`
        if (code === 'undo_required') break
      }
    }
    if ('item' in updated) setData(library)
    publishPreview(updated)
    setPresetName('')
    inspect('item' in updated ? updated.item : updated.items.find(item => item.id === id), id)
    reloadPresetPreview(true)
    const keyCount = countPresetKeys(preset)
    const parts = [includeLayer && '含图层', effectCount && `${effectCount} 个效果`, keyCount && `${keyCount} 个关键帧`,
      !includeLayer && !keyCount && transformCount && `${transformCount} 项变换动画`].filter(Boolean)
    notify(`已保存图层预设「${name}」${parts.length ? `（${parts.join('、')}）` : ''}${status}。`,
      [formatSkippedEntries(preset.skipped), updated.cleanupWarning].filter(Boolean).join(' '))
  })

  const update = operation((item: Asset, change: { favorite?: boolean; tags?: string[] }) =>
    changeLibrary('/library/update', { ...previewId(item), ...change }))

  const openPreview = operation(async (item: Asset) => {
    const key = assetVersionKey(item)
    const setResult = (result: { path?: string; error?: string }) => setTranscodes(prev => ({ ...prev, [key]: result }))
    setResult({})
    try {
      const { path } = await adapter.request<AssetPreview>('/library/preview', 'POST', { id: item.id })
      setResult({ path })
    } catch (error) {
      setResult({ error: errorText(error) })
      throw error
    }
  })

  const selectSample = operation(async (value: string) => {
    let next: PreviewSource
    if (value === 'browse' || value === 'background' || value.startsWith('video:')) {
      const background = value === 'background'
      const path = value.startsWith('video:') ? value.slice(6)
        : (await pickFiles(background ? 'image' : 'sample', { multiple: false }))[0]
      if (!path) return
      // 单独核对新路径，旧背景或素材失效时仍可逐个替换。
      const checked = await adapter.request<PreviewSource>('/library/preview-source', 'POST', background
        ? { sampleKind: 'text', backgroundPath: path }
        : { sampleKind: 'video', samplePath: path }, { retryable: true })
      next = background ? { ...source, backgroundPath: checked.backgroundPath }
        : { ...source, sampleKind: 'video', samplePath: checked.samplePath }
    } else if (value === 'clearBackground') next = { ...source, backgroundPath: undefined }
    else next = { ...source, sampleKind: value as PresetSample, samplePath: undefined }
    setComparison(undefined)
    setSource(next)
  })

  function comparisonError() {
    setComparison(undefined)
    setFailure('无法读取预览帧，请重新生成对比。')
  }
  const comparePreset = operation(async (item: Asset) => {
    setComparison(undefined)
    const recipe = await previewRecipe(item)
    // 比较图只保存在可清理的临时渲染目录，关联的成片与封面保持原样。
    const paths = await renderPaths('png', 2)
    const warnings = new Set<string>()
    for (const [index, outputPath] of paths.entries()) {
      const frame = await adapter.host<{ warnings?: string[] }>('capturePresetFrame',
        { ...recipe, ...source, beforePreset: index === 0, timeOffset: compareTime, outputPath })
      frame.warnings?.forEach(message => warnings.add(message))
    }
    if (warnings.size) notify([...warnings].join('；'))
    setCompareSplit(50)
    setComparison({ id: item.id, before: adapter.assetUrl(paths[0]), after: adapter.assetUrl(paths[1]) })
  })

  const generatePreview = operation(async (item: Asset, video: boolean = presetAutoPreview === 'video') => {
    const result = await generateMedia(item, video, selectedId === item.id ? source : savedSample(item))
    publishPreview(result)
    reloadPresetPreview(true)
    notify(video ? '已自动渲染并保存 2 秒循环预览，下次打开直接展示参考画面。' : '已快速截取并保存预设参考图。', result.cleanupWarning)
  })

  const presetFile = operation(async (item: Asset, action: 'export' | 'link') => {
    const [path] = action === 'export' ? await pickFiles('folder') : await pickFiles('video', { multiple: false })
    if (!path) return
    if (action === 'export') {
      const result = await adapter.request<{ folder: string; paths: string[] }>('/library/presets/export', 'POST', { id: item.id, directory: path })
      notify('已导出 ' + result.paths.length + ' 个文件到 ' + result.folder)
    } else {
      await changeLibrary('/library/update', { id: item.id, presetVideoPath: path })
      reloadPresetPreview(true)
      notify('已为预设关联本地预览视频。')
    }
  })

  const renderBatch = operation(async (mode: 'repair' | 'video' | 'frame') => {
    const repair = mode === 'repair'
    const rows = repair ? visible : batchItems
    const video = repair ? presetAutoPreview === 'video' : mode === 'video'
    const issues: string[] = []
    let count = 0
    cancelRepair.current = false
    setBatchIssues([])
    pausePreviews()
    try {
      for (const [index, item] of rows.entries()) {
        if (cancelRepair.current) break
        const progress = (index + 1) + ' / ' + rows.length + ' · ' + item.name
        if (repair && (item.presetVideoPath || item.presetImagePath)) {
          setRepairProgress('检查预览 ' + progress)
          try {
            await adapter.request('/library/preview', 'POST', previewId(item))
            continue
          } catch (error) {
            if (!['preset_video_missing', 'preset_image_missing'].includes((error as OperationError).code || '')) throw error
          }
        }
        if (cancelRepair.current) break
        setRepairProgress((video ? '渲染动效 ' : '生成参考图 ') + progress)
        try {
          const updated = await generateMedia(item, video, repair ? savedSample(item) : source)
          publishPreview(updated)
          count++
          if (updated.cleanupWarning) issues.push(item.name + ' · ' + updated.cleanupWarning)
          if (!repair) toggleBatchItem(item.id, true)
        } catch (error) {
          const failure = error as OperationError
          // 仅单项不兼容时继续。取消渲染、队列恢复失败和未知写入结果都必须中止。
          const recoverable = ['effect_unavailable', 'unsupported_layer', 'invalid_preset', 'asset_missing']
          if (failure.outcomeUnknown || !recoverable.includes(failure.code || '')) throw error
          issues.push(item.name + ' · ' + errorText(error))
        }
      }
      notify((cancelRepair.current ? '已停止，' : '') + (repair ? '已补齐 ' : '已生成 ') + count + ' 个预览。')
    } catch (error) {
      if ((error as OperationError).outcomeUnknown) {
        needsReload.current = true
        if (isEffects) setEffectRevision(increment)
      }
      throw new Error('已生成 ' + count + ' 个预览，队列中止。' + errorText(error))
    } finally {
      setBatchIssues(issues)
      setRepairProgress('')
      if (count) reloadPresetPreview()
    }
  })

  function refreshLibrary() {
    setFailure('')
    if (isEffects) setEffectRevision(increment)
    else void readLibrary(true)
  }

  const useAsset = operation(async (item: Asset) => {
    if (item.kind !== 'preset') {
      const { addedToComp } = await adapter.host<{ addedToComp?: number }>('importFiles', { paths: [item.path], addToComp: true })
      return notify(addedToComp ? '已添加到当前合成时间轴。' : '已导入 AE 项目面板（请打开合成以自动入轨）。')
    }
    const selection = await adapter.selection('layer')
    if (!selection.layers.length && !customPreset(item)) throw new Error('请在 AE 中选择图层。')
    if (!item.effectMatch && !customPreset(item)) {
      const { applied } = await adapter.host<{ applied: number }>('applyPreset', { path: item.path, selection })
      return notify(`已为 ${applied} 个图层载入预设。`)
    }
    const preset: ParsedLayerPreset = item.effectMatch
      ? { version: 1, effects: [{ matchName: item.effectMatch, properties: [] }], transforms: [] }
      : await readPreset(item)
    if (preset.layer && !selection.composition) throw new Error('请先打开接收图层的合成。')
    if (!preset.layer && !selection.layers.length) throw new Error('请在 AE 中选择图层。')
    const { applied, effectsAdded, skipped, addedLayer } = await adapter.host<{
      applied: number; effectsAdded?: number; skipped?: PresetSkipEntry[]; addedLayer?: string
    }>('applyLayerPreset', { preset, selection })
    const skippedText = formatSkippedEntries(skipped)
    if (item.effectMatch) {
      if (!applied) throw new Error(`所选图层无法添加「${item.name}」。${skippedText}`)
      notify(`已为 ${applied} 个图层添加「${item.name}」${skippedText}。`)
    } else if (addedLayer) {
      notify(`已在播放头添加图层「${addedLayer}」${skippedText}。`)
    } else if (applied) {
      notify(`已为 ${applied} 个图层应用预设${effectsAdded ? `，添加 ${effectsAdded} 个效果` : ''}${skippedText}。`)
    } else setFailure(`未能向所选图层写入预设${skippedText || '（请检查目标图层是否锁定或属性维度是否分离）'}。`)
  })

  function popOutVideo(item: Asset) {
    pausePreviews()
    inspect()
    openLocalVideo?.({
      id: item.id, title: item.name, path: item.path, previewPath: transcodes[assetVersionKey(item)]?.path,
      poster: selected === item ? thumbnailUrl || undefined : undefined,
    })
  }

  const startAutoSplit = operation(async (item: Asset) => {
    if (!onAutoSplitVideo) return
    const targetName = splitFolderName.trim() || defaultSplitFolderName(item.name)
    await onAutoSplitVideo({
      asset: { id: item.id, name: item.name, path: item.path },
      mode: splitMode, threshold: splitThreshold, seconds: splitSeconds, folderName: targetName,
    })
    setSplitDrawerOpen(false)
    notify(`已启动自动分割，完成后将自动创建「${targetName}」文件夹并放入全部片段。`)
  })

  function dragFile(event: DragEvent, item: Asset) {
    const beginNativeDrag = adapter.startNativeDrag
    setDraggingId(item.id)
    if (item.kind !== 'preset' && event.isTrusted && (event.buttons & 1) !== 0 && beginNativeDrag) {
      event.preventDefault()
      void beginNativeDrag(item.path).catch(error => setFailure(errorText(error)))
        .finally(() => setDraggingId(current => current === item.id ? '' : current))
      return
    }
    const url = adapter.assetUrl(item.path)
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData('com.adobe.cep.dnd.file.0', item.path)
    event.dataTransfer.setData('text/uri-list', url)
    event.dataTransfer.setData('DownloadURL', dragMedia[item.kind] + ':' + item.name.replace(/:/g, '') + ':' + url)
  }

  const importDropped = operation(async (paths: string[]) => {
    await changeLibrary('/library/add', { paths })
    if (paths.every(path => /\.(?:ffx|aelocpreset)$/i.test(path))) setCategory('preset')
    else if (previewPage || category === 'favorites') setCategory('all')
    setBatchIds(null)
    inspect()
  })

  function handleFileDrag(event: DragEvent) {
    if (!Array.from(event.dataTransfer.types).includes('Files')) return
    const dropped = event.type === 'drop'
    if (!dropped && (!ready || busy)) return
    event.preventDefault()
    if (!dropped) {
      event.dataTransfer.dropEffect = 'copy'
      return setDropActive(true)
    }
    setDropActive(false)
    if (!ready || busy) return
    const paths = Array.from(event.dataTransfer.files, (file: CepFile) => file.path || '')
    if (!paths.length || paths.includes('')) return setFailure('无法读取拖入文件的本地路径，请使用添加按钮。')
    void importDropped(paths)
  }

  // 每个素材的回调复用到条目失效，点击时取最近一次提交的选择、路径与宿主方法。
  const actions = { select, inspectCard, popOutVideo, update, useAsset, dragFile, generatePreview, openFolder, revealPath }
  const cardActions = useRef(actions)
  useLayoutEffect(() => { cardActions.current = actions })
  const canPopOut = Boolean(openLocalVideo)
  const makeCard = useMemo(() => cacheByItem((item: Asset) => {
    const path = item.kind === 'video' ? transcodes[assetVersionKey(item)]?.path || item.path : item.presetVideoPath
    return {
      source: path ? adapter.assetUrl(path) : undefined,
      select: () => cardActions.current.select(item),
      inspectCard: () => cardActions.current.inspectCard(item),
      popOut: item.kind === 'video' && canPopOut ? () => cardActions.current.popOutVideo(item) : undefined,
      generatePreview: item.kind === 'preset' && !item.presetImagePath && !item.presetVideoPath
        ? () => cardActions.current.generatePreview(item) : undefined,
      toggleFavorite: () => cardActions.current.update(item, { favorite: !item.favorite }),
      importAsset: () => cardActions.current.useAsset(item),
      startDrag: (event: DragEvent) => { stopCard(); cardActions.current.dragFile(event, item) },
      endDrag: () => setDraggingId(''),
    }
  }), [adapter, canPopOut, stopCard, transcodes])

  const makeFolder = useMemo(() => cacheByItem((group: FolderGroup) => ({
    onSelect: () => setSelectedFolderKey(group.key),
    onOpen: () => cardActions.current.openFolder(group.key),
    onReveal: () => cardActions.current.revealPath(group.key),
  })), [])

  const cards = useMemo(() => showBigFolderGrid
    ? allFolderGroups.slice(0, cardLimit).map(group => <FolderCard key={group.key} group={group} selected={selectedFolderKey === group.key}
        observe={observeCard} loadThumbnail={loadThumbnail} {...makeFolder(group)} />)
    : visible.slice(0, cardLimit).map(item => {
        const checked = batchIds?.has(item.id)
        return <AssetButton key={item.id} item={item} {...makeCard(item)} gallery={previewPage && !batchIds}
          selected={checked ?? (selectedId === item.id)} checked={checked} dragging={draggingId === item.id}
          disabled={locked} ready={ready} observe={observeCard} loadThumbnail={loadThumbnail}
          play={playCard} stop={stopCard} />
      }), [showBigFolderGrid, allFolderGroups, selectedFolderKey, visible, cardLimit, batchIds, selectedId, draggingId,
        locked, ready, previewPage, observeCard, loadThumbnail, playCard, stopCard, makeCard, makeFolder])

  const unavailableSample = unavailable || (sampleKind === 'selectedLayer' && !targets.length && !createsLayer)
  const sampleChanged = preset && (sampleKind !== savedSample(preset).sampleKind ||
    sampleVideo !== preset.samplePath || backgroundPath !== preset.backgroundPath)
  const showSamples = Boolean(batchIds || preset)
  const sampleOutsideLibrary = useMemo(() => sampleVideo && !data.items.some(row => row.path === sampleVideo), [sampleVideo, data.items])
  const sampleOptions = useMemo(() => showSamples && (['video', 'image'] as const).map(kind => {
    const rows = data.items.filter(row => row.kind === kind)
    return rows.length > 0 && <optgroup key={kind} label={'素材库' + kinds[kind]}>
      {rows.map(row => <option key={row.id} value={'video:' + row.path}>{row.name}</option>)}
    </optgroup>
  }), [showSamples, data.items])
  const sampleControls = showSamples && <>
    <div className="preset-preview-row preset-sample-row">
      <select aria-label="示例素材类型" value={sampleKind === 'video' ? 'video:' + sampleVideo : sampleKind}
        disabled={unavailable} onChange={event => void selectSample(event.target.value)}>
        <option value="text">示例文字</option>
        <option value="shape">示例形状</option>
        <option value="selectedLayer">{createsLayer ? '预设图层' : '所选图层'}</option>
        <option value="browse">＋ 选择图片或视频…</option>
        {sampleOutsideLibrary && sampleVideo && <option value={'video:' + sampleVideo}>{folderBaseName(sampleVideo)}</option>}
        {sampleOptions}
      </select>
      <IconButton icon="file" className="quiet" label="更换预览主素材（图片或视频）" disabled={unavailable}
        onClick={() => void selectSample('browse')}>换素材</IconButton>
      <IconButton icon="image" className="quiet" label="选择底层背景图片" disabled={unavailable}
        onClick={() => void selectSample('background')}>{backgroundPath ? '换背景' : '加背景'}</IconButton>
    </div>
    {backgroundPath && <div className="preset-preview-row preset-bg-chip">
      <small className="ellipsis" data-tip={backgroundPath}>背景 · {folderBaseName(backgroundPath)}</small>
      <IconButton icon="close" label="移除预览背景" className="quiet" disabled={locked}
        onClick={() => void selectSample('clearBackground')} />
    </div>}
  </>

  const tagForm = selected && <form key={selected.id} className="module-fields library-tag-form" onSubmit={event => {
    event.preventDefault()
    void update(selected, { tags: tagText.current.split(/[,，]/).map(tag => tag.trim()).filter(Boolean) })
  }}>
    <label className="sr-only" htmlFor="asset-tags">素材标签</label>
    <input id="asset-tags" placeholder="添加标签（逗号分隔）" defaultValue={tagText.current} onChange={event => { tagText.current = event.target.value }} />
    <IconButton type="submit" icon="save" className="quiet" label="保存标签" disabled={busy} />
  </form>

  const canSavePreset = ready && !busy && targets.length === 1
  const allChecked = visible.length > 0 && batchItems.length === visible.length
  const renderDisabled = unavailableSample || (!!batchIds && !batchItems.length)
  const renderActions = showSamples && <>
    <IconButton icon="spark" className={batchIds ? 'primary' : undefined} disabled={renderDisabled || !canRenderPresetPreview}
      label={batchIds ? '为已勾选项渲染 2 秒动效' : '隔离合成自动渲染 2 秒循环动态预览并保存'}
      onClick={() => preset ? generatePreview(preset, true) : renderBatch('video')}>渲染动效</IconButton>
    <IconButton icon="snap" disabled={renderDisabled} label={batchIds ? '为已勾选项生成参考图' : '极速截取静态参考图并保存（无需渲染队列）'}
      onClick={() => preset ? generatePreview(preset, false) : renderBatch('frame')}>截参考图</IconButton>
  </>

  return <section className="library-browser" data-gallery={previewPage || undefined} data-effects={isEffects || undefined}
    data-categories={isEffects && railOpen || undefined} data-scope={isEffects && effectFilter && effectFilter !== '*' || undefined}
    aria-label="素材库" onDragOver={handleFileDrag} onDrop={handleFileDrag}
    data-drop-active={dropActive || undefined}
    onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropActive(false) }}>
    <div className="compact-navbar">
      <nav className="tabs spread icon-tabs" aria-label="素材库分类">
        {categories.map(([id, label, icon]) => <IconTab key={id} icon={icon} disabled={busy}
          aria-current={category === id ? 'page' : undefined} onClick={() => selectCategory(id)}>{label}</IconTab>)}
      </nav>
    </div>
    <div ref={toolbar} className={'library-toolbar' + (category === 'preset' && !batchIds ? ' has-capture' : '')} role="group" aria-label="素材筛选"
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        const menu = toolbar.current?.querySelector('details[open]')
        if (!menu) return
        event.stopPropagation()
        closeMenus()
        menu.querySelector('summary')?.focus()
      }}>
      {isEffects && <button className="fx-toggle" type="button" aria-expanded={railOpen} aria-controls="fx-rail"
        aria-label={railOpen ? '收起效果分类' : '展开效果分类'} onClick={() => {
          writePreference('ying-effect-rail', railOpen ? 'closed' : 'open')
          setRailOpen(!railOpen)
        }}><Icon name="list" />分类</button>}
      <label className="library-search">
        <Icon name="search" />
        <input type="search" aria-label={isEffects ? '搜索效果名或分类' : '搜索素材名称或标签'} placeholder={isEffects ? '搜索效果或分类' : category === 'preset' ? '搜索预设' : '搜索素材'} disabled={busy}
          value={search} onChange={event => { setCardLimit(CARD_BATCH); setSearch(event.target.value) }} />
      </label>
      <IconButton icon="refresh" label={isEffects ? '刷新 AE 效果与词典' : '刷新素材库'} disabled={unavailable} onClick={refreshLibrary} />
      {!isEffects && <details className="library-menu">
        <summary aria-label="添加文件或文件夹" data-tip="添加文件或文件夹"><Icon name="add" /></summary>
        <div className="library-menu-panel">
          <button type="button" disabled={!ready || busy} onClick={choose}>
            <Icon name="file" />{category === 'preset' ? '添加预设文件' : '添加素材文件'}
          </button>
          <button type="button" disabled={!ready || busy} onClick={() => void changeFolder(directoryKind ?? 'all')}>
            <Icon name="folder-open" />添加文件夹
          </button>
          {boundFolders.length > 0 && <div className="library-bound-folders" aria-label="已添加的素材文件夹">
            {boundFolders.map(({ scope, path }) => <span key={`${scope}:${path}`} className="library-bound-pill">
              <Icon name="folder" />
              <Tip label={`${scope === 'all' ? '全部' : kinds[scope]} · ${path}`}><span className="ellipsis">{folderBaseName(path)}</span></Tip>
              {!directoryKind && scope !== 'all' && <em className="library-bound-scope">{kinds[scope]}</em>}
              <button type="button" className="library-bound-remove" aria-label={`移除文件夹 ${folderBaseName(path)}`}
                disabled={!ready || busy} onClick={() => void changeFolder(scope, path)}><Icon name="close" /></button>
            </span>)}
          </div>}
        </div>
      </details>}
      <details className="library-menu">
        <summary aria-label="排序和视图" data-tip="排序和视图"><Icon name="tune" /></summary>
        <div className="library-menu-panel">
          <div className="library-menu-row">
            <button type="button" aria-pressed={order === 'name'} onClick={() => setOrder('name')}>名称</button>
            {!isEffects && <button type="button" aria-pressed={order === 'recent'} onClick={() => setOrder('recent')}>最近修改</button>}
          </div>
          <div className="library-menu-row">
            {(['grid', 'list'] as const).map(mode => <button type="button" key={mode} aria-pressed={!showBigFolderGrid && viewMode === mode}
              onClick={() => { setViewMode(mode); setFolderGridEnabled(false) }}><Icon name={mode} />{mode === 'grid' ? '网格' : '列表'}</button>)}
          </div>
          {folderView && <button type="button" aria-pressed={showBigFolderGrid} onClick={() => setFolderGridEnabled(true)}>
            <Icon name="folder" />按文件夹浏览
          </button>}
          {previewPage && !batchIds && <button type="button" disabled={unavailable || !visible.length}
            onClick={() => void renderBatch('repair')}><Icon name="spark" />补齐缺失预览</button>}
        </div>
      </details>
      {category === 'preset' && !batchIds && <form className="preset-capture-bar" aria-label="保存选中图层为预设"
        onSubmit={event => { event.preventDefault(); if (canSavePreset) void saveSelectedLayerPreset() }}>
        <span className="preset-source ellipsis" data-tip={targets.length === 1 ? targets[0].name : undefined}>
          {targets.length === 1 ? targets[0].name : targets.length ? '只选一层' : '未选图层'}
        </span>
        <IconButton type="submit" icon="curve" className="quiet" disabled={!canSavePreset}
          label={targets.length === 1 ? '保存所选图层的效果与动画为预设' : '请在 AE 中只选中 1 个图层后再保存预设'}>保存动画</IconButton>
        <IconButton type="button" icon="layers" className="primary" disabled={!canSavePreset}
          onClick={() => void saveSelectedLayerPreset(true)} label="保存图层及其效果与关键帧">保存图层</IconButton>
        <details className="library-menu preset-save-menu">
          <summary aria-label="预设名称和保存模式" data-tip="预设名称和保存模式"><Icon name="down" /></summary>
          <div className="library-menu-panel">
            <input aria-label="新预设名称" maxLength={60} placeholder={targets.length === 1 ? targets[0].name : '预设名称'}
              value={presetName} disabled={!ready || busy} onChange={event => setPresetName(event.target.value)} />
            <button type="button" aria-pressed={presetAutoPreview === 'video'} disabled={!canRenderPresetPreview}
              data-tip={canRenderPresetPreview ? '保存时渲染两秒循环动效' : '需要 FFmpeg 支持动态渲染'}
              onClick={() => changePresetAutoPreview('video')}>2秒动效</button>
            <button type="button" aria-pressed={presetAutoPreview === 'frame'} onClick={() => changePresetAutoPreview('frame')}>极速参考图</button>
            <button type="button" aria-pressed={presetAutoPreview === 'none'} onClick={() => changePresetAutoPreview('none')}>仅保存</button>
            <IconButton icon="export" className="quiet" label="调用 AE 原生另存为 .ffx 动画预设"
              disabled={!ready || busy || !targets.length} onClick={saveNativeFfx}>另存为 .ffx</IconButton>
          </div>
        </details>
      </form>}
    </div>
    {previewPage && <div className={'preview-batch' + (batchIds ? ' is-active' : '')}>
      <div className="preset-preview-row">
        {isEffects && !batchIds && <strong className="fx-context" data-tip={activeGroup?.label}>{activeGroup?.label}</strong>}
        <span className="time">{batchIds ? '已选 ' + batchItems.length + ' / ' + visible.length : visible.length + ' 个' + (isEffects ? '效果' : '预设')}</span>
        {batchIds && <button type="button" className="quiet" disabled={locked || !visible.length}
          onClick={() => setBatchIds(new Set(allChecked ? [] : visible.map(item => item.id)))}>
          {allChecked ? '取消全选' : '全选当前结果'}</button>}
        <button type="button" aria-pressed={Boolean(batchIds)} disabled={unavailable || (!batchIds && !visible.length)}
          onClick={() => {
            setBatchIds(batchIds ? null : new Set(selected ? [selected.id] : []))
            if (!selected) setSource(savedSample())
            inspect()
            setBatchIssues([])
            setMessage('')
          }}>{batchIds ? '退出多选' : '批量渲染'}</button>
      </div>
      {batchIds && <>{sampleControls}<div className="preset-preview-row">{renderActions}</div></>}
    </div>}
    {isEffects && loadingEffects && <Notice>正在读取 AE 效果与词典…</Notice>}
    {isEffects && effectNotice && <Notice error>{effectNotice}</Notice>}
    {batchIssues.length > 0 && <details className="preview-issues">
      <summary>查看 {batchIssues.length} 条渲染提醒</summary>
      {batchIssues.map((issue, index) => <Notice key={index} error>{issue}</Notice>)}
    </details>}
    {activeSplitJob && activeJob(activeSplitJob) && <div className="library-split-progress">
      <div className="library-split-progress-head">
        <strong>正在自动分割视频片段…</strong>
        <span className="time">{Math.round(activeSplitJob.progress * 100)}%</span>
      </div>
      <Progress job={activeSplitJob} />
    </div>}
    {(busy || message || failure) && <div className="library-status">
      {busy && (repairProgress
        ? <div className="library-repair"><span className="ellipsis">{repairProgress}</span>
          <button type="button" onClick={() => { cancelRepair.current = true; setRepairProgress('当前项完成后停止…') }}>停止</button></div>
        : <Notice>正在处理…</Notice>)}
      {message && <Notice>{message}</Notice>}
      {failure && <Notice error>{failure}</Notice>}
    </div>}
    <div className={'library-content' + (selected ? ' has-selection' : '')}
      data-only-preset={preset && previewPage && !batchIds && visible.length === 1 && visible[0].id === preset.id || undefined}>
      <div className={isEffects ? 'fx-layout' : 'library-results-wrap'}>
      {isEffects && <EffectCategories groups={groups} locked={locked} open={railOpen} searching={!!query}
        selected={effectFilter} onSelect={id => {
          if (effectFilter === id) return
          setEffectFilter(id)
          inspect()
          setBatchIssues([])
          if (batchIds) setBatchIds(new Set())
        }} />}
      <section ref={resultsPane} className="library-results"
        onScroll={event => {
          const list = event.currentTarget
          if (remaining > 0 && list.scrollTop + list.clientHeight >= list.scrollHeight - 240) loadMore()
        }}
        aria-label={showBigFolderGrid ? '文件夹列表' : isEffects ? '效果列表' : category === 'preset' ? '预设列表' : '素材列表'}>
        {activeFolderObj && <div className="library-folder-strip" role="navigation" aria-label="当前文件夹路径">
          <div className="library-folder-crumb">
            <button type="button" className="library-crumb-back" onClick={() => { setActiveFolder(''); inspect() }}>
              <Icon name="left" /><span>返回文件夹</span>
            </button>
            <span className="library-crumb-sep">/</span>
            <span className="library-crumb-current ellipsis" data-tip={activeFolderObj.key}>
              <Icon name="folder-open" /><span className="ellipsis">{activeFolderObj.name}</span>
            </span>
            <span className="library-folder-count time">{visible.length}</span>
            <IconButton icon="open" label="在系统资源管理器中打开此文件夹" className="quiet library-crumb-reveal"
              onClick={() => revealPath(activeFolderObj.key)} />
          </div>
        </div>}

        {showBigFolderGrid ? <>
          <div className="library-folder-overview-bar">
            <span>共 {allFolderGroups.length} 个文件夹 · {baseCategoryItems.length} 项素材</span>
            <small>双击文件夹进入浏览</small>
          </div>
          <ul className="library-folder-grid" aria-label="素材大文件夹">{cards}</ul>
        </> : <>
          {!visible.length && !(isEffects && loadingEffects) && <Notice>{ready ? (activeFolderObj && search.trim()
            ? `在「${activeFolderObj.name}」内未找到匹配项，可点「返回文件夹」跨目录查找。`
            : isEffects ? '暂无匹配的效果。' : category === 'preset' ? '暂无匹配的预设。' : '暂无匹配的素材。') : '等待本机服务。'}</Notice>}
          {visible.length > 0 && <ul className={'library-assets' + (viewMode === 'grid' ? ' is-grid' : '')}>{cards}</ul>}
        </>}
        {remaining > 0 && <button type="button" className="quiet" onClick={loadMore}>
          {isEffects ? '更多效果' : `加载更多（剩余 ${remaining} 项）`}
        </button>}
      </section>
      </div>
      {selected && <section className={'module-detail library-detail' + (detailExpanded ? ' is-expanded' : '')}>
        <div className="library-detail-head">
          <div className="library-detail-title">
            <h2 className="ellipsis" data-tip={selected.effectNative || selected.name}>{assetName(selected)}</h2>
            {selected.effectMatch && <small>{[selected.effectSecondary, effectGroup(selected.effectCategory || '').label].filter(Boolean).join(' · ')}</small>}
          </div>
          <div className="library-detail-head-btns">
            {previewPage && visible.length > 1 && <>
              <IconButton icon="left" label="上一个预览" className="quiet" disabled={busy} onClick={() => stepPreview(-1)} />
              <small>{visible.indexOf(selected) + 1}/{visible.length}</small>
              <IconButton icon="right" label="下一个预览" className="quiet" disabled={busy} onClick={() => stepPreview(1)} />
            </>}
            {summary && <button type="button" className={'preset-detail-toggle' + (showPresetEffects ? ' is-open' : '')}
              aria-expanded={showPresetEffects} onClick={() => setShowPresetEffects(prev => !prev)}>
              <span>{showPresetEffects ? '收起' : summary.layer ? '图层信息' : `${summary.effects.length} 效果`}</span>
            </button>}
            <IconButton icon={detailExpanded ? 'down' : 'up'} className="quiet library-detail-expand"
              label={detailExpanded ? '还原检视高度' : '展开大图检视'}
              onClick={() => setDetailExpanded(prev => !prev)} />
            <IconButton icon="close" className="quiet library-detail-close" label="关闭详情（Esc）"
              onClick={() => { inspect(); setShowPresetWorkshop(false); setDetailExpanded(false) }} />
          </div>
        </div>
        {previewPage && !linkedKey && !comparison && <div className="gallery-empty">
          <IconButton icon="snap" label="生成预览图" disabled={unavailableSample} onClick={() => void generatePreview(selected, false)}>生成预览图</IconButton>
          {canRenderPresetPreview && <IconButton icon="spark" label="生成动效预览" disabled={unavailableSample}
            onClick={() => void generatePreview(selected, true)}>生成动效</IconButton>}
        </div>}
        {player && comparison?.id !== selected.id && <div className="module-preview library-hero-preview">
          {detailImageUrl ? <img src={detailImageUrl} alt={selected.name} decoding="async" />
            : selected.kind === 'image' ? <Notice>正在生成低分辨率预览…</Notice>
            : player.kind === 'audio' ? <audio key={player.path} controls autoPlay={!document.hidden}
              src={adapter.assetUrl(player.path)} onPlay={playDetail} ref={bindDetail} />
            : <video key={player.path} controls playsInline preload="metadata" loop muted aria-label="预设预览视频"
              autoPlay={!document.hidden && !newerCardPlaying()} src={adapter.assetUrl(player.path)} onPlay={playDetail} ref={bindDetail}
              onError={() => setPreview(state => state && state === currentPreview
                ? { key: state.key, error: '无法播放预览视频。' } : state)} />}
        </div>}
        {comparison?.id === selected.id && <div className="preset-compare">
          <img alt="应用前" src={comparison.before} onError={comparisonError} />
          <img alt="应用后" src={comparison.after} onError={comparisonError} style={{ clipPath: 'inset(0 0 0 ' + compareSplit + '%)' }} />
          <span>应用前</span><span>应用后</span>
          <i style={{ left: compareSplit + '%' }} />
          <input type="range" aria-label="拖动对比应用前后" min="0" max="100" value={compareSplit}
            onChange={event => setCompareSplit(Number(event.target.value))} />
        </div>}
        <div className="library-detail-primary-bar">
          <IconButton icon="import" className="primary library-apply-cta"
            label={selected.effectMatch ? '将效果应用到所选图层' : createsLayer ? '在当前播放头新建图层' : preset ? '将预设应用到所选图层' : '添加到当前合成时间轴'}
            disabled={unavailable} onClick={() => void useAsset(selected)}>
            {selected.effectMatch ? '应用效果' : createsLayer ? '添加图层' : preset ? '应用预设' : '加到时间轴'}
          </IconButton>
          {previewPage && <IconButton icon="snap" label="对比应用前后" disabled={unavailableSample}
            onClick={() => comparison?.id === selected.id ? setComparison(undefined) : void comparePreset(selected)}>
            {comparison?.id === selected.id ? '返回预览' : '对比前后'}</IconButton>}
          {selectedVideo && openLocalVideo && <IconButton icon="popout" label="弹出跨 AE 独立浮窗观看（支持拖出、倍速与分段）"
            className="quiet" disabled={busy} onClick={() => popOutVideo(selected)}>浮窗播放</IconButton>}
          {selectedVideo && onAutoSplitVideo && <IconButton icon="cut" label="自动分割整段视频并建新文件夹收纳"
            className={splitDrawerOpen ? '' : 'quiet'} aria-expanded={splitDrawerOpen} disabled={busy}
            onClick={() => setSplitDrawerOpen(prev => !prev)}>自动分段</IconButton>}
        </div>
        {showPresetEffects && summary && <div className="preset-effect-summary" aria-label="预设包含的效果">
          {summary.layer && <span className="preset-effect-pill">{summary.layer.switches?.adjustmentLayer ? '调整图层' : layerKinds[summary.layer.kind]}
            {' · '}{summary.layer.duration.toFixed(2)} 秒</span>}
          {summary.keyCount > 0 && <span className="preset-effect-pill is-transform">{summary.keyCount} 个关键帧</span>}
          {summary.layer?.source && <span className="preset-effect-pill" data-tip={summary.layer.source.path}>{summary.layer.source.name}</span>}
          {summary.effects.map((name, idx) => <span key={idx} className="preset-effect-pill">{name}</span>)}
          {summary.transformCount > 0 && <span className="preset-effect-pill is-transform">{summary.transformCount} 项变换</span>}
        </div>}
        {selectedVideo && splitDrawerOpen && onAutoSplitVideo && <form className="library-split-box"
          onSubmit={event => { event.preventDefault(); void startAutoSplit(selected) }}>
          <div className="library-split-head">
            <strong>自动分割片段并建文件夹</strong>
            {onSendVideoToScene && <button type="button" className="library-split-link" disabled={busy}
              onClick={() => void onSendVideoToScene({ id: selected.id, name: selected.name, path: selected.path })}>预览并调整切点</button>}
          </div>
          <div className="library-split-fields">
            <label><span>分段方式</span>
              <select value={splitMode} disabled={busy} onChange={event => setSplitMode(event.target.value === 'fixed' ? 'fixed' : 'scene')}>
                <option value="scene">智能镜头切换</option>
                <option value="fixed">按固定秒数切分</option>
              </select>
            </label>
            {splitMode === 'scene' ? <label>
              <span>灵敏阈值 <em className="time">{splitThreshold.toFixed(2)}</em></span>
              <input type="range" min={0.1} max={0.8} step={0.02} value={splitThreshold} disabled={busy}
                onChange={event => setSplitThreshold(Number(event.target.value))} />
            </label> : <label>
              <span>每段时长（秒）</span>
              <input type="number" min={0.5} max={600} step={0.5} value={splitSeconds} disabled={busy}
                onChange={event => setSplitSeconds(Math.max(0.5, Number(event.target.value) || 3))} />
            </label>}
            <label className="library-split-wide">
              <span>新建文件夹名称</span>
              <input type="text" maxLength={60} value={splitFolderName} disabled={busy}
                placeholder={defaultSplitFolderName(selected.name)} onChange={event => setSplitFolderName(event.target.value)} />
            </label>
          </div>
          <div className="button-row">
            <IconButton type="submit" icon="cut" className="primary" label="自动分割并塞入新建文件夹" disabled={busy || !ready}>分段到新文件夹</IconButton>
            <IconButton icon="close" className="quiet" label="取消" onClick={() => setSplitDrawerOpen(false)} />
          </div>
        </form>}
        {preset && <div className={'preset-workshop' + (showPresetWorkshop ? ' is-open' : '')}>
          <button type="button" className="preset-workshop-trigger" aria-expanded={showPresetWorkshop}
            onClick={() => setShowPresetWorkshop(prev => !prev)}>
            <span className="preset-workshop-trigger-left"><Icon name="sliders" /><span>预览重绘、样本与文件</span></span>
            <span className="preset-workshop-trigger-right">
              {(linkedVideoPath || linkedImagePath) && <small>{!imageFirst && linkedVideoPath ? '动效' : '参考图'}</small>}
              <Icon name={showPresetWorkshop ? 'up' : 'down'} />
            </span>
          </button>
          <div className="preset-workshop-body">
            <div className="preset-preview-box">
              {sampleControls}
              {sampleChanged && (linkedVideoPath || linkedImagePath) &&
                <small className="preset-sample-tip">样本已改，点击下方「渲染动效」或「截参考图」更新。</small>}
              <div className="preset-preview-row preset-compare-bar">
                <IconButton icon="snap" className="quiet" label="截取同一帧，对比应用前后" disabled={unavailableSample}
                  onClick={() => void comparePreset(selected)}>对比前后</IconButton>
                <input aria-label="预设对比取帧时间（秒）" type="range" min="0" max="1.95" step="0.05" value={compareTime}
                  disabled={busy} onChange={event => { setCompareTime(Number(event.target.value)); setComparison(undefined) }} />
                <small className="time">{compareTime.toFixed(2)}s</small>
              </div>
              <div className="preset-render-pair">{renderActions}</div>
            </div>
            {tagForm}
            {!selected.effectMatch && <div className="library-foot-links">
              <IconButton icon="export" className="quiet" label="将预设文件及关联参考图和动效导出到独立文件夹" disabled={!ready || busy}
                onClick={() => void presetFile(selected, 'export')}>导出预设包</IconButton>
              <IconButton icon="folder-open" className="quiet" label="在资源管理器中定位预设文件" disabled={busy}
                onClick={() => revealPath(selected.path)}>定位文件</IconButton>
              <IconButton icon="link" className="quiet" label={linkedVideoPath ? '更换关联预览视频' : '手动关联预览视频'}
                disabled={!ready || busy} onClick={() => void presetFile(selected, 'link')}>关联成片</IconButton>
            </div>}
          </div>
        </div>}
        {detailError && <Notice error>{detailError}</Notice>}
        {!preset && tagForm}
        {preset && <div className="preset-target-hint" aria-label="所选预设图层">
          {createsLayer ? <strong>{selection?.composition ? `在「${selection.composition.name}」播放头新增图层` : '请先打开合成'}</strong>
            : targets.length ? <><strong>目标：{selection?.composition?.name}</strong>
            <ul>{targets.map(layer => <li key={layer.id}>{layer.name}</li>)}</ul></> : <small>请在 AE 中选择要添加{selected.effectMatch ? '效果' : '预设'}的图层</small>}
        </div>}
        {selectedVideo && <div className="library-foot-links">
          <IconButton icon="eye" label="重新生成兼容转码预览" className="quiet" disabled={busy}
            onClick={() => void openPreview(selected)}>兼容转码预览</IconButton>
          <IconButton icon="folder-open" label="在系统资源管理器中定位源文件" className="quiet"
            onClick={() => revealPath(selected.path)}>定位文件</IconButton>
        </div>}
      </section>}
    </div>
  </section>
}
