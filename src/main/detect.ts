// Read-only project detection: reads config files, never writes or executes anything.
import { readFile, access } from 'node:fs/promises'
import { join } from 'node:path'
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

export async function detect(dir: string): Promise<Detected> {
  const f = (name: string) => join(dir, name)
  const [pkgRaw, gitCfg, envRaw, viteCfg, compose, pyproject, reqs, hasArtisan, hasManage, hasCargo, hasComposer, hasIndexPhp, hasIndexHtml] =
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
  if (hasManage || py.trim()) {
    const pm = (await exists(f('uv.lock'))) ? 'uv' : (await exists(f('poetry.lock'))) ? 'poetry' : 'python'
    const pre = pm === 'python' ? '' : `${pm} run `
    const python = pre ? 'python' : sysPython // uv/poetry provide `python` inside their venv
    const hasVenv = (await exists(f('.venv'))) || (await exists(f('venv')))
    const installHint = hasVenv ? undefined : pm === 'uv' ? 'uv sync' : pm === 'poetry' ? 'poetry install' : reqs ? `${python} -m pip install -r requirements.txt` : undefined
    const entry = (await exists(f('main.py'))) ? 'main' : (await exists(f('app.py'))) ? 'app' : 'main'
    const [stack, command] = hasManage ? ['Django', `${pre}${python} manage.py runserver {PORT}`]
      : py.includes('streamlit') ? ['Streamlit', `${pre}streamlit run ${(await exists(f('streamlit_app.py'))) ? 'streamlit_app' : entry}.py --server.port {PORT}`]
      : py.includes('fastapi') ? ['FastAPI', `${pre}uvicorn ${entry}:app --reload --port {PORT}`]
      : py.includes('flask') ? ['Flask', `${pre}flask --app ${entry} run --port {PORT}`]
      : ['Python', `${pre}${python} ${entry}.py`]
    return { ...base, stack, packageManager: pm, command, installHint, ports: findPorts(envPort) }
  }

  if (hasCargo) return { ...base, stack: 'Rust', packageManager: 'cargo', command: 'cargo run', ports: findPorts(envPort) }
  if (compose.trim()) return { ...base, stack: 'Docker', packageManager: 'docker', command: 'docker compose up', ports: findPorts(compose, envPort) }
  if (hasComposer || hasIndexPhp) return { ...base, stack: 'PHP', packageManager: 'php', command: 'php -S localhost:{PORT}', ports: findPorts(envPort) }
  if (hasIndexHtml) return { ...base, stack: 'Static', packageManager: '', command: `${sysPython} -m http.server {PORT}`, ports: [] }
  return node ?? { ...base, stack: 'Unknown', packageManager: '', command: '', ports: [] }
}
