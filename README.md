# Activity filter

Full, unedited WebdriverIO fixture captures from Linux x64. The only data in view is synthetic. The project tabs, status totals and approval actions can be compared at the same size in before and after. Query shows a hidden request count. Empty and narrow use the side panel. Panel is the light dialog. Queued shows the separate Review permission action after it became enabled.

* Base `c0b876c9a66b06e9b48c36d0e1eae3532c8d541f`
* Candidate `cada48f8dc74e14c71c8bfc2688b7594a1dd3159`
* Browser captures from `pnpm run build:demo` then `pnpm run test:demo -- --spec tests/demo/activity-home.demo.ts` with Chromium and ChromeDriver 151.0.7922.173 on both sides. The pinned download was unavailable on this host.
* Queued from `pnpm run build` then `pnpm run test:e2e -- --spec tests/e2e/activity-answer.e2e.ts` with Electron 44.9.3.

This is a review reference only. The repository screenshot approval process still applies.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [before](before.png) | c0b876c9a66b | `c8785dd8158471fb971f8a82bd6c5a795d294995f78d9f9eb92e0bd9b70a7cb3` |
| [after](after.png) | cada48f8dc74 | `0a8f0dc03b6b6f3b61c5125c80a85a8703af6dc7ab586d71d2e5d6568180cf28` |
| [query](query.png) | cada48f8dc74 | `9bf9bb1baa003eadf95fba4dafdea64b78245428d98766d47edc9d83d174d465` |
| [narrow](narrow.png) | cada48f8dc74 | `e0e5154e573116e82dfeeb91c4636eb18ed63eb470e40e9c467f4bab8612e701` |
| [empty](empty.png) | cada48f8dc74 | `30f6f4b820eee6040b310e67b605fc59eac7adb3e4b055d3d83181f3ba09ab59` |
| [panel](panel.png) | cada48f8dc74 | `fbe2cda8adfd6cc8aee01ba8191e265399f0529f894d13ff4fbad5d7345e1eb2` |
| [queued](queued.png) | cada48f8dc74 | `3dda69a31510e29ff6c182a2a7f624ef3c423de3f4a0f1c58f8d66221542f080` |
