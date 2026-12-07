/** Run only on the owner's browser computer, with Node.js 24 and a copy of bridge/siwcAuth.mjs. */
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { open, mkdir, lstat, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { assertSiwcPlanScope, createSiwcAuthorizationFlow } from '../bridge/siwcAuth.mjs'

const execFileAsync = promisify(execFile)
const hostId = process.argv[2]
if (!/^urn:(uuid:[0-9a-f-]{36}|ietf:params:oauth:jwk-thumbprint:.+|did:key:.+)$/i.test(hostId ?? '')) {
  console.error('Usage: node scripts/siwcLocalAuth.mjs <VPS-host-id>')
  process.exit(2)
}
if (process.platform !== 'win32') {
  console.error('This helper is for the owner’s Windows browser computer; OAuth was not started.')
  process.exit(2)
}

const directory = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'JARVIS-SIWC')
const credentialPath = join(directory, 'siwc-credentials.json')
const callbackPort = 1455
let flow
let tempPath

async function secureDirectory() {
  await mkdir(directory, { recursive: true })
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== resolve(directory)) throw new Error('Credential directory is not a plain local directory.')
  const { stdout: account } = await execFileAsync('whoami.exe', [], { windowsHide: true })
  await execFileAsync('icacls.exe', [directory, '/inheritance:r', '/grant:r', `${account.trim()}:(OI)(CI)F`, 'SYSTEM:(OI)(CI)F'], { windowsHide: true, stdio: 'ignore' })
}

const credentialStore = {
  async write(credentials) {
    assertSiwcPlanScope(credentials.scopes)
    try { await lstat(credentialPath); throw new Error('A local SIWC credential file already exists; refusing to overwrite it.') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    tempPath = join(directory, `.siwc-${randomBytes(12).toString('hex')}.tmp`)
    const file = await open(tempPath, 'wx', 0o600)
    try { await file.writeFile(`${JSON.stringify(credentials)}\n`, 'utf8'); await file.sync() }
    finally { await file.close() }
    await execFileAsync('icacls.exe', [tempPath, '/inheritance:r', '/grant:r', `${(await execFileAsync('whoami.exe', [], { windowsHide: true })).stdout.trim()}:F`, 'SYSTEM:F'], { windowsHide: true, stdio: 'ignore' })
    await rename(tempPath, credentialPath)
    tempPath = undefined
  },
}

try {
  await secureDirectory()
  flow = await createSiwcAuthorizationFlow({
    hostIdStore: { get: async () => hostId },
    credentialStore,
    port: callbackPort,
    callbackTimeoutMs: 5 * 60_000,
  })
  const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', flow.authorizationUrl], { detached: true, stdio: 'ignore', windowsHide: true })
  browser.unref()
  console.log('ChatGPT sign-in opened in the default browser. Waiting for the loopback callback…')
  const result = await flow.complete()
  console.log(`SIWC credentials saved locally with the required plan scope (${result.scopes.includes('chatgpt.tokens.use.direct') ? 'verified' : 'missing'}).`)
  console.log(`Protected file ready for secure transfer: ${credentialPath}`)
} catch (error) {
  if (tempPath) await unlink(tempPath).catch(() => {})
  console.error(`SIWC local sign-in did not complete (${error?.code ?? 'local_auth_error'}). No credential values were displayed.`)
  process.exitCode = 1
} finally {
  await flow?.close().catch(() => {})
}
