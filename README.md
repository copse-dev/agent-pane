# Wait for the saved classifier connection

Full Settings windows and complete controls from Linux x64, Node 24, Electron 44.9.3 and WebdriverIO. These are review images from synthetic data. No screenshot baseline was changed.

* Code `3756b126e73b5bb9c9bf5e114cdb28eb76e2e8c1` based on `73bb9336212c3f99279b006ad28bf9d53882c1f9`. Build with `pnpm run build`, then run `pnpm run test:e2e:ci -- --spec tests/e2e/settings-classifiers-install.e2e.ts --spec tests/e2e/settings-classifiers-local.e2e.ts`. Nine checks passed. The confirmation describes the real model size. The test verifies both command stand-ins before it can confirm. A local HTTP fixture answers the test request.
* The detail pictures are the built-in WebdriverIO component captures. The full windows are a second pass through the first three cases with full-window saves immediately before the component captures. The running row now says **connection saved** and the saved profile is visible. Neither screening nor background choices changed.
* The full-window test shows its measured loopback time. The existing test also captures a component after pinning its duration for reproducibility. We use the full window here so the result remains visible. This time does not measure model performance.
* A paused profile write and a rejected save both failed on the parent. On the candidate the row remains in startup while the write is pending. A rejected write stops the managed server. Removing a saved connection later keeps the already running server available.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [window-confirm](window-confirm.png) | 3756b126e73b | `15d41ff4a5322d0eea92049f152ccbc0e7e9d7a934b280cdbd5a754bd27f1685` |
| [window-progress](window-progress.png) | 3756b126e73b | `a8dce58c49344f5768fc7049f56b58917449087a07fbd9cf81f6b8c6184fb491` |
| [window-running](window-running.png) | 3756b126e73b | `31d88e4b2ccc6a2ab18f8f17fcfa765f6351be9449b48f4b68840e610650382a` |
| [window-test](window-test.png) | 3756b126e73b | `b54c4ea1ff75742caab88dca5ecca14bcb833399e4ec01c56f89e0ab7bcf1b70` |
| [window-uninstall-confirm](window-uninstall-confirm.png) | 3756b126e73b | `0b3b1d2f4b50054bedeaca062ef253e6a4d614bbb49612b9c42d145a3c4929f5` |
| [detail-confirm](detail-confirm.png) | 3756b126e73b | `4ef0e5fb1ccb8009542e6a2011693b7ec3bd4f8cfe2eb24c6693ee4f2bd58486` |
| [detail-progress](detail-progress.png) | 3756b126e73b | `0a50ff86f384092c65d930749692a9f334bc03f6441e4669302338c21000f2ae` |
| [detail-running](detail-running.png) | 3756b126e73b | `74e1712e6bb40cfe8e3993ac90dbd9bafbd998ce48c61b49ac5f7702cffa990f` |
| [detail-stopped](detail-stopped.png) | 3756b126e73b | `9670bc3a72e7f672ff85488466969054d3f8c3eff4c7a0660ccc5e12de82b607` |
| [detail-uninstall-confirm](detail-uninstall-confirm.png) | 3756b126e73b | `d8fdbdd7cba57760a3f961770e86a078a31d9e8da9dfc0faf81b33cc18ab7831` |
