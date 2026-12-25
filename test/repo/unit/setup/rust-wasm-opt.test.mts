import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import {
  checkExternalTools,
  toolPlan,
} from '../../../../scripts/external-tools.mts'
import { resolveCargoBinExecutable } from '../../../../scripts/rust/pipeline.mts'
import { installTool } from '../../../../scripts/setup/install.mts'
import {
  CARGO_FIXIT_VERSION,
  WASM_BINDGEN_CLI_VERSION,
  resolveSetupContext,
  rustReadiness,
  setupRust,
} from '../../../../scripts/setup/rust/run.mts'
import {
  WASM_OPT_VERSION,
  formatWindowsCmdLine,
  matchesToolVersion,
  resolveManagedToolBinary,
} from '../../../../scripts/setup/rust/toolchain.mts'
import { activateTool } from '../../../../scripts/setup/tools.mts'

const tempDirs: string[] = []

function makeCheckout() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-rust-wasm-opt-'))
  tempDirs.push(dir)
  writeFileSync(
    path.join(dir, 'rust-toolchain.toml'),
    '[toolchain]\nchannel = "1.100.1"\ncomponents = ["rustfmt", "clippy"]\ntargets = ["wasm32-unknown-unknown"]\n',
  )
  mkdirSync(path.join(dir, 'rust'), { recursive: true })
  writeFileSync(path.join(dir, 'rust', 'Cargo.toml'), '[workspace]\n')
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

test('wasm-opt external-tool pins cover all CI platforms with verified version_134.a assets', () => {
  expect(() => checkExternalTools()).not.toThrow()
  for (const platform of [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-x64',
  ] as const) {
    const plan = toolPlan('wasm-opt', platform)
    expect(plan.version.startsWith(`${WASM_OPT_VERSION}.`)).toBe(true)
    expect(plan.url).toContain(
      'https://github.com/WebAssembly/binaryen/releases/download/version_134.a/',
    )
    expect(plan.integrity).toMatch(/^sha256-/)
    expect(plan.binary).toMatch(
      /^binaryen-version_134\.a\/bin\/wasm-opt(?:\.exe)?$/,
    )
  }
})

test('setupRust fails closed when pinned wasm-opt fails --version or reports a wrong version', async () => {
  const root = makeCheckout()
  const activatedOnWrongVersion = vi.fn()
  const wrongVersion = await setupRust({
    root,
    platform: 'linux-x64',
    commandExists: () => true,
    runCommand: cmd => ({
      status: 0,
      stdout: cmd.endsWith('wasm-opt') ? 'wasm-opt version 117\n' : 'ok',
      stderr: '',
    }),
    installGithubTool: async plan => path.join(root, '.cache', plan.name),
    activate: activatedOnWrongVersion,
    log: vi.fn(),
  })
  expect(wrongVersion).toEqual({
    ok: false,
    reason: 'wasm-opt verification failed',
  })
  expect(
    activatedOnWrongVersion.mock.calls.some(call => call[0] === 'wasm-opt'),
  ).toBe(false)

  const exitFail = await setupRust({
    root,
    platform: 'win32-x64',
    commandExists: () => true,
    runCommand: cmd => ({
      status: cmd.endsWith('wasm-opt') ? 1 : 0,
      stdout: '',
      stderr: 'exec failed',
    }),
    installGithubTool: async plan => path.join(root, '.cache', plan.name),
    activate: vi.fn(),
    log: vi.fn(),
  })
  expect(exitFail).toEqual({
    ok: false,
    reason: 'wasm-opt verification failed',
  })
})

