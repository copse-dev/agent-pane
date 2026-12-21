# ChatGPT handoff fallback

Full 1280 × 800 screenshot from the local WebdriverIO demo test at b03f136c9ddeaccba90ef142d0c8b57607917140. The same shipped markup appears with only the tab close script removed, as in the original test. Two independent browser processes produced identical PNGs. No account was used and no sign-in was attempted.

* Original at 97a46586d20756824b358778244227e498dfaad2 failed the document title assertion. It returned the data URL as the title.
* Ran pnpm run build:demo and pnpm run test:demo -- --spec tests/demo/chatgpt-callback.demo.ts --spec tests/demo/chatgpt-plan-settings.demo.ts --specFileRetries 0. Four cases passed. Ran the callback alone again and checked the two file hashes.
* Linux Chromium and ChromeDriver 151.0.7922.173. The checked-in reference was captured in a different browser environment. Typography differs. Keep the baseline and use the pinned CI run for comparison.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [fallback](fallback.png) | b03f136c9dde | `b1f7a9367afd4d524e1d84c414df68c0397f6a8889deb6eb74b1f2bf78eaad07` |
