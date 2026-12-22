import { useCallback, useEffect, useRef, useState, type ComponentPropsWithRef, type ReactNode } from 'react'
import { IconButton, errorText, Notice, type IconName } from './ui'

export type LocalRequest = <T>(path: string, method?: 'GET' | 'POST', body?: object) => Promise<T>

export function useLocalAction() {
  const active = useRef(false)
  const [status, setStatus] = useState({ busy: false, error: '' })
  const run = useCallback(async (action: () => Promise<void>) => {
    if (active.current) return
    active.current = true
    setStatus({ busy: true, error: '' })
    try {
      await action()
      setStatus({ busy: false, error: '' })
    } catch (failure) { setStatus({ busy: false, error: errorText(failure) }) }
    finally { active.current = false }
  }, [])
  return { ...status, run }
}

export function useLocalPoll<T>(
  load: () => Promise<T>, update: (data: T) => void, enabled = true, interval = 0, revision?: number,
) {
  const current = useRef({ load, update })
  current.current = { load, update }
  const [error, setError] = useState('')
  useEffect(() => {
    if (!enabled) return
    let valid = true
    let timer = 0, reading = false
    async function poll() {
      if (reading || (interval && document.hidden)) return
      reading = true
      try {
        const data = await current.current.load()
        if (!valid) return
        current.current.update(data)
        setError('')
      } catch (failure) {
        if (valid) setError(errorText(failure))
      }
      reading = false
      if (valid && interval && !document.hidden) timer = window.setTimeout(poll, interval)
    }
    function visibilityChanged() {
      window.clearTimeout(timer)
      if (!document.hidden) void poll()
    }
    if (interval) document.addEventListener('visibilitychange', visibilityChanged)
    void poll()
    return () => {
      valid = false
      window.clearTimeout(timer)
      if (interval) document.removeEventListener('visibilitychange', visibilityChanged)
    }
  }, [enabled, interval, revision])
  return enabled ? error : ''
}

export function InlineError({ error }: { error?: string }) {
  return error ? <Notice error>{error}</Notice> : null
}

export function LocalCard({ title, children }: { title: string; children: ReactNode }) {
  return <section className="card local-card">
    <div className="card-heading"><h2>{title}</h2></div>
    {children}
  </section>
}

export function inputField(label: string, value: string | number, change: (value: string) => void, props?: ComponentPropsWithRef<'input'>) {
  return <label key={label} className="local-field">{label}<input {...props} value={value} onChange={event => change(event.target.value)} /></label>
}

type FieldProps = { label: string; value: string; change: (value: string) => void; disabled?: boolean }

export function SearchBox({ label, value, change, search, disabled, children }: FieldProps & {
  search: () => void; children?: ReactNode
}) {
  return <form className={'search-form' + (children ? ' local-search-with-action' : '')} onSubmit={(event) => { event.preventDefault(); search() }}>
    <input type="search" aria-label={label} value={value} placeholder={label} onChange={event => change(event.target.value)} />
    <IconButton icon="search" label="查询" type="submit" disabled={disabled} />
    {children}
  </form>
}

type NativeDialog = {
  showOpenDialog(multiple: boolean, directories: boolean, title: string, initial: string, types?: string[]): { err: number; data: string[] }
  showSaveDialog?(title: string, initial: string, types: string[], name: string): { err: number; data: string }
}

export function PathField({ label, value, change, choosePath = change, directory = false, disabled, saveName, extensions = [],
  browseLabel = '浏览', browseIcon = 'folder' }: FieldProps & {
  choosePath?: (path: string) => void; directory?: boolean; saveName?: string; extensions?: string[]
  browseLabel?: string; browseIcon?: IconName
}) {
  const fs = (window as Window & { cep?: { fs?: NativeDialog } }).cep?.fs
  const [error, setError] = useState('')
  const canChoose = fs && (!saveName || fs.showSaveDialog)
  function choose() {
    if (!fs) return
    setError('')
    try {
      const { err, data } = saveName && fs.showSaveDialog
        ? fs.showSaveDialog(label, '', extensions, saveName)
        : fs.showOpenDialog(false, directory, label, '', extensions)
      if (err !== 0) throw new Error(saveName ? '无法打开保存对话框。' : '无法打开文件选择对话框。')
      const path = Array.isArray(data) ? data[0] : data
      if (path) choosePath(path)
    } catch (failure) { setError(errorText(failure)) }
  }
  return <>
    <label className="local-field">
      <span>{label}</span>
      <span className="local-path">
        <input value={value} disabled={disabled} onChange={(event) => change(event.target.value)} />
        {canChoose && <IconButton icon={browseIcon} label={browseLabel} disabled={disabled} onClick={choose} />}
      </span>
    </label>
    <InlineError error={error} />
  </>
}
