import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import net from 'node:net'
import { isListening } from '../../src/main/ports'

const root = join(__dirname, '../..')
const dataDir = mkdtempSync(join(tmpdir(), 'devrunner-e2e-data-'))
const work = mkdtempSync(join(tmpdir(), 'devrunner-e2e-proj-'))
const alpha = join(work, 'alpha')
const beta = join(work, 'beta')
cpSync(join(root, 'tests/fixtures/node-app'), alpha, { recursive: true })
cpSync(join(root, 'tests/fixtures/node-app'), beta, { recursive: true })

let app: ElectronApplication
let win: Page
const launch = async () => {
  app = await electron.launch({ args: ['.'], cwd: root, env: { ...process.env, DEVRUNNER_DATA_DIR: dataDir, CLAUDECODE: '1', AI_AGENT: 'test' } })
  win = await app.firstWindow()
}
const row = (name: string) => win.getByTestId(`row-${name}`)
const portOf = async (name: string) => Number((await row(name).getByTestId('port').innerText()).replace(':', ''))
/** URLs currently loaded in any webContents (the live preview is a separate WebContentsView). */
const loadedUrls = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().map((w) => w.getURL()))
const previewText = (url: string) =>
  app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL().startsWith(u))?.executeJavaScript('document.body.innerText'), url)

