import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as nodePty from 'node-pty'
import { createTerminal } from '@termless/core'
import { createXtermBackend } from '@termless/xtermjs'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const developEntry = fileURLToPath(
  new URL('../../../scripts/develop/run.mts', import.meta.url),
)

function runWizardPty(args, { cols = 100, rows = 28, onText } = {}) {
  const terminal = createTerminal({
    backend: createXtermBackend(),
    cols,
    rows,
  })
  return new Promise((resolve, reject) => {
    const child = nodePty.spawn(process.execPath, [developEntry, ...args], {
      cwd: repoRoot,
      cols,
      rows,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        FORCE_COLOR: '1',
      },
    })
    let finished = false
    let settleTimer = null
    const cleanup = () => {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
      terminal.close?.()
      child._socket?.destroy?.()
      child._inSocket?.destroy?.()
      child._outSocket?.destroy?.()
    }
    const timeout = setTimeout(() => {
      if (!finished) {
        finished = true
        cleanup()
        child.kill()
        reject(
          new Error(
            `Timed out waiting for wizard PTY (${args.join(' ')}).\nScreen:\n${terminal.getText()}`,
          ),
        )
      }
    }, 15_000)
    timeout.unref?.()

    child.onData(chunk => {
      terminal.feed(chunk)
      if (settleTimer) {
        clearTimeout(settleTimer)
      }
      settleTimer = setTimeout(() => {
        if (!finished && onText) {
          onText(terminal.getText(), child)
        }
      }, 150)
      settleTimer.unref?.()
    })

    child.onExit(({ exitCode }) => {
      if (!finished) {
        finished = true
        clearTimeout(timeout)
        const text = terminal.getText()
        cleanup()
        resolve({
          exitCode,
          text,
        })
      }
    })
  })
}

test(
  'OpenTUI developer wizard renders in a real PTY via node-pty and termless and supports keyboard navigation',
  {
    skip:
      process.platform === 'win32'
        ? 'OpenTUI PTY rendering is not supported under Windows ConPTY'
        : false,
  },
  async () => {
  let step = 0
  let sawPreviewUpdate = false
  const result = await runWizardPty([], {
    cols: 100,
    rows: 28,
    onText(text, child) {
      if (step === 0 && text.includes('nwsapi v2 / Developer menu')) {
        step = 1
        child.write('3')
      } else if (step === 1 && text.includes('npm run review')) {
        sawPreviewUpdate = true
        step = 2
        child.write('q')
      }
    },
  })
  assert.equal(result.exitCode, 0)
    assert.equal(sawPreviewUpdate, true)
  },
)

test(
  'wizard falls back cleanly to plain prompts on small terminals in a real PTY',
  {
    skip:
      process.platform === 'win32'
        ? 'node-pty Windows ConPTY leaves open handles that hang the test worker on exit; plain-prompt fallback is covered by develop-plain.test.mjs'
        : false,
  },
  async () => {
  let sentQuit = false
  const result = await runWizardPty([], {
    cols: 60,
    rows: 16,
    onText(text, child) {
      if (!sentQuit && text.includes('Preview a task: 1–4, or q to quit:')) {
        sentQuit = true
        child.write('q\r')
      }
    },
  })
  assert.equal(result.exitCode, 0)
  assert.equal(sentQuit, true)
  assert.match(result.text, /nwsapi v2 developer menu/)
})
