// The configured connector account already owns connector input. This worker limits
// requests but does not establish a security boundary against that account.
import { verifiedIntegrityLines } from './npmIntegrity.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function required(name) {
  const value = process.env[name]
  if (!value?.trim()) throw new Error(name + ' is required')
  return value
}

function configuredPath(name) {
  const path = required(name)
  if (!isAbsolute(path)) throw new Error(name + ' requires an absolute path')
  return path
}

function repository() {
  const repo = required('JARVIS_GITHUB_REPO')
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error('JARVIS_GITHUB_REPO requires an owner/repository name')
  }
  return repo
}

const remoteUrl = repo => `https://github.com/${repo}.git`
const TOOLS = new Set([
  'get_repo', 'create_blob', 'create_tree', 'create_commit', 'update_ref',
  'create_branch', 'create_pull_request', 'update_pull_request', 'merge_pull_request',
])
const SHA = /^[a-f0-9]{40}$/
const BUFFER = 128 * 1024 * 1024
const PR_BODY_LIMIT = 20 * 1024
const RULES = [
  ['phone', /(?<!\d)(?:8\d{10}|\+7(?:[ ()-]*\d){10})(?!\d)/],
  ['private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['token', /\b(?:sk-[\w-]{8,}|ghp_\w{8,}|github_pat_\w{8,}|AKIA[A-Z0-9]{16}\b|xox[a-z]-[\w-]{8,}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)/],
  ['long secret', /\b(?=[A-Za-z0-9+/]{40,}\b)(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]+/],
  ['conflict marker', /^(?:<{7}(?:\s|$)|={7}$|>{7}(?:\s|$)|\|{7}(?:\s|$))/m],
]

const EMAIL = /([\w.%+-]+)@([\w.-]+\.[a-z]{2,}[\w.-]*)/gi
const UNALLOWABLE = new Set(['conflict marker', 'private key'])
const ALLOW_FS = { openSync, fstatSync, readFileSync, closeSync }

const ASSIGNMENT = /\b[\w-]*(?:secret|token|password|api[_-]?key)[\w-]*["']?\s*[:=]\s*(?:"[^"\r\n]{12,}"|'[^'\r\n]{12,}'|([\w+/=-]{12,})(?![\w.+/=-]))/gi
const VARIABLE = /^(?:[A-Za-z]+_+[A-Za-z_]+|[a-z]+(?:[A-Z][a-z]+)+|[A-Z]{12,})$/

// Configure the site-specific blocklist as regular expression sources, including legacy names and paths.
function internalRules() {
  return [
    ['internal domain', new RegExp(required('JARVIS_GITHUB_INTERNAL_DOMAINS'), 'i')],
    ['internal path', new RegExp(required('JARVIS_GITHUB_INTERNAL_PATHS'))],
  ]
}

function matchingRules(value, internal) {
  // Escapes in regular expressions and JSON do not hide a domain or path.
  const plain = value.replace(/\\+(?=[./-])/g, '')
  const matches = new Set(RULES.filter(([, pattern]) => pattern.test(value)).map(([rule]) => rule))
  for (const [rule, pattern] of internal) {
    if (pattern.test(value) || pattern.test(plain)) matches.add(rule)
  }
  for (const [, local, host] of value.toLowerCase().matchAll(EMAIL)) {
    const domain = host.replace(/\.+$/, '')
    if (local === 'noreply' && domain === process.env.JARVIS_GITHUB_NOREPLY_DOMAIN) continue
    if (/^(?:example\.(?:com|org)|.+\.(?:invalid|test))$/.test(domain)) continue
    matches.add('email')
  }
  for (const [, bare] of value.matchAll(ASSIGNMENT)) {
    if (!bare || !VARIABLE.test(bare)) matches.add('long secret')
  }
  return matches
}

const OPTIONS = {
  status: [], compare: ['branch'], check: ['branch'], plan: ['branch'],
  publish: ['branch', 'approve'], pr: ['branch', 'title', 'body-file', 'update', 'approve'], merge: ['pr', 'approve'],
}

function parseArgs([command, ...args]) {
  if (!Object.hasOwn(OPTIONS, command ?? '')) {
    throw new Error('Usage: jarvis-github.mjs <status|compare|check|plan|publish|pr|merge> [options]')
  }
  const options = { command }
  for (let i = 0; i < args.length; i++) {
    const key = args[i].slice(2)
    if (!args[i].startsWith('--') || ![...OPTIONS[command], 'repo'].includes(key) ||
        Object.hasOwn(options, key)) {
      throw new Error('Invalid, duplicate, or missing option value')
    }
    if (key === 'update') {
      options.update = true
    } else {
      const value = args[++i]
      if (!value || value.startsWith('--')) throw new Error('Invalid, duplicate, or missing option value')
      options[key] = value
    }
  }
  return options
}

function gitRunner(repo) {
  return (args, encoding = 'utf8') => {
    try {
      return execFileSync('git', ['--no-replace-objects', '-C', repo, ...args], {
        encoding, maxBuffer: BUFFER, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      })
    } catch {
      throw new Error(`Git ${args[0]} failed. Check the working copy and ensure the remote base commit is available locally.`)
    }
  }
}

function publicGit(args, cwd = '/') {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  try {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
      maxBuffer: BUFFER, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false' },
    })
  } catch (error) {
    const reason = error.code === 'ETIMEDOUT' ? 'timed out' : 'failed'
    throw new Error(`GitHub Git ${args[0]} ${reason}`)
  }
}

