#!/usr/bin/env node
/**
 * The owner's view of the Claude link. Read-only, except `clear`.
 *
 *   node scripts/model-link.mjs profile [service]   which folder the service and its Claude Code really use
 *   node scripts/model-link.mjs state               what is saved: stop, limit, last attempt
 *   node scripts/model-link.mjs log                 the journal of failures, stops and clearings
 *   node scripts/model-link.mjs perms [folder]      modes of the login and state files; looks at modes only
 *   node scripts/model-link.mjs clear --reason "…"  lift a stop, after Anthropic's decision or a new sign-in
 *
 * `clear` lifts JARVIS's own stop, not Anthropic's restriction. If that still stands, the next question stops it again.
 * From the process environment only CLAUDE_CONFIG_DIR is read; no credentials file is opened.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { clearStop, isDefaultProfile, journalFile, modelStateFile } from '../bridge/modelLink.mjs'

const [cmd, ...args] = process.argv.slice(2)
const file = modelStateFile()
const dirOf = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').find((l) => l.startsWith('CLAUDE_CONFIG_DIR='))?.slice(18) ?? null
  } catch {
    return null
  }
}
const describe = (dir) => {
  if (!dir) return 'not set'
  let real = dir
  try {
    real = realpathSync(dir)
  } catch {}
  return `${real}${isDefaultProfile(dir) ? '  ← DEFAULT PROFILE, REFUSED' : ''}`
}

if (cmd === 'profile') {
  const unit = args[0] ?? 'jarvis-bridge'
  const pid = execFileSync('systemctl', ['show', '-p', 'MainPID', '--value', unit], { encoding: 'utf8' }).trim()
  if (!pid || pid === '0') {
    console.log(`${unit}: not running`)
    process.exit(1)
  }
  console.log(`${unit} pid ${pid}: ${describe(dirOf(pid))}`)
  let kids = []
  try {
    kids = execFileSync('pgrep', ['-P', pid], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  } catch {}
  for (const k of kids) {
    const name = readFileSync(`/proc/${k}/cmdline`, 'latin1').split('\0')[0]
    if (name.endsWith('/claude')) console.log(`  Claude Code pid ${k}: ${describe(dirOf(k))}`)
  }
} else if (cmd === 'state') {
  try {
    console.log(readFileSync(file, 'utf8'))
  } catch {
    console.log(`nothing saved at ${file}`)
  }
} else if (cmd === 'log') {
  try {
    console.log(readFileSync(journalFile(file), 'utf8').trimEnd())
  } catch {
    console.log('the journal is empty')
  }
} else if (cmd === 'perms') {
  const folder = args[0] ?? process.env.CLAUDE_CONFIG_DIR
  // [what, path, the widest mode it should have]
  const rows = [
    ...(folder ? [['login folder', folder, 0o700], ['login file', join(folder, '.credentials.json'), 0o600]] : []),
    ['state folder', dirname(file), 0o700],
    ['state file', file, 0o600],
    ['journal', journalFile(file), 0o600],
  ]
  let bad = 0
  for (const [what, path, widest] of rows) {
    let mode = null
    try {
      mode = statSync(path).mode & 0o777
    } catch {}
    const wide = mode !== null && (mode & ~widest) !== 0
    bad += wide ? 1 : 0
    console.log(`${what}: ${mode === null ? 'absent' : mode.toString(8)}${wide ? `  ← WIDER THAN ${widest.toString(8)}` : ''}  ${path}`)
  }
  process.exit(bad ? 1 : 0)
} else if (cmd === 'clear') {
  const i = args.indexOf('--reason')
  const reason = i >= 0 ? args[i + 1] : ''
  if (!reason?.trim()) {
    console.error('clear needs --reason "…": what changed (Anthropic\'s decision, a new sign-in)')
    process.exit(2)
  }
  const was = clearStop({ file, reason })
  console.log(was ? `stop lifted: ${was.code} (${was.reason}). The next question shows whether it holds.` : 'there was no stop.')
} else {
  console.log('usage: model-link.mjs profile [service] | state | log | perms [folder] | clear --reason "…"')
  process.exit(2)
}
