import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Adapter, Selection } from './types'
import { errorText, IconButton, Notice } from './ui'
import { readJsonPreference } from './preferences'
import { clockWallpaperKeys, fetchSharedUiState, pushSharedUiState, readInitialSharedUiState,
  subscribeSharedUiState } from './panel-sync'
import { useBackdropBlob, useOptimizedBackdropImage } from './appearance'
import { createBackdropStore, newBackdropAssetId, retireBackdropAsset } from './backdrop-store'
export { useProjectTimerTracker, resetProjectTimerCache } from './project-timer'
import './clock.css'

type ClockSkin = 'studio' | 'timecode' | 'neon'
type ClockBgKind = 'none' | 'image' | 'video'
export type ClockVideoState = { generation: number; phase: 'idle' | 'taking-over' | 'active' | 'paused-loading' | 'paused-ready' | 'failed' }
const videoTimeoutMs = 8000
let videoGeneration = 0

interface ClockPrefs {
  skin: ClockSkin
  hour12: boolean
  showSeconds: boolean
  zen: boolean
  bgKind: ClockBgKind
  bgSource: 'none' | 'cep' | 'blob'
  bgPath: string
  bgName: string
  bgAssetId: string
  dim: number
  blur: number
  fit: 'cover' | 'contain'
  videoPaused: boolean
  videoRate: number
}

const prefsStorageKey = 'aelocalizer-cep-clock-prefs-v1'
const clockStore = createBackdropStore('aelocalizer-cep-clock-backdrop')

function normalizePrefs(raw: Partial<ClockPrefs> | null): ClockPrefs {
  raw ??= {}
  const bgSource = raw.bgSource === 'cep' || raw.bgSource === 'blob' ? raw.bgSource : 'none'
  return {
    skin: raw.skin === 'timecode' || raw.skin === 'neon' ? raw.skin : 'studio',
    hour12: Boolean(raw.hour12),
    showSeconds: raw.showSeconds !== false,
    zen: Boolean(raw.zen),
    bgKind: raw.bgKind === 'image' || raw.bgKind === 'video' ? raw.bgKind : 'none',
    bgSource,
    bgPath: typeof raw.bgPath === 'string' ? raw.bgPath : '',
    bgName: typeof raw.bgName === 'string' ? raw.bgName : '',
    bgAssetId: typeof raw.bgAssetId === 'string' ? raw.bgAssetId : bgSource === 'blob' ? 'current' : '',
    dim: typeof raw.dim === 'number' && Number.isFinite(raw.dim) ? Math.max(0, Math.min(88, raw.dim)) : 52,
    blur: typeof raw.blur === 'number' && Number.isFinite(raw.blur) ? Math.max(0, Math.min(18, raw.blur)) : 2,
    fit: raw.fit === 'contain' ? 'contain' : 'cover',
    videoPaused: Boolean(raw.videoPaused),
    videoRate: typeof raw.videoRate === 'number' && [0.5, 1, 1.5].includes(raw.videoRate) ? raw.videoRate : 1,
  }
}

const defaultPrefs = normalizePrefs(null)
const prefKeys = Object.keys(defaultPrefs) as (keyof ClockPrefs)[]
function loadPrefs(): ClockPrefs {
  const raw = readInitialSharedUiState().clockPrefs ?? readJsonPreference<Partial<ClockPrefs>>(prefsStorageKey)
  return raw ? normalizePrefs(raw) : defaultPrefs
}

const clockWallpaperKind = () => {
  const prefs = loadPrefs()
  const configured = prefs.bgSource === 'blob' ? Boolean(prefs.bgAssetId) : prefs.bgSource === 'cep' && Boolean(prefs.bgPath)
  return configured ? prefs.bgKind : 'none'
}
export function useClockWallpaperKind() {
  return useSyncExternalStore(subscribeSharedUiState, clockWallpaperKind)
}

function periodGreeting(hour: number) {
  if (hour < 6) return '深夜肝片中 · 注意休息'
  if (hour < 11) return '早安开工 · 状态拉满'
  if (hour < 14) return '午间创作 · 记得补水'
  if (hour < 18) return '午后灵感 · 丝滑输出'
  if (hour < 23) return '晚间制作 · 黄金时段'
  return '夜深了 · 记得 Ctrl+S'
}

