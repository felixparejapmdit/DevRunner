import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import type { ProjectView, Status } from '../../shared/types'
import { Workspace, disposeTerm } from './Workspace'
import { EditDrawer, LogsModal, ResolverSettingsDrawer, errMsg } from './Dialogs'

const api = window.api

const STATUS_STYLE: Record<Status, string> = {
  Paused: 'bg-zinc-500/15 text-zinc-500 dark:text-zinc-400',
  Starting: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 animate-pulse',
  Running: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  Stopping: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
  Failed: 'bg-red-500/15 text-red-600 dark:text-red-400',
  Completed: 'bg-sky-500/15 text-sky-600 dark:text-sky-400'
}
const STACK_STYLE: Record<string, string> = {
  'Next.js': 'bg-zinc-900 text-white dark:bg-white dark:text-black', Vite: 'bg-violet-500/15 text-violet-600 dark:text-violet-300',
  React: 'bg-sky-500/15 text-sky-600 dark:text-sky-300', Node: 'bg-green-600/15 text-green-700 dark:text-green-300',
  Laravel: 'bg-rose-500/15 text-rose-600 dark:text-rose-300', PHP: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300',
  Rust: 'bg-orange-500/15 text-orange-700 dark:text-orange-300', Docker: 'bg-blue-500/15 text-blue-600 dark:text-blue-300'
}
const stackStyle = (s: string) => STACK_STYLE[s] ?? (['Django', 'FastAPI', 'Flask', 'Streamlit', 'Python'].includes(s)
  ? 'bg-yellow-500/15 text-yellow-700 dark:text-yellow-300' : 'bg-zinc-500/15 text-zinc-500')

const MOD = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+'
const btn = 'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs hover:bg-zinc-500/15 disabled:opacity-40 cursor-pointer disabled:cursor-default'

