// Shared by bridge and hub. The host supplies its Dot visibility and redaction policies.
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto'
import { closeSync, lstatSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, statSync, constants, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function canonicalJSON(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJSON).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJSON(value[key])).join(',') + '}'
  }
  if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) throw new Error('invalid JSON value')
  return JSON.stringify(value)
}

export const fingerprint = (value) => createHash('sha256').update(canonicalJSON(value)).digest('hex')
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const positive = (n) => Number.isSafeInteger(n) && n > 0
const name = (value) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)

export function ruleFields({ id, version, project, audience, priority, text, enforcement }) {
  if (!['all', 'claude', 'codex', 'gpt', 'qwen', 'dot', 'chatgpt', 'antigravity', 'coordinator'].includes(audience)) {
    throw new Error('invalid rule audience: expected all or a known executor id')
  }
  if (!positive(id) || !positive(version) || !positive(priority) || !name(project) ||
      !['partial', 'instruction'].includes(enforcement) || typeof text !== 'string' || !text.trim() ||
      text.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error('invalid rule')
  return { id, version, project, audience, priority, text, enforcement }
}

export function validateManifest(manifest, environment) {
  const { format, seq, previous, history, createdAt, rules } = manifest
  if (format !== 1 || !name(environment) || manifest.environment !== environment || !positive(seq) ||
      !Array.isArray(history) || history.length !== seq - 1 || history.some((h) => !hash(h)) ||
      new Set(history).size !== history.length || previous !== (history.at(-1) ?? null) ||
      typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) || !Array.isArray(rules)) {
    throw new Error('invalid manifest metadata or environment')
  }
  const ids = new Set()
  for (const rule of rules) {
    const fields = ruleFields(rule)
    if (fingerprint(fields) !== rule.sha256 || Object.keys(rule).length !== Object.keys(fields).length + 1 ||
        ids.has(rule.id)) throw new Error('invalid rule hash or duplicate id')
    ids.add(rule.id)
  }
  return manifest
}

const byPriority = (a, b) => a.priority - b.priority || a.id - b.id

export function buildManifest({ environment, active, prior = null, now = new Date() }) {
  if (prior) validateManifest(prior, environment)
  const previous = prior ? fingerprint(prior) : null
  return rebuildManifest({
    format: 1, environment, seq: (prior?.seq ?? 0) + 1, previous,
    history: prior ? [...prior.history, previous] : [], createdAt: now.toISOString(),
  }, active)
}

export function rebuildManifest({ format, environment, seq, previous, history, createdAt }, active) {
  return validateManifest({ format, environment, seq, previous, history, createdAt,
    rules: active.map((row) => ({ ...ruleFields(row), sha256: row.sha256 })).sort(byPriority),
  }, environment)
}

export function signManifest(manifest, pem) {
  validateManifest(manifest, manifest.environment)
  const key = createPrivateKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Ed25519 private key required')
  return { manifest, signature: sign(null, Buffer.from(canonicalJSON(manifest)), key).toString('base64') }
}

export function verifyManifest({ manifest, signature }, pem, environment) {
  validateManifest(manifest, environment)
  const blocks = pem.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? []
  if (blocks.length < 1 || blocks.length > 2 || pem.replaceAll(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g, '').trim()) {
    throw new Error('expected one or two PEM public keys')
  }
  const keys = blocks.map((block) => createPublicKey(block))
  if (keys.some((key) => key.asymmetricKeyType !== 'ed25519')) throw new Error('Ed25519 public key required')
  if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      !keys.some((key) => verify(null, Buffer.from(canonicalJSON(manifest)), key, Buffer.from(signature, 'base64')))) {
    throw new Error('invalid manifest signature')
  }
  return { manifest, seq: manifest.seq, fingerprint: fingerprint(manifest) }
}

export function readFloor(file) {
  if (!file) return undefined
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (err) {
    if (err.code === 'ENOENT') return undefined
    throw err
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022)) throw new Error('insecure manifest floor')
    const { seq, hash: fingerprint } = JSON.parse(readFileSync(fd, 'utf8'))
    if (!positive(seq) || !hash(fingerprint)) throw new Error('invalid manifest floor')
    return { seq, fingerprint }
  } finally {
    closeSync(fd)
  }
}

