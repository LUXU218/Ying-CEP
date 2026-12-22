import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PointerEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useBrushDialog, useBrushSurface, type BrushView, type BrushLink, type PaintRange, type PaintStroke, type ColorKey } from './brush-link'
import { extensionDirectory } from './legacy-runtime'
import { contains, validRange } from './paint-track'
import './matte-retouch.css'
import { capturePointer, errorText, IconButton, Notice, releasePointer } from './ui'
import type { Adapter, MatteBox, MatteMode, MattePoint } from './types'

export type MaskTool = 'include' | 'exclude' | 'box' | 'pan'
type DrawingTool = MaskTool | 'region'
export type FrameMask = { box?: MatteBox; points: MattePoint[] }
type MaskResult = { overlay?: string; alpha?: string; empty?: boolean }

// 冷启动或连续撤销时串行请求预览，过时的排队操作和返回结果均丢弃。
export function useLiveMask(adapter: Adapter, seedId: string | undefined, mode: MatteMode, mask?: FrameMask) {
  const [retry, setRetry] = useState(0)
  const [reply, setReply] = useState<{ key: string; result?: MaskResult; error?: string }>()
  const busy = useRef(false), pending = useRef<() => Promise<void>>()
  const prompt = mask?.box || mask?.points.some(point => point.label) ? mask : undefined
  const key = JSON.stringify([seedId, mode, prompt, retry])
  useEffect(() => {
    if (!seedId) return setReply(undefined)
    let stale = false
    async function preview() {
      busy.current = true
      try {
        const result = await adapter.request<MaskResult>('/media/matte-preview', 'POST',
          { seedId, mode, prompt }, { retryable: true })
        if (!stale) setReply({ key, result })
      } catch (error) {
        if (!stale) setReply({ key, error: errorText(error) })
      } finally {
        busy.current = false
        const next = pending.current
        pending.current = undefined
        void next?.()
      }
    }
    const timer = window.setTimeout(() => {
      if (busy.current) pending.current = preview
      else void preview()
    }, prompt ? 45 : 140)
    return () => { stale = true; pending.current = undefined; window.clearTimeout(timer) }
  }, [adapter, key])
  const current = reply?.key === key ? reply : undefined
  return { overlay: current?.result?.overlay, alpha: current?.result?.alpha, error: current?.error, retry: () => setRetry(value => value + 1),
    status: !current ? prompt ? '正在识别选区…' : '正在准备本地模型，可直接标注'
      : current.error ? '' : current.result?.empty ? '未选中可见主体，请补点或框选'
      : !prompt && mask?.points.length ? '此帧只有排除点，整段处理时生效' : prompt ? '青色保留 · 粉线为边界' : '点击或划过主体，右键排除' }
}

function frameControls(v: BrushView, pick: (index: number) => void, disabled: boolean,
  { actions }: { actions?: ReactNode }) {
  const { index, total, annotated } = v
  return {
    header: <header className="matte-wb-head">
      <div className="matte-wb-title">
        <strong>{v.title}</strong>
        {!v.paint && total > 1 && <span className="matte-wb-counter time">第 {index + 1} / {total} 帧</span>}
      </div>
      <div className="subject-frame-actions">
        {(total > 1 || v.paint) && <>
          <IconButton icon="left" label="上一帧" disabled={disabled || index <= 0} onClick={() => pick(index - 1)} />
          <IconButton icon="right" label="下一帧" disabled={disabled || index >= total - 1} onClick={() => pick(index + 1)} />
        </>}
        {actions}
      </div>
    </header>,
    timeline: <>
      {total > 1 && <FrameScrubber index={index} total={total} disabled={disabled} pick={pick} />}
      {(total > 1 || v.paint) && annotated.length > 0 && (!v.paint || annotated.length <= 8) && <div className="mask-anchors">
        {annotated.map(i => <button type="button" key={i} disabled={disabled} aria-pressed={index === i}
          onClick={() => pick(i)}>第 {i + 1} 帧</button>)}
      </div>}
    </>,
  }
}

const maskTools = [
  ['include', '+ 保留', '点击或拖动保留主体'], ['exclude', '− 排除', '点击或拖动排除背景，也可按右键'],
  ['box', '框选', '拖动框选主体'], ['pan', '平移', '拖动画面，也可按中键或空格'],
] as const

