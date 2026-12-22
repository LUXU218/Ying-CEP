import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Organize } from './organize'
import { createPortal, flushSync } from 'react-dom'
import type { CSSProperties, PointerEvent, ReactNode } from 'react'
import { readJsonPreference } from './preferences'
import { isHostBusyError, MAX_HOST_READ_AGE_MS, waitForHostRead } from './panel-sync'
import { ProjectTools } from './project-tools'
import { expressionDefaults, ExpressionPreview, type PreviewSettings } from './expression-preview'
import type { Adapter, HostCall as Host, Selection, Snippet } from './types'
import { capturePointer, errorText, Icon, IconButton, IconTab, type IconName, Notice, releasePointer, ToggleButton } from './ui'
import './tools.css'

export type ToolTab = 'layers' | 'expression' | 'project' | 'organize'
type Tool = ToolTab | 'curve'
type Expression = PreviewSettings['preset']
type Curve = { x1: number; y1: number; x2: number; y2: number }
type NamedCurve = { name: string; curve: Curve }

type ToolSelection = {
  token?: string
  project?: { sessionId: string }
  composition?: { id: number } | null
  properties: { id: string; layer: string; name: string; keys: number[]; times?: number[]; intervals?: (string | number)[]
    canEase: boolean; locked?: boolean; canExpress?: boolean }[]
  curve: Curve | null
}

const sections = { layers: '图层', expression: '表达式', curve: '曲线', project: '工程打包', organize: '整理工程' } satisfies Record<Tool, string>
const batchLayerActions = [
  ['rename', 'replace', '改名', '按模板批量重命名所选图层'],
  ['align', 'pin', '对齐', '按设定方向对齐所选图层'],
  ['distribute', 'grid', '分布', '等距分布所选图层'],
  ['stagger', 'clock', '错帧', '按间隔帧数阶梯错开所选图层'],
] as const
const createLayerActions = [
  { action: 'createNull', icon: 'null-box', label: '空对象', tip: '新建空对象（红色标签，可自动绑定所选图层为子级）', tone: 'null', swatch: '#ef5350' },
  { action: 'createAdjustment', icon: 'adjustment', label: '调整', tip: '新建调整图层（淡紫标签），统合下方调色与特效', tone: 'adjustment', swatch: '#b388ff' },
  { action: 'createSolid', icon: 'solid', label: '纯色', tip: '使用下方所选配色新建合成尺寸纯色层（水蓝标签）', tone: 'solid', swatch: '#38bdf8' },
  { action: 'createText', icon: 'text', label: '文本', tip: '新建居中对齐的文本图层（明黄标签）', tone: 'text', swatch: '#fbbf24' },
  { action: 'createShape', icon: 'shape', label: '形状', tip: '新建居中矢量形状图层（翡翠绿标签）', tone: 'shape', swatch: '#f0a4c1' },
  { action: 'createCamera', icon: 'camera', label: '摄像机', tip: '新建居中 3D 摄像机图层（活力橙标签）', tone: 'camera', swatch: '#fb923c' },
] as const
const aeLabelSwatches = [
  { id: 1, name: '红色', hex: '#d94848' },
  { id: 2, name: '黄色', hex: '#e6c245' },
  { id: 3, name: '水蓝', hex: '#52b8d8' },
  { id: 4, name: '粉色', hex: '#e082b4' },
  { id: 5, name: '淡紫', hex: '#9f82e8' },
  { id: 9, name: '绿色', hex: '#48b878' },
  { id: 11, name: '橙色', hex: '#e68a3e' },
  { id: 0, name: '无色', hex: '#555866' },
] as const
const quickLayerActions = [
  ['mirrorX', 'mirror-x', '水平镜像', '水平镜像'],
  ['mirrorY', 'mirror-y', '垂直镜像', '垂直镜像'],
  ['trimIn', 'trim-in', '裁入点', '将入点裁到播放头'],
  ['trimOut', 'trim-out', '裁出点', '将出点裁到播放头'],
  ['splitAtPlayhead', 'split', '切分图层', '在播放头位置切分所选图层'],
  ['centerInComp', 'center', '居中合成', '将所选图层视觉居中到合成中心'],
  ['fitToComp', 'fit', '适应画面', '等比缩放适应合成画幅并居中'],
  ['reverseOrder', 'reverse', '倒序排列', '翻转所选图层的上下堆叠顺序'],
] as const
const timelineLayerActions = [
  ['precompose', 'precomp', '预合成', '预合成并自动裁剪为选层时间区间'],
  ['parentToLast', 'link', '绑父级', '将其余选层绑定到最后选中的图层'],
  ['unparent', 'unlink', '解父级', '清除所选图层的父级链接'],
  ['sequenceLayers', 'sequence', '顺序排', '按序首尾相连排列所选图层'],
  ['moveInToPlayhead', 'playhead', '移播放头', '整体移动选层使其最早入点对齐播放头'],
  ['workAreaToLayers', 'workarea', '适工作区', '将合成工作区匹配到所选图层区间'],
] as const
const solidSwatches = [
  { hex: '#000000', label: '纯黑' },
  { hex: '#ffffff', label: '纯白' },
  { hex: '#7f8494', label: '中灰' },
  { hex: '#161b2e', label: '深夜蓝' },
  { hex: '#9274f5', label: '幻影紫' },
  { hex: '#00b140', label: '绿幕' },
] as const
const expressionChoices = {
  loop: ['循环', 'retry'], wiggle: ['摆动', 'audio'], bounce: ['回弹', 'curve'], inertialBounce: ['惯性回弹', 'spark'],
  typewriter: ['打字机', 'text'], counter: ['数字滚动', 'sliders'], posterize: ['定格抽帧', 'film'], timeDrive: ['匀速驱动', 'clock'],
} satisfies Record<Expression, [string, IconName]>
const expressionIds = Object.keys(expressionChoices) as Expression[]
const emptySnippet: { id?: string; name: string; code: string } = { name: '', code: '' }
const initialLayer = {
  pattern: '{name} {n}', start: 1, digits: 2, axis: 'x', edge: 'center', target: 'composition', spacing: 'centers',
  anchor: 4, frames: 3, overlapFrames: 0, fitMode: 'contain', reverse: false, expanded: false,
  matchSelection: true, parentNull: true, solidColor: undefined as string | undefined, shapeKind: 'rect',
}

const defaultCurve = { x1: 0.33, y1: 0, x2: 0.67, y2: 1 }
type CurveMode = 'both' | 'in' | 'out'
const curveSelectionOnly = { scope: 'curve', includeCurve: false }
const curveModes = [
  ['out', '缓出', '只写区间起点的出侧'],
  ['in', '缓入', '只写区间终点的入侧'],
  ['both', '出入', '写入区间起点的出侧和终点的入侧'],
] as const

const builtInCurves = [
  { name: '线性', curve: { x1: .25, y1: .25, x2: .75, y2: .75 } },
  { name: '柔和', curve: { x1: .25, y1: .1, x2: .25, y2: 1 } },
  { name: '缓入', curve: { x1: .42, y1: 0, x2: .9, y2: .828 } },
  { name: '缓出', curve: { x1: .1, y1: .172, x2: .58, y2: 1 } },
  { name: '二次缓动', curve: { x1: .45, y1: 0, x2: .55, y2: 1 } },
  { name: '三次缓动', curve: { x1: .65, y1: 0, x2: .35, y2: 1 } },
  { name: '四次缓动', curve: { x1: .76, y1: 0, x2: .24, y2: 1 } },
  { name: '五次缓动', curve: { x1: .83, y1: 0, x2: .17, y2: 1 } },
  { name: '指数缓出', curve: { x1: .16, y1: 1, x2: .3, y2: 1 } },
  { name: '圆形缓入', curve: { x1: .55, y1: 0, x2: .999, y2: .45 } },
  { name: '回弹', curve: { x1: .34, y1: 1.56, x2: .64, y2: 1 } },
  { name: '丝滑', curve: defaultCurve },
].map(curveCard)
const savedCurvesKey = 'aelocalizer-cep-curve-presets-v1'

