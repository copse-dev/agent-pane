# Restoring a checkout while keeping the same conversation

Complete Linux desktop windows in a temporary Git project. The same branch, thread, response and pending draft are on screen. In both captures the user has already completed Restore. Look in the right-hand Explorer column. The previous build says the checkout is unavailable. The updated one lists README.md.

* Before at 97a46586d20756824b358778244227e498dfaad2 with the new Explorer assertion and a one-off screenshot immediately before the failure.
* After at c3f6bd6b6bc81b5df36efa92a48f47becd30b074 with the passing Explorer assertion in tests/e2e/footer-branch-status.e2e.ts.
* Run with Electron 44.9.3 on Linux x64 using the case "restores an externally removed checkout inside the same thread". No thread switch or manual refresh. No updates to any screenshot reference.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [before](before.png) | 97a46586d207 | `adfabde20498494041a1d9366099c14d1b41e7a3a823bcaa85e9edd99d068c18` |
| [after](after.png) | c3f6bd6b6bc8 | `f9dd7202a8cae89a912c769d75529100c3dc2b2681362b6e137fe45a4bbd9a25` |