test('wasm-opt resolves from .cache/bin before PATH in rustReadiness and rust:build', () => {
  const root = makeCheckout()
  const binDir = path.join(root, '.cache', 'bin')
  mkdirSync(binDir, { recursive: true })
  const ext = process.platform === 'win32' ? '.cmd' : ''
  const managedWasmOpt = path.join(binDir, `wasm-opt${ext}`)
  writeFileSync(path.join(binDir, `mbx${ext}`), '')
  writeFileSync(path.join(binDir, `blaze${ext}`), '')
  writeFileSync(managedWasmOpt, '')

  expect(resolveCargoBinExecutable('wasm-opt', [], binDir)).toBe(managedWasmOpt)

  const probedCommands: string[] = []
  const readyFromBin = rustReadiness(root, {
    binDir,
    platform: 'darwin-arm64',
    commandExists: name => name === 'rustup',
    runCommand: cmd => {
      probedCommands.push(cmd)
      return {
        status: 0,
        stdout:
          cmd === managedWasmOpt
            ? `wasm-opt version ${WASM_OPT_VERSION}\n`
            : cmd.endsWith('wasm-bindgen')
              ? `wasm-bindgen ${WASM_BINDGEN_CLI_VERSION}\n`
              : `cargo-fixit ${CARGO_FIXIT_VERSION}\n`,
        stderr: '',
      }
    },
  })
  expect(readyFromBin.ready).toBe(true)
  expect(readyFromBin.wasmOpt).toBe(true)
  expect(probedCommands).toContain(managedWasmOpt)

  const wrongVersionFromBin = rustReadiness(root, {
    binDir,
    platform: 'darwin-arm64',
    commandExists: name => name === 'rustup',
    runCommand: cmd => ({
      status: 0,
      stdout:
        cmd === managedWasmOpt
          ? 'wasm-opt version 117\n'
          : cmd.endsWith('wasm-bindgen')
            ? `wasm-bindgen ${WASM_BINDGEN_CLI_VERSION}\n`
            : `cargo-fixit ${CARGO_FIXIT_VERSION}\n`,
      stderr: '',
    }),
  })
  expect(wrongVersionFromBin.ready).toBe(false)
  expect(wrongVersionFromBin.wasmOpt).toBe(false)
})

test('version matching rejects substring collisions in wasm-opt and wasm-bindgen output', async () => {
  expect(matchesToolVersion('wasm-opt version 134\n', '134')).toBe(true)
  expect(
    matchesToolVersion('wasm-opt version 134 (version_134.a)\n', '134'),
  ).toBe(true)
  for (const falsePositive of [
    'wasm-opt version 1340\n',
    'wasm-opt version 2134\n',
    'wasm-opt version 134.1\n',
    'wasm-opt version 117 (version_117-g8134abc)\n',
  ]) {
    expect(matchesToolVersion(falsePositive, '134')).toBe(false)
  }
  expect(matchesToolVersion('wasm-bindgen 0.2.104\n', '0.2.104')).toBe(true)
  expect(matchesToolVersion('wasm-bindgen 0.2.1040\n', '0.2.104')).toBe(false)

  const root = makeCheckout()
  const activated = vi.fn()
  const rejected = await setupRust({
    root,
    platform: 'linux-x64',
    commandExists: () => true,
    runCommand: cmd => ({
      status: 0,
      stdout: cmd.endsWith('wasm-opt') ? 'wasm-opt version 1340\n' : 'ok',
      stderr: '',
    }),
    installGithubTool: async plan => path.join(root, '.cache', plan.name),
    activate: activated,
    log: vi.fn(),
  })
  expect(rejected).toEqual({
    ok: false,
    reason: 'wasm-opt verification failed',
  })
  expect(activated.mock.calls.some(call => call[0] === 'wasm-opt')).toBe(false)
})

test('Windows .cmd shims unwrap directly to the target exe and quote spaces safely', () => {
  const root = makeCheckout()
  const binDir = path.join(root, '.cache', 'bin')
  const toolDir = path.join(root, 'dir with spaces', 'bin')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(toolDir, { recursive: true })
  const targetExe = path.join(toolDir, 'wasm-opt.exe')
  writeFileSync(targetExe, 'fake-pe')
  const shimPath = path.join(binDir, 'wasm-opt.cmd')
  writeFileSync(
    shimPath,
    `@echo off\r\n"${targetExe.replaceAll('%', '%%')}" %*\r\n`,
  )

  expect(resolveManagedToolBinary('wasm-opt', binDir, 'win32')).toBe(targetExe)
  expect(
    formatWindowsCmdLine('C:\\Program Files\\bin\\wasm-opt.cmd', [
      '-Oz',
      'pkg/out file.wasm',
    ]),
  ).toBe('""C:\\Program Files\\bin\\wasm-opt.cmd" -Oz "pkg/out file.wasm""')
})

