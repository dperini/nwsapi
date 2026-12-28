import { execFileSync, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseCliArgs } from '../../lib/cli/arguments.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'ci:verify-mold',
  category: 'ci',
  description:
    'Verify the pinned Mold linker with a C smoke binary and export MOLD_LIBDIR.',
  dryRun: true,
} as const

export function findExecutableOnPath(
  name: string,
  envPath = process.env['PATH'] ?? '',
): string | undefined {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) {
      continue
    }
    const candidate = path.join(dir, name)
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

export function resolveMoldLibdir(moldExecutable: string): string {
  const resolved = realpathSync(moldExecutable)
  const moldRoot = path.dirname(path.dirname(resolved))
  return path.join(moldRoot, 'lib', 'mold')
}

export function writeGithubEnvVar(
  envFile: string | undefined,
  key: string,
  value: string,
): void {
  if (!envFile) {
    return
  }
  if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
    throw new Error(
      `Refusing to write multiline value for ${key} to GITHUB_ENV.`,
    )
  }
  appendFileSync(envFile, `${key}=${value}\n`, 'utf8')
}

export function runMoldSmokeLink(
  moldBin: string,
  tempDir: string,
  env: NodeJS.ProcessEnv,
): ResultFinding[] {
  const smokeSource = path.join(tempDir, `mold-smoke-${process.pid}.c`)
  const smokeBinary = path.join(tempDir, `mold-smoke-${process.pid}`)
  try {
    writeFileSync(smokeSource, 'int main(void) { return 0; }\n', 'utf8')
    const linkResult = spawnSync(
      moldBin,
      ['-run', 'cc', smokeSource, '-o', smokeBinary],
      { encoding: 'utf8', env },
    )
    if (linkResult.status !== 0) {
      return [
        {
          severity: 'error',
          code: 'MOLD_SMOKE_LINK_FAILED',
          message: (
            linkResult.stderr ||
            linkResult.stdout ||
            'mold smoke compilation failed'
          ).trim(),
        },
      ]
    }
    const readelf = spawnSync('readelf', ['-p', '.comment', smokeBinary], {
      encoding: 'utf8',
      env,
    })
    const comment = `${readelf.stdout ?? ''}\n${readelf.stderr ?? ''}`
    if (readelf.status !== 0 || !comment.includes('mold')) {
      return [
        {
          severity: 'error',
          code: 'MOLD_COMMENT_MISSING',
          message:
            'Compiled smoke binary .comment section did not contain "mold".',
        },
      ]
    }
    return []
  } finally {
    rmSync(smokeSource, { force: true })
    rmSync(smokeBinary, { force: true })
  }
}

export function runVerifyMold(options: {
  root?: string | undefined
  dryRun?: boolean | undefined
  tempDir?: string | undefined
  githubEnvFile?: string | undefined
  envPath?: string | undefined
}) {
  const startedAt = performance.now()
  const tempDir = options.tempDir ?? process.env['RUNNER_TEMP'] ?? os.tmpdir()
  const moldBin = findExecutableOnPath('mold', options.envPath)
  if (options.dryRun) {
    return createResult({
      command: 'ci:verify-mold',
      status: 'preview',
      startedAt,
      data: {
        moldBin: moldBin ?? null,
        moldLibdir: moldBin ? resolveMoldLibdir(moldBin) : null,
        tempDir,
      },
      nextAction:
        'Run without --dry-run on a Linux CI runner with mold installed.',
    })
  }
  if (!moldBin) {
    return createResult({
      command: 'ci:verify-mold',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'MOLD_NOT_FOUND',
          message: 'mold executable was not found on PATH.',
        },
      ],
      nextAction:
        'Install pinned tools via node scripts/setup/tools.mts --github-path --full.',
    })
  }
  const moldLibdir = resolveMoldLibdir(moldBin)
  const env = { ...process.env, MOLD_LIBDIR: moldLibdir }
  writeGithubEnvVar(
    options.githubEnvFile ?? process.env['GITHUB_ENV'],
    'MOLD_LIBDIR',
    moldLibdir,
  )
  const version = execFileSync(moldBin, ['--version'], {
    encoding: 'utf8',
    env,
  }).trim()
  const findings = runMoldSmokeLink(moldBin, tempDir, env)
  return createResult({
    command: 'ci:verify-mold',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { moldBin, moldLibdir, version },
    nextAction:
      findings.length === 0
        ? null
        : 'Inspect pinned mold toolchain installation in .cache/bin.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  const normalized = args[0] === '--' ? args.slice(1) : args
  if (normalized.includes('--help') || normalized.includes('-h')) {
    log(
      'Usage: node scripts/ci/verify/mold.mts [--json] [--describe] [--dry-run] [-h|--help]',
    )
    return 0
  }
  const { values } = parseCliArgs(
    {
      args: normalized,
      options: {
        json: { type: 'boolean', default: false },
        describe: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
      },
      strict: true,
    },
    'ci:verify-mold',
  )
  if (values.describe) {
    const desc = {
      schemaVersion: 1,
      type: 'command',
      name: 'ci:verify-mold',
      description: commandMeta.description,
      options: ['--json', '--describe', '--dry-run'],
      mutates: false,
    }
    log(values.json ? JSON.stringify(desc, null, 2) : desc.description)
    return 0
  }
  const result = runVerifyMold({ root, dryRun: values['dry-run'] })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
