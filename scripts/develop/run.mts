import { readWizardLanguage } from './language/state.mts'
import {
  printTaskMessage,
  outcomeMessageKind,
  taskOutcome,
} from './outcome.mts'
export { taskOutcome } from './outcome.mts'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  TASKS,
  ALL_TASKS,
  menuTasks,
  taskDisabledReason,
  type MenuState,
  type MenuChoice,
} from './actions.mts'
import { menuHelp } from './keys.mts'
import { runVersion } from './version/run.mts'
import { sweepWorktrees } from './worktree/sweep.mts'
import { withCurrentWorktreeLease } from './worktree/lease.mts'
import { runProcess } from './process.mts'
import { menuReadiness } from '../setup/readiness.mts'
import { readDeveloperState, writeDeveloperState } from './state.mts'
import { choosePlain, printTasks, returnToMenu } from './plain.mts'
import {
  parseOptions,
  handleContractOptions,
  printJsonTasks,
  printVersionDiscovery,
  reportError,
  runTask,
} from './protocol.mts'
export { printVersionDiscovery } from './protocol.mts'

const HELP = `Usage: pnpm run wiz [--plain | --list | --task <id>] [--json]

Guides setup, documentation, review, optional setup help, and VoiceOver controls.
${menuHelp(TASKS.length)}
--plain  Use numbered text prompts.
--list   Print commands without running anything.
--task   Run one task by ID without menu prompts, then exit.
--json   Print JSON discovery or results. Task logs go to stderr.
--describe  Describe tasks and supported options.
--dry-run  Preview the setup task without changing this checkout.
--version v2|v3  Select the 2.x or 3.x product checkout.
--sweep [--apply]  Preview or perform conservative helper-owned cleanup.
lookup <intent> [--json]  Search .config/commands.json by intent (also: pnpm run do "<intent>").
doctor [--json]  Run read-only checkout, hooks, skills, and worktree diagnostics.
verify [--scope staged|changed|all] [--json]  Run scoped verification (aliases: get-green, check:codify).
-h, --help  Show this help.

For machine output: pnpm --silent run wiz --list --json. JSON without --task lists tasks.

The visual menu uses @opentui/core with Node.js 26.4+. Older runtimes use text prompts.`

export function supportsNative() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  return major! > 26 || (major === 26 && minor! >= 4)
}

export function pinnedNode(root = REPO_ROOT) {
  const executable = path.join(
    root,
    '.cache/bin',
    process.platform === 'win32' ? 'node.exe' : 'node',
  )
  const state = path.join(root, '.cache/bin/toolchain.json')
  return existsSync(state) && existsSync(executable) ? executable : undefined
}

export async function launchNative(args: string[], node = process.execPath) {
  const result = await runProcess(
    {
      command: node,
      args: [
        ...(node === process.execPath ? process.execArgv : []),
        '--experimental-ffi',
        fileURLToPath(import.meta.url),
        ...args,
      ],
      cwd: REPO_ROOT,
      env: process.env,
    },
    { terminalOwner: true },
  )
  process.exitCode = result.code ?? (result.signal === 'SIGTERM' ? 143 : 130)
}

export async function menuLoop(plain: boolean) {
  const { identity, state: initialState } = await createMenuContext()
  const rootState: MenuState = initialState
  let state: MenuState = rootState
  while (true) {
    let selected: MenuChoice
    try {
      selected =
        plain || process.stdout.columns < 80 || process.stdout.rows < 24
          ? await choosePlain(state)
          : await (await import('./menu.mts')).chooseTask(state)
    } catch (error) {
      console.log(
        `Visual menu unavailable: ${(error as Error).message}\nUsing numbered text prompts.`,
      )
      plain = true
      continue
    }
    if (selected === undefined) {
      return
    }
    if (typeof selected !== 'number') {
      state = menuNavigation(selected, state, rootState)
      continue
    }
    state.selected = selected
    if (await executeSelectedTask(selected, state, identity)) {
      return
    }
    if (!(await returnToMenu())) {
      return
    }
  }
}

export function menuNavigation(
  choice: 'review-checks' | 'back',
  state: MenuState,
  rootState: MenuState,
): MenuState {
  if (choice === 'review-checks') {
    return { ...rootState, selected: 0, group: 'review' }
  }
  rootState.language = state.language ?? 'en'
  rootState.result = state.result
  if (state.resultKind) {
    rootState.resultKind = state.resultKind
  }
  return rootState
}

