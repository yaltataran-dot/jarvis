/**
 * What is never stored and never logged. Applied BEFORE anything reaches the database: a field whose name says it is a key,
 * a token, a password, card or passport data — or whose value looks like a key — is kept as «[withheld]» and nothing else, so
 * the secret is in no table, no full-text index, no backup and no report.
 */

const SECRET_NAME = /ключ|\bkey\b|api|token|secret|парол|password|passwd|\bcvv\b|\bcvc\b|\biban\b|\bpin\b|номер карты|card[_ -]?number|паспорт|passport|pasport/i
const SECRET_VALUE = /^[A-Za-z0-9_-]{24,}$/

export const isSecret = (name, value) => SECRET_NAME.test(String(name ?? '')) || SECRET_VALUE.test(String(value ?? ''))

export const WITHHELD = '[withheld]'

/**
 * A text that may go into a log or an error message: no address, no phone or other long number, no token-like string.
 * Order numbers are digits too, so any run of four or more digits becomes «#».
 */
export function scrub(text) {
  return String(text ?? '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/\+?\d[\d\s()-]{8,}\d/g, '<num>')
    .replace(/[A-Za-z0-9_-]{24,}/g, '<token>')
    .replace(/\d{4,}/g, '#')
    .replace(/[^\x20-\x7e]+/g, '…')
    .slice(0, 200)
}
