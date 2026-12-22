import { useMemo, useState } from 'react'
import type { Adapter, Job, Selection } from './types'
import { errorText, Icon, IconButton, Notice } from './ui'
import { extensionDirectory, localFileUrl } from './legacy-runtime'
import './studio.css'

const modes = { split: '抠图补背景', cutout: '仅抠图', erase: '移除主体', character: '角色拆分' }
const views = { foreground: '分层', background: '背景', mask: '蒙版', original: '原图' }
type Mode = keyof typeof modes
type Receipt = { directory: string; psd: string; mode: Mode }
type Environment = ReturnType<typeof environment>
type Cep = { cep_node?: { require(id: string): any }; __adobe_cep__?: {
  getSystemPath(name: string): string; evalScript(code: string, cb: (result: string) => void): void
} }

function environment() {
  const { cep_node: node, __adobe_cep__: cep } = window as unknown as Cep
  if (!node || !cep) throw new Error('请在 AE 面板中使用本机联动。')
  const root = extensionDirectory(cep.getSystemPath('extension'))
  const path = node.require('path'), fs = node.require('fs')
  const install = node.require(path.join(root, 'local', 'install-paths.cjs')).resolveInstallPaths({ cepRoot: root })
  if (!install.configValid) throw new Error(install.configError)
  const directory = path.join(install.workspaceRoot, 'layers')
  return { node, cep, path, fs, root, directory, install }
}

