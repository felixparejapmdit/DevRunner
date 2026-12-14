// Read-only project detection: reads config files, never writes or executes anything.
import { readFile, readdir, access } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { Detected } from '../shared/types'

const exists = (p: string) => access(p).then(() => true, () => false)
const read = (p: string) => readFile(p, 'utf8').catch(() => '')

export function normalizeRemote(url: string): string | undefined {
  const m = url.trim().match(/^(?:git@|ssh:\/\/git@|https?:\/\/(?:[^@/]+@)?)([^:/]+)[:/](.+?)(?:\.git)?\/?$/)
  return m ? `https://${m[1]}/${m[2]}` : undefined
}

export function findPorts(...texts: string[]): number[] {
  const re = /(?:--port[ =]|-p |PORT\s*=\s*|port:\s*|"(?=\d+:\d+"))(\d{4,5})/g
  const out = new Set<number>()
  for (const t of texts) for (const m of t.matchAll(re)) {
    const n = Number(m[1])
    if (n >= 1024 && n <= 65535) out.add(n)
  }
  return [...out]
}

/** Host ports published in a compose file: "8080:80", "127.0.0.1:8877:8766", 3000:3000/tcp. ${PORT} mappings are skipped (DevRunner injects those). */
export function composePorts(compose: string): number[] {
  const re = /^\s*-\s*["']?(?:[\d.]+:)?(\d{2,5}):\d{2,5}(?:\/\w+)?["']?\s*$/gm
  return [...new Set([...compose.matchAll(re)].map((m) => Number(m[1])).filter((n) => n >= 1024 && n <= 65535))]
}

/** Command for DevRunner's built-in static file server; the argument is the folder to serve, relative to cwd. */
export const STATIC_CMD = 'devrunner-static'
const PROBE_SKIP = new Set(['.git', 'node_modules', 'target', 'venv', '.venv', '__pycache__'])

export interface DetectionScan {
  detected: Detected
  confidence: 'high' | 'low' | 'ambiguous'
  candidates: Detected[]
}

/**
 * Detect how to run a project folder. Never returns an empty command:
 * 1. the folder itself, 2. a runnable subfolder up to 2 levels deep, 3. browse the folder with the static server.
 */
export async function detect(dir: string): Promise<Detected> {
  return (await scanProject(dir)).detected
}

/** Resolve a folder locally and report whether a human or AI resolver needs to choose between candidates. */
export async function scanProject(dir: string): Promise<DetectionScan> {
  const root = await detectAt(dir)
  // Tauri: the Rust crate is a desktop shell around a web UI; the UI's dev server is what runs and previews.
  if (root.stack === 'Rust') {
    let level = await subdirs(dir)
    const uiCandidates: Detected[] = []
    for (let depth = 1; depth <= 2 && level.length; depth++) {
      const next: string[] = []
      for (const sub of level) {
        if (await exists(join(sub, 'src-tauri', 'tauri.conf.json'))) {
          const ui = await detectAt(sub)
          if (ui.command && ui.stack !== 'Static') uiCandidates.push({ ...ui, cwd: relative(dir, sub).replaceAll('\\', '/'), gitRemote: root.gitRemote })
        }
        if (depth < 2) next.push(...(await subdirs(sub)))
      }
      level = next
    }
    if (uiCandidates.length === 1) return { detected: uiCandidates[0], confidence: 'high', candidates: uiCandidates }
    if (uiCandidates.length > 1) return { detected: uiCandidates[0], confidence: 'ambiguous', candidates: uiCandidates }
  }
  if (root.command) return { detected: root, confidence: 'high', candidates: [root] }
  const found = await probeCandidates(dir)
  const runnable = found.filter((d) => d.stack !== 'Static')
  if (runnable.length === 1) return { detected: { ...runnable[0], gitRemote: root.gitRemote }, confidence: 'high', candidates: runnable }
  if (runnable.length > 1) return { detected: { ...runnable[0], gitRemote: root.gitRemote }, confidence: 'ambiguous', candidates: runnable }
  if (found.length === 1) return { detected: { ...found[0], gitRemote: root.gitRemote }, confidence: 'high', candidates: found }
  if (found.length > 1) return { detected: { ...found[0], gitRemote: root.gitRemote }, confidence: 'ambiguous', candidates: found }
  // Keep a useful browse fallback for projects without a runnable manifest. The low confidence tells Play to
  // try the configured smart resolver before launching it.
  return { detected: { ...root, stack: 'Static', command: `${STATIC_CMD} .` }, confidence: 'low', candidates: [] }
}

async function subdirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !PROBE_SKIP.has(e.name)).map((e) => join(dir, e.name)).sort()
}

