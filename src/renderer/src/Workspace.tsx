import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import type { ProjectView } from '../../shared/types'

const api = window.api
const btn = 'rounded px-2 py-1 text-xs hover:bg-zinc-500/15 disabled:opacity-40 cursor-pointer disabled:cursor-default'

// Terminals live outside React so switching tabs keeps each session's scrollback and running process.
const terms = new Map<string, { term: Terminal; fit: FitAddon; el: HTMLDivElement; opened: boolean }>()
api.onPtyData((id, data) => terms.get(id)?.term.write(data))
api.onPtyExit((id) => terms.get(id)?.term.write('\r\n\x1b[33m[shell exited, close and reopen this tab to restart]\x1b[0m\r\n'))

function getTerm(id: string) {
  let t = terms.get(id)
  if (!t) {
    const el = document.createElement('div')
    el.style.height = '100%'
    const term = new Terminal({
      fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 12, cursorBlink: true, allowProposedApi: true,
      theme: { background: '#09090b', foreground: '#e4e4e7', cursor: '#10b981', selectionBackground: '#10b98155' }
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon((_e, uri) => api.openExternal(uri)))
    term.onData((d) => api.ptyWrite(id, d))
    t = { term, fit, el, opened: false }
    terms.set(id, t)
    api.ptyOpen(id).catch((e: unknown) =>
      term.write(`\x1b[31mCould not start the terminal: ${String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': /, '')}\x1b[0m\r\n`))
  }
  return t
}

export function disposeTerm(id: string) {
  terms.get(id)?.term.dispose()
  terms.delete(id)
}

function TerminalPane({ project }: { project: ProjectView }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const t = getTerm(project.id)
    box.current!.appendChild(t.el)
    if (!t.opened) { t.term.open(t.el); t.opened = true }
    const refit = () => {
      if (!box.current?.offsetWidth) return
      t.fit.fit()
      api.ptyResize(project.id, t.term.cols, t.term.rows)
    }
    const ro = new ResizeObserver(refit)
    ro.observe(box.current!)
    refit()
    t.term.focus()
    return () => { ro.disconnect(); t.el.remove() }
  }, [project.id])

  const run = (cmd: string) => { api.ptyWrite(project.id, `${cmd}\r`); terms.get(project.id)?.term.focus() }
  return (
    <div className="flex min-w-0 flex-1 flex-col border-r border-zinc-800 bg-[#09090b]">
      <div className="flex items-center gap-1 border-b border-zinc-800 px-2 py-1 text-zinc-300">
        <span className="mono mr-auto truncate text-[11px] text-zinc-500">{project.path}</span>
        {project.detected.installHint && <button className={btn} onClick={() => run(project.detected.installHint!)}>Run {project.detected.installHint}</button>}
        <button className="rounded bg-orange-500/90 px-2 py-1 text-xs font-medium text-black hover:bg-orange-400" onClick={() => run('claude')}>
          ✳ Launch Claude Code
        </button>
      </div>
      <div ref={box} className="min-h-0 flex-1" data-testid="terminal" />
    </div>
  )
}

