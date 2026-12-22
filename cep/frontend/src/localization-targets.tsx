import { memo, useCallback, useEffect, useState } from 'react'
import { InlineError, PathField, useLocalAction, useLocalPoll, type LocalRequest } from './localization-controls'
import { Icon, IconButton, Notice, ToggleButton } from './ui'
import type { HostCall } from './types'
import { newPanelOperationId, onPanelEvent, sendPanelEvent } from './panel-events'

const route = '/localization/panels'

type PanelRow = { sourceText: string; origin: string; translation: string; selected: boolean }
type PanelPreview = { mode: 'install' | 'apply' | 'export'; targetName: string; termCount: number; files: string[] }
type Panel = {
  targets: { id: string; label: string }[]; targetIndex: number; targetPath?: string; blockedReason?: string;
  usesSignedCopy: boolean; hasCepSigner: boolean; isScript: boolean; canRead: boolean; canRestore: boolean;
  busy: boolean; error: boolean; statusText: string; rows?: PanelRow[]; translations?: Record<string, string>;
  preview?: PanelPreview; targetKey?: string; refreshPanel?: boolean; localizedScript?: string
}
const previewActions = { install: '安装汉化副本', apply: '写入汉化', export: '导出汉化脚本' }
type Refresh = { target: string; restore: boolean; id: string }
type DirectMode = Exclude<PanelPreview['mode'], 'install'>

const refreshType = 'com.aelocalizer.cep.panel.refresh'

const words = (rows: PanelRow[]) => Object.fromEntries(rows.map(row => [row.sourceText, row.translation]))
const translated = (row: PanelRow) => row.selected && !!row.translation.trim()

const TextRow = memo(function TextRow({ row, index, disabled, edit }: {
  row: PanelRow; index: number; disabled: boolean; edit: (index: number, patch: Partial<PanelRow>) => void
}) {
  return <li>
    <ToggleButton className="local-item-toggle" pressed={row.selected} disabled={disabled}
      onPressedChange={selected => edit(index, { selected })}>{row.sourceText}</ToggleButton>
    <small>{row.origin}</small>
    <input aria-label={row.sourceText + '的译名'} value={row.translation} disabled={disabled}
      onChange={event => edit(index, { translation: event.target.value })} />
  </li>
})

