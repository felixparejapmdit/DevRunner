// Play/Pause process engine: one managed child process tree per project.
import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { isListening, isPortFree } from './ports'
import { STATIC_CMD } from './detect'
import type { Project, Runtime } from '../shared/types'

interface Run { child?: ChildProcess; runtime: Runtime; log: string[]; logSize: number; pending: string; logPort?: number; lastOutput: number; cwd?: string; compose?: boolean; logHost?: string }

const runs = new Map<string, Run>()
let onChange: (id: string) => void = () => {}
let onLog: (id: string, chunk: string) => void = () => {}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const LOCAL_URL = /https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/
// Installs and first compiles can take long; give up only after this long without any output (or the hard cap).
const SILENCE_TIMEOUT_MS = 120_000
const MAX_START_MS = 30 * 60_000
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
  r.lastOutput = Date.now()
  r.log.push(text)
  r.logSize += text.length
  while (r.logSize > 500_000 && r.log.length > 1) r.logSize -= r.log.shift()!.length
  r.pending += text
}

// Plain-language first line for common failures; the raw log lines follow it.
const HINTS: [RegExp, string][] = [
  [/dockerDesktopLinuxEngine|docker_engine|Cannot connect to the Docker daemon|docker daemon is not running/i, 'Docker is not running and could not be started automatically. Start Docker (Docker Desktop, or "sudo systemctl start docker" on Linux), then press Play.'],
  [/could not determine which binary to run/i, 'This Cargo workspace has several programs. Set "cargo run -p <package>" in Edit Run Config.'],
  [/is not recognized as an internal or external command|command not found|: not found/i, 'A required tool is not installed or not on PATH. Check the start command in Edit Run Config.'],
  [/Cannot find module|MODULE_NOT_FOUND|ModuleNotFoundError|No module named/i, 'Dependencies are missing. Run the install command in the terminal, then press Play.'],
  [/EADDRINUSE|address already in use|Only one usage of each socket address/i, 'The port is already in use by another program.']
]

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

const newRun = (): Run => ({ runtime: { status: 'Starting' }, log: [], logSize: 0, pending: '', lastOutput: Date.now() })

/** Show Starting while Play prepares (fresh detection, Docker startup); Pause during this cancels it. */
export function markStarting(id: string, note?: string) {
  const r = newRun()
  if (note) append(r, `${note}\n`)
  runs.set(id, r)
  onChange(id)
}

/** Update the preparation sub-label while no child process has been started yet. */
export function setPreparationPhase(id: string, phase: string) {
  const r = runs.get(id)
  if (r && r.runtime.status === 'Starting') set(id, r, { phase })
}

/** Finish preparation as a normal Failed run when detection or AI resolution cannot produce a command. */
export function failPreparing(id: string, error: string) {
  const r = runs.get(id)
  if (r && r.runtime.status === 'Starting' && !r.child) set(id, r, { status: 'Failed', phase: undefined, error })
}

/** Killing `docker compose up` leaves the containers running, so stop them explicitly. */
const composeStop = (r: Run) =>
  new Promise<void>((res) => (r.compose ? execFile('docker', ['compose', 'stop'], { cwd: r.cwd, timeout: 60_000, windowsHide: true }, () => res()) : res()))

const COMPILING = /compil|bundl|building|transpil/i
const setPhase = (id: string, r: Run, phase: string) => { if (r.runtime.phase !== phase) set(id, r, { phase }) }
const current = (id: string, r: Run) => runs.get(id) === r && r.runtime.status === 'Starting'

/** Spawn one process tree whose output goes to the project log. `file` null: `cmd` runs in a shell. */
function launch(id: string, r: Run, cmd: string, args: string[] | null, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  append(r, `> ${args ? 'built-in static server' : cmd}\n`)
  const child = args
    ? spawn(cmd, args, { cwd, windowsHide: true, detached: !isWin, env })
    : spawn(cmd, { cwd, shell: true, windowsHide: true, detached: !isWin, env })
  r.child = child
  const onData = (b: Buffer) => {
    const text = b.toString()
    append(r, text)
    const clean = text.replace(ANSI, '')
    const m = clean.match(LOCAL_URL)
    if (m) { r.logHost = m[1]; r.logPort = Number(m[2]) }
    if (current(id, r) && r.runtime.phase === 'Waiting for port…' && COMPILING.test(clean)) setPhase(id, r, 'Compiling…')
  }
  child.stdout!.on('data', onData)
  child.stderr!.on('data', onData)
  child.on('error', (e) => append(r, `\n${e.message}\n`))
  return child
}

const exitCode = (c: ChildProcess) => new Promise<number | null>((res) => (alive(c) ? c.once('exit', (code) => res(code)) : res(c.exitCode)))

/** The built-in static file server ships next to the main bundle (unpacked from asar so a plain Node can load it). */
const staticServer = () => join(__dirname, 'static-server.js').replace(`app.asar${sep}`, `app.asar.unpacked${sep}`)

/**
 * `prep` (e.g. "npm install") runs first as its own step, so Play works on a fresh clone.
 * `fixedPort`: where the app really listens when DevRunner cannot choose (e.g. a port published in compose).
 */
