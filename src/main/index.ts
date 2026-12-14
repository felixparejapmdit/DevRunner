import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, isAbsolute, sep } from 'node:path'
import { detect, scanProject, STATIC_CMD } from './detect'
import { getResolverSettings, resolveRunRecipe, saveAIResolverSettings } from './ai-resolver'
import { resolveWindowsPath } from './env'
import { allocatePort, isPortFree } from './ports'
import { activePorts, failPreparing, getLog, getRuntime, initRunner, isActive, markStarting, setPreparationPhase, start, stop, stopAllSync } from './runner'
import { killAllPty, killPty, openPty, resizePty, writePty } from './pty'
import { createPreview } from './preview'
import { loadProjects, saveProjects } from './store'
import type { Bounds, PortFlagStrategy, Project, RunRecipe } from '../shared/types'

if (process.env.DEVRUNNER_DATA_DIR) app.setPath('userData', process.env.DEVRUNNER_DATA_DIR) // isolated data for tests

// Apps opened from Finder / a desktop launcher don't inherit the login shell's PATH (nvm, Homebrew, ~/.local/bin),
// so npm, python or claude would be "not found". Ask the user's shell for its PATH once at startup.
if (process.platform !== 'win32') {
  try {
    const out = execFileSync(process.env.SHELL || '/bin/sh', ['-ilc', 'printf "__DR__%s__DR__" "$PATH"'], { encoding: 'utf8', timeout: 5000 })
    const path = out.split('__DR__')[1]
    if (path) process.env.PATH = path
  } catch { /* keep the inherited PATH */ }
} else process.env.PATH = resolveWindowsPath()

// If DevRunner itself was launched from an AI agent's terminal, don't pass "you are inside an agent" markers to the
// dev servers and terminals the user starts: Next.js then stops with an agent-only upgrade notice, and `claude`
// would think it is nested. Only session markers are removed; user config such as CLAUDE_CODE_USE_BEDROCK stays.
for (const k of ['CLAUDECODE', 'CLAUDE_CODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_IS_COWORK', 'CLAUDE_PID', 'CLAUDE_AGENT_SDK_VERSION', 'AI_AGENT', 'CODEX_CI', 'CODEX_SANDBOX', 'CODEX_THREAD_ID',
  'CURSOR_AGENT', 'CURSOR_TRACE_ID', 'GEMINI_CLI', 'ANTIGRAVITY_AGENT', 'AUGMENT_AGENT', 'OPENCODE_CLIENT']) delete process.env[k]

const samePath =(a: string, b: string) => (process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase())

let win: BrowserWindow | null = null
let projects: Project[] = []
const pendingRecipes = new Map<string, RunRecipe>()

