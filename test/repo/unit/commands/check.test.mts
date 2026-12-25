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

test('commands:check parses folded YAML skill descriptions and renders playbook args', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-commands-yaml-'))
  tempDirs.push(root)
  mkdirSync(path.join(root, '.config'), { recursive: true })
  mkdirSync(path.join(root, '.claude/skills/demo'), { recursive: true })
  mkdirSync(path.join(root, 'docs/repo/development'), { recursive: true })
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
          mutates: false,
        },
      ],
    }),
  )
  writeFileSync(
    path.join(root, '.config/playbooks.json'),
    JSON.stringify({
      schemaVersion: 1,
      playbooks: [
        {
          id: 'audit',
          description: 'Run scorecard audit.',
          steps: [{ script: 'check', args: ['--scorecard'] }],
        },
      ],
    }),
  )
  writeFileSync(
    path.join(root, '.claude/skills/demo/SKILL.md'),
    [
      '---',
      'name: demo-skill',
      'description: >-',
      '  First line of description',
      '  and second line.',
      '---',
      '# Demo',
      '',
    ].join('\n'),
  )
  writeFileSync(
    path.join(root, 'AGENTS.md'),
    '<!-- commands:start -->\n<!-- commands:end -->\n<!-- playbooks:start -->\n<!-- playbooks:end -->\n',
  )
  writeFileSync(
    path.join(root, 'docs/repo/development/agent-guidance.md'),
    '<!-- skills:start -->\n<!-- skills:end -->\n',
  )

  const updated = checkCommands(root, { update: true })
  expect(updated.status).toBe('passed')
  expect(
    readFileSync(
      path.join(root, 'docs/repo/development/agent-guidance.md'),
      'utf8',
    ),
  ).toContain('First line of description and second line.')
  expect(readFileSync(path.join(root, 'AGENTS.md'), 'utf8')).toContain(
    '`check --scorecard`',
  )
})
