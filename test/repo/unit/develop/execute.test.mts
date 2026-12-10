import { expect, test } from 'vitest'
import { TASKS } from '../../../../scripts/develop/actions.mts'
import {
  taskCommand,
  taskResult,
} from '../../../../scripts/develop/execute.mts'
import {
  commandHelp,
  formatCommandHelp,
} from '../../../../scripts/develop/help.mts'

test.each([
  { code: 0, signal: null, status: 'completed', exitCode: 0 },
  { code: 7, signal: null, status: 'failed', exitCode: 7 },
  { code: null, signal: null, status: 'failed', exitCode: 1 },
  { code: 0, signal: 'SIGINT', status: 'stopped', exitCode: 130 },
  { code: null, signal: 'SIGTERM', status: 'stopped', exitCode: 143 },
] as const)('maps child exit $code and signal $signal', outcome => {
  expect(taskResult(TASKS[0]!, outcome.code, outcome.signal)).toMatchObject({
    status: outcome.status,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
  })
})

test('setup:rust resolves directly to scripts/setup/rust/run.mts and exposes wizard help', async () => {
  const rustTask = TASKS.find(task => task.script === 'setup:rust')!
  expect(rustTask).toBeDefined()
  const request = await taskCommand(rustTask)
  expect(request.command).toBe(process.execPath)
  expect(request.args[0]).toMatch(/scripts\/repo\/setup\/rust\/run\.mts$/)

  const help = commandHelp('setup:rust')
  expect(help.command).toBe('pnpm run setup:rust')
  expect(help.options.map(([flag]) => flag)).toContain('--toolchain-only')
  expect(help.options.map(([flag]) => flag)).toContain('--print-channel')
  expect(formatCommandHelp('setup:rust')).toContain('Set up Rust toolchain')
})
