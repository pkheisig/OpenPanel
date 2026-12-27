import { build, preview } from 'vite'
import { chromium } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { launchPanel, openPanel } from '../scripts/openpanel-browser.mjs'

// Only this test entrypoint can choose fixtures. No fault controls in the tool protocol.
const endpoint = process.env.OPENPANEL_CHECK_BROWSER

function sharedBrowser() {
  if (!/^ws:\/\/127\.0\.0\.1:\d+\/[a-zA-Z0-9-]+$/.test(endpoint)) throw Error('Expected local test browser')
  return chromium.connect(endpoint)
}

async function offline() {
  const server = await preview({
    configFile: false, base: '/OpenPanel/', logLevel: 'silent',
    preview: { host: '127.0.0.1', port: 0, strictPort: true, open: false },
  })
  let browser
  try {
    browser = endpoint ? await sharedBrowser() : await chromium.launch({ args: ['--renderer-process-limit=2', '--js-flags=--max-old-space-size=1024'] })
    const page = await browser.newPage()
    page.setDefaultTimeout(10000)
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/OpenPanel/')
    await page.getByRole('form', { name: 'Panel configuration' }).waitFor()
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await page.context().setOffline(true)
    return { browser, page }
  } catch (error) {
    await browser?.close()
    throw error
  } finally {
    await server.close()
  }
}

export async function fixture(mode) {
  if (mode === 'offline') return offline()
  const { browser, page } = endpoint ? await openPanel(await sharedBrowser()) : await launchPanel()
  if (mode === 'standard') return { browser, page }
  try {
    const failOnce = route => route.fulfill({ status: 503, body: 'Test fixture unavailable' })
    await page.route('**/*aurora_spectra.csv*', failOnce, { times: 1 })
    if (mode === 'retry') {
      await page.route('**/*panel_wizard_brightness.csv*', failOnce, { times: 1 })
    } else {
      const [bundle] = await build({
        configFile: false, base: '/OpenPanel/', logLevel: 'silent',
        define: { 'process.env.NODE_ENV': JSON.stringify('production') },
        build: {
          write: false, minify: false, copyPublicDir: false,
          lib: { entry: 'tests-js/embedded-host.mjs', name: 'Host', formats: ['iife'] },
          rollupOptions: { output: { inlineDynamicImports: true } },
        },
      })
      const script = bundle.output.find(file => file.type === 'chunk' && file.isEntry)
      const css = await readFile('dist-module/package/openpanel.css')
      await page.route('**/host.html', route => route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><link rel="stylesheet" href="host.css"><div id="root"></div><script src="host.js"></script>',
      }))
      await page.route('**/host.css', route => route.fulfill({ contentType: 'text/css', body: css }))
      await page.route('**/host.js', route => route.fulfill({ contentType: 'text/javascript', body: script.code }))
      await page.goto(new URL('host.html', page.url()).href)
    }
    return { browser, page }
  } catch (error) {
    await browser.close()
    throw error
  }
}
