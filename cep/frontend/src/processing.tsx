import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { readJsonPreference, writePreference } from './preferences'
import { EnhancePreview, LiveEnhancement } from './enhance-preview'
import type { SubmitContext, SubtitleRequest } from './main'
import { audioCaptionInputs, captionJob, captionOutputs, captionRows, captionTrack, sameSources,
  subtitleLabels, validCaptions, type CaptionApplyReceipt, type CaptionDrafts, type CaptionOutput,
  type SubtitleLanguage, type TranslationLanguage } from './subtitles'
import type { Adapter, Capabilities, Cue, Job, JobKind, Layer, MatteMode, MattePrompt, MediaModelOption, MediaResult, QuickExportFormat, Selection } from './types'
import { brushSurface, MaskEditor, useLiveMask, type FrameMask, type MaskTool } from './matte-editor'
import type { BrushLink } from './brush-link'
import { contains } from './paint-track'
import { oldFrame, RetouchFields, useLocalPaint, useMatteRetouch } from './matte-retouch'
import { activeJob, formatTime, Icon, IconButton, JobStatus, jobStatusText, Notice, Progress, timecode, ToggleButton, useEvent } from './ui'

export interface MarkerWriteArgs {
  target: 'layer' | 'comp'
  clearExisting: boolean
  labelPrefix?: string
  results: { layerId: number; markers: { time: number; comment?: string }[] }[]
}

export interface ProcessingProps {
  adapter: Adapter
  capabilities: Capabilities | null
  selection: Selection | null
  job?: Job
  jobs: Job[]
  working: boolean
  samplingAudio?: boolean
  renderingExport?: boolean
  autoApplyVisual: boolean
  changeAutoApplyVisual(enabled: boolean): void
  submit(kind: JobKind, options: Record<string, unknown>, context?: SubmitContext): Promise<void>
  jobAction(id: string, action: 'cancel' | 'retry'): Promise<void>
  saveFiles(paths: string[], library: boolean, sequences?: string[]): Promise<void>
  importOutputs(job: Job, results: MediaResult[], replaceMatte?: boolean): Promise<void>
  applyMarkers(job: Job, args: MarkerWriteArgs): Promise<void>
  writeSubtitleTracks(job: Job, results: CaptionOutput[], corrections: boolean): Promise<void>
  translateCaptions(request: SubtitleRequest): Promise<void>
  captionReceipt(jobId: string): CaptionApplyReceipt | undefined
  drafts: CaptionDrafts
  editCues(jobId: string, layerId: number, language: string, cues: Cue[]): void
  applied?: { applied: number; segments?: number; matteReplaced?: boolean; timeMapped?: number; warnings?: string[] }
  error: string
}

function modelName(feature?: { provider?: string; version?: string; backend?: string }) {
  const name = feature?.provider
  if (!name) return ''
  return [name, ...[feature.version, feature.backend].filter(value => value && !name.includes(value))].join(' · ')
}

const modelPrefKey = 'aelocalizer-cep-media-models'
type StoredModels = Partial<Record<'interpolationModel' | 'upscaleModel' | 'asrModel' | 'separationModel', string>>

function loadModelPref(): StoredModels {
  const raw = readJsonPreference<StoredModels>(modelPrefKey)
  return raw && typeof raw === 'object' ? raw : {}
}

function useModelPreferences() {
  const [models, setModels] = useState(loadModelPref)
  function choose(patch: StoredModels) {
    setModels(current => ({ ...current, ...patch }))
    // 合并其他面板刚保存的模型选择，避免覆盖无关项。
    writePreference(modelPrefKey, JSON.stringify({ ...loadModelPref(), ...patch }))
  }
  return [models, choose] as const
}

const tierLabels: Record<MediaModelOption['tier'], string> = {
  auto: '自动', high: '高配', balanced: '均衡', light: '轻量', cpu: 'CPU',
}

function useModel(catalog?: MediaModelOption[], saved = 'auto', scale?: number) {
  return useMemo(() => {
    const options = (catalog ?? []).map(item => !scale || !item.scales?.length || item.scales.includes(scale)
      ? item : { ...item, available: false, reason: `当前仅就绪 ${item.scales.join(' / ')}× 权重` })
    const rank = (item: MediaModelOption) => item.id === 'auto' ? 0 : item.available ? 1 : 2
    options.sort((a, b) => rank(a) - rank(b))
    const active = options.find(item => item.available && item.id === saved) ?? options.find(item => item.available)
    const manual = options.filter(item => item.id !== 'auto')
    return { options, active: active ?? options[0], id: active?.id ?? 'auto', ready: !options.length || !!active,
      mixed: manual.some(item => item.available) && manual.some(item => !item.available) }
  }, [catalog, saved, scale])
}

function ModelSelectField({ label, model, disabled, onChange }: {
  label: string; model: ReturnType<typeof useModel>; disabled: boolean; onChange(value: string): void
}) {
  const { options, active, mixed } = model
  if (!active) return null
  return <div className="media-model-block">
    <label className="media-field"><span>{label}</span>
      <select value={active.id} disabled={disabled || !active.available} onChange={event => onChange(event.target.value)}>
        {options.map(item => <option key={item.id} value={item.id} disabled={!item.available}>
          {item.label}{!item.available ? '（缺运行库）' : ''}
        </option>)}
      </select>
    </label>
    <div className="media-model-hint">
      <span className={'media-tier-badge ' + (active.available ? 'tier-' + active.tier : 'tier-missing')}>
        {active.available ? tierLabels[active.tier] : '缺运行库'}
      </span>
      <span>{active.available ? active.hardware : (active.reason || active.hardware)}</span>
    </div>
    {mixed && <small className="media-model-note">
      标「缺运行库」的模型未内置在本机运行包中，可直接选用上方就绪模型。
    </small>}
  </div>
}

