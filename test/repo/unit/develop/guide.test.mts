import { expect, test, vi } from 'vitest'
const run = vi.hoisted(() => vi.fn())
vi.mock('../../../../scripts/lib/run-node.mts', () => ({
  isMainModule: () => false,
  runNode: run,
}))
import { main } from '../../../../scripts/develop/guide.mts'
import { formatCommandHelp } from '../../../../scripts/develop/help.mts'

test('guide help uses project commands without starting Vite', () => {
  run.mockClear()
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  main(['--help'])
  expect(run).not.toHaveBeenCalled()
  expect(log).toHaveBeenCalledWith(formatCommandHelp('guide'))
})

test('guide forwards server options with the project configuration', () => {
  run.mockClear()
  main(['--port', '4321', '--host', '127.0.0.1'])
  expect(run).toHaveBeenCalledWith(
    expect.stringMatching(/vite\/bin\/vite\.js$/),
    [
      '--config',
      '.config/model-guide.mts',
      '--port',
      '4321',
      '--host',
      '127.0.0.1',
    ],
  )
})
