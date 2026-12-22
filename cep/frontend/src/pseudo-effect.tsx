import { useMemo, useRef, useState } from 'react'
import type { Adapter } from './types'
import { errorText, IconButton, Notice, ToggleButton } from './ui'
import './tools.css'

type Control = { name: string; kind: 'slider' | 'angle' | 'checkbox'; value: number }
type Preset = { name: string; code: string; controls: Control[] }
type Targets = {
  token: string; expression?: string
  properties: { id: string; layer: string; name: string; canExpress: boolean; hasExpression: boolean }[]
}
type Props = { host?: Adapter['host']; refresh?: (source?: 'afterWrite') => void }

const slider = (name: string, value: number): Control => ({ name, kind: 'slider', value })
const examples: Preset[] = [
  { name: '随机摆动', code: 'wiggle({{频率}}, {{振幅}})', controls: [slider('频率', 2), slider('振幅', 20)] },
  { name: '连续旋转', code: 'value + (time - inPoint) * {{每秒角度}} * ({{反向}} ? -1 : 1)',
    controls: [{ name: '每秒角度', kind: 'angle', value: 90 }, { name: '反向', kind: 'checkbox', value: 0 }] },
  { name: '呼吸闪烁', code: 'value - {{深度}} * (1 - Math.cos((time - inPoint) * {{频率}} * 2 * Math.PI)) / 2',
    controls: [slider('深度', 50), slider('频率', 1)] },
]
const storageKey = 'aelocalizer-cep-pseudo-effects-v1'

function loadPresets(): Preset[] {
  const presets: Preset[] = JSON.parse(localStorage.getItem(storageKey) || '[]')
  if (!Array.isArray(presets) || !presets.every(p => typeof p?.name === 'string' && typeof p.code === 'string' &&
    Array.isArray(p.controls) && p.controls.every(c => typeof c?.name === 'string' &&
      ['slider', 'angle', 'checkbox'].includes(c.kind) && Number.isFinite(c.value)))) {
    throw new Error('本机伪效果预设格式无效，无法保存修改。')
  }
  return presets
}

const validName = (name: string) => name.length <= 40 && /\S/.test(name) && !/[{}\x00-\x1f]/.test(name)

