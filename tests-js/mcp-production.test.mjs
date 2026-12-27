import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

// Run after the shared test browser closes. This must use the real browser launcher.
test('production stdio starts a fresh panel and applies edits', async t => {
  const client = new Client({ name: 'openpanel-smoke', version: '1' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['scripts/openpanel-mcp.mjs'] }))
  const edit = await client.callTool({
    name: 'openpanel_edit',
    arguments: { name: 'Panel name', role: 'textbox', value: 'Production smoke' },
  })
  assert.ok(!edit.isError)
  const view = await client.callTool({ name: 'openpanel_view', arguments: {} })
  assert.match(JSON.parse(view.content[0].text).tree, /Production smoke/)
})