export default function App() {
  const [projects, setProjects] = useState<ProjectView[]>([])
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('All')
  const [sessions, setSessions] = useState<string[]>([]) // projects with a workspace tab
  const [active, setActive] = useState<string | null>(null) // shown tab; null = workspace closed
  const [editing, setEditing] = useState<string | null>(null)
  const [logsFor, setLogsFor] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [notices, setNotices] = useState<{ id: number; text: string }[]>([])
  const [dark, setDark] = useState(localStorage.theme !== 'light')
  const [dragging, setDragging] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)

  const notify = (text: string) => {
    const id = Date.now() + Math.random()
    setNotices((n) => [...n, { id, text }])
    setTimeout(() => setNotices((n) => n.filter((x) => x.id !== id)), 7000)
  }
  const report = ({ added, skipped }: { added: string[]; skipped: string[] }) => {
    if (added.length) notify(`Added ${added.join(', ')}`)
    if (skipped.length) notify(`Skipped ${skipped.join(', ')}`)
  }
  const safe = (fn: () => Promise<unknown>) => fn().catch((e) => notify(errMsg(e)))

  useEffect(() => {
    api.list().then(setProjects)
    const offs = [api.onProjects(setProjects), api.onNotice(notify)]
    return () => offs.forEach((off) => off())
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    localStorage.theme = dark ? 'dark' : 'light'
  }, [dark])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); searchRef.current?.focus() }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); safe(() => api.pickFolders().then(report)) }
      if (e.key === 'Escape') { setEditing(null); setLogsFor(null); setSettingsOpen(false); setMenuFor(null) }
    }
    const onClick = () => setMenuFor(null)
    window.addEventListener('keydown', onKey)
    window.addEventListener('click', onClick)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('click', onClick) }
  }, [])

  const openWorkspace = (id: string) => { setSessions((s) => (s.includes(id) ? s : [...s, id])); setActive(id) }
  const closeSession = (id: string) => {
    disposeTerm(id)
    api.ptyKill(id)
    const rest = sessions.filter((s) => s !== id)
    setSessions(rest)
    if (active === id) setActive(rest.at(-1) ?? null)
  }
  // Play opens the workspace so the live preview appears as soon as the server is up.
  const play = (p: ProjectView) => { openWorkspace(p.id); safe(() => api.play(p.id)) }
  /** Open the project's terminal and start Claude Code with the failure as its first prompt. */
  const fixWithClaude = (p: ProjectView) => {
    // One line, no straight quotes: the prompt is passed inside single quotes in PowerShell, bash and zsh alike.
    const prompt = `DevRunner could not start this project. Start command: ${p.command || '(none)'}. Folder: ${p.cwd || '.'}. Error: ${(p.error ?? '').slice(0, 1500)} Find the cause, fix it so the project starts, and tell me what you changed.`
      .replace(/[\x00-\x1f]+/g, ' ').replaceAll("'", '’')
    openWorkspace(p.id)
    setTimeout(() => api.ptyWrite(p.id, `claude '${prompt}'\r`), 600)
  }
  const remove = (p: ProjectView) => {
    if (!confirm(`Remove "${p.name}" from DevRunner?\n\nOnly the DevRunner record is removed. No files on disk are touched.`)) return
    closeSession(p.id)
    safe(() => api.remove(p.id))
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean)
    if (paths.length) safe(() => api.addPaths(paths).then(report))
  }

  const stacks = useMemo(() => [...new Set(projects.map((p) => p.detected.stack))].sort(), [projects])
  const shown = projects.filter((p) => {
    const q = query.toLowerCase()
    const matches = !q || [p.name, p.path, p.detected.stack, String(p.port)].some((s) => s.toLowerCase().includes(q))
    const f = filter === 'All' || p.status === filter || (filter === 'Running' && p.status === 'Starting') || p.detected.stack === filter
    return matches && f
  })
  const running = projects.filter((p) => p.status === 'Running')
  const editingProject = projects.find((p) => p.id === editing)
  const logsProject = projects.find((p) => p.id === logsFor)
  const overlayOpen = !!(editingProject || logsProject || settingsOpen || menuFor) // native preview view would cover these, so hide it

  return (
    <div
      className="flex h-full flex-col bg-white text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100"
      onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false) }}
      onDrop={onDrop}
    >
      {/* Top bar */}
      <header className="flex items-center gap-3 border-b border-zinc-200 px-4 py-2.5 dark:border-zinc-800">
        <div className="flex items-center gap-2 font-semibold tracking-tight">
          <span className="grid h-6 w-6 place-items-center rounded-md bg-emerald-500 text-[11px] text-black">▶</span>
          DevRunner
        </div>
        <div className="ml-2 flex gap-3 text-xs text-zinc-500">
          <span><b className="text-zinc-900 dark:text-zinc-100">{projects.length}</b> projects</span>
          <span><b className="text-emerald-500">{running.length}</b> running</span>
          <span><b className="mono text-zinc-900 dark:text-zinc-100">{running.length}</b> ports active</span>
        </div>
        <input
          ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Search projects  (${MOD}K)`}
          className="ml-auto w-64 rounded-md border border-zinc-200 bg-transparent px-2.5 py-1.5 text-xs outline-none focus:border-emerald-500 dark:border-zinc-800"
        />
        <button className={btn} onClick={() => setDark(!dark)} title="Toggle theme">{dark ? '☀' : '☾'}</button>
        <button className={btn} onClick={() => setSettingsOpen(true)} title="AI Resolver Settings" aria-label="AI Resolver Settings">⚙</button>
        <button
          className="rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-medium text-black hover:bg-emerald-400"
          onClick={() => safe(() => api.pickFolders().then(report))}
        >
          + Add / Scan Folders
        </button>
      </header>

      {/* Filters */}
      <div className="flex flex-wrap gap-1.5 px-4 py-2">
        {['All', 'Running', 'Paused', 'Failed', ...stacks].map((f) => (
          <button
            key={f} onClick={() => setFilter(f)}
            className={`rounded-full px-2.5 py-0.5 text-xs ${filter === f ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-black' : 'text-zinc-500 hover:bg-zinc-500/15'}`}
          >
            {f}
          </button>
        ))}
      </div>

      {/* Project table */}
      <main className="relative min-h-0 flex-1 overflow-auto px-4">
        {projects.length === 0 ? (
          <div className="grid h-full place-items-center text-center text-zinc-500">
            <div>
              <p className="text-base text-zinc-700 dark:text-zinc-300">No projects yet</p>
              <p className="mt-1">Drop project folders here, or use <b>+ Add / Scan Folders</b> ({MOD}O).</p>
            </div>
          </div>
        ) : (
          <table className="w-full table-fixed text-left">
            <thead className="sticky top-0 bg-white text-[11px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-950">
              <tr>
                <th className="w-[38%] py-2 font-medium">Project Name</th>
                <th className="w-[28%] py-2 font-medium">Project URL</th>
                <th className="w-[20%] py-2 font-medium">Status</th>
                <th className="w-[14%] py-2 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => {
                const url = p.url ?? `http://localhost:${p.port}`
                const live = p.status === 'Running'
                const busy = p.status === 'Starting' || p.status === 'Running'
                return (
                  <tr key={p.id} data-testid={`row-${p.name}`} className={`border-t border-zinc-100 align-top dark:border-zinc-900 ${active === p.id ? 'bg-emerald-500/5' : ''}`}>
                    <td className="py-2 pr-3">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium">{p.name}</span>
                        <span className={`rounded px-1.5 py-px text-[10px] font-medium ${stackStyle(p.detected.stack)}`}>{p.detected.stack}</span>
                        {p.detected.gitRemote && (
                          <button className={btn} title={p.detected.gitRemote} onClick={() => api.openExternal(p.detected.gitRemote!)}>
                            <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-label="Git repository"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38v-1.33c-2.23.48-2.7-1.07-2.7-1.07-.36-.92-.89-1.17-.89-1.17-.73-.5.06-.49.06-.49.8.06 1.23.83 1.23.83.72 1.22 1.88.87 2.34.66.07-.52.28-.87.5-1.07-1.78-.2-3.65-.89-3.65-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.2c0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" /></svg>
                          </button>
                        )}
                        <button className={btn} title="Open folder" onClick={() => api.openFolder(p.id)}>📁</button>
                      </div>
                      <div className="mono truncate text-[11px] text-zinc-500" title={p.path}>{p.path}</div>
                      {p.detected.installHint && (
                        <div className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-400">
                          Dependencies missing — run <span className="mono">{p.detected.installHint}</span>
                        </div>
                      )}
                    </td>
                    <td className="py-2 pr-3">
                      <div className="flex items-center gap-1">
                        <button
                          className={`mono truncate text-left text-xs ${live ? 'text-emerald-600 hover:underline dark:text-emerald-400' : 'text-zinc-500'}`}
                          onClick={() => openWorkspace(p.id)} title="Open in live preview"
                        >
                          {url}
                        </button>
                        <button className={btn} title="Copy URL" onClick={() => { void navigator.clipboard.writeText(url); notify('URL copied') }}>⧉</button>
                        <button className={btn} title="Open in external browser" disabled={!live} onClick={() => api.openExternal(url)}>↗</button>
                      </div>
                      <span className="mono mt-0.5 inline-block rounded bg-zinc-500/10 px-1.5 text-[10px] text-zinc-500" data-testid="port">:{p.port}</span>
                    </td>
                    <td className="py-2 pr-3">
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_STYLE[p.status]}`} data-testid="status">● {p.status}</span>
                      {p.status === 'Starting' && p.phase && <div className="mt-1 text-[11px] text-zinc-500" data-testid="phase">{p.phase}</div>}
                      {p.error && (
                        <div className={`mono mt-1 line-clamp-2 text-[11px] ${p.status === 'Failed' ? 'text-red-500' : 'text-zinc-500'}`} title={p.error}>{p.error.split('\n')[0]}</div>
                      )}
                      {p.status === 'Failed' && (
                        <div className="mt-1 flex flex-wrap gap-1" data-testid="recovery">
                          <button className={`${btn} text-[11px]`} onClick={() => { openWorkspace(p.id); safe(() => api.retry(p.id)) }}>Auto-Detect &amp; Retry</button>
                          <button className={`${btn} text-[11px]`} onClick={() => safe(async () => { if (await api.pickFile(p.id)) openWorkspace(p.id) })}>Pick Script/File</button>
                          <button className={`${btn} text-[11px]`} onClick={() => fixWithClaude(p)}>Fix with Claude Code</button>
                        </div>
                      )}
                    </td>
                    <td className="relative py-2 text-right">
                      <button
                        aria-label={`${busy ? 'Pause' : 'Play'} ${p.name}`}
                        disabled={p.status === 'Stopping'}
                        onClick={() => (busy ? safe(() => api.pause(p.id)) : play(p))}
                        className={`h-7 w-7 rounded-md text-sm disabled:opacity-40 ${busy ? 'bg-amber-500/15 text-amber-600 hover:bg-amber-500/25 dark:text-amber-400' : 'bg-emerald-500/15 text-emerald-600 hover:bg-emerald-500/25 dark:text-emerald-400'}`}
                      >
                        {busy ? '⏸' : '▶'}
                      </button>
                      <button
                        aria-label={`More actions for ${p.name}`} className={`${btn} ml-1 h-7`}
                        onClick={(e) => { e.stopPropagation(); setMenuFor(menuFor === p.id ? null : p.id) }}
                      >
                        ⋯
                      </button>
                      {menuFor === p.id && (
                        <div className="absolute right-0 z-10 mt-1 w-44 rounded-md border border-zinc-200 bg-white py-1 text-left shadow-lg dark:border-zinc-800 dark:bg-zinc-900">
                          {[
                            ['Open Claude Code', () => openWorkspace(p.id)],
                            ['Edit Run Config', () => setEditing(p.id)],
                            ['View Logs', () => setLogsFor(p.id)],
                            ['Remove', () => remove(p)]
                          ].map(([label, fn]) => (
                            <button key={label as string} onClick={fn as () => void}
                              className={`block w-full px-3 py-1.5 text-left text-xs hover:bg-zinc-500/15 ${label === 'Remove' ? 'text-red-500' : ''}`}>
                              {label as string}
                            </button>
                          ))}
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        {dragging && (
          <div className="pointer-events-none absolute inset-2 grid place-items-center rounded-xl border-2 border-dashed border-emerald-500 bg-emerald-500/10 text-emerald-500">
            Drop folders to register them
          </div>
        )}
      </main>

      {active && (
        <Workspace
          projects={projects} sessions={sessions} active={active} setActive={setActive}
          closeSession={closeSession} closeAll={() => setActive(null)} previewHidden={overlayOpen}
          onPlay={play}
        />
      )}

      {editingProject && (
        <EditDrawer
          project={editingProject} onClose={() => setEditing(null)}
          runInTerminal={(cmd) => { openWorkspace(editingProject.id); setEditing(null); setTimeout(() => api.ptyWrite(editingProject.id, `${cmd}\r`), 600) }}
        />
      )}
      {logsProject && <LogsModal project={logsProject} onClose={() => setLogsFor(null)} />}
      {settingsOpen && <ResolverSettingsDrawer onClose={() => setSettingsOpen(false)} />}

      <div className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2">
        {notices.map((n) => (
          <div key={n.id} role="status" className="rounded-md bg-zinc-900 px-3 py-2 text-xs text-white shadow-lg dark:bg-zinc-100 dark:text-black">{n.text}</div>
        ))}
      </div>
    </div>
  )
}
