// Interactive terminals (one per project) for Claude Code and normal shell use.
import * as pty from 'node-pty'

const sessions = new Map<string, pty.IPty>()

export function openPty(id: string, cwd: string, send: (ch: string, ...args: unknown[]) => void) {
  if (sessions.has(id)) return
  const shell = process.platform === 'win32' ? 'powershell.exe'
    : process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  const p = pty.spawn(shell, [], { name: 'xterm-256color', cols: 100, rows: 30, cwd, env: process.env as Record<string, string> })
  sessions.set(id, p)
  p.onData((d) => send('pty:data', id, d))
  p.onExit(() => {
    if (sessions.get(id) === p) sessions.delete(id)
    send('pty:exit', id)
  })
}

export const writePty = (id: string, data: string) => sessions.get(id)?.write(data)

export function resizePty(id: string, cols: number, rows: number) {
  if (cols > 0 && rows > 0) sessions.get(id)?.resize(cols, rows)
}

export function killPty(id: string) {
  const p = sessions.get(id)
  sessions.delete(id)
  try { p?.kill() } catch { /* already exited */ }
}

export const killAllPty = () => [...sessions.keys()].forEach(killPty)
