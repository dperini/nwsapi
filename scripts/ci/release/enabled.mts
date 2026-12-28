import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../../lib/paths.mts'
import { isMainModule } from '../../lib/run-node.mts'

export function isReleaseEnabled(root = REPO_ROOT): boolean {
  const request = JSON.parse(
    readFileSync(path.join(root, '.config/release-request.json'), 'utf8'),
  ) as { version?: string | null }
  return request.version !== null && request.version !== undefined
}

export function writeReleaseEnabledOutput(
  root = REPO_ROOT,
  outputPath = process.env['GITHUB_OUTPUT'],
): boolean {
  const enabled = isReleaseEnabled(root)
  if (outputPath) {
    appendFileSync(outputPath, `enabled=${String(enabled)}\n`, 'utf8')
  }
  return enabled
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(
      'Usage: node scripts/ci/release/enabled.mts\nReads .config/release-request.json and writes enabled=<bool> to GITHUB_OUTPUT.',
    )
  } else {
    const enabled = writeReleaseEnabledOutput()
    console.log(`release enabled=${String(enabled)}`)
  }
}
