import { memo, useLayoutEffect, useRef, useState } from 'react'
import { IconButton } from './ui'

export const expressionDefaults = {
  loop: { preset: 'loop' as const, mode: 'cycle' },
  wiggle: { preset: 'wiggle' as const, frequency: 2, amplitude: 20 },
  bounce: { preset: 'bounce' as const, frequency: 3, amplitude: .7, decay: 5 },
  inertialBounce: { preset: 'inertialBounce' as const, amp: .06, freq: 2, decay: 4 },
  typewriter: { preset: 'typewriter' as const, cps: 12, cursor: '|', blink: true },
  counter: { preset: 'counter' as const, from: 0, to: 100, duration: 2, decimals: 0, commas: false, prefix: '', suffix: '' },
  posterize: { preset: 'posterize' as const, fps: 12 },
  timeDrive: { preset: 'timeDrive' as const, speed: 90 },
}
export type PreviewSettings = (typeof expressionDefaults)[keyof typeof expressionDefaults]

const sampleText = '映 · 动画让文字有了节奏'

// 以一组固定关键帧模拟预设，面板不解析或运行 AE 表达式代码。
export function previewFrame(p: PreviewSettings, time: number) {
  let x = 0, y = 0, angle = 0, text: string | undefined
  switch (p.preset) {
    case 'loop': {
      const phase = time % 1
      const eased = (1 - Math.cos(phase * Math.PI)) / 2
      if (p.mode === 'offset') x = (Math.floor(time) + eased) * 45 - 90
      else if (p.mode === 'continue') x = time * 45 - 90
      else x = (p.mode === 'pingpong' && Math.floor(time) % 2 ? 1 - eased : eased) * 180 - 90
      break
    }
    case 'wiggle': {
      const t = time * p.frequency * Math.PI * 2
      x = p.amplitude * (.7 * Math.sin(t) + .3 * Math.sin(t * 1.39))
      y = p.amplitude * (.65 * Math.sin(t * .73) - .35 * Math.sin(t * 1.71))
      break
    }
    case 'bounce':
    case 'inertialBounce': {
      const w = (p.preset === 'bounce' ? p.frequency : p.freq) * Math.PI * 2
      const t = time % 2 - .35
      x = 50 + Math.min(0, t) * 400
      if (t > 0 && w > 0) x += 400 * (p.preset === 'bounce' ? p.amplitude / w : p.amp) * Math.sin(w * t) * Math.exp(-p.decay * t)
      break
    }
    case 'typewriter':
      text = sampleText.slice(0, Math.floor(time * Math.max(0, p.cps))) +
        (p.blink && Math.floor(time * 2) % 2 ? '' : p.cursor)
      break
    case 'counter': {
      const progress = Math.min(1, time / Math.max(.000001, p.duration))
      const value = p.from * (1 - progress) + p.to * progress
      let number = value.toFixed(Math.min(20, Math.max(0, Math.round(p.decimals))))
      if (p.commas) number = number.replace(/^-?\d+/, whole => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ','))
      text = p.prefix + number + p.suffix
      break
    }
    case 'posterize':
      x = -90 * Math.cos(Math.PI * (p.fps > 0 ? Math.floor(time * p.fps) / p.fps : 0))
      break
    case 'timeDrive':
      angle = time * (p.speed % 3600000)
      break
  }
  return { x: Math.max(-104, Math.min(104, x)), y: Math.max(-27, Math.min(27, y)), angle, text }
}

export const ExpressionPreview = memo(function ExpressionPreview({ settings }: { settings: PreviewSettings }) {
  const [playing, setPlaying] = useState(true)
  const marker = useRef<SVGGElement>(null), caption = useRef<HTMLSpanElement>(null)
  const slider = useRef<HTMLInputElement>(null), output = useRef<HTMLOutputElement>(null)
  const time = useRef(0)
  const duration = settings.preset === 'counter' ? Math.max(1, settings.duration + .7) :
    settings.preset === 'typewriter' ? sampleText.length / Math.max(.5, settings.cps) + 1 : 4
  const showText = settings.preset === 'typewriter' || settings.preset === 'counter'

  // 播放和拖动共用同一个时钟，逐帧只更新画面、滑块和读数。
  function paint(seconds: number) {
    time.current = seconds
    const { x, y, angle, text } = previewFrame(settings, seconds)
    if (text !== undefined) caption.current!.textContent = text
    else marker.current!.setAttribute('transform', `translate(${x} ${y}) rotate(${angle})`)
    slider.current!.value = String(seconds)
    output.current!.value = seconds.toFixed(2) + 's'
  }
  useLayoutEffect(() => {
    paint(Math.min(time.current, duration))
    if (!playing) return
    let frame: number, last = performance.now(), next = last + 1000 / 30
    function tick(now: number) {
      if (now >= next) {
        paint((time.current + Math.min(.1, (now - last) / 1000)) % duration)
        last = now
        next = Math.max(next + 1000 / 30, now)
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, settings, duration])

  return <div className="expr-preview" role="group" aria-label="表达式模拟预览">
    <div className="expr-stage">
      {showText ? <span ref={caption} /> : <svg viewBox="-120 -40 240 80" aria-hidden="true">
        <path d="M-110 0H110M0-35V35" stroke="currentColor" opacity=".22" strokeDasharray="3 4" />
        <g ref={marker}>
          <rect x="-10" y="-10" width="20" height="20" rx="5" fill="currentColor"/>
          <path d="M0 0V-7" stroke="var(--well)" strokeWidth="3" strokeLinecap="round" />
        </g>
      </svg>}
    </div>
    <div className="expr-transport">
      <small>模拟预览</small>
      <IconButton className="quiet" icon={playing ? 'pause' : 'play'} label={playing ? '暂停模拟' : '播放模拟'}
        onClick={() => setPlaying(!playing)} />
      <input ref={slider} type="range" min="0" max={duration} step=".01" aria-label="预览时间"
        onChange={event => { setPlaying(false); paint(Number(event.target.value)) }} />
      <output ref={output} />
    </div>
  </div>
})
