// Play/Pause process engine: one managed child process tree per project.
import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isListening, isPortFree } from './ports'
import type { Project, Runtime } from '../shared/types'

interface Run { child?: ChildProcess; runtime: Runtime; log: string[]; logSize: number; pending: string; logPort?: number }

const runs = new Map<string, Run>()
let onChange: (id: string) => void = () => {}
let onLog: (id: string, chunk: string) => void = () => {}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/
const START_TIMEOUT_MS = 120_000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function initRunner(hooks: { onChange: (id: string) => void; onLog: (id: string, chunk: string) => void }) {
  ;({ onChange, onLog } = hooks)
  // Batch log output so a chatty build never floods the renderer.
  setInterval(() => {
    for (const [id, r] of runs) if (r.pending) { onLog(id, r.pending); r.pending = '' }
  }, 100)
}

export const getRuntime = (id: string): Runtime => runs.get(id)?.runtime ?? { status: 'Paused' }
export const getLog = (id: string) => runs.get(id)?.log.join('') ?? ''
export const isActive = (id: string) => ['Starting', 'Running', 'Stopping'].includes(getRuntime(id).status)
/** Ports actually bound by running projects (may differ from the assigned port if a framework ignored it). */
export const activePorts = () => [...runs.values()].flatMap((r) => (r.runtime.url ? [Number(new URL(r.runtime.url).port)] : []))

function set(id: string, r: Run, patch: Partial<Runtime>) {
  r.runtime = { ...r.runtime, ...patch }
  onChange(id)
}

function append(r: Run, text: string) {
  r.log.push(text)
  r.logSize += text.length
  while (r.logSize > 500_000 && r.log.length > 1) r.logSize -= r.log.shift()!.length
  r.pending += text
}

const lastLines = (r: Run) =>
  r.log.join('').replace(ANSI, '').split(/\r?\n/).filter((l) => l.trim()).slice(-8).join('\n')

const alive = (c?: ChildProcess) => !!c && c.exitCode === null && c.signalCode === null

const isWin = process.platform === 'win32'

/** Signal the child's whole process group (POSIX: the child was spawned detached, so it leads its own group). */
function signalGroup(child: ChildProcess, sig: NodeJS.Signals) {
  try { process.kill(-child.pid!, sig) } catch { /* group already gone */ }
}

/** Kill the whole process tree (shell + dev server + its workers). */
const killTree = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (!child.pid) return resolve()
    if (isWin) return void execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => resolve())
    signalGroup(child, 'SIGTERM') // graceful first
    setTimeout(() => signalGroup(child, 'SIGKILL'), 3000) // then anything that ignored SIGTERM
    resolve()
  })

export function start(p: Project, port: number): void {
  const r: Run = { runtime: { status: 'Starting' }, log: [], logSize: 0, pending: '' }
  runs.set(p.id, r)
  const cwd = join(p.path, p.cwd || '')
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return set(p.id, r, { status: 'Failed', error: `Folder not found: ${cwd}` })
  if (!p.command.trim()) return set(p.id, r, { status: 'Failed', error: 'No start command. Set one in Edit Run Config.' })
  onChange(p.id)

  const command = p.command.replaceAll('{PORT}', String(port))
  append(r, `> ${command}\n`)
  const child = spawn(command, {
    cwd, shell: true, windowsHide: true, detached: !isWin,
    env: { ...process.env, ...p.env, PORT: String(port), BROWSER: 'none' }
  })
  r.child = child
  const onData = (b: Buffer) => {
    const text = b.toString()
    append(r, text)
    const m = text.replace(ANSI, '').match(LOCAL_URL)
    if (m) r.logPort = Number(m[1])
  }
  child.stdout!.on('data', onData)
  child.stderr!.on('data', onData)
  child.on('error', (e) => append(r, `\n${e.message}\n`))
  child.on('exit', (code) => {
    append(r, `\n[process exited with code ${code}]\n`)
    if (runs.get(p.id) !== r || r.runtime.status === 'Stopping') return // stop() finishes the transition
    set(p.id, r, { status: 'Failed', url: undefined, error: lastLines(r) || `Process exited with code ${code}` })
  })

  // Readiness: the port printed in the logs (true port) or the assigned one must accept TCP connections.
  const t0 = Date.now()
  const probe = async () => {
    while (r.runtime.status === 'Starting' && runs.get(p.id) === r) {
      const target = r.logPort ?? port
      if (await isListening(target)) {
        if (r.runtime.status === 'Starting') set(p.id, r, { status: 'Running', url: `http://localhost:${target}`, error: undefined })
        return
      }
      if (Date.now() - t0 > START_TIMEOUT_MS) {
        set(p.id, r, { status: 'Stopping' })
        await killTree(child)
        set(p.id, r, { status: 'Failed', error: `Timed out after ${START_TIMEOUT_MS / 1000}s waiting for localhost:${target}\n${lastLines(r)}` })
        return
      }
      await sleep(500)
    }
  }
  void probe()
}

export async function stop(id: string): Promise<void> {
  const r = runs.get(id)
  if (!r) return
  if (!alive(r.child)) return set(id, r, { status: 'Paused', url: undefined, error: undefined })
  const child = r.child!
  const port = r.runtime.url ? Number(new URL(r.runtime.url).port) : r.logPort
  set(id, r, { status: 'Stopping' })
  const exited = new Promise<void>((res) => (alive(child) ? child.once('exit', () => res()) : res()))
  await killTree(child)
  await Promise.race([exited, sleep(5000)])
  // Verify the port was released before reporting Paused.
  let released = true
  if (port) {
    released = false
    for (let i = 0; i < 20 && !released; i++) { released = await isPortFree(port); if (!released) await sleep(250) }
  }
  set(id, r, { status: 'Paused', url: undefined, error: released ? undefined : `Stopped, but port ${port} is still held by a leftover process.` })
}

/** On app quit: force-kill every managed tree synchronously so no dev server is left behind. */
export function stopAllSync() {
  for (const r of runs.values()) {
    if (!alive(r.child) || !r.child!.pid) continue
    try {
      if (isWin) execFileSync('taskkill', ['/PID', String(r.child!.pid), '/T', '/F'], { stdio: 'ignore' })
      else signalGroup(r.child!, 'SIGKILL')
    } catch { /* already gone */ }
  }
}
