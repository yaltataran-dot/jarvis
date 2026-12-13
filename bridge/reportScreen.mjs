/**
 * A finished report on the screen exactly as the hub holds it: no model writes it again.
 *
 * The text goes into one `<pre class="hud-copy">` (the same element as the owner's documents), so what is on screen and
 * what the «Копировать» button takes is the source character for character. Headings and bold are lifted and their
 * Markdown marks only dimmed — nothing is removed, added or reordered. Everything is escaped first: the text is what a
 * helper found on the web.
 */
const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const dim = (s) => `<span class="hud-dim">${s}</span>`

function decorate(line) {
  const heading = /^(#{1,6} +)(.*)$/.exec(line)
  if (heading) return `${dim(heading[1])}<strong>${heading[2]}</strong>`
  return line
    .replace(/\*\*([^*]+)\*\*/g, (_, words) => `${dim('**')}<strong>${words}</strong>${dim('**')}`)
    .replace(/\]\((https?:\/\/[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)\)/g, (_, url) => `]${dim(`(${url})`)}`)
}

export function reportHtml(text) {
  let fenced = false
  const body = escape(String(text)).split('\n').map((line) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      return line
    }
    return fenced ? line : decorate(line)
  }).join('\n')
  // The HTML parser drops one newline right after <pre>: give it one of ours to drop.
  return `<pre class="hud-copy">${body.startsWith('\n') ? '\n' : ''}${body}</pre>`
}

/** The screen panel for a finished hub job, or null when there is no written result to show. */
export function reportBlade(job) {
  if (!/^j-\d{8}-[0-9a-f]{6}$/.test(job?.id) || job.status !== 'done') return null
  if (typeof job.answer !== 'string' || !job.answer.trim()) return null
  const task = String(job.task ?? '').replace(/\s+/g, ' ').trim()
  return {
    // one id per job: shown again it replaces itself instead of piling up
    id: `r-${job.id}`,
    title: (task ? `Отчёт: ${task}` : `Отчёт ${job.id}`).slice(0, 80),
    kind: 'markup',
    html: reportHtml(job.answer),
    mode: 'reader',
    size: 'tall',
    hold: 'sticky',
  }
}
