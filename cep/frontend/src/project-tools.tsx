import { type ReactNode, useEffect, useMemo, useState } from 'react'
import type { Adapter } from './types'
import { errorText, Icon, IconButton, Notice } from './ui'
import { formatBytes } from './storage'

type Props = Pick<Adapter, 'host' | 'request'> & { busy: boolean; setBusy: (busy: boolean) => void }
type Warning = { title: string; detail: string; level: string; code: string; minVersion?: string | null }
type Version = { label: string; major: number | null; fileFormatVersion: number; fileFormatMinor: number }
type Target = Version & { major: number; year: number }
type Inspection = { version: Version; warnings: Warning[] }
type Source = { path: string; itemId?: number; isSequence?: boolean; isProxy?: boolean; missing?: boolean }
const packageOptions = [
  ['includeProject', '工程副本', 'copy'], ['includeFootage', '素材', 'film'], ['includeProxies', '代理', 'link'],
  ['includeFonts', '字体', 'text'], ['includeManifest', '清单', 'list'],
] as const
type PackageOptions = Record<typeof packageOptions[number][0], boolean>
type Scan = {
  saved: boolean; message?: string; dirty: boolean | null; projectPath: string
  fonts: object[]; footage: Source[]; compSummary: object[]; warnings: Warning[]
}
type Report = PackageOptions & {
  outputDir: string; totalBytes: number; fileCount: number; warnings: Warning[]
  counts: { resolvedFonts: number; fontFiles: number; missingFonts: number; collectedFootage: number; missingFootage: number }
  fonts: { missing: { name: string; reason: string }[] }
  footage: { missing: { sourcePath: string; reason: string }[] }
}
type Receipt = { outputPath: string; targetVersion: Target; warnings: Warning[] }

const basename = (path: string) => path.split(/[\\/]/).pop() || path

const sameSource = (a: Source, b: Source) => a.itemId === b.itemId && a.path === b.path &&
  !!a.isProxy === !!b.isProxy && !!a.isSequence === !!b.isSequence
const savedForPackage = ({ dirty }: Scan, confirmed: boolean) => typeof dirty === 'boolean' ? !dirty : confirmed

function Warnings({ items }: { items: Warning[] }) {
  if (!items.length) return null
  return <ul className="project-warnings">
    {items.map((w, i) => <li key={i} data-level={w.level}>
      <strong>{w.title}{w.minVersion && ' · AE ' + w.minVersion + '+'}</strong> {w.detail}
    </li>)}
  </ul>
}

function useAction<Result>({ busy, setBusy, host, request }: Props) {
  const [directory, setDirectory] = useState('')
  const [result, setResult] = useState<Result>()
  const [status, setStatus] = useState<ReactNode>()
  const run = (label: string, action: () => Promise<unknown>) => async () => {
    if (busy) return
    setBusy(true)
    setStatus(<span role="status">{label}</span>)
    try { await action(); setStatus(undefined) }
    catch (failure) { setStatus(<Notice error>{errorText(failure)}</Notice>) }
    finally { setBusy(false) }
  }
  async function pick(kind: string) {
    return (await host<{ paths: string[] }>('pickFiles', { kind, multiple: false })).paths[0]
  }
  function destination(label: string, text = label) {
    return <IconButton icon="folder" label={label} disabled={busy} onClick={run('选择目录…', async () => {
      const dir = await pick('folder')
      if (dir) { setDirectory(dir); setResult(undefined) }
    })}>{text}</IconButton>
  }
  function reveal(path: string, label: string) {
    return <IconButton icon="folder" label={label} disabled={busy} onClick={run('正在打开…',
      () => request('/project-tools/reveal', 'POST', { path }))}>{label}</IconButton>
  }
  return { run, pick, reveal, status, result, setResult, directory, setDirectory, destination }
}

