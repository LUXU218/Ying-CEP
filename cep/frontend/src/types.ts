export type Range = 'layer' | 'workArea'

export interface Layer {
  id: number
  index: number
  name: string
  inPoint: number
  outPoint: number
  startTime: number
  stretch: number
  sequenceFrame?: number
  sourceId?: number | null
  sourcePath: string | null
  sourceModified?: number | null
  sourceFileSize?: number | null
  sourceIn: number | null
  sourceOut: number | null
  rangeStart: number
  rangeEnd: number
  eligible: boolean
  reason?: string
  mediaMode?: 'direct' | 'render' | null
  mediaFingerprint?: string
  mediaFingerprintComplete?: boolean
  hasVideo?: boolean
  hasAudio?: boolean
  subtitleSource?: { sourceIn: number; sourceOut: number } | null
  videoRange?: { sourceIn: number; sourceOut: number }
  isStill?: boolean
  canReplace?: boolean
  frameRate?: number
}

export interface EffectSummary {
  name: string
  matchName: string
  layerId: number
  index: number
  refId?: string
  parameters?: { name: string; matchName: string; path: number[] }[]
}

export interface Effect extends EffectSummary {
  refId: string
  parameterPath?: number[]
  parameterMatchName?: string
}

export interface Selection {
  range?: Range
  detached?: boolean
  host: { appId: 'AEFT'; version: string; build: string; pid?: number; created?: string }
  project: { path: string | null; sessionId: string }
  composition: { id: number; name: string; frameDuration: number; displayStartTime: number; duration?: number; width?: number; height?: number } | null
  layers: Layer[]
  effects?: EffectSummary[]
  selectionToken?: string
}

export interface MediaModelOption {
  id: string
  label: string
  tier: 'auto' | 'high' | 'balanced' | 'light' | 'cpu'
  hardware: string
  available: boolean
  scales?: number[]
  reason?: string
  model?: string
}

export interface MediaModelCatalog {
  interpolation?: MediaModelOption[]
  upscale?: MediaModelOption[]
  transcribe?: MediaModelOption[]
  matte?: MediaModelOption[]
  audioSeparate?: MediaModelOption[]
}

export interface Capabilities {
  version: 1
  hostKey?: string
  mode: 'cep' | 'mock'
  localization: boolean
  sceneDetection: boolean
  localizationReason?: string
  sceneDetectionReason?: string
  media?: Record<string, { available: boolean; reason?: string; provider?: string; version?: string }>
  mediaModels?: MediaModelCatalog
  tutorials?: { metadata?: { available: boolean }; notes?: { available: boolean }; discover?: { available: boolean } }
  localizationFeatures?: {
    resolveTerms?: { available: boolean; reason?: string }
    explain?: { available: boolean; reason?: string }
    audit?: { available: boolean; reason?: string }
    coverage?: { available: boolean; reason?: string }
  }
  library?: { renderPresetPreview?: { available: boolean; reason?: string } }
}

export interface LocalizationStatus {
  state: 'stopped' | 'starting' | 'running' | 'stopping' | 'unavailable' | 'error'
  restored?: boolean
  message?: string
  build?: string
  autoTranslation?: string
}

export interface Entry {
  original: string
  translation: string
  kind?: string
}

export interface SceneResult {
  layerId: number
  cuts: number[]
  previewPath?: string
  previewUrl?: string
  previewDuration?: number
  thumbnails?: { time: number; path: string }[]
}

export type JobKind = 'sceneDetection' | 'sceneExport' | 'enhance' | 'matte' | 'audio' | 'transcribe' |
  'subtitleTranslation' | 'subtitleExport' | 'beatMarkers' | 'quickExport'

export type QuickExportFormat = 'mp4_hq' | 'mp4_light' | 'gif' | 'alpha_webm' | 'alpha_mov'

export interface BeatMarker {
  time: number
  strength: number
}

export interface Snippet {
  id: string
  name: string
  code: string
  updatedAt: string
}

export type MatteMode = 'person' | 'subject' | 'track' | 'videoFine'

export interface MattePoint {
  x: number
  y: number
  label: 0 | 1
}

export type MatteBox = [number, number, number, number]

export interface MatteFramePrompt {
  frameIndex?: number
  box?: MatteBox
  points?: MattePoint[]
}

export interface MattePrompt {
  x?: number
  y?: number
  points?: MattePoint[]
  box?: MatteBox
  frameIndex?: number
  frames?: MatteFramePrompt[]
}

export interface Cue {
  start: number
  end: number
  text: string
}

export interface Artifact {
  path: string
  frames?: number
  mediaType: 'video' | 'audio' | 'image' | 'sequence' | 'srt'
  name?: string
  language?: string
  role?: string
  duration?: number
  start?: number
  width?: number
  height?: number
  frameRate?: number
}

