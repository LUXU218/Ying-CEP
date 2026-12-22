import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import type { Adapter } from './types'
import { IconButton, Notice } from './ui'
import { readJsonPreference } from './preferences'
import { appearanceWallpaperKeys, ensureCrossPanelEventBridge, fetchSharedUiState, pushSharedUiState, readInitialSharedUiState, subscribeSharedUiState } from './panel-sync'
import { createBackdropStore, newBackdropAssetId, retireBackdropAsset } from './backdrop-store'
import './appearance.css'

export type ThemeId = 'violet' | 'amber' | 'ice' | 'emerald' | 'rose' | 'graphite'
export type ColorMode = 'dark' | 'light'
export type BackdropKind = 'none' | 'image' | 'video'

export interface AppearanceState {
  panelStyle: 'plain' | 'personal'
  plainTone: 'apricot' | 'silver' | 'rose'
  theme: ThemeId
  colorMode: ColorMode
  backdropKind: BackdropKind
  backdropSource: 'none' | 'cep' | 'blob'
  backdropPath: string
  backdropName: string
  backdropAssetId: string
  dim: number
  blur: number
  cardAlpha: number
  cardBlur: number
  fit: 'cover' | 'contain'
  videoPaused: boolean
}

export const themes: { id: ThemeId; name: string; swatch: string; accent: string }[] = [
  { id: 'violet', name: '曜石雾紫', swatch: 'linear-gradient(135deg, #a78bfa, #6b4cd6)', accent: '#cdbaff' },
  { id: 'amber', name: '影棚鎏金', swatch: 'linear-gradient(135deg, #f1c48b, #b97a34)', accent: '#f3cf9f' },
  { id: 'ice', name: '钛黑冰蓝', swatch: 'linear-gradient(135deg, #7cc4ff, #2f7ae5)', accent: '#a8d8ff' },
  { id: 'rose', name: '暗绯霓虹', swatch: 'linear-gradient(135deg, #f9a8d4, #cf4d84)', accent: '#fbc0df' },
  { id: 'graphite', name: '极夜石墨', swatch: 'linear-gradient(135deg, #d4d7e0, #697082)', accent: '#dfe3ec' },
]

const glassPresets = [
  { label: '清透壁纸', values: { dim: 16, cardAlpha: 26, cardBlur: 2, blur: 0 } },
  { label: '轻磨砂', values: { dim: 30, cardAlpha: 48, cardBlur: 10, blur: 0 } },
  { label: '深邃专注', values: { dim: 58, cardAlpha: 80, cardBlur: 16, blur: 3 } },
] as const

const storageKey = 'aelocalizer-cep-appearance-v1'
const backdropStore = createBackdropStore('aelocalizer-cep-backdrop')

const noWallpaper = {
  backdropKind: 'none', backdropSource: 'none', backdropPath: '', backdropName: '', backdropAssetId: '',
} as const
const emptyBackdrop = { ...noWallpaper, videoPaused: false }
const defaultAppearance: AppearanceState = {
  panelStyle: 'plain', plainTone: 'apricot', theme: 'violet', colorMode: 'dark', ...noWallpaper,
  dim: 28, blur: 0, cardAlpha: 46, cardBlur: 8, fit: 'cover', videoPaused: false,
}
const appearanceKeys = Object.keys(defaultAppearance) as (keyof AppearanceState)[]
const sliders = {
  cardAlpha: { label: '卡片不透明', min: 8, max: 92, unit: '%' },
  cardBlur: { label: '卡片磨砂', min: 0, max: 24, unit: 'px' },
  dim: { label: '壁纸遮罩', min: 0, max: 88, unit: '%' },
  blur: { label: '壁纸模糊', min: 0, max: 20, unit: 'px' },
}
const sliderKeys = Object.keys(sliders) as (keyof typeof sliders)[]

