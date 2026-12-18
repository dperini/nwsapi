import { expect, test, vi } from 'vitest'
import {
  main,
  runRustCheck,
  rustCheckSteps,
} from '../../../../scripts/rust/check.mts'

test('rustCheckSteps targets the pinned rustup channel for fmt, crates.json-driven clippy matrix, and tests', () => {
  const withRustup = rustCheckSteps('1.100.1', true)
  expect(withRustup.map(step => step.label)).toEqual([
    'Rust formatting',
    'Rust clippy (workspace all-targets)',
    'Rust clippy (nwsapi-has feature=jit)',
    'Rust clippy (nwsapi-has wasm32 +simd128)',
    'Rust clippy (nwsapi --no-default-features)',
    'Rust clippy (nwsapi feature=bidi-tables)',
    'Rust clippy (nwsapi feature=html-parser)',
    'Rust clippy (nwsapi feature=css-cascade)',
    'Rust clippy (nwsapi feature=full-dom)',
    'Rust clippy (nwsapi feature=jit)',
    'Rust clippy (nwsapi --all-features)',
    'Rust clippy (nwsapi wasm32 +simd128)',
    'Rust clippy (nwsapi-node feature=jit)',
    'Rust clippy (nwsapi-stream wasm32 +simd128)',
    'Rust clippy (nwsapi-stream-wasm wasm32 +simd128)',
    'Rust clippy (nwsapi-wasm wasm32 +simd128)',
    'Rust clippy (nwsapi-wasm wasm32 feature=full-dom)',
    'Rust clippy (nwsapi-wasm wasm32 feature=html-parser)',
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
  const withoutRustup = rustCheckSteps('1.100.1', false, true)
  expect(withoutRustup.at(-1)).toMatchObject({
    command: 'cargo',
    args: [
      'test',
      '--manifest-path',
      'rust/Cargo.toml',
      '--workspace',
      '--locked',
    ],
  })
})

test('runRustCheck stops at the first failing step and main previews with --dry-run --json', async () => {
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
  expect(await main(['--dry-run', '--json'], vi.fn(), log)).toBe(0)
  expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({
    status: 'preview',
    data: { channel: '1.100.1' },
  })
})
