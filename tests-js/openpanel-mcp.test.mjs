import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { buffer } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { expect } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { together } from '../scripts/together.mjs'
import { observePanel, savedPanel } from '../scripts/openpanel-browser.mjs'

const serverPath = fileURLToPath(new URL('../scripts/openpanel-mcp.mjs', import.meta.url))

const endpoint = process.env.OPENPANEL_CHECK_BROWSER

async function connect(mode) {
  const args = mode ? ['tests-js/fixture-server.mjs', mode] : [serverPath]
  const env = mode && endpoint ? { OPENPANEL_CHECK_BROWSER: endpoint } : undefined
  const client = new Client({ name: 'openpanel-check', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args, env }))
  async function call(tool, args = {}) {
    const response = await client.callTool({ name: 'openpanel_' + tool, arguments: args })
    if (response.isError) throw Error(tool + ': ' + response.content[0].text)
    return JSON.parse(response.content[0].text)
  }
  return { client, call }
}

test('stdio rejects unknown controls, paths and unrequested file access', async t => {
  const { client, call } = await connect()
  t.after(() => client.close())
  const { tools } = await client.listTools()
  assert.ok(tools.some(tool => tool.name === 'openpanel_view'))
  await assert.rejects(call('view', { url: 'https://example.invalid' }), /invalid|unrecognized/i)
  await assert.rejects(call('activate', { role: 'link', name: 'OpenPanel home' }), /invalid/i)
  await assert.rejects(call('key', { key: 'Control+v' }), /invalid/i)
  await assert.rejects(call('upload', { filename: '../test.csv', text: '' }), /invalid/i)
  await assert.rejects(call('upload', { filename: 'test.csv', text: '' }), /import action/)
})

// Independent input paths. Only the observations and the expected outcomes are shared.
function direct({ browser, page }) {
  let chooser, download
  page.on('filechooser', value => { chooser = value })
  page.on('download', value => { download = value })
  const button = (name, role = 'button') => page.getByRole(role, { name, exact: true })
  const input = {
    saved: async () => ({ saved: await savedPanel(page) }),
    view: async () => ({ ...await observePanel(page), pendingImport: !!chooser, pendingDownload: !!download }),
    activate: async ({ role, name, index }) => {
      // Compare native keyboard activation with the MCP pointer path.
      const target = button(name, role).nth(index ?? 0)
      await expect(target).toBeEnabled()
      await target.press('Enter')
    },
    dismiss: ({ dialog }) => dialog === 'warning'
      ? page.locator('.omip-compatibility-backdrop').click({ position: { x: 20, y: 20 } })
      : page.mouse.click(8, 8),
    reference: async ({ name }) => {
      const link = button(name, 'link')
      const destination = await link.getAttribute('href')
      const opened = page.waitForEvent('popup')
      await link.click()
      await (await opened).close()
      return { destination }
    },
    home: () => button('OpenPanel home', 'link').click(),
    edit: ({ role, name, value }) => button(name, role).fill(value),
    key: ({ key }) => page.keyboard.press(key),
    select: async ({ name, option, query }) => {
      await button(name, 'combobox').press('Enter')
      if (query) await page.locator('.ui-select-search input').fill(query)
      await button(option, 'option').press('Enter')
    },
    fluorophore: async ({ row, query, chooseFirst }) => {
      const field = page.getByPlaceholder('Select fluorophore').nth(row - 1)
      await field.fill(query)
      if (chooseFirst) await field.press('Enter')
    },
    project_menu: ({ project }) => button('Open ' + project).click({ button: 'right' }),
    details: ({ section }) => page.locator(section === 'assignments' ? '.panel-checks summary' : '.wizard-alternatives summary').click(),
    reload: async () => { await page.reload() },
    upload: async ({ filename, text }) => {
      await chooser.setFiles(text === undefined ? [] : [{ name: filename, mimeType: filename.endsWith('.csv') ? 'text/csv' : 'application/json', buffer: Buffer.from(text) }])
      chooser = undefined
    },
    download: async () => {
      const file = download ?? await page.waitForEvent('download')
      download = undefined
      const name = file.suggestedFilename()
      return { name, data: (await buffer(await file.createReadStream())).toString(name.endsWith('.pdf') ? 'base64' : 'utf8') }
    },
    resize: async ({ handle, move }) => {
      const separator = button(handle, 'separator')
      if (typeof move === 'string') return separator.press(move)
      await separator.scrollIntoViewIfNeeded()
      const box = await separator.boundingBox()
      const x = box.x + box.width / 2, y = box.y + box.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + move, y, { steps: 4 })
      await page.mouse.up()
    },
    hover: async ({ target, name, index }) => {
      if (target === 'calculation') return page.getByLabel('Calculation unavailable').hover()
      if (target === 'button') return button(name).focus()
      if (target === 'row') return page.getByPlaceholder('Select fluorophore').nth(index).hover()
      const [x, y] = await page.locator('.spectrum-hit-target').nth(index).evaluate(path => {
        let best
        for (let i = 0; i <= 200; i++) {
          const point = path.getPointAtLength(path.getTotalLength() * i / 200).matrixTransform(path.getScreenCTM())
          if (!best || point.y < best.y) best = point
        }
        return [best.x, best.y]
      })
      await page.mouse.move(x, y)
    },
  }
  return { call: (name, args) => input[name](args), close: () => browser.close() }
}

