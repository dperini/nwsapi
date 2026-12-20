import { execFileSync, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseCliArgs as parseArgs } from '../lib/cli/arguments.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'
import { setupTak } from '../setup/tak.mts'

export type TakAction =
  | 'run'
  | 'record'
  | 'push'
  | 'history'
  | 'ci-measure'
  | 'ci-export'
  | 'ci-decode'
  | 'ci-publish'

export const VALID_TAK_ACTIONS: readonly TakAction[] = [
  'run',
  'record',
  'push',
  'history',
  'ci-measure',
  'ci-export',
  'ci-decode',
  'ci-publish',
]

export const MAX_WORKFLOW_OUTPUT_BYTES = 700_000

export function parseTakAction(args: string[]): TakAction {
  const { positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
  })
  const action = positionals[0] ?? 'run'
  if (
    positionals.length > 1 ||
    !VALID_TAK_ACTIONS.includes(action as TakAction)
  ) {
    throw new Error(
      `Usage: pnpm run bench:tak [${VALID_TAK_ACTIONS.join('|')}]`,
    )
  }
  return action as TakAction
}

export function encodeTakMeasurement(
  measurementPath: string,
  maxBytes = MAX_WORKFLOW_OUTPUT_BYTES,
): { size: number; encoded: string } {
  if (!existsSync(measurementPath)) {
    throw new Error(`Tak measurement file not found: ${measurementPath}`)
  }
  const size = statSync(measurementPath).size
  if (size > maxBytes) {
    throw new Error(
      `Tak result is too large for a workflow output (${size} bytes > ${maxBytes}).`,
    )
  }
  const encoded = readFileSync(measurementPath).toString('base64')
  return { size, encoded }
}

export function decodeTakMeasurement(
  encoded: string,
  destinationPath: string,
): number {
  const trimmed = encoded.trim()
  if (!trimmed) {
    throw new Error('TAK_MEASUREMENT is empty.')
  }
  const bytes = Buffer.from(trimmed, 'base64')
  if (bytes.length === 0) {
    throw new Error('Decoded Tak measurement is empty.')
  }
  mkdirSync(path.dirname(destinationPath), { recursive: true })
  writeFileSync(destinationPath, bytes)
  return bytes.length
}

export function buildTakPublishEnv(
  baseEnv: NodeJS.ProcessEnv,
  token: string,
  serverUrl: string,
): NodeJS.ProcessEnv {
  const authB64 = Buffer.from(`x-access-token:${token}`, 'utf8').toString(
    'base64',
  )
  return {
    ...baseEnv,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${serverUrl}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${authB64}`,
  }
}

export async function runTakCiMeasure(root = REPO_ROOT): Promise<void> {
  const tempDir = process.env['RUNNER_TEMP'] ?? os.tmpdir()
  const sha = process.env['GITHUB_SHA'] ?? 'HEAD'
  const outPath = path.join(tempDir, 'tak-measurement.json')
  const takBin = path.join(root, '.cache/bin/tak')
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  execFileSync(pnpm, ['run', 'build'], { cwd: root, stdio: 'inherit' })
  execFileSync(
    takBin,
    [
      '--runner',
      'github-ubuntu-26.04-x64',
      'run',
      '--bench',
      'node_selectors',
      '--record',
    ],
    { cwd: root, stdio: 'inherit' },
  )
  execFileSync(
    takBin,
    ['artifact', 'export', '--output', outPath, '--rev', sha],
    { cwd: root, stdio: 'inherit' },
  )
}

export function runTakCiExport(
  tempDir = process.env['RUNNER_TEMP'] ?? os.tmpdir(),
  githubOutput = process.env['GITHUB_OUTPUT'],
): { size: number; encoded: string } {
  const measurementPath = path.join(tempDir, 'tak-measurement.json')
  const { size, encoded } = encodeTakMeasurement(measurementPath)
  if (githubOutput) {
    appendFileSync(githubOutput, `measurement=${encoded}\n`, 'utf8')
  }
  return { size, encoded }
}

export async function runTakCiDecode(
  root = REPO_ROOT,
  tempDir = process.env['RUNNER_TEMP'] ?? os.tmpdir(),
  encoded = process.env['TAK_MEASUREMENT'] ?? '',
): Promise<{ takBin: string; bytes: number }> {
  await setupTak()
  const takBin = path.join(root, '.cache/bin/tak')
  execFileSync(takBin, ['--version'], { cwd: root, stdio: 'inherit' })
  const dest = path.join(tempDir, 'tak-measurement', 'tak-measurement.json')
  const bytes = decodeTakMeasurement(encoded, dest)
  return { takBin, bytes }
}

export function runTakCiPublish(
  root = REPO_ROOT,
  tempDir = process.env['RUNNER_TEMP'] ?? os.tmpdir(),
  env = process.env,
): void {
  const token = env['GITHUB_TOKEN'] ?? ''
  const serverUrl = env['SERVER_URL'] ?? 'https://github.com'
  const revision = env['REVISION'] ?? env['GITHUB_SHA'] ?? ''
  if (!token || !revision) {
    throw new Error('ci-publish requires GITHUB_TOKEN and REVISION.')
  }
  const takBin = path.join(root, '.cache/bin/tak')
  const measurementPath = path.join(
    tempDir,
    'tak-measurement',
    'tak-measurement.json',
  )
  const publishEnv = buildTakPublishEnv(env, token, serverUrl)
  const res = spawnSync(
    takBin,
    [
      'artifact',
      'publish',
      measurementPath,
      '--expect',
      revision,
      '--remote',
      'origin',
    ],
    { cwd: root, env: publishEnv, stdio: 'inherit' },
  )
  if (res.status !== 0) {
    throw new Error(`tak artifact publish failed with exit ${res.status ?? 1}.`)
  }
}

export async function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const action = parseTakAction(args[0] === '--' ? args.slice(1) : args)
  if (action === 'ci-measure') {
    await runTakCiMeasure(root)
    return
  }
  if (action === 'ci-export') {
    runTakCiExport()
    return
  }
  if (action === 'ci-decode') {
    await runTakCiDecode(root)
    return
  }
  if (action === 'ci-publish') {
    runTakCiPublish(root)
    return
  }
  await setupTak()
  if (action === 'run' || action === 'record') {
    execFileSync(
      process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
      ['run', 'build'],
      {
        cwd: root,
        stdio: 'inherit',
      },
    )
  }
  const argumentsByAction: Record<
    'run' | 'record' | 'push' | 'history',
    string[]
  > = {
    run: ['run', '--bench', 'node_selectors'],
    record: ['run', '--bench', 'node_selectors', '--record'],
    push: ['push'],
    history: ['log', '--bench', 'node_selectors', '-n', '20'],
  }
  execFileSync(path.join(root, '.cache/bin/tak'), argumentsByAction[action], {
    cwd: root,
    stdio: 'inherit',
  })
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(`Usage: pnpm run bench:tak [${VALID_TAK_ACTIONS.join('|')}]`)
  } else {
    await main()
  }
}
