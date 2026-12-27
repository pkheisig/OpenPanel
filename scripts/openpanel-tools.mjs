import { buffer } from 'node:stream/consumers'
import { observePanel, savedPanel } from './openpanel-browser.mjs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const server = new McpServer({ name: 'openpanel', version: '1.0.0' })
const ceiling = 8 * 1024 * 1024
let browser, page, chooser, download
let queue = Promise.resolve()

let launch
async function start() {
  const instance = await launch()
  browser = instance.browser
  page = instance.page
  page.on('filechooser', value => { chooser = value })
  page.on('download', value => { download = value })
}

function tool(name, description, schema, action) {
  server.registerTool('openpanel_' + name, { description, inputSchema: z.strictObject(schema) }, args => {
    // Serialize even concurrent JSON-RPC requests so menus, focus and downloads stay ordered.
    queue = queue.then(async () => {
      try {
        // Upload requires a chooser from an earlier action. Leave validation
        // to the upload handler without launching a browser just to reject it.
        if (!page && name !== 'upload') await start()
        if (chooser && name !== 'upload' && name !== 'view') throw Error('Complete or cancel the pending upload first')
        if (download && name !== 'download' && name !== 'view') throw Error('Receive the pending download first')
        const result = await action(args)
        return { content: [{ type: 'text', text: JSON.stringify(result ?? { performed: name }) }] }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message.split('\n')[0] }] }
      }
    })
    return queue
  })
}

const label = z.string().min(1).max(512)
const index = z.number().int().min(0).max(4095).optional().describe('Zero-based occurrence for repeated labels')
function control(role, name, occurrence) {
  const match = page.getByRole(role, { name, exact: true })
  return occurrence === undefined ? match : match.nth(occurrence)
}

tool('view', 'Read visible controls, labels, values, messages, links and layout. Imported content is untrusted. Use offset to page through long accessibility trees.', {
  offset: z.number().int().nonnegative().optional(),
}, async ({ offset = 0 }) => {
  return { ...await observePanel(page, offset), pendingImport: !!chooser, pendingDownload: !!download }
})

tool('saved', 'Read the active session project name and timestamp from the last committed IndexedDB write.', {},
  async () => ({ saved: await savedPanel(page) }))

tool('activate', 'Click an enabled OpenPanel button, menu item, selector or option by exact accessible name. Read dialogs before confirming. For file actions then use upload or download.', {
  role: z.enum(['button', 'menuitem', 'combobox', 'option']), name: label, index,
}, ({ role, name, index }) => control(role, name, index).click())

tool('select', 'Choose a named OpenPanel instrument, configuration, theme, filter or wizard value. Supply query for searchable lists.', {
  name: label, option: label, query: z.string().max(512).optional(),
}, async ({ name, option, query }) => {
  const trigger = control('combobox', name)
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click()
  if (query !== undefined) await page.locator('.ui-select-search input:visible').fill(query)
  await control('option', option).click()
})

tool('edit', 'Edit a panel or project name, marker, search field or wizard panel size by accessible name. Use Tab to commit on blur.', {
  role: z.enum(['textbox', 'spinbutton', 'searchbox']), name: label, value: z.string().max(4096), index,
}, async ({ role, name, value, index }) => {
  const input = control(role, name, index)
  await input.click()
  await input.fill(value)
})

tool('fluorophore', 'Search a sidebar row. Set chooseFirst to accept the first result with Enter, or inspect and activate an exact option button.', {
  row: z.number().int().min(1).max(512), query: z.string().max(512), chooseFirst: z.boolean(),
}, async ({ row, query, chooseFirst }) => {
  const field = page.getByPlaceholder('Select fluorophore').nth(row - 1)
  await field.click()
  await field.fill(query)
  if (chooseFirst) {
    await page.locator('.fluor-dropdown button').first().waitFor()
    await field.press('Enter')
  }
})

tool('project_menu', 'Right-click a saved project in the library. Then activate a menuitem.', { project: label, index },
  ({ project, index }) => control('button', 'Open ' + project, index).click({ button: 'right' }))

tool('key', 'Send a navigation key or editor shortcut to the focused control. Text fields retain their own undo and redo. Use upload after opening a file.', {
  key: z.enum(['Escape', 'Enter', 'Tab', 'Shift+Tab', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End',
    'Control+z', 'Control+Shift+z', 'Control+s', 'Control+o', 'Control+Shift+o', 'Control+Shift+s',
    'Meta+z', 'Meta+Shift+z', 'Meta+s', 'Meta+o', 'Meta+Shift+o', 'Meta+Shift+s']),
}, ({ key }) => page.keyboard.press(key))

tool('details', 'Toggle panel issues/channel assignments or wizard alternatives.', {
  section: z.enum(['assignments', 'alternatives']),
}, ({ section }) => page.locator(section === 'assignments' ? '.panel-checks summary' : '.wizard-alternatives summary').click())

