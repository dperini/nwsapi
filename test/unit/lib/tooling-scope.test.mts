import { expect, test, vi } from 'vitest'
const glob = vi.hoisted(() =>
  vi.fn(() => ['z.mts', 'a.mts', 'src\\nested\\file.mts']),
)
vi.mock('node:fs', async original => ({
  ...(await original<object>()),
  globSync: glob,
}))
import { toolingFiles } from '../../../scripts/lib/tooling-scope.mts'
test('tooling scope uses a repository anchored sorted inventory', () => {
  expect(toolingFiles()).toEqual(['a.mts', 'src/nested/file.mts', 'z.mts'])
  expect(glob).toHaveBeenCalledWith(
    expect.arrayContaining(['scripts/**/*.mts', 'test/**/*.mts']),
    expect.objectContaining({ cwd: expect.any(String) }),
  )
})
