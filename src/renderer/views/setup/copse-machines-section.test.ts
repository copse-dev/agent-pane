import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { consoleText, costText, limitsText } from './copse-machines-section.ts'

describe('Copse machine row text', () => {
  const hour = 3_600_000

  it('says a Docker machine costs nothing, with its limits', () => {
    assert.equal(
      limitsText(
        { provider: 'docker', idleMinutes: 240, endsAt: 25 * hour, createdAt: hour },
        2 * hour,
      ),
      "Stops after 4 h idle, and ends in 23 h 0 min · No charge on this computer's Docker",
    )
  })

  it('estimates a Scaleway machine from its hourly price, and says a halted one still bills', () => {
    const machine = {
      provider: 'scaleway' as const,
      scaleway: { hourlyPrice: 0.04 },
      createdAt: 0,
    }
    assert.equal(
      costText(machine, 3 * hour),
      'About €0.040 an hour for the server, €0.12 so far, plus its IP and volume. Billed until Copse deletes it, halted or not',
    )
    assert.match(
      costText({ ...machine, scaleway: { hourlyPrice: null } }, hour),
      /Billed by Scaleway/,
    )
  })

  it("names a Scaleway machine's server for Scaleway's console, since Copse deletes it only while open", () => {
    assert.equal(consoleText({ id: 'abcdef123456', provider: 'docker' }), null)
    assert.match(
      consoleText({ id: 'abcdef123456', provider: 'scaleway', scaleway: { zone: 'fr-par-2' } }) ??
        '',
      /only while Copse is open.*delete the server copse-m-abcdef123456 in fr-par-2/,
    )
  })
})
