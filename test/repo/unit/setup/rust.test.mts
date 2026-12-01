import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import {
  CARGO_FIXIT_VERSION,
  WASM_BINDGEN_CLI_VERSION,
  describeRustSetup,
  main,
  parseRustToolchainPin,
  rustReadiness,
  rustSetupPlan,
  rustupToolchainInstallArgs,
  setupRust,
} from '../../../../scripts/setup/rust/run.mts'

const tempDirs: string[] = []

function makeCheckout(
  toml = '[toolchain]\nchannel = "1.100.1"\ncomponents = ["rustfmt", "clippy"]\ntargets = ["wasm32-unknown-unknown"]\n',
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-rust-setup-'))
  tempDirs.push(dir)
  writeFileSync(path.join(dir, 'rust-toolchain.toml'), toml)
  mkdirSync(path.join(dir, 'rust'), { recursive: true })
  writeFileSync(path.join(dir, 'rust', 'Cargo.toml'), '[workspace]\n')
  mkdirSync(path.join(dir, '.config', 'perf-video'), { recursive: true })
  writeFileSync(
    path.join(dir, '.config', 'perf-video', 'Cargo.toml'),
    '[package]\nname = "perf-video"\n',
  )
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

test('parses rust-toolchain.toml channel, components, and targets', () => {
  const toml = [
    '[toolchain]',
    'channel = "1.100.1" # pinned',
    'profile = "minimal"',
    'components = ["rustfmt", "clippy"]',
    'targets = ["wasm32-unknown-unknown"]',
  ].join('\n')
  expect(parseRustToolchainPin(toml)).toBe('1.100.1')
  expect(rustupToolchainInstallArgs(toml)).toEqual([
    'toolchain',
    'install',
    '1.100.1',
    '--profile',
    'minimal',
    '--component',
    'rustfmt',
    '--component',
    'clippy',
    '--target',
    'wasm32-unknown-unknown',
  ])
  expect(parseRustToolchainPin('1.100.1\n')).toBe('1.100.1')
  expect(parseRustToolchainPin('')).toBeUndefined()
  expect(rustupToolchainInstallArgs('')).toEqual([])
})

test('setupRust installs Rust, mbx, blaze, cargo-fixit, and fetches locked crates', async () => {
  const root = makeCheckout()
  const binDir = path.join(root, '.cache', 'bin')
  const calls: Array<{
    cmd: string
    args: readonly string[]
    cwd?: string | undefined
  }> = []
  const activated: Array<{ name: string; executable: string }> = []

  const result = await setupRust({
    root,
    platform: 'darwin-arm64',
    binDir,
    commandExists: name => name === 'rustup',
    runCommand: (cmd, args, options) => {
      calls.push({ cmd, args, cwd: options?.cwd })
      if ((cmd === 'cargo' && args[0] === 'fixit') || cmd === 'wasm-bindgen') {
        return { status: 1, stdout: '', stderr: 'not installed' }
      }
      return { status: 0, stdout: 'ok\n', stderr: '' }
    },
    installGithubTool: async plan => path.join(root, '.cache', plan.name),
    activate: (name, executable) => {
      activated.push({ name, executable })
    },
    log: vi.fn(),
  })

  expect(result.ok).toBe(true)
  expect(result.channel).toBe('1.100.1')
  expect(result.workspaces).toEqual(['rust', '.config/perf-video'])
  expect(activated.map(entry => entry.name)).toEqual(['mbx', 'blaze'])
  expect(
    calls.some(
      c => c.cmd === 'rustup' && c.args.includes('wasm32-unknown-unknown'),
    ),
  ).toBe(true)
  expect(
    calls.some(
      c =>
        c.cmd === 'cargo' &&
        c.args[0] === 'install' &&
        c.args[1] === `cargo-fixit@${CARGO_FIXIT_VERSION}` &&
        c.args.includes('--locked'),
    ),
  ).toBe(true)
  expect(
    calls.filter(
      c =>
        c.cmd === 'cargo' && c.args[0] === 'fetch' && c.args[1] === '--locked',
    ),
  ).toHaveLength(2)
})

test('setupRust fails clearly when rustup is missing and skips cargo-fixit/fetch in --toolchain-only', async () => {
  const root = makeCheckout()
  const missing = await setupRust({
    root,
    platform: 'darwin-arm64',
    commandExists: () => false,
    log: vi.fn(),
  })
  expect(missing).toEqual({ ok: false, reason: 'rustup not installed' })

  const calls: string[] = []
  const toolchainOnly = await setupRust({
    root,
    platform: 'darwin-arm64',
    toolchainOnly: true,
    commandExists: () => true,
    runCommand: (cmd, args) => {
      calls.push(`${cmd} ${args.join(' ')}`)
      return { status: 0, stdout: 'ok', stderr: '' }
    },
    installGithubTool: async plan => path.join(root, '.cache', plan.name),
    activate: vi.fn(),
    log: vi.fn(),
  })
  expect(toolchainOnly.ok).toBe(true)
  expect(calls.some(line => line.startsWith('cargo '))).toBe(false)
})

test('rustSetupPlan, describeRustSetup, rustReadiness, and CLI protocol work without side effects', async () => {
  const plan = rustSetupPlan(undefined, 'darwin-arm64')
  expect(plan.command).toBe('setup/rust')
  expect(plan.tools.map(t => t.name)).toEqual([
    'rust',
    'mbx',
    'blaze',
    'cargo-fixit',
    'wasm-bindgen-cli',
  ])
  expect(describeRustSetup().options).toContain('--dry-run')

  const root = makeCheckout()
  const readiness = rustReadiness(root, {
    binDir: path.join(root, '.cache', 'bin'),
    platform: 'darwin-arm64',
    commandExists: () => false,
  })
  expect(readiness.ready).toBe(false)
  expect(readiness.issues.length).toBeGreaterThanOrEqual(4)

  const log = vi.fn()
  const setup = vi.fn()
  expect((await main(['--dry-run', '--json'], setup, log)).status).toBe(0)
  expect(setup).not.toHaveBeenCalled()
  expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({
    type: 'preview',
    command: 'setup/rust',
  })
})

test('setupRust handles failure paths, unsupported platforms, and already-installed cargo-fixit', async () => {
  const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-rust-empty-'))
  tempDirs.push(emptyDir)
  expect(await setupRust({ root: emptyDir, log: vi.fn() })).toEqual({
    ok: false,
    reason: 'rust-toolchain.toml missing',
  })

  const badChannel = makeCheckout('[toolchain]\n')
  expect(await setupRust({ root: badChannel, log: vi.fn() })).toEqual({
    ok: false,
    reason: 'toolchain channel missing',
  })

  const root = makeCheckout()
  const rustupFail = await setupRust({
    root,
    platform: 'darwin-arm64',
    commandExists: () => true,
    runCommand: () => ({ status: 1, stdout: '', stderr: 'failed' }),
    log: vi.fn(),
  })
  expect(rustupFail).toEqual({
    ok: false,
    reason: 'rustup install 1.100.1 failed',
  })

  const mbxFail = await setupRust({
    root,
    platform: 'darwin-arm64',
    commandExists: () => true,
    runCommand: cmd => ({
      status: cmd.endsWith('mbx') ? 1 : 0,
      stdout: '',
      stderr: '',
    }),
    installGithubTool: async plan => path.join(root, '.cache', plan.name),
    activate: vi.fn(),
    log: vi.fn(),
  })
  expect(mbxFail).toEqual({ ok: false, reason: 'mbx verification failed' })

  const blazeFail = await setupRust({
    root,
    platform: 'darwin-arm64',
    commandExists: () => true,
    runCommand: cmd => ({
      status: cmd.endsWith('blaze') ? 1 : 0,
      stdout: '',
      stderr: '',
    }),
    installGithubTool: async plan => path.join(root, '.cache', plan.name),
    activate: vi.fn(),
    log: vi.fn(),
  })
  expect(blazeFail).toEqual({ ok: false, reason: 'blaze verification failed' })

  const fixitFail = await setupRust({
    root,
    platform: 'win32-arm64',
    commandExists: () => true,
    runCommand: (cmd, args) => ({
      status:
        cmd === 'cargo' && (args[0] === 'fixit' || args[0] === 'install')
          ? 1
          : 0,
      stdout: '',
      stderr: '',
    }),
    log: vi.fn(),
  })
  expect(fixitFail).toEqual({ ok: false, reason: 'cargo-fixit install failed' })

  const fetchFail = await setupRust({
    root,
    platform: 'win32-arm64',
    commandExists: () => true,
    runCommand: (cmd, args) => {
      if (cmd === 'cargo' && args[0] === 'fixit') {
        return {
          status: 0,
          stdout: `cargo-fixit ${CARGO_FIXIT_VERSION}\n`,
          stderr: '',
        }
      }
      if (cmd === 'wasm-bindgen') {
        return {
          status: 0,
          stdout: `wasm-bindgen ${WASM_BINDGEN_CLI_VERSION}\n`,
          stderr: '',
        }
      }
      if (cmd === 'cargo' && args[0] === 'fetch') {
        return { status: 1, stdout: '', stderr: 'lock mismatch' }
      }
      return { status: 0, stdout: 'ok', stderr: '' }
    },
    log: vi.fn(),
  })
  expect(fetchFail).toEqual({ ok: false, reason: 'cargo fetch failed' })
})

test('rustReadiness reports ready when all tools are present and main handles CLI modes', async () => {
  const root = makeCheckout()
  const binDir = path.join(root, '.cache', 'bin')
  mkdirSync(binDir, { recursive: true })
  const ext = process.platform === 'win32' ? '.cmd' : ''
  writeFileSync(path.join(binDir, `mbx${ext}`), '')
  writeFileSync(path.join(binDir, `blaze${ext}`), '')

  const ready = rustReadiness(root, {
    binDir,
    platform: 'darwin-arm64',
    commandExists: () => true,
    runCommand: cmd => ({
      status: 0,
      stdout:
        cmd === 'wasm-bindgen'
          ? `wasm-bindgen ${WASM_BINDGEN_CLI_VERSION}\n`
          : `cargo-fixit ${CARGO_FIXIT_VERSION}\n`,
      stderr: '',
    }),
  })
  expect(ready).toEqual({
    ready: true,
    channel: '1.100.1',
    rustup: true,
    mbx: true,
    blaze: true,
    cargoFixit: true,
    wasmBindgenCli: true,
    issues: [],
  })

  const describeLog = vi.fn()
  expect(
    (await main(['--describe', '--json'], vi.fn(), describeLog)).status,
  ).toBe(0)
  expect(JSON.parse(describeLog.mock.calls[0]![0] as string)).toMatchObject({
    name: 'setup/rust',
  })

  const channelLog = vi.fn()
  expect((await main(['--print-channel'], vi.fn(), channelLog)).status).toBe(0)
  expect(channelLog).toHaveBeenCalledWith('1.100.1')

  expect((await main(['--help'], vi.fn(), vi.fn())).status).toBe(0)

  const runLog = vi.fn()
  const failSetup = vi.fn(async () => ({ ok: false, reason: 'boom' }))
  expect(
    (await main(['--toolchain-only', '--json'], failSetup, runLog)).status,
  ).toBe(1)
  expect(failSetup).toHaveBeenCalledWith({ toolchainOnly: true })
  expect(JSON.parse(runLog.mock.calls[0]![0] as string)).toEqual({
    ok: false,
    reason: 'boom',
  })
})
