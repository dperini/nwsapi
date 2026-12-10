import { expect, test, vi } from 'vitest'
import {
  main,
  runRustCheck,
  rustCheckSteps,
} from '../../../../scripts/rust/check.mts'

test('rustCheckSteps targets the pinned rustup channel for fmt, clippy, and tests', () => {
  const withRustup = rustCheckSteps('1.100.1', true)
  expect(withRustup.map(step => step.label)).toEqual([
    'Rust formatting',
    'Rust clippy',
    'Rust tests',
  ])
  expect(withRustup[0]).toMatchObject({
    command: 'rustup',
    args: [
      'run',
      '1.100.1',
      'cargo',
      'fmt',
      '--manifest-path',
      'rust/Cargo.toml',
      '--all',
      '--',
      '--check',
    ],
  })
  const withoutRustup = rustCheckSteps('1.100.1', false)
  expect(withoutRustup[2]).toMatchObject({
    command: 'cargo',
    args: ['test', '--manifest-path', 'rust/Cargo.toml', '--locked'],
  })
})

test('runRustCheck stops at the first failing step and main previews with --dry-run --json', () => {
  const ran: string[] = []
  const status = runRustCheck({
    hasRustup: true,
    run: (command, args) => {
      ran.push(`${command} ${args[2]} ${args[3]}`)
      return args[3] === 'clippy' ? 1 : 0
    },
    log: vi.fn(),
  })
  expect(status).toBe(1)
  expect(ran).toEqual(['rustup cargo fmt', 'rustup cargo clippy'])

  const log = vi.fn()
  expect(main(['--dry-run', '--json'], vi.fn(), log)).toBe(0)
  expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({
    type: 'preview',
    channel: '1.100.1',
  })
})
