import { useEffect, useRef, useState } from 'react'
import type { ProjectView, ResolverSettings } from '../../shared/types'

const api = window.api
export const errMsg = (e: unknown) =>
  String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const input = 'mono w-full rounded-md border border-zinc-200 bg-transparent px-2 py-1.5 text-xs outline-none focus:border-emerald-500 dark:border-zinc-800'
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

function Overlay({ children, onClose, side }: { children: React.ReactNode; onClose: () => void; side?: boolean }) {
  return (
    <div className={`fixed inset-0 z-40 flex bg-black/40 ${side ? 'justify-end' : 'items-center justify-center p-8'}`} onMouseDown={onClose}>
      <div
        onMouseDown={(e) => e.stopPropagation()}
        className={`flex flex-col border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-950 ${side ? 'h-full w-[460px] border-l' : 'h-full max-h-[80vh] w-full max-w-4xl rounded-lg border'}`}
      >
        {children}
      </div>
    </div>
  )
}

export function EditDrawer({ project, onClose, runInTerminal }: { project: ProjectView; onClose: () => void; runInTerminal: (cmd: string) => void }) {
  const [command, setCommand] = useState(project.command)
  const [cwd, setCwd] = useState(project.cwd)
  const [port, setPort] = useState(String(project.port))
  const [env, setEnv] = useState(Object.entries(project.env).map(([k, v]) => `${k}=${v}`).join('\n'))
  const [error, setError] = useState('')
  const d = project.detected
  const run = (s: string) => (d.packageManager === 'npm' ? `npm run ${s}` : `${d.packageManager} run ${s}`)

  const save = async () => {
    const envObj: Record<string, string> = {}
    for (const line of env.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
      const i = line.indexOf('=')
      if (i < 1) return setError(`Invalid env line (use KEY=value): ${line}`)
      envObj[line.slice(0, i).trim()] = line.slice(i + 1)
    }
    try {
      await api.update(project.id, { command, cwd, port: Number(port), env: envObj })
      onClose()
    } catch (e) {
      setError(errMsg(e))
    }
  }

  return (
    <Overlay onClose={onClose} side>
      <div className="border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <div className="font-semibold">Run config — {project.name}</div>
        <div className="mt-0.5 text-xs text-zinc-500">
          Detected <b>{d.stack}</b>{d.packageManager && <> via <span className="mono">{d.packageManager}</span></>}. Changes apply on next Play.
        </div>
      </div>
      <div className="flex-1 space-y-4 overflow-auto px-4 py-4 text-xs">
        <label className="block">
          <span className="mb-1 block font-medium">Start command</span>
          <input className={input} value={command} onChange={(e) => setCommand(e.target.value)} placeholder="e.g. npm run dev" />
          <span className="mt-1 block text-zinc-500"><span className="mono">{'{PORT}'}</span> is replaced with the assigned port. The <span className="mono">PORT</span> env var is always set.</span>
        </label>
        {d.scripts.length > 0 && (
          <div>
            <span className="mb-1 block font-medium">Detected scripts</span>
            <div className="flex flex-wrap gap-1">
              {d.scripts.map((s) => (
                <button key={s} className="mono rounded bg-zinc-500/15 px-2 py-0.5 hover:bg-zinc-500/25" onClick={() => setCommand(run(s))}>{s}</button>
              ))}
              {d.command && <button className="rounded px-2 py-0.5 text-emerald-600 hover:bg-emerald-500/15" onClick={() => setCommand(d.command)}>reset to detected</button>}
            </div>
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block font-medium">Port (unique)</span>
            <input className={input} value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} />
          </label>
          <label className="block">
            <span className="mb-1 block font-medium">Working directory</span>
            <input className={input} value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="(project root)" />
          </label>
        </div>
        <label className="block">
          <span className="mb-1 block font-medium">Environment variables</span>
          <textarea className={`${input} h-28`} value={env} onChange={(e) => setEnv(e.target.value)} placeholder={'KEY=value\nNODE_ENV=development'} />
          <span className="mt-1 block text-zinc-500">Stored locally only. Your project's .env file is never read or shown.</span>
        </label>
        {d.installHint && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-300">
            Dependencies look missing.
            <button className="ml-2 rounded bg-amber-500 px-2 py-0.5 font-medium text-black" onClick={() => runInTerminal(d.installHint!)}>
              Run <span className="mono">{d.installHint}</span> in terminal
            </button>
          </div>
        )}
        {error && <div className="rounded-md bg-red-500/10 p-2 text-red-500">{error}</div>}
      </div>
      <div className="flex justify-end gap-2 border-t border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <button className="rounded-md px-3 py-1.5 text-xs hover:bg-zinc-500/15" onClick={onClose}>Cancel</button>
        <button className="rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-medium text-black hover:bg-emerald-400" onClick={save}>Save</button>
      </div>
    </Overlay>
  )
}

