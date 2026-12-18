import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { commandOnPath } from '../../setup/rust/toolchain.mts'
import { cargoInvocation, rustChannelFor } from '../pipeline.mts'

export const commandMeta = {
  name: 'rust:train-has',
  category: 'rust',
  description:
    'Train and evaluate the native Rust :has() route policy via rust/src/bin/train-has.rs.',
  dryRun: true,
} as const

export function runRustTrainHas(options: {
  root?: string | undefined
  input?: string | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const channel = rustChannelFor(root)
  const cargo = cargoInvocation(channel, commandOnPath('rustup'))
  const args = [
    ...cargo.prefix,
    'run',
    '--manifest-path',
    'rust/Cargo.toml',
    '--locked',
    '--release',
    '--bin',
    'train-has',
  ]
  if (options.dryRun) {
    return createResult({
      command: 'rust:train-has',
      status: 'preview',
      startedAt,
      data: {
        channel,
        command: cargo.command,
        args,
        input: options.input ?? 'stdin',
      },
      nextAction: 'pnpm run rust:train-has -- --input <samples.tsv>',
    })
  }
  const findings: ResultFinding[] = []
  let stdinData: string | undefined
  if (options.input) {
    const inputPath = path.resolve(root, options.input)
    if (!existsSync(inputPath)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_TRAIN_INPUT',
        file: options.input,
        message: `Training sample file not found: ${options.input}`,
      })
      return createResult({
        command: 'rust:train-has',
        status: 'failed',
        startedAt,
        findings,
        nextAction: 'Provide a valid --input path or pipe samples to stdin.',
      })
    }
    stdinData = readFileSync(inputPath, 'utf8')
  }
  const res = spawnSync(cargo.command, args, {
    cwd: root,
    encoding: 'utf8',
    input: stdinData,
    stdio: stdinData !== undefined ? ['pipe', 'pipe', 'pipe'] : 'inherit',
  })
  if (res.status !== 0) {
    findings.push({
      severity: 'error',
      code: 'TRAIN_HAS_FAILED',
      message: (
        res.stderr || `train-has exited with ${res.status ?? 1}`
      ).trim(),
    })
  }
  return createResult({
    command: 'rust:train-has',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      channel,
      output: (res.stdout ?? '').trim() || undefined,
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
      name: 'rust:train-has',
      brief: message`Run rust/src/bin/train-has.rs to fit a native :has() route policy from timing samples.`,
      description: commandMeta.description,
      mutates: false,
      extraParsers: {
        input: optional(option('--input', string())),
      },
      extraOptions: ['--input'],
    },
    args,
    values =>
      runRustTrainHas({
        root,
        input: values.input,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
