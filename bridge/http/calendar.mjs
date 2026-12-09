import { calendarAction } from '../googleCalendar.mjs'

export const CALENDAR_PATH = '/calendar'
export const MAX_BODY = 8192

export async function calendarRequest(req, res, { cors, cal }) {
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
  const result = await calendarAction(cal, cmd)
  res.writeHead(200, { ...cors, 'content-type': 'application/json' })
  return res.end(JSON.stringify(result))
}
