import { covers } from './covers'
import { memo, useMemo, useRef, useState } from 'react'
import type { Adapter, Job, JobKind, Range, SceneResult } from './types'
import { LayerSelect, OutputFiles, Processing, TaskActions, type ProcessingProps } from './processing'
import { Icon, IconButton, ToggleButton, activeJob, formatTime, jobState, Notice, Progress, SelectionBar, timecode } from './ui'
import { readPreference } from './preferences'
import './media.css'
import { LayerStudio } from './studio'

const mediaPages = [
  { id: 'enhance', label: '增强', title: '视频增强', icon: 'enhance' },
  { id: 'matte', label: '抠图', title: 'AI 抠图', icon: 'mask' },
  { id: 'layers', label: '拆图', title: '智能拆图', icon: 'layers' },
  { id: 'audio', label: '音频', title: '音频分离与节拍', icon: 'audio' },
  { id: 'subtitles', label: '字幕', title: '字幕与翻译', icon: 'subtitles' },
] as const

type MainMediaPage = (typeof mediaPages)[number]['id']
const destinations = [...mediaPages,
  { id: 'scene', label: '分段', title: '镜头分段', icon: 'cut' },
  { id: 'export', label: '导出', title: '快速导出', icon: 'export' },
] as const
export type MediaPage = MainMediaPage | 'scene' | 'export'
export type Edits = Record<string, Record<number, number[]>>

export function pageForJob(job: JobKind): Exclude<MediaPage, 'layers'> {
  if (job === 'sceneDetection' || job === 'sceneExport') return 'scene'
  if (job === 'transcribe' || job === 'subtitleTranslation' || job === 'subtitleExport') return 'subtitles'
  if (job === 'beatMarkers') return 'audio'
  if (job === 'quickExport') return 'export'
  return job
}

interface Props extends ProcessingProps {
  deskStyle?: string
  hasBackdrop?: boolean
  page: MediaPage
  primaryPage: MainMediaPage
  removeJob: () => void
  changePage: (page: MediaPage) => void
  detached: boolean
  selectFiles: () => Promise<void>
  clearFiles: () => void
  range: Range
  changeRange: (range: Range) => void
  refresh: () => void
  refreshing: boolean
  edits: Edits
  edit(jobId: string, layerId: number, cuts: number[]): void
  split(job: Job, results: SceneResult[]): Promise<void>
  saveClipsToFolder?(paths: string[], folderName: string): Promise<void>
}

export function Media(props: Props) {
  const { page, changePage, selection, range, changeRange, refresh, refreshing } = props
  const action = page === 'scene' || page === 'export' ? page : null
  const primary = action ? props.primaryPage : page
  const first = selection?.layers[0]
  const multiple = selection && selection.layers.length > 1
  const title = page === 'enhance' && first?.isStill ? '图片增强' : destinations.find(item => item.id === page)?.title
  const style = props.deskStyle || 'a'
  const cover = Number(readPreference('ying-workbench-cover-' + style) ?? (style === 'c' ? 2 : 0))
  const image = covers[cover] || covers[0]
  const source = multiple ? selection.layers.length + ' 个图层' : first?.name || selection?.composition?.name
  const monitoring = page === 'enhance' && props.job && activeJob(props.job)
  const fps = first?.frameRate || (selection?.composition?.frameDuration ? 1 / selection.composition.frameDuration : 0)
  return <>
    <nav className="media-destinations" aria-label="媒体处理">
      {destinations.map(({ id, label, title, icon }) => <button type="button" key={id} data-tip={title}
        aria-current={page === id ? 'page' : undefined} onClick={() => changePage(id)}>
        <Icon name={icon} />{label}
      </button>)}
    </nav>
    {!monitoring && <header className="media-source" data-cover={cover}
      style={props.hasBackdrop ? undefined : { backgroundImage: image }}>
      <h2>{title}</h2>
      {source && <span className="media-source-name" title={source}>{source}</span>}
      {selection && first && !multiple && <div className="media-source-time">
        {first.rangeEnd > first.rangeStart && <span>{timecode(first.rangeStart, selection)} – {timecode(first.rangeEnd, selection)}</span>}
        {!first.isStill && fps > 0 && <span>{Number(fps.toFixed(2))} 帧/秒</span>}
      </div>}
      {action && <IconButton icon="close" label="收起素材工具" onClick={() => changePage(props.primaryPage)} />}
    </header>}
    {(page !== 'layers' || props.detached) && <SelectionBar selection={selection} range={range} changeRange={props.detached ? undefined : changeRange}
      refresh={refresh} loading={refreshing}>
      <IconButton icon="file" label="选择独立文件" disabled={props.working || !props.capabilities} onClick={() => void props.selectFiles()}>选文件</IconButton>
      {props.detached && <IconButton icon="layers" label="改用 AE 选区" onClick={props.clearFiles} />}
    </SelectionBar>}
    {action && <section className="media-inline-tool">
      {action === 'scene' ? <SceneWorkspace {...props} /> : <Processing {...props} page="export" />}
    </section>}
    <div className="media-primary" hidden={!!action}>
      {primary === 'layers' ? <LayerStudio adapter={props.adapter} jobs={props.jobs} selection={selection} /> :
        <Processing {...props} page={props.primaryPage === 'layers' ? 'enhance' : props.primaryPage}
          job={action ? undefined : props.job} error={action ? '' : props.error} />}
    </div>
  </>
}