export function atomicWrite(file, data, mode = 0o600) {
  const temp = file + '.' + randomUUID()
  try {
    const fd = openSync(temp, 'wx', mode)
    try {
      fchmodSync(fd, mode)
      writeFileSync(fd, data)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, file)
    const dir = openSync(dirname(file), 'r')
    try {
      fsyncSync(dir)
    } finally {
      closeSync(dir)
    }
  } finally {
    try { unlinkSync(temp) } catch (err) { if (err.code !== 'ENOENT') throw err }
  }
}

export function checkHistory(verified, state) {
  const { manifest, seq, fingerprint: current } = verified
  if (!state || state.environment !== manifest.environment || !positive(state.seq) || !hash(state.fingerprint)) {
    throw new Error('invalid manifest state')
  }
  if (seq < state.seq || (seq === state.seq && current !== state.fingerprint) ||
      (seq > state.seq && manifest.history[state.seq - 1] !== state.fingerprint)) {
    throw new Error('manifest rollback or broken release history')
  }
}

export function acceptManifest(verified, file, { floorFile, required = false } = {}) {
  const lock = file + '.lock'
  takeLock(lock)
  try {
    const floor = readFloor(floorFile)
    if (required && floorFile && !floor) throw new Error('floor missing')
    let state
    try {
      state = JSON.parse(readFileSync(file, 'utf8'))
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    if (floor) checkHistory(verified, { ...floor, environment: verified.manifest.environment })
    if (state !== undefined) checkHistory(verified, state)
    else if (!floor && required && verified.seq !== 1) throw new Error('missing manifest state and floor for later release')
    if (state === undefined && !floor && required) {
      const rotated = readdirSync(dirname(file)).filter(name => /^job-transitions\.\d+\.jsonl$/.test(name))
      for (const name of ['rule-deliveries.jsonl', 'job-transitions.jsonl', ...rotated]) {
        try {
          lstatSync(join(dirname(file), name))
        } catch (error) {
          if (error.code === 'ENOENT') continue
          throw error
        }
        throw new Error('missing manifest state and floor with existing ' + name)
      }
    }
    if (state?.seq !== verified.seq) {
      atomicWrite(file, canonicalJSON({ environment: verified.manifest.environment, seq: verified.seq, fingerprint: verified.fingerprint }) + '\n')
    }
    return verified
  } finally {
    releaseLock(lock)
  }
}

// The lock is a directory holding the owner's pid. A hub killed while holding it (kill -9, power loss) used to leave the rules
// unavailable for good (every later start: EEXIST). A lock is taken over ONLY when its owner process is gone (or never wrote its pid
// and the directory is a few seconds old). A live owner always blocks: two hubs never accept a manifest at once. The takeover is a
// rename of the exact directory that was judged stale, followed by an identity check, so a contender can never remove a lock that
// another contender created after the judgement.
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }
function staleIdentity(lock) {
  let stat
  try { stat = lstatSync(lock) } catch { return null }
  if (!stat.isDirectory()) return null // a symlink or a file in the lock's place is never "cleaned up": the start fails and the owner looks
  let pid
  try { pid = Number(readFileSync(join(lock, 'pid'), 'utf8')) } catch (error) {
    // an empty directory (left by an older version between mkdir and the pid write) is stale after a few seconds; any other read error blocks
    return error.code === 'ENOENT' && Date.now() - stat.mtimeMs > 5000 ? stat.ino : null
  }
  return !Number.isSafeInteger(pid) || pid <= 0 || (pid !== process.pid && !alive(pid)) ? stat.ino : null
}
function takeLock(lock) {
  for (let attempt = 0; ; attempt++) {
    // The lock appears already holding its pid: a directory with the pid file is built aside and renamed into place in one step
    // (rename onto an existing non-empty directory fails), so there is no moment where a live owner's lock has no pid.
    const prepared = `${lock}.new.${randomUUID()}`
    mkdirSync(prepared, { mode: 0o700 })
    try {
      writeFileSync(join(prepared, 'pid'), String(process.pid), { mode: 0o600 })
      let occupied = true
      try { lstatSync(lock) } catch (error) { if (error.code === 'ENOENT') occupied = false; else throw error }
      if (occupied) throw Object.assign(new Error('EEXIST: rules lock exists'), { code: 'EEXIST' }) // rename would replace an EMPTY directory: look first
      renameSync(prepared, lock)
      return
    } catch (error) {
      try { unlinkSync(join(prepared, 'pid')) } catch {}
      try { rmdirSync(prepared) } catch {}
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || attempt > 0) throw error
      const ino = staleIdentity(lock)
      if (ino === null) throw Object.assign(new Error('EEXIST: rules lock is held'), { code: 'EEXIST' })
      const moved = `${lock}.stale.${randomUUID()}`
      try { renameSync(lock, moved) } catch { throw Object.assign(new Error('EEXIST: rules lock is held'), { code: 'EEXIST' }) }
      let same = false
      try { same = lstatSync(moved).ino === ino } catch {}
      if (!same) { // we moved somebody else's fresh lock: put it back and stay blocked
        try { renameSync(moved, lock) } catch {}
        throw Object.assign(new Error('EEXIST: rules lock is held'), { code: 'EEXIST' })
      }
      try { unlinkSync(join(moved, 'pid')) } catch {}
      try { rmdirSync(moved) } catch {}
    }
  }
}
function releaseLock(lock) {
  try { unlinkSync(join(lock, 'pid')) } catch (error) { if (error.code !== 'ENOENT') throw error }
  rmdirSync(lock)
}

