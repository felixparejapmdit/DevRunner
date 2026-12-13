// Minimal dev server used by the E2E test: binds to the PORT DevRunner assigns.
const http = require('node:http')
const path = require('node:path')

const port = Number(process.env.PORT)
const name = path.basename(process.cwd())
http
  .createServer((_req, res) => res.end(`<h1>Hello from ${name}</h1>`))
  .listen(port, () => console.log(`  ➜  Local:   http://localhost:${port}/`))
