# Live transcript movement

The complete 1280×800 workbench, captured by the normal two-part spec at `efd341182ad339b2360c25571f9799ebdebd7f24` on `97a46586d20756824b358778244227e498dfaad2`. Screenshots show different points in the conversation. At the top of a scrolling transcript the sticky prompt overlays earlier, scrolled text. The quantitative comparison below covers the movement as each new answer grows.

Linux x64, managed Chromium and ChromeDriver 151.0.7922.173, real WebdriverIO demo fixture, no model calls. The pinned download was unavailable locally. These captures carry no baseline approval.

## Measurements

An instrumented copy of the same scenario sampled text and scroll geometry on each animation frame. Delayed runs wait another 28 paints before clicking Submit. Old and intermediate samples used 9da447de38edcb918637e6054e43cf687ea0f29b. The final five use the candidate on updated main, which also contains #4766. Scheduling and wrapping differ across runs. A deterministic component test isolates the scroll correction from the change in main.

| Run | Live frames | Frames advancing | p90 characters | Largest step in px | Block movement in px | Final height change in px |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Old recorder, delayed click | 0 | n/a | n/a | n/a | n/a | n/a |
| Wait for live text, delayed click | 353 | 94.3% | 7 | 23 | 0 | 0 |
| Wait for live text, run 1 | 328 | 94.8% | 7 | 30 | 0 | 0 |
| Wait for live text, run 2 | 368 | 92.9% | 7 | 50 | 0 | 0 |
| First adjustment, long stall | 345 | 93.6% | 8 | 38 | 0 | 0 |
| Candidate, delayed click | 324 | 93.5% | 8 | 21 | 0 | 0 |
| Candidate, run 1 | 325 | 93.8% | 8 | 19 | 0 | 0 |
| Candidate, run 2 | 341 | 93.3% | 8 | 24 | 0 | 0 |
| Candidate, run 3 | 302 | 92.7% | 8 | 23 | 0 | 0 |
| Candidate, run 4 | 343 | 92.7% | 7 | 24 | 0 | 0 |

[Frame observations](frames.csv) contain geometry and counts only. The unchanged limits require more than 60 live frames, over 80% advancing, p90 at most 12 characters, no more than 24px per step, and no more than 1px of block displacement or final height change. The old recorder could complete before submission. The first adjustment could still jump 38px after a busy renderer paused for about 800ms.

## Screens

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [mid-stream](mid-stream.png) | efd341182ad3 | `10fd322c9bdf54aa6352a6eb232422729bf4f3f0788336f9754e0f4f032ad893` |
| [settled](settled.png) | efd341182ad3 | `29d7b2b5491a989621f258b0cf2a1005c1001ce2af47db1af4686fbe7a329554` |
