import { homedir } from 'node:os'
import { join } from 'node:path'
import { createSiwcHostIdStore } from '../bridge/siwcAuth.mjs'

const path = process.env.JARVIS_SIWC_HOST_ID_PATH ?? join(homedir(), '.config', 'jarvis', 'siwc-host-id')
try {
  const hostId = await createSiwcHostIdStore(path).get()
  console.log(hostId)
} catch (error) {
  console.error(`Could not prepare SIWC host ID (${error?.code ?? 'host_id_error'}).`)
  process.exitCode = 1
}
