import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  buildBackupRefName,
  runPush3Rs,
} from '../../../scripts/git/push-3-rs/run.mts'
import { REPO_ROOT } from '../../../scripts/lib/paths.mts'
import type { ResultFinding } from '../../../scripts/lib/result.mts'
import {
  sha256Hex,
  verifyDownloadedPrebuilds,
  verifySinglePrebuild,
} from '../../../scripts/release/prebuilds.mts'
import {
  auditCargoLockSources,
  auditCargoMetadataPackages,
  licenseExpressionAllowed,
  parseAllowedLicensesFromDenyToml,
  runRustAudit,
} from '../../../scripts/rust/audit/run.mts'
import {
  contentTypeFor,
  resolveSpeedAsset,
} from '../../../scripts/rust/browser.mts'
import {
  checkCrateCargoManifestParity,
  checkReleaseNativePlatformParity,
  checkRustBudgets,
  checkWasmBindgenLockfileParity,
  findForbiddenCrates,
  readRustCratesManifest,
} from '../../../scripts/rust/budget/check.mts'
import {
  ceilWithHeadroom,
  updateRustBudgets,
} from '../../../scripts/rust/budget/update.mts'
import {
  buildCrateFeatureMatrixSteps,
  main as rustCheckMain,
  runRustCheckDetailed,
  rustCheckSteps,
  rustFixSteps,
} from '../../../scripts/rust/check.mts'
import { checkRustAbi } from '../../../scripts/rust/abi/check.mts'
import { rustBenchCommand } from '../../../scripts/rust/bench.mts'
import { buildBloatPlan } from '../../../scripts/rust/bloat/run.mts'
import { rustBuildSteps } from '../../../scripts/rust/build.mts'
import { runRustMiri } from '../../../scripts/rust/miri/run.mts'
import {
  loadRoutableCommands,
  rankCommandIntent,
} from '../../../scripts/codify/intent.mts'
import {
  checkRustGitignore,
  isTrackedRustFile,
} from '../../../scripts/rust/gitignore/check.mts'
import {
  buildCrateScaffoldPlan,
  renderCrateCargoToml,
  runRustCrateNew,
} from '../../../scripts/rust/crate-new/run.mts'
import { runRustTrainHas } from '../../../scripts/rust/train-has/run.mts'
import { main as syncCheckMain } from '../../../scripts/sync/3-ts/check.mts'
import {
  auditUnclassifiedFiles,
  syncFrom3Ts,
} from '../../../scripts/sync/3-ts/run.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rust/budget/check enforces nwsapi-stream bans and Cargo.toml parity from rust/crates.json', () => {
  const crates = readRustCratesManifest(REPO_ROOT)
  expect(crates).toBeDefined()
  const streamSpec = crates!.crates.find(c => c.name === 'nwsapi-stream')
  expect(streamSpec?.bannedDefaultCrates).toEqual(
    expect.arrayContaining(['cranelift-codegen', 'html5ever', 'log']),
  )

  expect(
    findForbiddenCrates('nwsapi-stream v0.1.0\n├── html5ever v0.30.0\n', [
      'html5ever',
      'log',
    ]),
  ).toEqual(['html5ever'])

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-crate-parity-'))
  tempDirs.push(tempRoot)
  mkdirSync(path.join(tempRoot, 'rust/demo'), { recursive: true })
  writeFileSync(
    path.join(tempRoot, 'rust/demo/Cargo.toml'),
    [
      '[package]',
      'name = "wrong-name"',
      'rust-version = "1.0.0"',
      'publish = true',
      '',
    ].join('\n'),
  )
  const parityFindings: ResultFinding[] = []
  checkCrateCargoManifestParity(
    tempRoot,
    {
      name: 'nwsapi-demo',
      path: 'demo',
      role: 'core',
      targets: ['native'],
      optionalFeatures: ['extra'],
      bannedDefaultCrates: [],
    },
    '1.95.0',
    parityFindings,
  )
  const codes = parityFindings.map(f => f.code)
  expect(codes).toContain('CRATE_NAME_MISMATCH')
  expect(codes).toContain('CRATE_RUST_VERSION_MISMATCH')
  expect(codes).toContain('CRATE_PUBLISH_NOT_FALSE')
  expect(codes).toContain('CRATE_WORKSPACE_LINTS_MISSING')
  expect(codes).toContain('CRATE_OPTIONAL_FEATURE_MISSING')

  const live = checkRustBudgets(REPO_ROOT, {
    skipArtifacts: true,
    runTree: () => ({ status: 0, stdout: 'nwsapi v0.1.0\n', stderr: '' }),
  })
  expect(live.status).toBe('passed')
})

