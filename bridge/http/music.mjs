import { musicAction } from '../yandexMusic.mjs'

export const MUSIC_PATH = '/music'
export const MAX_BODY = 4096

export async function musicRequest(req, res, { cors, ym }) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > MAX_BODY) {
      req.destroy()
      res.writeHead(413, cors)
      return res.end('body too large')
    }
  }
  let cmd
  try {
    cmd = JSON.parse(body || '{}')
  } catch {
    res.writeHead(400, cors)
    return res.end('bad json')
  }
  const result = await musicAction(ym, cmd)
  res.writeHead(200, { ...cors, 'content-type': 'application/json' })
  return res.end(JSON.stringify(result))
}
