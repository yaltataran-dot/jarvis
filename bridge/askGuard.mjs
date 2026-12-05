/**
 * Each device is a whole client: what one asks is never held against another, even the same words at the same moment.
 * A phrase committed twice on one device is that page's own guard (scribeVoice.ts, DUPLICATE_MS).
 * The one thing kept here stops a loop, not a command: a device taking the other's spoken answer for a question, which
 * would have the two answering each other for ever. A device is never compared with itself.
 */
const words = (t) => String(t).toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}]+/gu) ?? []

const overlap = (a, b) => {
  const inB = new Set(b)
  return a.filter((w) => inB.has(w)).length / Math.max(a.length, 1)
}

export function createAskGuard({ echoMs = 20000, now = () => Date.now() } = {}) {
  let answers = []
  const prune = () => {
    const t = now()
    answers = answers.filter((x) => t - x.at < echoMs)
  }
  return {
    /** 'go', or 'echo' (another device has just said this aloud). */
    check(client, text) {
      prune()
      const w = words(text)
      // Two words are an echo only when they are the whole answer («Мадрид, сэр»): otherwise they are someone asking.
      if (w.length >= 2 && answers.some((x) => x.client !== client && overlap(w, x.words) >= 0.8 && (w.length >= 3 || overlap(x.words, w) >= 0.8))) return 'echo'
      return 'go'
    },
    answered(client, text) {
      prune()
      const w = words(text)
      if (w.length) answers.push({ client, words: w, at: now() })
    },
  }
}