function SceneWorkspace(props: Props) {
  const { job, selection, capabilities, submit, working, refreshing, error, applied, edits, edit, split, adapter, removeJob, saveFiles, saveClipsToFolder } = props
  const [threshold, setThreshold] = useState(0.32)
  const [mode, setMode] = useState<'scene' | 'fixed'>('scene')
  const [seconds, setSeconds] = useState(3)
  const [visibleLayer, setVisibleLayer] = useState<number>()
  const invalid = selection?.layers.some(layer => (!layer.eligible && layer.mediaMode !== 'render') ||
    layer.hasVideo === false || layer.isStill)
  const pending = !!job && activeJob(job)
  const locked = working || pending
  const validInput = !!selection?.composition && !!selection.layers.length && !invalid && !locked && !refreshing &&
    (mode !== 'fixed' || (Number.isFinite(seconds) && seconds > 0))
  const canDetect = validInput && !!capabilities?.sceneDetection
  const results = useMemo(() => job?.results?.map(row => ({
    ...row, cuts: edits[job.id]?.[row.layerId] ?? row.cuts ?? [],
  })) ?? [], [job, edits])
  const current = results.find(row => row.layerId === visibleLayer) ?? results[0]
  const exporting = job?.kind === 'sceneExport'
  const exported = exporting && job.state === 'completed'
  const clipPaths = exported ? results.flatMap(row => row.artifacts?.filter(file => file.mediaType === 'video').map(file => file.path) ?? []) : []
  const exportSupported = capabilities?.media?.sceneExport?.available
  const preview = job?.kind === 'sceneDetection' && job.state === 'completed' ? job : undefined
  const exportLabel = preview ? '按预览切点生成片段' : '生成独立片段'
  const settings = mode === 'fixed' ? { mode, seconds } : { mode, threshold }
  const canSplitPreview = preview && !preview.selection.detached && !applied && results.some(result => result.cuts.length)
  const otherComposition = job?.selection.composition && !job.selection.detached &&
    (job.selection.composition.id !== selection?.composition?.id || job.selection.project.sessionId !== selection?.project.sessionId)

  function exportClips() {
    const options = preview ? {
      cutsByLayer: Object.fromEntries(results.map(result => [result.layerId, result.cuts])),
    } : settings
    return submit('sceneExport', options, { job: preview, delivery: props.autoApplyVisual ? 'overlay' : undefined })
  }

  return <div className="media-stage media-stage-scene">
    {job && current && !exporting && <CutPreview key={job.id + ':' + current.layerId} adapter={adapter} job={job}
      result={current} edit={edit} changeLayer={setVisibleLayer} locked={!!applied || locked} />}
    <section className="card media-settings">
      <div className="card-heading">
        <h2>检测方式</h2>
      </div>
      <div className="media-choice" role="group" aria-label="分段方式">
        <button disabled={locked} aria-pressed={mode === 'scene'} onClick={() => setMode('scene')}><Icon name="cut" />镜头切换</button>
        <button disabled={locked} aria-pressed={mode === 'fixed'} onClick={() => setMode('fixed')}><Icon name="clock" />固定时长</button>
      </div>
      {mode === 'fixed' ? <label className="media-field"><span>片段时长（秒）</span>
        <input type="number" min={0.1} step="any" disabled={locked} value={seconds} onChange={event => setSeconds(Number(event.target.value))} />
      </label> : <label className="media-field">
        <span>镜头切换阈值</span>
        <input type="range" aria-label="镜头切换阈值" min={0.05} max={0.95} step={0.01} value={threshold}
          onChange={(event) => setThreshold(Number(event.target.value))} disabled={!capabilities?.sceneDetection || locked} />
        <output className="time">{threshold.toFixed(2)}</output>
      </label>}
      {selection && selection.layers.length > 1 && <ul className="selection-list">
        {selection.layers.map((layer) => <li key={layer.id}>
          <strong>{layer.name}</strong><span className="time">{layer.rangeEnd > layer.rangeStart
            ? timecode(layer.rangeStart, selection) + ' – ' + timecode(layer.rangeEnd, selection)
            : '区间无重叠'}</span>
        </li>)}
      </ul>}
      {capabilities && !capabilities.sceneDetection && <Notice>{capabilities.sceneDetectionReason || '镜头检测服务不可用。'}</Notice>}
      {job?.error && <Notice error>{job.error.message}</Notice>}
      {job?.state === 'canceled' && <Notice>检测已取消。</Notice>}
      <IconButton icon="eye" label="预览切点" disabled={!canDetect}
        onClick={() => void submit('sceneDetection', settings)}>预览切点</IconButton>
    </section>
    {job && pending && <section className="card media-settings" aria-label="分段进度">
      <div className="card-heading"><h2>{exporting ? '生成片段' : '分段预览'}</h2><span role="status">{jobState[job.state]}</span></div>
      <Progress job={job} />
    </section>}
    {exported && <OutputFiles adapter={adapter} results={results} busy={working} saveFiles={saveFiles} applied={!!applied}>
      {saveClipsToFolder && !!clipPaths.length && <ClipFolder key={job.id} paths={clipPaths} save={saveClipsToFolder}
        name={job.selection.layers[0]?.name || '视频'} working={working} />}
    </OutputFiles>}
    {otherComposition && <Notice>来源合成 · {job?.selection.composition?.name}</Notice>}
    <div className="media-actions scene-actions" role="group" aria-label="分段操作">
      {job && <IconButton icon="close" label="关闭任务预览" className="quiet" onClick={removeJob} disabled={working} />}
      <TaskActions {...props} />
      {!selection?.detached && <IconButton icon="cut" label="分割所选图层" className={canSplitPreview ? undefined : 'primary'}
        disabled={!canDetect} onClick={() => void submit('sceneDetection', settings, { delivery: 'split' })}>
        {!canSplitPreview && '分割所选图层'}
      </IconButton>}
      {exportSupported && <IconButton icon="export" label={exportLabel} className={selection?.detached ? 'primary' : undefined}
        disabled={locked || (!preview && !validInput)} onClick={() => void exportClips()}>{exportLabel}</IconButton>}
      {exportSupported && <ToggleButton className="icon-only" aria-label="片段生成后自动导入 AE" data-tip="片段生成后自动导入 AE"
        pressed={props.autoApplyVisual} disabled={locked} onPressedChange={props.changeAutoApplyVisual}><Icon name="import" /></ToggleButton>}
      {canSplitPreview && <IconButton icon="cut" label="按预览切点分段" className="primary" disabled={working}
        onClick={() => void split(preview, results)}>按预览切点分段</IconButton>}
      {exported && !applied && !!clipPaths.length &&
        <IconButton icon="import" label="导入片段到 AE" disabled={working}
          onClick={() => void props.importOutputs(job, results)} />}
    </div>
    {applied && typeof applied.segments === 'number' &&
      <Notice>{applied.applied} 个图层已分成 {applied.segments} 段。{adapter.mode === 'cep' && '在 AE 中可一次撤销。'}</Notice>}
    {error && <Notice error>{error}</Notice>}
  </div>
}