export interface MediaResult {
  layerId: number
  upscaleModel?: { provider: string; version?: string; backend?: string }
  interpolationModel?: { provider: string; version?: string; backend?: string }
  interpolationFallback?: string
  transitionModel?: { provider: string; version?: string; backend?: string }
  transitionFallback?: string
  matteModel?: { provider: string; version?: string; backend?: string }
  matteSeed?: { sha256: string; pixels: number; threshold: number; anchorFrame?: number; selectMeta?: string; shots?: string[] }
  matteFallback?: string
  separationModel?: { provider: string; backend: 'CUDA' | 'CPU'; gpu?: string; torch?: string }
  cuts?: number[]
  previewPath?: string
  previewUrl?: string
  previewDuration?: number
  frameRate?: number
  frameIndex?: number
  totalFrames?: number
  sourceStamp?: { size: number; mtimeMs: number }
  originalPreviewPath?: string
  thumbnails?: { time: number; path: string }[]
  duplicateRuns?: { start: number; end: number; frames: number }[]
  removedRuns?: { start: number; end: number; frames: number }[]
  repairedRuns?: { start: number; end: number; frames: number }[]
  artifacts?: Artifact[]
  captions?: Cue[]
  versions?: { language: string; captions: Cue[] }[]
  bpm?: number | null
  waveform?: number[]
  markers?: BeatMarker[]
  issue?: { code: string; message: string }
}

export interface JobInput {
  layerId: number
  path: string
  sourceIn?: number
  sourceOut?: number
}

export interface SourceProbe {
  duration?: number
  videoDuration?: number
  videoStartOffset?: number
  sourceModified?: number
  sourceFileSize?: number
  frameRate?: number
  width?: number
  height?: number
  hasAudio: boolean
  hasVideo: boolean
  isImage: boolean
}

export type JobCursor = { revision: number; instance?: string }
export type JobPage = JobCursor & ({ unchanged: true } | { unchanged?: false; order?: string[]; jobs: Job[] })
export type MatteTarget = { projectSessionId: string; compId: number; layerId: number; sourceId?: number }
export type JobDelivery = { projectSessionId: string; projectPath: string | null } & (
  { mode: 'split' | 'overlay' | 'replace' } |
  { mode: 'replaceMatte'; matteTarget: MatteTarget } |
  { mode: 'captions'; targets: 'original' | import('./subtitles').TranslationLanguage[] } |
  { mode: 'archive'; splitFolder: { folderName: string; sourceAssetId: string } }
)

export interface Job {
  id: string
  createdAt?: string
  delivery?: JobDelivery
  deliveryClaim?: string
  deliveryCompleted?: boolean
  deliveredToAe?: boolean
  matteSequence?: Artifact
  kind: JobKind
  state: 'queued' | 'running' | 'completed' | 'failed' | 'canceled'
  stage?: 'extracting' | 'recognizing' | 'translating' | 'exporting'
    | 'analyzing' | 'deduplicating' | 'preparingFrames' | 'repairing' | 'interpolating'
    | 'upscaling' | 'resizing' | 'encoding' | 'matteSeed' | 'matting'
    | 'extractingAudio' | 'preparingSeparation' | 'separating' | 'aligningAudio'
  stageFrames?: { done: number; total: number }
  enhancementFrame?: { layerId: number; originalPath: string; enhancedPath?: string; frameIndex: number; compositionTime?: number }
  stageModel?: string
  progress: number
  selection: Selection
  options: { threshold?: number; retouch?: { jobId: string; layerId: number; ranges?: [number, number][]; strokeCount?: number }; [name: string]: unknown }
  inputs?: JobInput[]
  error?: { code: string; message: string }
  results?: MediaResult[]
}

export interface StoragePackSummary {
  id: string
  name: string
  available: boolean
  detail: string
}

export type CacheReason = 'legacy' | 'temporary' | 'active' | 'referenced' | 'output' | 'unknown'
export interface StorageEntry { id: string; reason: CacheReason; size: number }
export interface StorageRender extends StorageEntry { folder: string; name: string; modified: number }
export interface StorageInfo {
  breakdown?: {
    temporaryBytes: number
    legacyBytes: number
    retainedBytes: number
    renders: StorageRender[]
    jobs: (StorageEntry & { kind?: JobKind; name?: string; createdAt?: string })[]
    linked: { id: string; label: string; path: string; bytes: number; truncated: boolean }[]
    renderWarning?: string
    jobWarning?: string
  }
  configFile: string
  configExists: boolean
  configValid: boolean
  configError?: string
  paths: {
    dataRoot: string
    modelsRoot: string
    mediaModelsRoot: string
    workspaceRoot: string
    mediaCacheRoot: string
  }
  sources: {
    workspaceRoot: string
    mediaCacheRoot: string
    mediaModelsRoot: string
    modelsRoot: string
  }
  usage: {
    llmModelsBytes: number
    mediaModelsBytes: number
    modelsBytes: number
    mediaJobsBytes: number
    previewsBytes: number
    thumbnailsBytes: number
    rendersBytes?: number
    cacheBytes: number
    workspaceDataBytes: number
    totalBytes: number
    truncated: boolean
  }
  disk: {
    mount: string
    freeBytes: number | null
    totalBytes: number | null
  } | null
  packs: StoragePackSummary[]
  manager: {
    available: boolean
    path?: string
  }
}

