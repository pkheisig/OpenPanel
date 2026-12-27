import { spawn } from 'node:child_process'
import { changedScope } from './check-scope.mjs'

const npm = process.env.npm_execpath
if (!npm) {
  console.error('Use npm run check, npm run check:pages or npm run check:changed.')
  process.exit(1)
}

const [mode, scope, ...extra] = process.argv.slice(2)
if (!['full', 'pages', 'changed'].includes(mode) || extra.length ||
    (scope !== undefined && (mode !== 'changed' || scope !== '--working-tree'))) {
  throw Error('Expected full, pages or changed [--working-tree]')
}
const tags = mode === 'changed' ? changedScope(scope === '--working-tree') : null
const pages = mode === 'pages'
console.log(tags ? 'Incremental browser checks (no MCP)' : pages ? 'Pages checks' : 'Full checks', tags ?? '')

function run(script, args = [], env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [npm, 'run', script, '--', ...args], { stdio: 'inherit', env })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(Error(`${script} failed (${signal ?? code})`))
    })
  })
}

// No browser competes with the unit pool or either build. Wait for both
// branches even on failure, so an exited check leaves no background writes.
const stages = await Promise.allSettled([
  run('test'),
  (async () => {
    await run('lint')
    await run('build:checked')
    if (!pages) {
      await run('build:module')
    }
  })(),
])
for (const stage of stages) {
  if (stage.status === 'rejected') throw stage.reason
}
if (!pages) await run('test:module')
if (tags) {
  await run('test:e2e', ['--grep', [...tags, '@budget'].join('|')])
} else {
  if (process.env.PANEL_QA_DIR) {
    // The optional export capture uses one output path for both themes.
    await run('test:e2e')
  } else {
    const { chromium } = await import('@playwright/test')
    const browser = await chromium.launchServer({
      host: '127.0.0.1',
      args: ['--renderer-process-limit=3', '--js-flags=--max-old-space-size=1024'],
    })
    try {
      await run('test:e2e', [], { ...process.env, OPENPANEL_CHECK_BROWSER: browser.wsEndpoint() })
    } finally {
      await browser.close()
    }
  }
  if (!pages) await run('test:mcp')
}