function PackageResult({ report }: { report: Report }) {
  const { counts, fonts, footage } = report
  return <div className="project-result" role="status">
    <strong>已打包 · {report.fileCount} 个文件 · {formatBytes(report.totalBytes)}</strong>
    <span>{report.includeFonts ? '字体 ' + counts.resolvedFonts + ' 项（' + counts.fontFiles + ' 个文件） · 缺失 ' + counts.missingFonts : '未打包字体'}</span>
    <span>{report.includeFootage || report.includeProxies ? '素材 ' + counts.collectedFootage + ' 个文件 · 缺失 ' + counts.missingFootage : '未打包素材'}</span>
    {fonts.missing.length > 0 && <div className="project-missing">
      <strong>缺失或云端字体</strong>
      {fonts.missing.map((f, i) => <div key={i}>{f.name} · {f.reason}</div>)}
    </div>}
    {footage.missing.length > 0 && <details className="project-missing">
      <summary>缺失素材（{counts.missingFootage}）</summary>
      {footage.missing.map((f, i) => <div key={i}>{f.sourcePath} · {f.reason}</div>)}
    </details>}
    <Warnings items={report.warnings} />
    <span>{report.outputDir}</span>
  </div>
}

function PackageCard(props: Props) {
  const { busy, host, request } = props
  const { run, reveal, status, result: report, setResult: setReport, directory: outputDir, destination } = useAction<Report>(props)
  const [scan, setScan] = useState<Scan>()
  const [confirmedSaved, setConfirmedSaved] = useState(false)
  const [options, setOptions] = useState(() => Object.fromEntries(packageOptions.map(([key]) => [key, true])))
  const [excluded, setExcluded] = useState(() => new Set<number>())
  const [packageName, setName] = useState('')
  const hasProxy = useMemo(() => scan?.footage.some(row => row.isProxy), [scan])
  const available = packageOptions.filter(([key]) => key !== 'includeProxies' || hasProxy)
  const selected = available.filter(([key]) => options[key])
  const enabled = (row: Source) => row.isProxy ? options.includeProxies : options.includeFootage

  // 打包前会逐项复核素材顺序，勾选只需记录原下标。
  const { sources, selectedCount } = useMemo(() => {
    let selectedCount = 0
    const sources = scan?.footage.flatMap((row, index) => {
      if (!enabled(row)) return []
      const checked = !excluded.has(index)
      if (checked) selectedCount++
      return <label className="project-check" key={index} data-tip={row.path}>
        <input type="checkbox" checked={checked} disabled={busy} onChange={() => {
          const next = new Set(excluded)
          if (checked) next.add(index)
          else next.delete(index)
          setExcluded(next)
          setReport(undefined)
        }} />
        <span>{row.isProxy && '代理 · '}{row.isSequence && '序列 · '}{basename(row.path)}{row.missing && '（缺失）'}</span>
      </label>
    }) ?? []
    return { sources, selectedCount }
  }, [scan, options, excluded, busy])

  async function readProject() {
    setReport(undefined)
    setConfirmedSaved(false)
    const result = await host<Scan>('collectProjectPackageData')
    if (!result.saved || !result.projectPath) throw new Error(result.message || '请先按 Ctrl+S 保存工程。')
    if (!/\.aep$/i.test(result.projectPath)) throw new Error('请将当前工程另存为 .aep 文件。')
    return result
  }
  async function inspect() {
    setScan(undefined)
    setExcluded(new Set())
    const result = await readProject()
    if (scan?.projectPath !== result.projectPath) setName(basename(result.projectPath).replace(/\.aep$/i, '_打包'))
    setScan(result)
  }
  async function pack() {
    const current = await readProject()
    if (current.projectPath !== scan?.projectPath) {
      setScan(undefined)
      throw new Error('当前工程已切换，请重新扫描。')
    }
    setScan(current)
    if (current.footage.length !== scan.footage.length || current.footage.some((row, i) => !sameSource(row, scan.footage[i]))) {
      setExcluded(new Set())
      throw new Error('素材列表已变化，请重新勾选后打包。')
    }
    if (!savedForPackage(current, confirmedSaved)) return
    const { projectPath, fonts, footage, compSummary, warnings } = current
    setReport(await request<Report>('/project-tools/package', 'POST', {
      projectPath, compSummary, warnings, outputDir, packageName, ...options, includeProxies: !!hasProxy && options.includeProxies,
      fonts: options.includeFonts ? fonts : [], footage: footage.filter((row, index) => enabled(row) && !excluded.has(index)),
    }))
  }
  return <section className="ae-tool-card project-card" aria-label="打包工程">
    <h3><Icon name="package" />打包工程</h3>
    <IconButton icon="scan" label="扫描当前工程" disabled={busy}
      onClick={run('正在扫描…', inspect)}>扫描当前工程</IconButton>
    {scan && <div className="project-summary" role="status">
      <strong data-tip={scan.projectPath}>{basename(scan.projectPath)}</strong>
      <span>合成 {scan.compSummary.length} · 字体 {scan.fonts.length} · 外部素材 {scan.footage.length}</span>
      {!report && <Warnings items={scan.warnings} />}
    </div>}
    <div className="project-options" role="group" aria-label="打包内容">
      {available.map(([key, label, icon]) => <label className="project-check" key={key} data-checked={options[key]}>
        <Icon name={icon} /><span>{label}</span>
        <input type="checkbox" checked={options[key]} disabled={busy}
          onChange={event => { setOptions({ ...options, [key]: event.target.checked }); setReport(undefined) }} />
      </label>)}
    </div>
    {!selected.length ? <span role="alert">请至少选择一项打包内容</span> :
      selected.length < available.length && <span>仅打包{selected.map(([, label]) => label).join(' + ')}</span>}
    {sources.length > 0 && <details className="project-sources">
      <summary>选择素材（{selectedCount}/{sources.length}）</summary>
      <div>{sources}</div>
    </details>}
    {scan && <>
      {scan.dirty === true && !scan.warnings.some(w => w.code === 'UNSAVED') &&
        <strong role="alert">工程有未保存的修改，请按 Ctrl+S 保存后重新扫描。</strong>}
      {!report && typeof scan.dirty !== 'boolean' && <>
        <strong role="alert">无法自动确认工程是否已保存，请确认已按 Ctrl+S 保存最新修改后再打包</strong>
        <label className="project-check">
          <input type="checkbox" checked={confirmedSaved} disabled={busy}
            onChange={event => setConfirmedSaved(event.target.checked)} />
          我已保存最新修改
        </label>
      </>}
      <label className="project-field">打包文件夹名称
        <input value={packageName} disabled={busy} onChange={event => { setName(event.target.value); setReport(undefined) }} />
      </label>
      {destination('选择输出目录')}
      {outputDir && <span>{outputDir}</span>}
      <IconButton icon="export" label="开始打包" className="primary"
        disabled={busy || !!report || (!selectedCount && !options.includeProject && !options.includeFonts && !options.includeManifest) ||
          !savedForPackage(scan, confirmedSaved) || !packageName.trim() || !outputDir}
        onClick={run('正在打包…', pack)}>开始打包</IconButton>
    </>}
    {status}
    {report && <>
      <PackageResult report={report} />
      {reveal(report.outputDir, '打开打包目录')}
    </>}
  </section>
}

