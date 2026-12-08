import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HIDDEN_FROM_HELPERS, taskIsolation } from '../agents/codex.mjs'

test('a helper run hides the server data and opens only its own folder', () => {
  const args = taskIsolation('/var/lib/x/jobs/j/work', false)
  const profile = args[3]
  assert.deepEqual(args.slice(0, 3), ['-c', 'default_permissions="jarvis_task"', '-c'])
  for (const path of HIDDEN_FROM_HELPERS) assert.ok(profile.includes(`"${path}"="deny"`), path)
  assert.ok(profile.includes('"/var/lib/x/jobs/j/work"="write"'))
  assert.ok(!taskIsolation('/w', true)[3].includes('/w'), 'a read-only run gets no entry of its own')
  assert.ok(!args.includes('-s'))
})

test('a folder name cannot add an entry to the profile', () => {
  const profile = taskIsolation('/w"="write","/etc', false)[3]
  assert.ok(profile.includes(JSON.stringify('/w"="write","/etc') + '="write"'))
})