export function ResolverSettingsDrawer({ onClose }: { onClose: () => void }) {
  const [settings, setSettings] = useState<ResolverSettings>({ endpoint: '', model: '', apiKeyConfigured: false })
  const [endpoint, setEndpoint] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let alive = true
    void api.getResolverSettings().then((value) => {
      if (!alive) return
      setSettings(value)
      setEndpoint(value.endpoint)
      setModel(value.model)
    }).catch((e) => alive && setError(errMsg(e)))
    return () => { alive = false }
  }, [])

  const save = async () => {
    setError('')
    setSaving(true)
    try {
      const value = await api.saveResolverSettings({ endpoint, model, apiKey, clearApiKey })
      setSettings(value)
      setApiKey('')
      setClearApiKey(false)
      onClose()
    } catch (e) {
      setError(errMsg(e))
    } finally { setSaving(false) }
  }

  return (
    <Overlay onClose={onClose} side>
      <div className="border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <div className="font-semibold">AI Resolver Settings</div>
        <div className="mt-0.5 text-xs text-zinc-500">OpenAI-compatible chat completions endpoint</div>
      </div>
      <div className="flex-1 space-y-4 overflow-auto px-4 py-4 text-xs">
        <label className="block">
          <span className="mb-1 block font-medium">API base URL</span>
          <input className={input} value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://api.openai.com/v1" />
          <span className="mt-1 block text-zinc-500">Local HTTP endpoints are accepted on localhost. Remote providers must use HTTPS.</span>
        </label>
        <label className="block">
          <span className="mb-1 block font-medium">Model</span>
          <input className={input} value={model} onChange={(e) => setModel(e.target.value)} placeholder="gpt-4o-mini" />
        </label>
        <label className="block">
          <span className="mb-1 block font-medium">API key {settings.apiKeyConfigured && <span className="font-normal text-emerald-600">(saved securely)</span>}</span>
          <input className={input} type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="new-password" placeholder={settings.apiKeyConfigured ? 'Leave blank to keep the saved key' : 'Enter API key'} />
          <span className="mt-1 block text-zinc-500">The key is encrypted on this device and sent only to the configured endpoint.</span>
        </label>
        {settings.apiKeyConfigured && (
          <label className="flex items-center gap-2 text-zinc-500">
            <input type="checkbox" checked={clearApiKey} onChange={(e) => setClearApiKey(e.target.checked)} /> Remove saved API key
          </label>
        )}
        <div className="rounded-md border border-zinc-200 bg-zinc-500/5 p-3 text-zinc-500 dark:border-zinc-800">
          The resolver sends a compact project tree, allow-listed manifests and README excerpt, and detected runtime versions. It never sends source files, .env files, or project credentials.
        </div>
        {error && <div className="rounded-md bg-red-500/10 p-2 text-red-500">{error}</div>}
      </div>
      <div className="flex justify-end gap-2 border-t border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <button className="rounded-md px-3 py-1.5 text-xs hover:bg-zinc-500/15" onClick={onClose}>Cancel</button>
        <button className="rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-medium text-black hover:bg-emerald-400 disabled:opacity-50" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </Overlay>
  )
}

export function LogsModal({ project, onClose }: { project: ProjectView; onClose: () => void }) {
  const [text, setText] = useState('')
  const pre = useRef<HTMLPreElement>(null)
  useEffect(() => {
    let alive = true
    void api.logs(project.id).then((t) => alive && setText(t))
    const off = api.onLog((id, chunk) => { if (id === project.id) setText((t) => (t + chunk).slice(-300_000)) })
    return () => { alive = false; off() }
  }, [project.id])
  useEffect(() => { pre.current?.scrollTo(0, pre.current.scrollHeight) }, [text])

  return (
    <Overlay onClose={onClose}>
      <div className="flex items-center border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
        <span className="font-semibold">Logs — {project.name}</span>
        <span className="ml-2 text-xs text-zinc-500">{project.status}</span>
        <button className="ml-auto rounded px-2 py-1 text-xs hover:bg-zinc-500/15" onClick={onClose}>Close (Esc)</button>
      </div>
      <pre ref={pre} className="mono min-h-0 flex-1 overflow-auto whitespace-pre-wrap bg-zinc-950 p-3 text-[11px] text-zinc-300" data-testid="logs">
        {text.replace(ANSI, '') || 'No output yet. Press Play to start the project.'}
      </pre>
    </Overlay>
  )
}