async function exercise(call) {
  const results = []
  const view = () => call('view')
  async function see(id, tool, check) {
    const until = Date.now() + 8000
    do {
      const state = await view()
      const effect = check(state)
      if (effect) {
        results.push({ id, tool, effect })
        return state
      }
      await delay(50)
    } while (Date.now() < until)
    throw Error('Missing effect for ' + id + ' ' + JSON.stringify((await view()).fields).slice(-200))
  }
  const click = (name, role = 'button', index) => call('activate', { name, role, index })
  const menu = name => click(name, 'menuitem')
  const key = key => call('key', { key })
  const edit = (name, value, role = 'textbox') => call('edit', { name, value, role })
  const select = async (id, name, option, query) => {
    await call('select', { name, option, query })
    await see(id, 'select', s => s.selections.find(([label, value]) => label === name && value.trim() === option))
  }
  const tree = text => s => s.tree.includes(text) && text
  const absent = text => s => !s.tree.includes(text) && 'closed ' + text
  const field = (name, value) => s => s.fields.find(([label, text]) => label === name && text === value)
  const dialog = name => s => s.dialogs.includes(name) && name
  const act = async (id, name, check) => { await click(name); await see(id, 'activate', check) }
  const file = async (id, match) => {
    const { data } = await call('download')
    assert.match(data, match, id)
    results.push({ id, tool: 'download', effect: String(match) })
    return data
  }
  const config = async () => {
    await select('library.instrument', 'CYTOMETER', 'Cytek Aurora')
    await select('library.configuration', 'DETECTOR CONFIGURATION', 'Aurora 5L: UV/V/B/YG/R')
  }

  await edit('Panel name', 'Disposable')
  await call('home')
  await see('library.home', 'home', s => s.fields.some(([k,v]) => k === 'Panel name' && v !== 'Disposable') && 'form reset')
  await act('theme.open', 'Theme settings', dialog('Theme settings'))
  await select('theme.style', 'Style', 'Bauhaus')
  await select('theme.palette', 'Palette', 'Rose')
  await select('theme.dark', 'Appearance', 'Dark')
  await see('theme.applied', 'view', s => s.theme.openpanelAppearance === 'dark' && s.theme.openpanelPalette === 'rose' && 'dark rose')
  await select('theme.system', 'Appearance', 'System')
  await select('theme.light', 'Appearance', 'Light')
  await act('theme.close', 'Close theme settings', s => !s.dialogs.length && 'closed')
  await edit('Panel name', 'Audit')
  await see('library.name', 'edit', field('Panel name', 'Audit'))
  await config()
  await act('library.build', 'Build panel', tree('Open panel wizard'))
  await edit('Panel name', 'Example')
  await key('Tab')
  await see('editor.rename', 'edit', field('Panel name', 'Example'))
  await call('fluorophore', { row: 1, query: 'Alexa Fluor 488', chooseFirst: true })
  await see('editor.accept-first', 'fluorophore', tree('Marker for Alexa Fluor 488'))
  await call('hover', { target: 'row', index: 0 })
  await see('editor.highlight', 'hover', s => s.highlighted[0] === 'Alexa Fluor 488' && s.highlighted[0])
  await call('hover', { target: 'spectrum', index: 0 })
  await see('editor.spectrum-tooltip', 'hover', s => s.help.includes('Alexa Fluor 488') && 'Alexa Fluor 488')
  await call('details', { section: 'assignments' })
  await see('editor.issues', 'details', tree('Missing marker'))
  await edit('Marker for Alexa Fluor 488', 'Marker A')
  await see('editor.marker', 'edit', field('Marker for Alexa Fluor 488', 'Marker A'))
  await call('details', { section: 'assignments' })
  await see('editor.collapse-assignments', 'details', s => s.details.some(([label, open]) => label === 'Channel assignments' && !open) && 'closed')
  await call('details', { section: 'assignments' })
  await see('editor.assignments', 'details', tree('Marker A · Alexa Fluor 488'))
  await call('fluorophore', { row: 2, query: 'APC', chooseFirst: false })
  await see('editor.search', 'fluorophore', tree('button "APC"'))
  await act('editor.choose', 'APC', tree('Marker for APC'))
  await edit('Marker for APC', 'Marker B')
  await act('editor.collapse', 'Hide fluorophore sidebar', tree('Show fluorophore sidebar'))
  await act('editor.expand', 'Show fluorophore sidebar', tree('Hide fluorophore sidebar'))
  const rows = s => s.fields.filter(([k]) => k === 'Select fluorophore').length
  const count = rows(await view())
  await click('Remove fluorophore row', 'button', 2)
  await see('editor.remove-row', 'activate', s => rows(s) === count - 1 && count - 1)
  await act('editor.add-row', 'Add fluorophore row', s => rows(s) === count && count)
  for (const [id, handle] of [['sidebar', 'Resize fluorophore sidebar'], ['left', 'Resize spectrum plot from left edge'], ['right', 'Resize spectrum plot from right edge']]) {
    const size = s => s.sizes.find(([name]) => name === handle)?.[1]
    for (const move of [id === 'right' ? -60 : 60, id === 'left' ? 'ArrowRight' : 'ArrowLeft']) {
      const before = size(await view())
      await call('resize', { handle, move })
      await see('editor.' + id + (typeof move === 'string' ? '-key' : '-drag'), 'resize', s => size(s) && size(s) !== before && Math.sign(Number(size(s)) - Number(before)))
    }
  }
  for (const name of ['Increase', 'Decrease']) {
    const before = (await view()).sizes
    await act('editor.' + name.toLowerCase(), name + ' plot size', s => s.sizes.some(([k,v],i) => k.includes('spectrum') && v !== before[i][1]) && name)
  }
  for (const name of ['SIMILARITY', 'Hotspot', 'Similarity', 'SPECTRA', 'PANEL']) {
    await act('views.' + name, name, s => s.active.includes(name) && name)
  }
  await act('editor.clear-dialog', 'Clear project panel', dialog('Clear the panel?'))
  await call('dismiss', { dialog: 'clear' })
  await see('editor.backdrop', 'dismiss', s => !s.dialogs.length && tree('Marker for APC')(s))
  await click('Clear project panel')
  await act('editor.cancel-clear', 'Cancel', s => !s.dialogs.length && tree('Marker for APC')(s))
  await click('Clear project panel')
  await act('editor.clear', 'Clear panel', tree('(0 colors)'))
  // The color count changes before the async restore releases the history controls.
  // Wait for the next action to be enabled before sending a single shortcut.
  const restored = (count, next) => s => s.tree.split('\n').some(line =>
    line.includes('button "' + next + ' last edit"') && !line.includes('[disabled]'),
  ) && tree(count)(s)
  const undone = restored('(2 colors)', 'Redo')
  const redone = restored('(0 colors)', 'Undo')
  await act('editor.undo', 'Undo last edit', undone)
  await act('editor.redo', 'Redo last edit', redone)
  for (const [shortcut, expected] of [['Control+z', undone], ['Control+Shift+z', redone], ['Control+z', undone]]) {
    await key(shortcut)
    await see('shortcut.' + shortcut, 'key', expected)
  }
  await edit('Panel name', 'Saved by shortcut')
  await key('Control+s')
  const deadline = Date.now() + 5000
  while ((await call('saved')).saved?.name !== 'Saved by shortcut') {
    assert.ok(Date.now() < deadline, 'Save did not commit')
    await delay(25)
  }
  await call('reload')
  await see('shortcut.save', 'key', field('Panel name', 'Saved by shortcut'))
  await edit('Panel name', 'Example')
  await key('Tab')
  await see('editor.reopen', 'reload', field('Marker for APC', 'Marker B'))
  await act('files.export-menu', 'Export', tree('Export panel CSV'))
  await menu('Export panel CSV')
  const csv = await file('files.csv-out', /"Marker B","APC"/)
  await click('Export')
  await menu('Export project')
  const project = await file('files.project-out', /Marker B/)
  await click('Export')
  await menu('Export OpenSuite panel')
  const exchange = await file('files.exchange-out', /Marker B/)
  await key('Control+Shift+s')
  await file('shortcut.export', /Marker B/)
  await act('files.pdf-dialog', 'Export overview PDF', dialog('Generate PDF report for panel?'))
  await call('dismiss', { dialog: 'pdf' })
  await see('files.backdrop', 'dismiss', s => !s.dialogs.length && 'closed')
  await click('Export overview PDF')
  await act('files.pdf-cancel', 'Cancel', s => !s.dialogs.length && 'closed')
  await click('Export overview PDF')
  await click('Generate PDF')
  await file('files.pdf', /^JVBER/)
  await act('files.import-menu', 'Import', tree('Import panel CSV'))
  await key('Escape')
  await see('files.dismiss-menu', 'key', absent('Import panel CSV'))
  for (const [action, filename, text, id] of [
    ['Import panel CSV', 'sample.csv', csv.replace('Marker B', 'Marker C'), 'csv'],
    ['Import OpenSuite panel', 'sample.opensuite.json', exchange, 'exchange'],
    ['Import project', 'sample_OpenPanel.json', project, 'project'],
    ['Control+o', 'sample_OpenPanel.json', project, 'shortcut-project'],
    ['Control+Shift+o', 'sample.opensuite.json', exchange, 'shortcut-exchange'],
  ]) {
    if (id !== 'csv') {
      await edit('Marker for APC', 'Changed')
      await key('Tab')
    }
    if (action.startsWith('Control')) await key(action)
    else { await click('Import'); await menu(action) }
    await see('files.' + id + '-chooser', action.startsWith('Control') ? 'key' : 'activate', s => s.pendingImport && 'file chooser')
    await call('upload', { filename, text })
    await see('files.' + id + '-in', 'upload', field('Marker for APC', id === 'csv' ? 'Marker C' : 'Marker B'))
  }
  await act('editor.theme', 'Theme settings', dialog('Theme settings'))
  await select('editor.dark', 'Appearance', 'Dark')
  await click('Close theme settings')
  await act('editor.library', 'Open panel library', tree('Build panel'))
  await click('Theme settings')
  await key('Escape')
  await see('theme.escape', 'key', s => !s.dialogs.length && s.theme.openpanelAppearance === 'dark' && 'dark')
  await act('library.actions', 'Project actions for Example', tree('menuitem "Rename"'))
  await key('Escape')
  await see('library.menu-escape', 'key', absent('menuitem "Rename"'))
  await click('Project actions for Example')
  await menu('Rename')
  await act('library.rename-cancel', 'Cancel', s => !s.dialogs.length && tree('Open Example')(s))
  await click('Project actions for Example')
  await menu('Rename')
  await see('library.rename-dialog', 'activate', dialog('Rename project'))
  await edit('Project name', 'Saved')
  await act('library.rename', 'Save name', tree('Open Saved'))
  await call('project_menu', { project: 'Saved' })
  await see('library.context', 'project_menu', tree('menuitem "Export project"'))
  await menu('Export project')
  await file('library.export', /Marker B/)
  await call('project_menu', { project: 'Saved' })
  await menu('Duplicate')
  await see('library.duplicate', 'activate', tree('Open Saved copy'))
  await click('Order projects', 'combobox')
  await key('Escape')
  await see('select.escape', 'key', absent('option "Oldest created"'))
  await click('Order projects', 'combobox')
  await key('End')
  await see('select.end', 'key', s => s.focus === 'Name A–Z' && s.focus)
  await key('Home')
  await see('select.home', 'key', s => s.focus === 'Newest created' && s.focus)
  await key('ArrowDown')
  await see('select.next', 'key', s => s.focus === 'Oldest created' && s.focus)
  await key('ArrowUp')
  await see('select.previous', 'key', s => s.focus === 'Newest created' && s.focus)
  await key('Enter')
  await see('select.accept', 'key', absent('option "Oldest created"'))
  await select('library.order', 'Order projects', 'Name A–Z')
  await call('project_menu', { project: 'Saved copy' })
  await menu('Archive')
  await see('library.archive', 'activate', tree('Archived 1'))
  await act('library.disclose', 'Archived 1', tree('Open Saved copy'))
  await call('project_menu', { project: 'Saved copy' })
  await menu('Restore')
  await see('library.restore', 'activate', tree('Archived 0'))
  await call('project_menu', { project: 'Saved copy' })
  await menu('Delete')
  await see('library.delete-dialog', 'activate', dialog('Delete Saved copy?'))
  await call('dismiss', { dialog: 'project' })
  await see('library.backdrop', 'dismiss', s => !s.dialogs.length && tree('Open Saved copy')(s))
  await call('project_menu', { project: 'Saved copy' })
  await menu('Delete')
  await act('library.cancel-delete', 'Cancel', s => !s.dialogs.length && tree('Open Saved copy')(s))
  await call('project_menu', { project: 'Saved copy' })
  await menu('Delete')
  await act('library.delete', 'Delete project', absent('Open Saved copy'))
  await act('library.fold', 'Archived 0', s => s.tree.includes('Archived 0') && !s.tree.includes('Archived 0" [expanded]') && 'collapsed')
  await act('library.reopen', 'Open Saved', field('Marker for APC', 'Marker B'))
  await key('Escape')
  await see('shortcut.exit', 'key', tree('Build panel'))
  await click('Import project')
  await see('library.import-dialog', 'activate', s => s.pendingImport && 'file chooser')
  await call('upload', { filename: 'cancel.json' })
  await see('files.cancel-import', 'upload', s => !s.pendingImport && tree('Build panel')(s))
  await click('Import project')
  await see('library.import-dialog', 'activate', s => s.pendingImport && 'file chooser')
  await call('upload', { filename: 'Imported_OpenPanel.json', text: project })
  await see('library.import', 'upload', field('Panel name', 'Imported'))
  await click('Open panel library')
  const cards = await see('library.imported-card', 'view', tree('Open Imported'))
  const title = cards.tree.split('\n').find(line => line.includes('button "Saved '))?.split('"')[1]
  assert.ok(title, 'project title includes its timestamp')
  await act('library.title', title, field('Panel name', 'Saved'))
  await click('Open panel library')
  await select('library.configuration-free', 'CYTOMETER', 'Thermo Fisher Attune Xenith')
  await act('library.build-configuration-free', 'Build panel', tree('Open panel wizard'))
  await click('Open panel library')
  await select('library.conventional', 'CYTOMETER', 'BD Accuri C6 Plus')
  await select('library.conventional-config', 'DETECTOR CONFIGURATION', 'BD Accuri C6 Plus: standard 3-blue/1-red')
  await click('Build panel')
  await call('fluorophore', { row: 1, query: 'FITC', chooseFirst: true })
  await act('views.peaks', 'PEAKS', s => s.active.includes('PEAKS') && 'PEAKS')
  await click('Open panel library')
  await config()
  await act('omip.open', 'Use OMIP', dialog('OMIP Library'))
  await call('dismiss', { dialog: 'omip' })
  await see('omip.backdrop', 'dismiss', s => !s.dialogs.length && 'closed')
  await click('Use OMIP')
  await act('omip.close', 'Close OMIP Library', s => !s.dialogs.length && 'closed')
  await click('Use OMIP')
  for (const [label, value] of [['Species', 'Human'], ['Method', 'Conventional'], ['Cell type', 'Platelets'], ['Availability', 'Editable templates'], ['Year', '2025']]) {
    await select('omip.' + label, label, value)
    await click('Clear')
    await see('omip.clear', 'activate', tree('113 of 113 panels'))
  }
  await click('Preview OMIP-120')
  await click('Create panel from OMIP')
  await see('omip.warning', 'activate', dialog('Warning'))
  await key('Escape')
  await see('omip.layer-escape', 'key', s => !s.dialogs.includes('Warning') && dialog('OMIP-120')(s))
  await key('Escape')
  await see('omip.preview-escape', 'key', s => !s.dialogs.length && 'closed')
  await click('Use OMIP')
  await click('Preview OMIP-120')
  await click('Create panel from OMIP')
  await act('omip.recommended', 'Use recommended config', field('Panel name', 'OMIP-120'))
  await click('Open panel library')
  await config()
  await click('Use OMIP')
  const reference = async (id, name, url) => {
    const { destination } = await call('reference', { name })
    assert.equal(destination, url)
    results.push({ id: 'omip.' + id, tool: 'reference', effect: destination })
  }
  await reference('database', 'Browse database', 'https://isac-net.org/omip-and-flow-repository-database/')
  await edit('Search OMIP Library', 'OMIP-097', 'searchbox')
  await see('omip.search', 'edit', tree('1 of 113 panels'))
  await act('omip.preview', 'Preview OMIP-097', dialog('OMIP-097'))
  await reference('paper', 'View paper', 'https://pubmed.ncbi.nlm.nih.gov/37786346/')
  await reference('table', 'View marker table', 'https://app.fluorofinder.com/omips/130')
  await act('omip.back', 'Back to OMIP Library', dialog('OMIP Library'))
  await click('Preview OMIP-097')
  await act('omip.apply', 'Create panel from OMIP', dialog('Warning'))
  await call('dismiss', { dialog: 'warning' })
  await see('omip.warning-backdrop', 'dismiss', s => !s.dialogs.includes('Warning') && dialog('OMIP-097')(s))
  await click('Create panel from OMIP')
  await act('omip.cancel', 'Cancel', s => !s.dialogs.includes('Warning') && dialog('OMIP-097')(s))
  await click('Create panel from OMIP')
  await act('omip.current', 'Use current config', tree('(16 colors)'))
  await act('wizard.open', 'Open panel wizard', dialog('Panel wizard'))
  const step = async (id, part, check) => {
    const state = await view()
    const name = state.tree.split('\n').find(line => line.includes('button "') && line.includes(part))?.split('"')[1]
    assert.ok(name, part)
    await act('wizard.' + id, name, check)
  }
  await step('co-expression', 'Co-expression', tree('Auto-fill'))
  await step('recommendations', 'Recommendations', tree('Calculate recommendations'))
  await call('hover', { target: 'calculation' })
  await see('wizard.blocked-help', 'hover', s => s.help.find(text => text.includes('already matches the project')))
  await step('setup', 'Marker setup', tree('Marker 1 name'))
  await act('wizard.clear-dialog', 'Clear', dialog('Clear the panel?'))
  await act('wizard.cancel-clear', 'Cancel', s => !s.dialogs.includes('Clear the panel?') && tree('(16 colors)')(s))
  await click('Clear')
  await key('Escape')
  await see('wizard.escape-clear', 'key', s => !s.dialogs.includes('Clear the panel?') && dialog('Panel wizard')(s))
  await key('Escape')
  await see('wizard.escape', 'key', s => !s.dialogs.length && tree('(16 colors)')(s))
  await click('Open panel wizard')
  await click('Clear')
  // The sidebar clears before the asynchronous save and wizard reset finish.
  // Wait for the new marker setup before editing the size in either driver.
  await act('wizard.clear', 'Clear panel', s =>
    !s.dialogs.includes('Clear the panel?') &&
    s.selections.some(([name, value]) => name === 'Marker 1 name' && value.trim() === 'Select marker') &&
    tree('(0 colors)')(s))
  await edit('Panel size', '3', 'spinbutton')
  const size = n => s => field('Panel size', String(n))(s)
  await see('wizard.size', 'edit', size(3))
  await act('wizard.increase', 'Increase panel size', size(4))
  await act('wizard.decrease', 'Decrease panel size', size(3))
  await click('Marker 1 name', 'combobox')
  await edit('Search or enter marker', 'Audit Marker', 'searchbox')
  await click('Use “Audit Marker”', 'option')
  await see('wizard.custom', 'activate', s => s.selections.find(([label,value]) => label === 'Marker 1 name' && value === 'Audit Marker'))
  for (const [i, marker] of ['CD3','CD4','CD8'].entries()) {
    await select('wizard.marker', 'Marker ' + (i + 1) + ' name', marker, marker)
  }
  await select('wizard.density', 'Antigen density for marker 1', 'High')
  await select('wizard.color', 'Color for marker 1', 'FITC', 'FITC')
  await step('co-expression', 'Co-expression', tree('Auto-fill'))
  await act('wizard.cell', 'CD3 and CD4 co-expression: Medium', tree('CD3 and CD4 co-expression: High'))
  await act('wizard.auto-fill', 'Auto-fill', dialog('Auto-fill co-expression'))
  await act('wizard.close-context', 'Close', s => !s.dialogs.includes('Auto-fill co-expression') && 'closed')
  await click('Auto-fill')
  for (const [label, value] of [['Species','Mouse'], ['Tissue','Spleen'], ['Population','T cells'], ['Condition','Inflammatory']]) {
    await select('wizard.' + label, label, value)
  }
  await act('wizard.fill', 'Fill matrix', s => !s.dialogs.includes('Auto-fill co-expression') && tree('co-expression:')(s))
  await step('setup', 'Marker setup', tree('Marker 1 name'))
  await step('recommendations', 'Recommendations', tree('Calculate recommendations'))
  await act('wizard.calculate', 'Calculate recommendations', tree('Apply 3-color panel'))
  await act('wizard.best-fit', 'Best spectral fit', s => s.active.includes('Best spectral fit') && 'best fit')
  await act('wizard.recommended', 'Recommended', s => s.active.includes('Recommended') && 'recommended')
  await select('wizard.sort', 'Sort ranked colors', 'Availability')
  await call('details', { section: 'alternatives' })
  await see('wizard.alternatives', 'details', s => s.details.some(([n,v]) => n.includes('Other fluorophores') && v) && 'expanded')
  for (const name of ['About panel wizard calculations', 'How recommendation score is calculated', 'How alternative score is calculated']) {
    await call('hover', { target: 'button', name })
    await see('wizard.' + name, 'hover', s => s.help.find(text => text.includes(name.startsWith('About') ? 'use antigen density' : 'availability is weighted most strongly')))
  }
  await click('Recalculate')
  await see('wizard.recalculate', 'activate', tree('Apply 3-color panel'))
  await act('wizard.close', 'Close panel wizard', s => !s.dialogs.length && 'closed')
  await click('Open panel wizard')
  await see('wizard.resume', 'activate', tree('Apply 3-color panel'))
  await act('wizard.apply', 'Apply 3-color panel', tree('(3 colors)'))
  return results
}