export function brushSurface(v: BrushView, act: BrushLink['act'], maskTool: MaskTool, setMaskTool: (tool: MaskTool) => void) {
  if (v.paint) return <PaintSurface key={v.paint.sequence} view={v} act={act} />
  const { seed, src, canRead, frozen, busy, annotated } = v
  const pick = (index?: number) => act({ type: 'pick', index })
  if (!seed || !src) return <div className="matte-empty-stage">
    <div className="matte-empty-stage-card">
      <div className="matte-empty-icon" aria-hidden="true">✦</div>
      <strong>{v.title}</strong>
      <p>点选或框选主体，右键排除背景。</p>
      <IconButton icon="image" label="读取参考帧" className="primary" disabled={!canRead}
        onClick={() => pick()}>读取参考帧</IconButton>
    </div>
  </div>

  const disabled = busy || frozen
  const active = annotated.includes(v.index)
  const undo = () => act({ type: 'undo' })
  const redo = () => act({ type: 'redo' })
  const { header, timeline } = frameControls(v, pick, !canRead, { actions: <>
    <button type="button" disabled={busy || !v.canFreeze} aria-pressed={frozen}
      title="锁定所有帧的标注" onClick={() => act({ type: 'freeze' })}>{frozen ? '解冻' : '冻结标注'}</button>
    <IconButton icon="refresh" label="重新读取参考帧" disabled={!canRead || frozen} onClick={() => pick()} />
  </> })
  return <div className="matte-workbench is-subject">
    {header}
    <aside className="matte-wb-tools subject-toolbar" role="toolbar" aria-label="遮罩选区工具">
      <div className="subject-tool-pills" role="group" aria-label="标注方式">
        {maskTools.map(([key, name, title]) => <button type="button" key={key} aria-pressed={maskTool === key}
          disabled={disabled && key !== 'pan'} title={title} onClick={() => setMaskTool(key)}>{name}</button>)}
      </div>
      <div className="subject-tool-actions">
        <IconButton icon="undo" label="撤销本帧上一个选点或框选" disabled={disabled || !v.canUndo} onClick={undo} />
        <IconButton icon="redo" label="重做本帧标注" disabled={disabled || !v.canRedo} onClick={redo} />
        <IconButton icon="trash" label={active ? '清空本帧遮罩选区' : '清空全部帧遮罩选区'}
          disabled={disabled || !annotated.length} onClick={() => act({ type: active ? 'clear' : 'clearAll' })} />
      </div>
    </aside>
    <div className="matte-wb-stage">
      <SubjectFrame key={seed} src={src} previous={v.previous} box={v.box} points={v.points} overlay={v.overlay} alpha={v.alpha}
        tool={maskTool} disabled={disabled} undo={undo} redo={redo} onError={() => act({ type: 'invalid' })}
        onBoxChange={box => act({ type: 'box', box })}
        onBrush={points => act({ type: 'stroke', points })} onAddPoint={pt => act({ type: 'stroke', points: [pt] })} />
    </div>
    <footer className="matte-wb-timeline">
      {timeline}
      {v.error ? <Notice error>{v.error} <button type="button" disabled={busy} onClick={() => act({ type: 'retry' })}>重试选区预览</button></Notice>
        : <small role="status" className="subject-hint">{v.status}</small>}
      {v.limit && <Notice error>{v.limit}</Notice>}
    </footer>
  </div>
}

type Outline = PaintStroke['path']
type Mark = Omit<PaintStroke, 'index'>