test.describe.serial('DevRunner', () => {
  test.beforeAll(launch)
  test.afterAll(() => app?.close())

  test('registers folders, detects the stack and assigns unique ports', async () => {
    const r = await win.evaluate((paths) => window.api.addPaths(paths), [alpha, beta])
    expect(r.added).toEqual(['alpha', 'beta'])
    await expect(row('alpha')).toContainText('Node')
    await expect(row('alpha').getByTestId('status')).toHaveText(/Paused/)
    expect(await portOf('alpha')).not.toBe(await portOf('beta'))
    // Registering the same folder again is refused.
    const again = await win.evaluate((p) => window.api.addPaths([p]), alpha)
    expect(again.skipped[0]).toContain('already added')
  })

  test('Play runs the project and the live preview shows the running site', async () => {
    const port = await portOf('alpha')
    await win.getByRole('button', { name: 'Play alpha' }).click()
    await expect(row('alpha').getByTestId('status')).toHaveText(/Running/, { timeout: 60_000 })
    await expect(row('alpha')).toContainText(`http://localhost:${port}`)
    await expect(win.getByTestId('workspace')).toBeVisible()
    await expect(win.getByTestId('preview-url')).toHaveValue(new RegExp(`localhost:${port}`))
    await expect.poll(loadedUrls, { timeout: 15_000 }).toContainEqual(expect.stringContaining(`localhost:${port}`))
    await expect.poll(() => previewText(`http://localhost:${port}`), { timeout: 15_000 }).toContain('Hello from alpha')
    await win.screenshot({ path: join(root, 'test-results/running.png') })
  })

  test('the workspace terminal runs commands in the project folder', async () => {
    await win.evaluate(async () => {
      const [p] = await window.api.list()
      ;(window as unknown as { ptyOut: string }).ptyOut = ''
      window.api.onPtyData((id, d) => { if (id === p.id) (window as unknown as { ptyOut: string }).ptyOut += d })
      await window.api.ptyOpen(p.id) // no-op if already open; rejects with the real error if the shell cannot start
      // node -e works the same in PowerShell, zsh and bash; the output 'DROK' differs from the typed text.
      setTimeout(() => window.api.ptyWrite(p.id, `node -e "console.log('DR'+'OK', process.cwd(), process.env.CLAUDECODE || process.env.AI_AGENT || 'clean-env')"\r`), 1500)
    })
    const out = () => win.evaluate(() => (window as unknown as { ptyOut: string }).ptyOut)
    await expect.poll(out, { timeout: 20_000 }).toMatch(/DROK .*alpha clean-env/) // agent markers from the launching shell are not inherited
  })

  test('Pause kills the process tree and frees the port', async () => {
    const port = await portOf('alpha')
    await win.getByRole('button', { name: 'Pause alpha' }).click()
    await expect(row('alpha').getByTestId('status')).toHaveText(/Paused/, { timeout: 20_000 })
    expect(await isListening(port)).toBe(false)
  })

  test('a port taken by another program is replaced by a new unique port on Play', async () => {
    const old = await portOf('beta')
    const squatter = await new Promise<net.Server>((res) => { const s = net.createServer(); s.listen(old, '127.0.0.1', () => res(s)) })
    try {
      await win.getByRole('button', { name: 'Play beta' }).click()
      await expect(win.getByRole('status').filter({ hasText: 'in use by another program' })).toBeVisible({ timeout: 10_000 })
      await expect(row('beta').getByTestId('status')).toHaveText(/Running/, { timeout: 60_000 })
      const now = await portOf('beta')
      expect(now).not.toBe(old)
      expect(now).not.toBe(await portOf('alpha'))
      await expect.poll(() => previewText(`http://localhost:${now}`), { timeout: 15_000 }).toContain('Hello from beta')
    } finally {
      squatter.close()
    }
    await win.getByRole('button', { name: 'Pause beta' }).click()
    await expect(row('beta').getByTestId('status')).toHaveText(/Paused/, { timeout: 20_000 })
  })

  test('Play installs missing dependencies automatically, then runs the project', async () => {
    const gamma = join(work, 'gamma')
    mkdirSync(join(gamma, 'greet'), { recursive: true })
    writeFileSync(join(gamma, 'package.json'), JSON.stringify({ name: 'gamma', scripts: { dev: 'node server.js' }, dependencies: { greet: 'file:greet' } }))
    writeFileSync(join(gamma, 'greet/package.json'), JSON.stringify({ name: 'greet', version: '1.0.0', main: 'index.js' }))
    writeFileSync(join(gamma, 'greet/index.js'), 'module.exports = (n) => `Hello from ${n} (deps installed)`')
    writeFileSync(join(gamma, 'server.js'),
      "const greet = require('greet'); require('node:http').createServer((q, s) => s.end(greet('gamma'))).listen(+process.env.PORT, () => console.log('Local: http://localhost:' + process.env.PORT))")
    await win.evaluate((p) => window.api.addPaths([p]), gamma)
    await expect(row('gamma')).toContainText('Dependencies missing')
    await win.getByRole('button', { name: 'Play gamma' }).click()
    await expect(row('gamma').getByTestId('phase')).toHaveText(/Installing deps/, { timeout: 20_000 })
    await expect(row('gamma').getByTestId('status')).toHaveText(/Running/, { timeout: 120_000 })
    const port = await portOf('gamma')
    await expect.poll(() => previewText(`http://localhost:${port}`), { timeout: 15_000 }).toContain('Hello from gamma (deps installed)')
    await expect(row('gamma')).not.toContainText('Dependencies missing') // re-detected after install
    await win.getByRole('button', { name: 'Pause gamma' }).click()
    await expect(row('gamma').getByTestId('status')).toHaveText(/Paused/, { timeout: 20_000 })
  })

  test('a folder with only a nested web page is served by the built-in static server', async () => {
    const delta = join(work, 'delta')
    mkdirSync(join(delta, 'site'), { recursive: true })
    writeFileSync(join(delta, 'README.md'), '# docs')
    writeFileSync(join(delta, 'site/index.html'), '<h1>Hello from delta static</h1>')
    await win.evaluate((p) => window.api.addPaths([p]), delta)
    await expect(row('delta')).toContainText('Static')
    await win.getByRole('button', { name: 'Play delta' }).click()
    await expect(row('delta').getByTestId('status')).toHaveText(/Running/, { timeout: 30_000 })
    const port = await portOf('delta')
    await expect.poll(() => previewText(`http://127.0.0.1:${port}`), { timeout: 15_000 }).toContain('Hello from delta static')
    const saved = await win.evaluate(async () => (await window.api.list()).find((p) => p.name === 'delta'))
    expect([saved?.cwd, saved?.verified]).toEqual(['site', true]) // the working run is saved as the default
    await win.getByRole('button', { name: 'Pause delta' }).click()
    await expect(row('delta').getByTestId('status')).toHaveText(/Paused/, { timeout: 20_000 })
  })

  test('AI resolves an unclear project from sanitized metadata and the verified recipe is reused', async () => {
    const aiRoot = join(work, 'ai-resolved')
    mkdirSync(aiRoot, { recursive: true })
    writeFileSync(join(aiRoot, 'package.json'), JSON.stringify({ scripts: { 'serve:custom': 'node server.js' } }))
    writeFileSync(join(aiRoot, 'server.js'), `require('node:http').createServer((q,s)=>s.end('AI recipe works')).listen(+process.env.PORT, '127.0.0.1')\n// SOURCE_SENTINEL_DO_NOT_SEND`)
    writeFileSync(join(aiRoot, '.env'), 'API_TOKEN=PROJECT_SECRET_DO_NOT_SEND\n')
    writeFileSync(join(aiRoot, 'README.md'), '# AI resolver fixture\nA small app with a custom script name.\n')

    let calls = 0
    let received = ''
    let authorization = ''
    const resolver = createServer((req, res) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        calls++
        received = body
        authorization = String(req.headers.authorization ?? '')
        const result = {
          stack: 'Node', workingDirectory: '', installCommand: null, startCommand: 'node server.js',
          portInjection: 'env_PORT', expectedUrlPattern: 'http://localhost:<PORT>', confidence: 0.99, notes: 'Use the custom Node server script.'
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }))
      })
    })
    await new Promise<void>((resolve) => resolver.listen(0, '127.0.0.1', resolve))
    const address = resolver.address()
    if (!address || typeof address === 'string') throw new Error('Mock resolver failed to bind')
    try {
      await win.evaluate((endpoint) => window.api.saveResolverSettings({ endpoint, model: 'mock-model', apiKey: 'e2e-test-key' }), `http://127.0.0.1:${address.port}/v1`)
      await win.evaluate((p) => window.api.addPaths([p]), aiRoot)
      await win.getByRole('button', { name: 'Play ai-resolved' }).click()
      await expect(row('ai-resolved').getByTestId('phase')).toHaveText(/AI analyzing setup/, { timeout: 30_000 })
      await expect(row('ai-resolved').getByTestId('status')).toHaveText(/Running/, { timeout: 60_000 })
      expect(calls).toBe(1)
      expect(received).toContain('serve:custom')
      expect(received).not.toContain('PROJECT_SECRET_DO_NOT_SEND')
      expect(received).not.toContain('SOURCE_SENTINEL_DO_NOT_SEND')
      expect(received).not.toContain('e2e-test-key')
      expect(authorization).toBe('Bearer e2e-test-key')
      expect(Buffer.byteLength(JSON.parse(received).messages[0].content)).toBeLessThanOrEqual(4096 + 1200)

      const saved = await win.evaluate(async () => (await window.api.list()).find((p) => p.name === 'ai-resolved'))
      expect(saved?.recipe).toMatchObject({ command: 'node server.js', workingDirectory: '', portFlagStrategy: 'env_PORT', stack: 'Node' })
      const port = await portOf('ai-resolved')
      await expect.poll(() => previewText(`http://localhost:${port}`), { timeout: 15_000 }).toContain('AI recipe works')
      await win.getByRole('button', { name: 'Pause ai-resolved' }).click()
      await expect(row('ai-resolved').getByTestId('status')).toHaveText(/Paused/, { timeout: 20_000 })
      await win.getByRole('button', { name: 'Play ai-resolved' }).click()
      await expect(row('ai-resolved').getByTestId('status')).toHaveText(/Running/, { timeout: 30_000 })
      expect(calls).toBe(1)
      await win.getByRole('button', { name: 'Pause ai-resolved' }).click()
      await expect(row('ai-resolved').getByTestId('status')).toHaveText(/Paused/, { timeout: 20_000 })
    } finally {
      await win.evaluate(() => window.api.saveResolverSettings({ endpoint: '', model: '', clearApiKey: true }))
      await new Promise<void>((resolve, reject) => resolver.close((err) => err ? reject(err) : resolve()))
    }
  })

  test('a CLI that exits 0 without a port shows Completed, not Failed', async () => {
    const eps = join(work, 'epsilon')
    mkdirSync(eps, { recursive: true })
    writeFileSync(join(eps, 'package.json'), JSON.stringify({ name: 'epsilon', scripts: { start: 'node -e "console.log(42)"' } }))
    await win.evaluate((p) => window.api.addPaths([p]), eps)
    await win.getByRole('button', { name: 'Play epsilon' }).click()
    await expect(row('epsilon').getByTestId('status')).toHaveText(/Completed/, { timeout: 60_000 })
    await expect(row('epsilon')).toContainText('Completed (CLI exit 0)')
    await expect(row('epsilon').getByTestId('recovery')).toHaveCount(0)
  })

  test('a failed row offers recovery; Auto-Detect & Retry restores the detected command', async () => {
    const zeta = join(work, 'zeta')
    cpSync(join(root, 'tests/fixtures/node-app'), zeta, { recursive: true })
    await win.evaluate(async (p) => {
      await window.api.addPaths([p])
      const z = (await window.api.list()).find((x) => x.name === 'zeta')!
      await window.api.update(z.id, { command: 'node missing-file.js' })
    }, zeta)
    await win.getByRole('button', { name: 'Play zeta' }).click()
    await expect(row('zeta').getByTestId('status')).toHaveText(/Failed/, { timeout: 60_000 })
    const recovery = row('zeta').getByTestId('recovery')
    for (const label of ['Auto-Detect & Retry', 'Pick Script/File', 'Fix with Claude Code']) await expect(recovery.getByRole('button', { name: label })).toBeVisible()
    await recovery.getByRole('button', { name: 'Auto-Detect & Retry' }).click()
    await expect(row('zeta').getByTestId('status')).toHaveText(/Running/, { timeout: 60_000 })
    const zport = await portOf('zeta')
    await expect.poll(() => previewText(`http://localhost:${zport}`), { timeout: 15_000 }).toContain('Hello from zeta')
    await win.getByRole('button', { name: 'Pause zeta' }).click()
    await expect(row('zeta').getByTestId('status')).toHaveText(/Paused/, { timeout: 20_000 })
  })

  test('projects and ports persist across restarts', async () => {
    const before = [await portOf('alpha'), await portOf('beta')]
    await app.close()
    await launch()
    await expect(row('alpha')).toBeVisible()
    expect([await portOf('alpha'), await portOf('beta')]).toEqual(before)
  })
})