async function compare(mode, exercise) {
  const { fixture } = await import('./panel-fixtures.mjs')
  async function ui() {
    const { call, close } = direct(await fixture(mode))
    return exercise(call).finally(close)
  }
  async function stdio() {
    const { call, client } = await connect(mode === 'standard' && !endpoint ? undefined : mode)
    return exercise(call).finally(() => client.close())
  }

  // With the shared browser each side owns an isolated context. Standalone
  // runs launch their own browsers, so keep those serial.
  const [expected, actual] = endpoint
    ? await together([ui(), stdio()])
    : [await ui(), await stdio()]
  assert.deepEqual(actual, expected)
  return actual
}

test('direct Chromium interaction and MCP stdio produce matching OpenPanel effects', async () => {
  const actual = await compare('standard', exercise)
  if (process.env.OPENPANEL_ACTION_EVIDENCE === '1') {
    for (const { id, tool, effect } of actual) console.log('MATCH', JSON.stringify({ id, tool, effect }))
  }
})

for (const mode of ['retry', 'host', 'offline']) {
  test('direct browser and stdio agree on ' + mode, async () => {
    async function run(call) {
      const observations = []
      const button = name => call('activate', { role: 'button', name })
      async function expectText(text, absent = false) {
        const deadline = Date.now() + 8000
        while ((await call('view')).tree.includes(text) === absent) {
          assert.ok(Date.now() < deadline, mode + ' expected ' + (absent ? 'no ' : '') + text)
          await delay(50)
        }
        observations.push([text, absent])
      }
      if (mode === 'offline') {
        await call('edit', { name: 'Panel name', role: 'textbox', value: 'Temporary' })
        await call('reload')
        await expectText('Temporary', true)
        await expectText('Build panel')
        await call('activate', { role: 'combobox', name: 'CYTOMETER' })
        await expectText('Cytek Aurora')
      } else if (mode === 'retry') {
        await call('select', { name: 'CYTOMETER', option: 'Cytek Aurora' })
        await call('select', { name: 'DETECTOR CONFIGURATION', option: 'Aurora 5L: UV/V/B/YG/R' })
        await button('Build panel')
        await expectText('Try again')
        await button('Try again')
        await expectText('Open panel wizard')
        await button('Open panel wizard')
        await expectText('Retry loading reference data')
        await button('Retry loading reference data')
        await expectText('Retry loading reference data', true)
        await call('select', { name: 'Marker 1 name', query: 'CD3', option: 'CD3' })
        await expectText('CD3')
      } else {
        await expectText('Try again')
        await button('Return to cockpit')
        await expectText('Host received exit')
        await call('reload')
        await expectText('Open panel wizard')
        await button('Close panel builder and return to cockpit')
        await expectText('Host received exit')
      }
      return observations
    }
    await compare(mode, run)
  })
}

test('SIGTERM stops the MCP process with its input pipe still open', async t => {
  const { spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n')
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) })
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(3000) })
  child.kill('SIGTERM')
  const [code, signal] = await exit
  assert.deepEqual([code, signal], [0, null])
})
