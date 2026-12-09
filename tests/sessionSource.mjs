import { loadSource, sourceBetween } from './serverSource.mjs'
import { createInbox } from '../bridge/inbox.mjs'
import { createAsideLedger } from '../bridge/turnText.mjs'

const connection = sourceBetween("wss.on('connection', (socket, req) => {", '  const openSession =')
const stateFields = ['closed', 'chan', 'sessionEffort', 'turnMayShow', 'asideLedger', 'lat', 'turnStartedAt',
  'turnTools', 'turnApiError', 'session', 'sessionGen', 'sessionId', 'asked', 'account', 'turnDelivery']

export const stateSource = stateFields.map((name) => {
  const declaration = connection.match(new RegExp(`^  (?:let|const) ${name} = [^\\n]+$`, 'gm'))
  if (declaration?.length !== 1) throw new Error(`Expected one connection declaration for ${name}`)
  return declaration[0]
}).join('\n')

export const stateBindings = { createInbox, createAsideLedger, EFFORT: 'medium' }
export const stateAccessors = stateFields.flatMap((name) => [
  `get ${name}() { return ${name} }`,
  ...(name === 'account' ? [] : [`set ${name}(value) { ${name} = value }`]),
]).join(',\n')

export const opening = sourceBetween('  const openSession =', '  let sessionInventory')

export function sessionBindings(bindings) {
  return {
    ...stateBindings, userMessages: () => ({}), homedir: () => '/test-home',
    TEST_AGENT: true, MEMORY: null, IG_ORCH: null, AGENTS_HUB: null, VZ_ORCH: null, DZ_READER: null,
    LIVE_REGISTRY: null, decideTool: () => false, send: () => {},
    displayServer: () => ({ type: 'sdk' }), uiServer: () => ({ type: 'sdk' }),
    DISALLOWED_BUILTINS: ['Bash'], SYSTEM_PROMPT: 'test prompt',
    persistSessions: () => true, MODEL: 'test model', AGENT_ENV: { PATH: '/test/bin' },
    ...bindings,
  }
}