const weekLabels = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function whileVisible(start: () => () => void) {
  let stop: (() => void) | undefined
  function sync() {
    stop?.()
    stop = document.hidden ? undefined : start()
  }
  sync()
  document.addEventListener('visibilitychange', sync)
  return () => { document.removeEventListener('visibilitychange', sync); stop?.() }
}

const pad = (n: number) => String(n).padStart(2, '0')

function ClockFace({ hour12, showSeconds, fps, onHour }: {
  hour12: boolean; showSeconds: boolean; fps: number; onHour: (hour: number) => void
}) {
  const [now, setNow] = useState(() => new Date())
  const hour = now.getHours()
  useEffect(() => onHour(hour), [hour, onHour])
  // 时间码仅刷新数字区。按系统时间对齐下一格，避免累积漂移和高刷屏逐帧空转。
  useEffect(() => whileVisible(() => {
    const period = showSeconds || fps > 0 ? 1000 : 60000
    const ticks = Math.min(fps || 1, 30)
    let timer = 0
    function update() {
      const ms = Date.now(), elapsed = ms % period
      const next = Math.floor(elapsed * ticks / period) + 1
      setNow(new Date(ms))
      timer = window.setTimeout(update, Math.ceil(next * period / ticks) - elapsed)
    }
    update()
    return () => window.clearTimeout(timer)
  }), [fps, showSeconds])

  return <div className="clock-hero">
    <div className="clock-digits time" aria-live="off">
      <span className="clock-hm">{pad(hour12 ? hour % 12 || 12 : hour)}:{pad(now.getMinutes())}</span>
      {(showSeconds || !!fps) && <span className="clock-sec">:{pad(now.getSeconds())}</span>}
      {!!fps && <span className="clock-frames">:{pad(Math.floor(now.getMilliseconds() * fps / 1000))}</span>}
      {hour12 && <span className="clock-ampm">{hour >= 12 ? 'PM' : 'AM'}</span>}
    </div>
    <div className="clock-date-row">
      <span>{now.getFullYear()}年{now.getMonth() + 1}月{now.getDate()}日 · {weekLabels[now.getDay()]}</span>
      {!!fps && <span className="clock-fps-badge time">{fps} FPS</span>}
    </div>
  </div>
}

