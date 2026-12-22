import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { Adapter, Job } from './types'
import { capturePointer, formatTime, IconButton, Notice, releasePointer, timecode } from './ui'
import './enhance-preview.css'

export function LiveEnhancement({ adapter, job }: { adapter: Adapter; job: Job }) {
  const frame = job.enhancementFrame
  const before = frame && adapter.assetUrl(frame.originalPath)
  const after = frame?.enhancedPath && adapter.assetUrl(frame.enhancedPath)
  const [loaded, setLoaded] = useState<{ before: string; after?: string; layerId: number; time?: number }>()
  const [failed, setFailed] = useState(false)
  const layerId = frame?.layerId
  const time = frame?.compositionTime

  useEffect(() => {
    if (!before || layerId === undefined) return
    // 两张大图同时就绪后再换帧，避免把上一帧和新一帧短暂叠到一起。
    const urls = after ? [before, after] : [before]
    let remaining = urls.length
    const images = urls.map(src => {
      const image = new Image()
      image.onload = () => {
        if (--remaining) return
        setLoaded({ before, after, layerId, time })
        setFailed(false)
      }
      image.onerror = error => {
        console.warn('Cannot decode live enhancement frame', error)
        setFailed(true)
      }
      image.src = src
      return image
    })
    return () => {
      for (const image of images) {
        image.onload = image.onerror = null
        if (!image.complete) image.removeAttribute('src')
      }
    }
  }, [before, after, layerId, time])

  const comparison = useMemo(() => loaded?.after && <EnhancePreview before={loaded.before} after={loaded.after} image />, [loaded])
  if (!loaded || loaded.layerId !== layerId) return <div className="preview-empty compact">
    {failed ? '无法读取预览帧' : job.state === 'queued' ? '等待处理' : '正在读取原片…'}
  </div>
  return <>
    <div className="enhance-frame-info">
      <span>{job.selection.layers.find(layer => layer.id === loaded.layerId)?.name}</span>
      {loaded.time !== undefined && <strong aria-label="当前画面时间">{timecode(loaded.time, job.selection)}</strong>}
    </div>
    {comparison ||
      <div className="enhance-compare"><img src={loaded.before} alt="原片" /><span className="enhance-label">原片</span></div>}
    {failed && <Notice>当前帧未能加载，保留上一帧。</Notice>}
  </>
}

const initialView = { zoom: 1, x: 50, y: 50 }
const noDuration = [0, 0]
const clamp = (value: number) => Math.max(0, Math.min(100, value))
type Pan = { id: number; originX: number; originY: number; x: number; y: number; dx: number; dy: number; frame?: number }

