import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const started = performance.now()
execFileSync('npm', ['run', 'build'], { stdio: 'inherit' })
const buildMs = Math.round(performance.now() - started)
const files = readdirSync('dist', { recursive: true }).map(name => statSync(join('dist', name)))
const bytes = files.reduce((total, file) => total + (file.isFile() ? file.size : 0), 0)
console.log('BUILD_BUDGET', { buildMs, bytes })
if (buildMs > 60_000 || bytes > 5 * 1024 ** 2) throw new Error('Build exceeded the local performance budget')
// The full check already includes this audit in its Chromium run.
if (!process.argv.includes('--build-only')) {
  execFileSync('npx', ['playwright', 'test', 'performance-audit', '--workers=1'], { stdio: 'inherit' })
}
