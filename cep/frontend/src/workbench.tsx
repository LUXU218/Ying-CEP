import { covers as art } from './covers'
import { useEffect, useRef, useState } from 'react'
import { readPreference, readJsonPreference, writePreference } from './preferences'
import { useProjectTimerSnapshot } from './project-timer'
import type { Selection } from './types'
import type { MediaPage } from './media'
import type { ToolTab } from './tools'

const shapes = {
  home:'M3 10 12 3l9 7v9a2 2 0 0 1-2 2h-4v-7H9v7H5a2 2 0 0 1-2-2Z',
  matte:'M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3m-8 0H5a2 2 0 0 1-2-2v-3 M15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM6.8 18c.6-4.6 9.8-4.6 10.4 0',
  curve:'M5 17C6 10 11 6 17 5M2.5 17h4.5v4.5H2.5zM17 2.5h4.5V7H17zM5 16V6m-2-2a2 2 0 1 0 4 0 2 2 0 1 0-4 0ZM8 19h9m0 0a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z',
  assets:'M2.5 8V5.5A1.5 1.5 0 0 1 4 4h5l2.5 3H20a1.5 1.5 0 0 1 1.5 1.5V18a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2ZM3 10h18',
  enhance:'M10.5 4c.8 6.1 2.9 8.2 8 9-5.1.8-7.2 2.9-8 8-.8-5.1-2.9-7.2-8-8 5.1-.8 7.2-2.9 8-9ZM18.5 2v6m-3-3h6',
  subtitle:'M4.5 4.5h15a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2ZM6 11h5m3 0h4M6 15h2m3 0h7',
  audio:'M2.5 10v4M6.3 6v12M10.1 3v18M13.9 8v8m3.8-11v14m3.8-9v4',
  split:'M8.1 8.1 20 20M8.1 15.9 20 4M9 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  layers:'M4 13V5a1 1 0 0 1 1-1h8m3 0h4v4M4 16v4h4m3-8 5-3 5 3-5 3-5-3Zm0 4 5 3 5-3',
  localize:'M2 6h12M8 3v3m3 0C10 12 7 15 2.5 17M5 9c1.3 3 3 4.5 5.6 6M12 21l4.8-12 4.7 12M13.6 17h6.5',
  effect:'M3.5 19 15 7.5l2.5 2.5L6 21.5ZM12 10.5l2.5 2.5M7 2v6M4 5h6M19 14v6m-3-3h6m-2-15v3m-1.5-1.5h3',
  preset:'M5 3H9a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm12.5-.8 4.3 4.3-4.3 4.3-4.3-4.3ZM3 14h7v7H3zm11 0h7v7h-7z',
  expression:'m7.5 7-5 5 5 5m9-10 5 5-5 5M14 4l-4 16',
  layer:'m3 8 9-5 9 5-9 5ZM3 12l9 5 9-5M3 16l9 5 9-5',
  project:'m3 7 9-5 9 5v10l-9 5-9-5Zm0 0 9 5 9-5m-9 5v10M7.5 4.5l9 5V14',
  lesson:'M3 4h6a3 3 0 0 1 3 3v14c0-2-1-3-3-3H3ZM21 4h-6a3 3 0 0 0-3 3v14c0-2 1-3 3-3h6Z',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l4 2',
  export:'M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5M12 14V3m-4.5 4.5L12 3l4.5 4.5',
  link:'M10 13.5a4 4 0 0 0 5.9.6L20 10a4.2 4.2 0 1 0-6-6l-2 2m0 12-2 2a4.2 4.2 0 0 1-6-6l4.1-4.1a4 4 0 0 1 5.9.6',
  tasks:'M3 5.5 4.6 7 7 4m4 2h10M3 12l1.6 1.5L7 10.5M11 12.5h10M3 18.5 4.6 20 7 17m4 2h10',
  search:'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-1.5 5.5 5 5',
  history:'M3 5v5h5M3 10a9 9 0 1 1 1.9 8M12 7.5V12l3 2',
  settings:'M9.2 4l.6-2h4.4l.6 2 2.4 1.4 2-.5 2.2 3.8-1.5 1.6v3.4l1.5 1.6-2.2 3.8-2-.5-2.4 1.4-.6 2H9.8l-.6-2-2.4-1.4-2 .5-2.2-3.8 1.5-1.6v-3.4L2.6 8.7l2.2-3.8 2 .5ZM15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 1 1 6.6 0Z',
  panel:'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM8 4v16M3 9h5',
  theme:'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM3 16l6-6 5 5 2-2 5 5M17 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z',
  comp:'M3 4h18v16H3zM3 8h18m-14-4v4m4-4v4m4-4v4m-4 4 4 2-4 2z',
  pin:'m13 3 8 8m-7-7-6 6-3.3 1 8.3 8.3 1-3.3 6-6M9 15l-6 6',
  arrow:'M6 18 18 6M7 6h11v11',right:'m9 5 7 7-7 7',down:'m5 9 7 7 7-7',back:'M19 12H5m6-6-6 6 6 6',
  close:'M5.5 5.5 18.5 18.5m0-13-13 13',edit:'m4 16 12-12a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L8 20l-5 1ZM14 6l4 4',
  plus:'M4 12h16M12 4v16',check:'m4 13 5 5L20 6',star:'m12 2 3 6.5 7 .8-5.2 5 1.5 7-6.3-3.5-6.3 3.5 1.5-7-5.2-5 7-.8Z',
  organize:'M2 19V6a2 2 0 0 1 2-2h5l2.5 3H20a2 2 0 0 1 2 2v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1ZM7 11h10M7 15h6',
  expand:'M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6',
  pause:'M8 5v14M16 5v14', folder:'M2 18V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Zm0-8h20',
  grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  video:'M3 4h18v16H3ZM7 4v16M17 4v16M3 9h4m10 0h4M3 15h4m10 0h4',
  sliders:'M4 7h4m5 0h7M4 17h7m5 0h4M13 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm3 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z',
  play:'M7 4v16l13-8Z', target:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM12 1v6m0 10v6M1 12h6m10 0h6'
}

