import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const base = 'https://openpanel.invalid/OpenPanel/'
const dist = fileURLToPath(new URL('../dist/', import.meta.url))

export async function launchPanel() {
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch({ handleSIGINT: false, handleSIGTERM: false, args: ['--renderer-process-limit=2', '--js-flags=--max-old-space-size=1024'] })
  return openPanel(browser)
}

export async function openPanel(browser) {
  try {
    return { browser, page: await openApp(browser) }
  } catch (error) {
    await browser.close()
    throw error
  }
}

async function openApp(browser) {
  // Resolve only files discovered in the build. No client-supplied path, port or origin.
  const assets = new Map()
  async function index(directory, prefix) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name)
      const url = prefix + encodeURIComponent(entry.name)
      if (entry.isDirectory()) await index(file, url + '/')
      else if (entry.isFile()) assets.set(url, file)
    }
  }
  await index(dist, base)
  assets.set(base, assets.get(base + 'index.html'))
  const context = await browser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } })
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    const file = assets.get(url.origin + url.pathname)
    return file ? route.fulfill({ path: file }) : route.abort()
  })
  // Exercise the app's own upload/download fallback, never native disk pickers.
  await context.addInitScript(() => {
    for (const key of ['showOpenFilePicker', 'showSaveFilePicker']) {
      Object.defineProperty(window, key, { value: undefined })
    }
  })
  const app = await context.newPage()
  app.setDefaultTimeout(4000)
  await app.goto(base)
  await app.getByRole('form', { name: 'Panel configuration' }).waitFor()
  return app
}

export async function observePanel(page, offset = 0) {
  const tree = await page.locator('body').ariaSnapshot()
  const state = await page.evaluate(() => {
    const root = document.querySelector('.openpanel-module-root')
    const visible = selector => [...document.querySelectorAll(selector)].filter(el => el.getClientRects().length)
    return {
      theme: { ...root?.dataset },
      highlighted: visible('.selector-row.is-fluor-hovered').map(e => e.querySelector('input')?.value),
      focus: document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent?.trim().slice(0, 100),
      active: visible('.tab-button.active,.wizard-tabs .active,.result-mode .active,.matrix-view-toggle .active').map(e => e.innerText),
      selections: visible('[role=combobox]').map(e => [document.getElementById(e.getAttribute('aria-labelledby'))?.textContent, e.innerText]),
      dialogs: visible('[role=dialog], [role=alertdialog]').map(e => e.getAttribute('aria-label') || document.getElementById(e.getAttribute('aria-labelledby'))?.textContent),
      fields: visible('input:not([type=file])').map(e => [e.getAttribute('aria-label') || document.getElementById(e.getAttribute('aria-labelledby'))?.textContent || e.placeholder, e.value]),
      sizes: visible('[role=separator]').map(e => [e.getAttribute('aria-label'), e.getAttribute('aria-valuenow')]),
      details: visible('summary').map(e => [e.innerText, e.parentElement.open]),
      links: visible('a[href]').map(e => [e.innerText, e.href]),
      spectra: visible('.spectrum-hit-target').map(e => e.dataset.fluorophore),
      help: visible('[role=tooltip]').filter(e => getComputedStyle(e).visibility === 'visible').map(e => e.textContent.trim()),
    }
  })
  return { ...state, tree: tree.slice(offset, offset + 24000), length: tree.length }
}

// Observe the last committed save in this ephemeral context without exposing
// project contents or making the client guess how long autosave takes.
export async function savedPanel(page) {
  return page.evaluate(async () => {
    const id = localStorage.getItem('openpanel.active-panel-id')
    if (!id || !(await indexedDB.databases()).some(db => db.name === 'openpanel')) return null
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('openpanel')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const read = db.transaction('projects').objectStore('projects').get('panel:' + id)
        read.onerror = () => reject(read.error)
        read.onsuccess = () => {
          const saved = read.result
          resolve(saved ? { name: saved.name, updatedAt: saved.updatedAt } : null)
        }
        db.close()
      }
    })
  })
}
