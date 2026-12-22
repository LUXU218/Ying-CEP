import type { Adapter, Job, JobDelivery, Selection } from './types'

export function deliveryProject(project: Selection['project']) {
  if (!project?.sessionId || project.sessionId === 'independent') throw new Error('无法确认交付目标，请先打开 AE 工程。')
  return { projectSessionId: project.sessionId, projectPath: project.path }
}

export function pendingDelivery(job: Job) {
  return job.state === 'completed' && !job.deliveryCompleted && !job.deliveredToAe ? job.delivery : undefined
}

export function deliveryReady(job: Job) {
  const delivery = pendingDelivery(job)
  if (!delivery) return false
  return job.results?.some(row => {
    if (delivery.mode === 'captions') return !!row.captions?.length
    if (delivery.mode === 'split') return !!row.cuts?.length
    return row.artifacts?.some(item => item.mediaType !== 'srt' && item.path)
  })
}

const pathKey = (path: string | null) => path === null ? null : path.replace(/\\/g, '/').toLowerCase()

async function verifyTarget(adapter: Adapter, job: Job, delivery: JobDelivery) {
  // 面板选区可能来自其他窗口的缓存，交付前单独读取宿主。写入命令会在 AE 内再次校验会话和目标。
  const live = await adapter.selection('layer', false, { publish: false })
  const matches = (project: Selection['project']) => project?.sessionId === delivery.projectSessionId &&
    pathKey(project.path) === pathKey(delivery.projectPath)
  if (!delivery.projectSessionId || delivery.projectSessionId === 'independent' || !matches(live.project)) {
    throw new Error('无法确认原 AE 工程会话，未写入当前工程。请在任务中心核对结果。')
  }
  if (delivery.mode === 'replaceMatte') {
    const target = delivery.matteTarget, layer = live.layers[0]
    if (!target || target.projectSessionId !== delivery.projectSessionId || target.compId !== live.composition?.id ||
        live.layers.length !== 1 || target.layerId !== layer.id || (target.sourceId !== undefined && target.sourceId !== layer.sourceId)) {
      throw new Error('请在原合成中只选中要更新的抠图序列图层，再核对交付。')
    }
    return
  }
  if (job.selection.detached || job.options.retouch) return
  // 用户可以切换选层。按任务原始 ID 查找目标，并核对源文件、图层时间和媒体指纹。
  if (!matches(job.selection.project) || !job.selection.composition || !job.selection.layers.length ||
      !(await adapter.host<{ verified: boolean }>('verifyMediaSelection', { selection: job.selection })).verified) {
    throw new Error('无法确认来源合成或图层，请核对任务。')
  }
}

const route = (job: Job) => '/jobs/' + encodeURIComponent(job.id)

export async function confirmDelivery(adapter: Adapter, job: Job, claim: string) {
  const result = await adapter.request<{ deliveryCompleted: boolean }>(route(job) + '/delivered', 'POST', { claim })
  if (!result.deliveryCompleted) throw new Error('交付回执未确认，请核对结果。')
}

export async function deliverOnce(adapter: Adapter, job: Job, write: () => Promise<void>) {
  const delivery = pendingDelivery(job)
  if (!delivery) return write()
  if (job.deliveryClaim && !window.confirm('上次交付结果尚未确认。请先检查 AE 和素材库，确认没有写入且其他面板未在交付后再重试。')) return
  await verifyTarget(adapter, job, delivery)
  const result = await adapter.request<{ claimed: boolean; claim?: string }>(route(job) + '/claim', 'POST',
    { previousClaim: job.deliveryClaim })
  if (result.claimed === false) return
  if (!result.claimed || !result.claim) throw new Error('未取得交付记录，已停止写入。')
  await write()
  await confirmDelivery(adapter, job, result.claim)
}