export function normalizeAppearance(raw: Partial<AppearanceState> | null | undefined): AppearanceState {
  if (!raw || typeof raw !== 'object') return { ...defaultAppearance }
  const sliderValue = (key: keyof typeof sliders) => {
    const value = raw[key], { min, max } = sliders[key]
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : defaultAppearance[key]
  }
  const backdropSource = raw.backdropSource === 'cep' || raw.backdropSource === 'blob' ? raw.backdropSource : 'none'
  const backdropKind = raw.backdropKind === 'image' || raw.backdropKind === 'video' ? raw.backdropKind : 'none'
  const theme = themes.find(item => item.id === raw.theme)?.id ?? defaultAppearance.theme
  // 旧配置没有风格字段，保留已选壁纸和配色。显式切回简约时只停用显示。
  const legacyPersonal = backdropKind !== 'none' || theme !== defaultAppearance.theme
  return {
    panelStyle: raw.panelStyle === 'plain' || raw.panelStyle === 'personal'
      ? raw.panelStyle : legacyPersonal ? 'personal' : 'plain',
    plainTone: raw.plainTone === 'silver' || raw.plainTone === 'rose' ? raw.plainTone : 'apricot',
    theme,
    colorMode: raw.colorMode === 'light' ? 'light' : 'dark',
    backdropKind,
    backdropSource,
    backdropPath: typeof raw.backdropPath === 'string' ? raw.backdropPath : '',
    backdropName: typeof raw.backdropName === 'string' ? raw.backdropName : '',
    backdropAssetId: typeof raw.backdropAssetId === 'string' ? raw.backdropAssetId : backdropSource === 'blob' ? 'current' : '',
    dim: sliderValue('dim'),
    blur: sliderValue('blur'),
    cardAlpha: sliderValue('cardAlpha'),
    cardBlur: sliderValue('cardBlur'),
    fit: raw.fit === 'contain' ? 'contain' : 'cover',
    videoPaused: Boolean(raw.videoPaused),
  }
}

export function loadAppearance(): AppearanceState {
  return normalizeAppearance(readInitialSharedUiState().appearance ?? readJsonPreference<Partial<AppearanceState>>(storageKey))
}

