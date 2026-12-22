import type { BrushAction, PaintRange, PaintStroke } from './brush-link'

type RegionSeed = { index: number; point: [number, number]; tolerance: number }
type Track = { id: number; range: PaintRange; keys: PaintStroke[]; region?: RegionSeed }
type Page = { tracks: Track[]; selected?: number }
type History = { page: Page; past: Page[]; future: Page[]; nextId: number }
export const blank: History = { page: { tracks: [] }, past: [], future: [], nextId: 1 }

export function contains([start, end]: PaintRange, index: number) {
  return start <= index && index <= end
}

export function validRange([a, b]: PaintRange, total: number) {
  return Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a <= b && b < total
}

// 保持顶点次序和数量，关键帧之间逐点插值，首尾之外沿用最近的形状。
function at({ keys }: Track, index: number, next = keys.findIndex(key => key.index >= index)): PaintStroke {
  const b = keys[next]
  if (!b) return { ...keys[keys.length - 1], index }
  if (index === b.index) return b
  if (!next) return { ...b, index }
  const a = keys[next - 1]
  const t = (index - a.index) / (b.index - a.index)
  return { ...a, index, path: a.path.map(([x, y], i) => [
    x + (b.path[i][0] - x) * t, y + (b.path[i][1] - y) * t,
  ]) }
}

function trim(track: Track, range: PaintRange): Track {
  const keys = track.keys.filter(key => contains(range, key.index))
  // 裁掉关键帧时在截断处保留插值结果，避免其余帧跳位。
  for (const index of new Set(range)) {
    if (index > track.keys[0].index && index < track.keys[track.keys.length - 1].index && !keys.some(k => k.index === index)) {
      keys.push(at(track, index))
    }
  }
  if (!keys.length) keys.push(at(track, range[0]))
  return { ...track, range, keys: keys.sort((a, b) => a.index - b.index) }
}

export type FollowFrame = Pick<PaintStroke, 'index' | 'path'>
type Tracked = { type: 'tracked'; frames: FollowFrame[]; id?: number; region?: RegionSeed }

export function change(history: History, action: BrushAction | Tracked, index: number, total: number) {
  const { page, past, future } = history
  const { tracks, selected } = page
  let nextId = history.nextId
  function commit(tracks: Track[], id = selected) {
    return { page: { tracks, selected: id }, past: [...past, page], future: [], nextId }
  }
  const valid = (range: PaintRange) => validRange(range, total) && contains(range, index)
  if (action.type === 'undo' && past.length)
    return { page: past[past.length - 1], past: past.slice(0, -1), future: [...future, page], nextId }
  if (action.type === 'redo' && future.length)
    return { page: future[future.length - 1], past: [...past, page], future: future.slice(0, -1), nextId }
  if (action.type === 'paint') {
    const range: PaintRange = action.range ?? [index, index]
    if (!valid(range) || action.stroke.index !== index) return history
    const id = nextId++
    return commit([...tracks, { id, range, keys: [action.stroke] }], id)
  }
  if (action.type === 'tracked') {
    const { frames, id } = action
    const item = tracks.find(t => t.id === id)
    if (!frames.length || (id !== undefined && (!item || !contains(item.range, index)))) return history
    const range: PaintRange = [frames[0].index, frames[frames.length - 1].index]
    if (!valid(range) || !frames.every((f, i) => f.index === range[0] + i)) return history
    const keys = frames.map(f => ({ ...f, polygon: true, size: 1, restore: false }))
    // 仅保留跟踪可靠的连续区间，防止在切镜后沿用上一镜的擦除位置。
    const tracked = { id: id ?? nextId++, range, keys, region: action.region }
    return commit(item ? tracks.map(t => t === item ? tracked : t) : [...tracks, tracked], tracked.id)
  }
  if (action.type === 'clear' && tracks.some(t => contains(t.range, index))) {
    return commit(tracks.flatMap(track => {
      const [start, end] = track.range
      if (!contains(track.range, index)) return [track]
      const parts: Track[] = []
      if (start < index) parts.push(trim(track, [start, index - 1]))
      if (index < end) parts.push(trim({ ...track, id: nextId++ }, [index + 1, end]))
      return parts
    }))
  }
  if (!('id' in action)) return history
  const item = tracks.find(t => t.id === action.id)
  if (!item) return history
  if (action.type === 'selectPaint') return { ...history, page: { tracks, selected: item.id } }
  if (action.type === 'removePaint') return commit(tracks.filter(t => t !== item))
  if (!contains(item.range, index)) return history
  if (action.type === 'tolerance') {
    const key = item.keys[0].colorKey
    if (!key || key.tolerance === action.value || !Number.isInteger(action.value) || action.value < 0 || action.value > 100) return history
    const colorKey = { ...key, tolerance: action.value }
    const keys = item.keys.map(stroke => ({ ...stroke, colorKey }))
    return commit(tracks.map(track => track === item ? { ...item, keys } : track), item.id)
  }
  let updated: Track
  if (action.type === 'setRange' && valid(action.range)) {
    updated = trim(item, action.range)
  } else if (action.type === 'insertVertex' || action.type === 'removeVertex') {
    const n = item.keys[0].path.length
    const vertex = action.type === 'removeVertex' ? action.vertex : action.after
    if (!item.keys[0].polygon || !Number.isInteger(vertex) || vertex < 0 || vertex >= n) return history
    if (action.type === 'removeVertex' && n <= 3) return history
    if (action.type === 'insertVertex' && (!(action.t >= 0 && action.t <= 1) ||
      !action.point.every(value => value >= 0 && value <= 1))) return history
    let keys = item.keys
    if (action.type === 'insertVertex' && !keys.some(k => k.index === index)) {
      keys = [...keys, at(item, index)].sort((a, b) => a.index - b.index)
    }
    // 所有帧在同一条边按同一比例插点，使插值时的顶点一一对应。
    updated = { ...item, keys: keys.map(k => {
      const path = k.path.slice()
      if (action.type === 'removeVertex') path.splice(vertex, 1)
      else {
        const a = path[vertex], b = path[(vertex + 1) % n]
        path.splice(vertex + 1, 0, k.index === index ? action.point :
          [a[0] + (b[0] - a[0]) * action.t, a[1] + (b[1] - a[1]) * action.t])
      }
      return { ...k, path }
    }) }
  } else if (action.type === 'setKey' && action.stroke.index === index &&
    action.stroke.path.length === item.keys[0].path.length) {
    const keys = [...item.keys.filter(key => key.index !== index), action.stroke].sort((a, b) => a.index - b.index)
    updated = { ...item, keys }
  } else if (action.type === 'removeKey' && item.keys.length > 1 && item.keys.some(key => key.index === index)) {
    updated = { ...item, keys: item.keys.filter(key => key.index !== index) }
  } else return history
  // 手动改点后保留精修轮廓，再跟踪时不再用最初点选的颜色覆盖它。
  if (action.type !== 'setRange') delete updated.region
  return commit(tracks.map(t => t === item ? updated : t), item.id)
}