function lowerVersions(versions: Target[], source: Version) {
  return versions.filter(v => (source.major === null || source.major > v.major) &&
    (source.fileFormatVersion > v.fileFormatVersion || (source.fileFormatVersion === v.fileFormatVersion &&
      source.major !== null && source.fileFormatMinor > v.fileFormatMinor))).sort((a, b) => b.major - a.major)
}

function DowngradeCard(props: Props & { preset?: boolean; versions: Target[] }) {
  const { host, request, busy, preset, versions } = props
  const { run, pick, reveal, status, result: receipt, setResult: setReceipt,
    directory, setDirectory, destination } = useAction<Receipt>(props)
  const kind = preset ? 'ffx' : 'aep'
  const expectedKind = preset ? 'preset' : 'project'
  const label = preset ? '预设' : '工程'
  const title = label + '文件降级', generate = '生成降级' + label
  const [file, setFile] = useState<(Inspection & { path: string })>()
  const [target, setTarget] = useState<number>()
  const choices = useMemo(() => file ? lowerVersions(versions, file.version) : [], [file, versions])
  const selected = choices.find(v => v.major === target) ?? choices[0]

  const choose = (current: boolean) => run('正在检测版本…', async () => {
    const path = current
      ? (await host<{ project: { path: string | null } }>('projectIdentity')).project.path
      : await pick(kind)
    if (!current && !path) return
    setFile(undefined)
    setReceipt(undefined)
    setTarget(undefined)
    setDirectory('')
    if (!path) throw new Error('请先在 AE 中保存当前工程文件（Ctrl+S）再降级。')
    const info = await request<Inspection>('/project-tools/inspect', 'POST', { path, expectedKind })
    setFile({ ...info, path })
  })
  async function downgrade() {
    if (!file || !selected) return
    const outputPath = directory ? directory.replace(/[\\/]$/, '') + '/' +
      basename(file.path).replace(/\.[^.]+$/, '_AE' + selected.year + '$&') : undefined
    setReceipt(await request<Receipt>('/project-tools/downgrade', 'POST', {
      inputPath: file.path, outputPath, targetVersion: selected.major, expectedKind,
    }))
  }
  return <section className="ae-tool-card project-card" aria-label={title}>
    <h3><Icon name={preset ? 'spark' : 'file'} />{title} <small>.{kind}</small></h3>
    <div className="project-actions">
      <IconButton icon="folder" label={'选择 .' + kind} disabled={busy} onClick={choose(false)}>选择 .{kind}</IconButton>
      {!preset && <button type="button" disabled={busy} onClick={choose(true)}>使用当前工程</button>}
    </div>
    {file && <>
      <div className="project-summary">
        <strong data-tip={file.path}>{basename(file.path)}</strong>
        <span>原版本 · {file.version.label}</span>
      </div>
      <Warnings items={receipt?.warnings ?? file.warnings} />
      {choices.length > 0 ? <>
        <label className="project-field">目标 AE 版本
          <select value={selected.major} disabled={busy}
            onChange={event => { setTarget(Number(event.target.value)); setReceipt(undefined) }}>
            {choices.map(v => <option key={v.major} value={v.major}>{v.label}</option>)}
          </select>
        </label>
        {!receipt && <span>只改已保存文件的格式版本。新版特性可能失效，旧版可能无法打开。</span>}
        <div className="project-destination">
          <span>{directory || '原文件目录'}</span>
          {destination('选择降级' + label + '输出目录', '另选目录')}
        </div>
        <span>生成副本，不覆盖原文件。</span>
        <IconButton icon="download" className="primary" label={generate} disabled={busy || !!receipt}
          onClick={run('正在生成副本…', downgrade)}>{generate}</IconButton>
      </> : versions.length > 0 && <Notice>没有可确认更低的目标版本。</Notice>}
    </>}
    {status}
    {receipt && <>
      <div className="project-result" role="status">
        <strong>已生成 · {receipt.targetVersion.label}</strong>
        <span>{receipt.outputPath}</span>
      </div>
      {reveal(receipt.outputPath, '打开所在位置')}
    </>}
  </section>
}

export function ProjectTools(props: Props) {
  const [versions, setVersions] = useState<Target[]>([])
  const [failure, setFailure] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setFailure('')
    void props.request<Target[]>('/project-tools/versions').then(list => {
      if (active) setVersions(list)
    }).catch(error => { if (active) setFailure(errorText(error)) })
    return () => { active = false }
  }, [props.request, attempt])
  return <div className="project-tools">
    <PackageCard {...props} />
    {failure && <div><Notice error>{failure}</Notice>
      <button type="button" onClick={() => setAttempt(n => n + 1)}>重试获取 AE 版本</button></div>}
    <DowngradeCard {...props} versions={versions} />
    <DowngradeCard {...props} versions={versions} preset />
  </div>
}