function publicCommit(git, sha, remote) {
  if (!SHA.test(sha)) throw new Error('Invalid GitHub commit hash')
  const repo = mkdtempSync(join(tmpdir(), 'jarvis-github-'))
  try {
    git(['init', '--bare', '--template='], repo)
    git(['fetch', '--depth=1', '--no-tags', remote, sha], repo)
    const headers = git(['cat-file', 'commit', sha], repo).split('\n\n', 1)[0].split('\n')
    const tree = headers[0].slice(5)
    const parents = headers.filter(line => line.startsWith('parent ')).map(line => ({ sha: line.slice(7) }))
    if (!headers[0].startsWith('tree ') || !SHA.test(tree) || parents.some(parent => !SHA.test(parent.sha))) {
      throw new Error('Invalid GitHub commit headers')
    }
    return { tree: { sha: tree }, parents }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

export async function github(path, missing = false, { git = publicGit, request = fetch } = {}) {
  const repo = repository()
  const remote = remoteUrl(repo)
  const branch = /^\/branches\/([^?]+)$/.exec(path)
  if (branch) {
    const ref = `refs/heads/${decodeURIComponent(branch[1])}`
    const tip = git(['ls-remote', '--refs', remote, ref]).split('\n')
      .map(line => line.split('\t')).find(([, name]) => name === ref)
    if (!tip) {
      if (missing) return null
      throw new Error('GitHub branch not found')
    }
    const [sha] = tip
    const { tree } = publicCommit(git, sha, remote)
    return { commit: { sha, commit: { tree } } }
  }
  const commit = /^\/git\/commits\/([^/?]+)$/.exec(path)
  if (commit) return publicCommit(git, commit[1], remote)

  const response = await request(`https://api.github.com/repos/${repo}${path}`, {
    headers: { Accept: 'application/vnd.github+json' }, redirect: 'error',
    cache: 'no-store', signal: AbortSignal.timeout(30_000),
  })
  if (response.status === 404 && missing) return null
  if ([403, 429].includes(response.status) && response.headers.get('x-ratelimit-remaining') === '0') {
    const reset = response.headers.get('x-ratelimit-reset')
    const time = new Date(Number(reset) * 1000)
    throw new Error(`Public GitHub API rate limit exceeded (HTTP ${response.status}). ${
      reset && Number.isFinite(time.getTime()) ? `Resets at ${time.toISOString()}` : 'Reset time unavailable'}.`)
  }
  if (!response.ok) throw new Error(`Public GitHub API returned HTTP ${response.status}`)
  return response.json()
}

async function pages(api, path) {
  const items = []
  for (let page = 1; ; page++) {
    const batch = await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
    items.push(...batch)
    if (batch.length < 100) return items
  }
}

function remoteBranch(api, branch) {
  return api(`/branches/${encodeURIComponent(branch)}`, branch !== 'main')
}

function branchTip(branch) {
  const head = branch?.commit?.sha
  const tree = branch?.commit?.commit?.tree?.sha
  if (!SHA.test(head) || !SHA.test(tree)) throw new Error('Invalid or missing GitHub branch tip')
  return { head, tree }
}

function prSummary(pr) {
  return {
    number: pr.number, branch: pr.head.ref, head: pr.head.sha, state: pr.state,
    merged: pr.merged, mergeable: pr.mergeable, url: pr.html_url,
  }
}

function history(git, base, head, command) {
  git(['cat-file', '-e', `${base}^{commit}`])
  if (command !== 'check' && git(['rev-list', '--count', `${head}..${base}`]).trim() !== '0') {
    throw new Error('Fast-forward required: remote head is not an ancestor of local HEAD')
  }
  const commits = git(['rev-list', '--reverse', '--topo-order', '--parents', `${base}..${head}`]).trim()
  let previous = base
  return (commits ? commits.split('\n') : []).map(line => {
    const [sha, ...parents] = line.split(' ')
    const [parent] = parents
    if (command === 'publish' && (parents.length !== 1 || parent !== previous)) {
      throw new Error('Publication requires a linear commit history')
    }
    previous = sha
    return { sha, parent }
  })
}

function decode(bytes, location) {
  const value = bytes.toString('utf8')
  if (!Buffer.from(value).equals(bytes) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new Error(`Check requires UTF-8 text: ${location}`)
  }
  return value
}

function readAllowlist(fs) {
  if (process.env.JARVIS_GITHUB_ALLOW_FILE === undefined) return new Set()
  const path = configuredPath('JARVIS_GITHUB_ALLOW_FILE')
  let fd
  try {
    fd = fs.openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error.code === 'ENOENT') return new Set()
    throw new Error('Cannot open GitHub allowlist')
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022)) {
      throw new Error('GitHub allowlist must be a root-owned regular file without group or other write access')
    }
    let entries
    try {
      entries = JSON.parse(fs.readFileSync(fd, 'utf8'))
    } catch {
      throw new Error('Cannot read GitHub allowlist JSON')
    }
    if (!Array.isArray(entries) || entries.some(item =>
      !item || typeof item.path !== 'string' || !item.path ||
      typeof item.rule !== 'string' || typeof item.lineSha !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.lineSha) || typeof item.why !== 'string' || !item.why.trim())) {
      throw new Error('Invalid GitHub allowlist entries')
    }
    return new Set(entries.filter(({ rule }) => !UNALLOWABLE.has(rule))
      .map(({ path, rule, lineSha }) => JSON.stringify([path, rule, lineSha])))
  } finally {
    fs.closeSync(fd)
  }
}

