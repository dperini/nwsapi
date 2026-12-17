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
import { checkCommands } from '../../../../scripts/commands/check.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkCommands enforces package.json parity, mise tasks, and updates AGENTS.md table', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-commands-check-'))
  tempDirs.push(root)
  mkdirSync(path.join(root, '.config'), { recursive: true })
  mkdirSync(path.join(root, 'scripts/check'), { recursive: true })
  writeFileSync(
    path.join(root, 'scripts/check/run.mts'),
    'export const x = 1\n',
  )
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      scripts: { check: 'node scripts/run.mts scripts/check/run.mts' },
    }),
  )
  writeFileSync(
    path.join(root, '.config/commands.json'),
    JSON.stringify({
      schemaVersion: 1,
      commands: [
        {
          name: 'check',
          category: 'check',
          description: 'Run checks.',
          command: 'node scripts/run.mts scripts/check/run.mts',
          entry: 'scripts/check/run.mts',
          keywords: ['check'],
          featured: true,
        },
      ],
    }),
  )
  writeFileSync(
    path.join(root, 'AGENTS.md'),
    '# Agents\n\n<!-- commands:start -->\n<!-- commands:end -->\n',
  )
  writeFileSync(
    path.join(root, 'mise.toml'),
    '[tasks.check]\ndescription = "Checks"\nrun = "pnpm run check"\n',
  )

  const stale = checkCommands(root)
  expect(
    stale.findings.some(f => f.code === 'STALE_AGENTS_COMMAND_TABLE'),
  ).toBe(true)

  const updated = checkCommands(root, { update: true })
  expect(
    updated.findings.some(f => f.code === 'STALE_AGENTS_COMMAND_TABLE'),
  ).toBe(false)
  expect(readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toContain(
    '`pnpm run check`',
  )

  const missingWiz = checkCommands(root, {
    tasks: [
      {
        script: 'missing:task',
        name: 'Missing',
        description: 'Missing',
        detail: 'Missing',
        next: 'None',
      },
    ],
  })
  expect(missingWiz.findings.some(f => f.code === 'UNDECLARED_WIZ_TASK')).toBe(
    true,
  )
})