export function Glyph({ name, size = 17 }: { name: keyof typeof shapes; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><path d={shapes[name]} /></svg>
}

const items = {
  matte:['AI 抠图','人物与主体','媒体','新抠图','局部修补','指定帧重抠'],
  curve:['曲线缓动','关键帧预设','动画','读取曲线','曲线预设'],
  assets:['素材库','浏览与导入','资源','文件夹','素材预览','导入时间线'],
  enhance:['视频增强','超分与补帧','媒体','超分辨率','去重补帧','画面对比'],
  localize:['实时汉化','效果与参数','资源','插件汉化','词典','脚本汉化'],
  preset:['预设库','预览与应用','资源','动效预览','参考图','保存预设'],
  effect:['效果库','效果与参数','资源','查找效果','对比预览','应用效果'],
  expression:['表达式','动画控制','动画','表达式库','插入表达式','绑定控件'],
  subtitle:['字幕翻译','转写与翻译','媒体','语音转写','翻译字幕','导入字幕'],
  audio:['音频分离','人声与伴奏','媒体','人声分离','提取音轨','检测节拍'],
  split:['自动分段','镜头切分','媒体','检测镜头','图层分段'],
  layers:['智能拆图','图层与补图','媒体','主体分离','补全背景','导出 PSD'],
  layer:['图层工具','排列与对齐','动画','排列图层','锚点','复制图层'],
  project:['工程工具','打包与降级','工程','打包工程','工程降级','预设降级'],
  lesson:['教程','在线跟练','资源','B 站','抖音'],
  export:['快速导出','输出成片','工程','合成导出','工作区导出'],
  link:['软件联动','跨软件协作','工程','Blender','Photoshop','PR / 剪映'],
  organize:['整理工程','项目素材归类','工程','文件夹','素材分类','整理素材','按格式排列']
} as const
const labels = {matte:'抠图',curve:'曲线',assets:'素材',enhance:'增强',subtitle:'字幕',audio:'音频',split:'分段',layers:'拆图',localize:'汉化',effect:'效果',preset:'预设',expression:'表达式',layer:'图层',project:'工程',lesson:'教程',link:'联动',organize:'整理',export:'导出'}
const aliases: Partial<Record<DeskId, string>> = {matte:'抠像 去背景 蒙版 追踪 抠图 matte roto',curve:'贝塞尔 关键帧 ease curve',assets:'视频 图片 资源 library',enhance:'插帧 补帧 超分 修复 放大 增强',subtitle:'语音 识别 翻译 字幕',split:'切片 切割 分割 分段',audio:'分轨 分离 音频',layers:'拆图 分层',project:'打包 降级',localize:'中文 插件汉化 实时汉化'}
export type DeskId = keyof typeof items
export const deskName = (id: DeskId) => items[id][0]
export const mediaIds = { enhance: 'enhance', matte: 'matte', layers: 'layers', audio: 'audio', subtitles: 'subtitle', scene: 'split', export: 'export' } satisfies Record<MediaPage, DeskId>
export const toolIds = { layers: 'layer', expression: 'expression', organize: 'organize', project: 'project' } satisfies Record<ToolTab, DeskId>
export const deskStyles = { a: '星轨', b: '剪辑台', c: '绯樱' }
export type DeskStyle = keyof typeof deskStyles
export type Recent = { id: DeskId; at: number }
export const shortcuts = Object.keys(items) as DeskId[]
const defaultPins: DeskId[] = ['matte', 'curve', 'assets', 'enhance']
const key = 'ying-workbench-'
const pad = (value: number) => String(value).padStart(2, '0')
const clock = (date: Date) => pad(date.getHours()) + ':' + pad(date.getMinutes())
const elapsed = (time: number) => [Math.floor(time / 3600), Math.floor(time / 60) % 60, Math.floor(time % 60)].map(pad).join(':')
function age(now: Date, at: number) {
  const minutes = Math.floor((now.getTime() - at) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return minutes + ' 分钟前'
  return minutes < 1440 ? Math.floor(minutes / 60) + ' 小时前' : Math.floor(minutes / 1440) + ' 天前'
}

function useMinute() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    let timer: number
    const tick = () => {
      setNow(new Date())
      window.clearTimeout(timer)
      timer = window.setTimeout(tick, 60000 - Date.now() % 60000)
    }
    tick()
    window.addEventListener('focus', tick)
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', tick) }
  }, [])
  return now
}

