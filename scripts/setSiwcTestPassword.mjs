import { randomBytes } from 'node:crypto'
import { open, mkdir, lstat, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { createSiwcTestPasswordRecord } from '../bridge/siwcTestAccess.mjs'

const target = process.env.JARVIS_SIWC_ACCESS_FILE ?? './data/config/access.json'
const tty = process.stdin

async function readHidden(prompt) {
  if (!tty.isTTY || typeof tty.setRawMode !== 'function') throw new Error('Run this command from an interactive terminal.')
  process.stdout.write(prompt)
  tty.setRawMode(true)
  tty.resume()
  let value = ''
  try {
    for await (const chunk of tty) {
      for (const byte of Buffer.from(chunk)) {
        if (byte === 3) throw new Error('Cancelled.')
        if (byte === 13 || byte === 10) { process.stdout.write('\n'); return value }
        if (byte === 8 || byte === 127) value = value.slice(0, -1)
        else if (byte >= 32 && byte <= 126) value += String.fromCharCode(byte)
      }
    }
    throw new Error('Terminal input ended.')
  } finally {
    tty.setRawMode(false)
  }
}

let temp
try {
  const directory = dirname(target)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const dirStat = await lstat(directory)
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || (dirStat.mode & 0o777) !== 0o700 || (typeof process.getuid === 'function' && dirStat.uid !== process.getuid())) {
    throw new Error('Access directory must be owned by this service account and mode 0700.')
  }
  try { await lstat(target); throw new Error('An access credential already exists; refusing to overwrite it.') }
  catch (error) { if (error.code !== 'ENOENT') throw error }

  let first = await readHidden('New private test passphrase: ')
  let second = await readHidden('Repeat passphrase: ')
  if (first !== second) throw new Error('The passphrases did not match.')
  const record = await createSiwcTestPasswordRecord(first)
  first = ''
  second = ''
  temp = join(directory, `.${basename(target)}.${randomBytes(8).toString('hex')}.tmp`)
  const file = await open(temp, 'wx', 0o600)
  try { await file.writeFile(`${JSON.stringify(record)}\n`, 'utf8'); await file.sync() }
  finally { await file.close() }
  await rename(temp, target)
  temp = undefined
  process.stdout.write('SIWC test access is configured. The passphrase was not saved or displayed.\n')
} catch (error) {
  if (temp) await unlink(temp).catch(() => {})
  process.stderr.write(`SIWC test access setup failed: ${error?.message ?? 'invalid setup'}\n`)
  process.exitCode = 1
}