export const PanelWorkspace = memo(function PanelWorkspace({ request, host }: { request: LocalRequest; host?: HostCall }) {
  const [hasOpened, setHasOpened] = useState(false)
  const [panel, setPanel] = useState<Panel>()
  const [rows, setRows] = useState<PanelRow[]>([])
  const [preview, setPreview] = useState<PanelPreview>()
  const [next, setNext] = useState<'extract' | DirectMode | undefined>('extract')
  const [path, setPath] = useState('')
  const [directory, setDirectory] = useState(false)
  const [signer, setSigner] = useState('')
  const [output, setOutput] = useState('')
  const [restore, setRestore] = useState(false)
  const [feedback, setFeedback] = useState<string | Refresh>('')
  const [script, setScript] = useState('')
  const { run, busy: sending, error } = useLocalAction()
  const busy = sending || !!panel?.busy
  const locked = busy || !!preview
  const { targetKey: target, usesSignedCopy: signed, isScript, hasCepSigner, canRestore } = panel ?? {}
  const committing = next === 'apply' || next === 'export'
  const canWrite = !busy && rows.some(translated)
  const canCommit = canWrite && !committing
  const edit = useCallback((index: number, patch: Partial<PanelRow>) => setRows(rows => {
    const updated = rows.slice()
    updated[index] = { ...rows[index], ...patch }
    return updated
  }), [])

  const refreshPanel = (target: string, restore: boolean) => setFeedback({ target, restore, id: newPanelOperationId() })

  useEffect(() => {
    if (typeof feedback === 'string') return
    const off = onPanelEvent<{ target: string; id: string; ok: boolean }>(refreshType + '.result', result => {
      if (result.target !== feedback.target || result.id !== feedback.id) return
      setFeedback(result.ok === true ? (feedback.restore ? '面板已切回原文。' : '面板已载入最新译名。') :
        '面板无法刷新，请关闭并重新打开该面板。')
    })
    const timer = window.setTimeout(() => setFeedback('未收到刷新回执。请关闭并重新打开目标面板。'), 1800)
    sendPanelEvent(refreshType, feedback)
    return () => { window.clearTimeout(timer); off() }
  }, [feedback])

  function update({ rows, translations, preview, ...data }: Panel) {
    if (data.targetKey !== target) {
      setFeedback('')
      setScript('')
      setPreview(undefined)
    }
    if (!data.error && !data.busy && data.targetKey) {
      if (data.refreshPanel) refreshPanel(data.targetKey, !data.canRestore)
      if (data.localizedScript) setScript(data.localizedScript)
    }
    setPanel(data)
    if (translations) setRows(current => (rows ?? current).map(row => typeof translations[row.sourceText] === 'string'
      ? { ...row, translation: translations[row.sourceText] } : row))
    else if (rows) setRows(rows)
    if (preview) setPreview(preview)
  }
  const pollError = useLocalPoll(() => request<Panel>(route), update, !sending && (!panel || panel.busy || !!error), panel?.busy ? 700 : 0)

  const send = (action: string, values: object = {}, directMode?: DirectMode) => run(async () => {
    setFeedback('')
    const selecting = action === 'select' || action === 'scan'
    if (selecting || action === 'commit' || action === 'restore') setScript('')
    if (selecting) {
      setOutput('')
      setRestore(false)
      setNext(undefined)
    }
    const result = await request<Panel>(route, 'POST', { action, ...values })
    if (action !== 'preview') setPreview(undefined)
    setNext(selecting ? 'extract' : directMode)
    update(result)
  })

  useEffect(() => {
    if (!hasOpened || busy || !panel || !next) return
    if (next !== 'extract' && !panel.error && !preview) return
    setNext(undefined)
    if (panel.error) return
    if (next === 'extract' && panel.canRead) void send('extract')
    else if (preview?.mode === next) void send('commit')
  }, [hasOpened, busy, panel, next, preview])

  const runLocalizedScript = (host: HostCall, path: string) => run(async () => {
    setFeedback('')
    try {
      const result = await host<{ fallbackReason?: string }>('runScript', { path, menuUnique: false })
      setFeedback(result.fallbackReason || '已运行汉化脚本。')
    } catch (error) {
      if ((error as { code?: string })?.code === 'invalid_script') {
        throw new Error('脚本不在当前 AE 脚本目录中，请从「文件 → 脚本 → 运行脚本文件」打开汉化副本。')
      }
      throw error
    }
  })

  function write(mode: PanelPreview['mode'], destination = '') {
    if (!canWrite || (mode === 'export' && !destination.trim())) return
    const selected = words(rows.filter(translated))
    void send('preview', { selected, words: words(rows), ...(mode === 'export' ? { output: destination.trim() } : {}) },
      mode === 'install' ? undefined : mode)
  }

  return <section className="card local-card script-card">
    <details onToggle={event => { if (event.currentTarget.open) setHasOpened(true) }}>
      <summary className="local-fold-label"><Icon name="right" />CEP 面板与 JSX 脚本</summary>
      {hasOpened && <div className="local-rows">
        <div className="button-row">
          <IconButton icon="scan" label="扫描面板与脚本" disabled={busy} onClick={() => send('scan')} />
          <ToggleButton pressed={directory} disabled={busy} onPressedChange={setDirectory}>CEP 目录</ToggleButton>
        </div>
        <PathField label={directory ? 'CEP 扩展目录' : '明文 JSX 文件'} value={path} change={setPath} disabled={busy}
          directory={directory} extensions={directory ? [] : ['jsx']} choosePath={chosen => { setPath(chosen); send('scan', { path: chosen }) }} />
        <div className="button-row">
          <IconButton icon="add" label="加入并扫描" disabled={busy || !path.trim()} onClick={() => send('scan', { path: path.trim() })} />
        </div>
        {!!panel?.targets.length && <label className="local-field">汉化目标
          <select value={panel.targetIndex} disabled={busy} onChange={(event) => send('select', { index: Number(event.target.value) })}>
            {panel.targets.map(({ id, label }, index) => <option key={id} value={index}>{label}</option>)}
          </select>
        </label>}
        {panel?.targetPath && <small className="local-file">{panel.targetPath}</small>}
        {isScript && script && host && <>
          <small className="local-file">{script}</small>
          <IconButton icon="play" label="运行汉化脚本" disabled={busy} onClick={() => runLocalizedScript(host, script)}>运行汉化脚本</IconButton>
        </>}
        <div className="button-row">
          {target && canRestore && !isScript &&
            <IconButton icon="refresh" label="刷新已打开的汉化面板" disabled={busy || typeof feedback !== 'string'}
              onClick={() => refreshPanel(target, false)}>刷新面板</IconButton>}
          <IconButton icon="text" label={rows.length ? '重新读取界面文字' : '读取界面文字'}
            disabled={!panel?.canRead || locked || next === 'extract'} onClick={() => send('extract')} />
          <IconButton icon={restore ? 'close' : 'undo'} label={restore ? '取消移除' : signed ? '移除汉化副本' : '恢复原文'}
            disabled={!canRestore || locked} onClick={() => signed ? setRestore(!restore) : send('restore')} />
          {restore && <IconButton icon="check" label="确认移除汉化副本" disabled={locked} onClick={() => { setRestore(false); send('restore') }} />}
        </div>
        {!!rows.length && <>
          <ul className="local-list local-scroll">
            {rows.map((row, index) => <TextRow key={row.sourceText} row={row} index={index} disabled={locked} edit={edit} />)}
          </ul>
          {signed && !hasCepSigner && <>
            <PathField label="Adobe ZXPSignCmd.exe" value={signer} change={setSigner} disabled={busy} extensions={['exe']}
              choosePath={(chosen) => { setSigner(chosen); send('choose-signer', { path: chosen }) }} />
            <IconButton icon="key" label="设置签名工具" disabled={busy || !signer.trim()} onClick={() => send('choose-signer', { path: signer.trim() })} />
          </>}
          {(!preview || committing) && <div className="button-row">
            <IconButton icon="translate" label="翻译所选文字" disabled={busy || !rows.some(row => row.selected)}
              onClick={() => send('translate', { labels: rows.filter(row => row.selected).map(row => row.sourceText) })} />
            <IconButton icon="save" label="保存译名" disabled={busy} onClick={() => send('save', { words: words(rows) })} />
            <IconButton icon={signed ? 'eye' : 'check'} label={signed ? '预览安装汉化副本' : previewActions.apply}
              className="primary" disabled={!canWrite || (signed ? !hasCepSigner : committing)}
              onClick={() => write(signed ? 'install' : 'apply')} />
          </div>}
          {isScript && (!preview || committing) && <form className="local-rows" onSubmit={event => { event.preventDefault(); write('export', output) }}>
            <PathField label="汉化副本路径" value={output} change={setOutput} saveName="汉化脚本.jsx" extensions={['jsx']}
              browseLabel="选择位置并导出汉化脚本" browseIcon="export" disabled={!canCommit}
              choosePath={(chosen) => write('export', chosen)} />
            {output.trim() && <IconButton icon="export" label={previewActions.export} type="submit" disabled={!canCommit} />}
          </form>}
        </>}
        {preview && !committing && <div className="local-preview">
          <strong>{preview.targetName} · {preview.termCount} 条译名</strong>
          <ul className="local-list local-scroll">{preview.files.map((file) => <li key={file}>{file}</li>)}</ul>
          <div className="button-row">
            <IconButton icon="check" label={previewActions[preview.mode]} className="primary" disabled={busy} onClick={() => send('commit')} />
            <IconButton icon="close" label="取消预览" disabled={busy} onClick={() => send('cancel-review')} />
          </div>
        </div>}
      </div>}
    </details>
    {panel?.blockedReason && (hasOpened || panel.error) && <Notice error>{panel.blockedReason}</Notice>}
    {busy && (!panel?.busy || !panel.statusText) ? <Notice>正在处理…</Notice> :
      panel?.statusText && (hasOpened || busy || panel.error) && <Notice error={panel.error}>{panel.statusText}</Notice>}
    {feedback && <Notice>{typeof feedback === 'string' ? feedback : '正在刷新已打开的面板…'}</Notice>}
    <InlineError error={error || pollError} />
  </section>
})