test('rust/check drives full feature/target matrix from rust/crates.json and supports --fix', () => {
  const crates = readRustCratesManifest(REPO_ROOT)!
  const steps = rustCheckSteps('1.95.0', false, false, { root: REPO_ROOT })
  const matrix = buildCrateFeatureMatrixSteps(crates.crates, 'cargo', [], {
    RUSTFLAGS: '-C target-feature=+simd128',
  })
  const joined = [...steps, ...matrix].map(s => s.args.join(' ')).join('\n')
  expect(joined).toContain('bidi-tables')
  expect(joined).toContain('css-cascade')
  expect(joined).toContain('full-dom')
  expect(joined).toContain('html-parser')
  expect(joined).toContain('wasm32-unknown-unknown')
  expect(matrix.some(s => s.args.includes('nwsapi-stream'))).toBe(true)
  expect(matrix.some(s => s.args.includes('nwsapi-has'))).toBe(true)
  const fixSteps = rustFixSteps('1.95.0', false)
  expect(fixSteps.some(s => s.args.includes('fmt'))).toBe(true)
})

test('rust/audit enforces rust/deny.toml licenses and crates.io-only sources', () => {
  const allowed = parseAllowedLicensesFromDenyToml(
    readFileSync(path.join(REPO_ROOT, 'rust/deny.toml'), 'utf8'),
  )
  expect(allowed.has('MIT')).toBe(true)
  expect(licenseExpressionAllowed('MIT OR Apache-2.0', allowed)).toBe(true)
  expect(licenseExpressionAllowed('GPL-3.0-only', allowed)).toBe(false)

  const metaFindings = auditCargoMetadataPackages(
    [
      {
        name: 'bad-crate',
        version: '0.1.0',
        license: 'GPL-3.0-only',
        source: 'registry+https://github.com/rust-lang/crates.io-index',
      },
    ],
    allowed,
  )
  expect(metaFindings.some(f => f.code === 'DISALLOWED_CRATE_LICENSE')).toBe(
    true,
  )

  const lockFindings = auditCargoLockSources(
    'source = "git+https://example.com/unapproved.git#1234"\n',
  )
  expect(lockFindings.some(f => f.code === 'DISALLOWED_CRATE_SOURCE')).toBe(
    true,
  )

  const liveAudit = runRustAudit({
    root: REPO_ROOT,
    dryRun: true,
    offline: true,
  })
  expect(liveAudit.status).toBe('preview')
})

test('rust/crate-new reads rust-toolchain.toml dynamically and previews cleanly', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-crate-tc-'))
  tempDirs.push(tempRoot)
  writeFileSync(
    path.join(tempRoot, 'rust-toolchain.toml'),
    '[toolchain]\nchannel = "1.99.9"\n',
  )
  const preview = runRustCrateNew({
    name: 'sample',
    role: 'core',
    dryRun: true,
    root: tempRoot,
  })
  expect(preview.status).toBe('preview')
  const previewData = preview.data as { rustVersion: string }
  expect(previewData.rustVersion).toBe('1.99.9')
  const plan = buildCrateScaffoldPlan('sample', 'core', previewData.rustVersion)
  const rendered = renderCrateCargoToml(plan)
  expect(rendered).toContain('rust-version = "1.99.9"')
  expect(rendered).toContain('publish = false')
  expect(rendered).toContain('[lints]\nworkspace = true')
})

test('rust/browser and rust/train-has resolve assets and preview safely', () => {
  expect(contentTypeFor('app.wasm')).toBe('application/wasm')
  expect(
    resolveSpeedAsset('/missing-path', REPO_ROOT, '/tmp/wasm'),
  ).toBeUndefined()

  const trainPreview = runRustTrainHas({ root: REPO_ROOT, dryRun: true })
  expect(trainPreview.status).toBe('preview')
})

test('release/prebuilds verifies single prebuild SHA-256 and downloaded manifests', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-prebuilds-'))
  tempDirs.push(tempRoot)
  const addonPath = path.join(tempRoot, 'nwsapi.darwin-arm64.node')
  const content = Buffer.from('fake-node-addon-binary')
  writeFileSync(addonPath, content)
  const manifestPath = path.join(tempRoot, 'manifest.json')
  const single = verifySinglePrebuild({
    root: REPO_ROOT,
    file: addonPath,
    platform: 'darwin-arm64',
    manifestOut: manifestPath,
    smokeTest: false,
  })
  expect(single.status).toBe('passed')
  const written = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    sha256: string
  }
  expect(written.sha256).toBe(sha256Hex(content))

  const badDir = path.join(tempRoot, 'download-check')
  mkdirSync(badDir, { recursive: true })
  const missingCheck = verifyDownloadedPrebuilds(badDir, ['darwin-arm64'])
  expect(
    missingCheck.findings.some(f => f.code === 'MISSING_PREBUILD_ARTIFACT'),
  ).toBe(true)
})

