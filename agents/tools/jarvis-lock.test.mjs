import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { claim } from './jarvis-lock.mjs'

const moduleUrl = new URL('./jarvis-lock.mjs', import.meta.url).href
const livePid = 100
const deadPid = 101

function fixture(t) {
  const cwd = mkdtempSync(join(process.cwd(), '.jarvis-lock-test-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const roots = [join(cwd, 'first'), join(cwd, 'second worktree')]
  const options = { roots, dir: join(cwd, 'leases'), procDir: join(cwd, 'proc') }
  for (const root of roots) mkdirSync(root)
  mkdirSync(join(options.procDir, String(livePid)), { recursive: true })
  function run(args, session = 'one', pid = livePid, input) {
    return new Promise((resolve, reject) => {
      const io = mkdtempSync(join(cwd, 'io-'))
      const paths = ['stdin', 'stdout', 'stderr'].map(name => join(io, name))
      writeFileSync(paths[0], input ?? '')
      const stdio = [openSync(paths[0], 'r'), openSync(paths[1], 'w'), openSync(paths[2], 'w')]
      const code = `import { main } from ${JSON.stringify(moduleUrl)};
        process.exitCode = main(${JSON.stringify(args)}, ${JSON.stringify(options)});`
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        env: { ...process.env, CLAUDE_CODE_SESSION_ID: session, CLAUDE_PID: String(pid) },
        stdio,
      })
      for (const fd of stdio) closeSync(fd)
      child.on('error', reject)
      child.on('close', code => {
        const [stdout, stderr] = paths.slice(1).map(path => readFileSync(path, 'utf8'))
        rmSync(io, { recursive: true })
        resolve({ code, stdout, stderr })
      })
    })
  }
  return { cwd, roots, options, run,
    hook: (tool_name, tool_input, session_id = 'one', hookCwd = cwd) =>
      run(['hook'], 'ignored-env-session', livePid, JSON.stringify({ cwd: hookCwd, session_id, tool_name, tool_input })),
  }
}

test('live leases reject other sessions, renew for the owner and require force to release', async t => {
  const { roots: [root], options, run } = fixture(t)
  assert.equal((await run(['check', root])).code, 0)
  assert.equal((await run(['acquire', root])).code, 0)
  assert.equal(statSync(options.dir).mode & 0o777, 0o700)
  const [name] = readdirSync(options.dir)
  const leasePath = join(options.dir, name)
  const before = JSON.parse(readFileSync(leasePath, 'utf8'))
  assert.equal((await run(['acquire', root])).code, 0)
  const after = JSON.parse(readFileSync(leasePath, 'utf8'))
  assert.equal(after.acquiredAt, before.acquiredAt)
  assert.ok(after.usedAt > before.usedAt)
  const blocked = await run(['check', root], 'two')
  assert.equal(blocked.code, 3)
  assert.ok(blocked.stderr.includes(before.acquiredAt))
  assert.match(blocked.stderr, /one/)
  assert.match((await run(['status'])).stdout, /one/)
  assert.equal((await run(['release', root], 'two')).code, 1)
  assert.equal((await run(['release', '--all'], 'two')).code, 0)
  assert.equal((await run(['check', root], 'two')).code, 3)
  assert.equal((await run(['release', root, '--force'], 'two')).code, 0)
  assert.equal((await run(['check', root], 'two')).code, 0)

  assert.equal((await run(['acquire', root], '')).code, 0)
  assert.match(JSON.parse(readFileSync(leasePath, 'utf8')).session, /^manual:\d+$/)
  assert.equal((await run(['release', '--all'], '')).code, 0)
  assert.deepEqual(readdirSync(options.dir), [])
})

test('only one concurrent claimant acquires a free or dead lease', async t => {
  const { roots: [root], run } = fixture(t)
  for (const dead of [false, true]) {
    if (dead) assert.equal((await run(['acquire', root], 'dead', deadPid)).code, 0)
    const result = await Promise.all(['one', 'two'].map(session => run(['acquire', root], session)))
    assert.deepEqual(result.map(item => item.code).sort(), [0, 1], JSON.stringify(result))
    assert.equal((await run(['release', '--all', '--force'])).code, 0)
  }
})

test('leases expire at two hours with a live PID and at 30 minutes without a PID', async t => {
  const { roots: [root], options, run } = fixture(t)
  for (const [pid, minutes] of [[livePid, 120], ['', 30]]) {
    assert.equal((await run(['acquire', root], 'one', pid)).code, 0)
    const path = join(options.dir, readdirSync(options.dir)[0])
    const lease = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(lease.pid, pid || null)
    lease.usedAt = new Date(Date.now() - minutes * 60_000).toISOString()
    writeFileSync(path, JSON.stringify(lease))
    assert.equal((await run(['acquire', root], 'two')).code, 0)
    assert.equal((await run(['release', root], 'two')).code, 0)
  }
})

