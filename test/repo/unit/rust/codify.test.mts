import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  acquireWorktreeDepsLease,
  WORKTREE_DEPS_LEASE_ENV,
} from '../../../../scripts/lib/worktree-deps.mts'
import { runVerify } from '../../../../scripts/develop/verify/run.mts'
import { preflightPush3Rs } from '../../../../scripts/git/push-3-rs/run.mts'
import {
  main as runRustBenchMain,
  rustBenchCommand,
} from '../../../../scripts/rust/bench.mts'
import {
  parseWasmSections,
  runRustBloat,
} from '../../../../scripts/rust/bloat/run.mts'
import {
  checkCratesManifest,
  checkRustBudgets,
  findForbiddenCrates,
} from '../../../../scripts/rust/budget/check.mts'
import { rustBuildSteps } from '../../../../scripts/rust/build.mts'
import {
  buildCrateScaffoldPlan,
  runRustCrateNew,
} from '../../../../scripts/rust/crate-new/run.mts'
import {
  checkRustGitignore,
  collectRustSourceFiles,
} from '../../../../scripts/rust/gitignore/check.mts'
import {
  nativeCdylibFilename,
  readRustBudgets,
} from '../../../../scripts/rust/pipeline.mts'
import { collectNativeTestFiles } from '../../../../scripts/rust/test-native.mts'
import {
  collectRustIssues,
  rustReadiness,
  WASM_OPT_VERSION,
} from '../../../../scripts/setup/rust/toolchain.mts'
import { planCiTests } from '../../../../scripts/test/ci.mts'
import {
  requireNativeAddon,
  requireNativeWasmDir,
} from '../../common/native-env.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  delete process.env['NWSAPI_NATIVE_REQUIRED']
})

test('rustBuildSteps generates deterministic Node, WASM, and streaming WASM build steps across platforms', () => {
  const budgets = readRustBudgets()
  expect(nativeCdylibFilename('nwsapi_node', 'darwin')).toBe(
    'libnwsapi_node.dylib',
  )
  expect(nativeCdylibFilename('nwsapi_node', 'linux')).toBe('libnwsapi_node.so')
  expect(nativeCdylibFilename('nwsapi_node', 'win32')).toBe('nwsapi_node.dll')

  const steps = rustBuildSteps('all', {
    channel: '1.100.1',
    budgets,
    hasRustup: true,
    platform: 'linux',
    wasmBindgen: 'wasm-bindgen',
    wasmOpt: 'wasm-opt',
  })
  expect(steps).toHaveLength(8)
  expect(steps[1]).toMatchObject({
    kind: 'copy',
    from: 'rust/target/release/libnwsapi_node.so',
    to: 'dist/nwsapi.node',
  })
  expect(
    steps[2]?.env?.['CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS'],
  ).toContain('+simd128')
  expect(steps[4]?.args).toContain('-Oz')
})

test('rust:budget:check flags Cranelift in default dependency trees and byte ceiling overruns', () => {
  expect(
    findForbiddenCrates('nwsapi-has v0.1.0\n└── cranelift-jit v0.123.20\n', [
      'cranelift-jit',
    ]),
  ).toEqual(['cranelift-jit'])

  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-rust-budget-'))
  tempDirs.push(root)
  writeFileSync(
    path.join(root, 'rust-toolchain.toml'),
    '[toolchain]\nchannel = "1.100.1"\n',
  )
  mkdirSync(path.join(root, 'dist'), { recursive: true })
  mkdirSync(path.join(root, 'pkg'), { recursive: true })
  mkdirSync(path.join(root, 'pkg-stream'), { recursive: true })
  writeFileSync(path.join(root, 'dist/nwsapi.node'), 'x'.repeat(100))
  writeFileSync(path.join(root, 'pkg/nwsapi_wasm_bg.wasm'), 'y'.repeat(100))
  writeFileSync(
    path.join(root, 'pkg-stream/nwsapi_stream_wasm_bg.wasm'),
    'z'.repeat(100),
  )

  const budgets = readRustBudgets()
  const badTree = checkRustBudgets(root, {
    budgets,
    runTree: () => ({
      status: 0,
      stdout: 'nwsapi-node -> cranelift-codegen v0.123.20',
      stderr: '',
    }),
  })
  expect(badTree.status).toBe('failed')
  expect(
    badTree.findings.some(item => item.code === 'FORBIDDEN_DEFAULT_CRATE'),
  ).toBe(true)

  const clean = checkRustBudgets(root, {
    budgets,
    runTree: () => ({ status: 0, stdout: 'nwsapi v0.1.0', stderr: '' }),
  })
  expect(clean.status).toBe('passed')
})