export function start(p: Project, port: number, prep?: string, fixedPort?: number): void {
  const prev = runs.get(p.id)
  const r = newRun()
  if (prev && !prev.child) for (const chunk of prev.log) append(r, chunk) // keep notes from the preparing phase
  runs.set(p.id, r)
  const cwd = join(p.path, p.cwd || '')
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return set(p.id, r, { status: 'Failed', error: `Folder not found: ${cwd}` })
  if (!p.command.trim()) return set(p.id, r, { status: 'Failed', error: 'No start command. Set one in Edit Run Config.' })
  r.cwd = cwd
  void run(p, r, cwd, port, prep, fixedPort)
}

async function run(p: Project, r: Run, cwd: string, port: number, prep?: string, fixedPort?: number) {
  const env = { ...process.env, ...p.env, PORT: String(port), BROWSER: 'none' }
  const fail = (lead: string) => {
    const tail = lastLines(r)
    const hint = HINTS.find(([re]) => re.test(tail))?.[1]
    set(p.id, r, { status: 'Failed', url: undefined, phase: undefined, error: `${hint ?? lead}\n${tail}` })
  }

  if (prep) {
    setPhase(p.id, r, 'Installing deps…')
    const code = await exitCode(launch(p.id, r, prep, null, cwd, env))
    append(r, `\n[install exited with code ${code}]\n`)
    if (!current(p.id, r)) return // paused meanwhile
    if (code !== 0) return fail(`Installing dependencies failed (exit code ${code}). See the log below.`)
  }

  const command = p.command.trim()
  r.compose = /^docker(-compose| compose)\b/.test(command)
  setPhase(p.id, r, 'Waiting for port…')
  const child = command.startsWith(`${STATIC_CMD} `) || command === STATIC_CMD
    ? launch(p.id, r, process.execPath, [staticServer(), String(port), resolve(cwd, command.slice(STATIC_CMD.length).trim().replace(/^["']|["']$/g, '') || '.')], cwd, { ...env, ELECTRON_RUN_AS_NODE: '1' })
    : launch(p.id, r, command.replaceAll('{PORT}', String(port)), null, cwd, env)
  child.on('exit', async (code) => {
    append(r, `\n[process exited with code ${code}]\n`)
    if (runs.get(p.id) !== r || r.runtime.status === 'Stopping') return // stop() finishes the transition
    // A CLI that finishes cleanly is done, not broken (unless it left a server behind, e.g. a daemonizing launcher).
    if (code === 0 && r.runtime.status === 'Starting' && !(await isListening(r.logPort ?? fixedPort ?? port)))
      return set(p.id, r, { status: 'Completed', url: undefined, phase: undefined, error: 'Completed (CLI exit 0)' })
    if (code === 0 && r.runtime.status === 'Starting') return // the probe reports Running
    fail(`Stopped unexpectedly (exit code ${code}). See the log below.`)
  })

  // Readiness: the port printed in the logs (true port) or the assigned one must accept TCP connections.
  const t0 = Date.now()
  while (current(p.id, r)) {
    const target = r.logPort ?? fixedPort ?? port
    if (await isListening(target)) {
      // Some apps only accept the host they bind to (Host-header checks), so reuse the host they printed.
      const host = r.logHost === '127.0.0.1' || r.logHost === 'localhost' ? r.logHost : r.compose ? '127.0.0.1' : 'localhost'
      if (r.runtime.status === 'Starting') set(p.id, r, { status: 'Running', url: `http://${host}:${target}`, error: undefined, phase: undefined })
      return
    }
    const silent = Date.now() - r.lastOutput > SILENCE_TIMEOUT_MS
    if (silent || Date.now() - t0 > MAX_START_MS) {
      set(p.id, r, { status: 'Stopping' })
      await killTree(r.child!)
      await composeStop(r)
      const why = silent ? `No output for ${SILENCE_TIMEOUT_MS / 1000}s and nothing answering on localhost:${target}.` : `Still not answering on localhost:${target} after ${MAX_START_MS / 60_000} minutes.`
      set(p.id, r, { status: 'Failed', phase: undefined, error: `${why} If this is not a web app, there is nothing to preview.\n${lastLines(r)}` })
      return
    }
    await sleep(500)
  }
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
  await composeStop(r)
  // Verify the port was released before reporting Paused.
  let released = true
  if (port) {
    released = false
    for (let i = 0; i < 20 && !released; i++) { released = await isPortFree(port); if (!released) await sleep(250) }
  }
  set(id, r, { status: 'Paused', url: undefined, phase: undefined, error: released ? undefined : `Stopped, but port ${port} is still held by a leftover process.` })
}

/** On app quit: force-kill every managed tree synchronously so no dev server is left behind. */
export function stopAllSync() {
  for (const r of runs.values()) {
    if (r.compose && r.cwd) try { execFileSync('docker', ['compose', 'stop'], { cwd: r.cwd, stdio: 'ignore', timeout: 30_000 }) } catch { /* engine gone */ }
    if (!alive(r.child) || !r.child!.pid) continue
    try {
      if (isWin) execFileSync('taskkill', ['/PID', String(r.child!.pid), '/T', '/F'], { stdio: 'ignore' })
      else signalGroup(r.child!, 'SIGKILL')
    } catch { /* already gone */ }
  }
}