function readRecent() {
  const saved = readJsonPreference<Recent[]>(key + 'recent')
  return Array.isArray(saved) ? saved.filter(r => r && shortcuts.includes(r.id) && Number.isFinite(r.at)) : []
}

export function useDesk() {
  const [style, setStyle] = useState<DeskStyle>(() => {
    const current = readPreference(key + 'style')
    return current === 'b' || current === 'c' ? current : 'a'
  })
  const [pins, setPins] = useState<DeskId[]>(() => {
    const saved = readJsonPreference<DeskId[]>(key + 'pins')
    return Array.isArray(saved) ? [...new Set(saved.filter(id => shortcuts.includes(id)))].slice(0, 8) : defaultPins
  })
  const [recent, setRecent] = useState(readRecent)
  useEffect(() => {
    function update(event: StorageEvent) {
      if (event.key === key + 'recent') setRecent(readRecent())
    }
    window.addEventListener('storage', update)
    return () => window.removeEventListener('storage', update)
  }, [])
  function choose(value: DeskStyle) {
    writePreference(key + 'style', value)
    setStyle(value)
  }
  function savePins(ids: DeskId[]) {
    writePreference(key + 'pins', JSON.stringify(ids))
    setPins(ids)
  }
  function pin(id: DeskId) {
    if (pins.includes(id)) savePins(pins.filter(item => item !== id))
    else if (pins.length < 8) savePins([...pins, id])
  }
  function record(id?: DeskId) {
    const entries = id ? [{ id, at: Date.now() }, ...recent.filter(r => r.id !== id)] : []
    writePreference(key + 'recent', JSON.stringify(entries))
    setRecent(entries)
  }
  return { style, choose, pins, pin, recent, record, reset: () => savePins(defaultPins) }
}

export function DeskStyles({ desk, plain }: { desk: ReturnType<typeof useDesk>; plain: boolean }) {
  const labels = plain ? { a: '网格', b: '分组', c: '侧栏' } : deskStyles
  return <div className="desk-styles" role="group" aria-label="工作台样式">
    {(Object.keys(deskStyles) as DeskStyle[]).map(id => <button key={id} aria-pressed={desk.style === id}
      onClick={() => desk.choose(id)}>{labels[id]}</button>)}
  </div>
}

type DeskProps = {
  plain: boolean
  desk: ReturnType<typeof useDesk>
  selection: Selection | null
  open: (id: DeskId) => void
  settings: () => void
  openQuick?: () => void
  backdrop?: () => void
  refresh: () => void
  refreshing: boolean
  menu: () => void
}

