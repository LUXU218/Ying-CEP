import { useEffect, useRef, useState } from 'react'
import type { Adapter, Job, Selection } from './types'
import type { BrushAction, BrushLink, PaintRange } from './brush-link'
import { blank, change, paintPlan, validRange, type FollowFrame } from './paint-track'
import { newPanelOperationId } from './panel-events'
import { cacheByItem, errorText, Notice } from './ui'

export function frameRanges(text: string, total: number): PaintRange[] {
  const spans: PaintRange[] = []
  for (const term of text.split(/[,，、]/)) {
    const match = /^\s*(\d+)(?:\s*[-–~至]\s*(\d+))?\s*$/.exec(term)
    if (!match) return []
    const range: PaintRange = [Number(match[1]) - 1, Number(match[2] ?? match[1]) - 1]
    if (!validRange(range, total)) return []
    spans.push(range)
  }
  const merged: PaintRange[] = []
  for (const span of spans.sort((a, b) => a[0] - b[0])) {
    const tail = merged[merged.length - 1]
    if (tail && tail[1] + 1 >= span[0]) tail[1] = Math.max(tail[1], span[1])
    else merged.push(span)
  }
  return merged
}

const sequences = cacheByItem((job: Job) =>
  (job.results ?? []).flatMap(row => {
    const file = row.artifacts?.find(item => item.mediaType === 'sequence')
    const layer = file && job.selection.layers.find(item => item.id === row.layerId)
    if (!file?.frames || !layer) return []
    const time = job.createdAt && new Date(job.createdAt).toLocaleString()
    return [{ id: job.id + '-' + layer.id, job, layer, file, path: file.path, total: file.frames,
      source: file.path.replace(/\\/g, '/').toLowerCase(),
      title: [layer.name, file.frames + ' 帧', job.options.retouch ? '修正版' : '', time, job.id.slice(0, 6)].filter(Boolean).join(' · ') }]
  }))

const sequenceChoices = cacheByItem((jobs: Job[]) =>
  jobs.flatMap(job => job.kind === 'matte' && job.state === 'completed' ? sequences(job) : []))
type Sequence = ReturnType<typeof sequences>[number]

export function oldFrame(adapter: Adapter, item: Sequence, index: number) {
  return adapter.assetUrl(item.path.replace(/frame-00000001\.png$/i, 'frame-' + String(index + 1).padStart(8, '0') + '.png'))
}

export function useMatteRetouch(jobs: Job[], current: Job | undefined, selection: Selection | null) {
  const [choice, choose] = useState<{ key: string; id?: string; paint: boolean }>()
  const [draft, setDraft] = useState<{ key: string; text: string }>()
  const choices = sequenceChoices(jobs)
  const currentOutput = choices.find(item => item.job.id === current?.id)
  const layer = selection?.layers.length === 1 ? selection.layers[0] : undefined
  const selectedFile = layer?.isStill ? undefined : layer?.sourcePath?.replace(/\\/g, '/').toLowerCase()
  const matched = selectedFile ? choices.find(item => item.source === selectedFile) : undefined
  const key = JSON.stringify([selection?.project.sessionId, selection?.composition?.id, layer?.id, selectedFile, matched?.id])
  const explicit = choice?.key === key
  const base = explicit ? choices.find(item => item.id === choice.id) : matched
  const paint = !!base && (!explicit || choice.paint)
  const selected = base && matched === base ? layer : undefined
  const cursor = selected?.sequenceFrame
  const frame = cursor === undefined || !base ? 0 : Math.max(0, Math.min(base.total - 1, cursor))
  const draftKey = JSON.stringify([key, base?.id, cursor])
  useEffect(() => { if (draft && draft.key !== draftKey) setDraft(undefined) }, [draftKey])
  const text = draft?.key === draftKey ? draft.text : String(frame + 1)
  return {
    base, text, choices, currentOutput, paint, frame, preferred: matched ?? currentOutput ?? choices[0],
    matteTarget: selected && selection?.composition && !selection.detached
      ? { projectSessionId: selection.project.sessionId, compId: selection.composition.id,
          layerId: selected.id, sourceId: selected.sourceId ?? undefined } : undefined,
    ranges: base ? frameRanges(text, base.total) : [],
    ref: base && { jobId: base.job.id, layerId: base.layer.id },
    edit: (text: string) => setDraft({ key: draftKey, text }),
    select: (item?: typeof base, local = false) => choose({ key, id: item?.id, paint: local }),
  }
}