export function EnhancePreview({ before, after, image, frameRate }: { before: string; after: string; image: boolean; frameRate?: number }) {
  const [split, setSplit] = useState(50)
  const [view, setView] = useState(initialView)
  const { zoom } = view
  const [expanded, setExpanded] = useState(false)
  const [nearDivider, setNearDivider] = useState(false)
  const [panning, setPanning] = useState(false)
  const pan = useRef<Pan>()
  const stageRef = useRef<HTMLDivElement>(null)
  const original = useRef<HTMLVideoElement>(null)
  const processed = useRef<HTMLVideoElement>(null)
  const [duration, setDuration] = useState(noDuration)
  const [elapsed, setElapsed] = useState(0)
  const elapsedRef = useRef(0)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState('')
  const end = Math.max(...duration)
  const ready = duration.every(seconds => seconds > 0)
  const leader = duration.indexOf(end)

  function progress(time: number) {
    elapsedRef.current = time
    setElapsed(time)
  }

  function pause() {
    original.current?.pause()
    processed.current?.pause()
    setPlaying(false)
  }

  function toggleExpanded() {
    const player = leader === 0 ? original.current : processed.current
    if (player && ready) progress(player.currentTime)
    pause()
    setError('')
    setDuration(noDuration)
    setPanning(false)
    setNearDivider(false)
    setExpanded(value => !value)
  }

  useEffect(() => {
    setError('')
    setPlaying(false)
    setDuration(noDuration)
    progress(0)
  }, [before, after, image])

  useEffect(() => {
    if (!expanded) return
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      toggleExpanded()
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [expanded, ready, leader])

  useEffect(() => {
    const stage = stageRef.current!
    if (expanded) stage.parentElement?.focus()
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      if (pan.current || !event.deltaY) return
      const rect = stage.getBoundingClientRect()
      setView(prev => {
        const next = Math.max(1, Math.min(4, prev.zoom * (event.deltaY < 0 ? 2 : 0.5)))
        if (next === prev.zoom) return prev
        if (next === 1) return initialView
        // 按变换前后的比例移动缩放原点，使指针下的像素不跳动。
        const factor = (next / prev.zoom - 1) / (next - 1)
        return { zoom: next,
          x: clamp(prev.x + ((event.clientX - rect.left) * 100 / rect.width - prev.x) * factor),
          y: clamp(prev.y + ((event.clientY - rect.top) * 100 / rect.height - prev.y) * factor) }
      })
    }
    stage.addEventListener('wheel', wheel, { passive: false })
    return () => {
      stage.removeEventListener('wheel', wheel)
      if (pan.current?.frame !== undefined) cancelAnimationFrame(pan.current.frame)
      pan.current = undefined
    }
  }, [expanded])

  function seek(time: number) {
    pause()
    const target = Math.max(0, Math.min(end || time, time))
    for (const video of [original.current, processed.current]) {
      if (video && Number.isFinite(video.duration)) video.currentTime = Math.min(video.duration, target)
    }
    progress(target)
  }

  async function play() {
    const pair = [original.current, processed.current]
    if (elapsedRef.current >= end) seek(0)
    try {
      setPlaying(true)
      await Promise.all(pair.map(video => video && video.currentTime < video.duration ? video.play() : undefined))
    } catch (reason) {
      if (original.current !== pair[0] || (reason instanceof DOMException && reason.name === 'AbortError')) return
      pause()
      setError('对比预览播放失败，请重新生成预览。')
      console.warn('Cannot play enhancement preview', reason)
    }
  }

  // 仅去重和旧版任务的预览时长可能不同，较短的一侧停在末帧。
  function sync(index: number, video: HTMLVideoElement) {
    if (!ready || index !== leader) return
    progress(video.currentTime)
    if (video.ended) return pause()
    const follower = index === 0 ? processed.current : original.current
    if (!video.paused && follower && !follower.seeking && !follower.ended &&
        Math.abs(video.currentTime - follower.currentTime) > 0.05) {
      follower.currentTime = Math.min(video.currentTime, follower.duration)
    }
  }

  function failed() {
    pause()
    setError('无法读取对比画面，请重新生成预览。')
  }

  function nearSplit(x: number, box: DOMRect) {
    return split > 0 && split < 100 && Math.abs(x - box.left - split * box.width / 100) < 22
  }

  function drawPan(drag: Pan) {
    drag.frame = undefined
    setView({ zoom, x: clamp(drag.x), y: clamp(drag.y) })
  }

  function finishPan(event: PointerEvent<HTMLInputElement>) {
    const drag = pan.current
    if (!drag || drag.id !== event.pointerId) return
    if (drag.frame !== undefined) {
      cancelAnimationFrame(drag.frame)
      drawPan(drag)
    }
    pan.current = undefined
    setPanning(false)
    releasePointer(event.currentTarget, drag.id)
  }

  const resetZoom = () => setView(initialView)
  const divider = (split + view.x * (zoom - 1)) / zoom
  const stageCursor = panning ? 'grabbing' : (zoom === 1 || nearDivider) ? 'ew-resize' : 'grab'

  const content = <div className={'enhance-shell' + (expanded ? ' is-fullscreen' : '')}
    tabIndex={-1}
    onKeyDown={event => {
      const target = event.target as HTMLElement | null
      if (target && /^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/i.test(target.tagName)) return
      if (event.key === '0' && !event.ctrlKey && !event.metaKey) {
        event.preventDefault()
        resetZoom()
      } else if (!image && ready && !error && (event.code === 'Space' || event.key === ' ')) {
        event.preventDefault()
        if (playing) pause()
        else void play()
      } else if (!image && ready && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault()
        const fps = frameRate && Number.isFinite(frameRate) && frameRate > 0 ? frameRate : 24
        const step = event.shiftKey ? 0.25 : 1 / fps
        seek(elapsedRef.current + (event.key === 'ArrowRight' ? step : -step))
      }
    }}>
    {expanded && <header className="enhance-fs-bar">
      <strong>前后对比审片</strong>
      <span className="enhance-fs-hint">滚轮缩放 · 拖动中线对比 · 放大后拖动画面平移 · 空格播停 · Esc 退出</span>
      <IconButton icon="close" label="退出大窗对比" onClick={toggleExpanded}>返回面板</IconButton>
    </header>}
    <div ref={stageRef} className={'enhance-compare' + (nearDivider ? ' is-near-split' : '') + (zoom > 1 ? ' is-zoomed' : '')}
      onDoubleClick={event => {
        if (zoom > 1) return resetZoom()
        const rect = event.currentTarget.getBoundingClientRect()
        setView({ zoom: 2, x: clamp((event.clientX - rect.left) * 100 / rect.width),
          y: clamp((event.clientY - rect.top) * 100 / rect.height) })
      }}>
      {[before, after].map((src, index) => {
        const label = index === 0 ? '原片' : '增强后'
        const style = {
          transform: 'scale(' + zoom + ')', transformOrigin: view.x + '% ' + view.y + '%',
          clipPath: index === 0 ? 'inset(0 ' + (100 - divider) + '% 0 0)' : 'inset(0 0 0 ' + divider + '%)',
        }
        return image ? <img key={index} src={src} alt={label} style={style} onError={failed} /> :
          <video key={index} ref={index === 0 ? original : processed} src={src} aria-label={label}
            style={style} muted={index === 0} playsInline preload="auto" onError={failed}
            onLoadedMetadata={event => {
              const video = event.currentTarget
              const seconds = video.duration
              if (elapsedRef.current > 0 && Number.isFinite(seconds) && seconds > 0) {
                video.currentTime = Math.min(seconds, elapsedRef.current)
              }
              setDuration(previous => previous.map((value, i) => i === index ? seconds : value))
            }}
            onTimeUpdate={event => sync(index, event.currentTarget)} onEnded={event => sync(index, event.currentTarget)} />
      })}
      {split > 22 && <span className="enhance-label">原片</span>}
      {split < 78 && <span className="enhance-label right">增强后</span>}
      {zoom > 1 && <span className="enhance-zoom-badge" aria-hidden="true">{zoom}× · 拖画面平移 / 双击复位</span>}
      {split > 0 && split < 100 && <span className="enhance-split" style={{ left: split + '%' }} aria-hidden="true" />}
      <input type="range" value={split} min={0} max={100} aria-label="拖动对比处理前后"
        aria-valuetext={'处理前 ' + split + '%，处理后 ' + (100 - split) + '%'}
        style={{ cursor: stageCursor }}
        onPointerDown={event => {
          if (zoom === 1 || pan.current) return
          const box = event.currentTarget.getBoundingClientRect()
          if (nearSplit(event.clientX, box)) return
          event.preventDefault()
          const dx = 100 / box.width / (zoom - 1), dy = 100 / box.height / (zoom - 1)
          capturePointer(event.currentTarget, event.pointerId)
          pan.current = { id: event.pointerId, dx, dy, x: view.x, y: view.y,
            originX: view.x + event.clientX * dx, originY: view.y + event.clientY * dy }
          setPanning(true)
        }}
        onPointerMove={event => {
          const drag = pan.current
          if (!drag) {
            const near = zoom > 1 && nearSplit(event.clientX, event.currentTarget.getBoundingClientRect())
            if (near !== nearDivider) setNearDivider(near)
            return
          }
          if (drag.id !== event.pointerId) return
          drag.x = drag.originX - event.clientX * drag.dx
          drag.y = drag.originY - event.clientY * drag.dy
          if (drag.frame === undefined) drag.frame = requestAnimationFrame(() => drawPan(drag))
        }}
        onPointerLeave={() => setNearDivider(false)}
        onPointerUp={finishPan} onPointerCancel={finishPan} onLostPointerCapture={finishPan}
        onChange={event => setSplit(Number(event.target.value))} />
    </div>
    <div className="enhance-hud">
      {!image && <div className="enhance-transport enhance-timeline-bar">
        <IconButton icon={playing ? 'pause' : 'play'} label={playing ? '暂停对比' : '播放对比'}
          disabled={!ready || Boolean(error)} onClick={() => playing ? pause() : void play()} />
        <input type="range" min={0} max={end} value={elapsed} step="any" aria-label="预览时间"
          disabled={!ready} onChange={event => seek(Number(event.target.value))} />
        <span className="time">{formatTime(elapsed)} / {formatTime(end)}</span>
      </div>}
      <div className="enhance-transport enhance-mode-bar">
        <div className="enhance-mode-segment" role="group" aria-label="对比显示模式">
          <button type="button" aria-pressed={split === 100} onClick={() => setSplit(100)}>原片{ready && ' ' + formatTime(duration[0])}</button>
          <IconButton icon="split" label="居中对比" aria-pressed={split > 0 && split < 100} onClick={() => setSplit(50)} />
          <button type="button" aria-pressed={split === 0} onClick={() => setSplit(0)}>增强后{ready && ' ' + formatTime(duration[1])}</button>
        </div>
        <div className="enhance-view-actions">
          {zoom > 1 && <button type="button" className="enhance-reset-btn" onClick={resetZoom} title="恢复 1× 全图">复位</button>}
          <IconButton icon={zoom === 4 ? 'fit' : 'zoom'} label={zoom === 4 ? '恢复全图' : '放大到 ' + zoom * 2 + ' 倍'}
            onClick={() => setView(zoom === 4 ? initialView : { ...view, zoom: zoom * 2 })}>{zoom}×</IconButton>
          <IconButton icon={expanded ? 'close' : 'popout'} label={expanded ? '退出大窗对比' : '大窗放大检视对比'}
            onClick={toggleExpanded} />
        </div>
      </div>
    </div>
    {error && <Notice error>{error}</Notice>}
  </div>

  return expanded ? createPortal(content, document.body) : content
}