export function Home({ desk, plain, selection, open, settings, refresh, refreshing, menu, openQuick, backdrop }: DeskProps) {
  const { style, pins, pin, recent } = desk
  const comp = selection?.composition
  const [cover, setCover] = useState(() => Number(readPreference(key + 'cover-' + style) ?? (style === 'c' ? 2 : 0)))
  const [mode, change] = useState<'normal' | 'pin' | 'recent' | 'all'>('normal')
  const [query, find] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const now = useMinute()
  const q = query.trim().toLowerCase()
  const results = shortcuts.filter(id => [id, labels[id], ...items[id], aliases[id]].join(' ').toLowerCase().includes(q))
  const displayed = q ? results : mode === 'recent' ? recent.map(r => r.id) : mode === 'normal'
    ? shortcuts.filter(id => id !== 'organize' && id !== 'link' && !pins.includes(id)) : shortcuts
  const editing = mode === 'pin'
  const names = { normal: '工具箱', pin: '编辑常用工具', recent: '最近使用', all: '全部工具' }
  const sections = ['媒体', '动画', '资源', '工程']
  function nextCover() {
    const next = (cover + 1) % art.length
    setCover(next)
    writePreference(key + 'cover-' + style, String(next))
  }
  function back() { find(''); change('normal') }
  function choose(id: DeskId) { if (editing) pin(id); else open(id) }
  const heading = <div className="desk-brand">
    <button className="desk-logo" onClick={menu} aria-label="快捷导航">
      <svg className="mark" aria-hidden="true" width="24" height="24" viewBox="0 0 32 32" fill="currentColor"><path d="M2 6.5 9.8 2v24L2 30.4zm10 2L19.8 4v18.5L12 27zm10-2L30 2v12l-8 4.6z"/><path d="M25 18c.7 4.2 2.2 5.6 6.6 6.5-4.4.8-5.9 2.3-6.6 6.5-.8-4.2-2.4-5.7-6.6-6.5 4.2-.9 5.8-2.3 6.6-6.5Z"/></svg>
      <b>映</b> AeLocalizer
    </button>
    <div>{openQuick && <button aria-label="快找效果与脚本（Ctrl+Space）" data-tip="快找效果与脚本（Ctrl+Space）" onClick={openQuick}><Glyph name="search" /></button>}
      {(backdrop || art.length > 1) && <button aria-label={plain ? '切换主题' : backdrop ? '更换壁纸' : '更换封面'}
        onClick={backdrop || nextCover}><Glyph name="theme" /></button>}
      <button aria-label="设置" onClick={settings}><Glyph name="settings" /></button></div>
  </div>
  const time = <div className="desk-clock"><time>{clock(now)}</time>
    <small>{now.getMonth() + 1}月{now.getDate()}日{style !== 'c' && ' · 周' + '日一二三四五六'[now.getDay()]}</small></div>
  const project = <button className="desk-comp" disabled={refreshing} onClick={() => refresh()} aria-label="刷新当前合成" title={comp?.name}>
    <strong className="ellipsis">{comp?.name ?? (selection ? '未打开合成' : '正在连接')}</strong>
    {comp && <small>{comp.width && comp.height ? comp.width + ' × ' + comp.height + '  ·  ' : ''}
      {Number((1 / comp.frameDuration).toFixed(2))} 帧/秒</small>}
  </button>
  const recentRows = (rows: Recent[]) => <div className="desk-recent">{rows.map(({ id, at }) =>
    <button key={id} onClick={() => open(id)} data-id={id}>
      <i><Glyph name={id} /></i><strong>{style === 'b' && mode === 'normal' ? labels[id] : deskName(id)}</strong>
      <small>{age(now, at)}</small><Glyph name="arrow" size={14} />
    </button>)}</div>
  function tile(id: DeskId) {
    return <button key={id} data-id={id} title={deskName(id)} aria-label={deskName(id)}
      disabled={editing && pins.length >= 8 && !pins.includes(id)}
      aria-pressed={editing ? pins.includes(id) : undefined} onClick={() => choose(id)}>
      <Glyph name={id} size={19} /><span>{labels[id]}</span>{editing && pins.includes(id) && <Glyph name="check" size={12} />}
    </button>
  }
  return <div className="desk-home">
    <div className="desk-hero" data-cover={cover} style={plain || backdrop || style === 'b' || !art[cover] ? undefined : { backgroundImage: art[cover] }}>
      {heading}
      {!plain && style !== 'b' && <svg className="desk-orbit" viewBox="0 0 350 200" aria-hidden="true" preserveAspectRatio="none" fill="none" stroke="currentColor">
        <path d="M-10 158Q239 195 370 43M-50 155Q189 189 358 81" strokeWidth=".55" opacity=".48"/>
        <path d="M159 143c1.2 6 1.5 7 8 8-6.5 1-6.8 1.8-8 8-1.2-6.2-1.5-7-8-8 6.5-1 6.8-2 8-8Z" stroke="none" fill="currentColor"/>
      </svg>}
      <div className="desk-meta">{time}{project}</div>
      {!plain && style === 'b' && <div className="desk-reel" aria-hidden="true">{art.map((_, i) =>
        <i key={i} style={{ backgroundImage: art[(i + cover) % art.length] }} />)}</div>}
    </div>
    <div className="desk-body">
      <label className="desk-search"><Glyph name="search" />
        <input id="desk-search" ref={search} aria-label="搜索工具" placeholder="搜索工具或操作" value={query}
          onChange={e => find(e.target.value)} onKeyDown={event => {
            if (event.key === 'Escape') back()
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && results.length) choose(results[0])
          }} />
        {query ? <button aria-label="清空搜索" onClick={() => { find(''); search.current?.focus() }}><Glyph name="close" /></button> : <kbd>Ctrl K</kbd>}
      </label>
      {mode === 'normal' && !q && <>
        <section className="desk-pins">
          <h2>常用工具<button onClick={() => change('pin')}><Glyph name="sliders" size={14} />编辑</button></h2>
          {!!pins.length && <div>{pins.map(id => <button key={id} data-id={id} onClick={() => open(id)}>
            {!plain && defaultPins.includes(id) ? <i className="desk-gem" aria-hidden="true" /> : <Glyph name={id} size={plain ? 23 : 31} />}
            <span>{deskName(id)}{style === 'b' && <small>{items[id][1]}</small>}</span></button>)}</div>}
        </section>
        <section className="desk-history">
          <h2>最近使用{recent.length > 0 && <button onClick={() => change('recent')}>全部<Glyph name="right" size={13} /></button>}</h2>
          {recent.length ? recentRows(recent.slice(0, style === 'b' ? 4 : 3)) : <small>暂无使用记录</small>}
        </section>
      </>}
      <section className="desk-tools">
        <h2>{q ? '搜索结果' : names[mode]}{editing && '  ' + pins.length + '/8'}
          {editing && <button onClick={desk.reset}>恢复默认</button>}
          {mode === 'recent' && !q && !!recent.length && <button onClick={() => desk.record()}>清空记录</button>}
          {mode === 'normal' && !q ? <button onClick={() => change('all')}>全部 {shortcuts.length}<Glyph name="right" size={13}/></button>
            : <button onClick={back}>{editing ? '完成' : '返回'}</button>}</h2>
        {!displayed.length ? <small>{q ? '没有匹配的工具' : '暂无使用记录'}</small>
          : mode === 'recent' && !q ? recentRows(recent)
          : style === 'b' && mode === 'normal' && !q ? sections.map(section =>
            <div className="desk-group" key={section}><small>{section}</small>
              <div>{shortcuts.filter(id => items[id][2] === section).map(tile)}</div></div>)
          : <div className="desk-grid">{displayed.map(tile)}</div>}
      </section>
    </div>
  </div>
}