function readBlob(git, sha) {
  const bytes = git(['cat-file', 'blob', sha], 'buffer')
  const hash = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  if (hash !== sha) throw new Error('Local blob hash mismatch')
  return bytes
}

function publishedLines(git, base) {
  if (git(['rev-parse', `${base.head}^{tree}`]).trim() !== base.tree) {
    throw new Error('GitHub main tree differs from the local main tree')
  }
  const cache = new Map()
  return path => {
    if (!cache.has(path)) {
      const entry = git(['--literal-pathspecs', 'ls-tree', '-z', base.head, '--', path])
      const blob = /^[0-7]+ blob ([a-f0-9]{40})\t/.exec(entry)
      const lines = blob ? readBlob(git, blob[1]).toString('latin1').split(/\r?\n/) : []
      cache.set(path, new Set(lines))
    }
    return cache.get(path)
  }
}

function scanner(allowed, auditEntry, internal) {
  const findings = []
  function scan(path, value, published) {
    const lines = value.split(/\r?\n/)
    const rules = lines.map(line => matchingRules(line, internal))
    // Only the generic entropy hit can be a verified npm digest. Preserve
    // token, internal-data and assignment checks, including multiline pairs.
    for (const line of verifiedIntegrityLines(path, value)) rules[line].delete('long secret')
    const assignments = []
    // Preserve assignment checks when the separator or value is on a different line.
    for (const match of value.matchAll(ASSIGNMENT)) {
      const breaks = match[0].split('\n').length - 1
      if (!breaks || (match[1] && VARIABLE.test(match[1]))) continue
      const start = value.slice(0, match.index).split('\n').length - 1
      assignments.push([start, start + breaks])
    }
    if (!assignments.length && !rules.some(matches => matches.size)) return
    const baseLines = published?.()
    const unchanged = lines.map(line => baseLines?.has(Buffer.from(line).toString('latin1')) ?? false)
    for (const [index, matches] of rules.entries()) {
      if (unchanged[index]) matches.clear()
    }
    for (const [start, end] of assignments) {
      const index = unchanged.indexOf(false, start)
      if (index !== -1 && index <= end) rules[end].add('long secret')
    }
    for (const [index, matches] of rules.entries()) {
      if (!matches.size) continue
      const lineSha = createHash('sha256').update(lines[index]).digest('hex')
      for (const rule of matches) {
        if (allowed.has(JSON.stringify([path, rule, lineSha]))) {
          auditEntry.appliedAllowances++
        } else {
          findings.push({ path, line: index + 1, rule, lineSha })
        }
      }
    }
  }
  return { scan, findings }
}