export function useAppearance(adapter: Adapter | null, ready = false, renderBackdrop = true, preview = false, lightDesk = false) {
  const [state, setState] = useState(loadAppearance)
  const [error, setError] = useState('')
  const latest = useRef(state)
  const pickSeq = useRef(0)
  const wallpaperRevision = useRef(0)
  const plain = state.panelStyle === 'plain'

  useLayoutEffect(() => {
    const { dataset } = document.documentElement
    dataset.panelStyle = state.panelStyle
    dataset.plainTone = state.plainTone
    dataset.theme = plain ? 'graphite' : state.theme
    dataset.colorMode = lightDesk && !plain ? 'light' : state.colorMode
  }, [state.panelStyle, state.plainTone, plain, state.theme, state.colorMode, lightDesk])
  useLayoutEffect(() => {
    const { style } = document.documentElement
    const alpha = state.cardAlpha / 100
    style.setProperty('--glass-alpha', alpha.toFixed(3))
    style.setProperty('--glass-rail-alpha', Math.min(0.94, Math.max(0.56, alpha + 0.14)).toFixed(3))
    style.setProperty('--glass-well-alpha', Math.min(0.92, Math.max(0.46, alpha + 0.08)).toFixed(3))
    style.setProperty('--glass-plate-alpha', Math.min(0.94, Math.max(0.66, alpha + 0.22)).toFixed(3))
  }, [state.cardAlpha])
  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--glass-backdrop', state.cardBlur > 0 ? `blur(${state.cardBlur}px)` : 'none')
  }, [state.cardBlur])

  useEffect(() => {
    ensureCrossPanelEventBridge()
    const unsubscribe = subscribeSharedUiState(({ appearance }) => {
      if (appearance === undefined) return
      const next = normalizeAppearance(appearance), previous = latest.current
      if (appearanceKeys.every(key => next[key] === previous[key])) return
      if (next.panelStyle !== previous.panelStyle ||
        appearanceWallpaperKeys.some(key => key !== 'backdropName' && next[key] !== previous[key])) ++pickSeq.current
      latest.current = next
      setState(next)
    })
    return () => { ++pickSeq.current; unsubscribe() }
  }, [])

  // 只有工作区还没有外观配置时，才迁移旧面板的本地设置。
  useEffect(() => {
    if (!ready || !adapter) return
    let active = true
    void fetchSharedUiState(adapter).then(remote => {
      if (!active || !remote || remote.appearance) return
      const local = latest.current
      if (local.panelStyle !== 'plain' || local.plainTone !== 'apricot' || local.theme !== 'violet' ||
        local.colorMode !== 'dark' || local.backdropKind !== 'none') {
        pushSharedUiState(adapter, { appearancePatch: { ...local } })
      }
    })
    return () => { active = false }
  }, [adapter, ready])

  const enabled = !plain && state.backdropKind !== 'none' && (renderBackdrop || (preview && state.backdropKind === 'image'))
  const isBlob = enabled && state.backdropSource === 'blob'
  const blob = useBackdropBlob(isBlob ? state.backdropAssetId : '', backdropStore.read)
  const path = enabled && state.backdropSource === 'cep' ? state.backdropPath : ''
  const source = useMemo(() => path && adapter ? adapter.assetUrl(path) : blob === null ? '' : blob, [path, adapter, blob])
  const backdrop = useOptimizedBackdropImage(source, plain ? 'none' : state.backdropKind, state.backdropName, wallpaperRevision.current)
  const backdropUrl = backdrop.url

  const hasBackground = renderBackdrop && !!backdropUrl
  useEffect(() => {
    if (hasBackground) document.documentElement.dataset.hasBg = 'true'
    else delete document.documentElement.dataset.hasBg
    return () => { delete document.documentElement.dataset.hasBg }
  }, [hasBackground])

  function update(patch: Partial<AppearanceState>) {
    setError('')
    const previous = latest.current
    const next = normalizeAppearance({ ...previous, ...patch })
    const changed = appearanceKeys.filter(key => next[key] !== previous[key])
    if (next.panelStyle !== previous.panelStyle) ++pickSeq.current
    // 选中同一路径也需要重试读取，取消选取则不影响正在播放的壁纸。
    if (patch.backdropKind !== undefined) wallpaperRevision.current++
    else if (!changed.length) return
    latest.current = next
    setState(next)
    if (!changed.length) return
    const appearancePatch: Record<string, unknown> = {}
    for (const key of changed) appearancePatch[key] = next[key]
    if (patch.theme === 'violet' || patch.backdropKind === 'none') appearancePatch.panelStyle = next.panelStyle
    if (appearanceWallpaperKeys.some(key => key in appearancePatch)) {
      for (const key of appearanceWallpaperKeys) appearancePatch[key] = next[key]
    }
    pushSharedUiState(adapter, { appearancePatch })
    if (previous.backdropAssetId !== next.backdropAssetId) {
      retireBackdropAsset(backdropStore, 'appearance', previous.backdropAssetId)
      retireBackdropAsset(backdropStore, 'appearance', next.backdropAssetId)
    }
  }

  async function pickBrowserFile(file: File) {
    setError('')
    const seq = ++pickSeq.current
    const assetId = newBackdropAssetId()
    try { await backdropStore.put(assetId, file) }
    catch (failure) {
      if (seq === pickSeq.current) setError(`无法保存壁纸：${(failure as Error)?.message || '浏览器存储不可用'}`)
      return
    }
    if (seq !== pickSeq.current) { void backdropStore.remove(assetId).catch(console.warn); return }
    const video = file.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogg)$/i.test(file.name)
    update({ ...emptyBackdrop, panelStyle: 'personal', backdropKind: video ? 'video' : 'image', backdropSource: 'blob',
      backdropAssetId: assetId, backdropName: file.name })
  }

  async function pickCepFile() {
    if (!adapter) return
    const seq = ++pickSeq.current
    setError('')
    try {
      const { paths } = await adapter.host<{ paths: string[] }>('pickFiles', { kind: 'backdrop', multiple: false })
      const file = paths[0]
      if (!file || seq !== pickSeq.current) return
      const video = /\.(mp4|webm|mov|m4v|avi|mkv)$/i.test(file)
      update({ ...emptyBackdrop, panelStyle: 'personal', backdropKind: video ? 'video' : 'image', backdropSource: 'cep',
        backdropPath: file, backdropName: file.split(/[\\/]/).pop() || file })
    } catch (failure) {
      if (seq === pickSeq.current) setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  function clearBackdrop() {
    ++pickSeq.current
    update(emptyBackdrop)
  }

  const missingBlob = isBlob && blob === null
  const backdropError = missingBlob ? '无法从浏览器存储读取该壁纸，请重新选择。' : backdrop.status === 'error'
    ? '当前自定义背景文件无法读取（可能已移动、损坏或删除），已回退为纯色背景。' : ''
  return useMemo(() => ({ state, backdropUrl, backdropError, error: error || backdropError,
    backdropStatus: missingBlob ? 'error' : backdrop.status, update, pickBrowserFile, pickCepFile, clearBackdrop,
    handleBackdropError: backdrop.onError, handleBackdropReady: backdrop.onReady }),
    [adapter, state, backdrop, backdropError, error, missingBlob])
}

export function useBackdropBlob(assetId: string, read: (id: string) => Promise<Blob | null>) {
  const [result, setResult] = useState<{ assetId: string; blob: Blob | null }>()
  useEffect(() => {
    if (!assetId) { setResult(undefined); return }
    let active = true
    void read(assetId).catch(error => {
      console.warn('Cannot load panel wallpaper', assetId, error)
      return null
    }).then(blob => { if (active) setResult({ assetId, blob }) })
    return () => { active = false }
  }, [assetId, read])
  return !assetId ? null : result?.assetId === assetId ? result.blob : undefined
}

// undefined 表示还在读 Blob，空字符串表示没有背景。切换图片时只保留已显示的旧图。
export function useOptimizedBackdropImage(source: string | Blob | undefined, kind: BackdropKind, name = '', revision = 0) {
  const optimize = !/\.(gif|apng|svg)(?:[?#].*)?$/i.test(name || (typeof source === 'string' ? source : ''))
  const request = useMemo(() => ({ source, kind, revision, optimize }), [source, kind, revision, optimize])
  type BackdropLoad = { request: typeof request; url: string; status: 'loading' | 'ready' | 'error' }
  const [display, setDisplay] = useState<BackdropLoad>()
  const owned = useMemo(() => new Set<string>(), [])
  const committedUrl = useRef('')
  function release(url: string) {
    if (owned.delete(url)) URL.revokeObjectURL(url)
  }

  useLayoutEffect(() => {
    const { source, kind, optimize } = request
    if (source === undefined) return
    if (!source) { setDisplay(undefined); return }
    let active = true
    let probe: HTMLImageElement | undefined
    function createUrl(blob: Blob) {
      const url = URL.createObjectURL(blob)
      owned.add(url)
      return url
    }
    function dispose(candidate?: string) {
      if (probe) {
        probe.onload = probe.onerror = null
        probe.removeAttribute('src')
        probe = undefined
      }
      for (const url of owned) if (url !== committedUrl.current && url !== candidate) release(url)
    }
    function finish(url: string, status: BackdropLoad['status']) {
      dispose(url)
      setDisplay({ request, url, status })
    }
    function check(url: string, onLoad: (image: HTMLImageElement) => void, onError: () => void) {
      const image = new Image()
      probe = image
      image.decoding = 'async'
      image.onload = () => { if (active) onLoad(image) }
      image.onerror = () => { if (active) onError() }
      image.src = url
    }
    try {
      const raw = typeof source === 'string' ? source : createUrl(source)
      const fallback = (error: unknown) => {
        console.warn('Cannot resize panel wallpaper, using original image', error)
        finish(raw, 'ready')
      }
      if (kind !== 'image') finish(raw, 'loading')
      else check(raw, image => {
        const { naturalWidth: width, naturalHeight: height } = image
        if (!width || !height) return finish('', 'error')
        if (!optimize || width * height <= 1920 * 1080 * 1.25) return finish(raw, 'ready')
        try {
          const ratio = 1600 / Math.max(width, height)
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.round(width * ratio))
          canvas.height = Math.max(1, Math.round(height * ratio))
          const context = canvas.getContext('2d')
          if (!context) return fallback('2D canvas unavailable')
          context.imageSmoothingQuality = 'high'
          context.drawImage(image, 0, 0, canvas.width, canvas.height)
          dispose(raw)
          canvas.toBlob(blob => {
            canvas.width = canvas.height = 0
            if (!active) return
            if (!blob) return fallback('WebP encoding failed')
            try {
              const generated = createUrl(blob)
              check(generated, () => finish(generated, 'ready'), () => fallback('WebP decoding failed'))
            } catch (error) { fallback(error) }
          }, 'image/webp', 0.92)
        } catch (error) { fallback(error) }
      }, () => finish('', 'error'))
    } catch (error) {
      console.warn('Cannot prepare panel wallpaper', error)
      finish('', 'error')
    }
    return () => { active = false; dispose() }
  }, [request])

  const current = display?.request === request ? display : undefined
  const previousImage = kind === 'image' && display?.request.kind === 'image' ? committedUrl.current : ''
  const url = source === '' ? '' : current?.url ?? previousImage
  // 候选图片加载成功后，等 DOM 替换完成再释放旧地址。
  useLayoutEffect(() => {
    const previous = committedUrl.current
    committedUrl.current = url
    if (previous !== url) release(previous)
  }, [url])
  useLayoutEffect(() => () => {
    committedUrl.current = ''
    for (const url of owned) release(url)
  }, [])
  const sameMedia = (live?: BackdropLoad): live is BackdropLoad => !!current?.url && live?.request === request && live.url === url
  return useMemo(() => ({
    url, status: source === '' ? 'idle' : current?.status ?? 'loading',
    onReady: () => setDisplay(live => sameMedia(live) && live.status === 'loading' ? { ...live, status: 'ready' } : live),
    onError: () => setDisplay(live => sameMedia(live) ? { ...live, url: '', status: 'error' } : live),
  } as const), [current, request, url])
}
export function AppearanceBackdrop({ state, url, onError, onReady }: { state: AppearanceState; url: string; onError?: () => void; onReady?: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  useLayoutEffect(() => {
    const video = videoRef.current
    if (!video) return
    const syncPlayback = () => {
      if (state.videoPaused || document.hidden) video.pause()
      else void video.play().catch(error => {
        if (error.name !== 'AbortError') console.warn('Cannot play panel background video', error)
      })
    }
    syncPlayback()
    document.addEventListener('visibilitychange', syncPlayback)
    return () => { document.removeEventListener('visibilitychange', syncPlayback); video.pause() }
  }, [state.videoPaused, state.backdropKind, url])

  if (!url || state.backdropKind === 'none') return null
  const mediaStyle = {
    objectFit: state.fit,
    filter: state.blur > 0 ? `blur(${state.blur}px)` : undefined,
    transform: state.blur > 0 && state.fit === 'cover' ? 'scale(1.06)' : undefined,
  } as const
  return <div className="app-backdrop" aria-hidden="true">
    {state.backdropKind === 'video'
      ? <video ref={videoRef} key={url} src={url} style={mediaStyle} muted loop playsInline onError={onError} onLoadedData={onReady} />
      : <img key={url} src={url} decoding="async" alt="" style={mediaStyle} onError={onError} />}
    <div className="app-backdrop-scrim" style={{ opacity: state.dim / 100 }} />
  </div>
}

export function AppearanceDialog({ open, dialogRef, adapter, appearance, saveError, onClose }: {
  open: boolean
  dialogRef: React.RefObject<HTMLDialogElement>
  adapter: Adapter
  appearance: ReturnType<typeof useAppearance>
  saveError?: string
  onClose?: () => void
}) {
  const fileInput = useRef<HTMLInputElement>(null)
  const { state, backdropUrl, error, update, pickBrowserFile, pickCepFile, clearBackdrop } = appearance

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) void pickBrowserFile(file)
  }

  return <dialog ref={dialogRef} className="appearance-dialog" aria-labelledby="appearance-title" onClose={onClose}>
    <div className="card-heading">
      <h2 id="appearance-title">外观与主题</h2>
      <form method="dialog"><IconButton type="submit" icon="close" label="关闭外观设置" className="quiet" /></form>
    </div>

    {open && <><div className="appearance-section">
      <div className="style-picker" role="radiogroup" aria-label="面板主题">
        {([['plain', '简约'], ['personal', '个性']] as const).map(([id, label]) =>
          <label key={id} data-style={id} className={state.panelStyle === id ? 'is-selected' : ''}>
            <span className="style-sample" aria-hidden="true"><i /><i /><i /><i /></span>
            <span>{label}<input type="radio" name="panel-style" value={id}
              checked={state.panelStyle === id} onChange={() => update({ panelStyle: id })} /></span>
          </label>)}
      </div>
      <div className="appearance-row-head">
        <span className="appearance-label">明暗模式</span>
        <div className="appearance-mode-group" role="radiogroup" aria-label="切换深色或亮色模式">
          <button type="button" role="radio" aria-checked={state.colorMode === 'dark'}
            onClick={() => update({ colorMode: 'dark' })}>深色模式</button>
          <button type="button" role="radio" aria-checked={state.colorMode === 'light'}
            onClick={() => update({ colorMode: 'light' })}>亮色模式</button>
        </div>
      </div>
      {state.panelStyle === 'plain' && <div className="plain-tones" role="radiogroup" aria-label="简约配色">
        {([['apricot', '暖杏'], ['silver', '银灰'], ['rose', '豆沙']] as const).map(([id, name]) =>
          <label key={id} data-tone={id} className={state.plainTone === id ? 'is-selected' : ''}>
            <input type="radio" name="plain-tone" value={id} checked={state.plainTone === id}
              onChange={() => update({ plainTone: id })} />
            <span aria-hidden="true" />{name}
          </label>)}
      </div>}
      {saveError && <Notice>外观尚未保存，面板会自动重试：{saveError}</Notice>}
    </div>
    {state.panelStyle === 'personal' && <><div className="appearance-section">
      <span className="appearance-label">主题色调</span>
      <div className="theme-swatches" role="radiogroup" aria-label="选择主题色调">
        {themes.map(theme => <button key={theme.id} type="button" className="theme-swatch"
          role="radio" aria-checked={state.theme === theme.id}
          onClick={() => update({ theme: theme.id })}>
          <span className="theme-swatch-orb" style={{ background: theme.swatch }} aria-hidden="true" />
          <span>{theme.name}</span>
        </button>)}
      </div>
    </div>

    <div className="appearance-section">
      <div className="appearance-row-head">
        <span className="appearance-label">自定义图片 / 视频壁纸</span>
        {state.backdropName && <span className="appearance-filename ellipsis">{state.backdropName}</span>}
      </div>
      <input ref={fileInput} type="file" accept="image/*,video/mp4,video/webm,video/quicktime"
        className="sr-only" onChange={handleFileChange} />
      <div className="appearance-actions">
        <IconButton icon="image" label="选择本地图片或视频" className="primary"
          onClick={() => {
            if (adapter.mode === 'cep') void pickCepFile()
            else fileInput.current?.click()
          }}>选择图片 / 视频</IconButton>
        {state.backdropKind === 'video' && <IconButton icon={state.videoPaused ? 'play' : 'pause'}
          label={state.videoPaused ? '恢复背景视频' : '暂停背景视频'}
          onClick={() => update({ videoPaused: !state.videoPaused })} />}
        {state.backdropKind !== 'none' && <IconButton icon="trash" label="清除自定义背景"
          onClick={clearBackdrop}>清除</IconButton>}
      </div>
      {(state.backdropKind === 'video' || (state.backdropKind === 'image' && backdropUrl)) && <div className="appearance-preview">
        {state.backdropKind === 'video'
          ? <IconButton icon="film" label="视频壁纸（不在设置中重复播放）" className="quiet" disabled />
          : <img src={backdropUrl} decoding="async" alt="当前自定义背景预览" style={{ objectFit: state.fit }} />}
        <div className="appearance-preview-scrim" style={{ opacity: state.dim / 100 }} />
        <span className="appearance-preview-badge">{state.backdropKind === 'video' ? '动态视频壁纸' : '静态图片壁纸'}</span>
      </div>}
      {error && <Notice error>{error}</Notice>}
      {state.backdropKind !== 'none' && <div className="appearance-sliders">
        <div className="appearance-presets" role="group" aria-label="磨砂透明快捷预设">
          {glassPresets.map(({ label, values: preset }) => <button key={label} type="button"
            aria-pressed={state.dim === preset.dim && state.cardAlpha === preset.cardAlpha && state.cardBlur === preset.cardBlur}
            onClick={() => update(preset)}>{label}</button>)}
        </div>
        {sliderKeys.map(key => {
          const { label, min, max, unit } = sliders[key]
          return <label key={key} className="appearance-slider">
            <span>{label}</span>
            <input type="range" min={min} max={max} step={1} value={state[key]}
              onChange={event => update({ [key]: Number(event.target.value) })} />
            <output className="time">{state[key]}{unit}</output>
          </label>
        })}
        <div className="appearance-fit">
          <span>填充方式</span>
          <div className="appearance-fit-group" role="group" aria-label="背景填充方式">
            <button type="button" aria-pressed={state.fit === 'cover'} onClick={() => update({ fit: 'cover' })}>铺满</button>
            <button type="button" aria-pressed={state.fit === 'contain'} onClick={() => update({ fit: 'contain' })}>完整</button>
          </div>
        </div>
      </div>}
    </div></>}</>}
  </dialog>
}