export function DeskFooter({ home, open, tasks, running, timer }: {
  home: boolean; open: DeskProps['open']; tasks: () => void; running: number; timer: () => void
}) {
  const now = useMinute()
  const { sessionSeconds, paused, error, warning } = useProjectTimerSnapshot()
  return <footer className="desk-footer">
    <button onClick={timer} title={error || warning || '工程计时'} aria-label="工程计时">
      <Glyph name={paused ? 'pause' : 'clock'} size={14} />
      {!home && <time>{clock(now)}</time>}<span>工程</span><b>{elapsed(sessionSeconds)}</b>{(error || warning) && ' !'}
    </button>
    <button onClick={() => open('organize')}><Glyph name="organize" size={15} />整理工程</button>
    <button onClick={() => open('link')}><Glyph name="link" size={15} />联动</button>
    <button onClick={tasks}><Glyph name="tasks" size={15} />任务{running || ''}</button>
  </footer>
}

export function TimerControls() {
  const { currentProjectTotal, todayTotal, paused, togglePause, error, warning } = useProjectTimerSnapshot()
  return <div className="timer-details">
    <span>当前工程 <b>{elapsed(currentProjectTotal)}</b></span>
    <span>今天 <b>{elapsed(todayTotal)}</b></span>
    <button onClick={togglePause}>{paused ? '继续计时' : '暂停计时'}</button>
    {(error || warning) && <small>{error || warning}</small>}
  </div>
}
