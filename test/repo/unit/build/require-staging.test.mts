import { expect, test, vi } from 'vitest'
import type * as RunNode from '../../../../scripts/lib/run-node.mts'
vi.mock('../../../../scripts/lib/run-node.mts', async importOriginal => ({
  ...(await importOriginal<typeof RunNode>()),
  isMainModule: () => true,
}))
test('direct build staging is rejected', async () => {
  await expect(
    import('../../../../scripts/build/require-staging.mts'),
  ).rejects.toThrow()
})
