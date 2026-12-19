'use strict'

/**
 * Observe and drive the app's native alert boundary for an e2e spec.
 *
 * System notifications, the Dock/taskbar badge and hiding the window are OS
 * chrome that WebDriver cannot see or reach. Rather than adding a test-only
 * product API, this fixture sits at Electron's own boundary, beside the
 * secret-storage injection in bootstrap.cjs:
 *
 * - `Notification.isSupported` reports true and `Notification#show` records the
 *   product's own notification object instead of handing it to the OS (Linux
 *   runners have no notification daemon). A later "click" request emits `click`
 *   on that object, so the listener the product registered is what runs.
 * - `app.setBadgeCount` is wrapped, not replaced: the real call still happens
 *   and each call is recorded with what `app.getBadgeCount()` reports after it.
 * - A "hide" request hides the app window, as a user switching away would.
 * - A "close" request presses the main window's close button: it calls
 *   `BrowserWindow.close()`, which is what the title-bar button and Cmd+W do,
 *   so the product's preventable `close` handling runs. The page's own
 *   `window.close()`, the only close WebDriver can reach, skips that event.
 *
 * The spec talks to it through files in `dir`: it writes `request.json`
 * (`{ id, action }`) and reads `events.jsonl`.
 */

const fs = require('node:fs')
const path = require('node:path')
const { setImmediate } = require('node:timers')
const { app, BrowserWindow, dialog, Notification } = require('electron')

function install(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const eventsPath = path.join(dir, 'events.jsonl')
  const requestPath = path.join(dir, 'request.json')
  const record = (event) => {
    fs.appendFileSync(eventsPath, `${JSON.stringify({ ...event, at: Date.now() })}\n`)
  }
  const force = (target, name, value) => {
    Object.defineProperty(target, name, { value, writable: true, configurable: true })
  }

  const shown = []
  // A spec can answer one real main-process message box at Electron's
  // boundary, without adding an approval bypass to the product.
  const showMessageBox = dialog.showMessageBox.bind(dialog)
  force(dialog, 'showMessageBox', (...args) => {
    const responsePath = path.join(dir, 'message-box-response.json')
    if (!fs.existsSync(responsePath)) return showMessageBox(...args)
    const { response } = JSON.parse(fs.readFileSync(responsePath, 'utf8'))
    fs.rmSync(responsePath)
    const options = args.at(-1)
    if (!Number.isInteger(response) || response < 0 || response >= options.buttons.length) {
      throw new Error('invalid native message-box response')
    }
    record({ type: 'message-box', message: options.message, response })
    return Promise.resolve({ response, checkboxChecked: false })
  })
  // Observe actual request delivery, including an unloaded renderer. This is
  // an Electron transport fixture, not an app-only test command.
  app.on('browser-window-created', (_event, win) => {
    const send = win.webContents.send.bind(win.webContents)
    win.webContents.send = (channel, ...args) => {
      if (channel === 'agent:approval-request' || channel === 'agent:ask-user-request') {
        record({ type: 'decision', channel, id: args[0]?.id, url: win.webContents.getURL() })
      }
      return send(channel, ...args)
    }
  })
  force(Notification, 'isSupported', () => true)
  force(Notification.prototype, 'show', function show() {
    shown.push(this)
    record({ type: 'notification', title: this.title, body: this.body })
  })

  const setBadgeCount = app.setBadgeCount.bind(app)
  force(app, 'setBadgeCount', (count) => {
    const accepted = setBadgeCount(count)
    record({ type: 'badge', requested: count, accepted, reported: app.getBadgeCount() })
    return accepted
  })

  const actions = {
    quit: () => {
      // Record the request before the app's real before-quit path exits.
      setImmediate(() => app.quit())
      return {}
    },
    hide: () => {
      const windows = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed())
      if (windows.length === 0) throw new Error('no window to hide')
      for (const win of windows) win.hide()
      return { visible: windows.map((win) => win.isVisible()) }
    },
    'click-notification': () => {
      const notification = shown.at(-1)
      if (!notification) throw new Error('no notification has been shown')
      notification.emit('click')
      return { title: notification.title }
    },
    close: () => {
      const win = BrowserWindow.getAllWindows().find(
        (candidate) =>
          !candidate.isDestroyed() &&
          candidate.webContents.getURL().includes('/renderer/index.html'),
      )
      if (!win) throw new Error('no main window to close')
      win.close()
      return { destroyed: win.isDestroyed(), visible: !win.isDestroyed() && win.isVisible() }
    },
    activate: () => {
      app.emit('activate')
      return {}
    },
    'window-state': () => {
      const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed())
      if (!win) throw new Error('no window')
      return { visible: win.isVisible(), focused: win.isFocused() }
    },
  }

  const poll = setInterval(() => {
    if (!fs.existsSync(requestPath)) return
    let request
    try {
      request = JSON.parse(fs.readFileSync(requestPath, 'utf8'))
      fs.rmSync(requestPath, { force: true })
    } catch {
      return // partially written; the next tick reads it whole
    }
    const action = actions[request.action]
    try {
      if (!action) throw new Error(`unknown action ${String(request.action)}`)
      record({ type: 'request', id: request.id, action: request.action, ok: true, ...action() })
    } catch (error) {
      record({
        type: 'request',
        id: request.id,
        action: request.action,
        ok: false,
        error: String(error),
      })
    }
  }, 50)
  poll.unref()
}

module.exports = { install }