function processFile({ node, path, root, fs }: Environment, script: string, args: string[], status: (value: string) => void) {
  const engine = path.join(root, 'runtime', 'node', 'node.exe')
  const entry = path.join(root, 'integrations', script)
  if (!fs.existsSync(engine) || !fs.existsSync(entry)) throw new Error('未安装对应的本机联动组件。')
  return new Promise<string>((resolve, reject) => {
    const task = node.require('child_process').spawn(engine, [entry, ...args],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let reply = '', detail = ''
    task.stdout.setEncoding('utf8')
    task.stdout.on('data', (text: string) => { reply = (reply + text).slice(-16384) })
    task.stderr.setEncoding('utf8')
    task.stderr.on('data', (text: string) => {
      detail = (detail + text).slice(-1600)
      const line = text.trim().split(/\r?\n/).pop()
      if (line && line.length < 120 && /[\u4e00-\u9fa5]/.test(line)) status(line)
      else console.info('Ying', text)
    })
    task.once('error', reject)
    task.once('close', (code: number) => {
      if (code === 0) resolve(reply.trim())
      else reject(new Error(detail.trim().split(/\r?\n/).slice(-2).join(' ') || '处理失败，退出码 ' + code))
    })
  })
}

export async function launchIntegration(action: 'blender' | 'anchors' | 'editors' | 'scripts' | 'layers' | 'ps', file?: string) {
  const { node, path, fs, root, cep, directory } = environment()
  if (action === 'blender' || action === 'anchors') {
    const script = path.join(root, 'integrations', 'blender', action === 'blender' ? 'YingBlender.jsx' : 'YingAnchors.jsx')
    if (!fs.existsSync(script)) throw new Error('没有找到三维脚本。')
    return new Promise<void>((resolve, reject) => {
      const source = JSON.stringify(script).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
      cep.evalScript('(function(){try{var r=$.evalFile(new File(' + source + '));if(r instanceof Error)throw r;return "ok";}catch(e){return String(e);}})()',
        answer => answer === 'ok' ? resolve() : reject(new Error(answer || 'AE 无法打开三维脚本。')))
    })
  }
  let executable = 'explorer.exe'
  let target: string
  if (action === 'ps') {
    if (!file || !fs.existsSync(file)) throw new Error('PSD 文件已移动。')
    const programs = node.require('process').env.ProgramFiles
    const candidates = ['2027','2026','2025','2024','2023','2022','2021','2020'].map(y =>
      path.join(programs, 'Adobe', 'Adobe Photoshop ' + y, 'Photoshop.exe'))
    executable = candidates.find(candidate => fs.existsSync(candidate)) || ''
    if (!executable) throw new Error('未找到 Photoshop 安装目录，可手动打开导出的 PSD。')
    target = file
  } else {
    target = action === 'layers' ? file || directory : path.join(root, 'integrations',
      action === 'editors' ? 'editors/YingEditors.cmd' : '')
    if (!fs.existsSync(target)) throw new Error('没有找到对应的文件或目录。')
  }
  return new Promise<void>((resolve, reject) => {
    const child = node.require('child_process').spawn(executable, [target], { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    if (child.pid) { child.unref(); resolve() }
  })
}

export function LayerStudio({ adapter, selection, jobs }: { adapter: Adapter; selection: Selection | null; jobs: Job[] }) {
  const [mode, setMode] = useState<Mode>('split')
  const [source, setSource] = useState<'layer' | 'frame' | { file: string }>('layer')
  const [margin, setMargin] = useState(12)
  const [maskPath, setMaskPath] = useState<{ source: string; path: string }>()
  const [result, setResult] = useState<Receipt & { preview: string }>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [offset, setOffset] = useState(0)
  const [view, setView] = useState<keyof typeof views>('foreground')
  const layer = selection?.layers.length === 1 && selection.layers[0].sourcePath
  const frame = source === 'frame'
  const input = typeof source === 'object' ? source.file :
    !frame && layer && /\.(png|jpe?g|bmp|webp|tiff?|tga)$/i.test(layer) ? layer : ''
  const maskSource = mode === 'character' ? '' : input
  const mask = maskSource && maskPath?.source === maskSource ? maskPath.path : ''
  const recent = useMemo(() => maskSource && jobs.find(job => job.kind === 'matte' && job.state === 'completed' &&
    !job.options.pickFrame && !job.options.preview && job.selection.layers.length === 1 &&
    job.selection.layers[0].sourcePath === maskSource && job.selection.layers[0].mediaMode === 'direct')
    ?.results?.[0]?.artifacts?.find(item => item.mediaType === 'image'), [jobs, maskSource])

  const action = (label: string, operation: () => Promise<unknown> | void) => async () => {
    if (busy) return
    setBusy(label)
    setError('')
    try { await operation() } catch (failure) { setError(errorText(failure)) }
    finally { setBusy('') }
  }
  function pick(kind: 'image' | 'folder', label: string, usePath: (path: string) => Promise<unknown> | void) {
    return action(label, async () => {
      const { paths } = await adapter.host<{ paths: string[] }>('pickFiles', { kind })
      if (paths[0]) return usePath(paths[0])
    })
  }
  function show(receipt: Receipt, { node }: Environment) {
    setResult({ ...receipt, preview: localFileUrl(node, receipt.directory) + '/' })
    setView(receipt.mode === 'erase' ? 'background' : 'foreground')
    setOffset(0)
  }
  function latest() {
    const env = environment(), { fs, path, directory } = env
    let newest = 0, last = ''
    for (const name of fs.existsSync(directory) ? fs.readdirSync(directory) : []) {
      if (!/^ying-[a-z0-9]+$/i.test(name)) continue
      const dir = path.join(directory, name), file = path.join(dir, 'layers.json')
      if (!fs.existsSync(file)) continue
      const time = fs.statSync(file).mtime.getTime()
      if (time > newest && fs.existsSync(path.join(dir, 'layers.psd'))) { newest = time; last = dir }
    }
    if (!last) throw new Error('还没有拆图成品。')
    const { mode } = JSON.parse(fs.readFileSync(path.join(last, 'layers.json'), 'utf8'))
    show({ mode, directory: last, psd: path.join(last, 'layers.psd') }, env)
  }
  const run = action('准备图片', async () => {
    const env = environment(), { path, install } = env
    if (mode === 'character') {
      const info = JSON.parse(await processFile(env, 'character/character.cjs',
        ['--status', path.join(install.mediaModelsRoot, 'character')], setBusy))
      if (!info.runtime) throw new Error('请先在模型管理器中安装 AI 高帧率补帧运行库。')
      if (!info.ready && !window.confirm('首次使用角色拆分需从官方源下载约 13.4 GB 模型及运行依赖。支持断点续传，继续处理？')) return
    }
    const generate = async (image: string) => {
      const args = [image, mode, String(margin)]
      if (mask) args.push(mask)
      show(JSON.parse(await processFile(env, 'layers/run.cjs', args, setBusy)), env)
    }
    if (!frame) return generate(input)
    const { paths } = await adapter.request<{ paths: string[] }>('/workspace/paths', 'POST', { count: 1, extension: 'png' })
    const image = paths[0]
    if (!image) throw new Error('未能分配当前帧临时截图路径。')
    try {
      const captured = await adapter.host<{ path?: string }>('capturePresetFrame', { sampleKind: 'currentFrame', outputPath: image })
      await generate(captured?.path || image)
    } finally {
      await adapter.request('/workspace/paths/release', 'POST', { paths: [image], remove: true }).catch(err => {
        console.warn('释放智能拆图当前帧临时文件失败', err)
      })
    }
  })
  const disabled = Boolean(busy)
  return <div className="ying-studio">
    <section className="card studio-source">
      <div className="card-heading"><h2>图片来源</h2>
        <button disabled={disabled} onClick={action('读取成品', latest)}><Icon name="clock" />最近成品</button></div>
      <div className="studio-inputs" role="group" aria-label="图片来源">
        <button disabled={disabled} aria-pressed={source === 'layer'} onClick={() => setSource('layer')}><Icon name="layers" />源图层</button>
        <button disabled={disabled} aria-pressed={typeof source === 'object'}
          onClick={pick('image', '选择图片', file => setSource({ file }))}><Icon name="folder" />打开图片</button>
        <button disabled={disabled || !!selection?.detached} aria-pressed={frame} onClick={() => setSource('frame')}><Icon name="playhead" />合成当前帧</button>
      </div>
      {!frame && <div className="studio-file" title={input}>{input.split(/[\\/]/).pop() || '请选择静态图片层，或打开图片'}</div>}
      <h3 className="media-subhead">分层方式</h3>
      <div className="studio-modes">{(Object.keys(modes) as Mode[]).map(id =>
        <button key={id} aria-pressed={mode === id} disabled={disabled} onClick={() => setMode(id)}>
          <Icon name={id === 'split' ? 'layers' : id === 'character' ? 'user' : id === 'erase' ? 'hide' : 'mask'} />
          {modes[id]}
        </button>)}</div>
      {maskSource && <div className="ying-strip">
        <button disabled={disabled} aria-pressed={!mask} onClick={() => setMaskPath(undefined)}>自动选区</button>
        {recent && <button disabled={disabled} aria-pressed={mask === recent.path} onClick={() => setMaskPath({ source: input, path: recent.path })}>沿用抠图</button>}
        <button disabled={disabled} aria-pressed={!!mask && mask !== (recent && recent.path)} title={mask}
          onClick={pick('image', '选择蒙版', path => setMaskPath({ source: input, path }))}>导入蒙版</button>
      </div>}
      {(mode === 'split' || mode === 'erase') && <label className="studio-expansion">修补扩展
        <input type="range" min="0" max="32" value={margin} disabled={disabled} onChange={e => setMargin(Number(e.target.value))}/><output>{margin} px</output></label>}
      <button className="primary" disabled={disabled || (frame ? selection?.detached : !input)} onClick={run}><Icon name="layers" />{busy || '生成分层 PSD'}</button>
    </section>
    {error && <Notice error>{error}</Notice>}
    {result && <section className="card">
      <div className="card-heading"><h2>{modes[result.mode]}</h2>
        <IconButton icon="folder" label="打开成品文件夹" disabled={disabled} onClick={action('打开目录', () => launchIntegration('layers', result.directory))}/></div>
      {result.mode !== 'character' && <>
        <div className="ying-strip">{(Object.keys(views) as (keyof typeof views)[]).map(id =>
          (id !== 'background' || result.mode !== 'cutout') && <button key={id} aria-pressed={view === id} onClick={() => setView(id)}>
            {views[id]}</button>)}</div>
        <div className="ying-composite">
          {view === 'foreground' && result.mode !== 'cutout' && <img src={result.preview + 'background.png'} alt="完整背景"/>}
          <img src={result.preview + view + '.png'} alt="分层检查" style={view === 'foreground' ? { transform: 'translateX(' + offset + '%)' } : undefined}/>
        </div>
        {view === 'foreground' && <label>检查遮挡<input type="range" min="-80" max="80" value={offset} onChange={e => setOffset(Number(e.target.value))}/>
          <button onClick={() => setOffset(0)}>归位</button></label>}
      </>}
      <div className="ying-strip">
        <button disabled={disabled} className="primary" onClick={action('导入合成', () =>
          adapter.host('importLayeredPsd', { path: result.psd, cropped: result.mode === 'character',
            ...(selection && !selection.detached ? { projectSessionId: selection.project.sessionId } : {}) }))}>作为合成导入</button>
        <button disabled={disabled} onClick={action('打开 PSD', () => launchIntegration('ps', result.psd))}>发送到 PS</button>
        <button disabled={disabled} onClick={pick('folder', '输出剪辑包', output => {
          const env = environment()
          return processFile(env, 'editors/export.cjs', [env.install.workspaceRoot, output, result.directory], setBusy)
        })}>PR / 剪映</button>
      </div>
    </section>}
  </div>
}