type Choice<T> = readonly [T, string]
function SelectField<T extends string | number>({ label, value, options, disabled, onChange, ariaLabel, tip, className = 'media-field' }: {
  label: string; value: T; options: readonly Choice<T>[]; disabled: boolean; onChange(value: NoInfer<T>): void
  ariaLabel?: string; tip?: string; className?: string
}) {
  return <label className={className} data-tip={tip}><span>{label}</span>
    <select value={value} aria-label={ariaLabel} disabled={disabled} onChange={event => onChange(options[event.target.selectedIndex][0])}>
      {options.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
    </select>
  </label>
}

export function LayerSelect({ label, job, results = job.results, value, onChange }: {
  label: string; job: Job; results?: MediaResult[]; value?: number; onChange(id: number): void
}) {
  if (!results || results.length < 2) return null
  const names = new Map(job.selection.layers.map(layer => [layer.id, layer.name]))
  return <select aria-label={label} value={value} onChange={event => onChange(Number(event.target.value))}>
    {results.map(({ layerId }) => <option key={layerId} value={layerId}>{names.get(layerId) || layerId}</option>)}
  </select>
}

type Need = [key: string, label: string]
function Availability({ caps, needs }: { caps: Capabilities | null; needs: Need[] }) {
  if (!caps) return null
  return <>{needs.map(([key, label]) => {
    const feature = caps.media?.[key]
    return !feature?.available && <Notice key={key}>{label} · {feature?.reason || '需要随包运行时。'}</Notice>
  })}</>
}

export function TaskActions({ job, working, jobAction }: Pick<ProcessingProps, 'job' | 'working' | 'jobAction'>) {
  if (!job) return null
  return <>
    {activeJob(job) && <IconButton icon="stop" label="取消任务" disabled={working} onClick={() => void jobAction(job.id, 'cancel')} />}
    {['failed', 'canceled'].includes(job.state) &&
      <IconButton icon="retry" label="重试此任务" disabled={working} onClick={() => void jobAction(job.id, 'retry')} />}
  </>
}

const artifactIcons = { audio: 'audio', video: 'film', image: 'image', sequence: 'mask', srt: 'subtitles' } as const

export function OutputFiles({ adapter, results, busy, saveFiles, applied, appliedLabel = '已写入 AE', children, auditionEnabled = true }: {
  adapter: Adapter
  results: MediaResult[]
  busy: boolean
  saveFiles: ProcessingProps['saveFiles']
  applied?: boolean
  appliedLabel?: string
  children?: ReactNode
  auditionEnabled?: boolean
}) {
  const [audition, setAudition] = useState<string>()
  const artifacts = results.flatMap(row => {
    const engines = [row.transitionModel, row.upscaleModel, row.interpolationModel, row.matteModel, row.separationModel]
      .map(modelName).filter(Boolean).join(' → ')
    const modelFallback = [row.transitionFallback, row.interpolationFallback, row.matteFallback].filter(Boolean).join(' ')
    return (row.artifacts ?? []).map(artifact => ({ ...artifact, engines, modelFallback }))
  })
  if (!artifacts.length) return null
  const libraryFiles = artifacts.filter(item => item.mediaType !== 'srt' && item.mediaType !== 'sequence')
  const sequences = artifacts.filter(item => item.mediaType === 'sequence').map(item => item.path)
  return <section className="card media-files">
    <div className="card-heading">
      <h2>结果文件</h2>
      {applied && <span role="status" data-tip={appliedLabel + '，可在 AE 撤销。'}>{appliedLabel}</span>}
    </div>
    <ul className="module-list">
      {artifacts.map((artifact, index) => <li key={artifact.path + ':' + index}>
        <Icon name={artifactIcons[artifact.mediaType]} />
        <div className="module-item">
          <strong>{artifact.name || artifact.path.split(/[\\/]/).pop()}</strong>
          <span>{[artifact.mediaType === 'sequence' ? 'PNG 序列' : '',
            artifact.mediaType !== 'sequence' && artifact.width && artifact.height ? artifact.width + '×' + artifact.height : '',
            artifact.frameRate ? Number(artifact.frameRate.toFixed(2)) + ' fps' : '',
            artifact.duration ? formatTime(artifact.duration) : ''].filter(Boolean).join(' · ')}</span>
          {artifact.engines && <span data-tip={artifact.modelFallback}>
            {artifact.engines}{artifact.modelFallback && ' · 兼容回退'}
          </span>}
        </div>
        {auditionEnabled && artifact.mediaType === 'audio' &&
          <IconButton icon="play" label="试听" onClick={() => setAudition(artifact.path)} />}
        <IconButton icon="download" label="导出此文件" disabled={busy}
          onClick={() => void saveFiles([artifact.path], false, artifact.mediaType === 'sequence' ? [artifact.path] : [])} />
      </li>)}
    </ul>
    {auditionEnabled && audition && artifacts.some(item => item.path === audition) && <audio key={audition} controls autoPlay src={adapter.assetUrl(audition)} />}
    <div className="media-actions">
      <IconButton icon="export" label="导出全部文件" disabled={busy}
        onClick={() => void saveFiles(artifacts.map(item => item.path), false, sequences)} />
      {!!libraryFiles.length &&
        <IconButton icon="save" label="保存到素材库" disabled={busy}
          onClick={() => void saveFiles(libraryFiles.map(item => item.path), true)} />}
      {children}
    </div>
  </section>
}

function Preview({ adapter, job, children }: { adapter: Adapter; job: Job; children?: ReactNode }) {
  const [compare, setCompare] = useState(false)
  const [layer, setLayer] = useState<number>()
  const result = job.results?.find(row => row.layerId === layer) ?? job.results?.[0]
  const artifact = result?.artifacts?.find(item => item.mediaType !== 'srt')
  const original = compare ? result?.originalPreviewPath : undefined
  const path = original || result?.previewPath || artifact?.path
  const source = (!original && result?.previewUrl) || (path && adapter.assetUrl(path))
  const media = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i.test(path || '') ? 'image'
    : /\.(?:wav|mp3|m4a|aac|flac|aiff?|ogg|opus)$/i.test(path || '') ? 'audio' : 'video'
  const multipleLayers = (job.results?.length ?? 0) > 1
  const compareSource = job.kind === 'enhance' && result?.originalPreviewPath &&
    result.originalPreviewPath !== result.previewPath ? adapter.assetUrl(result.originalPreviewPath) : undefined
  const layerInfo = job.selection.layers.find(item => item.id === result?.layerId) ?? job.selection.layers[0]
  const previewFrameRate = result?.frameRate || artifact?.frameRate || layerInfo?.frameRate ||
    (job.selection.composition?.frameDuration ? 1 / job.selection.composition.frameDuration : undefined)
  const toggleOriginal = job.kind !== 'enhance' && result?.originalPreviewPath
  const matteEngine = modelName(result?.matteModel) ||
    (job.kind === 'matte' && job.options.mode === 'videoFine' && activeJob(job) ? job.stageModel : '')
  const comparison = useMemo(() => source && compareSource &&
    <EnhancePreview key={source} before={compareSource} after={source} image={media === 'image'} frameRate={previewFrameRate} />,
    [source, compareSource, media, previewFrameRate])
  return <section className="card preview-card media-preview" aria-label="预览">
    {(multipleLayers || toggleOriginal || matteEngine) && <div className="card-heading">
      <LayerSelect label="预览结果图层" job={job} value={result?.layerId} onChange={setLayer} />
      {toggleOriginal && <IconButton icon="split" label="对比原画面" aria-pressed={compare}
        onClick={() => setCompare(!compare)} />}
      {matteEngine && <span data-tip={result?.matteFallback}>
        {matteEngine}{result?.matteFallback && ' · 兼容回退'}
      </span>}
    </div>}
    {result?.issue && <Notice>{result.issue.message}</Notice>}
    {job.kind === 'enhance' && result?.transitionFallback && <Notice>{result.transitionFallback}</Notice>}
    {job.kind === 'enhance' && result?.interpolationFallback && <Notice>{result.interpolationFallback}</Notice>}
    {comparison || (source ? (media === 'image' ? <div className="module-preview"><img alt={original ? '原始画面' : '处理结果'} src={source} /></div>
      : media === 'audio' ? <div className="module-detail"><audio key={source} controls src={source} /></div>
        : <video key={source} src={source} controls preload="metadata" playsInline />)
      : <div className="preview-empty"><div className="preview-progress">
        <p><JobStatus job={job} /></p>
        {activeJob(job) && <Progress job={job} />}
      </div></div>)}
    {job.kind === 'enhance' && media === 'image' && artifact?.mediaType === 'video' &&
      <details className="media-result-preview"><summary>播放完整成品</summary>
        <video key={artifact.path} controls playsInline preload="none" src={adapter.assetUrl(artifact.path)} />
      </details>}
    {children}
  </section>
}

export function Processing({ page, ...props }: ProcessingProps & { page: 'enhance' | 'audio' | 'matte' | 'subtitles' | 'export' }) {
  const Panel = { subtitles: Subtitles, export: QuickExportPanel, audio: AudioHub, matte: MattePanel, enhance: EnhancePanel }[page]
  return <Panel {...props} />
}

function useDelivery(props: ProcessingProps, ready: boolean, allowReplace: boolean, audio = false) {
  const { autoApplyVisual, changeAutoApplyVisual, selection } = props
  const [replacement, setReplacement] = useState(false)
  const auto = audio || autoApplyVisual
  const canReplace = auto && allowReplace && !selection?.detached && !!selection?.layers.length && selection.layers.every(layer => layer.canReplace)
  const replace = canReplace && replacement
  return {
    delivery: !auto ? undefined : replace ? 'replace' as const : 'overlay' as const,
    replaceToggle: canReplace && <ToggleButton pressed={replacement} disabled={!ready} onPressedChange={setReplacement}>替换来源图层素材</ToggleButton>,
    autoToggle: !audio && <ToggleButton aria-label="完成后自动导入 AE" data-tip="完成后自动导入 AE"
      pressed={autoApplyVisual} disabled={!ready} onPressedChange={changeAutoApplyVisual}>自动导入 AE</ToggleButton>,
  }
}

function outputRows(job?: Job) {
  if (job?.state !== 'completed' || job.options.preview || job.options.deduplicate === 'review') return []
  return job.results?.filter(result => result.artifacts?.some(item => item.mediaType !== 'srt')) ?? []
}

function TaskOutput({ task, results, preview, children }: {
  task: ProcessingProps; results: MediaResult[]; preview?: ReactNode; children?: ReactNode
}) {
  const { adapter, job, working, saveFiles, applied, importOutputs, error } = task
  const appliedToMatte = job?.options.retouch
  return <>
    {job && results.length ? <>
      <OutputFiles key={job.id} adapter={adapter} results={results} busy={working} saveFiles={saveFiles}
        appliedLabel={applied?.timeMapped ? '已预合成并开启时间重映射' : applied?.matteReplaced ? '已更新图层' : appliedToMatte ? '仅导入项目栏' : undefined}
        applied={!!applied} auditionEnabled={job.kind !== 'audio'}>
        {children}
        {appliedToMatte && !applied?.matteReplaced && <button type="button" className="primary" disabled={working}
          onClick={() => void importOutputs(job, results, true)}>替换所选抠图层</button>}
        {!applied && <IconButton icon="import"
          label={appliedToMatte ? '仅导入项目栏，保留时间线图层' : job.selection.detached ? '导入结果到 AE' : job.kind === 'audio' ? '添加音轨到来源合成' : '叠加结果到来源合成'}
          disabled={working} onClick={() => void importOutputs(job, results)} />}
      </OutputFiles>
      {preview && <details className="media-result-preview"><summary>处理结果预览</summary>{preview}</details>}
    </> : <>{preview}{applied && <Notice>已写入 AE。</Notice>}</>}
    {applied?.warnings?.map((warning, index) => <Notice key={index}>{warning}</Notice>)}
    {error && <Notice error>{error}</Notice>}
  </>
}

function targetLabel(selection?: Selection | null) {
  return selection?.detached ? '项目面板' : '来源合成'
}

function taskState({ job, working }: ProcessingProps) {
  const pending = job && activeJob(job) ? job : undefined
  const status = <>{pending && <Progress job={pending} />}{job?.error && <Notice error>{job.error.message}</Notice>}</>
  return { pending, locked: working || !!pending, status }
}

function AudioHub(props: ProcessingProps) {
  const [choice, choose] = useState<{ jobId?: string; beats: boolean }>()
  const { job } = props
  const beats = choice && choice.jobId === job?.id ? choice.beats : job?.kind === 'beatMarkers'
  const showJob = job?.kind === (beats ? 'beatMarkers' : 'audio')
  const Panel = beats ? BeatMarkersPanel : AudioPanel
  return <>
    <div className="media-subswitch" role="group" aria-label="音频功能模式">
      <button type="button" aria-pressed={!beats} onClick={() => choose({ jobId: job?.id, beats: false })}>提取 / 分离音轨</button>
      <button type="button" aria-pressed={beats} onClick={() => choose({ jobId: job?.id, beats: true })}>节拍自动打标</button>
    </div>
    <Panel {...props} job={showJob ? job : undefined} applied={showJob ? props.applied : undefined} />
  </>
}

function AudioPanel(props: ProcessingProps) {
  const { capabilities, job, selection, submit } = props
  const [mode, setMode] = useState('extract')
  const [models, choose] = useModelPreferences()
  const separation = useModel(capabilities?.mediaModels?.audioSeparate, models.separationModel)
  const separate = mode === 'separate'
  const need: Need = separate ? ['audioSeparate', '人声与背景分离'] : ['audioExtract', '提取完整音轨']
  const { locked, status } = taskState(props)
  const ready = !locked && !!selection?.layers.length && !!capabilities?.media?.[need[0]]?.available && (!separate || separation.ready)
  const missingAudio = selection?.layers.some(layer => layer.hasAudio === false)
  const { delivery, replaceToggle } = useDelivery(props, ready, !separate && !!selection?.layers.every(layer => layer.hasVideo === false), true)
  const replace = delivery === 'replace'
  const label = replace ? '生成并替换来源音轨' : '生成音轨并导入 AE'
  const results = outputRows(job)
  return <div className="media-stage media-stage-audio">
    <section className="card media-settings">
      <div className="card-heading">
        <h2>输出音轨</h2>
        {job && !results.length && <span><JobStatus job={job} /></span>}
      </div>
      <div className="track-choice" role="group" aria-label="音轨类型">
        {(['extract', 'separate'] as const).map(id => <button type="button" key={id} disabled={locked}
          aria-pressed={mode === id} onClick={() => setMode(id)}>
          <svg viewBox="0 0 128 40" aria-hidden="true">
            {(id === 'extract' ? [20] : [10, 30]).map(y => <g key={y}>
              {Array.from({ length: 31 }, (_, index) => {
                const h = (2 + Math.abs(Math.sin((index + y) * .42) * Math.cos(index * .21)) * 15) * (y === 20 ? 1 : .5)
                return <path key={index} d={'M' + (4 + index * 4) + ' ' + (y - h) + 'v' + h * 2} />
              })}
            </g>)}
          </svg>
          <strong>{id === 'extract' ? '完整音轨' : '人声与背景音'}</strong>
          <small>{id === 'extract' ? '提取原声' : '分离为两轨'}</small>
        </button>)}
      </div>
      {separate && <ModelSelectField label="分离模型" model={separation} disabled={locked}
        onChange={value => choose({ separationModel: value })} />}
      {replaceToggle}
      <Availability caps={capabilities} needs={[need]} />
      {status}
      <div className="media-actions">
        <span className="media-action-status">{missingAudio ? '需要含音轨的图层' : targetLabel(job?.selection ?? selection)}</span>
        <TaskActions {...props} />
        <IconButton icon={replace ? 'replace' : 'import'} label={label} className="primary" disabled={!ready || missingAudio}
          onClick={() => void submit('audio', { mode, ...(separate && separation.id !== 'auto' ? { separationModel: separation.id } : {}) }, { delivery })}>
          {label}
        </IconButton>
      </div>
    </section>
    <TaskOutput task={props} results={results} />
  </div>
}

function useAudioSource({ jobs, selection }: ProcessingProps, locked: boolean, background = false) {
  const [id, select] = useState('')
  const { audio, options } = useMemo(() => {
    const audio = jobs.filter(item => item.kind === 'audio' && item.state === 'completed' &&
      (!background || (item.options.mode === 'separate' && item.selection.project.sessionId === selection?.project.sessionId &&
        item.selection.composition?.id === selection?.composition?.id)) &&
      item.results?.some(row => row.artifacts?.some(file => file.mediaType === 'audio' && (!background || file.role === 'background'))))
    const options: Choice<string>[] = [['', '图层原声']]
    for (const item of audio) options.push([item.id, item.selection.layers.map(layer => layer.name).join('、') + (background ? ' · 分离背景轨' : ' · 音轨')])
    return { audio, options }
  }, [jobs, background, selection?.project.sessionId, selection?.composition?.id])
  const job = id ? audio.find(item => item.id === id) : undefined
  const missing = !job && selection?.layers.some(layer => layer.hasAudio === false)
  const ready = (!background && !!job) || (!!selection?.layers.length && !missing)
  const field = <SelectField label="音源" ariaLabel="音频来源" value={job?.id ?? ''} onChange={select} disabled={locked} options={options} />
  return { job, missing, field, ready }
}

function beatWaveform({ waveform = [], markers = [] }: MediaResult, layer?: Layer) {
  const start = layer?.rangeStart ?? 0
  const duration = Math.max(0.01, (layer?.rangeEnd ?? 1) - start)
  const step = 320 / Math.max(1, waveform.length)
  const width = Math.max(1.4, step - 0.8)
  return <div className="beat-waveform-stage">
    <svg className="beat-waveform-svg" viewBox="0 0 320 72" preserveAspectRatio="none" role="img" aria-label="音频波形与节拍标记">
      {waveform.map((amp, idx) => {
        const height = Math.max(3, amp * 54)
        return <rect key={idx} className="beat-wave-bar" x={idx * step} y={(72 - height) / 2} width={width} height={height} rx="1" />
      })}
      {markers.map(({ time, strength }, idx) => {
        const x = Math.max(0, Math.min(1, (time - start) / duration)) * 320
        return <g key={idx}>
          <line className="beat-needle" x1={x} y1={4} x2={x} y2={68} strokeOpacity={0.45 + strength * 0.55} />
          <polygon className="beat-diamond" points={`${x},2 ${x + 3.2},6 ${x},10 ${x - 3.2},6`} />
        </g>
      })}
    </svg>
  </div>
}

function BeatMarkersPanel(props: ProcessingProps) {
  const { capabilities, selection, job, working, samplingAudio, submit, applyMarkers, applied, error } = props
  const [band, setBand] = useState<'bass' | 'full'>('bass')
  const [sensitivity, setSensitivity] = useState(0.55)
  const [minGap, setMinGap] = useState(0.25)
  const [target, setTarget] = useState<'layer' | 'comp'>('layer')
  const [clearExisting, setClearExisting] = useState(false)
  const [labelPrefix, setLabelPrefix] = useState('拍')
  const [visibleLayer, setVisibleLayer] = useState<number>()

  const { locked, pending, status } = taskState(props)
  const source = useAudioSource(props, locked, true)
  const canDetect = capabilities?.media?.beatMarkers?.available && !locked && source.ready
  const results = job?.state === 'completed' ? job.results?.filter(row => row.markers) ?? [] : []
  const current = results.find(row => row.layerId === visibleLayer) ?? results[0]
  const currentLayer = job?.selection.layers.find(layer => layer.id === current?.layerId)
  const waveform = useMemo(() => current && beatWaveform(current, currentLayer), [current, currentLayer])
  const totalMarkers = results.reduce((sum, row) => sum + (row.markers?.length ?? 0), 0)

  function writeMarkers(beatJob: Job) {
    const prefix = labelPrefix.trim()
    return applyMarkers(beatJob, {
      target, clearExisting, labelPrefix: prefix,
      results: results.map(({ layerId, markers }) => ({
        layerId, markers: (markers ?? []).map(({ time }, idx) => ({ time, comment: prefix ? `${prefix} ${idx + 1}` : '' })),
      })),
    })
  }

  return <div className="media-stage media-stage-beats">
    <section className="card media-settings">
      <div className="card-heading">
        <h2>节拍与鼓点检测</h2>
        {pending && <span><JobStatus job={pending} /></span>}
      </div>
      <div className="media-fields beat-inputs">
        {source.field}
        <SelectField label="检测频段" value={band} onChange={setBand} disabled={locked}
          options={[['bass', '重低音鼓点'], ['full', '全频段瞬态']]} />
      </div>
      <h3 className="media-subhead">打点设置</h3>
      <label className="media-field">
        <span>灵敏度</span>
        <input type="range" min={0.1} max={0.9} step={0.05} value={sensitivity} disabled={locked}
          onChange={event => setSensitivity(Number(event.target.value))} />
        <output className="time">{Math.round(sensitivity * 100)}%</output>
      </label>
      <label className="media-field">
        <span>最小间隔</span>
        <input type="range" min={0.08} max={1.2} step={0.01} value={minGap} disabled={locked}
          onChange={event => setMinGap(Number(event.target.value))} />
        <output className="time">{minGap.toFixed(2)}s</output>
      </label>
      <Availability caps={capabilities} needs={[['beatMarkers', '节拍自动打标']]} />
      {samplingAudio && <Notice>正在 AE 取样音轨…</Notice>}
      {status}
      <div className="media-actions">
        <span className="media-action-status">{source.missing ? '请选择含音轨的图层' : selection?.detached ? '独立音频文件' : '对齐合成帧率'}</span>
        <TaskActions {...props} />
        <IconButton icon="audio" label="分析音频节拍" className="primary" disabled={!canDetect}
          onClick={() => void submit('beatMarkers', { band, sensitivity, minGap, audioJobId: source.job?.id })}>分析节拍</IconButton>
      </div>
    </section>
    {current && job && <section className="card media-files beat-result-card" aria-label="节拍预览与写入">
      <div className="card-heading">
        <h2>节拍预览</h2>
        <div className="beat-pills">
          {current.bpm && <span className="tag time">{Math.round(current.bpm)} BPM</span>}
          <span className="status-tag">{totalMarkers} 个节拍</span>
          {applied && <span className="status-tag running" role="status">已写入 {applied.applied} 个标记</span>}
        </div>
      </div>
      {results.length > 1 && <label className="media-field"><span>查看图层</span>
        <LayerSelect label="查看图层" job={job} results={results} value={current.layerId} onChange={setVisibleLayer} />
      </label>}
      {waveform}
      {!job.selection.detached && <>
        <div className="media-fields">
          <SelectField label="写入位置" value={target} onChange={setTarget} disabled={working}
            options={[['layer', '所选图层标记'], ['comp', '合成时间轴标记']]} />
          <label className="media-field"><span>标记前缀</span>
            <input type="text" maxLength={16} placeholder="留空无字" value={labelPrefix} disabled={working}
              onChange={event => setLabelPrefix(event.target.value)} />
          </label>
        </div>
        <div className="media-actions">
          <ToggleButton pressed={clearExisting} disabled={working} onPressedChange={setClearExisting}>清理区间旧标记</ToggleButton>
          <IconButton icon="keyframe" label="写入 AE 标记" className="primary action-end" disabled={working || !totalMarkers}
            onClick={() => void writeMarkers(job)}>写入 AE 标记</IconButton>
        </div>
      </>}
    </section>}
    {error && <Notice error>{error}</Notice>}
  </div>
}

const exportFormats: { id: QuickExportFormat; name: string; tag: string; detail: string; alpha?: boolean }[] = [
  { id: 'mp4_hq', name: 'MP4 高画质', tag: 'H.264', detail: 'CRF 18 · AAC 192k · 通用直出' },
  { id: 'mp4_light', name: 'MP4 轻量审片', tag: '1080p', detail: '体积小 · 适合微信/发送预览' },
  { id: 'gif', name: '高质量 GIF', tag: '调色板', detail: '两遍调色板 · 循环动图' },
  { id: 'alpha_webm', name: '透明 WebM', tag: 'Alpha', detail: 'VP9 透明通道 · 网页/轻资产', alpha: true },
  { id: 'alpha_mov', name: '透明 ProRes', tag: '4444', detail: 'ProRes 4444 透明无损后期', alpha: true },
]

function QuickExportPanel(props: ProcessingProps) {
  const { adapter, capabilities, selection, job, working, renderingExport, submit, saveFiles, error } = props
  const [format, setFormat] = useState<QuickExportFormat>('mp4_hq')
  const [scope, setScope] = useState<'workArea' | 'layer'>('workArea')
  const [maxWidth, setMaxWidth] = useState(1080)
  const [gifWidth, setGifWidth] = useState(640)
  const [gifFps, setGifFps] = useState(15)

  const { locked, status } = taskState(props)
  const detached = selection?.detached
  const needsSingleLayer = !detached && scope === 'layer' && selection?.layers.length !== 1
  const canRun = !locked && capabilities?.media?.quickExport?.available &&
    (detached ? selection.layers.length : selection?.composition && !needsSingleLayer)
  const artifacts = outputRows(job)
  const options = format === 'gif' ? { maxWidth: gifWidth, fps: gifFps } : format === 'mp4_light' ? { maxWidth } : {}

  return <div className="media-stage media-stage-export">
    <section className="card media-settings">
      <div className="card-heading">
        <h2>输出格式</h2>
        {selection?.composition && !detached && <span>{selection.composition.name}</span>}
      </div>
      <div className="export-format-grid" role="radiogroup" aria-label="选择导出格式">
        {exportFormats.map(item => <button key={item.id} type="button" className="export-format-card"
          role="radio" aria-checked={format === item.id} disabled={locked}
          onClick={() => setFormat(item.id)}>
          <Icon name={item.id === 'gif' ? 'image' : item.alpha ? 'layers' : 'film'} />
          <span className="export-format-top">
            <strong>{item.name}</strong>
            <span className={'export-format-tag' + (item.alpha ? ' is-alpha' : '')}>{item.tag}</span>
          </span>
          <small>{item.detail}</small>
        </button>)}
      </div>
      {!detached && <div className="media-fields">
        <SelectField label="导出范围" value={scope} onChange={setScope} disabled={locked}
          options={[['workArea', '当前合成工作区'], ['layer', '单个所选图层区间']]} />
      </div>}
      {format === 'mp4_light' && <div className="media-fields">
        <SelectField label="最大宽度（px）" value={maxWidth} onChange={setMaxWidth} disabled={locked}
          options={[[720, '720p'], [1080, '1080p'], [1440, '1440p'], [1920, '1920px']]} />
      </div>}
      {format === 'gif' && <div className="media-fields">
        <SelectField label="动图宽度" value={gifWidth} onChange={setGifWidth} disabled={locked}
          options={[[480, '480px'], [640, '640px'], [800, '800px']]} />
        <SelectField label="帧率" value={gifFps} onChange={setGifFps} disabled={locked}
          options={[[12, '12 fps'], [15, '15 fps'], [24, '24 fps']]} />
      </div>}
      <Availability caps={capabilities} needs={[['quickExport', '快速渲染导出']]} />
      {needsSingleLayer && <Notice>按图层区间导出时，请在 AE 中只选中 1 个图层，或切回「当前合成工作区」。</Notice>}
      {renderingExport && <Notice>正在 AE 渲染中间片，完成后将自动压制成片…</Notice>}
      {status}
      <div className="media-actions">
        <TaskActions {...props} />
        <IconButton icon="export" label="渲染并导出" className="primary" disabled={!canRun}
          onClick={() => void submit('quickExport', { format, scope, ...options })}>渲染并导出</IconButton>
      </div>
    </section>
    {artifacts.length > 0 && <OutputFiles adapter={adapter} results={artifacts} busy={working} saveFiles={saveFiles} />}
    {error && <Notice error>{error}</Notice>}
  </div>
}

type DuplicateMode = 'off' | 'review' | 'remove' | 'repair'
type Kept = Record<number, number[]>
const duplicateModes: Choice<DuplicateMode>[] = [
  ['off', '保留原片'], ['review', '仅检测复核重复帧'], ['remove', '去除重复帧'], ['repair', '修复卡顿'],
]
const rates: Choice<string>[] = [['0', '原帧率'], ['48', '48 fps'], ['50', '50 fps'], ['60', '60 fps'],
  ['90', '90 fps'], ['120', '120 fps'], ['custom', '自定义']]

function FreezeList({ job, kept, change }: { job: Job; kept: Kept; change(value: Kept): void }) {
  const [limit, setLimit] = useState(100)
  const { results = [], selection } = job
  const total = results.reduce((count, row) => count + (row.duplicateRuns?.length ?? 0), 0)
  if (!total) return null
  const multiple = results.length > 1
  const names = new Map(selection.layers.map(layer => [layer.id, layer.name]))
  const buttons: ReactNode[] = []
  for (const { layerId, duplicateRuns } of results) {
    if (buttons.length === limit) break
    const layer = multiple ? (names.get(layerId) || '图层 ' + layerId) + ' · ' : ''
    const selected = new Set(kept[layerId])
    for (const { start, end } of duplicateRuns ?? []) {
      if (buttons.length === limit) break
      const times = timecode(start, selection) + ' – ' + timecode(end, selection)
      buttons.push(<ToggleButton key={layerId + ':' + start} aria-label={'保留定格 ' + layer + times}
        pressed={selected.has(start)} onPressedChange={pressed => {
          if (pressed) selected.add(start)
          else selected.delete(start)
          change({ ...kept, [layerId]: [...selected] })
        }}>
        {multiple && <span className="freeze-layer">{layer}</span>}
        <span className="time">{times}</span>
      </ToggleButton>)
    }
  }
  return <div className="media-freezes">
    <h3>保留有意定格{total > limit ? `（共 ${total} 处）` : ''}</h3>
    {buttons}
    {total > limit && <button type="button" className="btn-secondary" onClick={() => setLimit(limit + 100)}>
      显示更多（剩余 {total - limit} 处）
    </button>}
  </div>
}

function EnhancePanel(props: ProcessingProps) {
  const { selection, job, capabilities, adapter, working, submit } = props
  const [videoDuplicates, setDuplicateMode] = useState<DuplicateMode>('remove')
  const [standby, setStandby] = useState(false)
  const [hiddenJob, setHiddenJob] = useState<string>()
  const monitor = useRef<HTMLElement>(null)
  const [rateChoice, setRateChoice] = useState('0')
  const [customRate, setCustomRate] = useState('')
  const [videoScale, setVideoScale] = useState(0)
  const [imageScale, setImageScale] = useState(2)
  const still = selection?.layers.some(layer => layer.isStill)
  const duplicateMode = still ? 'off' : videoDuplicates
  const reviewOnly = duplicateMode === 'review'
  const scale = still ? imageScale : videoScale
  const frameRate = still ? 0 : Number(rateChoice === 'custom' ? customRate : rateChoice)
  const invalidRate = !still && rateChoice === 'custom' && (!Number.isFinite(frameRate) || frameRate < 1 || frameRate > 999)
  const [model, setModel] = useState<'general' | 'anime'>('general')
  const [mute, setMute] = useState(false)
  const [review, setReview] = useState<{ source: Selection; kept: Kept }>()
  const [models, choose] = useModelPreferences()
  const catalog = capabilities?.mediaModels
  const media = capabilities?.media
  const interpolation = useModel(catalog?.interpolation, models.interpolationModel)
  const upscale = useModel(catalog?.upscale, models.upscaleModel, scale)
  const interpolationKey = model === 'anime' && media?.interpolationAnime ? 'interpolationAnime' : 'interpolation'
  const profile = model === 'anime' ? 'upscaleAnime' : 'upscaleGeneral'
  const upscaleKey = scale === 2 && media?.[profile + '2x'] ? profile + '2x' : profile
  const needs: Need[] = [['enhancement', '视频增强']]
  if (duplicateMode !== 'off') needs.push(['deduplicate', '去除重复帧'])
  if (duplicateMode === 'repair') {
    const engine = interpolation.id === 'auto' ? (model === 'anime' ? 'pg104' : 'rife426') : interpolation.id
    if (!frameRate || !['pg104', 'rife426'].includes(engine) || !media?.[engine]?.available) needs.push(['repair', '修复卡顿'])
  }
  if (!reviewOnly && frameRate && interpolation.id === 'auto') needs.push([interpolationKey, '提高帧率'])
  if (!reviewOnly && scale && upscale.id === 'auto') needs.push([upscaleKey, '超分辨率'])
  const pending = job && activeJob(job)
  const locked = working || !!pending
  const ready = !locked && !!selection?.layers.length && needs.every(([id]) => media?.[id]?.available) &&
    (reviewOnly || ((!frameRate || interpolation.ready) && (!scale || upscale.ready)))
  const invalidVideo = selection?.layers.some(layer => layer.hasVideo === false)
  const enabled = ready && !invalidVideo && (reviewOnly || (!invalidRate && (duplicateMode !== 'off' || frameRate > 0 || scale > 0)))
  const allowReplace = !scale && !reviewOnly && duplicateMode !== 'remove' && (!mute || !!selection?.layers.every(layer => layer.hasAudio === false))
  const { delivery, autoToggle, replaceToggle } = useDelivery(props, ready, allowReplace)
  const label = reviewOnly ? '检测并复核重复帧' : delivery === 'replace' ? '生成并替换图层素材' : delivery ? '生成并添加到 AE' : '生成结果文件'
  const results = outputRows(job)
  const reuse = job?.state === 'completed' && (job.options.preview || job.options.deduplicate === 'review') &&
    sameSources(selection, job.selection) ? job : undefined
  const kept = reuse && review && sameSources(review.source, reuse.selection) ? review.kept : {}
  const showFrame = pending && job.id !== hiddenJob && job.options.deduplicate !== 'review'
  const layer = selection?.layers[0]
  useEffect(() => {
    if (!pending) return
    setStandby(false)
    monitor.current?.scrollIntoView({ block: 'nearest' })
  }, [pending, job?.id])

  function run(preview: boolean) {
    const options = reviewOnly ? { deduplicate: 'review', model, preview, keepByLayer: {} } : {
      deduplicate: duplicateMode, fps: frameRate || undefined, scale: scale || undefined, model, mute: !still && mute,
      preview, keepByLayer: duplicateMode === 'off' ? {} : kept,
      ...(frameRate && interpolation.id !== 'auto' ? { interpolationModel: interpolation.id } : {}),
      ...(scale && upscale.id !== 'auto' ? { upscaleModel: upscale.id } : {}),
    }
    if (!reuse) setReview(undefined)
    return submit('enhance', options, { job: reuse, delivery: preview || reviewOnly ? undefined : delivery })
  }

  return <div className="media-stage media-stage-enhance">
    {pending ?
      <section ref={monitor} className="card preview-card media-preview enhance-live" aria-label="增强预览">
        <div className="card-heading">
          <h2>实时进度</h2>
          {job.options.deduplicate !== 'review' &&
            <button type="button" className="live-view-toggle" aria-expanded={!!showFrame}
              onClick={() => setHiddenJob(showFrame ? job.id : undefined)}>
              <Icon name={showFrame ? 'up' : 'eye'} />{showFrame ? '收起画面' : '查看实时进度'}
            </button>}
        </div>
        <div className="enhance-status">
          <div><JobStatus job={job} />{job.stageModel && <span> · {job.stageModel}</span>}</div>
          <TaskActions {...props} />
        </div>
        <Progress job={job} />
        {showFrame && <LiveEnhancement key={job.id} adapter={adapter} job={job} />}
      </section>
      : job?.state === 'completed' ? <Preview adapter={adapter} job={job}>
        {reuse && duplicateMode !== 'off' && <FreezeList key={job.id} job={job} kept={kept}
          change={kept => setReview({ source: job.selection, kept })} />}
      </Preview> : null}
    <section className="card media-settings">
      <div className="card-heading">
        <h2>{still ? '图片处理' : '画面处理'}</h2>
        {!still && selection?.composition && !selection.detached &&
          <span>合成 {Number((1 / selection.composition.frameDuration).toFixed(2))} fps</span>}
      </div>
      {!still && <SelectField label="重复帧处理" value={duplicateMode} disabled={locked} options={duplicateModes}
        onChange={next => { setDuplicateMode(next); if (next === 'off') setReview(undefined) }} />}
      {(duplicateMode !== 'off' || (scale > 0 && upscale.id === 'auto') || (frameRate > 0 && interpolation.id === 'auto')) &&
        <div className="media-type-row"><span>素材类型</span><div className="media-choice" role="group" aria-label="素材类型">
          <button type="button" disabled={locked} aria-pressed={model === 'general'} onClick={() => setModel('general')}><Icon name="film" />通用</button>
          <button type="button" disabled={locked} aria-pressed={model === 'anime'} onClick={() => setModel('anime')}><Icon name="spark" />动漫</button>
        </div></div>}
      {still && selection?.layers.some(layer => !layer.isStill) && <Notice>图片和视频一起处理时仅支持超分辨率。</Notice>}
      {!reviewOnly && <div className="enhance-output">
        <h3 className="media-subhead">输出设置</h3>
        {!still && <SelectField label="提高帧率" value={rateChoice} disabled={locked} options={rates} onChange={setRateChoice} />}
        {!still && rateChoice === 'custom' && <label className="media-field">
          <span>目标 fps</span>
          <input type="number" min={1} max={999} step="any" placeholder="1–999" required disabled={locked}
            value={customRate} aria-invalid={invalidRate} onChange={event => setCustomRate(event.target.value)} />
        </label>}
        <SelectField label="超分辨率" value={scale} disabled={locked} onChange={still ? setImageScale : setVideoScale}
          options={still ? [[2, '放大 2 倍'], [4, '放大 4 倍']] : [[0, '原分辨率'], [2, '放大 2 倍'], [4, '放大 4 倍']]} />
      </div>}
      {!reviewOnly && invalidRate && customRate && <Notice error>请输入 1 到 999 之间、比源素材更高的帧率。</Notice>}
      {!reviewOnly && frameRate > 0 && <ModelSelectField label="插帧模型" model={interpolation} disabled={locked}
        onChange={value => choose({ interpolationModel: value })} />}
      {!reviewOnly && scale > 0 && <ModelSelectField label="超分模型" model={upscale} disabled={locked}
        onChange={value => choose({ upscaleModel: value })} />}
      {!pending && !catalog?.interpolation && !catalog?.upscale && <span>
        {[scale && modelName(media?.[upscaleKey]), frameRate && modelName(media?.[interpolationKey])].filter(Boolean).join(' → ')}
      </span>}
      {!reviewOnly && <div className="media-switches">
        {!still && <ToggleButton disabled={locked} pressed={mute} onPressedChange={setMute}>生成静音结果</ToggleButton>}
        {autoToggle}
        {replaceToggle}
      </div>}
      <Availability caps={capabilities} needs={needs} />
      {job?.error && <Notice error>{job.error.message}</Notice>}
      <div className="media-actions">
        {invalidVideo && <span className="media-action-status">需要含视频画面的图层</span>}
        {!pending && <TaskActions {...props} />}
        {!pending && still && <IconButton icon="split" label="处理预览" disabled={!enabled} onClick={() => void run(true)}>
          {job?.state === 'completed' ? '重新预览' : '超分对比'}
        </IconButton>}
        {!pending && !still && !reviewOnly && <button type="button" className="icon-button live-view-toggle"
          disabled={!layer || invalidVideo} aria-expanded={standby} onClick={() => setStandby(open => !open)}>
          <Icon name={standby ? 'up' : 'eye'} />{standby ? '收起进度' : '查看实时进度'}
        </button>}
        {!pending && <IconButton icon="play" label={label} className="primary" disabled={!enabled} onClick={() => void run(false)}>{label}</IconButton>}
      </div>
      {standby && !pending && !still && !reviewOnly && layer && <div className="enhance-frame-info is-waiting" role="status">
        <span>等待开始增强</span>
        {selection?.layers.length === 1 && <strong>{timecode(layer.rangeStart, selection)} – {timecode(layer.rangeEnd, selection)}</strong>}
      </div>}
    </section>
    <TaskOutput task={props} results={results} />
  </div>
}

function matteEngines(media: Capabilities['media'] | undefined, image: boolean, manual: boolean) {
  const video = media?.matteVideoFine
  const lite = media?.birefnet?.available ?? (media?.matteSubject?.provider !== 'BiRefNet-HR' && media?.matteSubject?.available)
  const hr = media?.birefnetHr?.available
  const mam2 = media?.mam2?.available
  const matanyone = media?.matanyone?.available ?? (video?.available && video.provider === 'MatAnyone')
  return [
    { id: 'matanyone', label: 'MatAnyone', available: matanyone && (manual ? mam2 : hr || lite) },
    { id: 'mam2', label: 'MAM2', available: mam2 && (manual || lite) },
    ...(image && !manual ? [
      { id: 'birefnetHr', label: 'BiRefNet-HR', available: hr },
      { id: 'birefnet', label: 'BiRefNet', available: lite },
      { id: 'modnet', label: 'MODNet', available: media?.modnet?.available ?? media?.mattePerson?.available },
    ] : []),
  ]
}

const edgeOptions: Choice<number>[] = [-3, -2, -1, -0.5, 0, 0.5, 1, 2, 3].map(px =>
  [px, px === 0 ? '原边' : (px > 0 ? '+' : '') + px + 'px'])
const featherOptions: Choice<number>[] = [0, 0.5, 1, 2, 3, 5].map(px => [px, px + 'px'])

type MaskFrame = FrameMask & { frameIndex: number }
function mattePrompt(frames: MaskFrame[]): MattePrompt {
  const [first] = frames
  if (frames.length === 1 && !first.frameIndex && !first.box && first.points.length === 1 && first.points[0].label === 1) {
    const { x, y } = first.points[0]
    return { x, y }
  }
  const prompts = frames.map(({ frameIndex, box, points }) => ({
    ...(frameIndex ? { frameIndex } : {}), ...(box ? { box } : {}), ...(points.length ? { points } : {}),
  }))
  return prompts.length === 1 ? prompts[0] : { frames: prompts }
}

function MattePanel(props: ProcessingProps) {
  const { adapter, capabilities, job, jobs, working, submit } = props
  const retouch = useMatteRetouch(jobs, job, props.selection)
  const { base, ref, ranges, matteTarget } = retouch
  const selection = base ? { ...base.job.selection, layers: [base.layer] } : props.selection
  const [method, setMethod] = useState<'auto' | 'person' | 'manual'>('auto')
  const [useTracking, setUseTracking] = useState(false)
  const [maskTool, setMaskTool] = useState<MaskTool>('include')
  const [failedSeedId, setFailedSeedId] = useState<string>()
  const [maskSelection, setMaskSelection] = useState<{
    sourceKey: string
    frozen?: boolean
    frames: Record<number, FrameMask>
    history: Record<number, { undo: FrameMask[]; redo: FrameMask[] }>
    limit?: { seedId: string; message: string }
  }>()
  const [decontaminate, setDecontaminate] = useState(true)
  const [edgeShift, setEdgeShift] = useState(0)
  const [feather, setFeather] = useState(0)
  const media = capabilities?.media
  const [matteChoice, chooseMatte] = useState({ scope: '', model: 'auto' })
  const firstLayer = selection?.layers[0]
  const single = selection?.layers.length === 1
  const imageInput = !!selection?.layers.length && selection.layers.every(layer => layer.hasVideo !== false && layer.isStill)
  const videoInput = single && firstLayer?.hasVideo !== false && firstLayer?.isStill !== true
  const manualKey = imageInput ? 'matteSubjectManual' : 'matteVideoFineManual'
  const manualReady = single && (imageInput || videoInput) && !!media?.mam2?.available && media[manualKey]?.available !== false
  const trackReady = videoInput && !!media?.matteTrack?.available
  const autoReady = imageInput ? media?.matteSubject?.available : videoInput && media?.matteVideoFine?.available
  const personReady = !!selection?.layers.length && selection.layers.every(layer => layer.hasVideo !== false) && media?.mattePerson?.available
  const modes = [
    { id: 'auto', title: '自动识别', icon: 'spark', available: autoReady },
    { id: 'person', title: '快速人像', icon: 'user', available: personReady },
    { id: 'manual', title: '手选主体', icon: 'target', available: manualReady || trackReady },
  ] as const
  const choices = modes.filter(item => item.available)
  const active = choices.find(item => item.id === method) ?? choices[0]
  const wantsManualRegion = !retouch.paint && active?.id === 'manual'
  const tracking = wantsManualRegion && trackReady && (useTracking || !manualReady)
  const sourceMode: MatteMode = tracking ? 'track' : active?.id === 'person' ? 'person' : imageInput ? 'subject' : 'videoFine'
  const fineMatte = sourceMode === 'videoFine'
  const subjectMatte = sourceMode === 'subject'
  const videoMatte = tracking || fineMatte

  function selectSequence(item?: typeof base, local = false) {
    if (item?.id === base?.id && local === retouch.paint) return
    retouch.select(item, local)
    const mode = item?.job.options.mode
    setMethod(mode === 'track' || item?.job.options.prompt ? 'manual' : mode === 'person' ? 'person' : 'auto')
    setUseTracking(mode === 'track')
    setMaskSelection(undefined)
  }

  const matteScope = sourceMode + (wantsManualRegion ? '-manual' : '-auto')
  const engines = fineMatte || subjectMatte
    ? matteEngines(media, subjectMatte, wantsManualRegion).filter(item => item.available) : []
  const selected = matteChoice.scope === matteScope && engines.find(item => item.id === matteChoice.model)
  const matteModel = selected ? selected.id : 'auto'
  const engineOptions = matteModel !== 'auto' ? { matteModel } : {}
  const reference = wantsManualRegion && single ? jobs.find(item => item.kind === 'matte' && item.options.pickFrame === true &&
    item.options.mode !== 'paint' &&
    item.options.retouch?.jobId === ref?.jobId && item.options.retouch?.layerId === ref?.layerId &&
    item.state === 'completed' && sameSources(selection, item.selection)) : undefined
  const seedResult = reference?.results?.[0]
  const seedSource = seedResult?.previewUrl || (seedResult?.previewPath && adapter.assetUrl(seedResult.previewPath))
  const seedFrameIndex = seedResult?.frameIndex ?? 0
  const seedTotalFrames = seedResult?.totalFrames ?? 1
  const seed = reference?.id && reference.id !== failedSeedId && seedSource &&
    Number.isSafeInteger(seedFrameIndex) && Number.isSafeInteger(seedTotalFrames) &&
    seedFrameIndex >= 0 && seedFrameIndex < seedTotalFrames ? reference : undefined
  const matteSourceKey = seed && selection && firstLayer ? JSON.stringify([
    ref?.jobId,
    selection.project.sessionId, selection.composition?.id, selection.composition?.frameDuration, selection.range,
    firstLayer.id, firstLayer.sourceId, firstLayer.sourcePath, firstLayer.rangeStart, firstLayer.rangeEnd, firstLayer.sourceIn, firstLayer.sourceOut,
    seed.inputs?.map(input => [input.layerId, input.path]),
    seedResult?.sourceStamp ? [seedResult.sourceStamp.size, seedResult.sourceStamp.mtimeMs] : null,
  ]) : ''
  const activeSelection = seed && maskSelection?.sourceKey === matteSourceKey ? maskSelection : undefined
  const activeFrameMap = activeSelection?.frames ?? {}
  const activeMask = activeFrameMap[seedFrameIndex]
  const history = activeSelection?.history[seedFrameIndex]
  const isFrozen = !!activeSelection?.frozen
  const locked = working || Boolean(job && activeJob(job))
  const paint = useLocalPaint(adapter, jobs, retouch, locked, (item, frameIndex) =>
    void submit('matte', { mode: 'paint', preview: true, pickFrame: true, frameIndex, retouch: ref }, { job: item.job }))
  const live = useLiveMask(adapter, activeMask ? seed?.id : undefined, sourceMode, activeMask)

  // 只存非空帧。整数键天然按帧号升序枚举。
  const frames = Object.entries(activeFrameMap).map(([index, mask]) => ({ ...mask, frameIndex: Number(index) }))
  const foreground = frames.filter(frame => frame.box || frame.points.some(point => point.label === 1))
  const hasForegroundSelection = foreground.length > 0
  const repairHint = paint ? paint.link.view.annotated.length ? '' : '请在旧结果上修补' :
    !base ? '' : !ranges.length ? '请输入重抠帧号' : !wantsManualRegion ? ''
    : frames.some(frame => !ranges.some(range => contains(range, frame.frameIndex))) ? '请清除范围外的标注或调整帧号'
    : ranges.some(range => !foreground.some(frame => contains(range, frame.frameIndex))) ? '每个区间需标注一次主体' : ''
  const needs: Need[] = []
  if (!paint && active) {
    if (tracking) needs.push(['matteTrack', '视频主体跟踪'])
    else if (wantsManualRegion) needs.push([media?.[manualKey] ? manualKey : 'mam2', '手动选区'])
    else if (!selected) needs.push(fineMatte ? ['matteVideoFine', '视频精细抠图']
      : subjectMatte ? ['matteSubject', '图片主体'] : ['mattePerson', '人物'])
  }
  const ready = !locked && (!!paint || (!!active && needs.every(([key]) => media?.[key]?.available)))
  const invalidVideo = selection?.layers.some(layer => layer.hasVideo === false ||
    (subjectMatte && layer.isStill === false) || (videoMatte && layer.isStill === true))
  const canReadFrame = ready && !invalidVideo && single
  const enabled = paint ? paint.enabled : ready && !repairHint && !invalidVideo &&
    (!wantsManualRegion || (!!seed && hasForegroundSelection))
  const { autoToggle, replaceToggle, delivery } = useDelivery(props, ready,
    !base && (!videoMatte || !!selection?.layers.every(layer => !layer.hasAudio)))
  const visualDelivery = delivery && matteTarget ? 'replaceMatte' : delivery
  const label = base ? (paint ? '修补' : '重抠') + (visualDelivery === 'replaceMatte' ? '并更新图层' : delivery ? '并导入项目' : '并生成新序列')
    : delivery === 'replace' ? '生成并替换图层素材' : delivery ? '生成并添加到 AE' : '生成结果文件'

  function updateMask(action: 'undo' | 'redo' | ((prev: FrameMask) => FrameMask)) {
    if (!seed) return
    setMaskSelection(prev => {
      const saved = prev?.sourceKey === matteSourceKey ? prev : undefined
      const frames = { ...saved?.frames }
      const history = { ...saved?.history }
      const stack = history[seedFrameIndex] ?? { undo: [], redo: [] }
      const base = frames[seedFrameIndex] ?? { points: [] }
      const next = typeof action === 'function' ? action(base) : stack[action][stack[action].length - 1]
      if (!next) return prev
      const state = { sourceKey: matteSourceKey, frames, history }
      if (!frames[seedFrameIndex] && Object.keys(frames).length >= 16) {
        return { ...state, limit: { seedId: seed.id, message: '最多可标注 16 个参考帧，请先清除不再需要的帧标注。' } }
      }
      if (next.points.length > 32) {
        return { ...state, limit: { seedId: seed.id, message: '当前帧最多添加 32 个标注点，请先撤销或清空后再标。' } }
      }
      history[seedFrameIndex] = {
        undo: action === 'undo' ? stack.undo.slice(0, -1) : [...stack.undo.slice(-49), base],
        redo: action === 'undo' ? [...stack.redo, base] : action === 'redo' ? stack.redo.slice(0, -1) : [],
      }
      if (!next.box && !next.points.length) delete frames[seedFrameIndex]
      else frames[seedFrameIndex] = next
      return state
    })
  }

  // 纯色、预合成等图层取帧会启动 AE 渲染队列，只在用户主动读取或切帧时提交。
  function pickReference(frameIndex?: number) {
    if (base) frameIndex ??= ranges[0]?.[0] ?? 0
    const reuseSeed = frameIndex !== undefined && seed ? seed : undefined
    return submit('matte', {
      mode: sourceMode,
      preview: true,
      pickFrame: true,
      ...(ref ? { retouch: ref } : {}),
      ...engineOptions,
      ...(frameIndex !== undefined ? { frameIndex } : {}),
      ...(reuseSeed ? { seedId: reuseSeed.id } : {}),
    }, reuseSeed ? { job: reuseSeed } : base ? { job: base.job } : {})
  }

  const brush: BrushLink = {
    view: {
      title: seed ? (seedTotalFrames > 1 ? '已标 ' + frames.length + ' 帧' : '参考图')
            : reference ? '参考帧已失效，请重新读取。' : locked ? '正在读取参考帧…'
            : base ? '原素材第 ' + ((ranges[0]?.[0] ?? 0) + 1) + ' 帧' : canReadFrame && firstLayer?.mediaMode === 'render'
              ? subjectMatte && firstLayer.isStill ? '读取时 AE 将渲染一帧' : '读取时 AE 将渲染所选区间'
              : '参考帧',
      seed: seed?.id, src: seedSource, index: seedFrameIndex, total: seedTotalFrames,
      previous: base && seed ? oldFrame(adapter, base, seedFrameIndex) : undefined,
      annotated: frames.map(frame => frame.frameIndex),
      points: activeMask?.points ?? [], box: activeMask?.box, busy: locked, frozen: isFrozen, canRead: canReadFrame,
      canFreeze: hasForegroundSelection, canUndo: !!history?.undo.length, canRedo: !!history?.redo.length,
      overlay: live.overlay, alpha: live.alpha, status: activeMask ? live.status : '点击或划过主体，右键排除', error: live.error,
      limit: activeSelection?.limit?.seedId === seed?.id ? activeSelection?.limit?.message : undefined,
    },
    act(action) {
      if (action.type === 'invalid' && seed) { setFailedSeedId(seed.id); return }
      if (locked) return
      if (action.type === 'pick') {
        const index = action.index
        if (canReadFrame && (index === undefined ? !isFrozen : Number.isInteger(index) && index >= 0 && index < seedTotalFrames)) {
          void pickReference(index)
        }
        return
      }
      if (action.type === 'retry') { live.retry(); return }
      if (action.type === 'freeze' && hasForegroundSelection) {
        setMaskSelection(prev => prev && { ...prev, frozen: !prev.frozen })
        return
      }
      if (!seed || isFrozen) return
      switch (action.type) {
        case 'undo':
        case 'redo': updateMask(action.type); break
        case 'clear': updateMask(() => ({ points: [] })); break
        case 'clearAll': setMaskSelection(undefined); break
        case 'box': updateMask(prev => ({ ...prev, box: action.box })); break
        case 'stroke': updateMask(prev => ({ ...prev, points: [...prev.points, ...action.points] })); break
      }
    },
  }

  function run(preview: boolean) {
    const output: SubmitContext = preview ? {} : {
      delivery: visualDelivery, matteTarget, matteProject: matteTarget ? props.selection?.project : undefined,
    }
    if (paint && base) return submit('matte', paint.options, { job: base.job, ...output })
    const options = {
      mode: sourceMode, preview, ...engineOptions,
      ...(ref ? { retouch: { ...ref, ranges } } : {}),
      ...(decontaminate ? {} : { decontaminate: false }),
      ...(edgeShift ? { edgeShift } : {}), ...(feather ? { feather } : {}),
    }
    if (wantsManualRegion) {
      if (seed && hasForegroundSelection) return submit('matte', { ...options, seedId: seed.id, prompt: mattePrompt(frames) }, { job: seed, ...output })
      return
    }
    const reuse = !preview && !base && job?.state === 'completed' && job.options.preview &&
      !job.options.pickFrame && sameSources(selection, job.selection) ? job : undefined
    const anchor = fineMatte && reuse?.options.mode === 'videoFine' && !reuse.options.prompt &&
      (reuse.options.matteModel ?? 'auto') === matteModel && matteModel !== 'mam2'
      ? reuse.results?.[0]?.matteSeed?.anchorFrame : undefined
    const lockedAnchor = anchor !== undefined && Number.isSafeInteger(anchor) && anchor >= 0 ? { anchorFrame: anchor } : {}
    return submit('matte', { ...options, ...lockedAnchor }, { job: base?.job ?? reuse, ...output })
  }

  const link = paint?.link ?? (wantsManualRegion ? brush : undefined)
  const showOldFrame = base && !paint && !seed && ranges.length > 0
  const workbench = link || showOldFrame
  const preview = job && !(paint && job.options.pickFrame) && job.id !== reference?.id && <Preview adapter={adapter} job={job} />
  const results = outputRows(job)

  return <div className={'media-stage media-stage-matte' + (workbench ? ' has-matte-workbench' : '')}>
    {workbench && <section className="card preview-card matte-stage-card" aria-label="抠图画布工作区">
      {link && <MaskEditor key={paint ? 'paint' : 'mask'} link={link}>
        {brushSurface(link.view, link.act, maskTool, setMaskTool)}
      </MaskEditor>}
      {showOldFrame && <div className="matte-old-stage">
        <div className="card-heading">
          <h2>旧序列参考 · 第 {ranges[0][0] + 1} 帧</h2>
          <span>待重抠帧号：{retouch.text}</span>
        </div>
        <img className="matte-old-preview" src={oldFrame(adapter, base, ranges[0][0])} alt={'旧结果 · 第 ' + (ranges[0][0] + 1) + ' 帧'} />
      </div>}
    </section>}
    <section className="card media-settings">
      <RetouchFields state={retouch} locked={locked} select={selectSequence} />
      {!paint && active && <>
        <div className="card-heading"><h2>抠图方式</h2>{choices.length === 1 && <span>{active.title}</span>}</div>
        {choices.length > 1 && <div className="matte-methods" role="group" aria-label="抠图方式">
          {choices.map(item => <IconButton key={item.id} icon={item.icon} label={item.title} disabled={locked}
            aria-pressed={active.id === item.id} onClick={() => setMethod(item.id)}>{item.title}</IconButton>)}
        </div>}
      </>}
      {!paint && !active && !!selection?.layers.length && capabilities && !invalidVideo &&
        <Notice>{!single ? '请只选一个图层，或启用支持批量抠图的模型。' :
          media?.[imageInput ? 'matteSubject' : 'matteVideoFine']?.reason || '没有适用于此素材的抠图模型。'}</Notice>}
      {!paint && active && <details className="matte-more">
        <summary><Icon name="sliders" />更多设置<Icon name="down" /></summary>
        <div className="matte-refine-panel">
          {wantsManualRegion && manualReady && trackReady &&
            <SelectField label="跟踪方式" value={tracking ? 'track' : 'videoFine'} disabled={locked}
              options={[['videoFine', '精细抠图'], ['track', '主体跟踪']]} onChange={value => setUseTracking(value === 'track')} />}
          {!!engines.length && <SelectField label="抠图模型" disabled={locked} value={matteModel}
            onChange={model => chooseMatte({ scope: matteScope, model })}
            options={[['auto', '自动选择'], ...engines.map(item => [item.id, item.label] as Choice<string>)]} />}
          <div className="matte-quality-row" role="group" aria-label="边缘与画质优化">
            <button type="button" className="matte-decon-pill" aria-pressed={decontaminate} disabled={locked}
              data-tip="自动净化半透明发丝与边缘的白边/背景溢色光晕（推荐开启）"
              onClick={() => setDecontaminate(prev => !prev)}>
              {decontaminate ? '✓ 去白边' : '去白边'}
            </button>
            <SelectField className="matte-mini-select" label="边缘" ariaLabel="遮罩边缘收缩或扩张" tip="微调遮罩边缘收缩或扩张（负值去残边，正值保细发）"
              value={edgeShift} disabled={locked} onChange={setEdgeShift} options={edgeOptions} />
            <SelectField className="matte-mini-select" label="羽化" ariaLabel="遮罩边缘羽化" tip="对遮罩边缘做轻量高斯羽化"
              value={feather} disabled={locked} onChange={setFeather} options={featherOptions} />
          </div>
          <div className="media-switches">{autoToggle}{replaceToggle}</div>
        </div>
      </details>}
      {paint && <div className="media-switches">{autoToggle}{replaceToggle}</div>}
      <Availability caps={capabilities} needs={needs} />
      {job?.error && <Notice error>{job.error.message}</Notice>}
      <div className="media-actions">
        <span className="media-action-status">{repairHint || (invalidVideo
          ? subjectMatte ? '需要含静态图片的图层' : '需要含视频画面的图层'
          : wantsManualRegion && !seed ? '请先读取参考帧'
          : wantsManualRegion && !hasForegroundSelection ? '请在参考帧框选或点选主体'
          : base ? visualDelivery === 'replaceMatte' ? '保留原序列' : visualDelivery ? '仅入项目栏' : '另存新序列'
          : '')}</span>
        <TaskActions {...props} />
        {!base && <IconButton icon="eye" label="处理预览" disabled={!enabled} onClick={() => void run(true)}>预览</IconButton>}
        <IconButton icon="play" label={label} className="primary" disabled={!enabled} onClick={() => void run(false)}>{label}</IconButton>
      </div>
    </section>
    <TaskOutput task={props} results={results} preview={preview}>
      {!!results.length && retouch.currentOutput && retouch.currentOutput.id !== base?.id &&
        <button type="button" disabled={locked} onClick={() => selectSequence(retouch.currentOutput)}>指定帧重抠</button>}
    </TaskOutput>
  </div>
}

const subtitleLanguages = Object.keys(subtitleLabels) as SubtitleLanguage[]
const translationTargets = subtitleLanguages.filter(locale => locale !== 'original')

function CaptionRow({ cue, index, active, locked, original, updateCue }: {
  cue: Cue; index: number; active: SubtitleLanguage; locked: boolean; original?: string
  updateCue(index: number, change: Partial<Cue>): void
}) {
  return useMemo(() => <div className="media-caption">
    {active === 'original'
      ? <div className="caption-timing time">
        <input aria-label={`字幕 ${index + 1} 开始（秒）`} type="number" min={0} step="0.001" value={cue.start}
          readOnly={locked} onChange={event => updateCue(index, { start: Number(event.target.value) })} />
        <input aria-label={`字幕 ${index + 1} 结束（秒）`} type="number" min={0} step="0.001" value={cue.end}
          readOnly={locked} onChange={event => updateCue(index, { end: Number(event.target.value) })} />
      </div>
      : <span className="caption-timing time" title={cue.start + '–' + cue.end + ' 秒'}>
        {cue.start.toFixed(2)}–{cue.end.toFixed(2)}
      </span>}
    <textarea aria-label={`字幕 ${index + 1} ${subtitleLabels[active]}`} rows={1} value={cue.text} readOnly={locked}
      onChange={event => updateCue(index, { text: event.target.value })} />
    {original && <span className="caption-source">{original}</span>}
  </div>, [cue, index, active, locked, original, updateCue])
}

function Subtitles(props: ProcessingProps) {
  const { adapter, capabilities, job, jobs, selection, working, samplingAudio, submit, saveFiles, writeSubtitleTracks,
    translateCaptions, captionReceipt, drafts, editCues, error } = props
  const [recognition, setRecognition] = useState('')
  const [models, chooseModel] = useModelPreferences()
  const asr = useModel(capabilities?.mediaModels?.transcribe, models.asrModel)
  const [checked, setChecked] = useState<TranslationLanguage[]>(['en'])
  const [language, setLanguage] = useState<SubtitleLanguage>('original')
  const [targetLayer, setTargetLayer] = useState<number>()
  const [exportSource, setExportSource] = useState<Job>()
  const { locked, pending, status } = taskState(props)
  const { job: audioJob, field, missing: missingAudio, ready: audioReady } = useAudioSource(props, locked)
  const transcript = job?.kind === 'subtitleExport' ? exportSource : job
  const results = useMemo(() => captionRows(transcript), [transcript])
  const recognized = transcript?.kind === 'subtitleTranslation'
    ? jobs.find(item => item.id === transcript.options.transcriptionId) : transcript
  const issues = recognized?.results?.filter(result => result.issue) ?? []
  const context = useMemo(() => transcript && captionJob(transcript, results), [transcript, results])
  const current = results.find(result => result.layerId === targetLayer) ?? results[0]
  const currentSource = context?.selection.layers.find(layer => layer.id === current?.layerId)
  const versions = subtitleLanguages.filter(locale =>
    locale === 'original' || results.some(row => row.versions?.some(version => version.language === locale)))
  const active = versions.includes(language) ? language : 'original'
  const track = (row: MediaResult, locale: SubtitleLanguage) => transcript ? captionTrack(transcript, row, locale, drafts) : []
  const tracks = useMemo(() => Object.fromEntries(results.map(row => [row.layerId, track(row, active)])),
    [results, active, transcript, drafts])
  const selectedTrack = current ? tracks[current.layerId] : []
  const invalid = useMemo(() => results.filter(row => !context || !validCaptions(context.selection, row.layerId, tracks[row.layerId])),
    [results, context, tracks])

  function recognize(writeToAE: boolean) {
    setLanguage('original')
    return submit('transcribe', {
      language: recognition || undefined, audioJobId: audioJob?.id,
      ...(asr.id !== 'auto' ? { asrModel: asr.id } : {}),
    },
      { job: audioJob, inputs: audioCaptionInputs(audioJob), delivery: writeToAE ? 'originalCaption' : undefined })
  }

  const updateCue = useEvent((index: number, change: Partial<Cue>) => {
    if (!transcript || !current) return
    editCues(transcript.id, current.layerId, active, selectedTrack.map((cue, i) => i === index ? { ...cue, ...change } : cue))
  })

  const captions = useMemo(() => {
    const original = current && active !== 'original' ? track(current, 'original') : []
    return selectedTrack.map((cue, index) => <CaptionRow key={index} cue={cue} index={index} active={active}
      locked={locked} original={original[index]?.text} updateCue={updateCue} />)
  }, [selectedTrack, current, active, locked, transcript, drafts, updateCue])

  function exportTrack() {
    if (!transcript || !context) return
    setExportSource(transcript)
    return submit('subtitleExport', { language: active === 'original' ? 'source' : active,
      captionsByLayer: tracks }, { job: context })
  }

  const media = capabilities?.media
  const transcribeReady = asr.options.length ? asr.ready : !!media?.transcribe?.available
  const canRecognize = transcribeReady && audioReady
  const inputSelection = audioJob?.selection ?? selection
  const hasRecognition = !canRecognize && !!inputSelection && jobs.some(item => item.kind === 'transcribe' && item.state === 'completed' &&
    (item.options.language ?? 'auto') === (recognition || 'auto') && item.options.audioJobId === audioJob?.id &&
    (item.options.asrModel ?? 'auto') === asr.id &&
    item.results?.some(row => row.captions?.length) && sameSources(inputSelection, item.selection))
  const canTranslate = checked.length > 0 && (canRecognize || hasRecognition) && media?.subtitleTranslation?.available
  const canWrite = results.length > 0 && !invalid.length
  const applied = transcript && captionReceipt(transcript.id)
  const hasDrafts = !!transcript && results.some(row => !!drafts[transcript.id]?.[row.layerId]?.[active] ||
    !!drafts[transcript.id]?.[row.layerId]?.original)
  const savedTracks = applied?.captionTracks ?? []
  const saved = new Map(savedTracks.filter(item => item.locale === active).map(item => [item.layerId, item.cues]))
  const hasUnwrittenTracks = results.some(row => !saved.has(row.layerId))
  const hasCorrections = hasDrafts && results.some(({ layerId }) => {
    const cues = saved.get(layerId)
    return cues?.length !== tracks[layerId].length || tracks[layerId].some(({ start, end, text }, i) =>
      cues[i].start !== start || cues[i].end !== end || cues[i].text !== text)
  })
  const additional = hasCorrections || active === 'original' || !hasUnwrittenTracks ? [] :
    checked.filter(locale => locale !== active && versions.includes(locale))
  const canWriteToAE = canWrite && !!context && additional.every(locale =>
    results.every(row => validCaptions(context.selection, row.layerId, track(row, locale))))
  const output = job?.state === 'completed' && (job.kind === 'subtitleExport' || job.selection.detached)
    ? job.results : undefined
  const translateLabel = inputSelection?.detached ? '翻译字幕' : '翻译并添加到 AE'

  function showVersion(locale: SubtitleLanguage) {
    if (!context || !transcript || context.selection.detached || locked) return
    // 切换可见语言时只读取 AE 已保存的轨道，面板草稿留到主动校对时写入。
    const outputs = captionOutputs(transcript, [locale], locale, {}).map(row => {
      const saved = savedTracks.find(item => item.layerId === row.layerId && item.locale === locale)
      return saved ? { ...saved, visible: true } : row
    })
    if (outputs.length && outputs.every(row => validCaptions(context.selection, row.layerId, row.cues))) {
      void writeSubtitleTracks(context, outputs, false)
    }
  }

  return <div className="media-stage media-stage-subtitles">
    <section className="card media-settings">
      <div className="card-heading"><h2>识别原文</h2></div>
      <div className="media-fields subtitle-inputs">
        {field}
        <SelectField label="原文" ariaLabel="原文语言" value={recognition} disabled={locked} onChange={setRecognition}
          options={[['', '自动识别'], ['zh', '中文'], ['en', '英语'], ['ja', '日语'], ['ko', '韩语']]} />
      </div>
      <ModelSelectField label="识别模型" model={asr} disabled={locked} onChange={value => chooseModel({ asrModel: value })} />
      <div className="subtitle-original">
        {!inputSelection?.detached && <IconButton icon="eye" label="预览原文识别结果"
          disabled={locked || !canRecognize} onClick={() => void recognize(false)}>预览原文</IconButton>}
        <IconButton icon="mic" label={inputSelection?.detached ? '识别字幕' : '识别并添加原文字幕到 AE'}
          disabled={locked || !canRecognize} onClick={() => void recognize(!inputSelection?.detached)}>
          {inputSelection?.detached ? '识别字幕' : '添加原文到 AE'}</IconButton>
      </div>
      <h3 className="media-subhead">翻译语言 <small>{checked.length ? '已选 ' + checked.length + ' 种' : '可多选'}</small></h3>
      <div className="subtitle-targets" role="group" aria-label="翻译语言">
        {translationTargets.map(locale => <ToggleButton key={locale} aria-label={'生成' + subtitleLabels[locale] + '字幕'}
          pressed={checked.includes(locale)} disabled={locked} onPressedChange={pressed => setChecked(previous => pressed
            ? [...previous, locale] : previous.filter(item => item !== locale))}>{subtitleLabels[locale]}</ToggleButton>)}
      </div>
      <Availability caps={capabilities} needs={[
        ...(transcribeReady ? [] : [['transcribe', '语音识别']] as Need[]),
        ['subtitleTranslation', '本地字幕翻译'],
      ]} />
      {samplingAudio && <Notice>正在 AE 取样音轨。</Notice>}
      {pending && <Notice>{jobStatusText(pending)}</Notice>}
      {status}
      {!job?.error && issues.map(row => <Notice key={row.layerId}>
        {recognized?.selection.layers.find(layer => layer.id === row.layerId)?.name} · {row.issue?.message}
      </Notice>)}
      <div className="media-actions">
        {missingAudio && <span className="media-action-status">需要含音轨的图层</span>}
        <TaskActions {...props} />
        <IconButton icon="translate" label={translateLabel} className="primary action-end" disabled={locked || !canTranslate} onClick={() => {
          setLanguage(checked[0])
          void translateCaptions({ recognition, targets: checked, audioJob, transcript, asrModel: asr.id })
        }}>{translateLabel}</IconButton>
      </div>
    </section>
    {!!results.length && <section className="card media-captions">
      <div className="card-heading">
        <h2>字幕结果</h2>
        {transcript && <LayerSelect label="字幕来源图层" job={transcript} results={results} value={current?.layerId} onChange={setTargetLayer} />}
        {versions.length > 1 && <select aria-label="字幕版本" value={active} disabled={locked} onChange={event => {
          const next = event.target.value as SubtitleLanguage
          setLanguage(next)
          showVersion(next)
        }}>
          {versions.map(locale => <option key={locale} value={locale}>{subtitleLabels[locale]}</option>)}
        </select>}
      </div>
      {currentSource && transcript && !transcript.selection.detached &&
        (results.length > 1 || !sameSources(selection, transcript.selection)) &&
        <div className="caption-range time" aria-label="合成中的来源区间">
          {timecode(currentSource.rangeStart, transcript.selection)}–{timecode(currentSource.rangeEnd, transcript.selection)}
        </div>}
      {captions}
      {current && !!selectedTrack.length && invalid.includes(current) &&
        <Notice error>请填写字幕文字，并在来源区间内按顺序设置互不重叠的时间。</Notice>}
      <div className="media-actions">
        <span className="media-action-status" role="status" data-tip={applied && applied.applied > 0 ? '已写入 AE，可一次撤销。' : undefined}>
          {applied ? (applied.applied > 0 ? '已写入 AE' : '该版本已在 AE 启用') : context?.selection.detached ? '独立字幕文件' : '来源合成'}
        </span>
        {(!context?.selection.detached || hasDrafts) && <IconButton icon="export" label="生成 SRT"
          disabled={locked || !canWrite || !media?.subtitleExport?.available}
          onClick={() => void exportTrack()} />}
        {context && transcript && !context.selection.detached &&
          <IconButton icon={hasCorrections ? 'save' : 'import'}
            label={hasCorrections ? '保存字幕校对到 AE' : hasUnwrittenTracks
              ? '添加' + subtitleLabels[active] + '字幕到 AE' : '在 AE 定位' + subtitleLabels[active] + '字幕'}
            disabled={locked || !canWriteToAE}
            onClick={() => {
              if (!hasCorrections && !hasUnwrittenTracks) {
                showVersion(active)
                return
              }
              void writeSubtitleTracks(context, captionOutputs(transcript, [active, ...additional], active, drafts), hasCorrections)
            }} />}
      </div>
    </section>}
    {output && <OutputFiles adapter={adapter} results={output} busy={working} saveFiles={saveFiles} auditionEnabled={false} />}
    {applied?.preview && ['other_comp', 'other_viewer', 'solo_blocks', 'outside_cue'].includes(applied.preview) && <Notice>
      {applied.preview === 'other_comp' && '请打开来源合成，在字幕图层的区间内查看。'}
      {applied.preview === 'other_viewer' && '请在 AE 打开来源合成的「合成」查看器。'}
      {applied.preview === 'solo_blocks' && '有图层开启了独奏，字幕在当前帧被隐藏。'}
      {applied.preview === 'outside_cue' && (applied.nearestCue
        ? `当前播放头不在字幕区间。最近一条在 ${timecode(applied.nearestCue.start, transcript?.selection)}–${timecode(applied.nearestCue.end, transcript?.selection)}。`
        : '请把播放头移到字幕图层的区间内查看。')}
    </Notice>}
    {error && <Notice error>{error}</Notice>}
  </div>
}
