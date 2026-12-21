# Editing a long list of provider addresses

Open the second page of the long list to see the appended entry beneath h0159.test. Each image is a full Electron window from Linux with synthetic data. Page one also shows the section above the list. No baselines were changed.

The original scenario at 3489c09a547b1d9fcc8a08f91ca353d87f58ab68 passed in isolation. Its source matches the earlier run at c0b876c9a66b06e9b48c36d0e1eae3532c8d541f that twice failed to enter a whole replacement list. On e48b94284d6df044e9ce4b0ac993adccb93b5c54 the three cases passed on three consecutive runs. All five PNG files matched the original in each run. The whole list is compared in the field, after each save and after reopening. The empty state is also checked across a restart.

Reproduce with `pnpm run test:e2e:ci -- --spec tests/e2e/settings-provider-hosts.e2e.ts`. Compare `sha256sum tests/e2e/screenshots/settings-provider-host*.png` on the parent and head. This comparison measures image parity and test reliability, not product performance.

| Capture | Source | SHA-256 |
| --- | --- | --- |
| [original](original.png) | 3489c09a547b | `0c180bb68caa20ccea60558a9a623ae3c235ea418dd1b56bf49391c87634d6d3` |
| [settings-provider-host-approval](settings-provider-host-approval.png) | e48b94284d6d | `bc1f44e12157eff054a1df14dcafcc2143cb6f977758dfba468cd2419b3afc63` |
| [settings-provider-hosts-long-list-page-2](settings-provider-hosts-long-list-page-2.png) | e48b94284d6d | `0c180bb68caa20ccea60558a9a623ae3c235ea418dd1b56bf49391c87634d6d3` |
| [settings-provider-hosts-long-list](settings-provider-hosts-long-list.png) | e48b94284d6d | `7e091244ee9e6a0df843629102130f6029ffeece039664a9a8bebcf879a4ca93` |
| [settings-provider-hosts-page-2](settings-provider-hosts-page-2.png) | e48b94284d6d | `132a7f5847788f1542e7726d03019bc150289ec89f22c5a923605ad384228630` |
| [settings-provider-hosts](settings-provider-hosts.png) | e48b94284d6d | `7e091244ee9e6a0df843629102130f6029ffeece039664a9a8bebcf879a4ca93` |
