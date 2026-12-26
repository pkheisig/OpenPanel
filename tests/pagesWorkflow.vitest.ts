import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const pagesWorkflow = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8')
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')

describe('GitHub Pages release policy', () => {
  test('deploys from dev after the build and ignores generated output', () => {
    expect(pagesWorkflow).toMatch(/deploy:\n\s+if: github\.ref == 'refs\/heads\/dev'\n\s+needs: build/)
    expect(pagesWorkflow).toMatch(/push:\n\s+branches-ignore:\n\s+- gh-pages/)
    expect(readme).toContain('then deploys only `dist/` from `dev`')
  })

  test('preserves the static site handoff and public Pages URL', () => {
    expect(pagesWorkflow).toContain('path: dist')
    expect(pagesWorkflow).toContain('path: site')
    expect(pagesWorkflow).toContain('https://pkheisig.github.io/OpenPanel/')
    expect(readme).toContain('`/OpenPanel/` production base')
  })
})