function check(scanner, commits, blobs, published) {
  for (const { message, entries } of commits) {
    for (const entry of entries) {
      scanner.scan('path', entry.path)
      if (entry.type === 'blob' && entry.sha) {
        scanner.scan(entry.path, blobs[entry.sha].text, () => published(entry.path))
      }
    }
    scanner.scan('commit message', message)
  }
}

function snapshot(git, plan) {
  const blobs = {}
  for (const commit of plan) {
    const raw = git(['cat-file', 'commit', commit.sha], 'buffer')
    commit.message = decode(raw.subarray(raw.indexOf('\n\n') + 2), 'commit message')
    for (const { type, sha } of commit.entries) {
      if (type !== 'blob' || !sha || Object.hasOwn(blobs, sha)) continue
      const bytes = readBlob(git, sha)
      blobs[sha] = { text: decode(bytes, 'file content'), content: bytes.toString('base64') }
    }
  }
  return blobs
}

function readPrBody(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > PR_BODY_LIMIT) throw new Error('PR body must be a regular file of at most 20 KB')
    const bytes = Buffer.alloc(PR_BODY_LIMIT + 1)
    let size = 0
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null)
      if (!count) break
      size += count
    }
    if (size > PR_BODY_LIMIT) throw new Error('PR body must be at most 20 KB')
    return decode(bytes.subarray(0, size), 'PR body')
  } finally {
    closeSync(fd)
  }
}

function buildPlan(git, commits) {
  return commits.map(commit => {
    const { parent, sha } = commit
    const fields = git(['diff-tree', '-r', '--raw', '-z', '--no-abbrev', '--no-renames',
      '--no-commit-id', '--no-relative', '--ignore-submodules=none', '--root',
      ...(parent ? [parent] : []), sha, '--'], 'buffer')
    const entries = []
    let offset = 0
    while (offset < fields.length) {
      const headerEnd = fields.indexOf(0, offset)
      const pathEnd = fields.indexOf(0, headerEnd + 1)
      const [, oldMode, newMode, , object, status] = fields.toString('ascii', offset, headerEnd).split(/[: ]/)
      const pathBytes = fields.subarray(headerEnd + 1, pathEnd)
      const path = pathBytes.toString('utf8')
      if (!Buffer.from(path).equals(pathBytes)) throw new Error('Publication requires UTF-8 file paths')
      const mode = status === 'D' ? oldMode : newMode
      entries.push({ path, mode, type: mode === '160000' ? 'commit' : 'blob',
        sha: status === 'D' ? null : object })
      offset = pathEnd + 1
    }
    return {
      ...commit, entries, tree: git(['rev-parse', `${sha}^{tree}`]).trim(),
      parentTree: parent ? git(['rev-parse', `${parent}^{tree}`]).trim() : null,
    }
  })
}

function connectorChild({ required, calls, commits, branch, base, blobs, createBranch }) {
  // All connector access goes through this fixed child entry point and tool allowlist.
  const child = spawnSync('/usr/sbin/runuser', ['-u', required('JARVIS_GITHUB_CONNECTOR_USER'), '--', process.execPath,
    fileURLToPath(import.meta.url), '__connector'], {
    input: JSON.stringify({ repository_full_name: repository(), required, calls, commits, branch, base, blobs, createBranch }),
    encoding: 'utf8', maxBuffer: BUFFER,
  })
  const line = child.stdout?.split('\n').findLast(value => value.startsWith('JARVIS_GITHUB_RESULT '))
  if (!line) throw new Error('Connector worker failed to return a result')
  const result = JSON.parse(line.slice('JARVIS_GITHUB_RESULT '.length))
  if (child.status !== 0 || result.error) {
    const detail = result.detail && result.detail !== result.error ? ` (${result.detail})` : ''
    throw new Error((result.error ?? 'Connector worker failed') + detail)
  }
  return result.value
}

