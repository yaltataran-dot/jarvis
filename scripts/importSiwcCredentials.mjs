import { homedir } from 'node:os'
import { join } from 'node:path'
import { SiwcCredentialStore, createSiwcHostIdStore } from '../bridge/siwcAuth.mjs'
import { importSiwcCredentialFile } from '../bridge/siwcImport.mjs'

const [sourcePath, ...extra] = process.argv.slice(2)
if (!sourcePath || extra.length) {
  console.error('Usage: node scripts/importSiwcCredentials.mjs <protected-staging-file>')
  process.exitCode = 2
} else {
  const credentialsPath = process.env.JARVIS_SIWC_CREDENTIALS_PATH ?? join(homedir(), '.config', 'jarvis', 'siwc-credentials.json')
  const hostIdPath = process.env.JARVIS_SIWC_HOST_ID_PATH ?? join(homedir(), '.config', 'jarvis', 'siwc-host-id')
  try {
    const expectedHostId = await createSiwcHostIdStore(hostIdPath).get()
    const imported = await importSiwcCredentialFile({
      sourcePath,
      destinationStore: new SiwcCredentialStore(credentialsPath),
      expectedHostId,
    })
    console.log(`SIWC credentials installed; direct ChatGPT plan scope verified (${imported.scopes.includes('chatgpt.tokens.use.direct') ? 'yes' : 'no'}).`)
  } catch (error) {
    console.error(`SIWC credential import failed (${error?.code ?? 'invalid_credentials'}). No credential values were displayed.`)
    process.exitCode = 1
  }
}
