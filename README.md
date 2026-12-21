# Edit history prototype

The actual 1280×800 light review screen on both sides. The app frame and page used to differ by 60 pixels, leaving the temporary message over Apply. The dark and 390×844 examples verify the same action row. All captures use synthetic text from prototypes/edit-thread.html.

* Before `c0b876c9a66b06e9b48c36d0e1eae3532c8d541f`, captured during the full demo attempt before its later narrow failure.
* After `f498f661e6285dfa46132e52681fd8483bbeeed0`, using the identical prototype with the revised WebdriverIO specimen.
* Linux Chromium and ChromeDriver 151.0.7922.173. The pinned download was unavailable here. The candidate checks ran on an isolated port while the original suite still owned port 4173.
* The updated spec stops only the sample message's dismissal timer, preserving its geometry through the screenshots. No runtime change. No screenshot acceptance implied.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [before](before.png) | c0b876c9a66b | `00a41973432a17e0079168a63203c9b7d0d397ab382e71420134f19a0d84b004` |
| [light](light.png) | f498f661e628 | `14d66306dd7da979b649d6789a47145d0c8a33413bc098681235712d7ade2a47` |
| [dark](dark.png) | f498f661e628 | `df41892f77fa18c8283c8d54c7684161e5d09bc9a323ab6dc3648e3aec54542c` |
| [narrow](narrow.png) | f498f661e628 | `017e826bb367a665d3ea941b2dadf14e9c209547d3046998f7bf88810510d830` |
