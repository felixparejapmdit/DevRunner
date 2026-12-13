// node-pty 1.1.0 publishes its macOS spawn-helper without the execute bit, so terminals fail
// with "posix_spawnp failed". Restore it after install (packaged apps copy the fixed file).
const { chmodSync } = require('node:fs')
const { join } = require('node:path')

if (process.platform !== 'win32') {
  for (const dir of ['prebuilds/darwin-arm64', 'prebuilds/darwin-x64', 'build/Release']) {
    try { chmodSync(join(__dirname, '../node_modules/node-pty', dir, 'spawn-helper'), 0o755) } catch { /* not present for this platform */ }
  }
}