const internal = Object.freeze(['jarvis', 'tech', 'helpers', 'yug-transfer'])
const external = Object.freeze(['tech', 'helpers', 'yug-transfer'])
export const RULE_READ_PROJECTS = Object.freeze({
  codex: internal, qwen: internal, gpt: internal, dot: external, chatgpt: external, claude: internal,
  // 5.8: the bridge is the owner's voice channel. It owns plans/graphs it creates (voice goal -> plan -> approve -> control),
  // which needs the same project reading as the owner's own client. It is never an executor; no rule is delivered to it.
  bridge: internal,
})

export function applicable(manifest, executor, project, { canRead, dotVisible, redactDotRecord } = {}) {
  const rules = []
  const withheld = []
  const isExternal = executor === 'dot' || executor === 'chatgpt'
  const candidates = manifest.rules.filter((rule) =>
    (rule.audience === 'all' || rule.audience === executor || (executor === 'claude' && rule.audience === 'coordinator')) &&
    (rule.project === 'helpers' ||
      (rule.project === project && Object.hasOwn(RULE_READ_PROJECTS, executor) && RULE_READ_PROJECTS[executor].includes(rule.project) &&
        (!canRead || canRead(executor, rule.project)))))
  for (const rule of candidates.sort(byPriority)) {
    if (!isExternal) rules.push(rule)
    else if (dotVisible?.(rule) && redactDotRecord) rules.push({ ...rule, text: redactDotRecord(rule.text) })
    else withheld.push(rule)
  }
  return { rules, withheld }
}

export function installedManifest(env = process.env) {
  return verifyManifest(JSON.parse(readFileSync(env.JARVIS_RULES_FILE, 'utf8')),
    readFileSync(env.JARVIS_RULES_PUBKEY, 'utf8'), env.JARVIS_RULES_ENV ?? 'jarvis')
}

export function loadRules(env = process.env) {
  const mode = env.JARVIS_RULES_MODE ?? 'required'
  if (mode === 'off') return { mode }
  if (mode !== 'required') throw new Error('JARVIS_RULES_MODE must be required or off')
  const { JARVIS_RULES_FILE: file, JARVIS_RULES_PUBKEY: pub, JARVIS_RULES_STATE: state } = env
  if (!file || !pub || !state) throw new Error('configure JARVIS_RULES_FILE, JARVIS_RULES_PUBKEY and JARVIS_RULES_STATE')
  return { mode, ...acceptManifest(installedManifest(env), state, { floorFile: env.JARVIS_RULES_FLOOR, required: true }) }
}
