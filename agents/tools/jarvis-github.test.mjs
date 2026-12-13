import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, unlinkSync, symlinkSync, copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { github, performConnector, run } from './jarvis-github.mjs'

process.env.JARVIS_GITHUB_REPO = 'fixture-owner/fixture-repo'
process.env.JARVIS_GITHUB_INTERNAL_DOMAINS = String.raw`private\.invalid|service\.invalid`
process.env.JARVIS_GITHUB_INTERNAL_PATHS = '/protected'
process.env.JARVIS_GITHUB_ALLOW_FILE = join(process.cwd(), 'fixture-github-allow.json')
process.env.JARVIS_GITHUB_NOREPLY_DOMAIN = 'provider.example.net'

const REPO = process.env.JARVIS_GITHUB_REPO
const BRANCH = 'sync/test'
const BRANCH_URL = '/branches/sync%2Ftest'
const OTHER = 'a'.repeat(40)
const lineSha = line => createHash('sha256').update(line).digest('hex')
const remoteTip = (sha, tree) => ({ commit: { sha, commit: { tree: { sha: tree } } } })

function fixture(t) {
  const repo = mkdtempSync(join(process.cwd(), '.jarvis-github-test-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  git('init', '-q', '--initial-branch=main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test' + '@' + 'example.invalid')
  writeFileSync(join(repo, 'old.txt'), 'old\n')
  git('add', '.')
  git('commit', '-qm', 'Base')
  const base = git('rev-parse', 'HEAD')
  const baseTree = git('rev-parse', 'HEAD^{tree}')
  const output = []
  const audit = []
  const deps = {
    api: async path => {
      assert.ok([BRANCH_URL, '/branches/main'].includes(path), path)
      return remoteTip(base, baseTree)
    },
    claim: () => {},
    connector: async () => assert.fail('Unexpected connector call'),
    allowFs: { openSync: () => { throw Object.assign(new Error(), { code: 'ENOENT' }) } },
    log: entry => audit.push(entry),
    output: value => output.push(value),
  }
  return {
    repo, git, base, baseTree, deps, output, audit,
    commit(name, value, message = 'Add file') {
      writeFileSync(join(repo, name), value)
      git('add', '-A')
      git('commit', '-qm', message)
      return git('rev-parse', 'HEAD')
    },
    run: (...args) => run([...args, '--repo', repo], deps),
  }
}

test('public GitHub reads resolve exact branch refs and preserve shallow commit parents', async t => {
  const { repo, git, base, commit } = fixture(t)
  const head = commit('new.txt', 'new\n', `Add file\n\nparent ${OTHER}`)
  const tree = git('rev-parse', 'HEAD^{tree}')
  git('branch', BRANCH)
  git('branch', `prefix/${BRANCH}`, base)
  const temporary = new Set()
  const remote = `https://github.com/${REPO}.git`
  const deps = {
    git: (args, cwd = repo) => {
      if (cwd !== repo) temporary.add(cwd)
      if (args[0] === 'cat-file') assert.equal(existsSync(join(cwd, 'shallow')), true)
      return execFileSync('git', args.map(arg => arg === remote ? `file://${repo}` : arg), {
        cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      })
    },
    request: () => assert.fail('Unexpected REST request'),
  }
  assert.deepEqual(await github(BRANCH_URL, false, deps), remoteTip(head, tree))
  assert.deepEqual(await github(`/git/commits/${head}`, false, deps), {
    tree: { sha: tree }, parents: [{ sha: base }],
  })
  git('branch', '-D', BRANCH)
  assert.equal(await github(BRANCH_URL, true, deps), null)
  await assert.rejects(github(BRANCH_URL, false, deps), /branch not found/)
  assert.equal(temporary.size, 2)
  for (const dir of temporary) assert.equal(existsSync(dir), false)
})

test('public GitHub commit reads remove the temporary repository on fetch failure', async () => {
  let temporary
  await assert.rejects(github(`/git/commits/${OTHER}`, false, {
    git: ([command], cwd) => {
      temporary = cwd
      if (command === 'fetch') throw new Error('fetch failed')
    },
  }), /fetch failed/)
  assert.equal(existsSync(temporary), false)
})

test('public GitHub REST reads report exhausted limits and their reset time', async () => {
  for (const [status, path] of [[403, '/branches?per_page=100&page=1'], [429, '/pulls/1']]) {
    await assert.rejects(github(path, false, {
      git: () => assert.fail('Unexpected Git command'),
      request: url => {
        assert.equal(url, `https://api.github.com/repos/${REPO}${path}`)
        return new Response(null, { status, headers: {
          'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000',
        } })
      },
    }), /rate limit exceeded.*2023-11-14T22:13:20\.000Z/)
  }
})

for (const [rule, sample] of [
  ['internal domain', 'https://PRIVATE.INVALID'],
  ['internal domain', 'https://service.invalid'],
  ['internal domain', 'https://other.private.invalid'],
  ['internal domain', 'https://other.service.invalid'],
  ['internal path', '/protected/service/demo'],
  ['internal path', '/protected/legacy/demo'],
  ['internal path', '/protected/runtime/demo'],
  ['internal path', '/protected/log/demo'],
  ['internal path', '/protected/proxy/demo'],
  ['internal path', '/protected/agents/demo'],
  ['internal path', '/protected/home/demo'],
  ['internal path', '/protected/config'],
  ['internal path', '/protected/data'],
  ['internal path', String.raw`\/protected\/config`],
  ['internal domain', String.raw`private\.invalid`],
  ['email', 'test' + '@' + 'example.net'],
  ['phone', '+7 ' + '(000) 000-00-00'],
  ['phone', '8' + '0'.repeat(10)],
  ['token', 'github_pat_' + 'synthetic_placeholder'],
  ['token', 'AKIA' + '0'.repeat(16)],
  ['token', 'xoxb-' + 'fake-placeholder'],
  ['token', 'eyJfake.' + 'eyJpayload.fake'],
  ['long secret', 'password = ' + 'abcdef123456'],
  ['long secret', 'secret = ' + '"twelve-chars"'],
  ['long secret', 'token = ' + '"twelve-chars"'],
  ['private key', '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----'],
  ['token', 'sk-' + 'synthetic-placeholder'],
  ['token', 'ghp_' + 'synthetic_placeholder'],
  ['long secret', 'API_KEY=' + '"synthetic_placeholder_value"'],
  ['long secret', 'FakeMixedCase0123'.repeat(3)],
  ['conflict marker', '<<<<<<< HEAD'],
  ['conflict marker', '======='],
  ['conflict marker', '>>>>>>> topic'],
]) {
  test(`check detects ${rule} in file content and commit messages`, async t => {
    const f = fixture(t)
    f.commit('details.txt', `${sample}\n`, `Test\n\n${sample}`)
    await assert.rejects(f.run('check'), /Check detected/)
    assert.deepEqual(f.output[0].findings.filter(item => item.rule === rule), [
      { path: 'details.txt', line: 1, rule, lineSha: lineSha(sample) },
      { path: 'commit message', line: 3, rule, lineSha: lineSha(sample) },
    ])
    assert.ok(!JSON.stringify(f.output[0]).includes(sample))
    assert.equal(f.audit.at(-1).result, 'failed')
    assert.ok(!JSON.stringify(f.audit).includes(sample))
  })
}

test('check ignores content that was removed', async t => {
  const f = fixture(t)
  const base = f.commit('details.txt', 'test' + '@' + 'example.net\n')
  const tree = f.git('rev-parse', 'HEAD^{tree}')
  f.deps.api = async () => remoteTip(base, tree)
  f.commit('details.txt', 'clean\n')
  await f.run('check', '--branch', BRANCH)
  assert.deepEqual(f.output[0].findings, [])
  f.commit('more.txt', '++test' + '@' + 'example.net\n')
  await assert.rejects(f.run('check', '--branch', BRANCH), /Check detected/)
})

test('publish rejects missing and invalid approval before remote access', async t => {
  const f = fixture(t)
  f.deps.api = async () => assert.fail('Unexpected API call')
  await assert.rejects(f.run('publish', '--branch', BRANCH), /Owner approval required/)
  await assert.rejects(f.run('publish', '--branch', BRANCH, '--approve', OTHER), /match the full local HEAD/)
  await assert.rejects(f.run('publish', '--branch', BRANCH, '--approve', f.base.slice(0, 7)), /full 40-character/)
})

test('publish rejects main and divergent history', async t => {
  const f = fixture(t)
  await assert.rejects(f.run('publish', '--branch', 'main', '--approve', f.base), /main branch is forbidden/)
  const remoteHead = f.commit('remote.txt', 'remote\n')
  const remoteTree = f.git('rev-parse', 'HEAD^{tree}')
  f.git('reset', '--hard', f.base)
  const localHead = f.commit('local.txt', 'local\n')
  f.deps.api = async () => remoteTip(remoteHead, remoteTree)
  await assert.rejects(f.run('publish', '--branch', BRANCH, '--approve', localHead), /Fast-forward required/)
})

test('plan includes deletions and new files from every local commit', async t => {
  const f = fixture(t)
  unlinkSync(join(f.repo, 'old.txt'))
  const first = f.commit('new file.txt', 'new\n')
  const second = f.commit('another.txt', 'another\n')
  await f.run('plan', '--branch', BRANCH)
  const { commits } = f.output[0]
  assert.deepEqual(commits.map(commit => commit.sha), [first, second])
  assert.deepEqual(commits[0].files.map(({ path, sha }) => [path, sha === null]),
    [['new file.txt', false], ['old.txt', true]])
  assert.equal(commits[1].files[0].path, 'another.txt')
})

test('publish stops before connector access when check finds a secret', async t => {
  const f = fixture(t)
  const head = f.commit('secret.txt', 'ghp_' + 'synthetic_placeholder\n')
  await assert.rejects(f.run('publish', '--branch', BRANCH, '--approve', head), /Check detected/)
})

for (const createBranch of [false, true]) {
  test(`publish verifies every object and uses force false (new branch: ${createBranch})`, async t => {
    const f = fixture(t)
    const head = f.commit('new.txt', 'new\n')
    const tree = f.git('rev-parse', 'HEAD^{tree}')
    const blob = f.git('rev-parse', 'HEAD:new.txt')
    let branch = createBranch ? null : remoteTip(f.base, f.baseTree)
    f.deps.api = async path => {
      if (path === BRANCH_URL) return branch
      if (path === `/git/commits/${OTHER}`) return { tree: { sha: tree }, parents: [{ sha: f.base }] }
      assert.equal(path, '/branches/main')
      return remoteTip(f.base, f.baseTree)
    }
    const calls = []
    f.deps.connector = job => performConnector(job, async (name, args) => {
      if (calls.length === 0) f.git('reset', '--hard', f.base)
      assert.ok(job.required.includes(name))
      calls.push(name)
      switch (name) {
        case 'create_blob':
          assert.equal(Buffer.from(args.content, 'base64').toString(), 'new\n')
          return { sha: blob }
        case 'create_tree':
          assert.equal(args.base_tree_sha, f.baseTree)
          assert.deepEqual(args.tree_elements, [{ path: 'new.txt', mode: '100644', type: 'blob', sha: blob }])
          return { sha: tree }
        case 'create_commit':
          assert.equal(args.parent_sha, f.base)
          assert.equal(args.tree_sha, tree)
          return { sha: OTHER }
        case 'create_branch':
          assert.deepEqual(args, { branch_name: BRANCH, sha: f.base })
          branch = remoteTip(f.base, f.baseTree)
          return {}
        case 'update_ref':
          assert.deepEqual(args, { branch_name: BRANCH, sha: OTHER, force: false })
          branch = remoteTip(OTHER, tree)
          return {}
        default: assert.fail(name)
      }
    }, f.deps.api)
    await f.run('publish', '--branch', BRANCH, '--approve', head)
    assert.deepEqual(calls, ['create_blob', 'create_tree', 'create_commit',
      ...(createBranch ? ['create_branch'] : []), 'update_ref'])
    assert.deepEqual(f.output.at(-1), { branch: BRANCH, localHead: head, head: OTHER, tree })
  })
}

test('merge rejects missing approval before remote access', async t => {
  const f = fixture(t)
  f.deps.api = async () => assert.fail('Unexpected API call')
  await assert.rejects(f.run('merge', '--pr', '2'), /Owner approval required/)
})

test('merge pins the approved head and verifies the main tree', async t => {
  const f = fixture(t)
  const pr = {
    state: 'open', merged: false, mergeable: true, head: { ref: BRANCH, sha: f.base, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
  }
  let landed = false
  f.deps.api = async path => {
    if (path === '/pulls/2') return pr
    if (path === `/git/commits/${OTHER}`) return { tree: { sha: f.baseTree } }
    assert.equal(path, '/branches/main')
    return remoteTip(landed ? OTHER : f.base, f.baseTree)
  }
  await assert.rejects(f.run('merge', '--pr', '2', '--approve', OTHER), /current PR head SHA/)
  pr.mergeable = false
  await assert.rejects(f.run('merge', '--pr', '2', '--approve', f.base), /not mergeable/)
  pr.mergeable = true
  f.deps.connector = async job => {
    assert.deepEqual(job.calls, [['merge_pull_request',
      { pr_number: 2, merge_method: 'merge', expected_head_sha: f.base }]])
    landed = true
    return [{ merged: true, sha: OTHER }]
  }
  await f.run('merge', '--pr', '2', '--approve', f.base)
  assert.deepEqual(f.output[0], { number: 2, merged: true, head: OTHER, tree: f.baseTree })
})

test('compare reports divergent commit counts and matching trees independently', async t => {
  const f = fixture(t)
  const remote = f.commit('same.txt', 'same\n', 'Remote commit')
  const tree = f.git('rev-parse', 'HEAD^{tree}')
  f.git('reset', '--hard', f.base)
  f.commit('same.txt', 'same\n', 'Local commit')
  f.deps.api = async () => remoteTip(remote, tree)
  await f.run('compare', '--branch', BRANCH)
  const [result] = f.output
  assert.deepEqual([result.behind, result.ahead, result.commitsMatch, result.treesMatch],
    [1, 1, false, true])
})

test('pr reuses an open PR and otherwise creates it with the requested body', async t => {
  const f = fixture(t)
  const bodyFile = join(f.repo, 'body.md')
  writeFileSync(bodyFile, 'Test description\n')
  const existing = [{ number: 2, state: 'open', head: { ref: BRANCH, sha: f.base } }]
  f.deps.api = async path => path === BRANCH_URL ? remoteTip(f.base, f.baseTree) : existing
  const args = ['pr', '--branch', BRANCH, '--title', 'Test PR', '--body-file', bodyFile]
  await f.run(...args)
  assert.equal(f.output[0].number, 2)
  existing.pop()
  f.deps.api = async path => {
    if (path === BRANCH_URL) {
      writeFileSync(bodyFile, 'Changed after validation')
      return remoteTip(f.base, f.baseTree)
    }
    return existing
  }
  f.deps.connector = async job => {
    assert.deepEqual(job.required, ['create_pull_request'])
    assert.deepEqual(job.calls, [['create_pull_request', {
      title: 'Test PR', body: 'Test description\n', head: BRANCH, base: 'main',
    }]])
    return [{ number: 3 }]
  }
  await f.run(...args)
  assert.equal(f.output[1].number, 3)
})

test('pr update checks approval and branch ownership and sends only title and body', async t => {
  const f = fixture(t)
  const bodyFile = join(f.repo, 'body.md')
  const body = 'Updated description\n'
  writeFileSync(bodyFile, body)
  const args = ['pr', '--branch', BRANCH, '--update', '--title', 'Updated title', '--body-file', bodyFile]
  f.deps.api = async () => assert.fail('Unexpected API call')
  await assert.rejects(f.run(...args), /Owner approval required/)
  await assert.rejects(f.run(...args, '--approve', OTHER.slice(0, 7)), /full 40-character/)
  const tip = () => remoteTip(OTHER, f.baseTree)
  const pr = { number: 2, state: 'open', head: { ref: BRANCH, sha: OTHER, repo: { full_name: REPO } } }
  const pulls = []
  let claimed = false
  f.deps.claim = repo => {
    assert.equal(repo, f.repo)
    claimed = true
  }
  f.deps.api = async path => {
    assert.equal(claimed, true)
    if (path === BRANCH_URL) return tip()
    assert.equal(path, '/pulls?state=open&head=fixture-owner%3Async%2Ftest&per_page=100&page=1')
    return pulls
  }
  const update = (sha = OTHER) => f.run(...args, '--approve', sha)
  await assert.rejects(update(), /exactly one open PR/)
  pulls.push({ ...pr, state: 'closed' }, { ...pr, head: { ...pr.head, ref: 'other' } },
    { ...pr, head: { ...pr.head, repo: { full_name: 'fork/fixture-repo' } } })
  await assert.rejects(update(), /exactly one open PR/)
  pulls.push(pr)
  await assert.rejects(update(f.base), /current GitHub branch tip/)
  pr.head.sha = f.base
  await assert.rejects(update(), /PR head SHA/)
  pr.head.sha = OTHER
  f.deps.connector = job => performConnector(job, async (name, args) => {
    assert.equal(name, 'update_pull_request')
    assert.deepEqual(args, { pr_number: 2, title: 'Updated title', body })
    return { number: 2, html_url: 'https://example.invalid/pr/2' }
  })
  await update()
  assert.deepEqual(f.output.at(-1), { number: 2, url: 'https://example.invalid/pr/2', branch: BRANCH, head: OTHER })
  assert.deepEqual(f.audit.at(-1), { command: 'pr', update: true, branch: BRANCH, sha: OTHER, result: 'ok' })
})

test('pr update scans metadata before remote access', async t => {
  const f = fixture(t)
  const bodyFile = join(f.repo, 'body.md')
  const update = title => f.run('pr', '--update', '--branch', BRANCH, '--title', title,
    '--body-file', bodyFile, '--approve', f.base)
  f.deps.api = async () => assert.fail('Unexpected API call')
  writeFileSync(bodyFile, 'Clean body')
  await assert.rejects(update('Path /protected'), /Check detected/)
  writeFileSync(bodyFile, 'password =\n  "test-value-1234"\n')
  await assert.rejects(update('Clean title'), /Check detected/)
  f.deps.claim = () => { throw new Error('Working copy is busy') }
  await assert.rejects(update('Clean title'), /Working copy is busy/)
})

test('check exempts exact lines only at the same path on verified remote main', async t => {
  const f = fixture(t)
  const contact = 'test' + '@' + 'example.net'
  const main = f.commit('details.txt', `old\n${contact}\n`)
  const mainTree = f.git('rev-parse', 'HEAD^{tree}')
  const branch = f.commit('branch-only.txt', `${contact}\n`)
  const branchTree = f.git('rev-parse', 'HEAD^{tree}')
  f.deps.api = async path => path === BRANCH_URL ? remoteTip(branch, branchTree) : remoteTip(main, mainTree)
  f.commit('details.txt', `${contact}\nnew\n`)
  await f.run('check', '--branch', BRANCH)
  assert.deepEqual(f.output.at(-1).findings, [])
  f.commit('branch-only.txt', `new\n${contact}\n`)
  f.commit('copy.txt', `${contact}\n`)
  f.commit('details.txt', ` ${contact}\n`)
  await assert.rejects(f.run('check', '--branch', BRANCH), /Check detected/)
  assert.deepEqual(f.output.at(-1).findings, [
    { path: 'branch-only.txt', line: 2, rule: 'email', lineSha: lineSha(contact) },
    { path: 'copy.txt', line: 1, rule: 'email', lineSha: lineSha(contact) },
    { path: 'details.txt', line: 1, rule: 'email', lineSha: lineSha(` ${contact}`) },
  ])
  f.deps.api = async path => path === BRANCH_URL ? remoteTip(branch, branchTree) : remoteTip(main, OTHER)
  await assert.rejects(f.run('check', '--branch', BRANCH), /main tree differs/)
})

test('check reports file paths and branch names by line hash', async t => {
  const f = fixture(t)
  const path = 'other.private.invalid'
  const branch = 'other.service.invalid'
  const head = f.commit(path, 'clean\n')
  await assert.rejects(f.run('check'), /Check detected/)
  assert.deepEqual(f.output.at(-1).findings,
    [{ path: 'path', line: 1, rule: 'internal domain', lineSha: lineSha(path) }])
  f.deps.api = async () => assert.fail('Unexpected API call')
  for (const args of [['check'], ['publish', '--approve', head]]) {
    await assert.rejects(f.run(...args, '--branch', branch), /Check detected/)
    assert.deepEqual(f.output.at(-1).findings,
      [{ path: 'branch', line: 1, rule: 'internal domain', lineSha: lineSha(branch) }])
    assert.ok(!JSON.stringify(f.output.at(-1)).includes(branch))
  }
})

test('email exemptions preserve other rules and other addresses on the same line', async t => {
  const f = fixture(t)
  const mixed = 'test' + '@' + 'service.test test' + '@' + 'example.net /protected/config'
  const other = 'someone' + '@' + 'example.net'
  const lookalike = 'test' + '@' + 'example.com123'
  f.commit('details.txt', [
    'noreply' + '@' + 'provider.example.net test' + '@' + 'example.com test' + '@' + 'EXAMPLE.ORG test' + '@' + 'deep.example.invalid',
    mixed, other, lookalike,
  ].join('\n'))
  await assert.rejects(f.run('check'), /Check detected/)
  assert.deepEqual(f.output.at(-1).findings, [
    { path: 'details.txt', line: 2, rule: 'internal path', lineSha: lineSha(mixed) },
    { path: 'details.txt', line: 2, rule: 'email', lineSha: lineSha(mixed) },
    { path: 'details.txt', line: 3, rule: 'email', lineSha: lineSha(other) },
    { path: 'details.txt', line: 4, rule: 'email', lineSha: lineSha(lookalike) },
  ])
})

function allowlist(f, entries, uid = 0, mode = 0o644) {
  f.deps.allowFs = {
    openSync: path => {
      assert.equal(path, process.env.JARVIS_GITHUB_ALLOW_FILE)
      return 123
    },
    fstatSync: fd => {
      assert.equal(fd, 123)
      return { isFile: () => true, uid, mode }
    },
    readFileSync: fd => {
      assert.equal(fd, 123)
      return JSON.stringify(entries)
    },
    closeSync: fd => assert.equal(fd, 123),
  }
}

test('allowlist requires exact entries and never overrides conflict markers or private keys', async t => {
  const f = fixture(t)
  const email = 'test' + '@' + 'example.net'
  const conflict = '<<<<<<< HEAD'
  const key = '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----'
  const entries = [
    { path: 'details.txt', rule: 'email', lineSha: lineSha(email), why: 'Approved contact' },
    { path: 'details.txt', rule: 'conflict marker', lineSha: lineSha(conflict), why: 'Fixture' },
    { path: 'details.txt', rule: 'private key', lineSha: lineSha(key), why: 'Fixture' },
  ]
  f.commit('details.txt', `${email}\n${conflict}\n${key}\n ${email}\n`, email)
  for (const [uid, mode] of [[1000, 0o644], [0, 0o664], [0, 0o646]]) {
    allowlist(f, entries, uid, mode)
    await assert.rejects(f.run('check'), /[r]oot-owned regular file/)
  }
  allowlist(f, entries)
  await assert.rejects(f.run('check', '--allow-file', 'other.json'), /Invalid, duplicate/)
  await assert.rejects(f.run('check'), /Check detected/)
  assert.deepEqual(f.output.at(-1).findings.map(({ path, line, rule }) => [path, line, rule]), [
    ['details.txt', 2, 'conflict marker'], ['details.txt', 3, 'private key'],
    ['details.txt', 4, 'email'], ['commit message', 1, 'email'],
  ])
  assert.equal(f.audit.at(-1).appliedAllowances, 1)
})

test('publish and merge honor and audit the same allowance', async t => {
  const f = fixture(t)
  const email = 'test' + '@' + 'example.net'
  const head = f.commit('details.txt', email)
  const tree = f.git('rev-parse', 'HEAD^{tree}')
  const repo = { full_name: REPO }
  const pr = { state: 'open', head: { ref: BRANCH, sha: head, repo }, base: { ref: 'main', repo } }
  let published = false
  let merged = false
  f.deps.api = async path => {
    if (path === '/pulls/2') return pr
    if (path === BRANCH_URL) return published ? remoteTip(OTHER, tree) : remoteTip(f.base, f.baseTree)
    if (path === `/git/commits/${OTHER}`) return { tree: { sha: tree } }
    assert.equal(path, '/branches/main')
    return merged ? remoteTip(OTHER, tree) : remoteTip(f.base, f.baseTree)
  }
  allowlist(f, [{ path: 'details.txt', rule: 'email', lineSha: lineSha(email), why: 'Approved contact' }])
  f.deps.connector = async job => {
    if (job.commits) {
      published = true
      return OTHER
    }
    merged = true
    return [{ merged: true, sha: OTHER }]
  }
  await f.run('publish', '--branch', BRANCH, '--approve', head)
  await f.run('merge', '--pr', '2', '--approve', head)
  assert.deepEqual(f.audit.filter(entry => entry.result === 'ok').map(entry => entry.appliedAllowances), [1, 1])
  assert.ok(!JSON.stringify(f.audit).includes(email))
})

test('check preserves multi-line assignment detection', async t => {
  const f = fixture(t)
  f.commit('details.txt', 'password =\n  "twelve-chars"\n')
  await assert.rejects(f.run('check'), /Check detected/)
  assert.deepEqual(f.output.at(-1).findings, [
    { path: 'details.txt', line: 2, rule: 'long secret', lineSha: lineSha('  "twelve-chars"') },
  ])
})

for (const bytes of [Buffer.from([0, 1, 2]), Buffer.from([0xc3, 0x28])]) {
  test(`check and publish reject non-text blob ${bytes.toString('hex')}`, async t => {
    const f = fixture(t)
    const head = f.commit('data', bytes)
    await assert.rejects(f.run('check'), /requires UTF-8 text/)
    await assert.rejects(f.run('publish', '--branch', BRANCH, '--approve', head), /requires UTF-8 text/)
  })
}

test('check allows variable names and environment references', async t => {
  const f = fixture(t)
  f.commit('code.js', 'const token = process.env.GITHUB_TOKEN\nconst password = long_password_variable\nconst secret = aLongVariableName\n')
  await f.run('check')
  assert.deepEqual(f.output[0].findings, [])
})

test('pr validates title, body, file type and size before remote access', async t => {
  const f = fixture(t)
  const body = join(f.repo, 'body.md')
  const link = join(f.repo, 'link.md')
  f.deps.api = async () => assert.fail('Unexpected API call')
  const pr = (title, path = body) => f.run('pr', '--branch', BRANCH, '--title', title, '--body-file', path)
  writeFileSync(body, 'Clean body')
  await assert.rejects(pr('Contact test' + '@' + 'example.net'), /Check detected/)
  symlinkSync(body, link)
  await assert.rejects(pr('Title', link), { code: 'ELOOP' })
  await assert.rejects(pr('Title', f.repo), /regular file/)
  writeFileSync(body, 'x'.repeat(20 * 1024 + 1))
  await assert.rejects(pr('Title'), /20 KB/)
  writeFileSync(body, 'test' + '@' + 'example.net')
  await assert.rejects(pr('Title'), /Check detected/)
})

for (const mismatch of ['tree', 'parent']) {
  test(`publish rejects a remote commit with the wrong ${mismatch} before updating the ref`, async t => {
    const f = fixture(t)
    const head = f.commit('new.txt', 'new\n')
    const tree = f.git('rev-parse', 'HEAD^{tree}')
    f.deps.connector = job => performConnector(job, async (name, args) => {
      if (name === 'create_blob') return { sha: Object.keys(job.blobs)[0] }
      if (name === 'create_tree') return { sha: tree }
      if (name === 'create_commit') {
        assert.equal(args.message, 'Add file\n')
        return { sha: OTHER }
      }
      assert.fail(name)
    }, async path => {
      assert.equal(path, `/git/commits/${OTHER}`)
      return { tree: { sha: mismatch === 'tree' ? OTHER : tree },
        parents: [{ sha: mismatch === 'parent' ? OTHER : f.base }] }
    })
    await assert.rejects(f.run('publish', '--branch', BRANCH, '--approve', head), /commit tree or parent mismatch/)
  })
}

test('publish rejects a corrupt local blob under a valid object name', async t => {
  const f = fixture(t)
  const head = f.commit('new.txt', 'new\n')
  const sha = f.git('rev-parse', 'HEAD:new.txt')
  writeFileSync(join(f.repo, 'different.txt'), 'different\n')
  const other = f.git('hash-object', '-w', 'different.txt')
  const objects = join(f.repo, '.git', 'objects')
  const objectPath = id => join(objects, id.slice(0, 2), id.slice(2))
  unlinkSync(objectPath(sha))
  copyFileSync(objectPath(other), objectPath(sha))
  await assert.rejects(f.run('publish', '--branch', BRANCH, '--approve', head), /Local blob hash mismatch/)
})

test('merge rejects forks, non-main bases, mismatched local heads and dirty checks', async t => {
  const f = fixture(t)
  const head = f.commit('new.txt', 'test' + '@' + 'example.net\n')
  const repo = { full_name: REPO }
  const pr = { state: 'open', head: { ref: BRANCH, sha: head, repo: { full_name: 'fork/fixture-repo' } },
    base: { ref: 'main', repo } }
  f.deps.api = async path => path === '/pulls/2' ? pr : remoteTip(f.base, f.baseTree)
  const merge = sha => f.run('merge', '--pr', '2', '--approve', sha)
  await assert.rejects(merge(head), /head from this repository/)
  pr.head.repo = repo
  pr.base.ref = BRANCH
  await assert.rejects(merge(head), /main branch/)
  pr.base.ref = 'main'
  pr.head.sha = f.base
  await assert.rejects(merge(f.base), /local HEAD SHA/)
  pr.head.sha = head
  await assert.rejects(merge(head), /Check detected/)
})

test('connector rejects unlisted tools, foreign repos and unsafe ref updates before dispatch', async () => {
  for (const [name, args] of [
    ['delete_branch', {}],
    ['get_repo', { repository_full_name: 'fork/fixture-repo' }],
    ['update_ref', { branch_name: BRANCH, force: true }],
    ['update_ref', { branch_name: 'main', force: false }],
    ['update_ref', { branch_name: 'refs/heads/main', force: false }],
    ['update_pull_request', { pr_number: 2, title: 'Title', body: 'Body', state: 'closed' }],
    ['update_pull_request', { pr_number: 2, title: 'Title', body: 'Body', base: 'other' }],
  ]) {
    await assert.rejects(performConnector({ required: [name], calls: [[name, args]] },
      async () => assert.fail('Unexpected dispatch')), /Connector/)
  }
})

test('mutating commands stop on a conflicting repository lease', async t => {
  const f = fixture(t)
  const claimed = []
  f.deps.claim = repo => {
    claimed.push(repo)
    throw new Error('Рабочая копия занята')
  }
  f.deps.api = () => assert.fail('Unexpected remote access')
  for (const args of [['publish', '--approve', f.base], ['pr'], ['merge', '--approve', f.base]]) {
    await assert.rejects(f.run(...args), /Рабочая копия занята/)
  }
  assert.deepEqual(claimed, [f.repo, f.repo, f.repo])
})

test('missing repository or scanner configuration stops before a remote call', async t => {
  const f = fixture(t)
  const api = () => assert.fail('Unexpected remote call')
  for (const name of ['JARVIS_GITHUB_REPO', 'JARVIS_GITHUB_INTERNAL_DOMAINS', 'JARVIS_GITHUB_INTERNAL_PATHS']) {
    const saved = process.env[name]
    delete process.env[name]
    try {
      await assert.rejects(run(['status'], { ...f.deps, api }), new RegExp(name))
      if (name === 'JARVIS_GITHUB_REPO') {
        await assert.rejects(github('/pulls/1', false, { request: api }), new RegExp(name))
      }
    } finally {
      process.env[name] = saved
    }
  }
})

test('a plausible but unsigned lock integrity and credentials still block publication', async t => {
  const f = fixture(t)
  const integrity = 'sha512-' + createHash('sha512').update('synthetic').digest('base64')
  const pkg = { version: '1.0.0', resolved: 'https://registry.npmjs.org/demo/-/demo-1.0.0.tgz', integrity }
  const lock = { lockfileVersion: 3, packages: { 'node_modules/demo': pkg },
    password: 'synthetic-' + 'value', auth: 'ghp_' + 'syntheticfixture', key: '-----BEGIN RSA ' + 'PRIVATE KEY-----' }
  f.commit('package-lock.json', JSON.stringify(lock, null, 2) + '\n')
  await assert.rejects(f.run('check'), /Check detected/)
  const hits = f.output.at(-1).findings
  for (const rule of ['token', 'private key', 'long secret']) assert.ok(hits.some(hit => hit.rule === rule))
  assert.equal(hits.filter(hit => hit.rule === 'long secret').length, 2)
})