const send = (ch: string, ...args: unknown[]) => { if (win && !win.isDestroyed()) win.webContents.send(ch, ...args) }
const views = () => projects.map((p) => ({ ...p, ...getRuntime(p.id) }))
const broadcast = () => send('projects', views())
const persist = () => { saveProjects(projects); broadcast() }
const openExternal = (url: string) => { if (/^https?:\/\//i.test(url)) void shell.openExternal(url) }

function find(id: string): Project {
  const p = projects.find((x) => x.id === id)
  if (!p) throw new Error('Unknown project')
  return p
}

// Port allocation runs one request at a time, so two projects can never be handed the same port.
let queue: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const r = queue.then(fn)
  queue = r.catch(() => {})
  return r
}
/** Every port held by another registered project, plus ports running projects actually bound. */
const takenPorts = (exceptId?: string) =>
  new Set([...projects.filter((p) => p.id !== exceptId).map((p) => p.port), ...activePorts()])

function portStrategy(command: string, stack: string): PortFlagStrategy {
  if (command.startsWith(STATIC_CMD)) return 'static_fallback'
  if (/artisan\s+serve/i.test(command)) return 'artisan'
  if (/uvicorn/i.test(command)) return 'uvicorn'
  if (/streamlit/i.test(command)) return 'streamlit'
  if (/\s-p\s*(?:=\s*)?\{PORT\}/i.test(command)) return 'cli_p'
  if (/--port(?:=|\s+)\{PORT\}/i.test(command)) return 'cli_port'
  if (command.includes('{PORT}')) return 'cli_port'
  return stack === 'Docker' ? 'none' : 'env_PORT'
}

function recipeFor(p: Project): RunRecipe {
  return p.recipe ?? {
    workingDirectory: p.cwd,
    command: p.command,
    envOverrides: { ...p.env },
    portFlagStrategy: portStrategy(p.command, p.detected.stack),
    stack: p.detected.stack,
    ...(p.detected.installHint ? { installCommand: p.detected.installHint } : {})
  }
}

function recipeDirectory(p: Project, recipe: RunRecipe): string | undefined {
  if (!recipe || typeof recipe.workingDirectory !== 'string' || typeof recipe.command !== 'string' || !recipe.command.trim() ||
      typeof recipe.stack !== 'string' || !recipe.envOverrides || typeof recipe.envOverrides !== 'object' || Array.isArray(recipe.envOverrides) ||
      Object.entries(recipe.envOverrides).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') ||
      !['env_PORT', 'cli_port', 'cli_p', 'artisan', 'uvicorn', 'streamlit', 'static_fallback', 'none'].includes(recipe.portFlagStrategy) ||
      isAbsolute(recipe.workingDirectory)) return undefined
  const directory = resolve(p.path, recipe.workingDirectory || '.')
  const rel = relative(p.path, directory)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  try {
    const realRoot = realpathSync(p.path)
    const realDirectory = realpathSync(directory)
    const realRel = relative(realRoot, realDirectory)
    if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return undefined
    return statSync(realDirectory).isDirectory() ? rel : undefined
  } catch { return undefined }
}

function addPaths(paths: string[]) {
  return serial(async () => {
    const added: string[] = []
    const skipped: string[] = []
    for (const raw of paths) {
      if (typeof raw !== 'string' || !raw) continue
      const dir = resolve(raw)
      const name = basename(dir)
      if (projects.some((p) => samePath(p.path, dir))) { skipped.push(`${name} (already added)`); continue }
      if (!(await stat(dir).then((s) => s.isDirectory(), () => false))) { skipped.push(`${name} (not a folder)`); continue }
      const detected = await detect(dir)
      const port = await allocatePort(takenPorts(), detected.ports)
      projects.push({ id: randomUUID(), name, path: dir, port, command: detected.command, cwd: detected.cwd ?? '', env: {}, detected })
      added.push(name)
    }
    if (added.length) persist()
    return { added, skipped }
  })
}

/**
 * Re-read the folder; adopt the new detected command and folder unless the user customized them or a run already
 * verified them. `force` (Auto-Detect & Retry) resets both to detection.
 */
async function redetect(p: Project, force = false) {
  if (!existsSync(p.path)) return
  const previous = p.detected
  const scan = await scanProject(p.path).catch(() => null)
  if (!scan) return
  if (force || (!p.verified && p.command === previous.command)) p.command = scan.detected.command
  if (force || (!p.verified && p.cwd === (previous.cwd ?? ''))) p.cwd = scan.detected.cwd ?? ''
  if (force) { p.verified = false; p.recipe = undefined }
  p.detected = scan.detected
}

/** Auto-Detect & Retry: forget the saved run config, detect again from scratch, then Play. */
async function retry(id: string) {
  const p = find(id)
  if (isActive(id)) await stop(id)
  await redetect(p, true)
  persist()
  return play(id)
}

/** Pick Script/File: run the file the user chose (a script, or an HTML page to serve). */
async function pickFile(id: string) {
  const p = find(id)
  const r = await dialog.showOpenDialog(win!, { title: `Choose what to run for ${p.name}`, defaultPath: p.path, properties: ['openFile'] })
  if (r.canceled || !r.filePaths[0]) return false
  const file = r.filePaths[0]
  const name = `"${basename(file)}"`
  const ext = extname(file).toLowerCase()
  const isWin = process.platform === 'win32'
  const command = ['.js', '.mjs', '.cjs'].includes(ext) ? `node ${name}`
    : ext === '.py' ? `${isWin ? 'python' : 'python3'} ${name}`
    : ['.html', '.htm'].includes(ext) ? `${STATIC_CMD} .`
    : ['.bat', '.cmd'].includes(ext) ? name
    : ext === '.ps1' ? `powershell -NoProfile -ExecutionPolicy Bypass -File ${name}`
    : ext === '.sh' ? `${isWin ? 'bash' : 'sh'} ${name}`
    : null
  if (!command) throw new Error('Choose a .js, .py, .html, .bat, .cmd, .ps1 or .sh file')
  if (isActive(id)) await stop(id)
  update(id, { command, cwd: relative(p.path, dirname(file)) }) // also rejects files outside the project folder
  p.verified = false
  persist()
  await play(id)
  return true
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const dockerUp = () => new Promise<boolean>((res) => execFile('docker', ['info'], { timeout: 15_000, windowsHide: true }, (err) => res(!err)))

/** Make sure the Docker engine answers, launching Docker Desktop (Windows/macOS) when it is not running. */
async function ensureDocker(name: string): Promise<boolean> {
  if (await dockerUp()) return true
  const win = process.platform === 'win32'
  // Docker Desktop installs machine-wide (Program Files) or per user (LocalAppData\Programs).
  const exe = win
    ? [join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe'),
       join(process.env.LOCALAPPDATA || '', 'Programs', 'DockerDesktop', 'Docker Desktop.exe')].find((f) => existsSync(f))
    : 'open'
  if (process.platform === 'linux' || !exe) return false // Linux: daemon needs root; the failure hint explains
  send('notice', `${name}: starting Docker Desktop…`)
  spawn(exe, win ? [] : ['-a', 'Docker'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  for (let i = 0; i < 60; i++) { await sleep(3000); if (await dockerUp()) return true }
  return false
}

async function play(id: string) {
  const p = find(id)
  if (isActive(id)) return
  markStarting(id, 'Preparing…')
  try {
    let cachedRecipe: RunRecipe | undefined
    if (p.verified && p.recipe && recipeDirectory(p, p.recipe) !== undefined) {
      // Tier 1: a previously successful recipe starts without scanning or contacting an AI provider.
      cachedRecipe = p.recipe
      p.cwd = p.recipe.workingDirectory
      p.command = p.recipe.command
      p.env = { ...p.recipe.envOverrides }
      p.detected = { ...p.detected, stack: p.recipe.stack, command: p.recipe.command, cwd: p.recipe.workingDirectory,
        installHint: undefined }
    } else {
      if (p.recipe) { p.recipe = undefined; p.verified = false }

      // Tier 2: re-scan the current folder, including runnable subprojects up to two levels down.
      const previous = p.detected
      const customConfig = p.command !== previous.command || p.cwd !== (previous.cwd ?? '')
      const scan = await scanProject(p.path)
      if (getRuntime(id).status !== 'Starting') return
      p.detected = scan.detected
      if (!customConfig) {
        p.command = scan.detected.command
        p.cwd = scan.detected.cwd ?? ''
      }

      // Tier 3: call the configured provider only when the local scan is uncertain.
      const settings = scan.confidence === 'high' || customConfig ? undefined : await getResolverSettings()
      if (settings?.endpoint && settings.model && settings.apiKeyConfigured) {
        setPreparationPhase(id, 'AI analyzing setup…')
        const resolved = await resolveRunRecipe(p.path)
        if (getRuntime(id).status !== 'Starting') return
        p.command = resolved.command
        p.cwd = resolved.workingDirectory
        p.env = { ...p.env, ...resolved.envOverrides }
        p.detected = { ...p.detected, stack: resolved.stack, command: resolved.command, cwd: resolved.workingDirectory,
          installHint: resolved.installCommand }
        pendingRecipes.set(id, resolved)
      } else if (scan.confidence === 'ambiguous' && !customConfig) {
        throw new Error('Several runnable apps were found in this monorepo. Configure the AI resolver in Settings or choose a command and working directory in Edit Run Config.')
      }
    }

    if (getRuntime(id).status !== 'Starting') return // paused while scanning or resolving
    if (!p.command.trim()) throw new Error('The project has no runnable command. Configure the AI resolver in Settings or set a command in Edit Run Config.')
    saveProjects(projects)
    broadcast()
    if (/^docker\b/.test(p.command)) await ensureDocker(p.name)
    if (getRuntime(id).status !== 'Starting') return

    // Docker publishes a fixed host port from compose; all other runs use the project's assigned port.
    const fixed = p.detected.stack === 'Docker' ? p.detected.ports[0] : undefined
    if (fixed && fixed !== p.port && !takenPorts(p.id).has(fixed)) { p.port = fixed; saveProjects(projects); broadcast() }
    if (!fixed) await serial(async () => {
      if (await isPortFree(p.port)) return
      const old = p.port
      p.port = await allocatePort(takenPorts(p.id))
      saveProjects(projects)
      send('notice', `${p.name}: port ${old} is in use by another program. Switched to ${p.port}.`)
    })
    const prep = p.detected.installHint
    if (prep) send('notice', `${p.name}: installing dependencies first (${prep}). This can take a few minutes.`)
    if (cachedRecipe) pendingRecipes.set(id, cachedRecipe)
    else if (!pendingRecipes.has(id)) pendingRecipes.set(id, recipeFor(p))
    start(p, p.port, prep, fixed)
  } catch (error) {
    const message = String((error as Error)?.message ?? error)
    failPreparing(id, message)
    throw error
  }
}

function update(id: string, patch: { command?: unknown; cwd?: unknown; port?: unknown; env?: unknown }) {
  const p = find(id)
  const next = { ...p }
  if (patch.command !== undefined) next.command = String(patch.command).trim()
  if (patch.cwd !== undefined) {
    const cwd = String(patch.cwd).trim()
    const rel = relative(p.path, resolve(p.path, cwd))
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Working directory must be inside the project folder')
    next.cwd = rel
  }
  if (patch.port !== undefined && patch.port !== p.port) {
    const port = Number(patch.port)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Port must be a whole number from 1024 to 65535')
    const owner = projects.find((x) => x.id !== id && x.port === port)
    if (owner) throw new Error(`Port ${port} is already assigned to ${owner.name}`)
    next.port = port
  }
  if (patch.env !== undefined) {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(patch.env as Record<string, unknown>)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid environment variable name: ${k}`)
      env[k] = String(v)
    }
    next.env = env
  }
  const invalidatesRecipe = next.command !== p.command || next.cwd !== p.cwd || JSON.stringify(next.env) !== JSON.stringify(p.env)
  Object.assign(p, next)
  if (invalidatesRecipe) { p.verified = false; p.recipe = undefined; pendingRecipes.delete(id) }
  persist()
}

async function remove(id: string) {
  find(id)
  await stop(id)
  killPty(id)
  projects = projects.filter((p) => p.id !== id) // record only; files on disk are never touched
  persist()
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 960, minHeight: 620,
    show: false, autoHideMenuBar: true, title: 'DevRunner', backgroundColor: '#09090b',
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  win.once('ready-to-show', () => win?.show())
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' } })
  win.webContents.on('will-navigate', (e) => e.preventDefault()) // dropped files/links must not replace the app

  const preview = createPreview(win, send, openExternal)
  ipcMain.handle('preview:load', (_e, url: string) => preview.load(url))
  ipcMain.on('preview:bounds', (_e, b: Bounds) => preview.bounds(b))
  ipcMain.on('preview:hide', () => preview.hide())
  ipcMain.on('preview:nav', (_e, action) => preview.nav(action))
  ipcMain.handle('preview:url', () => preview.currentUrl())

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(() => {
  projects = loadProjects()
  // Upgrade records from earlier versions that saved a verified command/cwd but not a RunRecipe.
  for (const p of projects) if (p.verified && !p.recipe && p.command) {
    p.recipe = recipeFor(p)
    p.recipe.installCommand = undefined
  }
  initRunner({
    onChange: (id) => {
      broadcast()
      const p = projects.find((x) => x.id === id)
      if (!p || getRuntime(id).status !== 'Running') return
      // Only cache a recipe after it actually reaches Running. Successful runs no longer need their install step.
      if (!p.verified || !p.recipe) {
        const candidate = pendingRecipes.get(id) ?? recipeFor(p)
        p.recipe = {
          workingDirectory: p.cwd, command: p.command, envOverrides: { ...p.env },
          portFlagStrategy: candidate.portFlagStrategy, stack: p.detected.stack
        }
        p.verified = true
        pendingRecipes.delete(id)
        persist()
      }
      // Once a run that installed dependencies is up, refresh detection so the "missing" warning clears.
      if (p.detected.installHint) void redetect(p).then(persist)
    },
    onLog: (id, chunk) => send('logs', id, chunk)
  })
  // Projects registered by an older version pick up improved detection automatically.
  void Promise.all(projects.map((p) => redetect(p))).then(persist)

  ipcMain.handle('projects:list', () => views())
  ipcMain.handle('projects:pick', async () => {
    const r = await dialog.showOpenDialog(win!, { title: 'Add project folders', properties: ['openDirectory', 'multiSelections'] })
    return r.canceled ? { added: [], skipped: [] } : addPaths(r.filePaths)
  })
  ipcMain.handle('projects:add', (_e, paths: string[]) => addPaths(Array.isArray(paths) ? paths : []))
  ipcMain.handle('projects:update', (_e, id: string, patch) => update(id, patch ?? {}))
  ipcMain.handle('settings:resolver:get', () => getResolverSettings())
  ipcMain.handle('settings:resolver:save', (_e, settings) => saveAIResolverSettings(settings ?? {}))
  ipcMain.handle('projects:remove', (_e, id: string) => remove(id))
  ipcMain.handle('run:play', (_e, id: string) => play(id))
  ipcMain.handle('run:retry', (_e, id: string) => retry(id))
  ipcMain.handle('run:pickFile', (_e, id: string) => pickFile(id))
  ipcMain.handle('run:pause', (_e, id: string) => stop(find(id).id))
  ipcMain.handle('run:logs', (_e, id: string) => getLog(id))
  ipcMain.handle('shell:openFolder', (_e, id: string) => shell.openPath(find(id).path))
  ipcMain.handle('shell:openExternal', (_e, url: string) => openExternal(String(url)))
  ipcMain.handle('pty:open', (_e, id: string) => { const p = find(id); openPty(id, join(p.path, p.cwd || ''), send) })
  ipcMain.on('pty:write', (_e, id: string, data: string) => writePty(id, String(data)))
  ipcMain.on('pty:resize', (_e, id: string, cols: number, rows: number) => resizePty(id, cols, rows))
  ipcMain.on('pty:kill', (_e, id: string) => killPty(id))

  createWindow()
})

app.on('before-quit', () => { stopAllSync(); killAllPty() })
app.on('window-all-closed', () => app.quit())