function loadCurves(): NamedCurve[] {
  const stored = readJsonPreference<NamedCurve[]>(savedCurvesKey)
  if (!Array.isArray(stored)) return []
  const keys = Object.keys(defaultCurve) as (keyof Curve)[]
  return stored.filter(preset => typeof preset?.name === 'string' && preset.curve &&
    keys.every(key => Number.isFinite(preset.curve[key])))
    .map(({ name, curve }) => ({ name, curve: limitCurve(curve) }))
}

function curvePrecisionSignature(curve: Curve) {
  return [curve.x1, curve.y1, curve.x2, curve.y2].map(value => Number(value.toFixed(3))).join(',')
}

function limitCurve(curve: Curve) {
  const { x1, x2, y1, y2 } = curve
  return {
    x1: Math.max(0.001, Math.min(1, x1)), x2: Math.min(0.999, Math.max(0, x2)),
    y1: Math.min(10000, Math.max(-10000, y1)), y2: Math.min(10000, Math.max(-10000, y2)),
  }
}

function plot(x0: number, y0: number, width: number, height = width) {
  return { x: (value: number) => x0 + value * width, y: (value: number) => y0 - value * height }
}

function bezierPath(curve: Curve, { x, y }: ReturnType<typeof plot>) {
  return `M${x(0)} ${y(0)} C${x(curve.x1)} ${y(curve.y1)} ${x(curve.x2)} ${y(curve.y2)} ${x(1)} ${y(1)}`
}

function curveCard(preset: NamedCurve) {
  const { curve } = preset
  const low = Math.min(0, curve.y1, curve.y2), high = Math.max(1, curve.y1, curve.y2)
  const scale = 20 / (high - low)
  return { preset, signature: curvePrecisionSignature(curve), path: bezierPath(curve, plot(2, 2 + high * scale, 32, scale)) }
}

function bezier(t: number, first: number, second: number) {
  return 3 * (1 - t) * (1 - t) * t * first + 3 * (1 - t) * t * t * second + t * t * t
}

function solveCurveT(time: number, curve: Curve) {
  let low = 0
  let high = 1
  for (let i = 0; i < 16; i++) {
    const mid = (high + low) / 2
    if (bezier(mid, curve.x1, curve.x2) < time) low = mid
    else high = mid
  }
  return (high + low) / 2
}

function SelectionBar({ count, property, loading }: { count: number; property?: string; loading: boolean }) {
  const text = count ? `${count} 关键帧${property ? ' · ' + property : ''}` : '未选关键帧'
  return <span className="curve-selection ellipsis" aria-busy={loading} data-tip={text} data-selected={count > 0}>
    {loading ? '正在应用…' : text}
  </span>
}