function PaintSurface({ view: v, act }: BrushLink) {
  const [mode, show] = useState<'edited' | 'old'>('edited')
  const [scope, setScope] = useState<'single' | 'all' | 'range'>(v.total > 1 ? 'all' : 'single')
  const [start, setStart] = useState('1')
  const [end, setEnd] = useState(String(v.total))
  const [cross, setCross] = useState(true)
  const [draft, setDraft] = useState<number>()
  const [message, setMessage] = useState('')
  const image = useRef<ImageData>()
  const { strokes, selection, assist } = v.paint!
  useEffect(() => { setMessage(''); setDraft(undefined) }, [v.src, selection?.id])
  const range: PaintRange = scope === 'single' ? [v.index, v.index] : scope === 'all'
    ? [0, v.total - 1] : [Number(start) - 1, Number(end) - 1]
  const error = !validRange(range, v.total)
    ? '请输入 1 到 ' + v.total + ' 之间的起止帧。' : !contains(range, v.index) ? '请移到所选范围内再点选。' : ''
  const target = cross && selection?.stroke.colorKey && selection.range[0] === range[0] && selection.range[1] === range[1]
    ? selection : undefined
  const tolerance = draft ?? target?.stroke.colorKey?.tolerance ?? v.paint!.tolerance ?? 40
  function commitTolerance() {
    if (draft === undefined) return
    act({ type: 'tolerance', value: draft, id: target?.id })
    setDraft(undefined)
    setMessage('')
  }
  function region(point: Position) {
    setMessage('')
    if (!cross) return act({ type: 'region', point, range: scope === 'single' ? undefined : range })
    const frame = image.current
    if (!frame) return
    const colors = window.aelocColorPick.sampleColors(frame.data, frame.width, frame.height, point)
    if (!colors.length) return setMessage('这里已经透明，请点有颜色的地方。')
    act({ type: 'paint', range, stroke: { index: v.index, size: 1, restore: false, path: [point], colorKey: { colors, tolerance } } })
  }
  function edit(type: 'undo' | 'redo' | 'clear') {
    setMessage('')
    show('edited')
    act({ type })
  }
  const undo = () => edit('undo')
  const redo = () => edit('redo')
  const { header, timeline } = frameControls(v, index => {
    show('edited')
    act({ type: 'pick', index })
  }, v.busy, { actions: <>
    <IconButton icon="undo" label="撤销修补" disabled={v.busy || !v.canUndo} onClick={undo} />
    <IconButton icon="redo" label="重做修补" disabled={v.busy || !v.canRedo} onClick={redo} />
    <IconButton icon="trash" label="清空本帧修补" disabled={v.busy || !strokes.length} onClick={() => edit('clear')} />
  </> })
  return <div className="matte-workbench is-paint">
    {header}
    <section className="matte-wb-props" aria-label="智能点选">
      <div className="paint-row matte-pick-head">
        <strong>智能点选</strong>
        <label title="同时去掉被人物或线条隔开的相近颜色">
          <input type="checkbox" checked={cross} disabled={v.busy}
            onChange={event => { setCross(event.target.checked); setMessage('') }} />跨区域
        </label>
        {v.total > 1 && <div className="subject-tool-pills" role="group" aria-label="修补范围">
          {(['single', 'range', 'all'] as const).map((kind, i) => <button type="button" key={kind}
            aria-pressed={scope === kind} disabled={v.busy} onClick={() => setScope(kind)}>
            {['当前帧', '指定范围', '全段'][i]}</button>)}
        </div>}
      </div>
      {scope === 'range' && <div className="paint-row">
        <label>第 <input type="number" aria-label="修补起始帧" min={1} max={v.total} disabled={v.busy}
          value={start} onChange={e => setStart(e.target.value)} /> 至
          <input type="number" aria-label="修补结束帧" min={1} max={v.total} disabled={v.busy}
            value={end} onChange={e => setEnd(e.target.value)} /> 帧</label>
      </div>}
      <label className="mask-scrubber">容差
        <input aria-label="点选容差" type="range" min={0} max={100} value={tolerance} disabled={v.busy}
          onChange={event => setDraft(Number(event.target.value))} onPointerUp={commitTolerance}
          onKeyUp={commitTolerance} onBlur={commitTolerance} onPointerCancel={() => setDraft(undefined)} />
        <output>{tolerance}</output>
      </label>
      {error && <Notice error>{error}</Notice>}
      {message && !error && <small role="status">{message}</small>}
      {!cross && assist && !message && <div className="paint-row paint-feedback">
        <span role={assist.error ? 'alert' : 'status'}>{assist.message}</span>
        {assist.running && <button type="button" onClick={() => act({ type: 'stopTrack' })}>取消</button>}
      </div>}
    </section>
    <div className="matte-wb-stage">
      <SubjectFrame src={v.src!} points={[]} tool="region" disabled={v.busy || mode === 'old' || !!error}
        paint={{ ...v.paint!, mode, image, cross, region, tune: target && draft !== undefined ? { id: target.id, tolerance } : undefined,
          insertVertex(after, t, point) { if (selection) act({ type: 'insertVertex', id: selection.id, after, t, point }) },
          removeVertex(vertex) { if (selection) act({ type: 'removeVertex', id: selection.id, vertex }) },
          setKey(stroke) { if (selection) act({ type: 'setKey', id: selection.id, stroke }) } }}
        undo={undo} redo={redo} onError={() => act({ type: 'invalid' })}>
        <div className="matte-view-segment" role="group" aria-label="画面视图">
          <button type="button" aria-pressed={mode === 'old'} onClick={() => show('old')}>修补前</button>
          <button type="button" aria-pressed={mode === 'edited'} onClick={() => show('edited')}>修补后</button>
        </div>
      </SubjectFrame>
    </div>
    <footer className="matte-wb-timeline">
      {timeline}
      <small role="status" className="subject-hint">{mode === 'old' ? '点击「修补后」继续点选'
        : !cross && selection?.stroke.polygon ? '拖点调整边界 · 点边加点 · 右键删点'
        : target ? '拖动容差调整选区 · 点击其他颜色继续去除' : '点击要去掉的区域 · 滚轮缩放 · 中键平移'}</small>
      {v.limit && <Notice error>{v.limit}</Notice>}
    </footer>
  </div>
}

export function NativeBrushWindow() {
  const { view, act, issue, close } = useBrushSurface()
  const [tool, setTool] = useState<MaskTool>('include')
  return <main className="mask-editor is-expanded workspace-media"
    onKeyDown={event => { if (event.key === 'Escape') close() }}>
    <div className="mask-window-tools">
      <strong>抠图画布</strong>
      <button type="button" onClick={close}>返回面板</button>
    </div>
    {issue && <Notice error>{issue}</Notice>}
    {view ? brushSurface(view, act, tool, setTool) : <Notice>请在「抠图」中打开点选或笔刷。</Notice>}
  </main>
}

