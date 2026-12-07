import { createServer } from 'node:http'
import { realpath, stat } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'

const root = await realpath(process.env.JARVIS_SIWC_UI_ROOT ?? '/var/cache/jarvis-siwc-ui')
const host = process.env.JARVIS_SIWC_UI_HOST ?? '127.0.0.1'
const port = Number(process.env.JARVIS_SIWC_UI_PORT ?? 5174)
const types = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.woff2', 'font/woff2'], ['.mp3', 'audio/mpeg'], ['.wasm', 'application/wasm'],
  ['.json', 'application/json; charset=utf-8'],
])

const server = createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' }).end()
    return
  }
  let pathname
  try { pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname) }
  catch { res.writeHead(400).end(); return }
  if (pathname.includes('\0') || pathname.includes('\\')) { res.writeHead(400).end(); return }
  let target = resolve(root, `.${pathname.startsWith('/') ? pathname : `/${pathname}`}`)
  if (target !== root && !target.startsWith(`${root}${sep}`)) { res.writeHead(404).end(); return }
  try {
    let actual = await realpath(target)
    if (actual !== root && !actual.startsWith(`${root}${sep}`)) throw new Error('outside root')
    let info = await stat(actual)
    if (info.isDirectory()) { target = resolve(actual, 'index.html'); actual = await realpath(target); info = await stat(actual) }
    if (!info.isFile()) throw new Error('not a file')
    const body = req.method === 'HEAD' ? null : await (await import('node:fs/promises')).readFile(actual)
    res.writeHead(200, {
      'content-type': types.get(extname(actual).toLowerCase()) ?? 'application/octet-stream',
      'content-length': info.size,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': extname(actual) === '.html' ? 'no-store' : 'public, max-age=300',
    })
    res.end(body)
  } catch {
    if (!extname(pathname) && pathname !== '/siwc-login.html') {
      try {
        const indexPath = await realpath(resolve(root, 'index.html'))
        const body = req.method === 'HEAD' ? null : await (await import('node:fs/promises')).readFile(indexPath)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        res.end(body)
        return
      } catch { /* report the same missing page response */ }
    }
    res.writeHead(404, { 'cache-control': 'no-store' }).end()
  }
})

server.listen(port, host, () => process.stdout.write(`[jarvis-siwc-ui] listening on http://${host}:${port}\n`))
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => process.exit(0)))