test('git:push:3-rs builds safe backup refs and dry-run previews rollback-safe push plan', () => {
  expect(buildBackupRefName(new Date('2026-06-01T12:00:00Z'))).toBe(
    'refs/backups/3-rs/20260601T120000Z',
  )
  const preview = runPush3Rs({
    root: REPO_ROOT,
    dryRun: true,
    full: true,
    skipBudget: true,
    skipCodify: true,
    runGit: args => {
      if (args[0] === 'branch') {
        return 'prerelease/3-rs'
      }
      if (args[0] === 'status') {
        return ''
      }
      if (args[0] === 'rev-parse') {
        return 'abcdef1234567890'
      }
      return ''
    },
  })
  expect(preview.command).toBe('git:push:3-rs')
  expect(preview.status).toBe('preview')
})

test('sync:3-ts auditUnclassifiedFiles flags unlisted files under governed roots', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-sync-audit-'))
  tempDirs.push(tempRoot)
  mkdirSync(path.join(tempRoot, 'scripts/untracked'), { recursive: true })
  writeFileSync(path.join(tempRoot, 'scripts/untracked/foo.mts'), 'export {}\n')
  const unclassified = auditUnclassifiedFiles(
    tempRoot,
    {
      schemaVersion: 1,
      sourceBranch: 'prerelease/3-ts',
      sharedFiles: [],
      overlayFiles: [],
    },
    undefined,
  )
  expect(unclassified.unclassified).toContain('scripts/untracked/foo.mts')
  expect(typeof syncFrom3Ts).toBe('function')
})

test('wave 1 rust fixes: audit null license, bloat node plan, check detailed output & mutates, gitignore toml & non-git', async () => {
  const allowed = parseAllowedLicensesFromDenyToml(
    readFileSync(path.join(REPO_ROOT, 'rust/deny.toml'), 'utf8'),
  )
  const nullLicenseFindings = auditCargoMetadataPackages(
    [
      {
        name: 'unlicensed-crate',
        version: '0.1.0',
        license: null,
        source: 'registry+https://github.com/rust-lang/crates.io-index',
      },
    ],
    allowed,
  )
  expect(
    nullLicenseFindings.some(f => f.code === 'MISSING_CRATE_LICENSE'),
  ).toBe(true)

  const nodePlan = buildBloatPlan(REPO_ROOT, 'node', 10)
  expect(nodePlan.command[0]).not.toBe('internal:wasm-section-inspector')

  const detailed = runRustCheckDetailed({
    root: REPO_ROOT,
    quiet: true,
    run: () => ({ status: 1, stderr: 'clippy error: unused var\n' }),
  })
  expect(detailed.exitCode).toBe(1)
  expect(detailed.failedStep).toBeTruthy()
  expect(detailed.output).toContain('clippy error: unused var')

  const descLines: string[] = []
  await rustCheckMain(
    ['--fix', '--describe', '--json'],
    undefined,
    line => descLines.push(line),
    REPO_ROOT,
  )
  expect(JSON.parse(descLines.join('\n')).mutates).toBe(true)

  expect(isTrackedRustFile('deny.toml')).toBe(true)
  const nonGitDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-nongit-'))
  tempDirs.push(nonGitDir)
  mkdirSync(path.join(nonGitDir, 'rust'), { recursive: true })
  writeFileSync(path.join(nonGitDir, 'rust/deny.toml'), '[licenses]\n')
  const nonGitResult = checkRustGitignore(nonGitDir)
  expect(nonGitResult.status).toBe('failed')
  expect(
    nonGitResult.findings.some(f => f.code === 'GIT_CHECK_IGNORE_FAILED'),
  ).toBe(true)
})

