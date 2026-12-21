# Guide and first-run recovery

Tested a local combination of #4805 at ecee673cda79b43436a1278ca8368f3eccbc4780 and #4771 at 583dd644e153d1dade785c0539297b76753aed09. The only conflicting path was docs/user/connect-a-model.md. When both changes are taken together, use [the combined article](connect-a-model.md). The [patch](keep-both.patch) is against the #4805 version of that file. Do not apply it to a file with conflict markers.

[Desktop window](guide-model.png) · [Full desktop page](article-desktop.png) · [Phone entry](guide-model-phone.png) · [Phone at step 2](section-phone.png) · [Complete phone article](article-phone.png)

The first candidate lost the exact warning about Re-scan. The article regression and browser assertion both caught it. The revised text preserves that warning and explains the first-run preview. The original assertions are unchanged.

Rebuilt the demo. The 71 guide, Markdown, onboarding and project unit cases passed. Four browser specs passed all seven cases in Chromium 151 using simulated data. These were user-guide, onboarding-recovery, new-project-retry and settings-save-recovery. Checked 153 guide layouts at 17 widths and the homepage header at eight widths. The desktop and opening phone screens come from WebdriverIO. The full desktop article and the two additional phone screens use Playwright with 1360 × 990 and 390 × 844 viewports at 2× density on the generated site offline.

These files document a local merge rehearsal. No published site, source branch or screenshot baseline was modified by the rehearsal.

| File | SHA-256 |
| --- | --- |
| [guide-model.png](guide-model.png) | `1afc27ed440d88a8a1499e8df6016b543b0579d3eaca02253677adfdf0051bb4` |
| [guide-model-phone.png](guide-model-phone.png) | `02182b6354de8c0fbbbdad6c5c23dcb692b02ddb69ff2f700681c2b169e391da` |
| [section-phone.png](section-phone.png) | `f08864a913328efe7a8cff740ef66194d39ae06846807ee5f877d67a86601139` |
| [article-phone.png](article-phone.png) | `62cfb144bca5827a6318fa950de8ed98567ce3da82c2591512cc939500b3924b` |
| [article-desktop.png](article-desktop.png) | `a848ea69a8d3b5093e5a4d8aa4539eb505370269c5c2c3aca019c8fb3f7f4ffa` |
| [keep-both.patch](keep-both.patch) | `a61e9dc2015b78fb847726afbf99e84732410f6d7d5f79757418a22ef105a537` |
| [connect-a-model.md](connect-a-model.md) | `5d1fed3f9e103ee429f8ce369d259d2bf886fdeeb9f14ca591646965d27153a5` |