async function withConnector(required, use) {
  const repo = repository()
  const profileDir = configuredPath('JARVIS_GITHUB_PROFILE_DIR')
  const cwd = configuredPath('JARVIS_GITHUB_CONNECTOR_CWD')
  const path = required('JARVIS_GITHUB_CONNECTOR_PATH')
  const binary = configuredPath('JARVIS_GITHUB_CONNECTOR_BIN')
  const { acquireProfileLock } = await import('../hub/agents/profileLock.mjs')
  const { listConnectorTools, withConnectorRpc } = await import('../hub/agents/connectorRpc.mjs')
  const { waitForConnectorTools } = await import('../hub/agents/connectorReadiness.mjs')
  const env = {
    PATH: path,
    HOME: profileDir, CODEX_HOME: join(profileDir, 'home'), LANG: 'C.UTF-8',
  }
  const lock = acquireProfileLock(profileDir)
  if (!lock) throw new Error('Connector profile is busy. Try again.')
  try {
    return await withConnectorRpc({
      binary, env, cwd, lockFd: lock.fd,
    }, async (rpc, threadId) => {
      const { tools } = await waitForConnectorTools(
        observe => listConnectorTools(rpc, threadId, undefined, observe), () => {},
      )
      const selected = new Map(required.map(name => {
        if (!TOOLS.has(name)) throw new Error('Connector tool is outside the allowlist')
        const tool = tools.find(t => t.server === 'codex_apps' &&
          new RegExp(`(?:^|[._])github[._]+${name}$`).test(t.name))
        if (!tool) throw new Error(`GitHub connector tool unavailable: ${name}`)
        return [name, tool]
      }))
      return use(async (name, args) => {
        const tool = selected.get(name)
        if (!tool) throw new Error('Connector tool was not selected')
        let response
        try {
          response = await rpc('mcpServer/tool/call', {
            threadId, server: tool.server, tool: tool.name,
            arguments: { ...args, repository_full_name: repo },
          }, name === 'merge_pull_request' ? 120_000 : 60_000)
        } catch {
          throw new Error(`GitHub connector call failed: ${name}`)
        }
        if (!response || response.isError) throw new Error(`GitHub connector rejected ${name}`)
        if (response.structuredContent) return response.structuredContent
        for (const block of response.content ?? []) {
          if (block.type === 'text') {
            try { return JSON.parse(block.text) } catch {}
          }
        }
        throw new Error(`GitHub connector returned no data for ${name}`)
      })
    })
  } finally {
    lock.release()
  }
}

function validateConnectorJob(job) {
  const repo = repository()
  if (!Array.isArray(job.required) || job.required.some(name => !TOOLS.has(name)) ||
      (job.repository_full_name !== undefined && job.repository_full_name !== repo)) {
    throw new Error('Connector job is outside the allowlist')
  }
  if (job.commits && ['main', 'refs/heads/main'].includes(job.branch)) throw new Error('Connector cannot update main directly')
  for (const [name, args] of job.calls ?? []) {
    if (!job.required.includes(name) || !args ||
        (args.repository_full_name !== undefined && args.repository_full_name !== repo)) {
      throw new Error('Connector call is outside the allowlist')
    }
    if (name === 'update_ref' && (args.force !== false || ['main', 'refs/heads/main'].includes(args.branch_name))) {
      throw new Error('Connector cannot force an update or update main directly')
    }
    if (name === 'update_pull_request' &&
        (Object.keys(args).some(key => !['pr_number', 'title', 'body'].includes(key)) ||
         !Number.isSafeInteger(args.pr_number) || args.pr_number < 1 ||
         typeof args.title !== 'string' || !args.title.trim() || typeof args.body !== 'string')) {
      throw new Error('Connector PR update requires a PR number, title and body only')
    }
  }
}

