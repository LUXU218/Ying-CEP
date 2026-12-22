const categoryNames = new Map(Object.entries({
  'blur & sharpen': '模糊与锐化', 'color correction': '颜色校正', 'channel': '通道', 'audio': '音频',
  'distort': '扭曲', 'expression controls': '表达式控制', 'generate': '生成', 'image control': '图像控制',
  'keying': '抠像', 'matte': '遮罩', 'noise & grain': '噪波与颗粒', 'obsolete': '已过时',
  'perspective': '透视', 'simulation': '模拟', 'stylize': '风格化', 'text': '文本', 'time': '时间',
  'transition': '过渡', 'utility': '实用工具', '3d channel': '三维通道', '360 video': '360 视频',
  'lighting': '光照', 'lights': '灯光', 'transitions': '转场', 'sharpen': '锐化', 'blur': '模糊',
  'particles': '粒子', 'adjust': '调整', 'render': '渲染', 'other': '其他', 'composite': '合成',
  '3d objects': '三维对象', 'art looks': '艺术风格', 'browser': '浏览器', 'color & tone': '色彩与色调',
  'film style': '胶片风格', 'grads & tints': '渐变与着色', 'image restoration': '画面修复',
  'key & blend': '抠像与混合', 'lens': '镜头', 'match move': '运动匹配', 'optical diffusion': '光学柔化',
  'textures': '纹理', 'warp': '变形', 'blurs': '模糊', 'color grading': '调色', 'gradients & fills': '渐变与填充',
  'grunge': '做旧', 'lights & flares': '灯光与光晕', 'matte enhancement': '遮罩优化',
  'particles & simulation': '粒子与模拟', 'scene': '场景', 'temporal': '时间', 'video clean-up': '视频清理',
  'blurs and glows': '模糊与发光', 'color': '颜色', 'distortions': '扭曲', 'generators': '生成',
  'motion graphics': '动态图形', 'shooter suite': '拍摄工具', 'utilities': '实用工具',
  'vfx': '视觉特效', 'blur+sharpen': '模糊与锐化', 'builder': '效果构建', '_obsolete': '旧版效果',
}))

export function effectGroup(raw: string) {
  const category = raw.trim()
  const parts = category.match(/^(.+?)\s+[-·–—]\s+(.+)$/) ||
    category.match(/^(Sapphire|BCC\+?|Ignite|RG|Universe|Trapcode|Red Giant|Continuum)\s+(.+)$/i)
  const group = parts?.[2] || category
  const brand = parts?.[1] || ''
  const name = categoryNames.get(group.toLowerCase()) || group || '未分类'
  return { brand, name, label: brand ? brand + ' · ' + name : name }
}

// 去掉前缀的别名用于搜索。预览、收藏和应用始终使用原始 matchName。
export function displayEffect(value: string) {
  return value.trim()
    .replace(/^(?:com|org|net|io)\.(?:[\w-]+\.)+/i, '')
    .replace(/^(?:ADBE[\s_]+|S[_/\\]|BCC\+\s*|BCC[_ ]+|CC\s+|uni\.|Ignite\s+[-–]\s+)/i, '')
    .replace(/_+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim() || value.trim()
}

export function effectNames(host: { match: string; displayName: string }, pair?: { en: string; zh: string }) {
  const native = host.displayName?.trim()
  const english = pair?.en?.trim()
  const original = english && english !== host.match && !/^(?:com|org|net|io)\./i.test(english)
    ? english : native || english || host.match
  const zh = pair?.zh?.trim()
  const name = displayEffect(zh && zh !== host.match ? zh : original)
  const second = displayEffect(original)
  return { name, second: second.toLowerCase() === name.toLowerCase() ? '' : second }
}

// 效果菜单中的可见前缀优先于内部编号（如 BCC3、BCC_）。词典可能已经带有前缀。
export function effectCaption(host: { match: string; displayName: string }, pair?: { en: string; zh: string }) {
  const { name, second } = effectNames(host, pair)
  if (/^(?:ADBE[\s_]|CC\s)/i.test(host.match)) return { name, second }
  const titles = [host.displayName, pair?.en, pair?.zh, host.match]
  let prefix = ''
  for (const title of titles) {
    const tag = title?.trim().match(/^(S[_/\\]|BCC\+|BCC(?=[ _])|uni\.|Ignite\s+[-–]\s+)/i)?.[1]
    if (tag) {
      prefix = /^BCC$/i.test(tag) ? 'BCC ' : tag
      break
    }
  }
  if (!prefix && /^BCC\d/.test(host.match)) prefix = 'BCC '
  return { name: prefix + name, second: second && prefix + second }
}

export function effectSymbol(detail: string) {
  if (/light|glow|光|flare/i.test(detail)) return 'spark'
  if (/360|透视|3d|perspective/i.test(detail)) return 'cube'
  if (/time|时[间序]|temporal/i.test(detail)) return 'clock'
  if (/color|色|调|tint/i.test(detail)) return 'sliders'
  if (/transition|转场|过渡/i.test(detail)) return 'split'
  if (/文字|文本|text\b/i.test(detail)) return 'text'
  if (/模拟|粒子|simulation/i.test(detail)) return 'grid'
  if (/遮罩|抠像|matte|keying/i.test(detail)) return 'mask'
  if (/扭曲|distort|warp/i.test(detail)) return 'curve'
  if (/模糊|blur|sharpen/i.test(detail)) return 'target'
  return 'enhance'
}
