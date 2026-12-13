import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { allocatePort, isListening, isPortFree } from '../../src/main/ports.ts'

const occupy = (port: number, host = '127.0.0.1') =>
  new Promise<net.Server>((resolve) => { const s = net.createServer(); s.listen(port, host, () => resolve(s)) })

test('occupied port is detected as not free and listening', async () => {
  const s = await occupy(0)
  const port = (s.address() as net.AddressInfo).port
  assert.equal(await isPortFree(port), false)
  assert.equal(await isListening(port), true)
  await new Promise((r) => s.close(r))
  assert.equal(await isPortFree(port), true)
})

test('allocatePort skips ports held by other projects and by the OS', async () => {
  const busy = await occupy(0)
  const busyPort = (busy.address() as net.AddressInfo).port
  const start = 41000
  const taken = new Set([start, start + 1])
  const port = await allocatePort(taken, [busyPort, start], start, start + 50)
  assert.ok(!taken.has(port), 'must not reuse a port assigned to another project')
  assert.notEqual(port, busyPort, 'must not pick a port another program is using')
  assert.ok(port >= start + 2 && port <= start + 50)
  busy.close()
})

test('allocating many projects in sequence yields unique ports', async () => {
  const taken = new Set<number>()
  for (let i = 0; i < 10; i++) taken.add(await allocatePort(taken, [42000], 42000, 42100))
  assert.equal(taken.size, 10)
})
