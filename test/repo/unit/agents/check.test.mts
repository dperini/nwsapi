import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { checkAgents } from '../../../../scripts/agents/check.mts'
import { setupAgentAliases } from '../../../../scripts/setup/agents.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('setupAgentAliases mirrors skill references and checkAgents validates aliases and links', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-agents-check-'))
  tempDirs.push(root)
  mkdirSync(path.join(root, '.claude/skills/example-skill/references'), {
    recursive: true,
  })
  mkdirSync(path.join(root, 'docs'), { recursive: true })
  writeFileSync(path.join(root, 'docs/guide.md'), '# Guide\n')
  writeFileSync(
    path.join(root, 'AGENTS.md'),
    '# Agents\n\n- [Guide](docs/guide.md)\n',
  )
  writeFileSync(
    path.join(root, '.claude/skills/example-skill/SKILL.md'),
    '---\nname: example-skill\n---\nSee [ref](references/checklist.md).\n',
  )
  writeFileSync(
    path.join(root, '.claude/skills/example-skill/references/checklist.md'),
    '# Checklist\n',
  )

  expect(checkAgents(root).status).toBe('failed')
  const created = setupAgentAliases(root, false)
  expect(created.issues).toEqual([])
  expect(
    existsSync(
      path.join(root, '.agents/skills/example-skill/references/checklist.md'),
    ),
  ).toBe(true)
  expect(checkAgents(root).status).toBe('passed')

  writeFileSync(
    path.join(root, 'AGENTS.md'),
    '# Agents\n\n- [Broken](docs/missing.md)\n',
  )
  const broken = checkAgents(root)
  expect(broken.status).toBe('failed')
  expect(broken.findings[0]?.code).toBe('BROKEN_DOC_LINK')
})
