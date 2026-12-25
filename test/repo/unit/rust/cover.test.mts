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
  defaultRunCoverCommand,
  executeInstrumentedTests,
  exportLlvmCoverage,
  main,
  resolveRustLlvmTools,
  runRustCover,
  writeAndFinishCoverReport,
  type LlvmCovExportPayload,
} from '../../../../scripts/rust/cover/run.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeFixtureRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-rust-cover-'))
  tempDirs.push(root)
  writeFileSync(
    path.join(root, 'rust-toolchain.toml'),
    '[toolchain]\nchannel = "1.100.1"\n',
  )
  return root
}

test('resolveRustLlvmTools resolves sysroot, host, unix/windows binaries, and failure modes', () => {
  const root = makeFixtureRoot()
  const ok = resolveRustLlvmTools(root, {
    run: (_cmd, args) =>
      args.includes('--print')
        ? { status: 0, stdout: '/sysroot\n', stderr: '' }
        : { status: 0, stdout: 'host: aarch64-apple-darwin\n', stderr: '' },
    exists: () => true,
  })
  expect(ok.tools?.host).toBe('aarch64-apple-darwin')
  expect(ok.tools?.llvmCov).toContain('llvm-cov')
  expect(ok.tools?.llvmProfdata).toContain('llvm-profdata')

  const win = resolveRustLlvmTools(root, {
    platform: 'win32',
    run: (_cmd, args) =>
      args.includes('--print')
        ? { status: 0, stdout: '/sysroot\n', stderr: '' }
        : { status: 0, stdout: 'host: x86_64-pc-windows-msvc\n', stderr: '' },
    exists: () => true,
  })
  expect(win.tools?.llvmCov.endsWith('llvm-cov.exe')).toBe(true)

  const missingCov = resolveRustLlvmTools(root, {
    run: (_cmd, args) =>
      args.includes('--print')
        ? { status: 0, stdout: '/sysroot\n', stderr: '' }
        : { status: 0, stdout: 'host: aarch64-apple-darwin\n', stderr: '' },
    exists: p => p.endsWith('llvm-profdata'),
  })
  expect(missingCov.tools).toBeUndefined()
  expect(missingCov.error).toContain('llvm-tools')

  const missingBoth = resolveRustLlvmTools(root, {
    run: (_cmd, args) =>
      args.includes('--print')
        ? { status: 0, stdout: '/sysroot\n', stderr: '' }
        : { status: 0, stdout: 'host: aarch64-apple-darwin\n', stderr: '' },
    exists: () => false,
  })
  expect(missingBoth.tools).toBeUndefined()

  expect(
    resolveRustLlvmTools(root, {
      run: () => ({ status: 1, stdout: '', stderr: 'no toolchain' }),
      exists: () => true,
    }).error,
  ).toContain('sysroot')

  expect(
    resolveRustLlvmTools(root, {
      run: (_cmd, args) =>
        args.includes('--print')
          ? { status: 0, stdout: '/sysroot\n', stderr: '' }
          : { status: 1, stdout: '', stderr: 'bad host' },
      exists: () => true,
    }).error,
  ).toContain('host target')
})

