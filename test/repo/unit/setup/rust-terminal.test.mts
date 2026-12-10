import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as nodePty from 'node-pty'
import { createTerminal } from '@termless/core'
import { createXtermBackend } from '@termless/xtermjs'
import { expect, test } from 'vitest'

function resolvePnpmBinary(root: string): string {
  const local = path.join(root, '.cache/bin/pnpm')
  if (
    existsSync(local) &&
    !readFileSync(local, 'utf8').includes('unavailable until verified')
  ) {
    return local
  }
  const dotGit = path.join(root, '.git')
  if (existsSync(dotGit) && statSync(dotGit).isFile()) {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))
    if (match?.[1]) {
      const mainRoot = path.resolve(root, match[1].trim(), '../../..')
      const shared = path.join(mainRoot, '.cache/bin/pnpm')
      if (existsSync(shared)) {
        return shared
      }
    }
  }
  return 'pnpm'
}

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url))
const pnpmBinary = resolvePnpmBinary(repoRoot)
const pty =
  ('default' in nodePty
    ? (nodePty.default as typeof nodePty | undefined)
    : undefined) ?? nodePty

function runPtyCommand(args: string[], rows = 40) {
  const terminal = createTerminal({
    backend: createXtermBackend(),
    cols: 100,
    rows,
  })
  return new Promise<{
    exitCode: number
    signal: number | undefined
    output: string
    screen: string
  }>((resolve, reject) => {
    let output = ''
    let settled = false
    const child = pty.spawn(pnpmBinary, args, {
      cwd: repoRoot,
      cols: 100,
      rows,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        NO_COLOR: '1',
        npm_config_userconfig:
          process.platform === 'win32' ? 'NUL' : '/dev/null',
        SOCKET_SHIM_ACTIVE_PNPM: '1',
        NWSAPI_WIZARD_ANIMATIONS: '0',
      },
    })
    const timeout = setTimeout(() => {
      child.kill()
      if (!settled) {
        settled = true
        void terminal.close()
        reject(new Error(`Timed out running pnpm ${args.join(' ')}`))
      }
    }, 15_000)
    child.onData(chunk => {
      output += chunk
      terminal.feed(chunk)
    })
    child.onExit(({ exitCode, signal }) => {
      clearTimeout(timeout)
      if (settled) {
        return
      }
      settled = true
      const screen = terminal.getText()
      void terminal.close()
      resolve({ exitCode, signal, output, screen })
    })
  })
}

test('setup:rust dry-run preview renders Rust, mbx, blaze, cargo-fixit, and Cargo fetch in a real PTY', async () => {
  const result = await runPtyCommand([
    'run',
    'wiz',
    '--dry-run',
    '--task',
    'setup:rust',
  ])
  expect(result.exitCode, result.output).toBe(0)
  expect(result.signal).toBe(0)
  expect(result.screen).toContain(
    'Would prepare the Rust toolchain and dependencies:',
  )
  expect(result.screen).toContain('Mr. Boxington (mbx')
  expect(result.screen).toContain('Blaze (')
  expect(result.screen).toContain('cargo-fixit@')
  expect(result.screen).toContain('rust/Cargo.lock')
})

test('setup:rust --help renders Rust toolchain options in a real PTY', async () => {
  const result = await runPtyCommand(['run', 'setup:rust', '--help'])
  expect(result.exitCode, result.output).toBe(0)
  expect(result.signal).toBe(0)
  expect(result.screen).toContain('--toolchain-only')
  expect(result.screen).toContain('--print-channel')
  expect(result.screen).toContain('--dry-run')
})

test('setup:rust --print-channel and wizard JSON discovery work in a real PTY', async () => {
  const channel = await runPtyCommand(['run', 'setup:rust', '--print-channel'])
  expect(channel.exitCode, channel.output).toBe(0)
  expect(channel.screen).toContain('1.100.1')

  const listed = await runPtyCommand([
    '--silent',
    'run',
    'wiz',
    '--list',
    '--json',
  ])
  expect(listed.exitCode, listed.output).toBe(0)
  const jsonText = listed.output.slice(
    listed.output.indexOf('{'),
    listed.output.lastIndexOf('}') + 1,
  )
  const parsed = JSON.parse(jsonText) as {
    tasks: Array<{
      id: string
      order: number
      optional: boolean
      command: string[]
    }>
  }
  const rustEntry = parsed.tasks.find(task => task.id === 'setup:rust')
  expect(rustEntry).toMatchObject({
    id: 'setup:rust',
    order: 6,
    optional: true,
    command: ['pnpm', 'run', 'setup:rust'],
  })
})

test('interactive PTY wizard previews setup:rust on key 6 and opens its inline help on ?', async () => {
  const terminal = createTerminal({
    backend: createXtermBackend(),
    cols: 100,
    rows: 28,
  })
  const result = await new Promise<{
    exitCode: number
    signal: number | undefined
    previewScreen: string
    helpScreen: string
  }>((resolve, reject) => {
    let settled = false
    let stage: 'wait-menu' | 'wait-preview' | 'wait-help' | 'done' = 'wait-menu'
    let previewScreen = ''
    let helpScreen = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    const child = pty.spawn(pnpmBinary, ['run', 'wiz'], {
      cwd: repoRoot,
      cols: 100,
      rows: 28,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        NO_COLOR: '1',
        npm_config_userconfig:
          process.platform === 'win32' ? 'NUL' : '/dev/null',
        SOCKET_SHIM_ACTIVE_PNPM: '1',
        NWSAPI_WIZARD_ANIMATIONS: '0',
      },
    })
    const timeout = setTimeout(() => {
      child.kill()
      if (!settled) {
        settled = true
        void terminal.close()
        reject(new Error(`Interactive wizard timed out at stage ${stage}`))
      }
    }, 15_000)

    function advance() {
      if (settled) {
        return
      }
      const screen = terminal.getText()
      if (stage === 'wait-menu' && screen.includes('quit')) {
        stage = 'wait-preview'
        clearTimeout(timer)
        timer = setTimeout(() => child.write('6'), 120)
      } else if (
        stage === 'wait-preview' &&
        screen.includes('pnpm run setup:rust')
      ) {
        previewScreen = screen
        stage = 'wait-help'
        clearTimeout(timer)
        timer = setTimeout(() => child.write('?'), 120)
      } else if (stage === 'wait-help' && screen.includes('--toolchain-only')) {
        helpScreen = screen
        stage = 'done'
        clearTimeout(timer)
        timer = setTimeout(() => {
          child.write('\u001b')
          setTimeout(() => child.write('q'), 80)
        }, 120)
      }
    }

    child.onData(chunk => {
      terminal.feed(chunk)
      advance()
    })
    child.onExit(({ exitCode, signal }) => {
      clearTimeout(timeout)
      clearTimeout(timer)
      if (settled) {
        return
      }
      settled = true
      void terminal.close()
      resolve({ exitCode, signal, previewScreen, helpScreen })
    })
  })

  expect(result.exitCode).toBe(0)
  expect(result.signal).toBe(0)
  expect(result.previewScreen).toContain('Set up Rust toolchain')
  expect(result.previewScreen).toContain('Set up Rust toolchain · Optional')
  expect(result.previewScreen).toContain('pnpm run setup:rust')
  expect(result.helpScreen).toContain('--toolchain-only')
  expect(result.helpScreen).toContain('--print-channel')
})