function CurvePlayback({ curve, coords }: { curve: Curve; coords: ReturnType<typeof plot> }) {
  const [preview, setPreview] = useState<number | null>(null)
  useEffect(() => {
    let frame = 0
    function play(event: KeyboardEvent) {
      if (event.code !== 'Space' || event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return
      if (event.target instanceof Element && event.target.closest('input, button, textarea, select, [contenteditable]')) return
      event.preventDefault()
      if (event.repeat) return
      window.cancelAnimationFrame(frame)
      const start = performance.now()
      const tick = (now: number) => {
        const time = Math.max(0, now - start) / 1000
        setPreview(time < 1 ? time : null)
        if (time < 1) frame = window.requestAnimationFrame(tick)
      }
      frame = window.requestAnimationFrame(tick)
    }
    window.addEventListener('keydown', play)
    return () => {
      window.removeEventListener('keydown', play)
      window.cancelAnimationFrame(frame)
    }
  }, [])

  if (preview == null) return null
  return <circle cx={coords.x(preview)} cy={coords.y(bezier(solveCurveT(preview, curve), curve.y1, curve.y2))}
    className="curve-anchor" r="5" />
}

function CurveGraph({ curve, mode, change, onRead, onCommit, disabled, onDragChange, onEditStart, targetKey, children }: {
  curve: Curve; mode: CurveMode; change: (curve: Curve) => void; onRead: () => void
  onCommit: (curve: Curve) => void; disabled: boolean; onDragChange: (dragging: boolean) => void
  onEditStart: () => void; targetKey: string; children: ReactNode
}) {
  const stage = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 240, height: 200 })
  const [draft, setDraft] = useState<Curve | null>(null)
  const [formula, setFormula] = useState<string | null>(null)
  const parsed = formula !== null ? parseCurve(formula) : null
  const invalid = formula !== null && !parsed
  useLayoutEffect(() => setFormula(null), [curve, targetKey])
  const drag = useRef<{ handle: 1 | 2; cancel: () => void }>()
  useLayoutEffect(() => () => drag.current?.cancel(), [mode, disabled])
  const shown = draft ?? parsed ?? curve
  // 拖拽始终按起点比例采样，显示范围随两个手柄实时变化，避免缩放反过来改变拖动量。
  const low = Math.min(0, shown.y1, shown.y2)
  const high = Math.max(1, shown.y1, shown.y2)
  const pad = size.height < 180 ? 11 : 15
  const unit = Math.max(0, Math.min(size.width - 2 * pad, (size.height - 2 * pad) / (high - low)))
  const coords = plot((size.width - unit) / 2, (size.height + (high + low) * unit) / 2, unit)
  const { x, y } = coords

  useLayoutEffect(() => {
    // CEP 12 中可见的 SVG 也可能返回零尺寸，以外层容器为准，折叠时保留上一次尺寸。
    const container = stage.current!
    function measure() {
      const width = container.clientWidth, height = container.clientHeight
      if (width && height) setSize(old => old.width === width && old.height === height ? old : { width, height })
    }
    measure()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(measure)
      observer.observe(container)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  function beginDrag(event: PointerEvent<SVGSVGElement>) {
    if (disabled || event.button !== 0 || drag.current || document.hidden) return
    const el = event.currentTarget
    const bounds = el.getBoundingClientRect()
    if (!bounds.width || !bounds.height || !unit) return
    // 用实际变换矩阵扣除 viewBox 整数取整后的留白。
    const matrix = el.getScreenCTM()
    if (!matrix || matrix.a <= 0 || matrix.d <= 0) return
    const distance = (n: 1 | 2) => Math.hypot(event.clientX - matrix.e - x(shown[`x${n}`]) * matrix.a,
      event.clientY - matrix.f - y(shown[`y${n}`]) * matrix.d)
    const first = mode === 'in' ? Infinity : distance(1)
    const second = mode === 'out' ? Infinity : distance(2)
    if (Math.min(first, second) > 22) return
    const handle = first <= second ? 1 : 2
    const original = parsed ?? curve
    if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur()
    setFormula(null)
    event.preventDefault()
    const { pointerId, clientX, clientY } = event
    const unitX = unit * matrix.a, unitY = unit * matrix.d
    let frame = 0, moved = false, mirror = false, dx = 0, dy = 0
    let axis: 'x' | 'y' | undefined

    // 固定起拖时的坐标比例。高频移动只更新采样值，每帧及松手时各算一次曲线。
    function sample() {
      const px = original[`x${handle}`] + (axis === 'y' ? 0 : dx / unitX)
      const py = original[`y${handle}`] + (axis === 'x' ? 0 : dy / unitY)
      const next = limitCurve({ ...original, [`x${handle}`]: px, [`y${handle}`]: py })
      if (!mirror) return next
      const other = handle === 1 ? 2 : 1
      next[`x${other}`] = 1 - next[`x${handle}`]
      next[`y${other}`] = 1 - next[`y${handle}`]
      return limitCurve(next)
    }
    function finish(commit: boolean) {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', move, true)
      window.removeEventListener('pointercancel', cancel, true)
      window.removeEventListener('lostpointercapture', lost, true)
      window.removeEventListener('blur', blur)
      window.removeEventListener('keydown', escape)
      document.removeEventListener('visibilitychange', hide)
      drag.current = undefined
      releasePointer(el, pointerId)
      setDraft(null)
      if (commit && moved) change(sample())
      onDragChange(false)
    }
    function move(e: globalThis.PointerEvent) {
      if (e.pointerId !== pointerId) return
      // 部分 CEP 版本拖动中短暂报告 buttons=0，以实际松手或丢失捕获为准。
      if (e.type === 'pointermove' && e.pointerType === 'mouse' && !(e.buttons & 1)) return
      dx = e.clientX - clientX
      dy = clientY - e.clientY
      if (moved || dx * dx + dy * dy >= 4) {
        moved = true
        mirror = e.altKey && mode === 'both'
        if (!e.shiftKey) axis = undefined
        else if (!axis) axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'
        if (!frame && e.type !== 'pointerup') frame = window.requestAnimationFrame(() => {
          frame = 0
          flushSync(() => setDraft(sample()))
        })
      }
      if (e.type === 'pointerup') finish(!document.hidden)
    }
    function lost(e: globalThis.PointerEvent) {
      if (e.pointerId !== pointerId || e.target !== el) return
      if ((e.buttons & 1) && !document.hidden) capturePointer(el, pointerId)
      else finish(!document.hidden)
    }
    function cancel(e: globalThis.PointerEvent) { if (e.pointerId === pointerId) finish(false) }
    function hide() { if (document.hidden) finish(false) }
    function blur() { finish(!document.hidden) }
    function escape(e: KeyboardEvent) { if (e.key === 'Escape') finish(false) }

    drag.current = { handle, cancel: () => finish(false) }
    capturePointer(el, pointerId)
    setDraft(original)
    onDragChange(true)
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', move, true)
    window.addEventListener('pointercancel', cancel, true)
    window.addEventListener('lostpointercapture', lost, true)
    window.addEventListener('blur', blur)
    window.addEventListener('keydown', escape)
    document.addEventListener('visibilitychange', hide)
  }

  const path = bezierPath(shown, coords)
  return <>
    <div ref={stage} className="curve-stage">
      <svg className="curve-graph" data-dragging={!!draft} role="img" aria-label="关键帧贝塞尔曲线"
        style={size} viewBox={`0 0 ${size.width} ${size.height}`} onPointerDown={beginDrag}>
        <defs>
          <linearGradient id="ying-curve" x1="0" y1="1" x2="1" y2="0">
            <stop stopColor="var(--accent)" /><stop offset="100%" stopColor="var(--curve-end)" />
          </linearGradient>
          <linearGradient id="aeloc-curve-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--curve-glow)" stopOpacity=".24" />
            <stop offset="100%" stopColor="var(--curve-glow)" stopOpacity=".02" />
          </linearGradient>
        </defs>
        <rect className="curve-unit-box" x={x(0)} y={y(1)} width={unit} height={unit} />
        <path className="curve-grid" d={[.25, .5, .75].map(n =>
          `M${x(n)} ${y(1)} V${y(0)} M${x(0)} ${y(n)} H${x(1)}`).join(' ')} />
        <path className="curve-axis" d={`M${x(0)} ${y(0)} L${x(1)} ${y(1)}`} />
        <path fill="url(#aeloc-curve-fill)" d={`${path} L${x(1)} ${y(0)} L${x(0)} ${y(0)} Z`} />
        <path className="curve-line" d={path} />
        {([1, 2] as const).map(n => {
          const cx = x(shown[`x${n}`]), cy = y(shown[`y${n}`])
          const active = mode === 'both' || mode === (n === 1 ? 'out' : 'in')
          return <g key={n} className="curve-handle" data-enabled={active} data-dragging={drag.current?.handle === n}
            data-tip={draft || disabled || !active ? undefined : mode === 'both' ? 'Shift 锁定方向 · Alt 对称联动' : 'Shift 锁定方向'}>
            <line x1={x(n - 1)} y1={y(n - 1)} x2={cx} y2={cy} />
            <circle cx={x(n - 1)} cy={y(n - 1)} r="3" className="curve-anchor" />
            <circle cx={cx} cy={cy} r="22" fill="transparent" />
            <circle cx={cx} cy={cy} r="6" className="curve-knob" />
          </g>
        })}
        {!draft && <CurvePlayback curve={curve} coords={coords} />}
      </svg>
    </div>
    <div className="curve-header">
      <input className="curve-controls" type="text" disabled={disabled} aria-label="曲线控制点坐标"
      aria-invalid={invalid} data-tip={invalid ? '请输入四个用逗号分隔的数值，横坐标范围为 0 到 1。' : undefined}
      spellCheck={false} value={formula ?? curvePrecisionSignature(shown)}
      onFocus={event => { onEditStart(); event.currentTarget.select() }}
      onChange={event => { if (!disabled) setFormula(event.currentTarget.value) }}
      onBlur={() => {
        if (!disabled && parsed) { change(parsed); setFormula(null) }
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); setFormula(null) }
        if (event.key === 'Enter' && !invalid) event.currentTarget.blur()
      }} />
      <IconButton icon="scan" label="读取所选关键帧曲线" disabled={disabled} onClick={onRead}>读取</IconButton>
      <IconButton icon="apply" className="primary" label="应用曲线" disabled={disabled || invalid}
        onClick={() => onCommit(parsed ?? curve)}>应用</IconButton>
      {children}
    </div>
  </>
}

function parseCurve(text: string): Curve | null {
  const values = text.trim().replace(/^cubic-bezier\((.*)\)$/i, '$1').split(',').map(value => value.trim())
  if (values.length !== 4 || !values.every(value => /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(value))) return null
  const [x1, y1, x2, y2] = values.map(Number)
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1 || Math.abs(y1) > 10000 || Math.abs(y2) > 10000) return null
  return limitCurve({ x1, y1, x2, y2 })
}