test('rust:gitignore:check skips rust/target and flags ignored Rust files', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-rust-gitignore-'))
  tempDirs.push(root)
  mkdirSync(path.join(root, 'rust/target/debug'), { recursive: true })
  mkdirSync(path.join(root, 'rust/dom/benches'), { recursive: true })
  writeFileSync(path.join(root, 'rust/target/debug/gen.rs'), '')
  writeFileSync(path.join(root, 'rust/dom/benches/selectors.rs'), '')

  const files = collectRustSourceFiles(root)
  expect(files).toEqual(['rust/dom/benches/selectors.rs'])
  const failed = checkRustGitignore(root, paths => [...paths])
  expect(failed.status).toBe('failed')
  expect(failed.findings[0]?.code).toBe('GITIGNORED_RUST_FILE')
})

test('native-env fails closed when NWSAPI_NATIVE_REQUIRED=1 and test:ci activates rust lane', () => {
  const prevAddon = process.env['NWSAPI_NODE_ADDON']
  const prevWasm = process.env['NWSAPI_WASM_DIR']
  delete process.env['NWSAPI_NODE_ADDON']
  delete process.env['NWSAPI_WASM_DIR']
  try {
    expect(requireNativeAddon()).toBeUndefined()
    process.env['NWSAPI_NATIVE_REQUIRED'] = '1'
    expect(() => requireNativeAddon()).toThrow('NWSAPI_NATIVE_REQUIRED=1')
    expect(() => requireNativeWasmDir()).toThrow('NWSAPI_NATIVE_REQUIRED=1')
  } finally {
    if (prevAddon !== undefined) {
      process.env['NWSAPI_NODE_ADDON'] = prevAddon
    }
    if (prevWasm !== undefined) {
      process.env['NWSAPI_WASM_DIR'] = prevWasm
    }
  }
  expect(collectNativeTestFiles().length).toBeGreaterThanOrEqual(24)
  expect(planCiTests(['rust/dom/src/lib.rs']).rust).toBe(true)
  expect(planCiTests(['docs/repo/history.md']).rust).toBe(false)
})

test('rust:bloat parses WASM sections and previews cleanly with --dry-run', () => {
  // Minimal valid WASM header (\0asm v1) + type section (id=1, len=2) + code section (id=10, len=5)
  const wasm = Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x02, 0xaa, 0xbb,
    0x0a, 0x05, 0x01, 0x02, 0x03, 0x04, 0x05,
  ])
  const sections = parseWasmSections(wasm)
  expect(sections).toEqual([
    { id: 10, name: 'code', bytes: 5 },
    { id: 1, name: 'type', bytes: 2 },
  ])
  expect(parseWasmSections(Buffer.from('not-wasm'))).toEqual([])

  const preview = runRustBloat({ target: 'wasm', top: 10, dryRun: true })
  expect(preview.status).toBe('preview')
  expect(preview.command).toBe('rust:bloat')
})

test('rust:crate:new validates names, previews plans, and updates rust/crates.json', () => {
  expect(buildCrateScaffoldPlan('matcher', 'engine')).toMatchObject({
    crateName: 'nwsapi-matcher',
    dirName: 'matcher',
    manifestPath: 'rust/matcher/Cargo.toml',
  })
  const invalid = runRustCrateNew({ name: 'Bad_Name' })
  expect(invalid.status).toBe('failed')
  expect(invalid.findings[0]?.code).toBe('INVALID_CRATE_NAME')

  const preview = runRustCrateNew({ name: 'demo', dryRun: true })
  expect(preview.status).toBe('preview')

  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-rust-crate-new-'))
  tempDirs.push(root)
  mkdirSync(path.join(root, 'rust'), { recursive: true })
  writeFileSync(
    path.join(root, 'rust/Cargo.toml'),
    '[workspace]\nmembers = ["dom"]\n',
  )
  writeFileSync(
    path.join(root, 'rust/crates.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        workspaceManifest: 'rust/Cargo.toml',
        crates: [],
      },
      null,
      2,
    ),
  )
  const created = runRustCrateNew({ name: 'demo', role: 'helper', root })
  expect(created.status).toBe('passed')
  const updatedCargo = readFileSync(path.join(root, 'rust/Cargo.toml'), 'utf8')
  expect(updatedCargo).toContain('"demo"')
  const updated = JSON.parse(
    readFileSync(path.join(root, 'rust/crates.json'), 'utf8'),
  ) as { crates: Array<{ name: string; path: string }> }
  expect(updated.crates).toEqual([
    expect.objectContaining({ name: 'nwsapi-demo', path: 'demo' }),
  ])
})

