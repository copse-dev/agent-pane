"""Optional browser leg of mcp-get-time.test.ts.

With Python Playwright and sandbox-capable Chromium installed, extract only
package/dist/mcp-app.html from @modelcontextprotocol/server-basic-vanillajs
2.0.3 and run COPSE_GET_TIME_HTML=/absolute/path/to/mcp-app.html pnpm test -- mcp-get-time.
The digest is checked before rendering. Captures go to .tmp/get-time/.
"""
import hashlib
import json
import shutil
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

fixture = json.loads(input())
digest = hashlib.sha256(fixture["html"].encode()).hexdigest()
if digest != "bd332aada2a5aff326101e9069840bf62fb6b9eaad413496e655b09d735a5e53":
    raise ValueError("Unrecognized Get Time build")


def refresh():
    print("refresh", flush=True)
    return json.loads(input())


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(
        executable_path=shutil.which("chromium"), chromium_sandbox=True,
        args=["--disable-background-networking", "--disable-component-update"],
    )
    context = browser.new_context(
        viewport={"width": 780, "height": 550}, service_workers="block",
        accept_downloads=False, offline=True, permissions=[],
    )
    context.route("**/*", lambda route: route.abort())
    page = context.new_page()
    page.set_default_timeout(5000)
    page.set_content("""<!doctype html>
      <meta http-equiv="Content-Security-Policy"
            content="default-src 'none'; frame-src 'self' about:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
      <p style="font: 15px system-ui; margin: 16px" id="fallback"></p>
      <iframe sandbox="allow-scripts" title="Get Time" width="760" height="480" style="border:none"></iframe>""")

    page.evaluate("""({html,result}) => {
      window.queue = []
      const fallback = document.querySelector('#fallback')
      fallback.textContent = 'Original tool result · ' + result.content[0].text
      const frame = document.querySelector('iframe')
      let stage = 'new'
      const send = body => frame.contentWindow.postMessage({jsonrpc:'2.0',...body}, '*')
      window.addEventListener('message', e => {
        if (e.source !== frame.contentWindow || e.origin !== 'null') return
        const {jsonrpc,method,id,params} = e.data ?? {}
        if (jsonrpc !== '2.0') return
        if (stage === 'new' && method === 'ui/initialize' && params.protocolVersion === '2026-01-26') {
          stage = 'starting'
          send({id,result:{protocolVersion:'2026-01-26',hostInfo:{name:'fixture',version:'1'},
            hostCapabilities:{serverTools:{}},hostContext:{theme:'light',displayMode:'inline'}}})
        } else if (stage === 'starting' && method === 'ui/notifications/initialized') {
          stage = 'ready'
          send({method:'ui/notifications/tool-input',params:{arguments:{}}})
          send({method:'ui/notifications/tool-result',params:result})
        } else if (stage === 'ready' && method === 'tools/call' && params?.name === 'get-time'
                   && JSON.stringify(params.arguments) === '{}') {
          stage = 'pending'
          window.queue.push(response => {
            stage = 'ready'
            fallback.textContent = 'Original tool result · ' + result.content[0].text
              + (response.error ? ' · Refresh declined' : ' · Refresh approved')
            send({id,...response})
          })
        } else if (id !== undefined && method) {
          send({id,error:{code:-32601,message:'Unsupported request'}})
        }
      })
      frame.srcdoc = html
    }""", fixture)
    app = page.frame_locator("iframe")
    clock = app.locator("#server-time")
    expect(clock).to_have_text(fixture["result"]["structuredContent"]["time"])
    out = Path(".tmp/get-time")
    out.mkdir(parents=True, exist_ok=True)
    for label in ["declined", "approved"]:
        app.locator("#get-time-btn").click()
        page.wait_for_function("window.queue.length === 1")
        reply = refresh()
        page.evaluate("reply => window.queue.shift()(reply)", reply)
        if label == "approved":
            expect(clock).to_have_text(reply["result"]["structuredContent"]["time"])
        else:
            expect(clock).to_have_text("[ERROR]")
        expect(page.locator("#fallback")).to_contain_text(fixture["result"]["content"][0]["text"])
        page.screenshot(path=out / (label + ".png"))
    context.close()
    browser.close()
