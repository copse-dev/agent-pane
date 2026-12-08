import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ShellCalls } from './shell-calls.ts'
import {
  createShellHost,
  NOTIFICATIONS_KEPT,
  type NotificationHandlers,
  type ShellEvents,
} from './shell-host.ts'
import { SHELL_PROTOCOL_VERSION, type ShellOutMessage } from './shell-link.ts'

function host(state: 'ready' | 'detached' | 'gone' = 'ready'): {
  calls: ShellCalls
  shell: ReturnType<typeof createShellHost>
  sent: ShellOutMessage[]
} {
  const sent: ShellOutMessage[] = []
  const calls = new ShellCalls({
    attached: state !== 'detached',
    send: (message): void => {
      sent.push(message)
    },
    log: (): void => undefined,
  })
  if (state !== 'detached') calls.receive({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })
  if (state === 'gone') calls.closed()
  return { calls, shell: createShellHost(calls), sent }
}

function lastId(sent: readonly ShellOutMessage[]): number {
  const message = sent.at(-1)
  assert.ok(message !== undefined && 'id' in message)
  return message.id
}

const IGNORE_NOTIFICATION = { click: (): void => undefined, closed: (): void => undefined }

const PICK = { directory: true, multiple: false, filters: [] }

describe('the native pieces with no shell to do them', () => {
  for (const state of ['detached', 'gone'] as const) {
    it(`cancels or refuses each one (${state})`, async () => {
      const { shell, sent } = host(state)
      assert.equal(shell.available, false)
      const confirm = {
        type: 'warning' as const,
        message: 'Send my keys?',
        buttons: ['Send my keys', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      }
      assert.equal(await shell.confirm(1, confirm), 1)
      assert.equal(await shell.openDialog(1, PICK), null)
      assert.equal(await shell.saveDialog(1, { filters: [] }), null)
      await assert.rejects(shell.trash('/home/me/old'), /Could not move/)
      assert.equal(shell.notify('Done', 'It finished', IGNORE_NOTIFICATION), null)
      assert.equal(
        shell.setMenu([], () => undefined),
        false,
      )
      assert.equal(shell.answerClose(1, true), false)
      assert.deepEqual(sent, [])
    })
  }
})

describe('the native pieces through the shell', () => {
  it('returns the paths a picker chose, one unless several were asked for, and null for a cancel', async () => {
    const { calls, shell, sent } = host()
    const one = shell.openDialog(1, PICK)
    calls.receive({ op: 'dialog-answer', id: lastId(sent), paths: ['/a', '/b'] })
    assert.deepEqual(await one, ['/a'])
    const several = shell.openDialog(1, { ...PICK, multiple: true })
    calls.receive({ op: 'dialog-answer', id: lastId(sent), paths: ['/a', '/b'] })
    assert.deepEqual(await several, ['/a', '/b'])
    const cancelled = shell.openDialog(1, PICK)
    calls.receive({ op: 'dialog-answer', id: lastId(sent), paths: null })
    assert.equal(await cancelled, null)
    const saved = shell.saveDialog(1, { defaultPath: '/home/me/notes.md', filters: [] })
    calls.receive({ op: 'dialog-answer', id: lastId(sent), paths: ['/home/me/notes.md'] })
    assert.equal(await saved, '/home/me/notes.md')
    const ambiguous = shell.saveDialog(1, { filters: [] })
    calls.receive({ op: 'dialog-answer', id: lastId(sent), paths: ['/a', '/b'] })
    assert.equal(await ambiguous, null)
  })

  it('reports a trash only when the shell says it happened', async () => {
    const { calls, shell, sent } = host()
    const moved = shell.trash('/home/me/old')
    assert.deepEqual(sent.at(-1), { op: 'trash', id: lastId(sent), path: '/home/me/old' })
    calls.receive({ op: 'trash-answer', id: lastId(sent), ok: true })
    await moved
    const refused = shell.trash('/home/me/locked')
    calls.receive({ op: 'trash-answer', id: lastId(sent), ok: false })
    await assert.rejects(refused)
  })

  it('runs the click of the notification and the menu item the shell names, once', () => {
    const { shell, sent } = host()
    const clicked: string[] = []
    const events: ShellEvents = {
      theme: () => undefined,
      openUrl: () => undefined,
      secondLaunch: () => undefined,
    }
    const shown = shell.notify('Done', 'It finished', {
      click: () => clicked.push('notification'),
      closed: () => clicked.push('closed'),
    })
    assert.notEqual(shown, null)
    const id = lastId(sent)
    shell.handle({ op: 'notification-click', id }, events)
    shell.handle({ op: 'notification-click', id }, events)
    shell.handle({ op: 'notification-closed', id }, events)
    assert.equal(
      shell.setMenu([{ id: 'm.0', label: 'Quit', enabled: true }], (item) => clicked.push(item)),
      true,
    )
    assert.deepEqual(sent.at(-1), {
      op: 'menu',
      items: [{ id: 'm.0', label: 'Quit', enabled: true }],
    })
    shell.handle({ op: 'menu-click', id: 'm.0' }, events)
    assert.deepEqual(clicked, ['notification', 'm.0'])
  })

  it('drops a notification the shell closes, or that is forgotten, without a click', () => {
    const { shell, sent } = host()
    const seen: string[] = []
    const events: ShellEvents = {
      theme: () => undefined,
      openUrl: () => undefined,
      secondLaunch: () => undefined,
    }
    const handlers = (name: string): NotificationHandlers => ({
      click: () => seen.push(`${name} click`),
      closed: () => seen.push(`${name} closed`),
    })
    shell.notify('A', 'a', handlers('a'))
    const a = lastId(sent)
    const b = shell.notify('B', 'b', handlers('b'))
    const bId = lastId(sent)
    shell.handle({ op: 'notification-closed', id: a }, events)
    shell.handle({ op: 'notification-click', id: a }, events)
    b?.forget()
    shell.handle({ op: 'notification-click', id: bId }, events)
    shell.handle({ op: 'notification-closed', id: bId }, events)
    assert.deepEqual(seen, ['a closed'])
  })

  it(`keeps the newest ${String(NOTIFICATIONS_KEPT)} notifications, closing the oldest`, () => {
    const { shell, sent } = host()
    const closed: number[] = []
    for (let index = 0; index <= NOTIFICATIONS_KEPT; index += 1) {
      shell.notify('Done', String(index), {
        click: () => undefined,
        closed: () => closed.push(index),
      })
    }
    assert.deepEqual(closed, [0])
    const clicked: number[] = []
    const events: ShellEvents = {
      theme: () => undefined,
      openUrl: () => undefined,
      secondLaunch: () => undefined,
    }
    shell.notify('Last', 'x', { click: () => clicked.push(1), closed: () => undefined })
    assert.deepEqual(closed, [0, 1])
    shell.handle({ op: 'notification-click', id: lastId(sent) }, events)
    assert.deepEqual(clicked, [1])
  })

  it('passes the OS theme and links on, and leaves answers to the calls', () => {
    const { shell } = host()
    const seen: unknown[] = []
    const events: ShellEvents = {
      theme: (dark) => seen.push({ dark }),
      openUrl: (url) => seen.push({ url }),
      secondLaunch: (argv, cwd) => seen.push({ argv, cwd }),
    }
    shell.handle({ op: 'theme', dark: true }, events)
    shell.handle({ op: 'open-url', url: 'copse://thread/1' }, events)
    shell.handle({ op: 'second-launch', argv: ['copse'], cwd: '/' }, events)
    assert.equal(shell.handle({ op: 'window-event', winId: 1, event: 'focus' }, events), false)
    assert.deepEqual(seen, [
      { dark: true },
      { url: 'copse://thread/1' },
      { argv: ['copse'], cwd: '/' },
    ])
  })

  it('answers a close the shell holds', () => {
    const { shell, sent } = host()
    assert.equal(shell.answerClose(2, false), true)
    assert.deepEqual(sent.at(-1), { op: 'close-answer', winId: 2, close: false })
  })
})
