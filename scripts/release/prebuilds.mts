import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { argument, flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { brotliCompressSync, constants } from 'node:zlib'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import { readRustBudgets } from '../rust/pipeline.mts'

export const commandMeta = {
  name: 'release:prebuilds',
  category: 'release',
  description:
    'Verify, hash, smoke-test, or download native N-API prebuild artifacts for release-native.yml and publish-npm.yml.',
  dryRun: true,
} as const

export const EXPECTED_PREBUILD_PLATFORMS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64-gnu',
  'linux-arm64-gnu',
  'win32-x64-msvc',
] as const

export interface PrebuildManifest {
  schemaVersion: 1
  platform: string
  file: string
  sha256: string
  bytes: number
  brotli: number
  smokeTested: boolean
}

export function hostPlatformTag(): string {
  if (process.platform === 'darwin') {
    return `darwin-${process.arch}`
  }
  if (process.platform === 'linux') {
    return `linux-${process.arch}-gnu`
  }
  if (process.platform === 'win32') {
    return `win32-${process.arch}-msvc`
  }
  return `${process.platform}-${process.arch}`
}

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

export const REQUIRED_NAPI_EXPORTS = [
  'version',
  'queryHost',
  'supportsHostSelector',
  'createHostSnapshotFlat',
  'queryHostSnapshotFast',
  'compileHostPlan',
] as const

export function smokeTestNativeAddon(
  fullPath: string,
  relFile: string,
  findings: ResultFinding[],
): boolean {
  try {
    const require = createRequire(import.meta.url)
    const addon = require(fullPath) as Record<string, unknown>
    if (
      !addon ||
      typeof addon !== 'object' ||
      Object.keys(addon).length === 0
    ) {
      findings.push({
        severity: 'error',
        code: 'PREBUILD_SMOKE_EMPTY_EXPORTS',
        file: relFile,
        message: `Loaded N-API addon ${relFile} exposed no exports.`,
      })
      return false
    }
    const missing = REQUIRED_NAPI_EXPORTS.filter(
      name => typeof addon[name] !== 'function',
    )
    if (missing.length > 0) {
      findings.push({
        severity: 'error',
        code: 'PREBUILD_SMOKE_MISSING_EXPORTS',
        file: relFile,
        message: `Loaded N-API addon ${relFile} is missing required exports: ${missing.join(', ')}.`,
      })
      return false
    }
    return true
  } catch (error) {
    findings.push({
      severity: 'error',
      code: 'PREBUILD_SMOKE_LOAD_FAILED',
      file: relFile,
      message: `Failed to load native addon ${relFile}: ${error instanceof Error ? error.message : String(error)}`,
    })
    return false
  }
}

export function verifySinglePrebuild(options: {
  root?: string | undefined
  platform: string
  file: string
  manifestOut?: string | undefined
  smokeTest?: boolean | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const fullPath = path.resolve(root, options.file)
  const manifestPath = path.resolve(
    root,
    options.manifestOut ?? `${options.file}.sha256.json`,
  )
  if (options.dryRun) {
    return createResult({
      command: 'release:prebuilds',
      status: 'preview',
      startedAt,
      data: {
        action: 'verify',
        platform: options.platform,
        file: options.file,
        manifestOut: path.relative(root, manifestPath),
      },
      nextAction: null,
    })
  }
  const findings: ResultFinding[] = []
  if (!existsSync(fullPath)) {
    findings.push({
      severity: 'error',
      code: 'MISSING_PREBUILD_BINARY',
      file: options.file,
      message: `Prebuild binary not found: ${options.file}`,
    })
    return createResult({
      command: 'release:prebuilds',
      status: 'failed',
      startedAt,
      findings,
      nextAction: 'Run pnpm run rust:build -- --target node first.',
    })
  }
  const data = readFileSync(fullPath)
  const bytes = data.length
  const brotli = brotliCompressSync(data, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
  }).length
  const budgets = readRustBudgets(root)
  if (bytes > budgets.targets.node.maxBytes) {
    findings.push({
      severity: 'error',
      code: 'PREBUILD_RAW_BUDGET_EXCEEDED',
      file: options.file,
      message: `Prebuild ${options.platform} raw size ${bytes} B exceeds ceiling ${budgets.targets.node.maxBytes} B.`,
    })
  }
  if (brotli > budgets.targets.node.maxBrotli) {
    findings.push({
      severity: 'error',
      code: 'PREBUILD_BROTLI_BUDGET_EXCEEDED',
      file: options.file,
      message: `Prebuild ${options.platform} brotli size ${brotli} B exceeds ceiling ${budgets.targets.node.maxBrotli} B.`,
    })
  }
  const canLoadOnHost =
    options.smokeTest !== false && options.platform === hostPlatformTag()
  const smokeTested = canLoadOnHost
    ? smokeTestNativeAddon(fullPath, options.file, findings)
    : false
  const manifest: PrebuildManifest = {
    schemaVersion: 1,
    platform: options.platform,
    file: path.basename(fullPath),
    sha256: sha256Hex(data),
    bytes,
    brotli,
    smokeTested,
  }
  mkdirSync(path.dirname(manifestPath), { recursive: true })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return createResult({
    command: 'release:prebuilds',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { action: 'verify', manifest },
    nextAction: null,
  })
}

