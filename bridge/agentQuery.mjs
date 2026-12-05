/**
 * Which `query()` the bridge hands its agent sessions to.
 *
 * Always the Claude Agent SDK's, except in one case: an integration test of
 * the bridge that must not reach a model, pay for a turn or read anybody's
 * data. That test sets JARVIS_TEST_AGENT=fake, and then gets the scripted
 * agent in tests/support/fakeAgent.mjs — a fixed file, never a path from the
 * environment — but only if every one of these holds:
 *
 *   NODE_ENV=test
 *   JARVIS_TEST_ROOT   an existing directory strictly inside the OS user's own
 *                      temp directory — found from the account's profile
 *                      (os.userInfo), never from TEMP, TMP or USERPROFILE,
 *                      which the environment can point anywhere — and not
 *                      holding that user's real home directory
 *   the home directory (USERPROFILE / HOME), APPDATA, LOCALAPPDATA,
 *   JARVIS_KB_DIR, CLAUDE_CONFIG_DIR and JARVIS_CLAUDE_BACKUP_DIR
 *                      all absolute, free of "..", and inside it once every
 *                      link and junction on the way is followed (the knowledge
 *                      directory must be given)
 *   JARVIS_BRIDGE_PORT given, and not 8787 (the working bridge's)
 *   JARVIS_BRIDGE_HOST unset or 127.0.0.1
 *   JARVIS_FALLBACK    unset (it would call the paid API)
 *   JARVIS_ALLOW_WRITES, JARVIS_CALENDAR_WRITES, JARVIS_PC_ROOTS and
 *   JARVIS_FILE_ROOTS  unset (they widen what the bridge may touch)
 *
 * Any of them missing, or any other value of the flag, and the bridge does not
 * start at all: it never quietly falls back to the real model from a test, and
 * a stray flag on a working machine stops the bridge instead of faking its
 * answers. Without the flag nothing here changes anything — the SDK's own
 * `query` is returned as it was given.
 *
 * Under the scripted agent the bridge also narrows itself (server.mjs): only
 * the display and interface tools exist and may be used (testModeAllowsTool),
 * no file, shell, computer, browser, camera, music or calendar tool is built,
 * and the /file route serves from the test root alone (testFileRoots).
 *
 * Known limits: paths are compared after realpath, with case folded on
 * Windows; 8.3 short names are expanded only for parts that exist. A link
 * created inside the root after the bridge has started is not seen by these
 * start-up checks — the tool and file gates above are what hold then.
 */
import { realpathSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

export const TEST_AGENT_FLAG = 'JARVIS_TEST_AGENT'
export const TEST_AGENT_VALUE = 'fake'
/** The working bridge's port: a test never binds it. */
export const PRODUCTION_PORT = 8787
/** The scripted agent. Fixed, so the flag can never load anything else. */
export const TEST_AGENT_MODULE = new URL('../tests/support/fakeAgent.mjs', import.meta.url)
/** Settings that widen what the bridge may touch: never with the scripted agent. */
export const TEST_FORBIDDEN_ENV = ['JARVIS_FALLBACK', 'JARVIS_ALLOW_WRITES', 'JARVIS_CALENDAR_WRITES', 'JARVIS_PC_ROOTS', 'JARVIS_FILE_ROOTS']
/** The only MCP servers that exist under the scripted agent: they draw on the page and touch nothing else. */
export const TEST_SERVERS = ['jarvis', 'jarvis_ui', 'jarvis_memory']

/**
 * Where a path really is: the nearest part of it that exists, resolved through
 * every link and junction, with the rest appended. So a link inside the root
 * that points elsewhere is followed even when the file below it is not there yet.
 */
export function real(p) {
  let head = resolve(p)
  const rest = []
  for (;;) {
    try {
      return join(realpathSync.native(head), ...rest.reverse())
    } catch {
      const up = dirname(head)
      if (up === head) return resolve(p)
      rest.push(head.slice(up.length).replace(/^[\\/]+/, ''))
      head = up
    }
  }
}
const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
/** Is `p` the directory `root` or inside it, where both really are? */
export function inside(root, p) {
  const rel = relative(norm(real(root)), norm(real(p)))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}
/** Strictly inside: not the directory itself. */
const below = (root, p) => inside(root, p) && relative(norm(real(root)), norm(real(p))) !== ''
/** A path given as absolute, with no ".." step that a link could turn somewhere else. */
const plain = (p) => isAbsolute(p) && !p.split(/[\\/]+/).includes('..')

/** The OS user's real home, from the account itself — not from USERPROFILE or HOME. Null if unknown. */
export function realHome() {
  try {
    const h = userInfo().homedir
    return h && isAbsolute(h) ? h : null
  } catch {
    return null
  }
}

/** Where that user's temporary files really go, by platform; TEMP and TMP are not asked. */
export function trustedTemps(home = realHome(), platform = process.platform) {
  if (platform === 'win32') return home ? [join(home, 'AppData', 'Local', 'Temp')] : []
  if (platform === 'darwin') return ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
  return ['/tmp', '/var/tmp']
}

/**
 * Why the scripted agent may not run under this environment, or null when it
 * may. `home` (the environment's), `userHome` (the account's real one) and
 * `temps` are passed in by the tests; the bridge uses the real ones.
 */
export function testAgentRefusal(env, { home = homedir(), userHome = realHome(), temps = trustedTemps(userHome) } = {}) {
  const flag = env[TEST_AGENT_FLAG]
  if (flag !== TEST_AGENT_VALUE) return `unknown value "${String(flag).slice(0, 20)}" (only "${TEST_AGENT_VALUE}")`
  if (env.NODE_ENV !== 'test') return 'NODE_ENV is not "test"'
  const root = env.JARVIS_TEST_ROOT?.trim()
  if (!root || !plain(root)) return 'JARVIS_TEST_ROOT is not an absolute path without ".."'
  try {
    if (!statSync(root).isDirectory()) return 'JARVIS_TEST_ROOT is not a directory'
  } catch {
    return 'JARVIS_TEST_ROOT does not exist'
  }
  if (!userHome) return "the OS user's own home directory cannot be found, so the test root cannot be checked against it"
  if (inside(root, userHome)) return "JARVIS_TEST_ROOT holds the OS user's real home directory"
  if (!temps.some((t) => below(t, root))) return "JARVIS_TEST_ROOT is not inside the OS user's own temp directory"
  if (!env.JARVIS_KB_DIR?.trim()) return 'JARVIS_KB_DIR is not set'
  const paths = {
    home,
    APPDATA: env.APPDATA,
    LOCALAPPDATA: env.LOCALAPPDATA,
    JARVIS_KB_DIR: env.JARVIS_KB_DIR,
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
    JARVIS_CLAUDE_BACKUP_DIR: env.JARVIS_CLAUDE_BACKUP_DIR,
  }
  for (const [name, p] of Object.entries(paths)) {
    if (!p?.trim()) continue
    if (!plain(p.trim())) return `${name} is not an absolute path without ".."`
    if (!inside(root, p.trim())) return `${name} is outside JARVIS_TEST_ROOT`
  }
  const port = Number(env.JARVIS_BRIDGE_PORT)
  if (!env.JARVIS_BRIDGE_PORT || !Number.isInteger(port) || port < 1024 || port > 65535) return 'JARVIS_BRIDGE_PORT is not a port number'
  if (port === PRODUCTION_PORT) return `JARVIS_BRIDGE_PORT is the working bridge's port ${PRODUCTION_PORT}`
  if (env.JARVIS_BRIDGE_HOST && env.JARVIS_BRIDGE_HOST !== '127.0.0.1') return 'JARVIS_BRIDGE_HOST is not 127.0.0.1'
  for (const name of TEST_FORBIDDEN_ENV) if (env[name]) return `${name} is set`
  return null
}

/**
 * Under the scripted agent, may this tool be used? Only the display and the
 * interface controls; every built-in (files, shell, web, subagents) and every
 * other server is refused, whatever its name says.
 */
export function testModeAllowsTool(name) {
  const m = /^mcp__([A-Za-z0-9_-]+?)__([A-Za-z0-9_-]+)$/.exec(String(name ?? ''))
  return Boolean(m) && TEST_SERVERS.includes(m[1])
}

/** The /file route's roots under the scripted agent: the test root, and nothing else. */
export function testFileRoots(env) {
  return [real(env.JARVIS_TEST_ROOT)]
}

/**
 * Is `realPath` (already resolved through links) inside one of `roots`, and
 * not a root itself? The /file route's rule.
 */
export function pathWithin(roots, realPath) {
  return roots.some((root) => {
    const rel = relative(root, realPath)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })
}

/**
 * The `query` to use. `sdk` is the Agent SDK's own; returned untouched unless
 * the flag is set. With the flag, the scripted agent or an error.
 * @returns {Promise<{ query: Function, test: boolean }>}
 */
export async function chooseQuery(env, sdk, { home, userHome, temps, load = (url) => import(url) } = {}) {
  const flag = env[TEST_AGENT_FLAG]
  if (flag === undefined || flag === '') return { query: sdk, test: false }
  const why = testAgentRefusal(env, { home, userHome, temps })
  if (why) throw new Error(`${TEST_AGENT_FLAG} is set but refused: ${why}. The bridge does not start.`)
  const mod = await load(TEST_AGENT_MODULE.href)
  if (typeof mod?.query !== 'function') throw new Error(`${TEST_AGENT_FLAG}: the scripted agent has no query()`)
  return { query: mod.query, test: true }
}