async function performConnector(job, call, api) {
  validateConnectorJob(job)
  if (!job.commits) {
    const results = []
    for (const [name, args] of job.calls) results.push(await call(name, args))
    return results
  }
  const { commits, blobs, branch, base, createBranch } = job
  for (const [sha, content] of Object.entries(blobs)) {
    const blob = await call('create_blob', { content, encoding: 'base64' })
    if ((blob.sha ?? blob.blob?.sha) !== sha) throw new Error('Published blob hash mismatch')
  }
  let parent = base
  for (const commit of commits) {
    const result = commit.entries.length
      ? await call('create_tree', { base_tree_sha: commit.parentTree, tree_elements: commit.entries })
      : { sha: commit.parentTree }
    if ((result.sha ?? result.tree?.sha) !== commit.tree) throw new Error('Published tree hash mismatch')
    const created = await call('create_commit', {
      message: commit.message, tree_sha: commit.tree, parent_sha: parent,
    })
    const sha = created.sha ?? created.commit?.sha
    if (!SHA.test(sha)) throw new Error('GitHub returned an invalid commit hash')
    const remote = await api(`/git/commits/${sha}`)
    if (remote.tree?.sha !== commit.tree || remote.parents?.length !== 1 || remote.parents[0].sha !== parent) {
      throw new Error('Published commit tree or parent mismatch')
    }
    parent = sha
  }
  if (createBranch) {
    if (await remoteBranch(api, branch) || branchTip(await remoteBranch(api, 'main')).head !== base) {
      throw new Error('GitHub branch state changed during publication')
    }
    await call('create_branch', { branch_name: branch, sha: base })
  }
  if (branchTip(await remoteBranch(api, branch)).head !== base) {
    throw new Error('GitHub branch head changed during publication')
  }
  if (parent !== base) await call('update_ref', { branch_name: branch, sha: parent, force: false })
  return parent
}

function audit(entry) {
  appendFileSync(configuredPath('JARVIS_GITHUB_AUDIT_FILE'), JSON.stringify({
    time: new Date().toISOString(), ...entry,
  }) + '\n', { mode: 0o600 })
}

export { performConnector }

async function claimRepo(repo) {
  const { claim } = await import(process.env.JARVIS_LOCK_MODULE ?? './jarvis-lock.mjs')
  await claim(repo)
}

export async function run(argv, { api = github, connector = connectorChild, log = audit, allowFs = ALLOW_FS,
  claim = claimRepo, output = value => console.log(JSON.stringify(value, null, 2)) } = {}) {
  const entry = { command: Object.hasOwn(OPTIONS, argv[0]) ? argv[0] : 'invalid', branch: null, sha: null }
  if (['check', 'publish', 'merge'].includes(entry.command)) entry.appliedAllowances = 0
  log({ ...entry, result: 'started' })
  try {
    await execute(parseArgs(argv), { api, connector, output, entry, allowFs, claim })
    log({ ...entry, result: 'ok' })
  } catch (error) {
    log({ ...entry, result: 'failed' })
    throw error
  }
}

