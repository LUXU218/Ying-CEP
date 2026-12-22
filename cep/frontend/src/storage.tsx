import { useEffect, useRef, useState, type RefObject } from 'react'
import type { Adapter, CacheReason, StorageClearResult, StorageInfo } from './types'
import { errorText, IconButton, jobNames, Notice } from './ui'
import './storage.css'

const units = ['KB', 'MB', 'GB', 'TB']
export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '未知'
  if (bytes < 1024) return `${bytes} B`
  let value = bytes / 1024, unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(unit >= 2 ? 2 : 1)} ${units[unit]}`
}

const reasonLabel: Record<CacheReason, string> = {
  legacy: '待确认', temporary: '可清理', active: '任务占用', referenced: '历史引用', output: '保留成品', unknown: '未核实',
}

interface StorageDialogProps {
  open: boolean
  dialogRef: RefObject<HTMLDialogElement>
  adapter: Adapter
  ready: boolean
  onClose: () => void
  onToast: (text: string, options?: { error?: boolean }) => void
}

function StorageDialogBody({ adapter, ready, onToast }: Pick<StorageDialogProps, 'adapter' | 'ready' | 'onToast'>) {
  const [info, setInfo] = useState<StorageInfo | null>(null)
  const [action, setAction] = useState<'refresh' | 'clear' | 'remove' | null>(null)
  const [launching, setLaunching] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [confirming, setConfirming] = useState(false)
  const revision = useRef(0)
  const bodyRef = useRef<HTMLDivElement>(null)
  const report = info?.breakdown
  const oldFiles = report?.renders.filter(item => item.reason === 'legacy') ?? []
  const chosen = oldFiles.filter(item => selected.includes(item.id))
  const chosenBytes = chosen.reduce((n, item) => n + item.size, 0)
  const busy = !!action || !ready

  async function updateInfo(next: 'refresh' | 'clear' | 'remove') {
    if (!ready || (action && next !== 'refresh')) return
    const stamp = ++revision.current
    setAction(next)
    setError('')
    setMessage('')
    try {
      if (next === 'refresh') {
        const data = await adapter.request<StorageInfo>('/storage/info', 'GET', undefined, { timeoutMs: 12000 })
        if (stamp === revision.current) setInfo(data)
        return
      }
      if (next === 'remove') {
        if (!info || !confirming || !chosen.length) throw new Error('请先选择旧渲染文件。')
        const files = chosen.map(item => [info.paths.workspaceRoot, 'renders', item.folder, item.name].join('\\'))
        const result = await adapter.host<{ checked: number }>('checkRenderUsage', { files })
        if (result.checked !== files.length) throw new Error('无法确认当前工程的素材引用，已取消删除。')
      }
      const result = next === 'remove'
        ? await adapter.request<StorageClearResult>('/storage/clear-old-renders', 'POST', { ids: selected, confirm: true })
        : await adapter.request<StorageClearResult>('/storage/clear-cache', 'POST', {})
      if (stamp !== revision.current) return
      setInfo(result.storage)
      const status = []
      if (result.removedFiles || result.removedJobs) status.push(`已释放 ${formatBytes(result.freedBytes)}`)
      else status.push(next === 'clear' ? '当前没有可清理的临时缓存' : '没有删除文件')
      if (result.preservedOutputJobs) status.push(`保留 ${result.preservedOutputJobs} 个成品任务`)
      if (result.skippedActiveJobs) status.push(`跳过 ${result.skippedActiveJobs} 个进行中的任务`)
      const skipped = result.skippedFiles + (result.skippedJobs ?? 0)
      if (skipped) status.push(`另有 ${skipped} 项已跳过`)
      setMessage(status.join('，'))
    } catch (failure) {
      if (stamp === revision.current) setError(errorText(failure))
      else console.warn('Discarded stale storage statistics', failure)
    } finally {
      if (stamp === revision.current) {
        setAction(null)
        setSelected([])
        setConfirming(false)
      }
    }
  }

  useEffect(() => { void updateInfo('refresh') }, [adapter, ready])
  useEffect(() => {
    if (message || error) bodyRef.current?.closest('dialog')?.scrollTo(0, 0)
  }, [message, error])

  async function openStorage(target: string) {
    const manager = target === 'manage' || target === 'packages'
    if (manager && launching) return
    if (manager) setLaunching(true)
    try {
      if (!manager) return await adapter.request('/storage/open-dir', 'POST', { target })
      await adapter.request('/storage/launch-manager', 'POST', { page: target === 'manage' ? 'storage' : 'models' })
      setMessage(target === 'manage' ? '已打开换盘窗口。保存工程并退出 AE 后可开始迁移。' : '已打开模型管理器。')
    } catch (failure) {
      onToast(errorText(failure), { error: true })
      setError(errorText(failure))
    } finally {
      if (manager) setLaunching(false)
    }
  }

  function folder(target: string, label: string) {
    return <IconButton icon="folder-open" className="quiet" label={'打开' + label + '所在目录'}
      disabled={!ready} onClick={() => void openStorage(target)} />
  }

  function location(key: string, name: string, path: string, size?: number) {
    return <div className="storage-location" key={key}>
      <div><strong>{name}</strong>{size !== undefined && <span>{formatBytes(size)}</span>}{folder(key, name)}</div>
      <code>{path}</code>
    </div>
  }

  const readyPacks = info?.packs.filter(pack => pack.available).length
  const external = report?.linked.reduce((n, pack) => n + pack.bytes, 0) ?? 0
  const parts = report && [
    { label: '可直接清理', value: report.temporaryBytes },
    { label: '旧渲染待确认', value: report.legacyBytes },
    { label: '成品、引用或未核实', value: report.retainedBytes },
  ]

  return (
    <div className="storage-body" ref={bodyRef} aria-busy={!!action}>
      <div className="storage-actions-row">
        <IconButton icon="folder-open" className="primary" label="模型换盘，迁移模型与工作数据" disabled={launching || !ready}
          onClick={() => void openStorage('manage')}>模型换盘</IconButton>
        <IconButton icon="package" label="管理模型下载和卸载" disabled={launching || !ready}
          onClick={() => void openStorage('packages')}>模型管理</IconButton>
      </div>
      {!ready && <Notice>正在连接本机服务…</Notice>}
      {error && <Notice error>{error}</Notice>}
      {message && <div role="status" className="storage-feedback">{message}</div>}
      {info?.configError && <Notice>{info.configError}</Notice>}
      {info && !info.manager.available && <Notice>找不到安装程序，请从开始菜单打开映安装与模型管理器。</Notice>}
      {(info?.usage.truncated || report?.linked.some(pack => pack.truncated)) && <Notice>部分文件未计入空间统计。</Notice>}
      {report?.renderWarning && <Notice>{report.renderWarning}</Notice>}
      {report?.jobWarning && <Notice>{report.jobWarning}</Notice>}
      {!info && ready && (action ? <Notice>正在统计磁盘占用…</Notice> :
        <button onClick={() => void updateInfo('refresh')}>重新统计</button>)}
      {info && <>
        <section className="storage-overview">
          <div className="storage-line">
            <strong>媒体与缓存</strong>
            <b>{formatBytes(info.usage.cacheBytes)}</b>
            <IconButton icon="refresh" label="刷新空间统计" className="quiet" disabled={busy}
              onClick={() => void updateInfo('refresh')} />
          </div>
          {parts && <>
            <div className="storage-bar" aria-hidden="true">
              {parts.map(part => <i key={part.label} style={{ flexGrow: part.value }} />)}
            </div>
            <div className="storage-legend">
              {parts.map(part => <div key={part.label}><i />{part.label}<span>{formatBytes(part.value)}</span></div>)}
            </div>
          </>}
          <IconButton icon="trash" label="清理可直接清理的临时缓存" disabled={busy || confirming || !!report?.jobWarning || report?.temporaryBytes === 0}
            onClick={() => void updateInfo('clear')}>
            {action === 'clear' ? '清理中…' : report?.temporaryBytes === 0 ? '暂无可清理缓存' : '清理缓存'}
          </IconButton>
        </section>

        {report && oldFiles.length > 0 && <details className="storage-list storage-review">
          <summary>核对旧渲染 · {oldFiles.length} 项<span>{formatBytes(report.legacyBytes)}</span></summary>
          <p>缺少旧版记录，请确认其他工程也不再使用这些文件。</p>
          {oldFiles.map(item => <div key={item.id} className="storage-entry">
            <label>
              <input type="checkbox" checked={selected.includes(item.id)} disabled={busy || confirming}
                onChange={e => setSelected(e.currentTarget.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} />
              <span><strong>{item.name}</strong><small>{item.folder} · {new Date(item.modified).toLocaleDateString('zh-CN')}</small></span>
              <b>{formatBytes(item.size)}</b>
            </label>
            {folder('render:' + item.folder, item.folder + ' ' + item.name)}
          </div>)}
          <div className="storage-confirm">
            {confirming ? <>
              <p role="alert">将永久删除 {chosen.length} 个文件（{formatBytes(chosenBytes)}），无法撤销。</p>
              <div className="storage-actions-row">
                <button disabled={busy} onClick={() => setConfirming(false)}>取消</button>
                <button disabled={busy} onClick={() => void updateInfo('remove')}>{busy ? '正在核对…' : '永久删除'}</button>
              </div>
            </> : <button disabled={busy || !chosen.length} onClick={() => setConfirming(true)}>
              删除所选{chosen.length > 0 && ` · ${formatBytes(chosenBytes)}`}
            </button>}
          </div>
        </details>}

        <details className="storage-list" open>
          <summary>模型与运行库<span>{formatBytes(info.usage.modelsBytes + external)}</span></summary>
          {location('models', '翻译模型', info.paths.modelsRoot, info.usage.llmModelsBytes)}
          {location('mediaModels', '媒体运行库', info.paths.mediaModelsRoot, info.usage.mediaModelsBytes)}
          {report?.linked.map(item => location('mount:' + item.id, item.label, item.path, item.bytes))}
        </details>
        <details className="storage-list">
          <summary>渲染文件<span>{formatBytes(info.usage.rendersBytes)}</span></summary>
          {location('renders', '渲染目录', info.paths.workspaceRoot + '\\renders')}
          {report?.renders.map(item => <div key={item.id} className="storage-entry">
            <span><strong>{item.name}</strong><small>{item.folder} · {reasonLabel[item.reason]}</small></span>
            <b>{formatBytes(item.size)}</b>{folder('render:' + item.folder, item.folder + ' ' + item.name)}
          </div>)}
        </details>
        <details className="storage-list">
          <summary>任务与成品<span>{formatBytes(info.usage.mediaJobsBytes)}</span></summary>
          {location('jobs', '任务目录', info.paths.mediaCacheRoot + '\\jobs')}
          {report?.jobs.map(item => <div key={item.id} className="storage-entry">
            <span><strong>{[item.kind && jobNames[item.kind], item.name].filter(Boolean).join(' · ') || item.id.slice(0, 12)}</strong>
              <small title={item.id}>{reasonLabel[item.reason]}
                {item.createdAt && Number.isFinite(Date.parse(item.createdAt)) && ' · ' + new Date(item.createdAt).toLocaleDateString('zh-CN')}</small></span>
            <b>{formatBytes(item.size)}</b>{/^[0-9a-f]{32}$/.test(item.id) && folder('job:' + item.id, item.name || item.id)}
          </div>)}
        </details>
        <details className="storage-list">
          <summary>缩略图与预览<span>{formatBytes(info.usage.thumbnailsBytes + info.usage.previewsBytes)}</span></summary>
          {location('thumbnails', '缩略图', info.paths.workspaceRoot + '\\thumbnails', info.usage.thumbnailsBytes)}
          {location('previews', '预览缓存', info.paths.workspaceRoot + '\\previews', info.usage.previewsBytes)}
        </details>
        <details className="storage-list">
          <summary>工作区与路径<span>{formatBytes(info.usage.workspaceDataBytes)}</span></summary>
          {location('workspace', '素材、预设与索引', info.paths.workspaceRoot)}
          {location('mediaCache', '媒体数据', info.paths.mediaCacheRoot)}
          {location('dataRoot', '数据目录', info.paths.dataRoot)}
          {info.disk?.freeBytes != null && <p>{info.disk.mount} 可用 {formatBytes(info.disk.freeBytes)}</p>}
        </details>
        <details className="storage-list">
          <summary>功能包<span>{readyPacks} / {info.packs.length} 已就绪</span></summary>
          <ul className="storage-pack-list">
            {info.packs.map(pack => (
              <li key={pack.id}>
                <div className="storage-pack-main">
                  <strong>{pack.name}</strong>
                  <small>{pack.detail}</small>
                </div>
                <span>{pack.available ? '已就绪' : '未下载'}</span>
              </li>
            ))}
          </ul>
        </details>
      </>}
    </div>
  )
}

export function StorageDialog({ open, dialogRef, adapter, ready, onClose, onToast }: StorageDialogProps) {
  return (
    <dialog ref={dialogRef} className="storage-dialog" aria-labelledby="storage-title" onClose={onClose}>
      <div className="card-heading">
        <h2 id="storage-title">模型与存储</h2>
        <form method="dialog"><IconButton type="submit" icon="close" label="关闭存储与模型管理窗口" className="quiet" /></form>
      </div>
      {open && <StorageDialogBody adapter={adapter} ready={ready} onToast={onToast} />}
    </dialog>
  )
}