test('wave 2b rust: abi check passes live, miri/bench/build/check options work, and 3-rs routing resolves all Rust commands', () => {
  const abi = checkRustAbi(REPO_ROOT)
  expect(abi.status).toBe('passed')

  const miriPreview = runRustMiri({
    root: REPO_ROOT,
    crate: 'nwsapi-stream',
    filter: 'chunk',
    dryRun: true,
  })
  expect(miriPreview.status).toBe('preview')
  expect(
    (miriPreview.data as { command: string[] }).command.join(' '),
  ).toContain('miri test')

  const fastSteps = rustCheckSteps('1.100.1', false, true, {
    root: REPO_ROOT,
    crate: 'nwsapi-stream',
    filter: 'rewrite',
    step: 'test',
    fast: true,
  })
  expect(fastSteps).toHaveLength(1)
  expect(fastSteps[0]!.args).toContain('nwsapi-stream')
  expect(fastSteps[0]!.args).toContain('rewrite')

  const streamBench = rustBenchCommand(
    '1.100.1',
    '/tmp/corpus.json',
    false,
    false,
    false,
    'stream',
  )
  expect(streamBench.args).toContain('nwsapi-stream')

  const wasmSteps = rustBuildSteps('wasm', {
    channel: '1.100.1',
    budgets: JSON.parse(
      readFileSync(path.join(REPO_ROOT, 'rust/budgets.json'), 'utf8'),
    ),
    hasRustup: true,
    features: 'extra',
    wasmTarget: 'nodejs',
    wasmBindgen: 'wasm-bindgen',
    wasmOpt: 'wasm-opt',
  })
  expect(wasmSteps.some(s => s.args?.includes('wasm32-unknown-unknown'))).toBe(
    true,
  )
  expect(wasmSteps.some(s => s.args?.includes('nodejs'))).toBe(true)
  expect(wasmSteps.some(s => s.args?.includes('extra'))).toBe(true)

  const routable = loadRoutableCommands(REPO_ROOT)
  const rustPrompts: ReadonlyArray<readonly [string, string]> = [
    ['check rust abi', 'rust:abi:check'],
    ['audit rust dependencies', 'rust:audit'],
    ['run miri', 'rust:miri'],
    ['build wasm', 'rust:build'],
    ['check wasm size', 'rust:budget:check'],
    ['analyze wasm bloat', 'rust:bloat'],
    ['run clippy', 'rust:check'],
    ['run rust-verify playbook', 'play rust-verify'],
  ]
  for (const [prompt, expected] of rustPrompts) {
    expect(
      rankCommandIntent(routable, prompt, 3)[0]?.name,
      `3-rs prompt "${prompt}"`,
    ).toBe(expected)
  }
})

test('wave 3b rust: bidirectional feature parity, wasmBindgen lockfile, release-native platforms, and budget update', async () => {
  const lockFindings: ResultFinding[] = []
  const liveBudgets = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'rust/budgets.json'), 'utf8'),
  )
  checkWasmBindgenLockfileParity(REPO_ROOT, liveBudgets, lockFindings)
  expect(lockFindings).toEqual([])

  const mismatchedBudgets = structuredClone(liveBudgets)
  mismatchedBudgets.tools.wasmBindgenVersion = '0.2.999'
  checkWasmBindgenLockfileParity(REPO_ROOT, mismatchedBudgets, lockFindings)
  expect(
    lockFindings.some(f => f.code === 'WASM_BINDGEN_LOCKFILE_MISMATCH'),
  ).toBe(true)

  const platformFindings: ResultFinding[] = []
  checkReleaseNativePlatformParity(REPO_ROOT, platformFindings)
  expect(platformFindings).toEqual([])

  expect(ceilWithHeadroom(1000, 10)).toBe(2048)
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-budget-update-'))
  tempDirs.push(tempRoot)
  mkdirSync(path.join(tempRoot, 'rust'), { recursive: true })
  mkdirSync(path.join(tempRoot, 'dist'), { recursive: true })
  mkdirSync(path.join(tempRoot, 'pkg'), { recursive: true })
  mkdirSync(path.join(tempRoot, 'pkg-stream'), { recursive: true })
  writeFileSync(
    path.join(tempRoot, 'rust/budgets.json'),
    JSON.stringify(liveBudgets, null, 2),
  )
  writeFileSync(path.join(tempRoot, 'dist/nwsapi.node'), Buffer.alloc(4096, 1))
  writeFileSync(
    path.join(tempRoot, 'pkg/nwsapi_wasm_bg.wasm'),
    Buffer.alloc(2048, 2),
  )
  writeFileSync(
    path.join(tempRoot, 'pkg-stream/nwsapi_stream_wasm_bg.wasm'),
    Buffer.alloc(1024, 3),
  )
  const preview = updateRustBudgets(tempRoot, { dryRun: true, headroomPct: 10 })
  expect(preview.status).toBe('preview')
  expect(preview.artifacts).toHaveLength(3)

  const lines: string[] = []
  const exit = await syncCheckMain(
    ['--audit-unclassified', '--json'],
    REPO_ROOT,
    line => lines.push(line),
  )
  expect(exit).toBe(0)
  const syncJson = JSON.parse(lines.join('\n'))
  expect(syncJson.data.unclassifiedCount ?? 0).toBe(0)
})