export function verifyDownloadedPrebuilds(
  dir: string,
  platforms: readonly string[] = EXPECTED_PREBUILD_PLATFORMS,
): { findings: ResultFinding[]; verified: PrebuildManifest[] } {
  const findings: ResultFinding[] = []
  const verified: PrebuildManifest[] = []
  for (const platform of platforms) {
    const binPath = path.join(dir, `nwsapi.${platform}.node`)
    const manifestPath = path.join(dir, `nwsapi.${platform}.node.sha256.json`)
    if (!existsSync(binPath)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_PREBUILD_ARTIFACT',
        file: binPath,
        message: `Missing prebuild binary for ${platform}: ${binPath}`,
      })
      continue
    }
    if (!existsSync(manifestPath)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_PREBUILD_MANIFEST',
        file: manifestPath,
        message: `Missing SHA-256 manifest for ${platform}: ${manifestPath}`,
      })
      continue
    }
    const manifest = JSON.parse(
      readFileSync(manifestPath, 'utf8'),
    ) as PrebuildManifest
    const actualHash = sha256Hex(readFileSync(binPath))
    if (actualHash !== manifest.sha256) {
      findings.push({
        severity: 'error',
        code: 'PREBUILD_SHA256_MISMATCH',
        file: binPath,
        message: `SHA-256 mismatch for ${platform}: expected ${manifest.sha256}, computed ${actualHash}.`,
      })
      continue
    }
    verified.push(manifest)
  }
  return { findings, verified }
}

export function downloadAndVerifyPrebuilds(options: {
  root?: string | undefined
  runId?: string | undefined
  outDir?: string | undefined
  dryRun?: boolean | undefined
  skipDownload?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const outDir = path.resolve(root, options.outDir ?? 'dist/prebuilds')
  const runId = options.runId ?? process.env['GITHUB_RUN_ID']
  if (options.dryRun) {
    return createResult({
      command: 'release:prebuilds',
      status: 'preview',
      startedAt,
      data: {
        action: 'download',
        runId: runId ?? null,
        outDir: path.relative(root, outDir),
        platforms: EXPECTED_PREBUILD_PLATFORMS,
      },
      nextAction: null,
    })
  }
  mkdirSync(outDir, { recursive: true })
  const findings: ResultFinding[] = []
  if (!options.skipDownload) {
    if (!runId) {
      findings.push({
        severity: 'error',
        code: 'MISSING_RUN_ID',
        message: 'Prebuild download requires --run-id or GITHUB_RUN_ID.',
      })
      return createResult({
        command: 'release:prebuilds',
        status: 'failed',
        startedAt,
        findings,
        nextAction: 'Pass --run-id <workflow-run-id> or --skip-download.',
      })
    }
    for (const platform of EXPECTED_PREBUILD_PLATFORMS) {
      const res = spawnSync(
        'gh',
        [
          'run',
          'download',
          runId,
          '--name',
          `nwsapi-node-${platform}-${runId}`,
          '--dir',
          outDir,
        ],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      )
      if (res.status !== 0) {
        findings.push({
          severity: 'error',
          code: 'PREBUILD_DOWNLOAD_FAILED',
          message: `Failed to download nwsapi-node-${platform}-${runId}: ${(res.stderr || res.stdout || '').trim()}`,
        })
      }
    }
  }
  const checked = verifyDownloadedPrebuilds(outDir)
  findings.push(...checked.findings)
  return createResult({
    command: 'release:prebuilds',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      action: 'download',
      outDir: path.relative(root, outDir),
      verifiedCount: checked.verified.length,
      manifests: checked.verified,
    },
    nextAction: null,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'release:prebuilds',
      brief: message`Verify/hash/smoke-test a native prebuild (verify) or download and SHA-256-verify all prebuilds (download).`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        action: optional(argument(string())),
        platform: optional(option('--platform', string())),
        file: optional(option('--file', string())),
        manifest: optional(option('--manifest', string())),
        runId: optional(option('--run-id', string())),
        outDir: optional(option('--out-dir', string())),
        skipDownload: withDefault(flag('--skip-download'), false),
      },
      extraOptions: [
        '--platform',
        '--file',
        '--manifest',
        '--run-id',
        '--out-dir',
        '--skip-download',
      ],
    },
    args,
    values => {
      const action = values.action ?? 'download'
      if (action === 'verify') {
        return verifySinglePrebuild({
          root,
          platform: values.platform ?? hostPlatformTag(),
          file:
            values.file ??
            `dist/nwsapi.${values.platform ?? hostPlatformTag()}.node`,
          manifestOut: values.manifest,
          dryRun: values.dryRun,
        })
      }
      return downloadAndVerifyPrebuilds({
        root,
        runId: values.runId,
        outDir: values.outDir,
        dryRun: values.dryRun,
        skipDownload: values.skipDownload,
      })
    },
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