function ClipFolder({ paths, name, working, save }: {
  paths: string[]; name: string; working: boolean; save: NonNullable<Props['saveClipsToFolder']>
}) {
  const [folder, setFolder] = useState('')
  const fallback = name.replace(/\.[^.]+$/, '') + '_片段'
  return <form className="scene-folder-save" onSubmit={event => {
    event.preventDefault()
    void save(paths, folder.trim() || fallback)
  }}>
    <input aria-label="素材库片段文件夹名" maxLength={60} placeholder={`文件夹名：${fallback}`}
      value={folder} disabled={working} onChange={event => setFolder(event.target.value)} />
    <IconButton type="submit" icon="folder-open" className="primary" label="创建新文件夹并将全部片段放入素材库" disabled={working}>
      存为素材文件夹
    </IconButton>
  </form>
}

interface PreviewProps {
  adapter: Adapter
  job: Job
  result: SceneResult
  edit: Props['edit']
  changeLayer: (id: number) => void
  locked: boolean
}

const CutPreview = memo(function CutPreview({ adapter, job, result, edit, changeLayer, locked }: PreviewProps) {
  const [input, setInput] = useState('')
  const [error, setError] = useState('')
  const [videoState, setVideoState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [checkpoint, setCheckpoint] = useState<number | null>(null)
  const video = useRef<HTMLVideoElement>(null)
  const composition = job.selection.composition
  const layer = job.selection.layers.find(({ id }) => id === result.layerId)
  const { cuts, thumbnails } = result
  const markers = useMemo(() => {
    if (!layer || !composition) return []
    const { frameDuration } = composition
    const frame = (time: number) => Math.round(time / frameDuration)
    const images = new Map(thumbnails?.map(item => [frame(item.time), item]))
    const length = layer.rangeEnd - layer.rangeStart
    return cuts.map(time => {
      const image = images.get(frame(time))
      const thumbnail = image && Math.abs(image.time - time) < frameDuration / 10 ? adapter.assetUrl(image.path) : undefined
      const left = Math.max(2, Math.min(98, (time - layer.rangeStart) * 100 / length)) + '%'
      return { time, left, thumbnail, label: timecode(time, job.selection) }
    })
  }, [cuts, thumbnails, layer, composition, job.selection, adapter])
  if (!layer || !composition) return null
  const source = result.previewUrl || (result.previewPath && adapter.assetUrl(result.previewPath))
  const { rangeStart: start, rangeEnd: end } = layer
  const { displayStartTime: timeOffset, frameDuration } = composition

  function addCut(seconds: number) {
    const cut = Math.round((seconds - timeOffset) / frameDuration) * frameDuration
    const epsilon = frameDuration / 1000
    if (!Number.isFinite(seconds) || cut <= start + epsilon || cut >= end - epsilon) {
      setError('请在处理区间内输入切点，切点按合成帧对齐。')
      return
    }
    if (cuts.some((time) => Math.abs(time - cut) < epsilon)) {
      setError('该帧已有切点。')
      return
    }
    edit(job.id, result.layerId, [...cuts, cut].sort((first, second) => first - second))
    setInput('')
    setError('')
  }
  const previewLimit = result.previewDuration
  const inPreview = (time: number) => previewLimit == null || time - start <= previewLimit + frameDuration * 0.5
  function seek(time: number) {
    const player = video.current
    const maxPlayable = player && Number.isFinite(player.duration) && player.duration > 0 ? player.duration : previewLimit
    if (maxPlayable != null && time - start > maxPlayable + frameDuration * 0.5) {
      setError(`该切点位于前 ${formatTime(maxPlayable)} 视频预览范围之外，仅支持查看缩略图或直接导出/切分。`)
      return
    }
    setError('')
    setCheckpoint(time)
    if (!player || !Number.isFinite(player.duration) || time - start > player.duration) return
    player.pause()
    player.currentTime = Math.max(0, time - start)
  }

  return <section className="card preview-card scene-preview">
    <div className="card-heading">
      <h2>分段预览</h2>
      <LayerSelect label="预览图层" job={job} value={result.layerId} onChange={changeLayer} />
      <span>{cuts.length} 个切点</span>
    </div>
    {source && videoState !== 'error' ? <video ref={video} key={source} src={source} controls playsInline preload="metadata"
      aria-label="检测片段预览" onLoadedMetadata={() => {
        setVideoState('ready')
        if (checkpoint !== null) seek(checkpoint)
      }} onError={() => setVideoState('error')} />
      : <div className="preview-empty compact"><p>{videoState === 'error' ? '无法播放该预览' : '当前任务没有视频预览'}</p></div>}
    {!!result.previewDuration && result.previewDuration < end - start - frameDuration &&
      <div className="preview-caption">视频预览前 {formatTime(result.previewDuration)}</div>}
    {cuts.length > 0 && end > start && <div className="cut-timeline" aria-label="切点时间轴分布">
      <div className="cut-timeline-track">
        {markers.map(({ time, label, left }) =>
          <button key={time} type="button" className={'cut-timeline-pin' + (checkpoint === time ? ' is-active' : '')}
            style={{ left }} aria-label={'跳转到切点 ' + label} data-tip={label} onClick={() => seek(time)} />)}
      </div>
      <div className="cut-timeline-bounds time">
        <span>{timecode(start, job.selection)}</span>
        <span>共 {cuts.length + 1} 段</span>
        <span>{timecode(end, job.selection)}</span>
      </div>
    </div>}
    <div className="cut-editor">
      {cuts.length ? <ul className="cut-list" aria-label="切点列表">
        {markers.map(({ time, thumbnail, label }) => {
          const playable = inPreview(time)
          const tip = playable ? '预览切点 ' + label : `切点 ${label}（超出视频预览，仅查看缩略图）`
          return <li key={time} className={checkpoint === time ? 'selected' : ''}>
            <button type="button" className="cut-seek" onClick={() => seek(time)} aria-label={tip} data-tip={tip}>
              <span className="cut-thumb">
                {thumbnail ? <img src={thumbnail} alt="" loading="lazy" /> : <Icon name="play" />}
              </span>
              <strong className="time">{label}</strong>
            </button>
            <IconButton icon="merge" label={'合并 ' + label + ' 两侧的片段'} className="quiet cut-merge-btn" disabled={locked}
              onClick={() => {
                edit(job.id, result.layerId, cuts.filter(cut => cut !== time))
                if (checkpoint === time) setCheckpoint(null)
                setError('')
              }} />
          </li>
        })}
      </ul> : <Notice>暂无切点，可手动添加。</Notice>}
      <form className="cut-form" onSubmit={(event) => {
        event.preventDefault()
        if (!locked && input.trim()) addCut(Number(input))
      }}>
        <label className="media-field">
          <span>合成时间（秒）</span>
          <input type="number" step="any" value={input} disabled={locked} onChange={(event) => setInput(event.target.value)} />
        </label>
        <IconButton icon="clock" label="在播放位置添加切点" disabled={locked || videoState !== 'ready'}
          onClick={() => { if (video.current) addCut(video.current.currentTime + start + timeOffset) }} />
        <IconButton icon="add" label="添加切点" type="submit" disabled={locked || !input.trim()} />
      </form>
      {error && <Notice error>{error}</Notice>}
    </div>
  </section>
})
