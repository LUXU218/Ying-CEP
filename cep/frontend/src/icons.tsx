import { cloneElement, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactElement, ReactNode } from 'react'
import { createPortal } from 'react-dom'

const paths = {
  cube: 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10',
  translate: 'M3 5h11M8.5 3v2M5 8c1 4 4 6 8 8M12 5c0 5-3 8-8 11M13 21l4-10 4 10M14.5 18h5',
  film: 'M3 5h18v14H3zM7 5v14M17 5v14M3 10h4m-4 4h4m10-4h4m-4 4h4',
  book: 'M12 5v16M3 4h5c2 0 4 1 4 3 0-2 2-3 4-3h5v15h-5c-2 0-4 1-4 2 0-1-2-2-4-2H3z',
  folder: 'M3 6h7l2 2h9v11H3z',
  tools: 'M14 6l4-3 3 3-3 4-4 1-8 9-3-3 9-8zM4 4l4 4M16 16l4 4',
  tasks: 'M8 5h13M8 12h13M8 19h13M3 5h1m-1 7h1m-1 7h1',
  layers: 'm3 8 9-5 9 5-9 5zm0 5 9 5 9-5M3 18l9 5 9-5',
  play: 'm8 5 12 7-12 7z',
  pause: 'M9 5v14m6-14v14',
  stop: 'M6 6h12v12H6z',
  close: 'm6 6 12 12M18 6 6 18',
  check: 'm4 12 5 5L20 6',
  'check-circle': 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7 12l3 3 6-6',
  add: 'M12 5v14M5 12h14',
  remove: 'M5 12h14',
  refresh: 'M21 4v6h-6M3 20v-6h6M3.5 9a9 9 0 0 1 15-4L21 10M3 14l2.5 5a9 9 0 0 0 15-4',
  retry: 'M3 4v6h6M3 10a9 9 0 1 1 2 8',
  import: 'M3 13v7h18v-7M12 3v12m-4-4 4 4 4-4',
  export: 'M3 13v7h18v-7M12 15V3m-4 4 4-4 4 4',
  download: 'M12 3v13m-5-5 5 5 5-5M4 21h16',
  upload: 'M12 17V4m-5 5 5-5 5 5M4 21h16',
  file: 'M5 3h9l5 5v13H5zm9 0v5h5',
  audio: 'M3 10v4m4-7v10m5-14v18m5-14v10m4-7v4',
  subtitles: 'M3 5h18v14H3zM6 12h4m3 0h5M6 16h7m3 0h2',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  hide: 'm3 3 18 18M10 5c7-1 12 7 12 7a17 17 0 0 1-4 4M14 19C7 21 2 12 2 12a16 16 0 0 1 4-4',
  settings: 'M9 3h6l1 4 4 1 1 4-3 3v5l-4 1-2-3-2 3-4-1v-5l-3-3 1-4 4-1zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  tune: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4',
  sliders: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4',
  drop: 'M12 3s-6 8-6 12a6 6 0 0 0 12 0c0-4-6-12-6-12z',
  crosshair: 'M12 2v5m0 10v5M2 12h5m10 0h5M19 12a7 7 0 1 1-14 0 7 7 0 1 1 14 0z',
  image: 'M3 4h18v16H3zM3 17l5-5 4 4 4-5 5 6M8 8h1',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
  save: 'M4 3h13l3 3v15H4zM8 3v6h8V3M8 21v-8h8v8',
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  open: 'M13 3h8v8M21 3l-9 9M10 5H4v15h15v-6',
  split: 'M3 5h7v14H3zm11 0h7v14h-7M12 2v20',
  enhance: 'm12 2 2.8 7.2L22 12l-7.2 2.8L12 22l-2.8-7.2L2 12l7.2-2.8z',
  cut: 'm8 8 13 13M8 16 21 3M8 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm0 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  left: 'm15 5-7 7 7 7',
  right: 'm9 5 7 7-7 7',
  up: 'm5 15 7-7 7 7',
  down: 'm5 9 7 7 7-7',
  undo: 'M8 5 3 10l5 5M3 10h11a6 6 0 0 1 0 12',
  redo: 'm16 5 5 5-5 5m5-5H10a6 6 0 0 0 0 12',
  filter: 'M3 4h18l-7 8v6l-4 2v-8z',
  search: 'M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0zM15 15l6 6',
  sort: 'M7 4v16m-4-4 4 4 4-4m6 4V4m-4 4 4-4 4 4',
  copy: 'M8 8h12v13H8zM16 5V3H4v13h2',
  apply: 'M3 12h11m-4-4 4 4-4 4m6-11h5v14h-5',
  zoom: 'M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0zM15 15l6 6M7 10h6m-3-3v6',
  curve: 'M3 20C8 20 8 4 21 4M3 16v8m14-20h8',
  mask: 'M4 4h16v16H4zM7 17l5-10 5 10z',
  keyframe: 'm12 3 9 9-9 9-9-9z',
  grid: 'M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z',
  list: 'M8 5h13M8 12h13M8 19h13M3 5h1m-1 7h1m-1 7h1',
  replace: 'M3 8h18m-4-4 4 4-4 4M21 16H3m4-4-4 4 4 4',
  'mirror-x': 'M12 3v18M3 17h6V7zm18 0h-6V7z',
  'mirror-y': 'M3 12h18M17 3v6H7zm0 18v-6H7z',
  'trim-in': 'M9 4v16m0-4h12M3 10h6m-3-3 3 3-3 3m15 0v6',
  'trim-out': 'M15 4v16m0-4H3m18-6h-6m3-3-3 3 3 3M3 13v6',
  link: 'm9 15 6-6m-8 3-2 2a4 4 0 0 0 6 6l2-2m-2-10 2-2a4 4 0 0 1 6 6l-2 2',
  pin: 'M8 3h8l-1 7 4 4H5l4-4zm4 11v7',
  code: 'm8 6-6 6 6 6m8-12 6 6-6 6m-2-15-4 18',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7',
  scan: 'M3 8V3h5m8 0h5v5m0 8v5h-5m-8 0H3v-5m1-4h16',
  compass: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8 16l2-6 6-2-2 6z',
  bilibili: 'M4 7h16v13H4zm4-4 4 4 4-4m-8 9 2-1m4 0 2 1',
  douyin: 'M14 3v13a4 4 0 1 1-4-4m4-9c1 4 3 5 6 5',
  edit: 'M4 16 16 4l4 4-12 12H4zM13 7l4 4',
  select: 'M4 4h16v16H4zM8 12l3 3 5-6',
  plug: 'M9 3v6m6-6v6M6 9h12v3a6 6 0 0 1-12 0zm6 9v3',
  key: 'M15 8a5 5 0 1 1-10 0 5 5 0 1 1 10 0zm-2 4 8 8m-4-4-2 2m4 0-2 2',
  text: 'M4 5h16M12 5v15M8 20h8',
  merge: 'M4 5h5l4 7h7M4 19h5l4-7m3-4 4 4-4 4',
  target: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0zm-6 0a4 4 0 1 1-8 0 4 4 0 1 1 8 0z',
  mic: 'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zm-3 5v1a6 6 0 0 0 12 0v-1m-6 7v4m-3 0h6',
  spark: 'm9 5 2 5 5 2-5 2-2 5-2-5-5-2 5-2zm9-2 1 2 2 1-2 1-1 2-1-2-2-1 2-1z',
  package: 'm3 7 9-4 9 4v11l-9 4-9-4zm0 0 9 4 9-4m-9 4v11M7 5l9 4',
  'null-box': 'M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M12 9v6M9 12h6',
  adjustment: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 3v18M12 8h7M12 12h8.5M12 16h7',
  solid: 'M4 4h16v16H4zM8 8h8v8H8z',
  shape: 'M4 4h9v9H4zM15.5 11a4.5 4.5 0 1 0 0 9 4.5 4.5 0 1 0 0-9z',
  camera: 'M3 7h12v10H3zM15 10l6-3v10l-6-3z',
  center: 'M4 4h16v16H4zM9 12h6M12 9v6',
  fit: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5M9 9h6v6H9z',
  reverse: 'M8 4v16m-3-3 3 3 3-3M16 20V4m-3 3 3-3 3 3',
  precomp: 'M3 5h18v14H3zM7 9h10v6H7z',
  unlink: 'M10 14l-2 2a3.5 3.5 0 0 1-5-5l2-2M14 10l2-2a3.5 3.5 0 0 1 5 5l-2 2M8 8l-2-2M16 16l2 2',
  sequence: 'M3 6h7M9 12h7M15 18h6M10 6v3M16 12v3',
  playhead: 'M8 3h4l-2 3-2-3zM10 6v15M10 11h11v6H10',
  workarea: 'M4 5v14M20 5v14M4 7h4M16 7h4M4 17h4M16 17h4M8 12h8',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4 20a8 8 0 0 1 16 0',
  popout: 'M14 4h6v6M20 4l-8 8M10 6H5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5',
  'folder-open': 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H7l-3 9V7Zm2 12 2.4-7H22l-2.4 7H5Z',
  snap: 'M4 7h3l2-2h6l2 2h3v12H4V7Zm8 9a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z',
  symmetry: 'M12 3v18M4 17c3 0 4-5 6-5M20 7c-3 0-4 5-6 5',
} as const

