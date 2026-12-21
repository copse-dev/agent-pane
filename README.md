# Gallery screen checks

* Complete desktop, portrait and search captures from the repository's WebdriverIO browser fixture at 6e9eec9af6053cf8798362d8ab8251de52507570. Linux Chromium and ChromeDriver 151.0.7922.173 on a local isolated port. The pinned download was unavailable.
* Before and after show Activity in the same emulated 390 × 844 phone. The original optional gallery at ac5a2a67bf23e43e2ac43bdec967ec96d86f11ae inherits the desktop shell's 980 px layout. The update at 6e9eec9af6053cf8798362d8ab8251de52507570 uses a device-width viewport in the gallery only. The reported mobile scale changed from 0.398 to 1.0. This is the compact product layout.
* Screen widths 320, 390, 412, 768 and 844 used the full device scale on the new route. [111 scenario selections via emulated taps](emulated-taps.csv) opened the selected example at 390 pixels without changing the original landing page. The tap sweep used the same product files as the final screenshots before a capture-only animation adjustment.
* The touch test is mobile Chromium emulation. A physical device and the pinned CI browser remain independent checks. No baseline approval.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [activity](activity.png) | 6e9eec9af605 | `f218e3ffafc0ebc28500eb0362317a122d3cd4e0f68145005a927098bfa6bcce` |
| [portrait](portrait.png) | 6e9eec9af605 | `161223a3607b3252172c9e16747905582f0565688f98d64a4a4eb44cf8b26999` |
| [search](search.png) | 6e9eec9af605 | `ec1782e7ee1631d676fae6f6ae67717c53a04c2207ae28652c88d05003560818` |
| [before-390](before-390.png) | ac5a2a67bf23 | `ee9c9968c802f5a27b301d63af43f5803c7c5852655bb0e42333a49e3ba466ad` |
| [after-390](after-390.png) | 6e9eec9af605 | `e069c2d0f39a72682d88848a70cfac22ccfa91083574b8f3971aac4a8e2d9cef` |
