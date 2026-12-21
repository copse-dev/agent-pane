# What Restore will replace

Full windows captured on Linux x64 with Electron 44.9.3, WebdriverIO and a scripted local repair in a disposable Git project. The files and messages are synthetic. No screenshot baseline was accepted.

* Parent #4197 at `c82c47d35983356fc86f5cc0520891f37ff25cfd`. Before shows the unchanged dialog in the six-branch rehearsal at local commit `a0590d6b4e319abeb1e8c241eac3b5bda6287db8`. The inputs in order were #4197 at `c82c47d35983`, #4171 at `0a8acb438ea1`, #4745 at `a80bfa15a59f`, #4736 at `a67605ba085e`, #4794 at `c3f6bd6b6bc8`, #4796 at `60dd14ae63f7`.
* Candidate `84b554eec87b60a2df8295cd4cddb4da295463ab`. Run `pnpm run build` then `pnpm run test:e2e:ci -- --spec tests/e2e/session-backup-recovery.e2e.ts --spec tests/e2e/settings-worktree-edits.e2e.ts`. Six cases passed including the explicit Cancel and Restore paths.
* Start and end show a separate temporary WebdriverIO fixture using the same setup with 26 extra files. The filenames use 26 folders named Area 00 through Area 25, each containing a subfolder and local work.txt. The first subfolder repeats Client request eight times. The others are named Release notes. All 29 items were present, with a 413 px content width and no horizontal overflow. The 810 px list scrolled within 142 px. Enter dismissed the dialog without restoring. Keeping an unexpected file on disk then caused the exact status assertion to fail as intended.
* Review the list and the focus outline in **after**. In **restored**, the user's draft is back and the note is still staged. **Expired** shows the post-restart review after the underlying refs were removed in the fixture.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [before](before.png) | a0590d6b4e31 | `5975e7794e17a2378cc269632beefc17c26590e3dd378f6939ec3b1eafceeb8a` |
| [after](after.png) | 84b554eec87b | `73bfa33c1c0f3c7de3beed5be3a9d9ddbbd297efd254cfda4577a26c76bcb760` |
| [followup](followup.png) | 84b554eec87b | `5f3f3b6c72446ca51a28b1755d214932b4f2ea5ccc10e3973957ef54e0e2d12c` |
| [restart](restart.png) | 84b554eec87b | `fbf3f214f8fc1233385b289c9159a53460cc2533809bd44055b81d10b0d54eec` |
| [restored](restored.png) | 84b554eec87b | `7e0508f35515abfcc7ff3b55624303bedd8de7fb8ee9fbc5c1f1a9764ba65691` |
| [expired](expired.png) | 84b554eec87b | `6106736ebab43b29de700db081cb4e2fd0d98e974c96e33e7e11b06c9f6cee2f` |
| [stress-start](stress-start.png) | 84b554eec87b | `c4a8bdb55cf9aa93554dd8f9fef91aba5cb787231d92717c32744b05a75562ad` |
| [stress-end](stress-end.png) | 84b554eec87b | `63c373dfb5f0a334aca984b962931f8df2b654a62b75e890088d66b893495390` |