// 预览、切帧和跟踪进度共用同一份导出笔迹。撤销栈只保存 Page，不会留住旧版展开数据。
const plans = new WeakMap<History, ReturnType<typeof expand>>()
function expand({ page: { tracks } }: History) {
  const points = tracks.reduce((n, t) => n + (t.range[1] - t.range[0] + 1) * t.keys[0].path.length, 0)
  const strokes: PaintStroke[] = [], frames = new Map<number, PaintStroke[]>()
  if (points <= 20000) for (const t of tracks) {
    let next = 0
    for (let i = t.range[0]; i <= t.range[1]; i++) {
      while (t.keys[next]?.index < i) next++
      const stroke = at(t, i, next)
      strokes.push(stroke)
      const frame = frames.get(i)
      if (frame) frame.push(stroke)
      else frames.set(i, [stroke])
    }
  }
  return { strokes, frames, annotated: [...frames.keys()].sort((a, b) => a - b),
    restored: new Set(strokes.filter(s => s.restore).map(s => s.index)),
    limit: points > 20000 || JSON.stringify(strokes).length > 256 * 1024 }
}

export function paintPlan(history: History, index: number) {
  if (!plans.has(history)) plans.set(history, expand(history))
  const { frames, ...plan } = plans.get(history)!
  const active = history.page.tracks.filter(t => contains(t.range, index))
  const visible = frames.get(index) ?? active.map(t => at(t, index))
  const selected = active.findIndex(t => t.id === history.page.selected)
  const offset = selected < 0 ? active.length - 1 : selected
  const current = active[offset]
  const selection = current && { id: current.id, range: current.range, keys: current.keys.map(key => key.index),
    region: current.region?.index === index ? current.region : undefined, stroke: visible[offset] }
  const items = active.map(({ id, keys, range: [a, b] }) => ({
    id, title: '#' + id + ' ' + (keys[0].colorKey ? '相似色' : keys[0].polygon ? '多边形' : keys[0].restore ? '补回' : '擦除') +
      ' · ' + (a === b ? a + 1 : (a + 1) + '–' + (b + 1)) + ' 帧',
  }))
  return { selection, items, visible, ...plan }
}