type AssistReply = { frames: FollowFrame[]; stops?: { index: number; reason: string }[] }
const endpoint = '/media/matte-assist'

export function useLocalPaint(adapter: Adapter, jobs: Job[], state: ReturnType<typeof useMatteRetouch>, locked: boolean,
  read: (item: Sequence, index: number) => void) {
  const [edits, setEdits] = useState<Record<string, typeof blank>>({})
  const [failed, setFailed] = useState('')
  const [draft, setDraft] = useState('')
  const [tolerance, setTolerance] = useState(40)
  const [assist, feedback] = useState<{ seed: string; running?: boolean; message: string; error?: boolean }>()
  const operation = useRef<{ op: string; timer: number }>()
  const { base, paint } = state
  const index = state.ranges[0]?.[0] ?? state.frame
  const seed = base && paint ? base.id + '-' + index : ''
  function stop() {
    if (!operation.current) return
    const { op, timer } = operation.current
    window.clearTimeout(timer)
    operation.current = undefined
    void adapter.request(endpoint, 'POST', { command: 'stop', op }, { retryable: true })
      .catch(error => console.warn('停止跟踪请求失败', error))
  }
  useEffect(() => {
    feedback(prev => prev?.seed === seed ? prev : undefined)
    setDraft(prev => prev === seed ? prev : '')
    return stop
  }, [seed])
  if (!base || !paint) return
  const current = assist?.seed === seed ? assist : undefined
  const busy = locked || !!current?.running
  const history = edits[base.id] ?? blank
  const { selection, items, strokes, visible, annotated, limit, restored } = paintPlan(history, index)
  const originalFrame = (job: Job) => job.kind === 'matte' && job.state === 'completed' &&
    job.options.mode === 'paint' && job.options.pickFrame && job.options.retouch?.jobId === base.job.id &&
    job.options.retouch.layerId === base.layer.id ? job.results?.[0]?.frameIndex : undefined
  const result = jobs.find(job => originalFrame(job) === index)?.results?.[0]
  const original = result?.previewUrl || (result?.previewPath && adapter.assetUrl(result.previewPath))
  const [firstRestore] = restored
  const seedId = restored.size ? jobs.find(job => restored.has(originalFrame(job) ?? -1))?.id : undefined
  const issue = failed === seed ? '无法读取本帧，请检查原序列和原素材。'
    : limit ? '笔迹过长，请缩小范围或撤销部分笔迹后分次保存。'
    : restored.size && !seedId ? '原图已失效，请重新读取第 ' + (firstRestore + 1) + ' 帧原图。' : ''
  async function analyze(action: Extract<BrushAction, { type: 'region' | 'track' }>, item: Sequence) {
    if (action.type === 'track' && (!selection?.stroke.polygon || selection.id !== action.id)) return
    const op = newPanelOperationId()
    const task = operation.current = { op, timer: 0 }
    const region = action.type === 'region' ? { index, point: action.point, tolerance } : selection?.region
    const [start, end] = action.range ?? (action.type === 'track' ? [0, item.total - 1] : [index, index])
    const id = action.type === 'track' ? action.id : undefined
    feedback({ seed, running: true, message: region ? '正在识别边界…' : '正在跟踪…' })
    async function poll() {
      try {
        const { progress } = await adapter.request<{ progress?: { done: number; total: number } }>(endpoint, 'POST',
          { command: 'status', op }, { retryable: true })
        if (progress && operation.current === task) feedback({ seed, running: true,
          message: '正在跟踪 ' + progress.done + ' / ' + progress.total + ' 帧' })
      } catch (error) { console.warn('读取跟踪进度失败', error) }
      if (operation.current === task) task.timer = window.setTimeout(poll, 450)
    }
    if (end !== start) task.timer = window.setTimeout(poll, 450)
    try {
      // 分析只读取旧帧。允许重连后重算，识别失败直接显示原因，不触发写入状态提示。
      const { frames, stops } = await adapter.request<AssistReply>(endpoint, 'POST', {
        ...state.ref, command: action.type, op, start, end, index, point: region?.point, tolerance: region?.tolerance,
        path: id !== undefined ? selection?.stroke.path : undefined,
      }, { retryable: true })
      if (operation.current !== task) return
      const next = change(history, { type: 'tracked', frames, id, region }, index, item.total)
      if (next === history) throw new Error('跟踪结果未覆盖当前帧或帧号不连续。')
      if (paintPlan(next, index).limit) throw new Error('跟踪结果过长，请减少顶点或缩小范围。')
      setEdits(prev => ({ ...prev, [item.id]: next }))
      const paused = stops?.map(s => '第 ' + (s.index + 1) + (s.reason === 'empty' ? ' 帧透明' : ' 帧跟踪停止'))
      const status = frames.length === 1 ? '可直接拖动顶点'
        : '已跟踪第 ' + (frames[0].index + 1) + '–' + (frames[frames.length - 1].index + 1) + ' 帧'
      feedback({ seed, message: [status, ...(paused ?? [])].join(' · ') })
    } catch (error) {
      if (operation.current === task) feedback({ seed, error: true, message: errorText(error) })
    } finally {
      window.clearTimeout(task.timer)
      if (operation.current === task) operation.current = undefined
    }
  }
  const link: BrushLink = {
    view: {
      seed, index, total: base.total, title: '第 ' + (index + 1) + ' 帧 · 已修 ' + annotated.length + ' 帧',
      src: oldFrame(adapter, base, index), annotated, points: [], busy, frozen: false, canFreeze: false,
      canRead: !busy, canUndo: !!history.past.length, canRedo: !!history.future.length,
      paint: { sequence: base.id, strokes: visible, items, selection, original, tolerance, assist: current,
        width: base.file.width!, height: base.file.height! },
      status: '点击要去掉的区域 · 滚轮缩放 · 中键平移', limit: issue,
    },
    act(action) {
      if (action.type === 'invalid') { setFailed(seed); return }
      if (action.type === 'draft') { setDraft(action.active ? seed : ''); return }
      if (action.type === 'stopTrack') { stop(); feedback(undefined); return }
      if (busy || operation.current) return
      if (action.type === 'region' || action.type === 'track') return void analyze(action, base)
      feedback(undefined)
      if (action.type === 'tolerance') {
        setTolerance(action.value)
        if (action.id === undefined) return
      }
      if (action.type === 'pick') {
        if (action.index !== undefined && validRange([action.index, action.index], base.total)) state.edit(String(action.index + 1))
        return
      }
      if (action.type === 'readOriginal') { setFailed(''); read(base, index); return }
      if (action.type === 'paint' && action.stroke.restore && !original) return
      setEdits(prev => {
        const existing = prev[base.id] ?? blank
        const next = change(existing, action, index, base.total)
        return next === existing ? prev : { ...prev, [base.id]: next }
      })
    },
  }
  return { link, enabled: !busy && draft !== seed && !!strokes.length && !issue,
    options: { mode: 'paint', ...(seedId ? { seedId } : {}), retouch: { ...state.ref, strokes } } }
}

