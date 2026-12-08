### agentNotices.test.mjs: said in full on one page: told in the hub once, dropped on the others, never sent again — across a bridge restart too
location: './local:74:1'
error: |-
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected: false
actual: ~

### agentNotices.test.mjs: not yet told when nobody listens: kept by the hub, told to the first page that comes; an unknown id is ignored
location: './local:98:1'
error: |-
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected: false
actual: ~

### architecture.test.ts: every client file belongs to a module
location: './local:1:3689'
error: 'src/lib/notices.ts belongs to no module: add it to the map in tests/architecture.test.ts and docs/ARCHITECTURE.md'
code: 'ERR_TEST_FAILURE'

### architecture.test.ts: dependencies point only the allowed ways (known debts listed, none new)
location: './local:1:4199'
error: 'src/lib/panelDrive.ts belongs to no module: add it to the map in tests/architecture.test.ts and docs/ARCHITECTURE.md'
code: 'ERR_TEST_FAILURE'

### architecture.test.ts: the map and the architecture document agree
location: './local:1:5321'
error: "ENOENT: no such file or directory, open './local'"
code: 'ENOENT'

### bridgeSettings.test.mjs: voice keys: nothing configured is the browser's engines
location: './local:185:1'
error: |-
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected:
actual: |-

### bridgeSettings.test.mjs: voice keys: the ElevenLabs key is borrowed from the elevenlabs MCP server's config
location: './local:192:1'
error: |-
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected: true
actual: false

### bridgeSettings.test.mjs: voice keys: with both keys in the environment, Deepgram recognises and ElevenLabs speaks
location: './local:199:1'
error: |-
+ actual - expected
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected: 'elevenlabs'
actual: ~

### knowledge.test.mjs: the folder: JARVIS_KB_DIR wins, the default is <project>/data, and data/ is git-ignored
location: './local:183:1'
error: "ENOENT: no such file or directory, open './local'"
code: 'ENOENT'

### micKeeper.test.ts: the browser ending the stream in use is reported once; release() is not
location: './local:1:1548'
error: 'keeper.onEnded is not a function'
code: 'ERR_TEST_FAILURE'
name: 'TypeError'

### mobileStart.test.ts: a worklet that stalled is told apart in the bridge log, and still asks for a touch
location: './local:1:4061'
error: |-
+ actual - expected
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected:
actual:

### mobileStart.test.ts: wiring: both waits of the capture are bounded, the power-up cannot latch, the voice asks for a touch
location: './local:1:7332'
error: |-
"const errName = (err: unknown) => (err as Error)?.name || 'unknown'\n" +
'  tap.port.onmessage = (e: MessageEvent<Float32Array>) => {\n' +
'      tap.port.onmessage = null\n' +
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected:
actual: |-
const errName = (err: unknown) => (err as Error)?.name || 'unknown'

### recordTrace.test.mjs: tests/recordTrace.test.mjs
location: './local:1:1'
error: 'test failed'
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: 1, 8. a connection opens one session; init gives the page its id and the usable servers; a question is answered as effort, text, done
location: './local:247:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: 3. resume of a session this bridge handed out, but with no transcript on disk: refused, the fresh session stays
location: './local:289:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: 2. resume with its transcript: a new session opened on it, the old one closed, "resumed" once it has started; questions go to it
location: './local:300:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: 4. a resumed session that will not start: the page is told no, and a fresh session takes its place
location: './local:326:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: 4b. a session that will not start on the primary, with a backup: the primary set aside, and the question goes to the backup
location: './local:347:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: 9. the session's stream ending or throwing: an error frame, and the socket closed so the page reconnects
location: './local:370:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: a backup directory signed in to the primary's own account is not a second login: the bridge starts on one, and says so by position
location: './local:387:1'
error: |-
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: 6. a 429 on the primary: the same question asked again on the backup in a new session, the page never sees the limit
location: './local:399:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: 7. after a tool has been called, a 429 is never asked again on another login: the mid-turn sentence instead
location: './local:426:1'
error: "Cannot read properties of undefined (reading 'backup')"
code: 'ERR_TEST_FAILURE'
name: 'TypeError'

### sessionCore.test.mjs: 5. a stopped turn that never reports its end: after 30 s the session is replaced, resuming the conversation, and the next question goes there
location: './local:450:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: failover: a 401 on the primary — the same question once more on the backup in a new session, no failure shown
location: './local:481:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### sessionCore.test.mjs: failover: a 429 on the primary is not moved to the backup by default — the limit, and no session on the backup
location: './local:507:1'
error: "no SDK event matching (e) => e.ev === 'query' within 5000 ms; got []"
code: 'ERR_TEST_FAILURE'

### speakerEngine.test.mjs: diagnostics name the engine that really spoke each line: Yandex, then Piper for the line that fell back
location: './local:190:1'
error: |-
+ actual - expected
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected: 'yandex'

### speakerWake.test.mjs: a sentence whose end never fires is let go after the cap, not held for good
location: './local:224:1'
error: |-
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected: false
actual: true

### turnResult.test.mjs: tests/turnResult.test.mjs
location: './local:1:1'
error: 'test failed'
code: 'ERR_TEST_FAILURE'

### voiceCycle.test.ts: wiring: every start says why, the touch starts the audio inside itself, the return restart is bounded
location: './local:1:12368'
error: |-
"import { ErrorBoundary } from './ui/ErrorBoundary'\n" +
"import { ServiceError, trace, reconnectNow, watchNotices, ackNotice } from './lib/bridge'\n" +
'  if (useStore.getState().error === NOT_READY) useStore.getState().setError(null)\n' +
'const { embedded: EMBEDDED, handoff: HANDOFF } = embedRequest(location.search, window.parent !== window)\n' +
code: 'ERR_ASSERTION'
name: 'AssertionError'
expected:
actual: |-

### vzBrowser.test.mjs: tests/vzBrowser.test.mjs
location: './local:1:1'
error: 'test failed'
code: 'ERR_TEST_FAILURE'

### vzPrivacy.test.mjs: tests/vzPrivacy.test.mjs
location: './local:1:1'
error: 'test failed'
code: 'ERR_TEST_FAILURE'

### vzReadCheck.test.mjs: tests/vzReadCheck.test.mjs
location: './local:1:1'
error: 'test failed'
code: 'ERR_TEST_FAILURE'