test('rust:cover supports --dry-run, subprocess CLI, and full mocked execution writing summary JSON', async () => {
  const root = makeFixtureRoot()
  const logs: string[] = []
  const exitCode = await main(['--dry-run', '--json'], root, line =>
    logs.push(line),
  )
  expect(exitCode).toBe(0)
  const preview = JSON.parse(logs[0]!)
  expect(preview.command).toBe('rust:cover')
  expect(preview.status).toBe('preview')
  expect(preview.data.minimum).toBe(99)

  expect(runRustCover({ dryRun: true }).status).toBe('preview')

  const nodeVer = defaultRunCoverCommand(process.execPath, ['--version'], root)
  expect(nodeVer.status).toBe(0)
  expect(nodeVer.stdout).toMatch(/^v\d+/u)
  const missingBin = defaultRunCoverCommand(
    '/nonexistent/nwsapi-missing-bin',
    [],
    root,
    process.env,
  )
  expect(missingBin.status).toBeNull()

  const cliPreview = defaultRunCoverCommand(
    process.execPath,
    ['scripts/run.mts', 'scripts/rust/cover/run.mts', '--dry-run', '--json'],
    process.cwd(),
  )
  expect(cliPreview.status).toBe(0)
  expect(JSON.parse(cliPreview.stdout).command).toBe('rust:cover')

  const binDir = path.join(
    root,
    'fake-sysroot',
    'lib',
    'rustlib',
    'aarch64-apple-darwin',
    'bin',
  )
  mkdirSync(binDir, { recursive: true })
  writeFileSync(path.join(binDir, 'llvm-profdata'), '')
  writeFileSync(path.join(binDir, 'llvm-cov'), '')

  const result = runRustCover({
    root,
    crate: 'nwsapi-has',
    quiet: true,
    run: (command, args, _cwd, env) => {
      if (args.includes('--print')) {
        return {
          status: 0,
          stdout: path.join(root, 'fake-sysroot') + '\n',
          stderr: '',
        }
      }
      if (args.includes('-vV')) {
        return { status: 0, stdout: 'host: aarch64-apple-darwin\n', stderr: '' }
      }
      if (args.includes('test')) {
        const profFile = (env?.['LLVM_PROFILE_FILE'] ?? '').replace(
          '%p-%m',
          '1-1',
        )
        writeFileSync(profFile, 'raw')
        return {
          status: 0,
          stdout:
            JSON.stringify({
              reason: 'compiler-artifact',
              profile: { test: true },
              executable: '/bin/nwsapi_has_test',
            }) + '\n',
          stderr: '',
        }
      }
      if (command.endsWith('llvm-profdata')) {
        return { status: 0, stdout: '', stderr: '' }
      }
      const exportPayload: LlvmCovExportPayload = {
        data: [
          {
            files: [
              {
                filename: path.join(root, 'rust/src/lib.rs'),
                summary: {
                  lines: { count: 100, covered: 100, percent: 100 },
                  functions: { count: 10, covered: 10, percent: 100 },
                  regions: { count: 100, covered: 100, percent: 100 },
                },
              },
            ],
            totals: {
              lines: { count: 100, covered: 100, percent: 100 },
              functions: { count: 10, covered: 10, percent: 100 },
              regions: { count: 100, covered: 100, percent: 100 },
            },
          },
        ],
      }
      return { status: 0, stdout: JSON.stringify(exportPayload), stderr: '' }
    },
  })
  expect(result.status).toBe('passed')
  const written = JSON.parse(
    readFileSync(path.join(root, 'coverage/rust/summary.json'), 'utf8'),
  )
  expect(written.totals.lines.pct).toBe(100)
})

