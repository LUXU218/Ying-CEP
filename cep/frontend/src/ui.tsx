import { useCallback, useLayoutEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import type { Job, Range, Selection } from './types'
import { Icon, IconButton } from './icons'
export { DelayedTips, Icon, IconButton, IconLink, IconSummary, IconTab, Tip, type IconName } from './icons'

// 条目替换后，对应的派生数据可随条目一同释放。
export function cacheByItem<Item extends object, Props>(create: (item: Item) => Props) {
  const cache = new WeakMap<Item, Props>()
  return (item: Item) => {
    if (!cache.has(item)) cache.set(item, create(item))
    return cache.get(item)!
  }
}

// 长期订阅和浮窗命令要读取最近一次提交的选区，同时保持回调引用稳定。
export function useEvent<A extends unknown[], R>(fn: (...args: A) => R) {
  const latest = useRef(fn)
  useLayoutEffect(() => { latest.current = fn }, [fn])
  return useCallback((...args: A) => latest.current(...args), [])
}

// The host can interrupt a drag by taking focus or removing the element.
// Let the caller finish its drag state even if capture was already lost.
export function capturePointer(element: Element, id: number) {
  try { element.setPointerCapture(id) }
  catch (error) { console.warn('Cannot capture the drag pointer', error) }
}

export function releasePointer(element: Element, id: number) {
  try { if (element.hasPointerCapture(id)) element.releasePointerCapture(id) }
  catch (error) { console.warn('Cannot release the drag pointer', error) }
}

export const jobState = {
  queued: '排队中', running: '处理中', completed: '已完成', failed: '失败', canceled: '已取消',
} satisfies Record<Job['state'], string>

const jobStages: Record<NonNullable<Job['stage']>, string> = {
  extracting: '正在提取音轨',
  recognizing: '正在识别语音',
  translating: '正在翻译字幕',
  exporting: '正在写入 SRT',
  analyzing: '分析画面',
  deduplicating: '去除重复帧',
  preparingFrames: '抽帧',
  matteSeed: '生成首帧遮罩',
  matting: '精细抠图',
  repairing: '修复卡顿',
  interpolating: '补帧',
  upscaling: '超分',
  resizing: '调整分辨率',
  encoding: '编码',
  extractingAudio: '正在提取音轨',
  preparingSeparation: '校验并加载分离模型',
  separating: '正在分离人声与背景音',
  aligningAudio: '正在对齐音轨',
}

export function jobStatusText(job: Job) {
  return (job.state === 'running' && job.stage && jobStages[job.stage]) || jobState[job.state]
}

export function JobStatus({ job }: { job: Job }) {
  const frames = job.state === 'running' && job.stage && job.stageFrames
  const audioModel = job.kind === 'audio' && job.state === 'running' && job.stageModel
  return <>
    <span role="status">{jobStatusText(job)}{audioModel && ' · ' + audioModel}</span>
    {frames && <> {frames.done}/{frames.total} {job.kind === 'audio' ? '段' : '帧'}</>}
  </>
}

export const jobNames = {
  sceneDetection: '自动分段', sceneExport: '导出片段', enhance: '视频增强', matte: '抠图',
  audio: '音频分离', beatMarkers: '节拍打标', quickExport: '快速导出',
  transcribe: '字幕识别', subtitleTranslation: '字幕翻译', subtitleExport: '生成 SRT',
} satisfies Record<Job['kind'], string>

export function activeJob(job: Job) {
  return job.state === 'queued' || job.state === 'running'
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function formatTime(value: number) {
  const hundredths = Math.round(Math.abs(value) * 100)
  const minutes = String(Math.floor(hundredths / 6000)).padStart(2, '0')
  const seconds = String(Math.floor(hundredths / 100) % 60).padStart(2, '0')
  const fraction = String(hundredths % 100).padStart(2, '0')
  return (value < 0 ? '−' : '') + minutes + ':' + seconds + '.' + fraction
}

export function timecode(seconds: number, selection?: Selection | null) {
  return formatTime(seconds + (selection?.composition?.displayStartTime ?? 0))
}

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <p className={error ? 'notice error' : 'notice'} role={error ? 'alert' : 'status'}>{children}</p>
}

interface ToggleButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'aria-pressed'> {
  pressed: boolean
  onPressedChange: (pressed: boolean) => void
}

export function ToggleButton({ pressed, onPressedChange, className = '', type = 'button', ...props }: ToggleButtonProps) {
  return <button {...props} type={type} className={`option-toggle ${className}`} aria-pressed={pressed}
    onClick={() => onPressedChange(!pressed)} />
}

interface SelectionBarProps {
  selection: Selection | null
  range?: Range
  changeRange?: (range: Range) => void
  refresh: () => void
  loading: boolean
  children?: ReactNode
}

export function SelectionBar({ selection, range, changeRange, refresh, loading, children }: SelectionBarProps) {
  const layers = selection?.layers ?? []
  const status = !selection ? '等待 AE 选区' : selection.detached ? '' :
    !selection.composition ? '未打开合成' : layers.length === 0 ? '未选中图层' : ''
  return <div className="selection-bar">
    {status && <span>{status}</span>}
    <div className="selection-actions">
      {changeRange && <label className="inline-field">
        <span>区间</span>
        <select aria-label="处理区间" value={range} onChange={(event) => changeRange(event.target.value as Range)}>
          <option value="layer">图层入出点</option>
          <option value="workArea">合成工作区</option>
        </select>
      </label>}
      <IconButton icon="refresh" label="刷新 AE 选区" className="quiet" disabled={loading} onClick={refresh} />
      {children}
    </div>
  </div>
}

export function Progress({ job }: { job: Job }) {
  const progress = Math.min(1, Math.max(0, job.progress))
  return <div className="progress-line">
    <progress value={progress} max={1} aria-label="处理进度" />
    <span className="time">{Math.round(progress * 100)}%</span>
  </div>
}

export function ResultBar({ location, children }: { location: string; children: ReactNode }) {
  return <div className="result-bar">
    <div className="result-location"><Icon name="layers" /><strong>{location}</strong></div>
    <div className="button-row">{children}</div>
  </div>
}
