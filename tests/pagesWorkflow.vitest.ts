import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const pagesWorkflow = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8')
const moduleWorkflow = readFileSync(new URL('../.github/workflows/module-release.yml', import.meta.url), 'utf8')
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')

describe('GitHub Pages release policy', () => {
  test('deploys from dev after both build and sharded browser checks succeed and ignores generated output', () => {
    expect(pagesWorkflow).toMatch(
      /deploy:\n\s+if: github\.ref == 'refs\/heads\/dev'\n\s+needs:\n\s+- build\n\s+- e2e/,
    )
    expect(pagesWorkflow).toMatch(/push:\n\s+branches-ignore:\n\s+- gh-pages/)
    expect(readme).toContain('then deploys only `dist/` from `dev`')
  })

  test('splits checked build from two parallel Playwright shards over a single dist artifact', () => {
    expect(pagesWorkflow).toContain('run: npm run check:pages:build')
    expect(pagesWorkflow).toMatch(/e2e:[\s\S]*?needs: build[\s\S]*?fail-fast: false[\s\S]*?- 1\/2[\s\S]*?- 2\/2/)
    expect(pagesWorkflow).toContain('run: npm run check:pages:e2e -- --shard="$SHARD"')
    expect(pagesWorkflow).toContain('path: dist')
    expect(pagesWorkflow).toContain('path: site')
    expect(pagesWorkflow).toContain('https://pkheisig.github.io/OpenPanel/')
    expect(readme).toContain('`/OpenPanel/` production base')
  })
})

describe('CI runners and module release', () => {
  test('uses ubuntu-24.04-arm across all hosted jobs and caches only TypeScript incremental metadata', () => {
    expect(pagesWorkflow.match(/runs-on: ubuntu-24\.04-arm/g)).toHaveLength(3)
    expect(moduleWorkflow.match(/runs-on: ubuntu-24\.04-arm/g)).toHaveLength(1)

    for (const workflow of [pagesWorkflow, moduleWorkflow]) {
      expect(workflow).toContain('uses: actions/cache@v6')
      expect(workflow).toContain('path: .cache/tsc')
      expect(workflow).toContain('cache: npm')
      expect(workflow).toContain('${{ runner.os }}-${{ runner.arch }}-node${{ env.NODE_VERSION }}')
      expect(workflow).toContain("hashFiles('package-lock.json', 'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json')")
      expect(workflow).not.toMatch(/path:\s*(?:\.\/)?(?:dist|dist-module)\b[\s\S]*?restore-keys:/)
    }
    expect(moduleWorkflow).toMatch(/run: npm run check:module[\s\S]*?uses: actions\/upload-artifact@[\s\S]*?path: dist-module/)
  })
})
