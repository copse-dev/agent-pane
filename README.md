# What survives a long CI log

The complete Linux Electron windows use the same synthetic saved conversation. One line gives the location and reason for a failed build between 3,500 lines of progress on either side. The earlier view starts at the dropped-prefix notice. The revised view scrolls to the retained error. The DOM checks also read the whole result, including the true exit line.

* Before `c0b876c9a66b06e9b48c36d0e1eae3532c8d541f`. The original command, logging and rendering code matches the draft's parent `3489c09a547b1d9fcc8a08f91ca353d87f58ab68`. A temporary version of the new fixture used the existing command cap and the 20,000-character tail. The result lacked the error.
* After `9ecf546ea574c66ab0c90af3af2ea4647427bb42`. The checked-in WebdriverIO test uses the actual log collector. The displayed result retains the synthetic error and the end of the log. No remote GitHub calls, real provider, secrets, or changes to the baseline manifest.
* A separate test uses the actual tools with a local stand-in CLI. The initial implementation reported its own truncation summary as a second diagnostic. The regression cases require one summary, one copy of the failure and the final line.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [before](before.png) | c0b876c9a66b | `cd833c90ead6545acc75a21fa37dd4e9ea82bfd14fef025f4cfadfdd83072b43` |
| [after](after.png) | 9ecf546ea574 | `afa47c7ee3f0246501aa975c28afa64deeef3c86e7941d7f15ce041c4ee53f02` |
