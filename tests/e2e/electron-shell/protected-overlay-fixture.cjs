'use strict'

// Capture a main-owned WebContentsView at Electron's compositor boundary. A
// WebDriver screenshot of the parent renderer omits this native child surface.
const fs = require('node:fs')
const path = require('node:path')
const { webContents } = require('electron')

function install(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const requestPath = path.join(dir, 'request.json')
  const responsePath = path.join(dir, 'response.json')
  let busy = false

  const poll = setInterval(async () => {
    if (busy || !fs.existsSync(requestPath)) return
    busy = true
    let request
    try {
      request = JSON.parse(fs.readFileSync(requestPath, 'utf8'))
      fs.rmSync(requestPath, { force: true })
      if (
        (request.action !== 'capture' &&
          request.action !== 'evaluate' &&
          request.action !== 'probe') ||
        typeof request.id !== 'string' ||
        (request.surface !== 'prompt' && request.surface !== 'confirmation')
      ) {
        throw new Error('invalid protected overlay fixture request')
      }
      if (request.action === 'evaluate' && typeof request.script !== 'string') {
        throw new Error('missing protected overlay evaluation script')
      }
      const page =
        request.surface === 'prompt' ? 'protected-prompt.html' : 'protected-confirmation.html'
      if (request.action === 'probe') {
        const contents = webContents.getAllWebContents()
        const view = contents.find((contents) => contents.getURL().endsWith(`/renderer/${page}`))
        const open = view
          ? await view
              .executeJavaScript(
                request.surface === 'prompt'
                  ? "!!document.querySelector('#protected-prompt-text')?.value"
                  : "!!document.querySelector('#confirmation-title')?.textContent",
              )
              .catch(() => false)
          : false
        const diagnostics = open
          ? undefined
          : await Promise.all(
              contents.map(async (contents) => {
                const state = await contents
                  .executeJavaScript(`(() => ({
                    ready: document.readyState,
                    title: document.querySelector('#confirmation-title')?.textContent ?? '',
                    bridge: typeof window.protectedConfirmation,
                  }))()`)
                  .catch(() => null)
                return { id: contents.id, url: contents.getURL(), state }
              }),
            )
        fs.writeFileSync(
          responsePath,
          JSON.stringify({ id: request.id, ok: true, value: open, diagnostics }),
        )
        return
      }
      let view
      for (let attempt = 0; attempt < 100 && !view; attempt++) {
        view = webContents
          .getAllWebContents()
          .find((contents) => contents.getURL().endsWith(`/renderer/${page}`))
        if (!view) await new Promise((resolve) => setTimeout(resolve, 50))
      }
      if (!view) throw new Error('protected overlay is not open')
      if (request.action === 'evaluate') {
        const value = await view.executeJavaScript(request.script)
        fs.writeFileSync(responsePath, JSON.stringify({ id: request.id, ok: true, value }))
        return
      }
      const state =
        request.surface === 'prompt'
          ? await view.executeJavaScript(`(() => ({
              title: document.querySelector('h1')?.textContent ?? '',
              dialogVisible: !!document.querySelector('.protected-shell'),
              pickerVisible: false,
              path: '',
              entries: 0,
            }))()`)
          : await view.executeJavaScript(`(() => {
        const dialog = document.querySelector('main[role="dialog"]');
        const picker = document.querySelector('#picker');
        return {
          title: document.querySelector('#confirmation-title')?.textContent ?? '',
          dialogVisible: !!dialog && getComputedStyle(dialog).display !== 'none',
          pickerVisible: !!picker && getComputedStyle(picker).display !== 'none',
          path: document.querySelector('#picker-path')?.value ?? '',
          entries: document.querySelectorAll('.picker-entry').length,
        };
      })()`)
      const image = await view.capturePage()
      fs.writeFileSync(path.join(dir, 'protected-overlay.png'), image.toPNG())
      fs.writeFileSync(responsePath, JSON.stringify({ id: request.id, ok: true, state }))
    } catch (error) {
      if (request?.id) {
        fs.writeFileSync(
          responsePath,
          JSON.stringify({ id: request.id, ok: false, error: String(error) }),
        )
      }
    } finally {
      busy = false
    }
  }, 50)
  poll.unref()

  if (process.env.COPSE_E2E_AUTOCONFIRM === '1') {
    const answered = new Map()
    let deciding = false
    const autoConfirm = setInterval(async () => {
      if (deciding) return
      deciding = true
      try {
        for (const view of webContents.getAllWebContents()) {
          if (!view.getURL().endsWith('/renderer/protected-confirmation.html')) continue
          const page = await view
            .executeJavaScript(`(() => {
              const picker = document.querySelector('#picker');
              const title = document.querySelector('#confirmation-title')?.textContent;
              const step = document.querySelector('#confirmation-page')?.textContent;
              const approve = document.querySelector('#confirmation-approve');
              return picker?.hidden && title && approve && !approve.hidden && !approve.disabled
                ? title + ':' + step : null;
            })()`)
            .catch(() => null)
          if (!page || answered.get(view.id) === page) continue
          answered.set(view.id, page)
          await view
            .executeJavaScript("document.querySelector('#confirmation-approve')?.click()")
            .catch(() => undefined)
        }
      } finally {
        deciding = false
      }
    }, 50)
    autoConfirm.unref()
  }
}

module.exports = { install }