export function MaskEditor({ children, link }: { children: ReactNode; link: BrushLink }) {
  const [expanded, expand] = useState<Window | 'panel'>()
  const popup = expanded === 'panel' ? undefined : expanded
  const [issue, setIssue] = useState('')
  const native = useBrushDialog(link, setIssue)
  function collapse() { expand(undefined); setIssue('') }
  function popOut() {
    if (popup && !popup.closed) { popup.focus(); return }
    if (native.open()) return collapse()
    const width = Math.round(Math.min(1680, window.screen.availWidth * .86))
    const height = Math.round(Math.min(1100, window.screen.availHeight * .86))
    const view = window.open('about:blank', '_blank', `popup,width=${width},height=${height},resizable=yes`)
    if (!view) {
      setIssue('独立窗口被拦截，已在面板内展开。')
      expand('panel')
      return
    }
    try {
      const doc = view.document
      doc.title = '映 · 抠图画布'
      document.head.querySelectorAll('link[rel="stylesheet"],style').forEach(node => {
        const copy = node.cloneNode(true) as HTMLElement
        if (node.tagName === 'LINK') copy.setAttribute('href', (node as HTMLLinkElement).href)
        doc.head.appendChild(copy)
      })
      const root = document.documentElement
      for (const name of root.getAttributeNames()) {
        if (name === 'style' || name === 'class' || name.startsWith('data-'))
          doc.documentElement.setAttribute(name, root.getAttribute(name)!)
      }
      setIssue('')
      expand(view)
      view.focus()
    } catch (error) {
      view.close()
      setIssue('无法打开独立画布，已在面板内展开。' + String(error))
      expand('panel')
    }
  }
  useEffect(() => {
    if (!popup) return
    const timer = window.setInterval(() => { if (popup.closed) collapse() }, 400)
    return () => {
      window.clearInterval(timer)
      if (!popup.closed) popup.close()
    }
  }, [popup])
  const editor = <div className={'mask-editor' + (expanded ? ' is-expanded workspace-media' : '')}
    onKeyDown={event => { if (event.key === 'Escape') collapse() }}>
    <div className="mask-window-tools">
      <strong className="mask-window-title">{popup ? '抠图画布' : '抠图工作台'}</strong>
      <div className="mask-window-btns">
        {!popup && <button type="button" onClick={popOut}>独立窗口</button>}
        <button type="button" onClick={() => expanded ? collapse() : expand('panel')}>{expanded ? '返回面板' : '最大化'}</button>
      </div>
    </div>
    {issue && <Notice>{issue}</Notice>}
    {children}
  </div>
  if (!expanded && !native.active) return editor
  const controls = <div className="button-row">
    <button type="button" onClick={popOut}>回到抠图画布</button>
    <button type="button" onClick={native.active ? native.close : collapse}>将选区移回面板</button>
    {native.active && issue && <Notice error>{issue}</Notice>}
  </div>
  if (native.active) return controls
  return <>
    {popup && controls}
    {createPortal(editor, popup && !popup.closed ? popup.document.body : document.body)}
  </>
}

export function FrameScrubber({ index, total, disabled, pick }: {
  index: number; total: number; disabled: boolean; pick(index: number): void
}) {
  const [draft, setDraft] = useState<number>()
  function commit() {
    if (draft !== undefined && draft !== index) pick(draft)
    setDraft(undefined)
  }
  return <label className="mask-scrubber">
    <input type="range" aria-label="定位参考帧" min={0} max={total - 1} step={1}
      value={draft ?? index} disabled={disabled} onChange={event => setDraft(Number(event.target.value))}
      onPointerUp={commit} onKeyUp={commit} onPointerCancel={() => setDraft(undefined)} />
    <output>{(draft ?? index) + 1} / {total}</output>
  </label>
}

type Position = Outline[number]
type View = { x: number; y: number; scale: number }
type Drag = {
  id: number; tool: DrawingTool; rect: DOMRect; x: number; y: number; view: View; mark: Mark; latest: PointerEvent
  vertex?: number; edge?: { after: number; t: number }; stroke?: PaintStroke; moved?: PaintStroke
}
const fit = { x: 0, y: 0, scale: 1 }
const clamp = (value: number) => Math.max(0, Math.min(1, value))
function position(event: PointerEvent, rect: DOMRect): Position {
  return [clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height)]
}
function bounds([x, y]: Position, [u, v]: Position): MatteBox {
  return [Math.min(x, u), Math.min(y, v), Math.max(x, u), Math.max(y, v)]
}

