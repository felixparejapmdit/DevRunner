// DevRunner's built-in static file server, run as a child process: node static-server.js <port> <folder>
// Serves only inside <folder>, on 127.0.0.1. Folders show index.html, or a file listing when there is none.
import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'

const port = Number(process.argv[2])
const root = resolve(process.argv[3] || '.')

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.mp4': 'video/mp4', '.pdf': 'application/pdf'
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
    const file = resolve(join(root, urlPath))
    if (file !== root && !file.startsWith(root + sep)) { res.writeHead(403).end('Forbidden'); return } // no escaping the folder
    let info = await stat(file).catch(() => null)
    let target = file
    if (info?.isDirectory()) {
      const index = join(file, 'index.html')
      if (await stat(index).then((s) => s.isFile(), () => false)) { target = index; info = await stat(index) }
      else {
        if (!urlPath.endsWith('/')) { res.writeHead(301, { Location: urlPath + '/' }).end(); return }
        const items = (await readdir(file, { withFileTypes: true })).filter((e) => !e.name.startsWith('.'))
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        const rows = items.map((e) => `<li><a href="${encodeURIComponent(e.name)}${e.isDirectory() ? '/' : ''}">${esc(e.name)}${e.isDirectory() ? '/' : ''}</a></li>`).join('')
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end(`<!doctype html><meta charset="utf-8"><title>${esc(urlPath)}</title><style>body{font:14px system-ui;margin:2rem;line-height:1.7}</style><h1>${esc(urlPath)}</h1><ul>${urlPath !== '/' ? '<li><a href="../">../</a></li>' : ''}${rows}</ul>`)
        return
      }
    }
    if (!info?.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found'); return }
    res.writeHead(200, { 'Content-Type': TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' })
    createReadStream(target).pipe(res)
  } catch {
    res.writeHead(400).end('Bad request')
  }
}).listen(port, '127.0.0.1', () => console.log(`Serving ${root}\n  Local: http://127.0.0.1:${port}/`))
