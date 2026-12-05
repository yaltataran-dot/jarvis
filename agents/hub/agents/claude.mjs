/**
 * Agent adapter: Claude — the main agent of JARVIS. The hub only shows its state (read-only, from the bridge's own
 * /health, which tells the saved stop and the sign-in); it never starts it, never touches its profile.
 */
import { request } from 'node:http'

const PORT = Number(process.env.JARVIS_BRIDGE_PORT || 8787)

const health = () =>
  new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: PORT, path: '/health', timeout: 4000 }, (res) => {
      let b = ''
      res.on('data', (d) => (b += d))
      res.on('end', () => {
        try {
          resolve(JSON.parse(b))
        } catch {
          resolve(null)
        }
      })
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(null))
    req.end()
  })

export const claude = {
  id: 'claude',
  title: 'Claude (Claude Pro)',
  role: 'primary',
  capabilities: ['chat', 'tools', 'memory'],
  async status() {
    const h = await health()
    if (!h) return { reachable: false, state: 'unreachable' }
    const m = h.model ?? {}
    return { reachable: true, state: m.state ?? 'unknown', loggedIn: m.auth?.found ?? null, stop: m.stop ?? null, limitUntil: m.limitUntil ?? null, lastOkAt: m.lastOkAt ?? null }
  },
  run: null, // JARVIS itself; the hub does not run tasks on it
}
