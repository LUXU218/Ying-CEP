import { useEffect, useState } from 'react'
import type { HostCall } from './types'
import { errorText, Icon, IconButton, Notice } from './ui'

type Preview = { token: string; count: number; groups: { name: string; count: number; names: string[]; existing: boolean }[] }

export function Organize({ host, busy, setBusy, refresh }: {
  host: HostCall; busy: boolean; setBusy: (value: boolean) => void; refresh?: (source?: 'afterWrite') => void
}) {
  const [byFormat, setFormat] = useState(false)
  const [onlySelected, setSelected] = useState(false)
  const [revision, reload] = useState(0)
  const [preview, setPreview] = useState<Preview>()
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState('')

  useEffect(() => {
    let current = true
    setPreview(undefined)
    setError('')
    void host<Preview>('organizeProject', { action: 'preview', byFormat, onlySelected }).then(result => {
      if (current) setPreview(result)
    }, failure => { if (current) setError(errorText(failure)) })
    return () => { current = false }
  }, [host, byFormat, onlySelected, revision])

  async function apply() {
    if (busy || !preview?.count) return
    setBusy(true)
    setError('')
    setReceipt('')
    try {
      const { moved } = await host<{ moved: number }>('organizeProject', {
        action: 'apply', token: preview.token, byFormat, onlySelected,
      })
      setReceipt('已移动 ' + moved + ' 项，可在 AE 中撤销。')
      reload(n => n + 1)
      refresh?.('afterWrite')
    } catch (failure) {
      setPreview(undefined)
      setError(errorText(failure))
    } finally { setBusy(false) }
  }

  return <section className="organize-project card">
    <div className="card-heading"><h2>整理工程</h2>
      <IconButton icon="refresh" label="刷新整理预览" disabled={busy} onClick={() => {
        setReceipt(''); reload(n => n + 1)
      }}>刷新</IconButton>
    </div>
    <div className="org-modes">
      <select aria-label="分类方式" value={Number(byFormat)} disabled={busy} onChange={e => { setReceipt(''); setFormat(e.target.value === '1') }}>
        <option value="0">按素材类型</option><option value="1">按文件格式</option>
      </select>
      <select aria-label="整理范围" value={Number(onlySelected)} disabled={busy} onChange={e => { setReceipt(''); setSelected(e.target.value === '1') }}>
        <option value="0">根目录全部</option><option value="1">根目录所选</option>
      </select>
    </div>
    {receipt && <Notice>{receipt}</Notice>}
    {error && <Notice error>{error}</Notice>}
    {preview?.groups.map(group => <details key={group.name}>
      <summary><Icon name="folder" />{group.name}<small>{group.existing ? '已有' : '新建'} · {group.count} 项</small></summary>
      {group.names.map((name, index) => <div className="ellipsis" key={index}>{name}</div>)}
      {group.count > group.names.length && <small>另有 {group.count - group.names.length} 项</small>}
    </details>)}
    {!error && !preview && <Notice>正在读取项目栏…</Notice>}
    {!receipt && preview?.count === 0 && <Notice>{onlySelected ? '请在项目栏根目录选中素材后刷新。' : '根目录没有待整理的素材。'}</Notice>}
    <button className="primary" disabled={busy || !preview?.count} onClick={apply}>
      {busy ? '整理中…' : preview?.count ? '整理 ' + preview.count + ' 项' : '整理工程'}
    </button>
  </section>
}