export function ClockStudio({
  adapter, ready = false, selection, onDetach, standalone = false, plain = false, onVideoState, videoGrant,
}: {
  adapter: Adapter
  ready?: boolean
  selection: Selection | null
  onDetach?: () => void
  standalone?: boolean
  plain?: boolean
  onVideoState?: (state: ClockVideoState) => void
  videoGrant?: number
}) {
  const [prefs, setPrefs] = useState<ClockPrefs>(loadPrefs)
  const prefsRef = useRef(prefs)
  const [hour, setHour] = useState(() => new Date().getHours())
  const [settingsOpen, setSettingsOpen] = useState(false)
  const pickSeq = useRef(0)
  const [wallpaperAttempt, setWallpaperAttempt] = useState(0)
  useEffect(() => () => { ++pickSeq.current }, [plain])
  const [bgError, setBgError] = useState('')
  const videoRef = useRef<HTMLVideoElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const duration = selection?.composition?.frameDuration
  const compFps = duration && duration > 0 ? Math.max(12, Math.min(120, Math.round(1 / duration))) : 24

  useEffect(() => subscribeSharedUiState(shared => {
    if (shared.clockPrefs === undefined) return
    const incoming = normalizePrefs(shared.clockPrefs)
    const changed = (key: keyof ClockPrefs) => incoming[key] !== prefsRef.current[key]
    if (!prefKeys.some(changed)) return
    if (clockWallpaperKeys.some(changed)) ++pickSeq.current
    prefsRef.current = incoming
    setPrefs(incoming)
  }), [])

  useEffect(() => {
    if (!ready) return
    let active = true
    void fetchSharedUiState(adapter).then(remote => {
      if (!active || !remote || readInitialSharedUiState().clockPrefs) return
      const local = prefsRef.current
      if (prefKeys.some(key => local[key] !== defaultPrefs[key])) pushSharedUiState(adapter, { clockPrefsPatch: { ...local } })
    })
    return () => { active = false }
  }, [adapter, ready])

  const bgKind = plain ? 'none' : prefs.bgKind
  const blob = useBackdropBlob(prefs.bgSource === 'blob' && bgKind !== 'none' ? prefs.bgAssetId : '', clockStore.read)
  const originalBgUrl = bgKind === 'none' ? ''
    : prefs.bgSource === 'cep' && prefs.bgPath ? adapter.assetUrl(prefs.bgPath)
      : prefs.bgSource === 'blob' && blob !== null ? blob : ''
  const generation = useMemo(() => ++videoGeneration, [adapter, bgKind, prefs.bgSource, prefs.bgPath, prefs.bgAssetId, wallpaperAttempt])
  const backdrop = useOptimizedBackdropImage(originalBgUrl, bgKind, prefs.bgName, generation)
  const bgUrl = backdrop.url
  const missingBlob = bgKind !== 'none' && prefs.bgSource === 'blob' && blob === null
  const [playedGeneration, setPlayedGeneration] = useState<number>()
  const [videoFailure, setVideoFailure] = useState<{ generation: number; reason: 'frame' | 'playback' }>()
  const videoConfigured = bgKind === 'video' && (prefs.bgSource === 'blob' ? !!prefs.bgAssetId : !!originalBgUrl)
  const frameReady = backdrop.status === 'ready'
  const failure = videoFailure?.generation === generation ? videoFailure.reason : undefined
  const videoPhase: ClockVideoState['phase'] = !videoConfigured ? 'idle'
    : missingBlob || backdrop.status === 'error' || failure ? 'failed'
      : prefs.videoPaused ? (frameReady ? 'paused-ready' : 'paused-loading')
        : playedGeneration === generation ? 'active' : 'taking-over'
  useLayoutEffect(() => () => { onVideoState?.({ generation, phase: 'idle' }) }, [generation, onVideoState])
  useLayoutEffect(() => { onVideoState?.({ generation, phase: videoPhase }) }, [generation, videoPhase, onVideoState])
  // 父面板暂停底层视频后才会允许时钟接管播放。
  const usableVideo = videoConfigured && videoPhase !== 'failed'
  const granted = usableVideo && (!onVideoState || videoGrant === generation)
  const wallpaperError = missingBlob ? '无法从浏览器存储读取该壁纸，请重新选择。' : backdrop.status === 'error'
    ? '无法加载时光背景（文件可能已移动、损坏或格式不受支持）。'
    : failure === 'frame' ? '时光视频首帧加载超时，已保留底层壁纸。'
      : failure === 'playback' ? '时光视频未能开始播放，已恢复底层壁纸。' : ''
  const wallpaperStyle = {
    objectFit: prefs.fit,
    filter: prefs.blur > 0 ? `blur(${prefs.blur}px)` : undefined,
    transform: prefs.blur > 0 && prefs.fit === 'cover' ? 'scale(1.05)' : undefined,
  } as const

  useLayoutEffect(() => {
    if (!usableVideo || frameReady) return
    return whileVisible(() => {
      const timer = window.setTimeout(() => setVideoFailure({ generation, reason: 'frame' }), videoTimeoutMs)
      return () => window.clearTimeout(timer)
    })
  }, [generation, usableVideo, frameReady])
  useLayoutEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = prefs.videoRate
  }, [bgUrl, generation, prefs.videoRate])
  useLayoutEffect(() => {
    const video = videoRef.current
    if (!granted || !frameReady || !video || prefs.videoPaused) return
    return whileVisible(() => {
      let pending = true
      function finish(failed: boolean) {
        // 暂停、隐藏或替换源会中止旧 play()，迟到的拒绝不能影响下一次播放。
        if (!pending || document.hidden || prefsRef.current.videoPaused) return
        pending = false
        window.clearTimeout(timer)
        if (failed) setVideoFailure({ generation, reason: 'playback' })
        else setPlayedGeneration(generation)
      }
      const playing = () => finish(false)
      const fail = () => finish(true)
      const timer = window.setTimeout(fail, videoTimeoutMs)
      video.addEventListener('playing', playing)
      void video.play().catch(fail)
      return () => {
        pending = false
        window.clearTimeout(timer)
        video.removeEventListener('playing', playing)
        video.pause()
        setPlayedGeneration(undefined)
      }
    })
  }, [granted, prefs.videoPaused, bgUrl, frameReady, generation])

  function updatePrefs(patch: Partial<ClockPrefs>, retryWallpaper = false) {
    setBgError('')
    if (retryWallpaper) setWallpaperAttempt(attempt => attempt + 1)
    const previous = prefsRef.current
    const next = { ...previous, ...patch }
    const changed = (key: keyof ClockPrefs) => next[key] !== previous[key]
    const keys = prefKeys.filter(changed)
    if (!keys.length) return
    prefsRef.current = next
    setPrefs(next)
    const clockPrefsPatch = Object.fromEntries(keys.map(key => [key, next[key]]))
    if (clockWallpaperKeys.some(changed)) for (const key of clockWallpaperKeys) clockPrefsPatch[key] = next[key]
    pushSharedUiState(adapter, { clockPrefsPatch })
    if (previous.bgAssetId !== next.bgAssetId) {
      retireBackdropAsset(clockStore, 'clockPrefs', previous.bgAssetId)
      retireBackdropAsset(clockStore, 'clockPrefs', next.bgAssetId)
    }
  }

  function chooseBackdrop() {
    if (adapter.mode === 'cep') void pickBackdrop()
    else fileInputRef.current?.click()
  }
  async function pickBackdrop(file?: File) {
    const seq = ++pickSeq.current
    setBgError('')
    try {
      const path = file ? '' : (await adapter.host<{ paths: string[] }>('pickFiles', { kind: 'backdrop', multiple: false })).paths[0]
      if (!file && !path) return
      const assetId = file ? newBackdropAssetId() : ''
      if (file) await clockStore.put(assetId, file)
      if (seq !== pickSeq.current) {
        if (assetId) void clockStore.remove(assetId).catch(console.warn)
        return
      }
      const name = file?.name ?? (path.split(/[\\/]/).pop() || path)
      const video = file?.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|avi|mkv|ogg)$/i.test(name)
      updatePrefs({ bgKind: video ? 'video' : 'image', bgSource: file ? 'blob' : 'cep',
        bgAssetId: assetId, bgPath: path, bgName: name, videoPaused: false }, true)
    } catch (failure) {
      if (seq === pickSeq.current) setBgError((file ? '无法保存壁纸：' : '') + errorText(failure))
    }
  }

  function clearBackdrop() {
    ++pickSeq.current
    updatePrefs({ bgKind: 'none', bgSource: 'none', bgAssetId: '', bgPath: '', bgName: '', videoPaused: false })
  }

  const mountWallpaper = !!bgUrl && !failure
  // 暂停时复用已挂载的视频预载首帧，收到播放权之前不覆盖底层壁纸。
  const hidePausedPreload = videoConfigured && prefs.videoPaused && (!frameReady || !granted)
  return <section
    className={'clock-studio skin-' + prefs.skin + (mountWallpaper && !hidePausedPreload ? ' has-wallpaper' : '') + (prefs.zen ? ' is-zen' : '') + (standalone ? ' is-standalone' : '')}
    aria-label="时光时钟与日期">
    {mountWallpaper && <div className="clock-wallpaper" aria-hidden="true" style={hidePausedPreload ? { visibility: 'hidden' } : undefined}>
      {prefs.bgKind === 'video' ? (
        <video ref={videoRef} key={generation} src={bgUrl} muted loop playsInline preload="auto" style={wallpaperStyle}
          onError={backdrop.onError} onLoadedData={backdrop.onReady} />
      ) : (
        <img key={bgUrl} src={bgUrl} decoding="async" alt="" style={wallpaperStyle}
          onError={backdrop.onError} />
      )}
      <div className="clock-wallpaper-scrim" style={{ backgroundColor: `rgba(6, 7, 12, ${prefs.dim / 100})` }} />
    </div>}

    <div className="clock-content">
      <header className="clock-topbar">
        <div className="clock-greeting">
          <span className="clock-live-dot" aria-hidden="true" />
          <span className="ellipsis">{periodGreeting(hour)}</span>
        </div>
        <div className="clock-top-actions">
          {!plain && <IconButton icon="image" className="quiet" label="添加或更换自定义图片 / 视频背景"
            onClick={chooseBackdrop} />}
          {bgKind !== 'none' && <IconButton icon="trash" className="quiet" label="清除背景" onClick={clearBackdrop} />}
          <IconButton icon="settings" className={settingsOpen ? '' : 'quiet'} label="时钟样式与背景外观设置"
            aria-expanded={settingsOpen} onClick={() => setSettingsOpen(prev => !prev)} />
          <IconButton icon={prefs.zen ? 'fit' : 'zoom'} className={prefs.zen ? '' : 'quiet'}
            label={prefs.zen ? '退出纯净沉浸模式' : '纯净沉浸模式（仅保留壁纸与时钟）'}
            aria-pressed={prefs.zen} onClick={() => updatePrefs({ zen: !prefs.zen })} />
          {!standalone && onDetach && <IconButton icon="popout" className="quiet"
            label="拆出独立「映 · 时光」面板并自由停靠到 AE 任意角落" onClick={onDetach} />}
        </div>
      </header>

      {!plain && <input ref={fileInputRef} type="file" accept="image/*,video/*" hidden onChange={event => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (file) void pickBackdrop(file)
      }} />}
      <ClockFace hour12={prefs.hour12} showSeconds={prefs.showSeconds}
        fps={prefs.skin === 'timecode' ? compFps : 0} onHour={setHour} />

      {wallpaperError && <Notice error>{wallpaperError}</Notice>}
      {!plain && bgError && <Notice error>{bgError}</Notice>}

      {settingsOpen && <section className="clock-settings-drawer" aria-label="时钟与自定义背景设置">
        <div className="clock-setting-block">
          <span className="clock-setting-label">时钟风格</span>
          <div className="clock-skin-pills">
            {([['studio', '极简影棚'], ['timecode', '电影时间码'], ['neon', '赛博霓虹']] as const).map(([id, label]) =>
              <button key={id} type="button" aria-pressed={prefs.skin === id}
                onClick={() => updatePrefs({ skin: id })}>{label}</button>)}
          </div>
        </div>
        <div className="clock-setting-toggles">
          <label><input type="checkbox" checked={prefs.hour12} onChange={e => updatePrefs({ hour12: e.target.checked })} /> 12 小时制</label>
          <label><input type="checkbox" checked={prefs.showSeconds} onChange={e => updatePrefs({ showSeconds: e.target.checked })} /> 显示秒数</label>
        </div>
        {!plain && <div className="clock-setting-block">
          <div className="clock-bg-head">
            <span className="clock-setting-label">自定义图片 / 视频背景</span>
            {prefs.bgName && <small className="ellipsis">{prefs.bgName}</small>}
          </div>
          <div className="button-row">
            <IconButton icon="image" className="primary" label="选择图片或视频作为时光壁纸"
              onClick={chooseBackdrop}>选图片 / 视频</IconButton>
            {bgUrl && prefs.bgKind === 'video' && <>
              <IconButton icon={prefs.videoPaused ? 'play' : 'stop'} className="quiet"
                label={prefs.videoPaused ? '继续播放背景视频' : '暂停背景视频'}
                onClick={() => updatePrefs({ videoPaused: !prefs.videoPaused })} />
              <button type="button" className="quiet time"
                onClick={() => updatePrefs({ videoRate: prefs.videoRate === 1 ? 0.5 : prefs.videoRate === 0.5 ? 1.5 : 1 })}>
                {prefs.videoRate}×
              </button>
            </>}
            {bgUrl && <button type="button" className="quiet"
              onClick={() => updatePrefs({ fit: prefs.fit === 'cover' ? 'contain' : 'cover' })}>
              {prefs.fit === 'cover' ? '铺满' : '完整'}
            </button>}
          </div>
          {bgUrl && <div className="clock-sliders">
            <label>
              <span>压暗遮罩 <em className="time">{prefs.dim}%</em></span>
              <input type="range" min={12} max={88} value={prefs.dim} onChange={e => updatePrefs({ dim: Number(e.target.value) })} />
            </label>
            <label>
              <span>背景模糊 <em className="time">{prefs.blur}px</em></span>
              <input type="range" min={0} max={18} value={prefs.blur} onChange={e => updatePrefs({ blur: Number(e.target.value) })} />
            </label>
          </div>}
        </div>}
      </section>}
    </div>
  </section>
}