export interface StorageClearResult {
  freedBytes: number
  removedFiles: number
  skippedFiles: number
  removedJobs: number
  preservedOutputJobs?: number
  skippedActiveJobs: number
  skippedJobs?: number
  storage: StorageInfo
}

export interface HostSample { seq: number; capturedAt: number }
export interface HostCallOptions {
  /** Short wait for background reads only; a timeout doesn't cancel the AE call. */
  timeoutMs?: number
  publish?: boolean
  /** Called with the actual dispatch stamp, including when this caller joins an older read. */
  onSample?: (sample: HostSample) => void
}
export interface ApiRequestFailure extends Error {
  cause?: unknown
  code?: string
  status?: number
  data?: unknown
  committed?: false | 'partial' | 'unknown'
  outcomeUnknown?: true
  reconnectError?: unknown
}
export type HostCall = <T>(method: string, args?: object, options?: HostCallOptions) => Promise<T>
export interface ApiRequestOptions { retryable?: boolean; timeoutMs?: number }
export type ApiRequest = <T>(path: string, method?: 'GET' | 'POST', body?: object, options?: ApiRequestOptions) => Promise<T>

export interface TutorialAccountProfile {
  name: string
  avatar?: string
}

export interface TutorialAuthState {
  bilibili: boolean
  douyin: boolean
  bilibiliUser?: TutorialAccountProfile | null
  douyinUser?: TutorialAccountProfile | null
  accountKey?: string
  accountEpoch?: number
}

export interface LocalFloatAction {
  action: 'import-timeline' | 'auto-split' | 'open-media-scene' | 'close'
  assetId?: string
  mode?: 'scene' | 'fixed'
  threshold?: number
  seconds?: number
  folderName?: string
}

export type TutorialBrowserEvent =
  | { type: 'ready' }
  | { type: 'state'; url: string; canGoBack: boolean; canGoForward: boolean; mobile?: boolean; zoom?: number }
  | { type: 'metadata'; video: { url: string; title: string; cover: string } | null }
  | { type: 'download'; state: 'preparing' | 'downloading' | 'ready' | 'unavailable'; url: string; path?: string }
  | { type: 'float-closed'; reason?: 'user' | 'command' }
  | { type: 'float-error'; message: string }
  | { type: 'auth-state'; bilibili: boolean; douyin: boolean; bilibiliUser?: TutorialAccountProfile | null; douyinUser?: TutorialAccountProfile | null; accountKey?: string; accountEpoch?: number }
  | ({ type: 'local-action' } & LocalFloatAction)
  | { type: 'error'; message: string }
  | { type: 'focus'; backward: boolean }

export interface TutorialBrowser {
  send(command: string): void
  close(): void
}

export type FloatingPlayerMode = 'video' | 'login' | 'local'

export interface FloatingPlayerSession {
  open(url: string, mode?: FloatingPlayerMode): void
  close(): void
}

export interface FloatingPlayerCallbacks {
  onClose?: () => void
  onError?: (message: string) => void
  onAuthState?: (state: TutorialAuthState) => void
  onLocalAction?: (event: LocalFloatAction) => void
}

export type PanelViewId = 'localization' | 'media' | 'curve' | 'library' | 'tutorials' | 'tools' | 'clock'

