import { $, browser, expect } from '@wdio/globals'
import { waitForAgentIdle } from './helpers.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { installMockScenario } from './helpers/mock-scenario.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import { resetUserData, seedEmptyProject, seedStableWorkspace } from './helpers/seed-config.ts'

describe('selection across a reference resolved at the end of a reply', () => {
  beforeEach(async () => {
    resetUserData()
    seedEmptyProject(seedStableWorkspace({ files: { 'guide.md': '# Guide' } }), 'e2e-settle', {
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
    })
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 30_000 })
  })

  after(() => {
    resetUserData()
  })

  for (const [name, body, selector] of [
    ['paragraph', 'A stable paragraph.', 'p:nth-of-type(2)'],
    ['reply', 'A stable paragraph.', 'p:nth-of-type(2)'],
    ['table', '| Key | Value |\n| --- | --- |\n| stable | text |', 'td'],
    ['code', '```sh\npnpm test\n```', 'pre code'],
  ] as const) {
    it(`retains a backward ${name} selection through the last paint and settle`, async function () {
      this.timeout(60_000)
      const user = `Show a ${name} with a guide link.`
      const text = `# Heading\n\nRead [guide][g].\n\n${body}\n\n[g]: https://example.org/guide`
      const scenario = await installMockScenario({
        title: 'Guide',
        turns: [{ user, responses: [{ text, chunkDelayMs: 12 }] }],
      })
      await setComposerValue(user)
      await browser.execute(
        (target, dragging) => {
          function watch(event: Event): void {
            const message = event.target
            if (!(message instanceof HTMLElement) || !message.closest('.msg-assistant')) return
            const block = message.querySelector(`.stream-complete ${target}`)
            const node = block?.firstChild
            const selection = getSelection()
            if (
              !(node instanceof Text) ||
              node.length < 5 ||
              !selection ||
              !message.querySelector('.stream-pending-block')?.textContent.startsWith('[g]')
            )
              return
            document.removeEventListener('copse:stream-paint', watch)
            // The reply textarea intentionally takes focus after a drag ends.
            // Test both the native selection and the separate captured passage.
            if (dragging)
              node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
            selection.setBaseAndExtent(node, 5, node, 1)
            const intact = (): boolean =>
              node.isConnected &&
              selection.anchorNode === node &&
              selection.focusNode === node &&
              selection.anchorOffset === 5 &&
              selection.focusOffset === 1 &&
              selection.direction === 'backward'
            const highlighted = (): boolean => {
              const range = [...(CSS.highlights.get('transcript-reply-selection') ?? [])][0]
              return (
                range?.startContainer === node &&
                range.endContainer === node &&
                range.startOffset === 1 &&
                range.endOffset === 5
              )
            }
            // moveBefore also emits removal records. Only excuse the synchronous
            // removal of the exact subtree passed to a connected native move.
            let connected = true
            const inspect = (records: MutationRecord[], moved?: Node): void => {
              for (const record of records) {
                if (record.target === node) connected = false
                for (const removed of record.removedNodes) {
                  if (removed !== moved && removed.contains(node)) connected = false
                }
              }
            }
            const observer = new MutationObserver((records) => {
              inspect(records)
            })
            observer.observe(document.body, { subtree: true, childList: true, characterData: true })
            const move = Reflect.get(Element.prototype, 'moveBefore')
            Element.prototype.moveBefore = function (child, before): void {
              inspect(observer.takeRecords())
              const atomic = this.isConnected && child.isConnected
              move.call(this, child, before)
              connected = connected && node.isConnected
              inspect(observer.takeRecords(), atomic ? child : undefined)
            }
            let live = intact()
            let captured = false
            const check = (): void => {
              if (!dragging && highlighted()) captured = true
              live =
                live &&
                (captured ? highlighted() : intact()) &&
                message.querySelector('p')?.textContent === 'Read [guide][g].'
            }
            check()
            message.addEventListener('copse:stream-paint', check)
            message.addEventListener(
              'copse:stream-settled',
              () => {
                message.removeEventListener('copse:stream-paint', check)
                Element.prototype.moveBefore = move
                inspect(observer.takeRecords())
                observer.disconnect()
                message.dataset['settleCheck'] = [
                  target,
                  live,
                  connected,
                  dragging ? intact() : captured && highlighted(),
                  message.querySelector(target)?.firstChild === node,
                ].join(',')
              },
              { once: true },
            )
          }
          document.addEventListener('copse:stream-paint', watch)
        },
        selector,
        name !== 'reply',
      )
      await submitComposer()
      await waitForAgentIdle()
      await scenario.assertComplete()
      const message = $(`.msg-assistant .message-text[data-settle-check^="${selector},"]`)
      await expect(message).toHaveAttribute(
        'data-settle-check',
        `${selector},true,true,true,true`,
        {
          wait: 5000,
        },
      )
      await expect(message.$('p a')).toHaveAttribute('href', 'https://example.org/guide')
      await expect(message.$('p a')).toHaveText('guide')
      if (name === 'table') await expect(message.$('.table-copy')).toExist()
      if (name === 'code') {
        await expect(message.$('.code-block-copy')).toExist()
        await expect(message.$('.code-block-run')).toExist()
      }
      try {
        await saveAppScreenshot(`markdown-settled-${name}.png`)
      } finally {
        await browser.execute(() =>
          document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 })),
        )
      }
    })
  }
})
