# Copse confirmation migration

Copse decisions should have one trusted, app-styled confirmation when consent is
needed and none for ordinary actions that do not need consent. Keep OS file and
directory pickers and OS-controlled permissions native. The native fallback for
a crashed renderer is an error/recovery surface, not a consent dialog.

The native-confirmation inventory test tracks existing references to the legacy
helper and Electron message boxes in desktop application source. A migration
should remove its entries or reduce their counts. Do not add new entries for
Copse confirmations. The inventory does not count the number of prompts a user
sees; one handler can show several prompts, or two different handlers can ask
for the same decision.

Validate changes through the real user entry point, with underlying decisions
left intact:

| Flow                                                         | Expected                                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Ordinary Send, thread switch, ordinary confined Terminal     | No prompt                                                                                   |
| Explicit action that changes permission or trust             | One in-app prompt for the exact action; no native or second confirmation for the same grant |
| Cancel, close, or owner loss                                 | No action; no fallback prompt for the same request                                          |
| Context changed before approval was applied                  | No stale approval reused                                                                    |
| Repeated unchanged request with an applicable existing grant | No repeat prompt                                                                            |
| Repeated request outside the existing grant                  | A distinct decision, not an automatic approval                                              |

Check keyboard and narrow-window use: the decision buttons must remain visible,
and the requested action and consequences must be readable without moving through
multiple confirmation pages. A test fixture that auto-accepts a prompt cannot
verify the number of prompts shown.