async function execute(options, { api, connector, output, entry, allowFs, claim }) {
  const { command, branch, approve } = options
  if (options.update) entry.update = true
  const repo = repository()
  const internal = internalRules()
  const worktree = options.repo ?? (command === 'status' ? process.cwd() : configuredPath('JARVIS_GITHUB_WORKTREE'))
  const git = gitRunner(worktree)
  const report = (findings, context = {}) => {
    output({ ...context, findings })
    if (findings.length) throw new Error('Check detected internal information or conflict markers')
  }
  if (command === 'pr' && approve && !options.update) throw new Error('pr --approve requires --update')
  if (command === 'publish' || command === 'merge' || options.update) {
    const approvalTarget = options.update ? 'GitHub branch tip' : command === 'publish' ? 'local HEAD' : 'PR head'
    if (!approve) throw new Error(`Owner approval required: pass --approve with the full ${approvalTarget} SHA`)
    if (!SHA.test(approve)) throw new Error('--approve must be a full 40-character SHA')
  }

  if (['publish', 'pr', 'merge'].includes(command)) await claim(worktree)

  if (command === 'status') {
    const [main, branches, pulls] = await Promise.all([
      remoteBranch(api, 'main'), pages(api, '/branches'), pages(api, '/pulls?state=all'),
    ])
    const tip = branchTip(main)
    entry.branch = 'main'
    entry.sha = tip.head
    const prs = []
    for (const { number } of pulls) prs.push(prSummary(await api(`/pulls/${number}`)))
    output({ main: tip, branches: branches.map(b => ({ branch: b.name, head: b.commit.sha })), prs })
    return
  }

  if (command === 'merge') {
    if (!/^[1-9]\d*$/.test(options.pr ?? '') || !Number.isSafeInteger(Number(options.pr))) {
      throw new Error('merge requires --pr with a positive PR number')
    }
    const number = Number(options.pr)
    const pr = await api(`/pulls/${number}`)
    entry.sha = pr.head.sha
    if (pr.head.sha !== approve) throw new Error('--approve must match the current PR head SHA')
    if (pr.state !== 'open' || pr.merged || pr.base.ref !== 'main' || pr.base.repo?.full_name !== repo) {
      throw new Error('Merge requires an open PR targeting this repository’s main branch')
    }
    if (pr.head.repo?.full_name !== repo) throw new Error('Merge requires a PR head from this repository')
    if (git(['rev-parse', '--verify', 'HEAD^{commit}']).trim() !== approve) {
      throw new Error('--approve must match the full local HEAD SHA')
    }
    if (pr.mergeable === false) throw new Error('GitHub reports that the PR is not mergeable')
    const base = branchTip(await remoteBranch(api, 'main'))
    const plan = buildPlan(git, history(git, base.head, approve, 'check'))
    const scan = scanner(readAllowlist(allowFs), entry, internal)
    scan.scan('branch', pr.head.ref)
    check(scan, plan, snapshot(git, plan), publishedLines(git, base))
    if (scan.findings.length) report(scan.findings, { head: approve })
    entry.branch = pr.head.ref
    const [merged] = await connector({ required: ['merge_pull_request'], calls: [
      ['merge_pull_request', { pr_number: number, merge_method: 'merge', expected_head_sha: approve }],
    ] })
    if (merged.merged !== true || !SHA.test(merged.sha)) throw new Error('Connector did not confirm the PR merge')
    const landed = await api(`/git/commits/${merged.sha}`)
    const main = branchTip(await remoteBranch(api, 'main'))
    if (main.tree !== landed.tree?.sha || main.head !== merged.sha) {
      throw new Error('PR merged, but verification of main against the merge commit failed')
    }
    output({ number, merged: true, ...main })
    return
  }

  if (!branch && command !== 'check') throw new Error(`${command} requires --branch`)
  const target = branch ?? 'main'
  if (branch && !/^(?!-)[^\s]+$/.test(branch)) throw new Error('Invalid branch name')
  const scan = ['check', 'publish', 'pr'].includes(command)
    ? scanner(command === 'pr' ? new Set() : readAllowlist(allowFs), entry, internal) : null
  scan?.scan('branch', target)
  if (scan?.findings.length) report(scan.findings)
  entry.branch = target
  if (target === 'main' && (command === 'publish' || command === 'pr')) {
    throw new Error(`${command} directly from the main branch is forbidden`)
  }

  if (command === 'pr') {
    if (!options.title?.trim() || !options['body-file']) throw new Error('pr requires --title and --body-file')
    const body = readPrBody(options['body-file'])
    if (options.update) {
      scan.scan('PR title', options.title)
      scan.scan('PR body', body)
      if (scan.findings.length) report(scan.findings)
    } else if ([options.title, body].some(value => matchingRules(value, internal).size)) {
      throw new Error('Check detected internal information or conflict markers')
    }
    git(['check-ref-format', `refs/heads/${branch}`])
    if (options.update) {
      const query = new URLSearchParams({ state: 'open', head: `${repo.split('/')[0]}:${branch}` })
      const pulls = await pages(api, `/pulls?${query}`)
      const matches = pulls.filter(pr => pr.state === 'open' && !pr.merged &&
        pr.head?.ref === branch && pr.head.repo?.full_name === repo)
      if (matches.length !== 1) throw new Error('PR update requires exactly one open PR from this repository and branch')
      const [pr] = matches
      if (!Number.isSafeInteger(pr.number) || pr.number < 1) throw new Error('Invalid GitHub PR number')
      const current = branchTip(await remoteBranch(api, branch))
      entry.sha = current.head
      if (approve !== current.head || approve !== pr.head.sha) {
        throw new Error('--approve must match the current GitHub branch tip and PR head SHA')
      }
      const [updated] = await connector({ required: ['update_pull_request'], calls: [
        ['update_pull_request', { pr_number: pr.number, title: options.title, body }],
      ] })
      if (updated?.number !== pr.number) throw new Error('Connector did not confirm PR update')
      output({ number: pr.number, url: updated.html_url, branch, head: current.head })
      return
    }
    const current = branchTip(await remoteBranch(api, branch))
    entry.sha = current.head
    const query = new URLSearchParams({ state: 'open', head: `${repo.split('/')[0]}:${branch}`, base: 'main' })
    const [existing] = await api(`/pulls?${query}`)
    if (existing) {
      output(prSummary(existing))
      return
    }
    const [created] = await connector({ required: ['create_pull_request'], calls: [
      ['create_pull_request', { title: options.title, body, head: branch, base: 'main' }],
    ] })
    if (!Number.isSafeInteger(created.number) || created.number < 1) {
      throw new Error('Connector did not confirm PR creation')
    }
    output({ number: created.number, url: created.html_url, branch, head: current.head })
    return
  }

  // Validate a literal branch without expanding checkout shortcuts.
  if (branch) git(['check-ref-format', `refs/heads/${branch}`])
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim()
  entry.sha = head
  if (command === 'publish' && approve !== head) throw new Error('--approve must match the full local HEAD SHA')
  const remote = await remoteBranch(api, target)
  if (command === 'compare' && !remote) throw new Error('Remote branch does not exist')
  const base = branchTip(remote ?? await remoteBranch(api, 'main'))
  const tree = git(['rev-parse', `${head}^{tree}`]).trim()

  if (command === 'compare') {
    // GitHub makes its own commit object on publication, so the remote tip is usually not in the local copy yet.
    try {
      git(['cat-file', '-e', `${base.head}^{commit}`])
    } catch {
      git(['fetch', '--quiet', remoteUrl(repo), base.head])
    }
    const counts = git(['rev-list', '--left-right', '--count', `${base.head}...${head}`]).trim().split(/\s+/).map(Number)
    output({ branch, local: { head, tree }, remote: base, behind: counts[0], ahead: counts[1],
      commitsMatch: head === base.head, treesMatch: tree === base.tree })
    return
  }

  const commits = history(git, base.head, head, command)
  const plan = buildPlan(git, commits)
  const blobs = command === 'plan' ? null : snapshot(git, plan)
  if (command !== 'plan') {
    const main = target === 'main' || !remote ? base : branchTip(await remoteBranch(api, 'main'))
    check(scan, plan, blobs, publishedLines(git, main))
    if (scan.findings.length || command === 'check') report(scan.findings, { branch: target, head })
    if (command === 'check') return
  }

  if (command === 'plan') {
    output({ branch, base: base.head, head, createBranch: !remote, commits: plan.map(commit => ({
      sha: commit.sha, tree: commit.tree, files: commit.entries,
    })) })
    return
  }

  if ((plan[0]?.parentTree ?? tree) !== base.tree) {
    throw new Error('GitHub base tree differs from the local base tree')
  }
  const required = ['create_blob', 'create_tree', 'create_commit', 'update_ref']
  if (!remote) required.push('create_branch')
  const published = plan.length || !remote
    ? await connector({ required, commits: plan, branch, base: base.head,
      blobs: Object.fromEntries(Object.entries(blobs).map(([sha, blob]) => [sha, blob.content])), createBranch: !remote })
    : base.head
  const verified = branchTip(await remoteBranch(api, branch))
  if (verified.head !== published || verified.tree !== tree) {
    throw new Error('Publication verification failed: remote head or tree differs from the publication result')
  }
  output({ branch, localHead: head, ...verified })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '__connector') {
    try {
      if (process.getuid() === 0 || userInfo().username !== required('JARVIS_GITHUB_CONNECTOR_USER')) throw new Error('Invalid connector worker user')
      const job = JSON.parse(readFileSync(0, 'utf8'))
      validateConnectorJob(job)
      const value = await withConnector(job.required, call => performConnector(job, call, github))
      console.log('JARVIS_GITHUB_RESULT ' + JSON.stringify({ value }))
    } catch (error) {
      const message = /^(?:GitHub |Connector |Published )/.test(error.message)
        ? error.message : 'Connector worker failed'
      // the reason, without anything long enough to be a credential, so a live failure can be understood
      const detail = String(error.message).replace(/[A-Za-z0-9_+/=-]{32,}/g, '…').slice(0, 300)
      console.log('JARVIS_GITHUB_RESULT ' + JSON.stringify({ error: message, detail }))
      process.exitCode = 1
    }
  } else {
    try {
      await run(process.argv.slice(2))
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
  }
}