export function RetouchFields({ state, locked, select }: {
  state: ReturnType<typeof useMatteRetouch>
  locked: boolean
  select: ReturnType<typeof useMatteRetouch>['select']
}) {
  const { choices, base, preferred, text, edit, ranges, paint } = state
  if (!choices.length) return null
  return <>
    <div className="media-subswitch matte-task-switch" role="group" aria-label="抠图任务">
      <button type="button" disabled={locked} aria-pressed={!base} onClick={() => select()}>新抠图</button>
      <button type="button" disabled={locked} aria-pressed={paint} onClick={() => select(base ?? preferred, true)}>局部修补</button>
      <button type="button" disabled={locked} aria-pressed={!!base && !paint} onClick={() => select(base ?? preferred)}>指定帧重抠</button>
    </div>
    {base && <>
      <label className="media-field"><span>原序列</span>
        <select value={base.id} disabled={locked} title={base.title}
          onChange={event => select(choices.find(item => item.id === event.target.value), paint)}>
          {choices.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
      </label>
      {!paint && <label className="media-field"><span>帧号 1–{base.total}</span>
        <input type="text" placeholder="如 3，7，10-12" value={text} disabled={locked}
          onChange={event => edit(event.target.value)} />
      </label>}
      {text && !ranges.length && <Notice error>请输入 1 到 {base.total} 之间的帧号，多个帧号或区间用逗号分隔。</Notice>}
    </>}
  </>
}