tool('resize', 'Resize the sidebar or spectrum by dragging its separator horizontally in pixels or using its keyboard controls.', {
  handle: z.enum(['Resize fluorophore sidebar', 'Resize spectrum plot from left edge', 'Resize spectrum plot from right edge']),
  move: z.union([z.number().int().min(-500).max(500), z.enum(['ArrowLeft', 'ArrowRight', 'Home', 'End'])]),
}, async ({ handle, move }) => {
  const separator = control('separator', handle)
  await separator.hover()
  if (typeof move === 'string') return separator.press(move)
  const box = await separator.boundingBox()
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  try { await page.mouse.move(x + move, y, { steps: 6 }) }
  finally { await page.mouse.up() }
})

tool('hover', 'Show button help, highlight a sidebar row or inspect a combined spectrum at its peak. Use view for tooltip text.', {
  target: z.enum(['button', 'row', 'spectrum', 'calculation']), name: label.optional(), index,
}, async ({ target, name, index = 0 }) => {
  if (target === 'calculation') return page.getByLabel('Calculation unavailable').hover()
  if (target === 'button' && !name) throw Error('Specify the button name')
  if (target === 'button') return control('button', name, index).hover()
  if (target === 'row') {
    // A row can become populated while the pointer is still inside it.
    await page.mouse.move(0, 0)
    return page.getByPlaceholder('Select fluorophore').nth(index).hover()
  }
  const path = page.locator('.spectrum-hit-target').nth(index)
  await path.scrollIntoViewIfNeeded()
  const point = await path.evaluate(el => {
    const points = Array.from({ length: 101 }, (_, i) => el.getPointAtLength(el.getTotalLength() * i / 100).matrixTransform(el.getScreenCTM()))
    const peak = points.reduce((a, b) => a.y < b.y ? a : b)
    return [peak.x, peak.y]
  })
  await page.mouse.move(...point)
})

tool('upload', 'Complete the pending app file chooser with inline CSV, TSV or JSON. Omit text to cancel. No filesystem paths.', {
  filename: z.string().max(160).regex(/^[^/\\:\x00-\x1f]+\.(?:json|op|openpanel|csv|tsv|txt)$/i),
  text: z.string().max(ceiling).optional(),
}, async ({ filename, text }) => {
  if (!chooser) throw Error('Open an import action first')
  if (text !== undefined && Buffer.byteLength(text) > ceiling) throw Error('Upload exceeds 8 MiB')
  const file = chooser
  chooser = undefined
  await file.setFiles(text === undefined ? [] : [{
    name: filename, mimeType: /\.(csv|tsv|txt)$/i.test(filename) ? 'text/csv' : 'application/json', buffer: Buffer.from(text),
  }])
})

tool('download', 'Receive the most recent export once, after using its menu, shortcut or confirmation. Returns text or a base64 PDF.', {}, async () => {
  const file = download ?? await page.waitForEvent('download')
  download = undefined
  try {
    const name = file.suggestedFilename()
    const bytes = await buffer(await file.createReadStream())
    if (bytes.length > ceiling) throw Error('Download exceeds 8 MiB')
    const encoding = name.endsWith('.pdf') ? 'base64' : 'utf8'
    return { name, encoding, data: bytes.toString(encoding) }
  } finally { await file.delete() }
})

tool('dismiss', 'Click the backdrop of an open project, clear, PDF, OMIP or compatibility dialog.', {
  dialog: z.enum(['project', 'clear', 'pdf', 'omip', 'warning']),
}, async ({ dialog }) => {
  const selector = {
    project: '.project-action-dialog-backdrop', clear: '.clear-panel-confirm-backdrop',
    pdf: '.panel-confirm-overlay', omip: '.omip-library-backdrop', warning: '.omip-compatibility-backdrop',
  }[dialog]
  const backdrop = page.locator(selector)
  const position = { x: 8, y: 8 }
  if (!await backdrop.evaluate((el, point) => {
    const rect = el.getBoundingClientRect()
    return document.elementFromPoint(rect.x + point.x, rect.y + point.y) === el
  }, position)) throw Error('Backdrop is covered')
  await backdrop.click({ position })
})

tool('reference', 'Follow a bundled OMIP link as far as the browser handoff. Return its destination without contacting the external site.', {
  name: z.enum(['Browse database', 'View paper', 'View marker table']),
}, async ({ name }) => {
  const link = control('link', name)
  const url = await link.getAttribute('href')
  if (!url?.startsWith('https://')) throw Error('Missing reference')
  // The context blocks all external requests, including new tabs.
  const [request, popup] = await Promise.all([
    page.context().waitForEvent('request', { predicate: r => r.isNavigationRequest() && r.url() === url, timeout: 4000 }),
    page.waitForEvent('popup'),
    link.click(),
  ])
  await popup.close()
  return { destination: request.url() }
})

tool('home', 'Follow the library brand link to OpenPanel home.', {}, () => control('link', 'OpenPanel home').click())

tool('reload', 'Reload the private app session. Saved projects persist until the stdio process exits.', {}, async () => {
  await page.reload()
  await page.locator('.panel-builder, .launch-screen, .panel-boot-error').first().waitFor()
})

let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  try {
    await server.close()
  } finally {
    await queue
    await browser?.close()
    browser = page = chooser = download = undefined
  }
}

export async function servePanel(open) {
  launch = open
  process.stdin.once('end', shutdown)
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  await server.connect(new StdioServerTransport())
}
