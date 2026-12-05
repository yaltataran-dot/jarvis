# VPS snapshot comparison

The snapshot starts at GitHub `main` (`4c0877b`). The merge base with `modular/phase-c` (`7c3c4c5`) is also `4c0877b`. At review time the modular branch had 63 commits beyond that base. The VPS snapshot and the modular branch have independent implementations to reconcile in a later review.

The VPS snapshot includes the deployed React client and Bridge, Agents Hub, Courier, Dot Gateway, browser and dispatcher adapters. The modular branch splits Bridge HTTP routes and session responsibilities into dedicated modules. Review those changes alongside the corresponding VPS modules and tests before attempting integration. In particular, some modular-only tests refer directly to files that do not exist in the deployed Bridge layout.

## Outstanding tests

On the preliminary VPS snapshot, 66 of 94 test files passed, 20 failed and 8 timed out. That environment denied loopback sockets and some subprocess operations. Other failures include older tests expecting the modular Bridge layout and assertions that diverge from deployed behavior. A fresh dependency installation also needs access to the npm registry. Repeat the full suite in a disposable Cloud environment with Chromium and loopback access. The smoke configuration in the README uses a scripted agent.
