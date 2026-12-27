import { execFileSync } from 'node:child_process'

// Only leaf features with explicit browser contracts qualify. All unit tests,
// builds, lint, package checks and the editor budget still run on this path.
const owners = new Map([
  ['src/OmipLibrary.tsx', '@omip'],
  ['src/omipSorting.ts', '@omip'],
  ['src/omipCatalog.ts', '@omip'],
  ['src/pdfExport.ts', '@pdf'],
  ['src/openSuitePanel.ts', '@exchange'],
  ['src/ProjectActionDialog.tsx', '@library'],
])

export function changedScope(workingTree, git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8' })) {
  try {
    const base = workingTree ? 'HEAD' : git('merge-base', 'origin/dev', 'HEAD').trim()
    if (!base || git('ls-files', '--others', '--exclude-standard', '-z')) return null
    const changes = git('diff', '--no-renames', '--name-status', '-z', base, '--').split('\0')
    if (changes.pop() !== '' || !changes.length) return null
    const tags = new Set()
    for (let i = 0; i < changes.length; i += 2) {
      const tag = owners.get(changes[i + 1])
      if (changes[i] !== 'M' || !tag) return null
      tags.add(tag)
    }
    return [...tags]
  } catch {
    // Missing base (including shallow clones), bad Git status or unreadable diff.
    return null
  }
}

export function parseCheckArgs([mode, option, ...extra]) {
  const modes = ['full', 'pages', 'pages:build', 'pages:e2e', 'module', 'changed']
  if (!modes.includes(mode) || extra.length) throw Error('Invalid check mode or arguments')
  const workingTree = mode === 'changed' && option === '--working-tree'
  if (option === undefined || workingTree) return { mode, workingTree, shard: null }

  const match = mode === 'pages:e2e' && /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(option)
  if (!match || !Number.isSafeInteger(Number(match[2])) || Number(match[1]) > Number(match[2])) {
    throw Error('Only pages:e2e accepts --shard=<index>/<total> with a valid index')
  }
  return { mode, workingTree, shard: match[1] + '/' + match[2] }
}