/** Breadth-first, 2 levels. Keep all candidates so Play can send ambiguous monorepos to the smart resolver. */
async function probeCandidates(root: string): Promise<Detected[]> {
  let level = await subdirs(root)
  const found: Detected[] = []
  for (let depth = 1; depth <= 2 && level.length; depth++) {
    const next: string[] = []
    for (const dir of level) {
      const d = await detectAt(dir)
      const hit = { ...d, cwd: relative(root, dir).replaceAll('\\', '/') }
      if (d.command) found.push(hit)
      if (depth < 2) next.push(...(await subdirs(dir)))
    }
    level = next
  }
  return found
}

/** Detection for one folder only; command is '' when nothing runnable is found there. */
async function detectAt(dir: string): Promise<Detected> {
  const f = (name: string) => join(dir, name)
  const [pkgRaw, gitCfg, envRaw, viteCfg, compose, pyproject, reqs, hasArtisan, hasManage, hasCargo, hasComposer, hasIndexPhp, hasPublicIndexPhp, hasIndexHtml] =
    await Promise.all([
      read(f('package.json')),
      read(f('.git/config')),
      read(f('.env')),
      Promise.all(['vite.config.ts', 'vite.config.js', 'vite.config.mjs'].map((n) => read(f(n)))).then((a) => a.join('\n')),
      Promise.all(['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].map((n) => read(f(n)))).then((a) => a.join('\n')),
      read(f('pyproject.toml')),
      read(f('requirements.txt')),
      exists(f('artisan')),
      exists(f('manage.py')),
      exists(f('Cargo.toml')),
      exists(f('composer.json')),
      exists(f('index.php')),
      exists(f('public/index.php')),
      exists(f('index.html'))
    ])

  const remoteUrl = gitCfg.match(/\[remote "origin"\][^[]*?url\s*=\s*(\S+)/)?.[1]
  // Only the PORT line is read from .env; no other value leaves this function.
  const envPort = envRaw.match(/^\s*PORT\s*=\s*(\d+)/m)?.[0] ?? ''
  const base = { gitRemote: remoteUrl && normalizeRemote(remoteUrl), scripts: [] as string[] }
  const sysPython = process.platform === 'win32' ? 'python' : 'python3' // macOS/Linux usually only have python3

  // Laravel before package.json: its package.json only runs the asset bundler, not the app.
  if (hasArtisan) {
    return { ...base, stack: 'Laravel', packageManager: 'composer', command: 'php artisan serve --port={PORT}',
      installHint: (await exists(f('vendor'))) ? undefined : 'composer install', ports: findPorts(envPort) }
  }

  // A package.json without a dev/start/serve script (e.g. only test tooling) does not decide the stack.
  let node: Detected | undefined
  if (pkgRaw) {
    let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {}
    try { pkg = JSON.parse(pkgRaw) } catch { /* malformed package.json: treat as empty */ }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies }
    const scripts = Object.keys(pkg.scripts ?? {})
    const pm = (await exists(f('bun.lockb'))) || (await exists(f('bun.lock'))) ? 'bun'
      : (await exists(f('pnpm-lock.yaml'))) ? 'pnpm'
      : (await exists(f('yarn.lock'))) ? 'yarn' : 'npm'
    const script = ['dev', 'start', 'serve'].find((s) => scripts.includes(s))
    const stack = deps.next ? 'Next.js' : deps.vite ? 'Vite' : deps.react ? 'React' : 'Node'
    const sep = pm === 'npm' ? ' --' : ''
    const run = script ? `${pm} run ${script}` : ''
    const command = !run ? ''
      : stack === 'Next.js' ? `${run}${sep} -p {PORT}`
      : stack === 'Vite' ? `${run}${sep} --port {PORT} --strictPort`
      : run // the PORT env var is always set at launch
    const needsInstall = Object.keys(deps).length > 0 && !(await exists(f('node_modules')))
    node = {
      ...base, stack, packageManager: pm, scripts, command,
      installHint: needsInstall ? `${pm} install` : undefined,
      ports: findPorts(Object.values(pkg.scripts ?? {}).join('\n'), envPort, viteCfg)
    }
    if (command) return node
  }

  const py = (pyproject + '\n' + reqs).toLowerCase()
  const hasPythonEntry = (await Promise.all(['main.py', 'app.py', 'index.py'].map((n) => exists(f(n))))).some(Boolean)
  if (hasManage || py.trim() || hasPythonEntry) {
    const pm = (await exists(f('uv.lock'))) ? 'uv' : (await exists(f('poetry.lock'))) ? 'poetry' : 'python'
    const hasPythonDeps = !!reqs.trim() || /^\s*dependencies\s*=|^\s*\[tool\.poetry\.dependencies\]/m.test(pyproject)
    const pre = pm === 'python' ? '' : `${pm} run `
    // Run inside the project's own venv; when one is needed but missing, the install step creates .venv
    // (never installs into the system Python). uv/poetry manage their own venv.
    const venvDir = (await exists(f('.venv'))) ? '.venv' : (await exists(f('venv'))) ? 'venv' : ''
    const venvPy = (d: string) => (process.platform === 'win32' ? `${d}\\Scripts\\python` : `${d}/bin/python`)
    const python = pre ? 'python' : venvDir ? venvPy(venvDir) : hasPythonDeps ? venvPy('.venv') : sysPython
    const installHint = venvDir ? undefined : pm === 'uv' ? 'uv sync' : pm === 'poetry' ? 'poetry install'
      : reqs ? `${sysPython} -m venv .venv && ${venvPy('.venv')} -m pip install -r requirements.txt`
      : hasPythonDeps ? `${sysPython} -m venv .venv && ${venvPy('.venv')} -m pip install -e .` : undefined
    const entry = (await exists(f('main.py'))) ? 'main' : (await exists(f('app.py'))) ? 'app' : 'main'
    const py$ = `${pre}${python}`
    const [stack, command] = hasManage ? ['Django', `${py$} manage.py runserver {PORT}`]
      : py.includes('streamlit') ? ['Streamlit', `${py$} -m streamlit run ${(await exists(f('streamlit_app.py'))) ? 'streamlit_app' : entry}.py --server.port {PORT}`]
      : py.includes('fastapi') ? ['FastAPI', `${py$} -m uvicorn ${entry}:app --reload --port {PORT}`]
      : py.includes('flask') ? ['Flask', `${py$} -m flask --app ${entry} run --port {PORT}`]
      : ['Python', `${py$} ${entry}.py`]
    return { ...base, stack, packageManager: pm, command, installHint, ports: findPorts(envPort) }
  }

  if (hasCargo) {
    // In a workspace with several programs plain `cargo run` refuses to guess, so pick the server crate.
    const cargoToml = await read(f('Cargo.toml'))
    const members = [...(cargoToml.match(/^\s*members\s*=\s*\[([^\]]*)\]/m)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map((m) => m[1])
    const bins: string[] = []
    for (const m of members) {
      if (!(await exists(join(dir, m, 'src', 'main.rs')))) continue
      const name = (await read(join(dir, m, 'Cargo.toml'))).match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1]
      if (name) bins.push(name)
    }
    const bin = bins.find((b) => /server|backend|api|web/i.test(b)) ?? bins[0]
    return { ...base, stack: 'Rust', packageManager: 'cargo', command: bin ? `cargo run -p ${bin}` : 'cargo run', ports: findPorts(envPort) }
  }
  if (compose.trim()) return { ...base, stack: 'Docker', packageManager: 'docker', command: 'docker compose up', ports: composePorts(compose) }
  if (hasIndexPhp || hasPublicIndexPhp) return { ...base, stack: 'PHP', packageManager: hasComposer ? 'composer' : 'php',
    command: hasPublicIndexPhp ? 'php -S localhost:{PORT} -t public' : 'php -S localhost:{PORT}',
    installHint: hasComposer && !(await exists(f('vendor'))) ? 'composer install' : undefined, ports: findPorts(envPort) }
  // Frontend/docs assets: serve the built output when present, else the folder itself.
  for (const out of ['dist', 'build', 'public']) {
    if (await exists(join(dir, out, 'index.html'))) return { ...(node ?? base), stack: 'Static', packageManager: node?.packageManager ?? '', command: `${STATIC_CMD} ${out}`, ports: [] }
  }
  const hasHtml = hasIndexHtml || (await readdir(dir).catch(() => [] as string[])).some((n) => /\.html?$/i.test(n))
  if (hasHtml) return { ...(node ?? base), stack: 'Static', packageManager: node?.packageManager ?? '', command: `${STATIC_CMD} .`, ports: [] }
  return node ?? { ...base, stack: 'Unknown', packageManager: '', command: '', ports: [] }
}