function CurvePresetCard({ name, path, active, busy, apply, remove, rename }: {
  name: string; path: string; active: boolean; busy: boolean; apply: () => void; remove?: () => void; rename?: (value: string) => boolean
}) {
  const [draft, setDraft] = useState<string | null>(null)
  if (draft !== null) return <li className="curve-preset-card is-renaming">
    <form onSubmit={event => { event.preventDefault(); if (rename?.(draft.trim())) setDraft(null) }}>
      <input autoFocus aria-label="曲线名称" maxLength={32} value={draft} onFocus={event => event.target.select()}
        onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); setDraft(null) }
          if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
        }} />
      <button type="submit" disabled={!draft.trim()}>保存</button>
      <button type="button" onClick={() => setDraft(null)}>取消</button>
    </form>
  </li>
  return <li className="curve-preset-card" onContextMenu={event => {
    if (!rename || busy) return
    event.preventDefault()
    setDraft(name)
  }}>
    <button type="button" className="curve-preset" aria-pressed={active} data-tip={`${name} · 预览曲线`}
      disabled={busy} onClick={event => { if (event.detail <= 1) apply() }}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        if (!event.repeat) apply()
      }}>
      <svg viewBox="0 0 36 24" aria-hidden="true">
        <path d={path} vectorEffect="non-scaling-stroke" />
      </svg>
      <span className="ellipsis">{name}</span>
    </button>
    {rename && <IconButton icon="edit" className="curve-rename" label={`重命名「${name}」`} disabled={busy}
      onClick={() => setDraft(name)} />}
    {remove && <IconButton icon="close" label={`取消收藏「${name}」`} disabled={busy} onClick={remove} />}
  </li>
}

const anchors = ['左上', '上中', '右上', '左中', '中心', '右中', '左下', '下中', '右下']

function numberField(label: string, value: number, change: (n: number) => void, min?: number, max?: number, step: number | 'any' = 1) {
  return <label>{label}<input type="number" value={value} min={min} max={max} step={step}
    onChange={event => change(Number(event.target.value))} /></label>
}

