import type { Cue, Job, JobInput, MediaResult, Selection } from './types'

export const subtitleLabels = { original: '原文', zh: '简体中文', en: '英语', ja: '日语', ko: '韩语' } as const
export type SubtitleLanguage = keyof typeof subtitleLabels
export type TranslationLanguage = Exclude<SubtitleLanguage, 'original'>
export type CaptionDrafts = Record<string, Record<number, Record<string, Cue[]>>>
export type CaptionOutput = { layerId: number; language: string; locale: SubtitleLanguage; cues: Cue[]; visible: boolean }
export type CaptionApplyReceipt = {
  applied: number
  captionTracks?: CaptionOutput[]
  preview?: 'in_cue' | 'outside_cue' | 'other_comp' | 'other_viewer' | 'solo_blocks'
  nearestCue?: { start: number; end: number }
}

export function captionRows(job?: Job) {
  return job?.results?.filter(row => row.captions?.length) ?? []
}

export function captionJob(job: Job, rows: MediaResult[]) {
  const ids = new Set(rows.map(row => row.layerId))
  return {
    ...job,
    selection: { ...job.selection, layers: job.selection.layers.filter(layer => ids.has(layer.id)) },
    inputs: job.inputs?.filter(input => ids.has(input.layerId)),
  }
}

export function captionTrack(job: Job, row: MediaResult, locale: SubtitleLanguage, drafts: CaptionDrafts): Cue[] {
  const edits = drafts[job.id]?.[row.layerId]
  const original = edits?.original ?? row.captions ?? []
  if (locale === 'original') return original
  const translated = edits?.[locale] ?? row.versions?.find(version => version.language === locale)?.captions ?? []
  if (!original.some((cue, i) => cue.start !== translated[i]?.start || cue.end !== translated[i]?.end)) return translated
  return translated.map((cue, index) => {
    const timing = original[index]
    return !timing ? cue
      : { ...cue, start: timing.start, end: timing.end }
  })
}

export function validCaptions(selection: Selection, layerId: number, cues: Cue[]) {
  const layer = selection.layers.find(item => item.id === layerId)
  return !!layer && cues.length > 0 && cues.every((cue, index) => Number.isFinite(cue.start) &&
    Number.isFinite(cue.end) && cue.end > cue.start && cue.start >= 0 && cue.end <= layer.rangeEnd - layer.rangeStart + 0.001 &&
    !!cue.text.trim() && (index === 0 || cue.start >= cues[index - 1].end))
}

export function captionOutputs(job: Job, locales: SubtitleLanguage[], visible: SubtitleLanguage, drafts: CaptionDrafts) {
  return captionRows(job).flatMap(row => locales.map(locale => ({
    layerId: row.layerId, language: subtitleLabels[locale], locale,
    cues: captionTrack(job, row, locale, drafts), visible: locale === visible,
  })))
}

export function sameSources(a: Selection | null, b?: Selection) {
  if (!a || !b || a.project.sessionId !== b.project.sessionId || a.range !== b.range ||
      a.composition?.id !== b.composition?.id || a.composition?.frameDuration !== b.composition?.frameDuration ||
      a.layers.length !== b.layers.length) return false
  const sources = new Map(b.layers.map(layer => [layer.id, layer]))
  return a.layers.every(layer => {
    const previous = sources.get(layer.id)
    if (!previous) return false
    if (layer.sourceId !== previous.sourceId || layer.sourcePath !== previous.sourcePath ||
        layer.sourceIn !== previous.sourceIn || layer.sourceOut !== previous.sourceOut ||
        layer.rangeStart !== previous.rangeStart || layer.rangeEnd !== previous.rangeEnd) return false
    if (layer.mediaMode !== previous.mediaMode || layer.hasVideo !== previous.hasVideo ||
        layer.hasAudio !== previous.hasAudio || layer.isStill !== previous.isStill) return false
    if (layer.sourceModified !== previous.sourceModified || layer.sourceFileSize !== previous.sourceFileSize) return false
    if ((a.detached || b.detached) &&
        ((layer.sourceModified == null && layer.sourceFileSize == null) ||
         (previous.sourceModified == null && previous.sourceFileSize == null))) {
      return false
    }
    if (layer.mediaFingerprint !== undefined || previous.mediaFingerprint !== undefined) {
      if (layer.mediaFingerprint !== previous.mediaFingerprint) return false
      if (layer.mediaFingerprintComplete === false || previous.mediaFingerprintComplete === false) return false
    } else if (layer.mediaMode === 'render' && (layer.mediaFingerprintComplete === false || previous.mediaFingerprintComplete === false)) {
      return false
    }
    return true
  })
}

export { sameSources as sameSubtitleSelection }

export function audioCaptionInputs(job?: Job): JobInput[] | undefined {
  return job?.results?.flatMap(row => {
    const outputs = row.artifacts?.filter(artifact => artifact.mediaType === 'audio') ?? []
    const voice = outputs.find(artifact => artifact.role === 'vocals') ??
      outputs.find(artifact => /vocals|人声/i.test(artifact.name || artifact.path)) ?? outputs[0]
    return voice ? [{ layerId: row.layerId, path: voice.path, sourceIn: 0, sourceOut: voice.duration }] : []
  })
}