// 顶点和线段用屏幕像素命中，放大后不扩大吸附范围。
function hitShape(path: Outline, [px, py]: Position, rect: DOMRect) {
  let vertex: number | undefined, edge: { after: number; t: number } | undefined
  let radius = 7, distance = 4, inside = false
  for (let i = 0; i < path.length; i++) {
    const [x, y] = path[i], [u, v] = path[(i + 1) % path.length]
    const dx = (px - x) * rect.width, dy = (py - y) * rect.height
    const r = Math.hypot(dx, dy)
    if (r <= radius) { radius = r; vertex = i }
    if ((y > py) !== (v > py) && px < x + (py - y) * (u - x) / (v - y)) inside = !inside
    const sx = (u - x) * rect.width, sy = (v - y) * rect.height
    const t = (dx * sx + dy * sy) / (sx * sx + sy * sy)
    if (!(t > 0 && t < 1)) continue
    const d = Math.hypot(dx - sx * t, dy - sy * t)
    if (d <= distance) { distance = d; edge = { after: i, t } }
  }
  return { vertex, edge: vertex === undefined ? edge : undefined, inside }
}

// 模型通过本地接口返回 PNG。将图片解码为临时 URL，保持 CEP 原有的内容安全策略。
function MaskImage({ source, alpha }: { source: string; alpha: boolean }) {
  const [{ url, error }, setImage] = useState<{ url?: string; error?: string }>({})
  useEffect(() => {
    try {
      const prefix = 'data:image/png;base64,'
      if (!source.startsWith(prefix)) throw new Error('选区图片格式无效')
      const bytes = atob(source.slice(prefix.length))
      const data = new Uint8Array(bytes.length)
      for (let i = 0; i < bytes.length; i++) data[i] = bytes.charCodeAt(i)
      const url = URL.createObjectURL(new Blob([data], { type: 'image/png' }))
      setImage({ url })
      return () => URL.revokeObjectURL(url)
    } catch (reason) { setImage({ error: errorText(reason) }) }
  }, [source])
  if (error) return <span role="alert" className="mask-load-failure">{error}，请重新点选。</span>
  return url ? <img src={url} alt={alpha ? '黑白遮罩' : '主体选区轮廓'} draggable={false}
    onError={() => setImage({ error: '选区图片未能显示' })} /> : null
}

type PaintView = NonNullable<BrushView['paint']> & {
  mode: 'edited' | 'old'; setKey(stroke: PaintStroke): void
  insertVertex(after: number, t: number, point: Position): void; removeVertex(vertex: number): void
  cross: boolean; region(point: Position): void; image: { current?: ImageData }
  tune?: { id: number; tolerance: number }
}

declare global {
  interface Window {
    aelocPolygonCoverage(w: number, h: number, path: Outline, emit: (x: number, y: number, alpha: number) => void): void
    aelocColorPick: {
      sampleColors(data: Uint8ClampedArray, w: number, h: number, point: Position): ColorKey['colors']
      removeColors(data: Uint8ClampedArray, w: number, h: number, key: ColorKey): void
    }
  }
}

// CEP 的 PNG 序列直接读取 RGBA。经过浏览器预乘再取色会改变半透明边缘的 RGB。
async function readPaintFrame(src: string, canvas: HTMLCanvasElement) {
  const { cep_node: node, __adobe_cep__: cep } = window as unknown as {
    cep_node?: { require(id: string): any }; __adobe_cep__?: { getSystemPath(id: string): string }
  }
  const { width, height } = canvas
  function check(w: number, h: number) {
    if (w !== width || h !== height) throw new Error('修补帧尺寸与原序列不一致')
  }
  const ctx = canvas.getContext('2d')!
  if (node && cep && /^file:/i.test(src)) {
    const root = extensionDirectory(cep.getSystemPath('extension'))
    const { PNG } = node.require(node.require('path').join(root, 'integrations', 'layers', 'node_modules', 'pngjs'))
    const bytes = await new Promise<Uint8Array>((resolve, reject) => {
      node.require('fs').readFile(extensionDirectory(src), (error: Error | null, data: Uint8Array) =>
        error ? reject(error) : resolve(data))
    })
    if (!canvas.isConnected) return
    const png = PNG.sync.read(bytes)
    check(png.width, png.height)
    const image = ctx.createImageData(width, height)
    image.data.set(png.data)
    return image
  }
  const img = new Image()
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve()
    img.onerror = () => reject(new Error('无法载入修补帧'))
    img.src = src
  })
  check(img.naturalWidth, img.naturalHeight)
  ctx.drawImage(img, 0, 0)
  return ctx.getImageData(0, 0, width, height)
}