test('rust:cover runner propagates instrumented test, profdata, llvm-cov, and threshold failures', () => {
  const root = makeFixtureRoot()

  const failRun = executeInstrumentedTests(
    root,
    [{ label: 'step', command: 'cargo', args: ['test'] }],
    path.join(root, 'target'),
    path.join(root, 'prof'),
    () => ({ status: null, stdout: '', stderr: '' }),
    () => {},
  )
  expect(failRun.error).toContain('exit code 1')

  const fakeTools = {
    channel: '1.100.1',
    sysroot: '/s',
    host: 'h',
    llvmProfdata: '/s/llvm-profdata',
    llvmCov: '/s/llvm-cov',
  }
  const profDir = path.join(root, 'prof-export')
  const covDir = path.join(root, 'cov-export')
  mkdirSync(profDir, { recursive: true })
  mkdirSync(covDir, { recursive: true })
  expect(
    exportLlvmCoverage(root, fakeTools, covDir, profDir, [], () => ({
      status: 0,
      stdout: '',
      stderr: '',
    })).code,
  ).toBe('RUST_COVER_NO_PROFILES')

  writeFileSync(path.join(profDir, 'a.profraw'), 'raw')
  expect(
    exportLlvmCoverage(root, fakeTools, covDir, profDir, ['/bin/t'], () => ({
      status: 1,
      stdout: '',
      stderr: 'merge err',
    })).code,
  ).toBe('RUST_LLVM_PROFDATA_FAILED')

  expect(
    exportLlvmCoverage(root, fakeTools, covDir, profDir, ['/bin/t'], cmd =>
      cmd.endsWith('llvm-profdata')
        ? { status: 0, stdout: '', stderr: '' }
        : { status: 1, stdout: '', stderr: 'cov err' },
    ).code,
  ).toBe('RUST_LLVM_COV_FAILED')

  expect(
    exportLlvmCoverage(root, fakeTools, covDir, profDir, ['/bin/t'], cmd =>
      cmd.endsWith('llvm-profdata')
        ? { status: 0, stdout: '', stderr: '' }
        : { status: 0, stdout: '   ', stderr: '' },
    ).code,
  ).toBe('RUST_LLVM_COV_FAILED')

  expect(
    exportLlvmCoverage(root, fakeTools, covDir, profDir, ['/bin/t'], cmd =>
      cmd.endsWith('llvm-profdata')
        ? { status: 0, stdout: '', stderr: '' }
        : { status: 0, stdout: '{bad json', stderr: '' },
    ).code,
  ).toBe('RUST_LLVM_COV_FAILED')

  const reportLogs: string[] = []
  const failedReport = writeAndFinishCoverReport(
    root,
    '1.100.1',
    99,
    'nested/cov/summary.json',
    0,
    {
      data: [
        {
          files: [
            {
              filename: path.join(root, 'rust/src/lib.rs'),
              summary: {
                lines: { count: 100, covered: 90, percent: 90 },
                functions: { count: 10, covered: 9, percent: 90 },
                regions: { count: 100, covered: 90, percent: 90 },
              },
            },
          ],
          totals: {
            lines: { count: 100, covered: 90, percent: 90 },
            functions: { count: 10, covered: 9, percent: 90 },
            regions: { count: 100, covered: 90, percent: 90 },
          },
        },
      ],
    },
    line => reportLogs.push(line),
  )
  expect(failedReport.status).toBe('failed')
  expect(failedReport.nextAction).toContain('>= 99%')

  expect(
    runRustCover({
      root,
      quiet: true,
      run: () => ({ status: 1, stdout: '', stderr: 'boom' }),
    }).findings[0]?.code,
  ).toBe('RUST_LLVM_TOOLS_MISSING')

  const binDir = path.join(
    root,
    'fake-sysroot2',
    'lib',
    'rustlib',
    'aarch64-apple-darwin',
    'bin',
  )
  mkdirSync(binDir, { recursive: true })
  writeFileSync(path.join(binDir, 'llvm-profdata'), '')
  writeFileSync(path.join(binDir, 'llvm-cov'), '')

  const testFailLogs: string[] = []
  expect(
    runRustCover({
      root,
      crate: 'nwsapi-has',
      log: l => testFailLogs.push(l),
      run: (_cmd, args) => {
        if (args.includes('--print')) {
          return {
            status: 0,
            stdout: path.join(root, 'fake-sysroot2') + '\n',
            stderr: '',
          }
        }
        if (args.includes('-vV')) {
          return {
            status: 0,
            stdout: 'host: aarch64-apple-darwin\n',
            stderr: '',
          }
        }
        return { status: 1, stdout: '', stderr: 'test failed' }
      },
    }).findings[0]?.code,
  ).toBe('RUST_COVER_TEST_FAILED')
  expect(testFailLogs.length).toBeGreaterThan(0)

  expect(
    runRustCover({
      root,
      crate: 'nwsapi-has',
      quiet: true,
      run: (_cmd, args) => {
        if (args.includes('--print')) {
          return {
            status: 0,
            stdout: path.join(root, 'fake-sysroot2') + '\n',
            stderr: '',
          }
        }
        if (args.includes('-vV')) {
          return {
            status: 0,
            stdout: 'host: aarch64-apple-darwin\n',
            stderr: '',
          }
        }
        return { status: 0, stdout: '', stderr: '' }
      },
    }).findings[0]?.code,
  ).toBe('RUST_COVER_NO_PROFILES')
})
