// Bound process fan-out across suites without changing any test's time limit.
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function suite(name, args) {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-' + name + '-'))
  const child = spawn(process.execPath, [...args, '--test', '--test-concurrency=2',
    name === 'hub' ? 'agents/hub/tests/*.test.mjs' : 'tests/*.test.*'], {
    stdio: 'inherit', env: { ...process.env, HOME: home, USERPROFILE: home },
  })
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  console.log(name, 'exit', code)
  if (code !== 0) process.exitCode = 1
}
await Promise.all([suite('hub', []), suite('bridge', ['--import', 'tsx'])])