test('installTool + activateTool + setupRust verify a real nested tar.gz wasm-opt binary end-to-end', async () => {
  if (process.platform === 'win32') {
    return
  }
  const root = makeCheckout()
  const srcDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-binaryen-tar-'))
  tempDirs.push(srcDir)
  const binSubdir = path.join(srcDir, 'binaryen-version_134.a', 'bin')
  mkdirSync(binSubdir, { recursive: true })
  const fakeWasmOpt = path.join(binSubdir, 'wasm-opt')
  writeFileSync(
    fakeWasmOpt,
    `#!/bin/sh\necho "wasm-opt version ${WASM_OPT_VERSION}"\n`,
  )
  chmodSync(fakeWasmOpt, 0o755)
  const archivePath = path.join(srcDir, 'binaryen-version_134.a-test.tar.gz')
  execFileSync('tar', ['-czf', archivePath, 'binaryen-version_134.a'], {
    cwd: srcDir,
  })
  const archiveBytes = readFileSync(archivePath)
  const integrity = `sha256-${createHash('sha256').update(archiveBytes).digest('base64')}`

  const cacheDir = path.join(root, '.cache', 'external-tools')
  const binDir = path.join(root, '.cache', 'bin')
  const mockFetch = (async () =>
    new Response(new Uint8Array(archiveBytes), {
      status: 200,
    })) as unknown as typeof fetch

  const result = await setupRust({
    root,
    platform: 'linux-x64',
    binDir,
    toolchainOnly: true,
    commandExists: () => true,
    installGithubTool: async plan => {
      if (plan.name === 'wasm-opt') {
        return installTool(
          { ...plan, integrity },
          cacheDir,
          mockFetch,
          process.platform,
        )
      }
      const stub = path.join(root, '.cache', plan.name)
      mkdirSync(path.dirname(stub), { recursive: true })
      writeFileSync(stub, `#!/bin/sh\necho "${plan.name} ${plan.version}"\n`)
      chmodSync(stub, 0o755)
      return stub
    },
    runCommand: (cmd, args, options) => {
      if (cmd === 'rustup') {
        return { status: 0, stdout: 'ok\n', stderr: '' }
      }
      const stdout = execFileSync(cmd, [...args], {
        cwd: options?.cwd ?? root,
        encoding: 'utf8',
      })
      return { status: 0, stdout, stderr: '' }
    },
    activate: activateTool,
    log: vi.fn(),
  })

  expect(result.ok).toBe(true)
  expect(result.wasmOpt).toContain('binaryen-version_134.a/bin/wasm-opt')
  const activatedLink = path.join(binDir, 'wasm-opt')
  expect(existsSync(activatedLink)).toBe(true)
  expect(lstatSync(activatedLink).isSymbolicLink()).toBe(true)
  expect(resolveCargoBinExecutable('wasm-opt', [], binDir)).toBe(activatedLink)
})

test('non-repo checkout root isolates binDir and fails closed if activated wasm-opt breaks', async () => {
  const root = makeCheckout()
  expect(resolveSetupContext({ root }).binDir).toBe(
    path.join(root, '.cache', 'bin'),
  )

  const binDir = path.join(root, '.cache', 'bin')
  const ext = process.platform === 'win32' ? '.cmd' : ''
  const activatedPath = path.join(binDir, `wasm-opt${ext}`)
  const brokenActivation = await setupRust({
    root,
    platform: 'linux-x64',
    toolchainOnly: true,
    commandExists: () => true,
    installGithubTool: async plan => path.join(root, '.cache', plan.name),
    activate: name => {
      if (name === 'wasm-opt') {
        mkdirSync(binDir, { recursive: true })
        writeFileSync(activatedPath, '')
      }
    },
    runCommand: cmd => {
      if (cmd === activatedPath) {
        return { status: 1, stdout: '', stderr: 'dyld: library not loaded' }
      }
      if (cmd.endsWith('wasm-opt')) {
        return {
          status: 0,
          stdout: `wasm-opt version ${WASM_OPT_VERSION}\n`,
          stderr: '',
        }
      }
      return { status: 0, stdout: 'ok\n', stderr: '' }
    },
    log: vi.fn(),
  })
  expect(brokenActivation).toEqual({
    ok: false,
    reason: 'wasm-opt verification failed',
  })
})