export interface UiStateFields {
  appearance: Record<string, unknown> | null
  detachedPages: PanelViewId[]
  clockPrefs: Record<string, unknown> | null
  projectTime: Record<string, unknown> | null
}
export type UiStateField = keyof UiStateFields
export interface WorkspaceUiState extends UiStateFields {
  /** Persisted workspace incarnation. */
  workspaceEpoch: string
  revision: number
  fieldVersions: Record<UiStateField, number>
  fieldCommitTokens: Record<UiStateField, string>
}
export interface WorkspaceUiStatePatch extends Partial<UiStateFields> {
  requestId?: string
  expectedWorkspaceEpoch: string
  clientId?: string
  clientRequestSeq?: number
  appearancePatch?: Record<string, unknown>
  clockPrefsPatch?: Record<string, unknown>
  detachedPagesOps?: { add?: PanelViewId[]; remove?: PanelViewId[] }
  /** Both maps must include every field targeted by the patch. */
  baseVersions: Partial<WorkspaceUiState['fieldVersions']>
  baseCommitTokens: Partial<WorkspaceUiState['fieldCommitTokens']>
}
export interface WorkspaceUiStateReceipt extends Omit<WorkspaceUiState, 'fieldCommitTokens'> {
  /** A replay of a pre-token receipt may not have these historical tokens. */
  fieldCommitTokens?: WorkspaceUiState['fieldCommitTokens']
  appliedFields: UiStateField[]
  rejectedFields: UiStateField[]
  requestId?: string
  /** A replay returns the original snapshot, not necessarily the latest workspace revision. */
  replayed?: true
}

export interface TimerCommandStream {
  /** Scoped to the workspace epoch and the requesting client. */
  commandStreamEpoch: string
  /** null means the stream has exhausted its sequence space. */
  nextExpectedSeq: number | null
  stagedSeqs: number[]
}
export interface TimerAuthority extends TimerCommandStream {
  workspaceEpoch: string
  ownerId: string | null
  epoch: number
  expiresAt: number
  cursor: number
  paused: boolean
  projectTime: UiStateFields['projectTime']
  projectTimeCommitToken: string
  /** Independent IDs of the 64 most recently executed controls, in commit order. */
  controlAck: string[]
  commandId?: string
  /** A staged command must be retried by ID to obtain its execution receipt. */
  status?: 'staged' | 'applied'
  /** A checkpoint triggered rollover; sync this ledger before sending another checkpoint. */
  cursorRotated?: true
}
export type WorkspaceSyncConflict = Error & { status: 409; committed: false } & (
  | { code: 'workspace_epoch_mismatch' | 'receipt_expired'; data: WorkspaceUiState | TimerAuthority }
  | { code: 'timer_lease_stale' | 'timer_command_conflict' | 'timer_command_stream_mismatch' | 'timer_queue_full'; data: TimerAuthority }
)
export type TimerLeaseRequest = { clientId: string; priority?: number } & (
  { resetCommandStream?: false; expectedWorkspaceEpoch?: string } |
  { resetCommandStream: true; expectedWorkspaceEpoch: string; commandStreamEpoch: string }
)
export interface TimerCheckpointRequest {
  expectedWorkspaceEpoch: string
  clientId: string
  epoch: number
  expectedCursor: number
  expectedProjectTimeCommitToken: string
  nextCursor: number
  projectTime: Record<string, unknown>
  paused?: boolean
  /** Correlation only. Checkpoints never acknowledge control commands. */
  commandId?: string
}
/** Reset clears the current session's elapsed time, not its archived project total. */
export type TimerControlRequest = { commandId: string; expectedWorkspaceEpoch: string } &
  ({ clientId: string; clientCommandSeq: number; commandStreamEpoch?: string } |
   { clientId?: string; clientCommandSeq?: undefined; commandStreamEpoch?: undefined }) & (
  { action: 'pause' | 'resume' | 'reset' } | { action: 'removeProject'; projectKey: string }
)

export interface Adapter {
  mode: Capabilities['mode']
  extensionId?: string
  selection(range: Range, includeParameters?: boolean, options?: HostCallOptions): Promise<Selection>
  connect(host: Selection['host']): Promise<Capabilities>
  localization(action?: 'start' | 'stop'): Promise<LocalizationStatus>
  dictionary(query: string): Promise<Entry[]>
  locateEffect(effect: Effect): Promise<{ selected: boolean }>
  jobs(cursor?: JobCursor): Promise<Job[] | JobPage>
  detect(selection: Selection, threshold: number): Promise<Job>
  updateJob(id: string, action: 'cancel' | 'retry'): Promise<Job>
  apply(selection: Selection, results: SceneResult[]): Promise<{ applied: number; segments: number }>
  assetUrl(path: string): string
  startNativeDrag?(path: string): Promise<void>
  openTutorialBrowser?(update: (event: TutorialBrowserEvent) => void): TutorialBrowser | null
  openFloatingPlayer?(url: string, callbacks?: FloatingPlayerCallbacks, mode?: FloatingPlayerMode): FloatingPlayerSession | null
  checkTutorialAuth?(onAuthState: (state: TutorialAuthState) => void): () => void
  summonQuickEffects?(): Promise<void>
  quickOutside?(pressedAt: number): void
  subscribeQuickErrors?(listener: (message: string) => void): () => void
  openPanel?(view: PanelViewId | 'panel'): void
  closePanel?(): void
  request: ApiRequest
  host: HostCall
  openExternal(url: string): void
}
