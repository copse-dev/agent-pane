# Review on the current machine card

This is a local integration exercise for #4786 and its parent #4419. The local commits below identify the exact rehearsal. They do not appear on the parent.

1. Start with main 97a46586d20756824b358778244227e498dfaad2.
2. Combine #4419 3d4e489e23ce9bf6ccc210f94210585c555ae5ab with #4785 5b291d08ea495cea11084f58d6dab66d3918779d. This gave local a2e19f8c456f2def8bedfbe02dff8f406437c5f3. The later #4785 d096cbf4c0 changed only its screenshot manifest.
3. [Review the reapplication patch](machine-card.patch) for that combination. Its SHA-256 is 7e6eceb6dbd3d6a1d5f6e8e547c33aa908d3ae177d2c747b97f6a36c2493087e. Applying it locally gave the source at 01bc31d9483a83f6b4c9d1e4f3751649aca90fb9. Review it against any later parent revisions before reuse.

The two browser images show the new invitation and one connected route. The Electron settings test checks both the saved host and the paired computer, then removes its host. The route and the instruction to pair again stay visible. All captures are from synthetic local fixtures. Linux x64, Chromium 151.0.7922.173 for the demo and Electron 44.9.3 for the desktop. The demo and 52 unit checks used the same product files before the final test-only split of two assertions. A physical pair remains to be tested.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [choose-route](choose-route.png) | 01bc31d9483a | `67a868096078ccc1ad8c61d13a1ebc4b32394922c5542981905ca1f477f7389f` |
| [connected](connected.png) | 01bc31d9483a | `30c5abec16a5050b7aefe628a923e741256b3464053e133c063836e213d87897` |
| [desktop](desktop.png) | 01bc31d9483a | `2ec73f55d63839dccd8f6fb51fbe321890c0e978d2fff0cd3d529dad283ed73b` |
| [removed](removed.png) | 01bc31d9483a | `358bdfcebca25f836ff67140e385ef065b200a0a82dae28e041f8e51d34ae465` |