function PaintedImage({ src, paint, moving, loaded, failed }: {
  src: string; paint: PaintView; moving?: PaintStroke; loaded(ratio: number): void; failed(): void
}) {
  const { width, height, mode, strokes, items, selection, image, tune } = paint
  const canvas = useRef<HTMLCanvasElement>(null)
  const [raw, setRaw] = useState<ImageData>()
  const active = moving || tune ? items.findIndex(item => item.id === (tune?.id ?? selection?.id)) : -1
  useEffect(() => {
    let closed = false
    readPaintFrame(src, canvas.current!).then(frame => {
      if (closed || !frame) return
      setRaw(frame)
      loaded(width / height)
    }).catch(error => {
      if (closed) return
      console.error('读取修补帧失败', error)
      failed()
    })
    return () => { closed = true; image.current = undefined }
  }, [src, width, height, image])

  // 每次从未改动的帧开始，按保存次序叠加。拖容差时仅预览，松开后才提交一次撤销记录。
  useLayoutEffect(() => {
    if (!raw) return
    const ctx = canvas.current!.getContext('2d')!
    let frame = raw
    if (mode === 'edited' && strokes.length) {
      frame = ctx.createImageData(width, height)
      frame.data.set(raw.data)
      for (let i = 0; i < strokes.length; i++) {
        const stroke = i === active && moving ? moving : strokes[i]
        if (stroke.colorKey) {
          const key = i === active && tune ? { ...stroke.colorKey, tolerance: tune.tolerance } : stroke.colorKey
          window.aelocColorPick.removeColors(frame.data, width, height, key)
        } else if (stroke.polygon) {
          window.aelocPolygonCoverage(width, height, stroke.path, (x, y, alpha) => {
            const offset = (y * width + x) * 4 + 3
            frame.data[offset] = Math.round(frame.data[offset] * alpha / 255)
          })
        }
      }
    }
    image.current = frame
    ctx.putImageData(frame, 0, 0)
  }, [raw, mode, strokes, active, moving, tune?.tolerance, width, height, image])
  return <canvas ref={canvas} width={width} height={height} aria-label="局部修补画面" />
}