export async function createMenuContext() {
  const identity = checkoutIdentity()
  const saved = readDeveloperState(
    REPO_ROOT,
    identity,
    ALL_TASKS.map(task => task.script),
  )
  return {
    identity,
    state: {
      language: readWizardLanguage(REPO_ROOT),
      selected: saved
        ? Math.max(
            0,
            TASKS.findIndex(task => task.script === saved.taskId),
          )
        : 0,
      result: saved
        ? restoredResult(saved, identity.revision)
        : 'Choose where to begin. You can return to any task.',
      failures: {},
      disabled: Object.fromEntries(
        TASKS.flatMap(task => {
          const reason = taskDisabledReason(task)
          return reason ? [[task.script, reason]] : []
        }),
      ),
      readiness: await menuReadiness(REPO_ROOT),
    } satisfies MenuState,
  }
}

export async function executeSelectedTask(
  selected: number,
  state: MenuState,
  identity: ReturnType<typeof checkoutIdentity>,
) {
  const task = menuTasks(state)[selected]!
  if (state.disabled?.[task.script]) {
    state.result = state.disabled[task.script]!
    state.resultKind = 'info'
    return false
  }
  const readiness = state.readiness?.[task.script]
  if (readiness && !readiness.ready) {
    state.result = readiness.message
    state.resultKind = 'warning'
    printTaskMessage(state)
    return false
  }
  try {
    const { executeTask } = await import('./execute.mts')
    saveTaskState(identity, task.script, 'running', null, null)
    const outcome = await executeTask(task)
    saveTaskState(
      identity,
      task.script,
      outcome.status,
      outcome.exitCode,
      outcome.signal,
    )
    state.result = taskOutcome(task, outcome)
    state.resultKind = outcomeMessageKind(outcome.status)
    state.failures ??= {}
    if (outcome.status === 'failed') {
      state.failures[task.script] = state.result
    } else {
      delete state.failures[task.script]
    }
    const backFromDocs = task.persistent && outcome.signal === 'SIGINT'
    if (outcome.status === 'stopped' && !backFromDocs) {
      process.exitCode = outcome.exitCode
      return true
    }
  } catch (error) {
    state.result = `Failed: ${error instanceof Error ? error.message : String(error)}`
    state.resultKind = 'error'
    state.failures ??= {}
    state.failures[task.script] = state.result
    saveTaskState(identity, task.script, 'failed', 1, null)
  }
  state.readiness = await menuReadiness(REPO_ROOT)
  printTaskMessage(state)
  return false
}

export function checkoutIdentity() {
  let revision = 'unknown'
  try {
    revision = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    // Menu history can still be tied to its canonical checkout path.
  }
  return { checkout: realpathSync(REPO_ROOT), revision }
}

export function restoredResult(
  state: ReturnType<typeof readDeveloperState>,
  currentRevision: string,
) {
  if (!state) {
    return 'Choose where to begin. You can return to any task.'
  }
  const task = ALL_TASKS.find(candidate => candidate.script === state.taskId)
  const label = task?.name ?? state.taskId
  const status =
    state.status === 'running'
      ? 'was interrupted while running'
      : `was ${state.status}`
  const revision =
    state.revision === 'unknown'
      ? 'revision unknown'
      : state.revision === currentRevision
        ? `revision ${state.revision.slice(0, 8)}`
        : `older revision ${state.revision.slice(0, 8)}`
  return `Historical result (${state.updatedAt.slice(0, 16)}, ${revision}): ${label} ${status} (exit ${state.exitCode ?? 'unknown'}). This does not validate the current checkout.`
}

