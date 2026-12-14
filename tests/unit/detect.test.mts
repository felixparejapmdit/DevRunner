import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composePorts, detect, normalizeRemote, scanProject } from '../../src/main/detect.ts'

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'devrunner-detect-'))
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return dir
}

test('Vite project: pnpm, port flags, install hint, git remote, .env secrets never leak', async () => {
  const dir = project({
    'package.json': JSON.stringify({ scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^8', react: '^19' } }),
    'pnpm-lock.yaml': '',
    '.env': 'PORT=5174\nSECRET_TOKEN=dummy-secret-value\n',
    '.git/config': '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:acme/web.git\n'
  })
  const d = await detect(dir)
  assert.equal(d.stack, 'Vite')
  assert.equal(d.packageManager, 'pnpm')
  assert.equal(d.command, 'pnpm run dev --port {PORT} --strictPort')
  assert.equal(d.installHint, 'pnpm install')
  assert.deepEqual(d.ports, [5174])
  assert.equal(d.gitRemote, 'https://github.com/acme/web')
  assert.ok(!JSON.stringify(d).includes('dummy-secret-value'))
})

test('Next.js with npm uses -- separator', async () => {
  const d = await detect(project({ 'package.json': JSON.stringify({ scripts: { dev: 'next dev' }, dependencies: { next: '16' } }) }))
  assert.equal(d.stack, 'Next.js')
  assert.equal(d.command, 'npm run dev -- -p {PORT}')
})

test('Python, PHP, Rust, Docker stacks', async () => {
  // No venv yet: run with the project's .venv python; the install step creates it (never the system Python).
  const fastapi = await detect(project({ 'requirements.txt': 'fastapi\nuvicorn', 'main.py': '' }))
  assert.match(fastapi.command, /^\.venv[\\/](Scripts|bin)[\\/]python -m uvicorn main:app --reload --port \{PORT\}$/)
  assert.match(fastapi.installHint!, /^python3? -m venv \.venv && \.venv[\\/](Scripts|bin)[\\/]python -m pip install -r requirements\.txt$/)
  const pyprojectOnly = await detect(project({ 'pyproject.toml': '[project]\ndependencies = ["flask"]', 'main.py': '' }))
  assert.match(pyprojectOnly.command, /^\.venv[\\/](Scripts|bin)[\\/]python -m flask /)
  assert.match(pyprojectOnly.installHint!, /pip install -e \.$/)
  assert.equal((await detect(project({ 'main.py': '' }))).stack, 'Python')
  const withVenv = await detect(project({ 'requirements.txt': 'flask', 'venv/pyvenv.cfg': '', 'app.py': '' }))
  assert.match(withVenv.command, /^venv[\\/](Scripts|bin)[\\/]python -m flask --app app run --port \{PORT\}$/)
  assert.equal(withVenv.installHint, undefined)
  assert.equal((await detect(project({ 'pyproject.toml': 'dependencies=["streamlit"]', 'uv.lock': '', 'app.py': '' }))).command, 'uv run python -m streamlit run app.py --server.port {PORT}')
  assert.equal((await detect(project({ 'manage.py': '' }))).stack, 'Django')
  const laravel = await detect(project({ artisan: '', 'composer.json': '{}' }))
  assert.equal(laravel.command, 'php artisan serve --port={PORT}')
  assert.equal(laravel.installHint, 'composer install')
  assert.equal((await detect(project({ 'index.php': '' }))).command, 'php -S localhost:{PORT}')
  assert.equal((await detect(project({ 'Cargo.toml': '[package]' }))).stack, 'Rust')
  assert.deepEqual((await detect(project({ 'docker-compose.yml': 'ports:\n  - "8081:80"' }))).ports, [8081])
  // Nothing runnable: browse the files with the built-in static server instead of failing.
  const docs = await detect(project({ 'README.md': '' }))
  assert.deepEqual([docs.stack, docs.command], ['Static', 'devrunner-static .'])
})

test('real-world layouts: Laravel with Vite assets, test-only package.json, static sites', async () => {
  const laravel = await detect(project({ artisan: '', 'package.json': JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '8' } }) }))
  assert.equal(laravel.stack, 'Laravel')
  const testOnly = JSON.stringify({ scripts: { 'test:e2e': 'playwright test' }, devDependencies: { '@playwright/test': '1' } })
  assert.equal((await detect(project({ 'package.json': testOnly, 'compose.yaml': 'services: {}' }))).stack, 'Docker')
  const staticSite = await detect(project({ 'package.json': testOnly, 'index.html': '<h1>hi</h1>' }))
  assert.equal(staticSite.stack, 'Static')
  assert.equal(staticSite.command, 'devrunner-static .')
  const lib = await detect(project({ 'package.json': testOnly }))
  assert.equal(lib.command, 'devrunner-static .') // nothing better found: serve the folder, keep scripts for the drawer
  assert.deepEqual(lib.scripts, ['test:e2e'])
  const built = await detect(project({ 'dist/index.html': '', 'index.html': '' }))
  assert.equal(built.command, 'devrunner-static dist') // a build output wins over the source page
})