export function SubjectFrame({ src, box, points, tool, disabled, onBoxChange, onAddPoint, onBrush, onError, overlay, alpha,
  undo, redo, previous, paint, children }: FrameMask & Pick<BrushView, 'previous' | 'overlay' | 'alpha'> & {
  src: string; paint?: PaintView; children?: ReactNode
  tool: DrawingTool; disabled: boolean
  onBoxChange?(box: MatteBox): void
  onAddPoint?(point: MattePoint): void
  onBrush?(points: MattePoint[]): void
  onError(): void; undo(): void; redo(): void
}) {
  const [view, setView] = useState<View>(fit)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [ratio, setRatio] = useState(0)
  const [loadedFrame, setLoadedFrame] = useState('')
  const [original, setOriginal] = useState(false)
  const [showPrevious, setPrevious] = useState(!!previous)
  const [matte, setMatte] = useState(false)
  const [marks, setMarks] = useState(true)
  const [spacePan, setSpacePan] = useState(false)
  const [draft, setDraft] = useState<Mark>()
  const [draftBox, setDraftBox] = useState<MatteBox>()
  const area = useRef<HTMLDivElement>(null)
  const picture = useRef<HTMLDivElement>(null)
  const [moved, setMoved] = useState<PaintStroke>()
  const draftRaf = useRef(0)
  const drag = useRef<Drag>()
  const effectiveTool: DrawingTool = spacePan ? 'pan' : tool
  const width = Math.min(size.width, size.height * ratio) * view.scale
  const height = width / (ratio || 1)
  const maxScale = paint ? 48 : 12
  const shape = paint?.mode === 'edited' && !paint.cross && effectiveTool === 'region' && paint.selection?.stroke.polygon
    ? paint.selection.stroke.path : undefined

  function zoom(factor: number, x = 0, y = 0) {
    setView(prev => {
      const scale = Math.max(1, Math.min(maxScale, prev.scale * factor))
      return scale === 1 ? fit : { scale, x: x - (x - prev.x) * scale / prev.scale, y: y - (y - prev.y) * scale / prev.scale }
    })
  }
  useLayoutEffect(() => {
    const stage = area.current!
    function measure() {
      const width = stage.clientWidth, height = stage.clientHeight
      setSize(size => size.width === width && size.height === height ? size : { width, height })
    }
    function wheel(event: WheelEvent) {
      event.preventDefault()
      if (drag.current) return
      const r = stage.getBoundingClientRect()
      zoom(event.deltaY < 0 ? 1.2 : 1 / 1.2, event.clientX - r.left - r.width / 2, event.clientY - r.top - r.height / 2)
    }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
    observer?.observe(stage)
    const owner = stage.ownerDocument.defaultView!
    if (!observer) owner.addEventListener('resize', measure)
    stage.addEventListener('wheel', wheel, { passive: false })
    return () => {
      observer?.disconnect()
      owner.removeEventListener('resize', measure)
      stage.removeEventListener('wheel', wheel)
    }
  }, [])

  // 切帧保留缩放和平移，停止旧帧尚未绘制的草稿。
  useLayoutEffect(() => {
    cancel()
    setLoadedFrame('')
    return () => window.cancelAnimationFrame(draftRaf.current)
  }, [src])

  function down(event: PointerEvent<HTMLDivElement>) {
    if (!ratio || (paint && loadedFrame !== src) || !picture.current || drag.current || event.button > 2) return
    const rect = picture.current.getBoundingClientRect()
    const action = event.button === 1 || spacePan ? 'pan' : paint ? 'region' :
      event.button === 2 || event.altKey ? 'exclude' : effectiveTool
    if (action !== 'pan' && (disabled || original || event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom)) return
    event.preventDefault()
    event.currentTarget.focus()
    const point = position(event, rect)
    const mark: Mark = { path: [point], restore: action !== 'exclude', size: 6 }
    const start = { id: event.pointerId, rect, x: event.clientX, y: event.clientY, view, mark, latest: event }
    if (paint && action === 'region') {
      const hit = shape && hitShape(shape, point, rect)
      if (event.button === 2) {
        if (shape && hit?.vertex !== undefined && shape.length > 3) paint.removeVertex(hit.vertex)
        return
      }
      if (!hit || (hit.vertex === undefined && !hit.edge && !hit.inside)) {
        paint.region(point)
        return
      }
      let stroke = paint.selection!.stroke
      let vertex = hit.vertex
      if (hit.edge) {
        vertex = hit.edge.after + 1
        const inserted = stroke.path.slice()
        inserted.splice(vertex, 0, point)
        stroke = { ...stroke, path: inserted }
      }
      drag.current = { ...start, tool: action, vertex, edge: hit.edge, stroke }
    } else {
      drag.current = { ...start, tool: action }
    }
    capturePointer(event.currentTarget, event.pointerId)
    if (action === 'include' || action === 'exclude') setDraft({ ...mark, path: [point] })
  }

  function redraw(d: Drag) {
    const { latest, stroke, vertex, mark } = d
    const offsetX = latest.clientX - d.x, offsetY = latest.clientY - d.y
    if (d.tool === 'pan') return setView({ ...d.view, x: d.view.x + offsetX, y: d.view.y + offsetY })
    const p = position(latest, d.rect)
    if (d.tool === 'box') return setDraftBox(bounds(mark.path[0], p))
    if (!stroke) return setDraft({ ...mark, path: mark.path.slice() })

    let dx = p[0] - mark.path[0][0], dy = p[1] - mark.path[0][1]
    if (vertex === undefined) for (const [x, y] of stroke.path) {
      dx = Math.min(1 - x, Math.max(-x, dx))
      dy = Math.min(1 - y, Math.max(-y, dy))
    }
    d.moved = dx || dy ? { ...stroke, path: stroke.path.map((point, i) =>
      vertex === undefined || vertex === i ? [clamp(point[0] + dx), clamp(point[1] + dy)] : point) } : undefined
    setMoved(d.moved)
  }
  function move(event: PointerEvent<HTMLDivElement>, final = false) {
    const d = drag.current
    if (!d && shape && !disabled && picture.current) {
      const rect = picture.current.getBoundingClientRect()
      const hit = hitShape(shape, position(event, rect), rect)
      event.currentTarget.style.setProperty('--paint-cursor', hit.vertex !== undefined ? 'grab' : hit.edge ? 'copy'
        : hit.inside ? 'move' : 'crosshair')
    }
    if (!d || event.pointerId !== d.id) return
    // 保留每个有效画笔采样，平移、框选和改点只绘制该帧最后一个位置。
    if (d.tool === 'include' || d.tool === 'exclude') {
      const p = position(event, d.rect), path = d.mark.path
      const [x, y] = path[path.length - 1]
      if (Math.hypot((p[0] - x) * d.rect.width, (p[1] - y) * d.rect.height) < 5) return
      path.push(p)
      if (final) return
    }
    d.latest = event
    if (final) redraw(d)
    else if (!draftRaf.current) draftRaf.current = window.requestAnimationFrame(() => {
      draftRaf.current = 0
      redraw(d)
    })
  }
  function cancel() {
    const d = drag.current
    if (!d) return
    window.cancelAnimationFrame(draftRaf.current)
    draftRaf.current = 0
    drag.current = undefined
    releasePointer(area.current!, d.id)
    setDraft(undefined)
    setMoved(undefined)
    setDraftBox(undefined)
  }
  function up(event: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || d.id !== event.pointerId) return
    move(event, true)
    cancel()
    if (d.tool === 'pan' || disabled) return
    const { path, restore } = d.mark
    if (paint) {
      if (d.stroke && d.edge) paint.insertVertex(d.edge.after, d.edge.t, (d.moved ?? d.stroke).path[d.edge.after + 1])
      else if (d.moved) paint.setKey(d.moved)
      return
    }
    if (d.tool === 'box') {
      const b = bounds(path[0], position(event, d.rect))
      if (b[2] - b[0] > .004 && b[3] - b[1] > .004) return onBoxChange?.(b)
    }
    const point = ([x, y]: Position): MattePoint => ({ x, y, label: restore ? 1 : 0 })
    if (path.length === 1) return onAddPoint?.(point(path[0]))
    // 每笔作为一个撤销单位，最多采样 8 点，并预留本帧的其余点位。
    const n = Math.max(1, Math.min(8, 32 - points.length, Math.ceil(path.length / 4) + 1))
    onBrush?.(Array.from({ length: n }, (_, i) => point(path[Math.round(i * (path.length - 1) / Math.max(1, n - 1))])))
  }
  const shown = draftBox ?? box
  const guide = moved?.path ?? shape
  const svgPoints = (path: Outline) => path.map(([x, y]) => x * width + ',' + y * height).join(' ')
  return <>
    <div className="mask-stage" role="application" ref={area} tabIndex={0}
      aria-label={paint ? '智能点选，点击要去掉的区域，滚轮缩放，中键平移' : '点击或拖动保留主体，右键或 Alt 排除，滚轮缩放，中键平移。回车选择中心。'}
      style={{ cursor: effectiveTool === 'pan' ? 'grab' : disabled || original ? 'default' : shape ? 'var(--paint-cursor, crosshair)'
        : 'crosshair' }}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel}
      onLostPointerCapture={cancel} onContextMenu={event => event.preventDefault()}
      onBlur={() => { setSpacePan(false); cancel() }}
      onKeyUp={event => { if (event.code === 'Space' || event.key === ' ') setSpacePan(false) }}
      onKeyDown={event => {
        const key = event.key.toLowerCase(), command = event.ctrlKey || event.metaKey
        if (key === 'escape' && drag.current) {
          event.stopPropagation()
          return cancel()
        }
        if (drag.current) return
        if ((event.code === 'Space' || key === ' ') && !event.ctrlKey && !event.altKey) setSpacePan(true)
        else if (key === '0' && !command) setView(fit)
        else if (disabled) return
        else if (command && (key === 'z' || key === 'y')) event.shiftKey || key === 'y' ? redo() : undo()
        else if (key === 'enter' && !paint && !original && !points.length && !box) onAddPoint?.({ x: .5, y: .5, label: 1 })
        else return
        event.preventDefault()
      }}>
      <div ref={picture} className="mask-picture" style={{ width, height,
        left: (size.width - width) / 2 + view.x, top: (size.height - height) / 2 + view.y }}>
        {paint ? <PaintedImage key={src} src={src} paint={paint} moving={moved}
          loaded={value => { setRatio(value); setLoadedFrame(src) }} failed={onError} /> :
          <img src={showPrevious && !original ? previous : src} alt="抠图参考帧" draggable={false} onLoad={event =>
            setRatio(event.currentTarget.naturalWidth / event.currentTarget.naturalHeight)} onError={onError} />}
        {paint?.mode === 'edited' && !!guide?.length && <svg className="paint-outline" width={width} height={height}>
          <polygon points={svgPoints(guide)} />
          {guide.map(([x, y], i) => <circle key={i} cx={x * width} cy={y * height} r={3.5} />)}
        </svg>}
        {!paint && !original && <>
          {overlay && <MaskImage source={matte && alpha ? alpha : overlay} alpha={Boolean(matte && alpha)} />}
          {shown && (marks || draftBox) && <div className="subject-box-overlay" style={{ left: shown[0] * width, top: shown[1] * height,
            width: (shown[2] - shown[0]) * width, height: (shown[3] - shown[1]) * height }} />}
          {marks && points.map((pt, i) => <span key={i} aria-hidden="true" className={'subject-point ' + (pt.label ? 'is-include' : 'is-exclude')}
            style={{ left: pt.x * width, top: pt.y * height }}>{pt.label ? '+' : '−'}</span>)}
          {draft && <svg width={width} height={height}>
            <polyline stroke={draft.restore ? '#86b5ff' : '#ff5269'} strokeWidth="6" strokeLinecap="round"
              strokeLinejoin="round" fill="none" points={svgPoints(draft.path)} />
          </svg>}
        </>}
      </div>
      {spacePan && <span className="matte-stage-badge" aria-hidden="true">平移视图中</span>}
    </div>
    <div className="mask-view-tools">
      <div className="matte-zoom-pill">
        <IconButton icon="remove" label="缩小" disabled={view.scale <= 1} onClick={() => zoom(.8)} />
        <button type="button" onClick={() => setView(fit)}>适合 · {Math.round(view.scale * 100)}%</button>
        <IconButton icon="add" label="放大" disabled={view.scale >= maxScale} onClick={() => zoom(1.25)} />
      </div>
      <div className="matte-view-extras">
        {children}
        {previous && <button type="button" aria-pressed={showPrevious && !original} onClick={() => {
          setPrevious(!showPrevious || original); setOriginal(false)
        }}>旧结果</button>}
        {!paint && <button type="button" aria-pressed={original} onClick={() => setOriginal(value => !value)}>{original ? '显示选区' : '查看原图'}</button>}
        {alpha && <button type="button" aria-pressed={matte && !original} onClick={() => {
          setMatte(!matte || original); setOriginal(false)
        }}>{matte && !original ? '彩色选区' : '黑白遮罩'}</button>}
        {!paint && <button type="button" aria-pressed={!marks} onClick={() => setMarks(value => !value)}>{marks ? '隐藏标记' : '显示标记'}</button>}
      </div>
    </div>
  </>
}
