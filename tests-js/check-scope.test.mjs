import { test } from 'node:test'
import assert from 'node:assert/strict'
import { changedScope, parseCheckArgs } from '../scripts/check-scope.mjs'

const modified = 'M\0src/omipSorting.ts\0'
function gitOutput(diff, untracked = '') {
  return command => ({ 'merge-base': 'base', 'ls-files': untracked, diff })[command]
}

test('incremental checks include the union of affected workflows', () => {
  const diff = modified + 'M\0src/OmipLibrary.tsx\0M\0src/openSuitePanel.ts\0'
  assert.deepEqual(changedScope(false, gitOutput(diff)), ['@omip', '@exchange'])
})

test('global, mixed, untracked and ambiguous changes require full checks', () => {
  for (const diff of ['', 'D\0src/omipSorting.ts\0', modified + 'M\0src/App.tsx\0', 'A\0src/pdfExport.ts\0']) {
    assert.equal(changedScope(false, gitOutput(diff)), null)
  }
  assert.equal(changedScope(true, gitOutput(modified, 'new.ts\0')), null)
  assert.equal(changedScope(false, () => { throw Error('missing base') }), null)
})

test('only the browser stage accepts a shard and other modes cannot silently drop checks', () => {
  assert.equal(parseCheckArgs(['pages:e2e', '--shard=2/2']).shard, '2/2')
  assert.equal(parseCheckArgs(['changed', '--working-tree']).workingTree, true)
  for (const mode of ['full', 'pages', 'pages:build', 'module', 'changed']) {
    assert.throws(() => parseCheckArgs([mode, '--shard=1/2']))
  }
  for (const option of ['--shard=0/2', '--shard=3/2', '--shard=1/2x', '--shard=1/9007199254740992', '--grep=foo']) {
    assert.throws(() => parseCheckArgs(['pages:e2e', option]))
  }
  assert.throws(() => parseCheckArgs(['pages:e2e', '--shard=1/2', '--grep=foo']))
})