function LayerTools({ layer, change, busy, disabled, apply }: {
  layer: typeof initialLayer; change: (value: typeof initialLayer) => void; busy: boolean; disabled: boolean
  apply: (payload: object, created?: string) => void
}) {
  const { pattern, start, digits, axis, target, edge, spacing, anchor, frames, overlapFrames, fitMode,
    matchSelection, parentNull, solidColor = '#000000', shapeKind, reverse, expanded } = layer
  const edit = (patch: Partial<typeof initialLayer>) => change({ ...layer, ...patch })
  const options: Record<string, object> = {
    rename: { pattern, start, digits }, align: { axis, target, edge }, distribute: { axis, spacing }, stagger: { frames, reverse },
    fitToComp: { fitMode }, sequenceLayers: { overlapFrames, reverse }, precompose: { trimToSelection: true },
  }
  function buttons(items: readonly (readonly [string, IconName, string, string])[]) {
    return items.map(([action, icon, text, tip]) => <IconButton icon={icon} key={action} label={tip}
      disabled={disabled || (action === 'rename' && !pattern.trim())}
      onClick={() => apply({ action, ...options[action] })}>{text}</IconButton>)
  }
  function select(label: string, key: 'axis' | 'target' | 'edge' | 'spacing' | 'fitMode', items: Record<string, string>) {
    return <label>{label}<select value={layer[key]} onChange={event => edit({ [key]: event.target.value })}>
      {Object.entries(items).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
    </select></label>
  }
  function anchorAt(anchor: number) {
    edit({ anchor })
    apply({ action: 'anchor', x: (anchor % 3) / 2, y: Math.floor(anchor / 3) / 2 })
  }
  function create(action: typeof createLayerActions[number]['action'], label: string) {
    const payload: Record<string, unknown> = { action, matchSelection }
    if (action === 'createNull') payload.parentSelected = parentNull
    if (action === 'createShape') {
      payload.shapeKind = shapeKind
      if (shapeKind === 'ellipse') label = '圆形形状'
    }
    // 未选色时沿用 AE 脚本的纯色层和形状层默认值，显式选黑色时也要传递。
    if ((action === 'createSolid' || action === 'createShape') && layer.solidColor) {
      payload.color = [1, 3, 5].map(i => Number((parseInt(solidColor.slice(i, i + 2), 16) / 255).toFixed(4)))
    }
    apply(payload, action === 'createNull' || action === 'createCamera' ? label : label + '图层')
  }

  return <div className="ae-layer-stack">
    <section className="ae-tool-card ae-card-create" aria-label="快速新建图层">
      <div className="ae-section-head">
        <h3>新建</h3>
        <div className="ae-head-toggles">
          <ToggleButton pressed={matchSelection} disabled={busy} onPressedChange={matchSelection => edit({ matchSelection })}
            data-tip="开启后自动匹配所选图层的时间区间并置于其上方">匹配</ToggleButton>
          <ToggleButton pressed={parentNull} disabled={busy} onPressedChange={parentNull => edit({ parentNull })}
            data-tip="新建空对象时自动将所选图层绑定为子级">绑定</ToggleButton>
        </div>
        <div className="ae-shape-switch" role="group" aria-label="默认形状类型">
          <button type="button" aria-pressed={shapeKind === 'rect'} onClick={() => edit({ shapeKind: 'rect' })}>矩</button>
          <button type="button" aria-pressed={shapeKind === 'ellipse'} onClick={() => edit({ shapeKind: 'ellipse' })}>圆</button>
        </div>
      </div>
      <div className="ae-create-grid" role="group" aria-label="新建常用图层">
        {createLayerActions.map(({ action, icon, label, tip, tone, swatch }) => <button key={action} type="button"
          className="ae-create-tile" data-tone={tone} disabled={disabled} data-tip={tip} aria-label={tip}
          onClick={() => create(action, label)}>
          <span className="ae-create-icon" style={{ '--tile-color': swatch } as CSSProperties}>
            <Icon name={icon} />
            <i className="ae-create-badge-dot" aria-hidden="true" />
          </span>
          <span>{label}</span>
        </button>)}
      </div>
      <div className="ae-swatch-bar" role="group" aria-label="新建纯色与形状配色">
        <small>配色</small>
        <div className="ae-swatch-list">
          {solidSwatches.map(({ hex, label }) => <button key={hex} type="button"
            className="ae-swatch-dot" style={{ background: label === '绿幕' ? 'var(--tint)' : hex }}
            aria-label={`配色：${label}`} data-tip={`配色：${label}`} aria-pressed={solidColor === hex}
            onClick={() => edit({ solidColor: hex })}>{label === '绿幕' ? '幕' : null}</button>)}
          <label className="ae-swatch-custom" data-tip="自定义颜色">
            <input type="color" value={solidColor} aria-label="自定义新建颜色"
              onChange={(event) => edit({ solidColor: event.target.value })} />
            <span style={{ background: solidColor }} />
          </label>
        </div>
      </div>
    </section>

    <section className="ae-tool-card ae-card-edit" aria-label="锚点与高频编辑">
      <div className="ae-layer-controls">
        <div className="ae-anchor-grid" role="group" aria-label="锚点位置" data-tip="九宫格一键归位锚点">
          {anchors.map((label, index) => <IconButton icon={index === 4 ? 'crosshair' : 'up'} label={`锚点：${label}`} key={label}
            style={{ '--anchor-rotation': `${[-45, 0, 45, -90, 0, 90, -135, 180, 135][index]}deg` } as CSSProperties}
            aria-pressed={anchor === index} disabled={disabled} onClick={() => anchorAt(index)} />)}
        </div>
        <div className="ae-layer-quick-actions" role="group" aria-label="图层快捷操作">
          {buttons(quickLayerActions)}
        </div>
      </div>
    </section>

    <section className="ae-tool-card ae-card-timeline" aria-label="时间线与层级工具">
      <div className="ae-layer-flow-grid" role="group" aria-label="时间线与层级快捷操作">
        {buttons(timelineLayerActions)}
      </div>
      <div className="ae-label-bar" role="group" aria-label="设置选中图层的时间线色标">
        <small>色标</small>
        <div className="ae-label-list">
          {aeLabelSwatches.map(({ id, name, hex }) => <button key={id} type="button"
            className="ae-label-dot" style={{ background: id === 9 ? 'var(--tint)' : hex }} disabled={disabled}
            aria-label={`设为${name}标签`} data-tip={`将所选图层设为${name}标签`}
            onClick={() => apply({ action: 'setLabel', label: id })}>{id === 9 ? '9' : null}</button>)}
        </div>
      </div>
    </section>

    <section className="ae-tool-card ae-card-batch" aria-label="批量编排与参数设置">
      <div className="ae-batch-row">
        <div className="ae-batch-grid" role="group" aria-label="批量图层工具">
          {buttons(batchLayerActions)}
        </div>
        <IconButton icon={expanded ? 'down' : 'settings'} label="展开或收起批量编排参数设置"
          className="ae-layer-options" aria-expanded={expanded}
          aria-controls="ae-layer-tool-settings" onClick={() => edit({ expanded: !expanded })} />
      </div>
      <div className="ae-layer-settings" id="ae-layer-tool-settings" hidden={!expanded}>
        <fieldset className="ae-tool-fields">
          <legend>批量改名</legend>
          <label className="ae-tool-wide">名称模板 · {'{name}'} 原名，{'{n}'} 序号
            <input type="text" value={pattern} onChange={event => edit({ pattern: event.target.value })} />
          </label>
          {numberField('起始序号', start, start => edit({ start }), 0, 999999)}
          {numberField('序号位数', digits, digits => edit({ digits }), 1, 6)}
        </fieldset>
        <fieldset className="ae-tool-fields">
          <legend>对齐与分布</legend>
          {select('方向', 'axis', { x: '水平', y: '垂直' })}
          {select('对齐基准', 'target', { composition: '合成', selection: '选区' })}
          {select('对齐位置', 'edge', { start: axis === 'x' ? '左侧' : '上方', center: '居中', end: axis === 'x' ? '右侧' : '下方' })}
          {select('分布间距', 'spacing', { centers: '中心等距', gaps: '边缘等距' })}
        </fieldset>
        <fieldset className="ae-tool-fields">
          <legend>错帧、排布与适应</legend>
          {numberField('错帧间隔（帧）', frames, frames => edit({ frames }), -10000, 10000)}
          {numberField('顺序重叠（帧）', overlapFrames, overlapFrames => edit({ overlapFrames }), -10000, 10000)}
          {select('适应画面模式', 'fitMode', { contain: '完整包含 (Contain)', cover: '裁切填满 (Cover)' })}
          <ToggleButton pressed={reverse} onPressedChange={reverse => edit({ reverse })}>从下往上排列</ToggleButton>
        </fieldset>
      </div>
    </section>
  </div>
}

function expressionFields(p: PreviewSettings, change: (next: PreviewSettings) => void) {
  switch (p.preset) {
    case 'loop':
      return <label>循环方式<select value={p.mode} onChange={event => change({ ...p, mode: event.target.value })}>
        <option value="cycle">重复 (cycle)</option><option value="pingpong">往返 (pingpong)</option>
        <option value="offset">累加 (offset)</option><option value="continue">延续 (continue)</option>
      </select></label>
    case 'wiggle':
    case 'bounce':
      return <>
        {numberField('频率（Hz）', p.frequency, frequency => change({ ...p, frequency }), 0, 100, .1)}
        {numberField('振幅', p.amplitude, amplitude => change({ ...p, amplitude }), 0, p.preset === 'wiggle' ? 100000 : 10, .1)}
        {p.preset === 'bounce' && numberField('衰减', p.decay, decay => change({ ...p, decay }), 0, 100, .1)}
      </>
    case 'inertialBounce':
      return <>
        {numberField('振幅', p.amp, amp => change({ ...p, amp }), 0, 10, .01)}
        {numberField('频率（Hz）', p.freq, freq => change({ ...p, freq }), .1, 50, .1)}
        {numberField('衰减', p.decay, decay => change({ ...p, decay }), .1, 50, .1)}
      </>
    case 'typewriter':
      return <>
        {numberField('打字速度（字/秒）', p.cps, cps => change({ ...p, cps }), .5, 120, .5)}
        <label>光标符号<input type="text" maxLength={4} value={p.cursor} onChange={event => change({ ...p, cursor: event.target.value })} /></label>
        <ToggleButton pressed={p.blink} onPressedChange={blink => change({ ...p, blink })}>光标闪烁</ToggleButton>
      </>
    case 'counter':
      return <>
        {numberField('起始值', p.from, from => change({ ...p, from }), undefined, undefined, 'any')}
        {numberField('目标值', p.to, to => change({ ...p, to }), undefined, undefined, 'any')}
        {numberField('时长（秒）', p.duration, duration => change({ ...p, duration }), .1, undefined, .1)}
        {numberField('小数位', p.decimals, decimals => change({ ...p, decimals }), 0, 6)}
        <label>前缀<input type="text" maxLength={12} value={p.prefix} onChange={event => change({ ...p, prefix: event.target.value })} /></label>
        <label>后缀<input type="text" maxLength={12} value={p.suffix} onChange={event => change({ ...p, suffix: event.target.value })} /></label>
        <ToggleButton pressed={p.commas} onPressedChange={commas => change({ ...p, commas })}>千分位逗号</ToggleButton>
      </>
    case 'posterize': return numberField('目标帧率（fps）', p.fps, fps => change({ ...p, fps }), 1, 60)
    case 'timeDrive': return numberField('驱动速率（单位/秒）', p.speed, speed => change({ ...p, speed }))
  }
}

function describeCurve(result: ToolSelection) {
  const rows = result.properties.filter(p => p.canEase)
  const normalize = (v: string | number) => typeof v === 'number' ? Math.round(v * 1e6) : v
  const signature = rows.some(p => p.intervals?.length ?? p.keys.length)
    ? JSON.stringify([result.project?.sessionId, result.composition?.id, rows.map(p =>
      [p.id, p.keys, p.times?.map(normalize) ?? [], p.intervals?.map(normalize) ?? []])]) : ''
  return { token: result.token, signature, name: rows[0]?.name, locked: rows.some(p => p.locked),
    count: rows.reduce((sum, p) => sum + p.keys.length, 0) }
}

async function queryCurve(host: Host, mode?: CurveMode) {
  if (mode) {
    const read = host<ToolSelection>('toolSelection', { scope: 'curve', mode, includeCurve: true })
    return waitForHostRead(read, MAX_HOST_READ_AGE_MS)
  }
  try { return await host<ToolSelection>('toolSelection', curveSelectionOnly, { timeoutMs: 8000 }) }
  catch (failure) {
    if (!isHostBusyError(failure) || !failure.result) throw failure
    return waitForHostRead(failure.result as Promise<ToolSelection>, MAX_HOST_READ_AGE_MS)
  }
}

export function Tools({ host, request, selection = null, refresh, curvePage = false, initialTool = 'layers', onTool, titleSlot }: {
  initialTool?: ToolTab; onTool?: (tool: ToolTab) => void; titleSlot?: HTMLElement | null
  host?: Host; request?: Adapter['request']; selection?: Selection | null; refresh?: (source?: 'afterWrite') => void; curvePage?: boolean
}) {
  const [tool, setTool] = useState<Tool>(curvePage ? 'curve' : initialTool)
  useEffect(() => { if (!curvePage) setTool(initialTool) }, [curvePage, initialTool])
  const curveWorkspace = useRef<HTMLElement>(null)
  const [layer, setLayer] = useState(initialLayer)
  const [busy, setBusy] = useState(false)
  const operation = useRef(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null)
  const [curveReadError, setCurveReadError] = useState('')
  const [properties, setProperties] = useState<ToolSelection | null>(null)
  const [expressionTab, setExpressionTab] = useState<'presets' | 'snippets'>('presets')
  const [expression, setExpression] = useState<Expression>('loop')
  const [settings, setSettings] = useState(expressionDefaults)
  const preview = settings[expression]
  const [expressionName] = expressionChoices[expression]
  const [bindSliders, setBindSliders] = useState(false)
  const [replace, setReplace] = useState(false)
  const [snippets, setSnippets] = useState<Snippet[]>([])
  const [snippet, setSnippet] = useState(emptySnippet)
  const snippetRead = useRef(0)
  const [snippetsBusy, setSnippetsBusy] = useState(false)
  const [curve, setCurve] = useState<Curve>(defaultCurve)
  const [curveMode, setCurveMode] = useState<CurveMode>('both')
  const [savedCurves, setSavedCurves] = useState(() => curvePage ? loadCurves() : [])
  const [showSaved, setShowSaved] = useState(false)
  const curveDragging = useRef(false)
  const [curveTarget, setCurveTarget] = useState<ReturnType<typeof describeCurve>>()
  const readGen = useRef(0)
  type CurveRead = { generation: number; manual: boolean; promise: Promise<void | 'expired'> }
  const curveRead = useRef<CurveRead>()
  const readBackoff = useRef({ until: 0, failures: 0 })
  const targetToken = useRef<string>()
  const wakeCurveRead = useRef<() => void>()

  useEffect(() => {
    if (tool !== 'curve' || !notice || notice.error) return
    const timer = window.setTimeout(() => setNotice(null), 1800)
    return () => window.clearTimeout(timer)
  }, [tool, notice])

  function updateCurveTarget(result: ToolSelection) {
    const next = describeCurve(result)
    targetToken.current = next.token
    readBackoff.current = { until: 0, failures: 0 }
    setCurveReadError('')
    setCurveTarget(prev => prev && prev.token === next.token && prev.signature === next.signature &&
      prev.name === next.name && prev.locked === next.locked && prev.count === next.count ? prev : next)
    return next
  }

  const layerIdentity = `${selection?.project?.sessionId}/${selection?.composition?.id}/${selection?.layers.map(layer => layer.id).join(',')}`
  useLayoutEffect(() => {
    ++readGen.current
    targetToken.current = undefined
    setProperties(null)
    setReplace(false)
    setCurveTarget(undefined)
    readBackoff.current = { until: 0, failures: 0 }
    setCurveReadError('')
    return () => { ++readGen.current }
  }, [layerIdentity, host, tool])

  const readCurveTarget = useCallback((mode?: CurveMode) => {
    if (!host || document.hidden || operation.current || curveDragging.current) return
    const manual = mode !== undefined
    if (!manual && document.activeElement?.closest('.curve-controls')) return
    const pending = curveRead.current
    if (pending?.generation === readGen.current && (!manual || pending.manual)) return pending.promise
    if (!manual && Date.now() < readBackoff.current.until) return
    // 手动读取优先，之前发起的选区轮询即使晚返回也不能覆盖结果。
    const generation = ++readGen.current
    const accept = () => generation === readGen.current && !operation.current && !document.hidden
    const promise = queryCurve(host, mode).then(result => {
      if (result === 'expired') {
        if (manual) throw new Error('AE 同步未返回，请重新读取。')
        return 'expired' as const
      }
      if (!accept()) return
      updateCurveTarget(result)
      if (!manual) return
      if (!result.curve) {
        setNotice({ text: result.properties.length
          ? '请选择支持缓动的相邻关键帧，或单选区间一端的关键帧。' : '请在 AE 时间线选择关键帧。', error: true })
        return
      }
      setCurve(limitCurve(result.curve))
      setNotice(null)
    }).catch(failure => {
      if (!accept()) return
      const failures = Math.min(5, readBackoff.current.failures + 1)
      readBackoff.current = { failures, until: Date.now() + Math.min(5000, 350 * 2 ** failures) }
      if (!manual && isHostBusyError(failure)) return
      if (manual) setNotice({ text: errorText(failure), error: true })
      else setCurveReadError(errorText(failure))
    }).finally(() => { if (curveRead.current?.generation === generation) curveRead.current = undefined })
    curveRead.current = { generation, manual, promise }
    return promise
  }, [host])

  useEffect(() => {
    if (!host || tool !== 'curve') return
    let active = true, timer = 0, pointerAt = 0
    const workspace = curveWorkspace.current?.closest('.workspace')
    function schedule(delay: number) {
      window.clearTimeout(timer)
      if (active && !document.hidden && !curveDragging.current) timer = window.setTimeout(() => { void syncCurve() }, delay)
    }
    async function syncCurve() {
      if (!active || document.hidden || curveDragging.current) return
      const outcome = await readCurveTarget()
      schedule(outcome === 'expired' ? 0 : document.hasFocus() ? 800 : 2200)
    }
    const resume = () => schedule(120)
    const enter = () => {
      if (Date.now() - pointerAt < 600) return
      pointerAt = Date.now()
      resume()
    }
    wakeCurveRead.current = resume
    resume()
    window.addEventListener('focus', resume)
    document.addEventListener('visibilitychange', resume)
    workspace?.addEventListener('pointerenter', enter)
    return () => {
      active = false
      wakeCurveRead.current = undefined
      window.clearTimeout(timer)
      window.removeEventListener('focus', resume)
      document.removeEventListener('visibilitychange', resume)
      workspace?.removeEventListener('pointerenter', enter)
    }
  }, [host, tool, layerIdentity, readCurveTarget])

  useEffect(() => {
    if (!request || tool !== 'expression' || expressionTab !== 'snippets') return
    const generation = ++snippetRead.current
    void request<Snippet[]>('/snippets').then(items => {
      if (generation === snippetRead.current) setSnippets(items)
    }).catch(failure => {
      if (generation === snippetRead.current) setNotice({ text: errorText(failure), error: true })
    })
    return () => { ++snippetRead.current }
  }, [request, tool, expressionTab])

  const matching = properties?.properties.filter(p => p.canExpress) ?? []
  async function operate<T>(run: (targetHost: Host) => Promise<T>, success: (data: T) => void, keepNotice = false) {
    if (!host || operation.current) return
    operation.current = true
    setBusy(true)
    if (!keepNotice) setNotice(null)
    try { success(await run(host)) }
    catch (failure) {
      const code = (failure as { code?: string } | null)?.code
      let text = errorText(failure)
      if (code === 'stale_selection') text = tool === 'curve' ? 'AE 中的关键帧选区已变化，请确认选区后重试。'
        : 'AE 中的属性选区已变化，正在重新读取；请确认目标后再应用。'
      setNotice({ text, error: true })
      return code
    } finally {
      operation.current = false
      setBusy(false)
    }
  }

  function readExpressionTarget(keepNotice = false) {
    const generation = readGen.current
    return operate(target => target<ToolSelection>('toolSelection', { scope: 'expression' }), result => {
      if (generation !== readGen.current) return
      if (properties?.token && properties.token !== result.token) setReplace(false)
      setProperties(result)
    }, keepNotice)
  }

  function applyLayer(payload: object, created?: string) {
    void operate(target => target<{ applied: number; parented?: number }>('applyLayerTool', payload), ({ applied, parented }) => {
      const extra = parented ? `，并已绑定 ${parented} 个选层为子级` : ''
      setNotice({ text: created ? `已新建${created}${extra}` : applied ? `已处理 ${applied} 个图层` : '所选项已符合设置' })
      refresh?.('afterWrite')
    })
  }

  async function applyExpression(code?: string) {
    const token = properties?.token, generation = readGen.current
    if (!token) {
      setNotice({ text: '请先读取当前属性选区，再应用表达式。', error: true })
      return readExpressionTarget(true)
    }
    const args = code === undefined ? { ...preview, bindSliders: bindSliders && expression !== 'loop' } : { preset: 'custom', code }
    const failure = await operate(
      target => target<{ applied: number; slidersCreated?: number }>('applyExpression', { ...args, token, replace }),
      ({ applied, slidersCreated }) => {
        const extra = slidersCreated ? `（新建 ${slidersCreated} 个滑块）` : ''
        setNotice({ text: applied ? `已应用到 ${applied} 个属性${extra}` : '所选项已符合设置' })
        setProperties(null)
        setReplace(false)
        refresh?.('afterWrite')
      })
    if (failure === 'stale_selection' && generation === readGen.current) {
      setProperties(null)
      setReplace(false)
      refresh?.('afterWrite')
      void readExpressionTarget(true)
    }
  }

  async function updateSnippet(removeId?: string) {
    if (!request || snippetsBusy || (!removeId && (!snippet.name.trim() || !snippet.code.trim()))) return
    const generation = snippetRead.current
    setSnippetsBusy(true)
    setNotice(null)
    try {
      const items = removeId ? await request<Snippet[]>('/snippets/remove', 'POST', { id: removeId })
        : await request<Snippet[]>('/snippets/save', 'POST', { ...snippet, name: snippet.name.trim() })
      if (generation === snippetRead.current) setNotice({ text: removeId ? '已删除表达式片段' : '已保存个人表达式片段' })
      ++snippetRead.current
      setSnippets(items)
      if (!removeId || snippet.id === removeId) setSnippet(emptySnippet)
    } catch (failure) {
      setNotice({ text: errorText(failure), error: true })
    } finally {
      setSnippetsBusy(false)
    }
  }

  function beginCurveEdit() {
    ++readGen.current
  }

  function editCurve(next: Curve) {
    beginCurveEdit()
    setCurve(next)
    setNotice(null)
  }

  function previewPreset(next: Curve) {
    if (operation.current || curveDragging.current) return
    editCurve(next)
    if (!curveTarget?.count || curveTarget.locked) setNotice({ text: '已预览，请在 AE 中选择可缓动的关键帧。' })
  }

  function writeCurve(nextCurve: Curve) {
    if (operation.current || curveDragging.current) return
    editCurve(nextCurve)
    const generation = readGen.current
    void operate(async target => {
      async function refreshTarget() {
        const result = await target<ToolSelection>('toolSelection', curveSelectionOnly)
        if (generation === readGen.current) return updateCurveTarget(result)
      }
      const current = curveTarget?.token && curveTarget.signature ? curveTarget : await refreshTarget()
      if (generation !== readGen.current) return
      if (!current?.token) throw new Error('请在 AE 时间线选择关键帧。')
      const apply = (token: string) => target<{ applied: number; flat?: boolean }>('applyCurve',
        { curve: nextCurve, mode: curveMode, token, requireToken: true })
      const sameTarget = current.token === targetToken.current
      if (sameTarget) {
        try { return await apply(current.token) }
        catch (failure) {
          if ((failure as { code?: string })?.code !== 'stale_selection') throw failure
        }
      }
      if (generation !== readGen.current) return
      targetToken.current = undefined
      setCurveTarget(undefined)
      const fresh = await refreshTarget()
      // 宿主令牌过期时，只允许同工程、合成、关键帧和相邻区间完全匹配的重试。
      if (generation === readGen.current && sameTarget && fresh?.token && fresh.token !== current.token &&
          current.signature && current.signature === fresh.signature) {
        return apply(fresh.token)
      }
    }, result => {
      if (generation !== readGen.current) return
      if (!result) {
        setNotice({ text: 'AE 关键帧选区已变化，已刷新，请确认后再应用', error: true })
        refresh?.('afterWrite')
        return
      }
      setNotice({ text: result.flat ? '已应用 · 区间两端数值相同' : `已应用 ${result.applied} 关键帧` })
    }, true).finally(() => wakeCurveRead.current?.())
  }

  function storeCurves(items: NamedCurve[]) {
    try {
      localStorage.setItem(savedCurvesKey, JSON.stringify(items))
      setSavedCurves(items)
      setShowSaved(items.length > 0)
      setNotice(null)
      return true
    } catch (failure) {
      setNotice({ text: errorText(failure), error: true })
      return false
    }
  }

  const curveSig = useMemo(() => curvePrecisionSignature(curve), [curve])
  const favorites = useMemo(() => savedCurves.map(curveCard), [savedCurves])
  const favorite = favorites.some(item => item.signature === curveSig)
  function saveCurve() {
    if (favorite) { setShowSaved(true); return }
    const names = new Set(savedCurves.map(item => item.name))
    let number = savedCurves.length + 1
    while (names.has(`收藏 ${number}`)) number++
    storeCurves([{ name: `收藏 ${number}`, curve }, ...savedCurves])
  }

  const message = notice?.error ? notice.text : curveReadError || notice?.text || ''

  const curveSummary = (
        <div className="curve-summary">
          {!message && <SelectionBar loading={busy} count={curveTarget?.count ?? 0} property={curveTarget?.name} />}
          <span role="status" className={'ellipsis' + (notice?.error || curveReadError ? ' is-error' : '')}
            data-tip={message}>{message}</span>
        </div>
  )
  const selBadge = !selection ? '等待选区'
    : !selection.composition ? '未开合成'
    : selection.layers.length ? `${selection.layers.length} 层 · ${selection.composition.name}`
    : selection.composition.name

  const disabled = !host || busy
  return <>
    {tool !== 'curve' && <div className="ae-tools-topbar">
      <nav className="tabs icon-tabs" aria-label="AE 工具">
        {(['layers', 'expression', 'project', 'organize'] as const).map((section) => <IconTab key={section} icon={section === 'layers' ? 'layers' : section === 'expression' ? 'code' : section === 'project' ? 'package' : 'folder'}
          tip={sections[section] + '工具'} disabled={busy}
          aria-current={tool === section ? 'page' : undefined} onClick={() => { setTool(section); onTool?.(section); setNotice(null) }}>{sections[section]}</IconTab>)}
      </nav>
      <div className="ae-tools-sel" data-tip={selBadge}>
        <span className="ellipsis">{selBadge}</span>
        <IconButton icon="refresh" label="刷新 AE 选区" className="quiet" disabled={busy} onClick={() => refresh?.()} />
      </div>
    </div>}
    {!host && tool !== 'curve' && <Notice>请在 AE 内打开面板以使用工具。</Notice>}
    {tool !== 'curve' && notice && <Notice error={notice.error}>{notice.text}</Notice>}
    {tool === 'layers' && <LayerTools layer={layer} change={setLayer} busy={busy} disabled={disabled} apply={applyLayer} />}
    {tool === 'organize' && host && <Organize host={host} busy={busy} setBusy={setBusy} refresh={refresh} />}
    {tool === 'project' && host && (request
      ? <ProjectTools host={host} request={request} busy={busy} setBusy={setBusy} />
      : <Notice>等待连接本机服务。</Notice>)}
    {tool === 'expression' && <section className="ae-tool-card" aria-label={sections[tool]}>
      <div className="expr-header-bar">
        <div className="expr-mode-switch" role="group" aria-label="表达式模式">
          <button type="button" aria-pressed={expressionTab === 'presets'} onClick={() => setExpressionTab('presets')}>常用预设</button>
          <button type="button" aria-pressed={expressionTab === 'snippets'} onClick={() => setExpressionTab('snippets')}>个人代码片段</button>
        </div>
        <IconButton icon="scan" label="读取所选属性" className="quiet" disabled={disabled} onClick={() => void readExpressionTarget()} />
      </div>
      {properties && <small>{matching.length ? `已选中 ${matching.length} 个可加表达式的属性` : '未选择可应用的属性'}</small>}
      {matching.length > 0 && <ul className="ae-tool-properties">{matching.map((p) => <li key={p.id}>{p.layer} · {p.name}</li>)}</ul>}
      {expressionTab === 'presets' ? <>
        <div className="expr-preset-grid" role="radiogroup" aria-label="选择表达式预设">
          {expressionIds.map(preset => <button key={preset} type="button"
            className="expr-preset-chip" role="radio" aria-checked={expression === preset} disabled={busy}
            onClick={() => setExpression(preset)}>
            <Icon name={expressionChoices[preset][1]} /><span>{expressionChoices[preset][0]}</span>
          </button>)}
        </div>
        <ExpressionPreview key={expression} settings={preview} />
        <div className="ae-tool-fields">
          {expressionFields(preview, next => setSettings({ ...settings, [next.preset]: next }))}
        </div>
        <div className="expr-footer-actions">
          {expression !== 'loop' && <ToggleButton pressed={bindSliders} disabled={disabled}
            onPressedChange={setBindSliders}>绑定滑块控制</ToggleButton>}
          <ToggleButton pressed={replace} disabled={disabled} onPressedChange={setReplace}>覆盖已有</ToggleButton>
          <IconButton icon="code" label={`应用${expressionName}表达式`} className="primary action-end"
            disabled={disabled} onClick={() => void applyExpression()}>应用{expressionName}</IconButton>
        </div>
      </> : <div className="expr-snippets">
        <form className="expr-snippet-editor" onSubmit={event => { event.preventDefault(); void updateSnippet() }}>
          <input type="text" maxLength={60} placeholder="片段名称（如：弹性缩放）" value={snippet.name}
            disabled={snippetsBusy} onChange={event => setSnippet({ ...snippet, name: event.target.value })} />
          <textarea rows={4} placeholder="输入 AE 表达式代码…" value={snippet.code}
            disabled={snippetsBusy} onChange={event => setSnippet({ ...snippet, code: event.target.value })} />
          <div className="expr-footer-actions">
            <ToggleButton pressed={replace} disabled={disabled} onPressedChange={setReplace}>覆盖已有</ToggleButton>
            {snippet.id && <IconButton icon="close" label="取消编辑" className="quiet" onClick={() => setSnippet(emptySnippet)} />}
            <IconButton type="submit" icon="save" label="保存片段" disabled={!request || snippetsBusy || !snippet.name.trim() || !snippet.code.trim()}>保存</IconButton>
            <IconButton icon="code" label="写入当前代码到所选属性" className="primary action-end"
              disabled={disabled || !snippet.code.trim()} onClick={() => void applyExpression(snippet.code)}>直接应用</IconButton>
          </div>
        </form>
        {snippets.length > 0 ? <ul className="expr-snippet-list" aria-label="已保存的代码片段">
          {snippets.map(item => <li key={item.id} className="expr-snippet-item">
            <div className="expr-snippet-meta">
              <strong className="ellipsis">{item.name}</strong>
              <small className="ellipsis time">{item.code.replace(/\s+/g, ' ')}</small>
            </div>
            <IconButton icon="play" label={`应用片段「${item.name}」`} className="primary" disabled={disabled}
              onClick={() => void applyExpression(item.code)} />
            <IconButton icon="edit" label={`编辑片段「${item.name}」`} className="quiet" disabled={snippetsBusy}
              onClick={() => setSnippet({ id: item.id, name: item.name, code: item.code })} />
            <IconButton icon="trash" label={`删除片段「${item.name}」`} className="quiet" disabled={!request || snippetsBusy}
              onClick={() => void updateSnippet(item.id)} />
          </li>)}
        </ul> : <Notice>暂无保存的表达式片段，在上方填写名称和代码即可收藏复用。</Notice>}
      </div>}
    </section>}
    {tool === 'curve' && (titleSlot ? createPortal(curveSummary, titleSlot) : curveSummary)}
    {tool === 'curve' && <section className="curve-workspace" ref={curveWorkspace} aria-label="关键帧曲线">
      <CurveGraph curve={curve} mode={curveMode} change={editCurve} onRead={() => void readCurveTarget(curveMode)} onCommit={writeCurve}
        disabled={disabled} targetKey={`${layerIdentity}:${curveTarget?.token ?? ''}`} onEditStart={beginCurveEdit}
        onDragChange={dragging => {
          curveDragging.current = dragging
          if (dragging) beginCurveEdit()
          else wakeCurveRead.current?.()
        }}>
        <IconButton icon={showSaved ? 'grid' : 'bookmark'} className="quiet" disabled={!savedCurves.length}
          label={showSaved ? '显示常用预设' : '显示收藏'} onClick={() => setShowSaved(!showSaved)} />
        <IconButton icon="add" label={favorite ? '查看已收藏的曲线' : '收藏当前曲线'} onClick={saveCurve} />
      </CurveGraph>
      <div className="curve-options">
        <div className="curve-modes" role="group" aria-label="缓动方向">
          {curveModes.map(([id, name, tip]) => <button key={id} type="button" data-tip={tip}
            aria-pressed={curveMode === id} disabled={busy} onClick={() => {
              if (curveMode !== id && curveRead.current?.manual) beginCurveEdit()
              setCurveMode(id)
            }}>{name}</button>)}
        </div>
      </div>
      <ul className="curve-preset-grid" key={String(showSaved)} aria-label={showSaved ? '收藏' : '常用预设'}>
        {(showSaved ? favorites : builtInCurves).map(({ preset, signature, path }) => <CurvePresetCard key={preset.name}
          name={preset.name} path={path} active={signature === curveSig} busy={busy}
          apply={() => previewPreset(preset.curve)}
          rename={showSaved ? name => {
            if (!name || savedCurves.some(item => item !== preset && item.name === name)) {
              setNotice({ text: name ? '已有同名曲线，请换一个名称。' : '请输入曲线名称。', error: true })
              return false
            }
            return storeCurves(savedCurves.map(item => item === preset ? { ...item, name } : item))
          } : undefined}
          remove={showSaved ? () => storeCurves(savedCurves.filter(item => item !== preset)) : undefined} />)}
      </ul>
    </section>}
  </>
}