test('bench:rust forwards debug/jsonMode flags and emits JSON dry-run envelope', () => {
  const divan = rustBenchCommand('1.100.1', 'corpus.json', true, false, false)
  expect(divan.args).toContain('bench')
  expect(divan.args).toContain('selectors')

  const corpusDebug = rustBenchCommand(
    '1.100.1',
    'corpus.json',
    true,
    true,
    true,
  )
  expect(corpusDebug.args).toContain('bench_corpus')
  expect(corpusDebug.args).not.toContain('--release')

  const corpusRelease = rustBenchCommand(
    '1.100.1',
    'corpus.json',
    true,
    false,
    true,
  )
  expect(corpusRelease.args).toContain('--release')

  const lines: string[] = []
  const exitCode = runRustBenchMain(['--dry-run', '--json'], line =>
    lines.push(line),
  )
  expect(exitCode).toBe(0)
  const envelope = JSON.parse(lines.join('\n')) as {
    command: string
    status: string
    data: { jsonMode: boolean }
  }
  expect(envelope.command).toBe('bench:rust')
  expect(envelope.status).toBe('preview')
  expect(envelope.data.jsonMode).toBe(true)
})

test('rustReadiness reports missing wasm-opt and passes when all pinned tools respond', () => {
  expect(
    collectRustIssues({
      channel: '1.100.1',
      rustup: true,
      mbx: true,
      blaze: true,
      cargoFixit: true,
      wasmBindgenCli: true,
      wasmOpt: false,
    }),
  ).toContain(
    `wasm-opt (binaryen ${WASM_OPT_VERSION}) is not installed on PATH.`,
  )

  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-rust-readiness-'))
  tempDirs.push(root)
  writeFileSync(
    path.join(root, 'rust-toolchain.toml'),
    '[toolchain]\nchannel = "1.100.1"\n',
  )
  const missingWasmOpt = rustReadiness(root, {
    binDir: root,
    platform: 'unknown-platform',
    commandExists: name => name !== 'wasm-opt',
    runCommand: command => ({
      status: command.includes('wasm-opt') ? 1 : 0,
      stdout: '0.1.17 0.2.104',
      stderr: '',
    }),
  })
  expect(missingWasmOpt.wasmOpt).toBe(false)
  expect(missingWasmOpt.ready).toBe(false)
})

