# Development guide

Use Node.js 24. From the repository root run `npm ci` and `npm run build`. Before running the full `npm test` suite, install the browser worker dependencies with `npm ci --prefix browser` and configure Chromium as described in the README. Follow the README for the UI and the scripted local bridge.

The React client is in `src/`. WebSocket protocol and conversation behavior live in `bridge/` with tests in `tests/`. Hub adapters in `agents/hub/` are separate from the bridge. `agents/courier/` relays work over Unix sockets. `browser/` and `dispatcher/` contain optional integration adapters.

Keep test inputs synthetic. Use temporary homes, work directories and browser profiles for integration tests. Use loopback endpoints and the scripted agent for local bridge checks. Preserve disabled-by-default writes and explicit approval behavior. Keep the service ports, deployment settings, API credentials, user data and session state of the live VPS outside development runs. Treat changes to systemd, reverse proxy, authentication and live releases as separate deployment work.

Keep the root and browser lockfiles aligned with their manifests. Update `.env.example` with public defaults or blank placeholders when adding configuration. Client-side `VITE_*` values are public.
