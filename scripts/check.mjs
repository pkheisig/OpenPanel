import { together } from './together.mjs'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { changedScope, parseCheckArgs } from './check-scope.mjs'

const npm = process.env.npm_execpath
if (!npm) {
  console.error('Use npm run check, npm run check:pages, npm run check:module or npm run check:changed.')
  process.exit(1)
}

const { mode, workingTree, shard } = parseCheckArgs(process.argv.slice(2))
const tags = mode === 'changed' ? changedScope(workingTree) : null
const pages = mode === 'pages' || mode === 'pages:build' || mode === 'pages:e2e'
const label = {
  full: 'Full checks',
  pages: 'Pages checks',
  'pages:build': 'Pages build checks',
  'pages:e2e': shard ? `Pages browser shard ${shard}` : 'Pages browser checks',
  module: 'Module checks',
  changed: tags ? 'Incremental browser checks (no MCP)' : 'Full checks',
}[mode]
console.log(label, tags ?? '')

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

if (mode !== 'pages:e2e') {
  const builds = [
    run('test'),
    run('lint').then(() => run('build:checked')),
  ]
  if (!pages) builds.push(run('build:module').then(() => run('test:module')))
  await together(builds)
}

if (mode !== 'pages:build' && mode !== 'module') await runBrowserChecks()

async function runBrowserChecks() {
  if (mode === 'pages:e2e' && !existsSync('dist/index.html')) {
    throw Error('Missing dist/index.html; run npm run build or npm run check:pages:build first')
  }

  const e2eArgs = shard ? [`--shard=${shard}`] : []
  if (tags) {
    await run('test:e2e', ['--grep', [...tags, '@budget'].join('|')])
  } else if (process.env.PANEL_QA_DIR) {
    // The optional export capture uses one output path for both themes.
    await run('test:e2e', e2eArgs)
    if (!pages) await run('test:mcp')
  } else {
    const { chromium } = await import('@playwright/test')
    const browser = await chromium.launchServer({
      host: '127.0.0.1',
      args: ['--renderer-process-limit=3', '--js-flags=--max-old-space-size=1024'],
    })
    try {
      const env = { ...process.env, OPENPANEL_CHECK_BROWSER: browser.wsEndpoint() }
      const jobs = [run('test:e2e', e2eArgs, env)]
      if (!pages) jobs.push(run('test:mcp', [], env))
      await together(jobs)
    } finally {
      await browser.close()
    }
  }
  if (!pages && !tags) await run('test:mcp:production')
}
