import { lstatSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from '../contentGuard.mjs'
import { exportVault, wasImported, withVaultFd } from './export.mjs'
import { importVault, scanVault } from './import.mjs'

const apiTypes = { note: 'recommendation', qa: 'solution' }
const printReport = (print, report) => print(JSON.stringify(report, (_key, value) =>
  Array.isArray(value) ? value.map((path) => inspect(path).ok ? path : '[withheld path]') : value))

function readToken(file) {
  const stat = lstatSync(file)
  const allowed = (info) => info.isFile() && (info.uid === 0 || info.uid === process.getuid?.()) && (info.mode & 0o077) === 0
  if (!allowed(stat)) throw new Error('unsafe token file')
  return withVaultFd(file, stat, (fd, opened) => {
    if (!allowed(opened) || opened.size > 4096) throw new Error('unsafe token file')
    const bytes = Buffer.alloc(4097)
    let size = 0
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null)
      if (!read) break
      size += read
    }
    if (size === bytes.length) throw new Error('unsafe token file')
    const token = bytes.toString('utf8', 0, size).trim()
    if (!token) throw new Error('empty token file')
    return token
  })
}

export async function runCli(args, { env = process.env, fetch = globalThis.fetch, print = console.log } = {}) {
  const [command, ...options] = args
  const dryRun = options[0] === '--dry-run'
  if (!['export', 'import', 'status', 'verify'].includes(command) ||
      (options.length && (options.length !== 1 || !dryRun || !['export', 'import'].includes(command)))) {
    print('Usage: jarvis-vault {export [--dry-run]|import [--dry-run]|status|verify}')
    return 2
  }

  const root = resolve(env.JARVIS_VAULT_DIR || './data/vault')
  try {
    if (command === 'export') {
      const { knowledgeDir } = await import('../knowledge.mjs')
      const dir = knowledgeDir({ ...env, JARVIS_KB_DIR: env.JARVIS_KNOWLEDGE_DIR?.trim() || env.JARVIS_KB_DIR?.trim() || './data' })
      const { withheldReasons, ...report } = exportVault({
        root, dbFile: join(dir, 'knowledge.db'), docsDir: join(dir, 'docs'), dryRun,
      })
      printReport(print, report)
      return 0
    }

    if (command === 'import') {
      let token, tokenFailed
      const submit = async (input) => {
        if (tokenFailed) return false
        try { token ??= readToken(join(env.HOME || homedir(), '.config/jarvis/memory-token-claude')) } catch {
          tokenFailed = true
          return false
        }
        const payload = { ...input, type: Object.hasOwn(apiTypes, input.type) ? apiTypes[input.type] : input.type }
        if (input.type === 'skill') {
          const checks = /^\*\*Проверки:\*\*\s*(.+)$/m.exec(input.text)?.[1]
          if (checks) payload.checks = checks
        }
        const response = await fetch('http://127.0.0.1:8787/memory/submit', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
          body: JSON.stringify(payload),
        })
        return response.ok
      }
      const { absent, withheld, ...report } = await importVault({ root, submit, dryRun })
      if (tokenFailed) {
        print('Vault import refused the memory token file. Use a readable regular file owned by the current user or root, with no group or other permissions.')
        return 1
      }
      if (absent) print('Vault is absent.')
      else printReport(print, { ...report, withheld: withheld.map(({ path }) => path) })
      return report.failed.length || report.rejected.length ? 1 : 0
    }

    const vault = scanVault(root)
    if (!vault) { print('Vault is absent.'); return 0 }
    const { manifest, disk, tooBig, truncated } = vault
    const scanReport = { manifestIssues: manifest.manifestIssues, tooBig, truncated }
    const entries = Object.entries(manifest.files)
    const missing = entries.filter(([path]) => !truncated && !disk.has(path)).map(([path]) => path)
    const edited = entries.filter(([path, entry]) => disk.get(path)?.hash && disk.get(path).hash !== entry.hash).map(([path]) => path)
    const extra = [...disk.keys()].filter((path) => disk.get(path).hash && !Object.hasOwn(manifest.files, path))
    if (command === 'verify') {
      printReport(print, { missing, edited, extra, ...scanReport })
      return missing.length || edited.length || extra.length || tooBig.length || truncated || manifest.manifestIssues.length ? 1 : 0
    }

    const pending = entries.filter(([path, entry]) => {
      const file = disk.get(path)
      return file?.hash && !wasImported(manifest, path, file.hash) && (entry.edited || file.hash !== entry.hash)
    }).length
    printReport(print, {
      ...scanReport, notes: disk.size, pendingEdits: pending + extra.filter((path) => /^WIKI\//.test(path) && !wasImported(manifest, path, disk.get(path).hash)).length,
      conflicts: entries.filter(([, entry]) => entry.edited).length,
      lastExport: typeof manifest.exportedAt === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(manifest.exportedAt) ? manifest.exportedAt : null,
      withheld: Number.isSafeInteger(manifest.withheld) && manifest.withheld >= 0 ? manifest.withheld : 0,
    })
    return 0
  } catch (error) {
    print(error.code === 'VAULT_LOCKED' ? 'Vault is locked by another export or import.' : 'Vault command failed.')
    return 1
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await runCli(process.argv.slice(2))
}