export function saveTaskState(
  identity: ReturnType<typeof checkoutIdentity>,
  taskId: string,
  status: 'running' | 'completed' | 'failed' | 'stopped',
  exitCode: number | null,
  signal: string | null,
) {
  try {
    writeDeveloperState(REPO_ROOT, identity, {
      taskId,
      status,
      exitCode,
      signal,
      updatedAt: new Date().toISOString(),
    })
  } catch (error) {
    console.error(
      `Could not save developer menu history: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export async function dispatchSubcommand(
  args: string[],
  repository: string,
): Promise<boolean> {
  const normalized = args[0] === '--' ? args.slice(1) : args
  const [subcommand, ...rest] = normalized
  if (subcommand === 'lookup') {
    const { main: runLookup } = await import('./lookup/run.mts')
    process.exitCode = runLookup(rest, repository)
    return true
  }
  if (subcommand === 'doctor') {
    const { main: runDoctorCli } = await import('./doctor/run.mts')
    process.exitCode = await runDoctorCli(rest, repository)
    return true
  }
  if (subcommand === 'verify') {
    const { main: runVerifyCli } = await import('./verify/run.mts')
    process.exitCode = runVerifyCli(rest, repository)
    return true
  }
  return false
}

export async function main(
  args = process.argv.slice(2),
  repository = REPO_ROOT,
) {
  if (await dispatchSubcommand(args, repository)) {
    return
  }
  let options
  try {
    options = parseOptions(args)
  } catch (error) {
    reportError(error, args.includes('--json'))
    return
  }
  await dispatchOptions(options, args, repository)
}

export function isVersionDiscovery(options: ReturnType<typeof parseOptions>) {
  return Boolean(
    options.version &&
    options.task === undefined &&
    (options.json || options.list),
  )
}

export async function dispatchOptions(
  options: ReturnType<typeof parseOptions>,
  args: string[],
  repository: string,
) {
  if (options.help) {
    console.log(HELP)
    return
  }
  if (handleContractOptions(options)) {
    return
  }
  if (options.sweep) {
    await runSweep(options)
    return
  }
  if (isVersionDiscovery(options)) {
    printVersionDiscovery(
      options.version as 'v2' | 'v3',
      options.json ?? false,
      repository,
    )
    return
  }
  if (options.version) {
    await dispatchVersion(options, args, repository)
    return
  }
  if (isTaskList(options)) {
    printTaskList(options.json ?? false)
    return
  }
  if (isNonInteractiveDiscovery(options)) {
    await runStandard(options, args)
    return
  }
  try {
    await withCurrentWorktreeLease(repository, () => runStandard(options, args))
  } catch (error) {
    reportError(error, options.json ?? false)
  }
}

export function isTaskList(options: ReturnType<typeof parseOptions>) {
  return options.task === undefined && (options.json || options.list)
}

export function printTaskList(json: boolean) {
  if (json) {
    printJsonTasks()
  } else {
    printTasks()
  }
}

export function isNonInteractiveDiscovery(
  options: ReturnType<typeof parseOptions>,
) {
  return (
    options.task === undefined &&
    (options.list || !process.stdin.isTTY || !process.stdout.isTTY)
  )
}

export async function dispatchVersion(
  options: ReturnType<typeof parseOptions>,
  args: string[],
  repository: string,
) {
  try {
    await runVersion(
      options.version as 'v2' | 'v3',
      args.filter(
        (arg, index) =>
          !arg.startsWith('--version=') &&
          arg !== '--version' &&
          args[index - 1] !== '--version',
      ),
      repository,
    )
  } catch (error) {
    reportError(error, options.json ?? false)
  }
}

export async function runStandard(
  options: ReturnType<typeof parseOptions>,
  args: string[],
) {
  if (options.task !== undefined) {
    await runTask(options.task, options.json ?? false)
    return
  }
  if (options.json) {
    printJsonTasks()
    return
  }
  if (options.list || !process.stdin.isTTY || !process.stdout.isTTY) {
    printTasks()
    return
  }
  const nativeNode = supportsNative() ? process.execPath : pinnedNode()
  const plain = options.plain || process.env['TERM'] === 'dumb' || !nativeNode
  if (
    !plain &&
    nativeNode &&
    (nativeNode !== process.execPath ||
      !process.execArgv.includes('--experimental-ffi'))
  ) {
    await launchNative(args, nativeNode)
    return
  }
  await menuLoop(plain)
}

export async function runSweep(options: ReturnType<typeof parseOptions>) {
  try {
    const results = await sweepWorktrees(REPO_ROOT, options.apply ?? false)
    if (options.json) {
      console.log(
        JSON.stringify({
          schemaVersion: 1,
          type: 'worktree-sweep',
          mode: options.apply ? 'apply' : 'preview',
          results,
        }),
      )
      return
    }
    console.log(options.apply ? 'Worktree sweep:' : 'Worktree sweep preview:')
    for (const result of results) {
      console.log(`${result.status}: ${result.path} (${result.reason})`)
    }
    if (!options.apply) {
      console.log('Pass --apply to remove only entries reported as eligible.')
    }
  } catch (error) {
    reportError(error, options.json ?? false)
  }
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: pnpm run wiz [command] [--json]')
  } else {
    await main()
  }
}