export function PseudoEffectMaker({ host, refresh }: Props) {
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const [saved, setSaved] = useState<Preset[]>(() => {
    try { return loadPresets() }
    catch (error) { console.warn('读取伪效果预设失败', error); return [] }
  })
  const [draft, setDraft] = useState(examples[0])
  const [source, setSource] = useState('example-0')
  const [parameter, setParameter] = useState('')
  const [targets, setTargets] = useState<Targets>()
  const [replace, setReplace] = useState(false)
  const [busy, setBusy] = useState(false)
  const editor = useRef<HTMLTextAreaElement>(null)
  const { properties: selected = [], expression, token } = targets ?? {}
  const conflicts = selected.some(row => row.hasExpression)
  const title = draft.name.trim()
  const byKey = useMemo(() => new Map(saved.map(p => ['saved-' + p.name, p])), [saved])
  const existing = byKey.get('saved-' + title), active = byKey.get(source)
  const duplicate = !!existing && active !== existing
  const invalid = !validName(title) || !draft.code.trim() || !draft.controls.length || draft.controls.length > 32 ||
    draft.controls.some(c => !validName(c.name) || !Number.isFinite(c.value))

  function edit(change: Partial<Preset>) {
    setDraft({ ...draft, ...change })
    setNotice(undefined)
  }
  function choose(key: string) {
    const preset = byKey.get(key) ?? examples.find((_, i) => 'example-' + i === key)
    edit(preset ?? { name: '', code: '', controls: [] })
    setSource(key)
    setParameter('')
    setReplace(false)
  }
  function changeCode(code: string, value = 1) {
    const previous = new Map(draft.controls.map(c => [c.name, c]))
    const names = new Set((code.match(/\{\{[^{}]+\}\}/g) || []).map(item => item.slice(2, -2)))
    edit({ code, controls: Array.from(names, name => previous.get(name) ?? slider(name, value)) })
  }
  function insert() {
    const area = editor.current!
    const { selectionStart: start, selectionEnd: end } = area
    const value = Number(area.value.slice(start, end).trim() || '1')
    area.setRangeText('{{' + parameter.trim() + '}}', start, end, 'end')
    changeCode(area.value, Number.isFinite(value) ? value : 1)
    setParameter('')
    area.focus()
  }
  function persist(remove: boolean) {
    try {
      const current = loadPresets()
      const name = remove ? active?.name : title
      if (JSON.stringify(current.find(p => p.name === name)) !== JSON.stringify(remove ? active : existing)) {
        setSaved(current)
        setSource('new')
        throw new Error('同名预设已在其他面板更改，请重新选择。')
      }
      const items = current.filter(p => p.name !== name)
      if (!remove) items.unshift({ ...draft, name: title })
      localStorage.setItem(storageKey, JSON.stringify(items))
      setSaved(items)
      setSource(remove ? 'new' : 'saved-' + title)
      setNotice({ text: remove ? '已删除预设，编辑内容仍保留。' : '已保存「' + title + '」' })
    } catch (error) { setNotice({ text: errorText(error), error: true }) }
  }
  async function run(write: boolean) {
    if (!host || busy) return
    setBusy(true)
    setNotice(undefined)
    try {
      if (!write) {
        setTargets(undefined)
        setReplace(false)
        const result = await host<Targets>('toolSelection', { scope: 'expression', includeExpression: true })
        const properties = result.properties.filter(row => row.canExpress)
        setTargets({ ...result, properties })
        if (!properties.length) throw new Error('请在时间线选中可添加表达式的属性。')
      } else if (token) {
        const { applied, controlsCreated } = await host<{ applied: number; controlsCreated: number }>('applyExpression', {
          token, preset: 'pseudo', effectName: title, code: draft.code, controls: draft.controls, replace, bindSliders: true,
        })
        setNotice({ text: '已绑定 ' + applied + ' 个属性，在效果控件中新增 ' + controlsCreated + ' 个控件。' })
        setTargets(undefined)
        refresh?.('afterWrite')
      }
    } catch (error) {
      const stale = (error as { code?: string })?.code === 'stale_selection'
      if (stale) setTargets(undefined)
      setNotice({ text: stale ? 'AE 选区已变化，请重新读取属性。' : errorText(error), error: true })
    } finally { setBusy(false) }
  }

  return <section className="pseudo-maker" aria-label="伪效果制作器">
    <fieldset disabled={busy}>
      <div className="pseudo-actions">
        <select aria-label="伪效果预设" value={source} onChange={e => choose(e.target.value)}>
          <option value="new">自定义</option>
          <optgroup label="示例">{examples.map((p, i) => <option key={p.name} value={'example-' + i}>{p.name}</option>)}</optgroup>
          {!!saved.length && <optgroup label="我的预设">{saved.map(p => <option key={p.name} value={'saved-' + p.name}>{p.name}</option>)}</optgroup>}
        </select>
        <IconButton icon="save" label="保存伪效果预设" disabled={invalid || duplicate}
          onClick={() => persist(false)}>{existing && active === existing ? '更新预设' : '保存预设'}</IconButton>
        {active && <IconButton icon="trash" label={'删除预设「' + active.name + '」'} onClick={() => persist(true)} />}
      </div>
      {duplicate && <Notice>预设已存在，请换名或选择已有预设编辑。</Notice>}
      <label>效果名称<input value={draft.name} maxLength={40} placeholder="输入名称"
        onChange={e => edit({ name: e.target.value })} /></label>
      <label>AE 表达式<textarea ref={editor} rows={4} value={draft.code} spellCheck={false}
        placeholder="粘贴表达式，选中要调整的数值后插入控件" onChange={e => changeCode(e.target.value)} /></label>
      <div className="pseudo-actions">
        <input aria-label="新控件名称" value={parameter} placeholder="新控件名称" maxLength={40} onChange={e => setParameter(e.target.value)} />
        <IconButton icon="add" label="在表达式选区插入控件" disabled={!validName(parameter)} onClick={insert}>插入控件</IconButton>
      </div>
      {!draft.controls.length && <small>选中表达式里的数值后插入控件，或输入「{'{{控件名}}'}」。</small>}
      {draft.controls.length > 32 && <Notice error>每个效果最多 32 个控件。</Notice>}
      {draft.controls.slice(0, 32).map(c => {
        function update(change: Partial<Control>) {
          edit({ controls: draft.controls.map(row => row === c ? { ...c, ...change } : row) })
        }
        return <div className="pseudo-control" key={c.name}>
          <span>{c.name}</span>
          <select aria-label={c.name + '类型'} value={c.kind} onChange={e => update({ kind: e.target.value as Control['kind'],
            value: e.target.value === 'checkbox' ? Number(!!c.value) : c.value })}>
            <option value="slider">滑块</option><option value="angle">角度</option><option value="checkbox">复选框</option>
          </select>
          {c.kind === 'checkbox' ? <input type="checkbox" aria-label={c.name} checked={!!c.value} onChange={e => update({ value: Number(e.target.checked) })} /> :
            <input type="number" step="any" aria-label={c.name + '默认值'} value={Number.isFinite(c.value) ? c.value : ''}
              onChange={e => update({ value: e.target.valueAsNumber })} />}
        </div>
      })}
      <div className="pseudo-actions">
        <IconButton icon="scan" label="读取所选属性" disabled={!host} onClick={() => void run(false)}>读取所选属性</IconButton>
        {expression && <button type="button" onClick={() => changeCode(expression)}>载入已有表达式</button>}
        {conflicts && <ToggleButton pressed={replace} onPressedChange={setReplace}>覆盖已有</ToggleButton>}
        <IconButton className="primary" icon="apply" label="创建并绑定效果"
          disabled={!host || !token || !selected.length || invalid || (conflicts && !replace)} onClick={() => void run(true)}>创建并绑定</IconButton>
      </div>
      {selected.length > 0 && <ul className="ae-tool-properties">{selected.map(p => <li key={p.id}>{p.layer} · {p.name}</li>)}</ul>}
    </fieldset>
    {notice && <Notice error={notice.error}>{notice.text}</Notice>}
  </section>
}