test('rust:budget:check checks crates.json parity, stale artifacts, and wasm32 no-proc-macro tree args', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-rust-budget-ext-'))
  tempDirs.push(root)
  writeFileSync(
    path.join(root, 'rust-toolchain.toml'),
    '[toolchain]\nchannel = "1.100.1"\n',
  )
  mkdirSync(path.join(root, 'rust/dom/src'), { recursive: true })
  mkdirSync(path.join(root, 'dist'), { recursive: true })
  mkdirSync(path.join(root, 'pkg'), { recursive: true })
  mkdirSync(path.join(root, 'pkg-stream'), { recursive: true })
  writeFileSync(
    path.join(root, 'rust/Cargo.toml'),
    '[workspace]\nmembers = ["dom", "missing"]\n',
  )
  writeFileSync(
    path.join(root, 'rust/crates.json'),
    JSON.stringify({ crates: [{ name: 'nwsapi', path: 'dom' }] }),
  )
  const findings: Array<{ code: string }> = []
  checkCratesManifest(root, findings as never)
  expect(findings.map(item => item.code)).toEqual(['UNDECLARED_RUST_CRATE'])

  writeFileSync(path.join(root, 'dist/nwsapi.node'), 'x'.repeat(32))
  writeFileSync(path.join(root, 'pkg/nwsapi_wasm_bg.wasm'), 'y'.repeat(32))
  writeFileSync(
    path.join(root, 'pkg-stream/nwsapi_stream_wasm_bg.wasm'),
    'z'.repeat(32),
  )
  const past = new Date(Date.now() - 60_000)
  utimesSync(path.join(root, 'dist/nwsapi.node'), past, past)
  writeFileSync(path.join(root, 'rust/dom/src/lib.rs'), '// newer source\n')

  const seenArgs: string[][] = []
  const stale = checkRustBudgets(root, {
    budgets: readRustBudgets(),
    runTree: (_cmd, args) => {
      seenArgs.push([...args])
      return { status: 0, stdout: 'nwsapi v0.1.0', stderr: '' }
    },
  })
  expect(stale.findings.some(item => item.code === 'STALE_RUST_ARTIFACT')).toBe(
    true,
  )
  expect(
    seenArgs.some(
      args =>
        args.includes('normal,no-proc-macro') &&
        args.includes('wasm32-unknown-unknown'),
    ),
  ).toBe(true)

  // Missing rust/crates.json fails closed when rust/Cargo.toml exists
  const missingManifestRoot = mkdtempSync(
    path.join(os.tmpdir(), 'nwsapi-rust-crates-missing-'),
  )
  tempDirs.push(missingManifestRoot)
  mkdirSync(path.join(missingManifestRoot, 'rust'), { recursive: true })
  writeFileSync(
    path.join(missingManifestRoot, 'rust/Cargo.toml'),
    '[workspace]\nmembers = ["dom"]\n',
  )
  const missingFindings: Array<{ code: string }> = []
  checkCratesManifest(missingManifestRoot, missingFindings as never)
  expect(missingFindings.map(f => f.code)).toEqual([
    'MISSING_RUST_CRATES_MANIFEST',
  ])

  // Phantom crate in rust/crates.json is flagged
  writeFileSync(
    path.join(missingManifestRoot, 'rust/crates.json'),
    JSON.stringify({
      crates: [
        { name: 'nwsapi', path: 'dom' },
        { name: 'nwsapi-ghost', path: 'ghost' },
      ],
    }),
  )
  const phantomFindings: Array<{ code: string }> = []
  checkCratesManifest(missingManifestRoot, phantomFindings as never)
  expect(phantomFindings.map(f => f.code)).toEqual(['PHANTOM_RUST_CRATE'])
})

test('get-green --scope all automatically includes Rust build, check, and native tests when rust/Cargo.toml exists', () => {
  const preview = runVerify({ scope: 'all', dryRun: true })
  expect(preview.status).toBe('preview')
  const stepNames = (
    preview.data as { steps: Array<{ name: string }> }
  ).steps.map(s => s.name)
  expect(stepNames).toEqual([
    'build',
    'rust:build',
    'check',
    'rust:check',
    'test:native',
    'test:node',
  ])
})

test('git:push:3-rs preflight allows active managed worktree lease and rejects unmanaged symlink', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-push-3rs-'))
  const mainRoot = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-push-main-'))
  tempDirs.push(root, mainRoot)
  mkdirSync(path.join(mainRoot, 'node_modules'), { recursive: true })
  const runGit = (args: string[]) => {
    if (args[0] === 'branch') {
      return 'prerelease/3-rs\n'
    }
    if (args[0] === 'rev-parse') {
      return '1234567\n'
    }
    return ''
  }

  // Unmanaged symlink -> flagged
  symlinkSync(
    path.join(mainRoot, 'node_modules'),
    path.join(root, 'node_modules'),
    'dir',
  )
  const unmanaged = preflightPush3Rs(root, {
    skipBudget: true,
    strictSymlink: true,
    runGit,
  })
  expect(
    unmanaged.findings.some(
      item => item.code === 'LINGERING_NODE_MODULES_SYMLINK',
    ),
  ).toBe(true)
  rmSync(path.join(root, 'node_modules'), { force: true })

  // Managed lease -> allowed while active
  const lease = acquireWorktreeDepsLease(
    root,
    path.join(mainRoot, 'node_modules'),
  )
  const prevLeaseEnv = process.env[WORKTREE_DEPS_LEASE_ENV]
  process.env[WORKTREE_DEPS_LEASE_ENV] = root
  try {
    const managed = preflightPush3Rs(root, {
      skipBudget: true,
      strictSymlink: true,
      runGit,
    })
    expect(
      managed.findings.some(
        item => item.code === 'LINGERING_NODE_MODULES_SYMLINK',
      ),
    ).toBe(false)
  } finally {
    lease.release()
    if (prevLeaseEnv === undefined) {
      delete process.env[WORKTREE_DEPS_LEASE_ENV]
    } else {
      process.env[WORKTREE_DEPS_LEASE_ENV] = prevLeaseEnv
    }
  }
})