function PreviewPane({ project, hidden, onPlay }: { project: ProjectView; hidden: boolean; onPlay: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const [mobile, setMobile] = useState(false)
  const [nav, setNav] = useState({ canBack: false, canForward: false })
  const [input, setInput] = useState('')
  const url = project.status === 'Running' ? project.url : undefined
  const visible = !!url && !hidden

  useEffect(() => api.onPreviewState((s) => { setNav(s); setInput(s.url) }), [])

  // Point the preview at the project's real running URL whenever it (or the selected project) changes.
  useEffect(() => {
    setInput(url ?? `http://localhost:${project.port}`) // never show another project's address
    if (url) void api.previewLoad(url)
  }, [url, project.id, project.port])

  // Keep the native view glued to this pane's rectangle.
  useEffect(() => {
    if (!visible) { api.previewHide(); return }
    const sync = () => {
      const r = box.current!.getBoundingClientRect()
      const w = mobile ? Math.min(390, r.width) : r.width
      api.previewBounds({ x: r.x + (r.width - w) / 2, y: r.y, width: w, height: r.height })
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(box.current!)
    window.addEventListener('resize', sync)
    return () => { ro.disconnect(); window.removeEventListener('resize', sync); api.previewHide() }
  }, [visible, mobile])

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-zinc-200 px-2 py-1 dark:border-zinc-800">
        <button className={btn} disabled={!url || !nav.canBack} onClick={() => api.previewNav('back')} title="Back">←</button>
        <button className={btn} disabled={!url || !nav.canForward} onClick={() => api.previewNav('forward')} title="Forward">→</button>
        <button className={btn} disabled={!url} onClick={() => api.previewNav('reload')} title="Refresh">⟳</button>
        <input
          value={input} onChange={(e) => setInput(e.target.value)} disabled={!url} data-testid="preview-url"
          onKeyDown={(e) => { if (e.key === 'Enter') void api.previewLoad(/^https?:\/\//.test(input) ? input : `http://${input}`) }}
          className="mono min-w-0 flex-1 rounded border border-zinc-200 bg-transparent px-2 py-0.5 text-[11px] outline-none focus:border-emerald-500 dark:border-zinc-800"
        />
        <button className={`${btn} ${!mobile ? 'bg-zinc-500/15' : ''}`} onClick={() => setMobile(false)} title="Desktop viewport">🖥</button>
        <button className={`${btn} ${mobile ? 'bg-zinc-500/15' : ''}`} onClick={() => setMobile(true)} title="Mobile viewport">📱</button>
        <button className={btn} disabled={!url} onClick={() => api.previewNav('devtools')} title="Toggle DevTools">{'</>'}</button>
        <button className={btn} disabled={!url} onClick={() => api.openExternal(input || url!)} title="Open in external browser">↗</button>
      </div>
      <div ref={box} className="relative min-h-0 flex-1 bg-zinc-100 dark:bg-zinc-900" data-testid="preview">
        {!url && (
          <div className="absolute inset-0 grid place-items-center p-6 text-center text-zinc-500">
            {project.status === 'Starting' ? (
              <p className="animate-pulse">Starting {project.name} on port {project.port}…</p>
            ) : project.status === 'Failed' ? (
              <div>
                <p className="text-red-500">{project.name} failed to start</p>
                <pre className="mono mt-2 max-h-40 max-w-xl overflow-auto whitespace-pre-wrap text-left text-[11px]">{project.error}</pre>
                <button className="mt-3 rounded-md bg-emerald-500 px-3 py-1.5 text-xs text-black" onClick={onPlay}>▶ Try again</button>
              </div>
            ) : (
              <div>
                <p>The live preview appears here when {project.name} is running.</p>
                <button className="mt-3 rounded-md bg-emerald-500 px-3 py-1.5 text-xs text-black" onClick={onPlay} disabled={project.status === 'Stopping'}>
                  ▶ Start on port {project.port}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export function Workspace(props: {
  projects: ProjectView[]; sessions: string[]; active: string; previewHidden: boolean
  setActive: (id: string) => void; closeSession: (id: string) => void; closeAll: () => void; onPlay: (p: ProjectView) => void
}) {
  const { projects, sessions, active, setActive, closeSession, closeAll, previewHidden, onPlay } = props
  const project = projects.find((p) => p.id === active)
  if (!project) return null
  return (
    <section className="flex h-[58vh] flex-col border-t border-zinc-200 dark:border-zinc-800" data-testid="workspace">
      <div className="flex items-center gap-1 border-b border-zinc-200 px-2 py-1 dark:border-zinc-800">
        <span className="mr-2 text-[11px] font-medium uppercase tracking-wide text-zinc-500">Dev Workspace</span>
        {sessions.map((id) => {
          const p = projects.find((x) => x.id === id)
          if (!p) return null
          return (
            <div key={id} className={`flex items-center rounded-md text-xs ${id === active ? 'bg-zinc-500/15' : 'hover:bg-zinc-500/10'}`}>
              <button className="px-2 py-1" onClick={() => setActive(id)}>
                <span className={p.status === 'Running' ? 'text-emerald-500' : 'text-zinc-500'}>●</span> {p.name}
              </button>
              <button className="pr-2 text-zinc-500 hover:text-red-500" title="Close tab (ends the terminal session)"
                onClick={() => closeSession(id)}>×</button>
            </div>
          )
        })}
        <button className={`${btn} ml-auto`} onClick={closeAll} title="Hide workspace (sessions keep running)">▾ Hide</button>
      </div>
      <div className="flex min-h-0 flex-1">
        <TerminalPane project={project} />
        <PreviewPane project={project} hidden={previewHidden} onPlay={() => onPlay(project)} />
      </div>
    </section>
  )
}