test('different coordinators acquire independent roots concurrently', async t => {
  const { roots, run } = fixture(t)
  const result = await Promise.all(roots.map((root, index) => run(['acquire', root], String(index))))
  assert.deepEqual(result.map(item => item.code), [0, 0])
})

test('claim exempts paths outside the roots and resolves links to a protected root', async t => {
  const { cwd, roots: [root], options, run } = fixture(t)
  const alias = join(cwd, 'alias')
  symlinkSync(root, alias)
  assert.equal((await run(['acquire', root])).code, 0)
  assert.doesNotThrow(() => claim(root + '-unprotected/file', options))
  assert.throws(() => claim(join(alias, 'new', 'file'), options), /one/)
})

test('Edit, Write and NotebookEdit respect the hook identity and protect the destination', async t => {
  const { roots: [root], hook, run } = fixture(t)
  for (const tool of ['Edit', 'Write', 'NotebookEdit']) {
    const input = { [tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']: join(root, 'new') }
    assert.deepEqual(await hook(tool, input), { code: 0, stdout: '', stderr: '' })
    const blocked = await hook(tool, input, 'two')
    assert.equal(blocked.code, 2)
    assert.match(blocked.stderr, /one.*git worktree.*Read/)
    assert.equal((await run(['release', root])).code, 0)
  }
  assert.deepEqual(await hook('Read', { file_path: root }), { code: 0, stdout: '', stderr: '' })
})

test('Bash claims cwd and explicit roots together, with no claims on denial', async t => {
  const { cwd, roots: [first, second], run, hook } = fixture(t)
  assert.equal((await run(['acquire', second], 'two')).code, 0)
  const command = `git -C "${second}" status`
  assert.equal((await hook('Bash', { command }, 'one', first)).code, 2)
  assert.equal((await run(['check', first], 'two')).code, 0)
  assert.deepEqual(await hook('Bash', { command: `cd "${second}-other"` }, 'one', cwd),
    { code: 0, stdout: '', stderr: '' })
  assert.equal((await run(['release', second], 'two')).code, 0)
  assert.deepEqual(await hook('Bash', { command }, 'one', first), { code: 0, stdout: '', stderr: '' })
  for (const root of [first, second]) assert.equal((await run(['check', root], 'two')).code, 3)
})

test('Bash recognizes a symlink argument and hook errors exit 1', async t => {
  const { cwd, roots: [root], run, hook } = fixture(t)
  symlinkSync(root, join(cwd, 'an alias'))
  assert.equal((await run(['acquire', root], 'two')).code, 0)
  assert.equal((await hook('Bash', { command: 'cd "./an alias"' })).code, 2)
  assert.equal((await hook('Bash', { command: 'cd "an alias"' })).code, 2)
  const result = await run(['hook'], 'one', livePid, '{')
  assert.equal(result.code, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr.trim().split('\n').length, 1)
})

test('hook takes the Claude PID from its parent when CLAUDE_PID is absent', async t => {
  const { cwd, roots: [root], options, run } = fixture(t)
  const parent = join(options.procDir, String(process.pid))
  mkdirSync(parent, { recursive: true })
  writeFileSync(join(parent, 'stat'), `${process.pid} (claude) S 1 0\n`)
  const input = JSON.stringify({ session_id: 'hook-session', cwd, tool_name: 'Write',
    tool_input: { file_path: join(root, 'new') } })
  assert.deepEqual(await run(['hook'], 'ignored-env-session', '', input), { code: 0, stdout: '', stderr: '' })
  const lease = JSON.parse(readFileSync(join(options.dir, readdirSync(options.dir)[0]), 'utf8'))
  assert.equal(lease.pid, process.pid)
  assert.equal(lease.session, 'hook-session')
})

test('missing or empty lock configuration denies claims and write hooks', t => {
  const { cwd, roots: [root], options } = fixture(t)
  const env = { ...process.env, JARVIS_LOCK_DIR: options.dir }
  delete env.JARVIS_LOCK_CONFIG
  const input = JSON.stringify({ cwd, tool_name: 'Write', tool_input: { file_path: join(root, 'new') } })
  const stdinPath = join(cwd, 'hook.json')
  writeFileSync(stdinPath, input)
  function hook() {
    const stdin = openSync(stdinPath, 'r')
    try {
      return spawnSync(process.execPath, ['agents/tools/jarvis-lock.mjs', 'hook'], { env, stdio: [stdin, 'pipe', 'pipe'] })
    } finally {
      closeSync(stdin)
    }
  }
  assert.equal(hook().status, 2)
  env.JARVIS_LOCK_CONFIG = join(cwd, 'roots.json')
  writeFileSync(env.JARVIS_LOCK_CONFIG, '{"roots":[]}')
  assert.equal(hook().status, 2)
  assert.throws(() => claim(root, { ...options, roots: [] }), /nonempty/)
})
