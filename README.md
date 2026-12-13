# JARVIS

JARVIS is a browser voice assistant. Its React and Three.js client connects to a Node.js bridge over WebSocket. The bridge handles conversation, voice, local memory and optional integrations.

## Develop in Codex Cloud or locally

Use Node.js 24 and npm. The npm registry is required to fetch uncached dependencies during installation. Install, build, and run tests without VPS access, provider accounts or paid API credentials.

```sh
npm ci
npm ci --prefix browser
npm run build
npm test
```

For UI development, run `npm run dev` and open the forwarded port 5173. To exercise the client with an isolated bridge, start the bridge below in a separate terminal. Keep both services bound to loopback and forward the relevant ports through your development environment.

```sh
test_root=$(mktemp -d /tmp/jarvis-dev.XXXXXXXX)
mkdir -m 700 "$test_root/home" "$test_root/kb" "$test_root/claude"
env -i PATH="$PATH" HOME="$test_root/home" NODE_ENV=test \
  JARVIS_TEST_AGENT=fake JARVIS_TEST_ROOT="$test_root" \
  JARVIS_KB_DIR="$test_root/kb" CLAUDE_CONFIG_DIR="$test_root/claude" \
  JARVIS_BRIDGE_HOST=127.0.0.1 JARVIS_BRIDGE_PORT=8788 \
  npm run bridge
```

Start the client with `VITE_BRIDGE_URL=ws://127.0.0.1:8788 npm run dev` for direct local access. For a remote preview, set `VITE_BRIDGE_URL` to the forwarded WebSocket URL and pass the exact browser origin in `JARVIS_ALLOWED_ORIGINS` to the bridge. The fake agent returns scripted responses. Voice recognition and synthesis depend on the browser and the selected provider.

## Components and configuration

- `src/`, `public/` and `shared/` contain the web client, its assets and shared code.
- `bridge/` contains the Node.js bridge and Dot Gateway, conversation and memory modules, voice provider adapters, and clients for optional integrations.
- `agents/` contains the Agents Hub, connector adapters, courier and branding assets. The hub and courier use Unix sockets.
- `browser/` contains an optional browser worker and its own npm lockfile. Use a disposable profile for development and set `VZ_BROWSER_EXECUTABLE` to an installed Chromium binary for browser tests.
- `dispatcher/` contains dispatcher integration code. The Юг-Трансфер service supplies the optional Instagram, order and dispatcher backends.

Set frontend options in a local Vite env file and pass server settings through the process environment. See `.env.example` for common settings. Store provider credentials outside Git. Hub connector write rules default to an empty list when no grants file is configured. An empty example is available at `agents/hub/connector-grants.example.json`.

See [Agents Hub and Courier](agents/README.md) for private deployment settings for the Hub, Dot Gateway, voice approvals, and queue. Store deployment values outside Git and supply them to the corresponding processes.

### Stage 9 local verification

Use Node.js 24. For a CPU-only checkout run `ONNXRUNTIME_NODE_INSTALL=skip npm ci`, then `npm ci --prefix browser`, configure Chromium and run `npm run build`, `node scripts/check-inference.mjs` and `npm run test:combined`. The latter runs bridge and hub in separate temporary homes with two workers each. See [verification notes](docs/stage9-verification.md) for proof checks and remaining acceptance work.
