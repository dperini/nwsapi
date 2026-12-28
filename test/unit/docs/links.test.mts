import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { auditDocEnforcers } from '../../../scripts/docs/enforcers/check.mts'
import {
  checkDocsLinks,
  extractRelativeLinks,
} from '../../../scripts/docs/links/check.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('extractRelativeLinks ignores code blocks, anchors, and external URLs', () => {
  const md = [
    'See [real](docs/ok.md#sec) and [ext](https://example.com) and [hash](#top).',
    'Inline `[ignored](missing.md)` stays ignored.',
    '```md',
    '[also-ignored](missing-2.md)',
    '```',
  ].join('\n')
  expect(extractRelativeLinks(md)).toEqual(['docs/ok.md'])
})

test('checkDocsLinks and auditDocEnforcers detect broken links and missing enforcers', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-docs-links-'))
  tempDirs.push(root)
  mkdirSync(path.join(root, 'docs'), { recursive: true })
  mkdirSync(path.join(root, 'docs/agents.md'), { recursive: true })
  writeFileSync(path.join(root, 'docs/target.md'), '# Target\n')
  writeFileSync(
    path.join(root, 'README.md'),
    '[Target](docs/target.md) [Missing](docs/missing.md)\n',
  )
  const links = checkDocsLinks(root, ['README.md'])
  expect(links.status).toBe('failed')
  expect(links.findings).toHaveLength(1)

  writeFileSync(
    path.join(root, 'docs/agents.md/example.md'),
    'Enforced by `scripts/check/nonexistent.mts`.\n',
  )
  const infoAudit = auditDocEnforcers(root, false)
  expect(infoAudit.status).toBe('passed')
  expect(infoAudit.findings).toHaveLength(1)
  const strictAudit = auditDocEnforcers(root, true)
  expect(strictAudit.status).toBe('failed')
})
