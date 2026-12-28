import { globSync } from 'node:fs'
import { normalizePath, REPO_ROOT } from './paths.mts'

export function toolingFiles(root = REPO_ROOT) {
  return globSync(
    [
      'vitest.config.mts',
      'src/**/*.mts',
      'src/external/*.js',
      'src/**/*.d.ts',
      'scripts/**/*.mts',
      'test/**/*.mts',
      '.config/*.mts',
      '.config/**/*.mts',
      '.config/*.d.ts',
      '.github/**/*.mts',
    ],
    { cwd: root, exclude: ['.config/generated/**'] },
  )
    .map(normalizePath)
    .toSorted()
}
