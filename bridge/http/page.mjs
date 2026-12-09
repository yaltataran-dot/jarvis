import { renderPage } from '../page.mjs'

export const PAGE_PATH_PREFIX = '/page?'

export async function pageRequest(req, res, { cors, bridgeOrigin, render = renderPage }) {
  const asked = new URL(req.url, 'http://x')
  const target = asked.searchParams.get('url') ?? ''
  const mode = asked.searchParams.get('mode') === 'live' ? 'live' : 'reader'
  try {
    const page = await render(target, mode, bridgeOrigin)
    res.writeHead(200, { ...cors, ...page.headers })
    return res.end(page.body)
  } catch (err) {
    // Rendered as a page rather than returned as a status, because this lands
    // inside an iframe: a bare 502 body is a blank rectangle on the display,
    // which reads as the interface being broken rather than as the article
    // being unavailable.
    res.writeHead(err.status ?? 502, {
      ...cors,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    })
    return res.end(
      `<!doctype html><meta charset="utf-8"><style>
           body{margin:0;padding:26px;background:transparent;color:#7fb6bf;
                font:400 13px/1.6 ui-monospace,monospace}
           b{color:#cfe9ee;font-weight:500;display:block;margin-bottom:6px}
         </style><b>This page could not be opened.</b>${
           String(err?.message ?? 'unknown error').replace(/[<&]/g, '')
         }`,
    )
  }
}