test('deep probe finds a runnable app in a subfolder (2 levels), skipping node_modules', async () => {
  const nested = await detect(project({
    'README.md': '',
    'node_modules/x/package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
    'apps/web/package.json': JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '8' } }),
    'apps/web/node_modules/.keep': ''
  }))
  assert.equal(nested.stack, 'Vite')
  assert.equal(nested.cwd, 'apps/web')
  assert.equal(nested.command, 'npm run dev -- --port {PORT} --strictPort')
  const site = await detect(project({ 'examples/index.html': '' }))
  assert.deepEqual([site.stack, site.command, site.cwd], ['Static', 'devrunner-static .', 'examples'])
  const tooDeep = await detect(project({ 'a/b/c/manage.py': '' }))
  assert.equal(tooDeep.command, 'devrunner-static .')
  assert.equal(tooDeep.cwd, undefined)
})

test('deep probe reports multiple runnable monorepo apps as ambiguous', async () => {
  const dir = project({
    'apps/web/package.json': JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '8' } }),
    'apps/admin/package.json': JSON.stringify({ scripts: { start: 'next dev' }, dependencies: { next: '16' } }),
    'apps/admin/node_modules/.keep': ''
  })
  const scan = await scanProject(dir)
  assert.equal(scan.confidence, 'ambiguous')
  assert.equal(scan.candidates.length, 2)
  assert.ok(scan.candidates.some((d) => d.cwd === 'apps/web'))
  assert.ok(scan.candidates.some((d) => d.cwd === 'apps/admin'))
})

test('Cargo workspace runs the server crate, not plain cargo run', async () => {
  const d = await detect(project({
    'Cargo.toml': '[workspace]\nmembers = ["crates/core", "crates/app-server", "crates/cli"]\ndefault-members = ["crates/core"]',
    'crates/core/Cargo.toml': '[package]\nname = "core"', 'crates/core/src/lib.rs': '',
    'crates/app-server/Cargo.toml': '[package]\nname = "app-server"', 'crates/app-server/src/main.rs': '',
    'crates/cli/Cargo.toml': '[package]\nname = "cli"', 'crates/cli/src/main.rs': ''
  }))
  assert.equal(d.command, 'cargo run -p app-server')
  assert.equal((await detect(project({ 'Cargo.toml': '[package]\nname = "solo"', 'src/main.rs': '' }))).command, 'cargo run')
})

test('Tauri workspace runs the web UI dev server, not the desktop crate', async () => {
  const d = await detect(project({
    'Cargo.toml': '[workspace]\nmembers = ["app/src-tauri"]',
    'app/src-tauri/Cargo.toml': '[package]\nname = "my-app"', 'app/src-tauri/src/main.rs': '', 'app/src-tauri/tauri.conf.json': '{}',
    'app/package.json': JSON.stringify({ scripts: { dev: 'vite', tauri: 'tauri' }, devDependencies: { vite: '8' } }), 'app/node_modules/.keep': ''
  }))
  assert.deepEqual([d.stack, d.cwd, d.command], ['Vite', 'app', 'npm run dev -- --port {PORT} --strictPort'])
})

test('composePorts reads published host ports in every compose form', () => {
  assert.deepEqual(composePorts('ports:\n  - "127.0.0.1:8877:8766"\n  - 3000:3000/tcp\n  - \'9000:90\'\n  - "${PORT}:80"'), [8877, 3000, 9000])
})

test('normalizeRemote', () => {
  assert.equal(normalizeRemote('https://github.com/a/b.git'), 'https://github.com/a/b')
  assert.equal(normalizeRemote('git@gitlab.com:g/sub/r.git'), 'https://gitlab.com/g/sub/r')
  assert.equal(normalizeRemote('https://user:tok@github.com/a/b'), 'https://github.com/a/b') // credentials dropped
})
