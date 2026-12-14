// Windows PATH parity: an app started from the Start menu or an old Explorer session can miss PATH entries that
// installers added later (cargo, pnpm, bun, PHP, Docker), so commands that work in a fresh terminal fail in DevRunner.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const getEnv = (env: NodeJS.ProcessEnv, k: string) =>
  env[k] ?? Object.entries(env).find(([n]) => n.toLowerCase() === k.toLowerCase())?.[1]

/** The Path value from `reg query <key> /v Path` output. */
export const parseRegPath = (out: string) => out.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im)?.[1].trim() ?? ''

/** Expand %VAR% references the way Windows does (unknown names stay as written). */
export const expandVars = (s: string, env: NodeJS.ProcessEnv) => s.replace(/%([^%;]+)%/g, (m, k: string) => getEnv(env, k) ?? m)

/** Join PATH lists in order, dropping empties and case-insensitive duplicates (trailing slashes ignored). */
export function mergePath(lists: string[]): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of lists.flatMap((l) => l.split(';'))) {
    const d = dir.trim()
    const key = d.toLowerCase().replace(/[\\/]+$/, '')
    if (!d || seen.has(key)) continue
    seen.add(key)
    out.push(d)
  }
  return out.join(';')
}

const subdirs = (dir: string) => {
  try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)) } catch { return [] }
}

/** Well-known per-user toolchain folders that exist on this machine. */
function toolchainDirs(env: NodeJS.ProcessEnv): string[] {
  const home = getEnv(env, 'USERPROFILE') ?? ''
  const local = getEnv(env, 'LOCALAPPDATA') ?? join(home, 'AppData', 'Local')
  const roaming = getEnv(env, 'APPDATA') ?? join(home, 'AppData', 'Roaming')
  const nvmHome = getEnv(env, 'NVM_HOME') ?? join(roaming, 'nvm')
  return [
    join(home, '.cargo', 'bin'), getEnv(env, 'NVM_SYMLINK') ?? '', join(nvmHome, 'current'), ...subdirs(nvmHome),
    'C:\\Program Files\\nodejs', join(local, 'Programs', 'nodejs'), join(roaming, 'npm'),
    join(home, '.bun', 'bin'), join(local, 'Programs', 'Bun'), join(local, 'pnpm'),
    ...subdirs(join(local, 'Programs', 'Python')).flatMap((d) => [d, join(d, 'Scripts')]),
    ...subdirs('C:\\laragon\\bin\\php'), 'C:\\xampp\\php', 'C:\\tools\\php',
    join(home, '.config', 'herd', 'bin'), 'C:\\Program Files\\Herd\\bin',
    'C:\\ProgramData\\ComposerSetup\\bin', 'C:\\Program Files\\Docker\\Docker\\resources\\bin'
  ].filter((d) => d && existsSync(d))
}

const regPath = (key: string) => {
  try { return parseRegPath(execFileSync('reg', ['query', key, '/v', 'Path'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })) } catch { return '' }
}

/** Current PATH first (keeps its precedence), then the saved machine and user PATH, then toolchain folders. */
export function resolveWindowsPath(env = process.env): string {
  const machine = regPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')
  const user = regPath('HKCU\\Environment')
  return mergePath([getEnv(env, 'PATH') ?? '', expandVars(machine, env), expandVars(user, env), ...toolchainDirs(env)])
}
