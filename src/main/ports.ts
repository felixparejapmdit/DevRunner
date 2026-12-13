import net from 'node:net'

// EADDRNOTAVAIL/EAFNOSUPPORT = that address family is unavailable on this machine, so it cannot be occupied either.
const canListen = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const s = net.createServer()
    s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT'))
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)))
  })

/** True only when nothing on the OS holds the port on any loopback or wildcard address. */
export async function isPortFree(port: number): Promise<boolean> {
  for (const host of ['127.0.0.1', '0.0.0.0', '::1', '::']) if (!(await canListen(port, host))) return false
  return true
}

/** True when something accepts TCP connections on localhost:port. */
export const isListening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ port, host: 'localhost' })
    s.setTimeout(1000)
    s.once('connect', () => { s.destroy(); resolve(true) })
    s.once('error', () => resolve(false))
    s.once('timeout', () => { s.destroy(); resolve(false) })
  })

/**
 * Returns a port that no registered project holds (`taken`) and that is free on the OS.
 * Preferred ports (from project config) are tried first, then 3000–9999.
 */
export async function allocatePort(taken: Set<number>, preferred: number[] = [], start = 3000, end = 9999): Promise<number> {
  const ok = async (p: number) => p >= 1024 && p <= 65535 && !taken.has(p) && (await isPortFree(p))
  for (const p of preferred) if (await ok(p)) return p
  for (let p = start; p <= end; p++) if (await ok(p)) return p
  throw new Error(`No free port in ${start}-${end}`)
}
