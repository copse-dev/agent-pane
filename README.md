# Review the checkout preview

Full 2400 × 1600 Linux desktop captures. This is the existing Electron 44.9.3 fixture with a temporary Git project and a scripted local model. No default, stored data, checkout or permission change.

* Before at c0b876c9a66b06e9b48c36d0e1eae3532c8d541f, the unmodified product and an additional one-off capture of the original button. Checkout preview, composer, contract and test sources are identical on the PR base 97a46586d20756824b358778244227e498dfaad2.
* Current preview and explanation at 2fce4318f9094222b1efef61b5c62a7f82f575aa. The experimental setting is enabled on a blank thread. An automatic checkout may wait until the agent needs to make changes.
* Reading and writing show the same thread when it first requests a file and then an edit. The first question creates no branch or worktree. The second turn edits the README only in the new worktree. The fixture checks the original branch and file.
* The first candidate run passed preview and reading, then exceeded the standard wait for idle after the edit. An unchanged run passed both cases. No screenshot reference was approved.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [before](before.png) | c0b876c9a66b | `20c8fceb4a3914a03ab9da36fed6af120d2cbad9e171100196e68333feb0f3b8` |
| [preview](preview.png) | 2fce4318f909 | `ab0c8176c59c044c1fa524bbef9b431027209253658e381eb4670085c172d176` |
| [preview-help](preview-help.png) | 2fce4318f909 | `d39d4afbf14074c10278de43fdba627aed1020522cd02259c356b4768cc085dc` |
| [reading](reading.png) | 2fce4318f909 | `c5792f5ab6c42385be3f11a8d33a6c161374084f4eab6fe1f0fd187adf2fd352` |
| [writing](writing.png) | 2fce4318f909 | `2ca1f9aa3387ade767a7cb1a2518b20448b8e3d36f9b7ad6702632aad0de3272` |