export type IconName = keyof typeof paths

export function Icon({ name }: { name: IconName }) {
  return <svg className="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d={paths[name]} />
  </svg>
}

type IconControl = { icon: IconName; label: string }

export function IconButton({ icon, label, className = '', children, type = 'button', ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & IconControl) {
  return <button {...props} type={type} className={`icon-button ${className}`} aria-label={label} data-tip={label} title={undefined}>
    <Icon name={icon} />{children}
  </button>
}

export function IconTab({ icon, tip, children, className = '', type = 'button', ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; tip?: string; children: string }) {
  return <button {...props} type={type} className={className || undefined}
    aria-label={props['aria-label'] ?? children} data-tip={tip ?? children} data-tip-fast="" title={undefined}>
    <Icon name={icon} /><span className="sr-only">{children}</span>
  </button>
}

export function IconLink({ icon, label, className = '', children, ...props }:
  AnchorHTMLAttributes<HTMLAnchorElement> & IconControl) {
  return <a {...props} className={`icon-button ${className}`} aria-label={label} data-tip={label} title={undefined}>
    <Icon name={icon} />{children}
  </a>
}

export function Tip({ label, children }: { label: string; children: ReactElement }) {
  return cloneElement(children, { 'data-tip': label } as Record<string, string>)
}

export function IconSummary({ icon, label, children }: IconControl & { children?: ReactNode }) {
  return <summary className="icon-summary" aria-label={label} data-tip={label}>
    <Icon name={icon} />{children}
  </summary>
}

const hoverDelay = 420
const fastHoverDelay = 130

export function DelayedTips() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const tip = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let timer = 0
    let current: HTMLElement | null = null
    let observer: MutationObserver | undefined
    const root = document.documentElement
    function find(target: EventTarget | null) {
      return target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null
    }
    function clear() {
      window.clearTimeout(timer)
      observer?.disconnect()
      current = null
      setAnchor(null)
    }
    function enter(event: PointerEvent | FocusEvent) {
      if (event instanceof PointerEvent && event.pointerType !== 'mouse') return
      const item = find(event.target)
      if (!item || (event.type === 'focusin' && root.dataset.input === 'pointer')) return
      if (current === item) return
      clear()
      current = item
      const delay = item.hasAttribute('data-tip-fast') ? fastHoverDelay : hoverDelay
      timer = window.setTimeout(() => {
        if (!item.isConnected || !item.getClientRects().length) return clear()
        setAnchor(item)
        // React 替换按钮时不会触发 pointerout，仅在显示提示时观察节点移除。
        observer ??= new MutationObserver(() => { if (current && !current.isConnected) clear() })
        observer.observe(root, { childList: true, subtree: true })
      }, delay)
    }
    function leave(event: PointerEvent | FocusEvent) {
      if (current === find(event.target) && current !== find(event.relatedTarget)) clear()
    }
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') clear()
      if (event.key === 'Tab' || event.key.startsWith('Arrow')) delete root.dataset.input
    }
    function pointerdown() {
      root.dataset.input = 'pointer'
      clear()
    }
    document.addEventListener('pointerover', enter)
    document.addEventListener('pointerout', leave)
    document.addEventListener('focusin', enter)
    document.addEventListener('focusout', leave)
    document.addEventListener('pointerdown', pointerdown, true)
    document.addEventListener('scroll', clear, true)
    document.addEventListener('keydown', keydown)
    window.addEventListener('resize', clear)
    window.addEventListener('blur', clear)
    return () => {
      window.clearTimeout(timer)
      observer?.disconnect()
      document.removeEventListener('pointerover', enter)
      document.removeEventListener('pointerout', leave)
      document.removeEventListener('focusin', enter)
      document.removeEventListener('focusout', leave)
      document.removeEventListener('pointerdown', pointerdown, true)
      document.removeEventListener('scroll', clear, true)
      document.removeEventListener('keydown', keydown)
      window.removeEventListener('resize', clear)
      window.removeEventListener('blur', clear)
    }
  }, [])

  useLayoutEffect(() => {
    if (!anchor || !tip.current) return
    const rect = anchor.getBoundingClientRect()
    const box = tip.current.getBoundingClientRect()
    if (anchor.closest('.panel-rail')) {
      const left = rect.right + 8
      const top = Math.max(6, Math.min(rect.top + (rect.height - box.height) / 2, window.innerHeight - box.height - 6))
      tip.current.style.left = Math.min(left, window.innerWidth - box.width - 6) + 'px'
      tip.current.style.top = top + 'px'
      return
    }
    const middle = rect.left + (rect.width - box.width) / 2
    tip.current.style.left = Math.max(6, Math.min(middle, window.innerWidth - box.width - 6)) + 'px'
    tip.current.style.top = (rect.bottom + box.height + 12 <= window.innerHeight
      ? rect.bottom + 6 : Math.max(6, rect.top - box.height - 6)) + 'px'
  }, [anchor])

  return anchor ? createPortal(<div ref={tip} className="delayed-tip" aria-hidden="true">{anchor.dataset.tip}</div>,
    anchor.closest('dialog[open]') ?? document.body) : null
}
