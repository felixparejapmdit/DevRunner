import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detect, normalizeRemote } from '../../src/main/detect.ts'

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
  assert.equal((await detect(project({ 'requirements.txt': 'fastapi\nuvicorn', 'main.py': '' }))).command, 'uvicorn main:app --reload --port {PORT}')
  assert.equal((await detect(project({ 'pyproject.toml': 'dependencies=["streamlit"]', 'uv.lock': '', 'app.py': '' }))).command, 'uv run streamlit run app.py --server.port {PORT}')
  assert.equal((await detect(project({ 'manage.py': '' }))).stack, 'Django')
  assert.equal((await detect(project({ artisan: '', 'composer.json': '{}' }))).command, 'php artisan serve --port={PORT}')
  assert.equal((await detect(project({ 'index.php': '' }))).command, 'php -S localhost:{PORT}')
  assert.equal((await detect(project({ 'Cargo.toml': '[package]' }))).stack, 'Rust')
  assert.deepEqual((await detect(project({ 'docker-compose.yml': 'ports:\n  - "8081:80"' }))).ports, [8081])
  assert.equal((await detect(project({ 'README.md': '' }))).stack, 'Unknown')
})

test('normalizeRemote', () => {
  assert.equal(normalizeRemote('https://github.com/a/b.git'), 'https://github.com/a/b')
  assert.equal(normalizeRemote('git@gitlab.com:g/sub/r.git'), 'https://gitlab.com/g/sub/r')
  assert.equal(normalizeRemote('https://user:tok@github.com/a/b'), 'https://github.com/a/b') // credentials dropped
})
