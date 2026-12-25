import { execFileSync } from 'node:child_process'
import { RATTLE_TARGETS } from './env.mts'

const mode = process.argv[2] ?? 'build'

const args = [
  'exec',
  'nwsapi-rattle-dev',
  'bazel',
  '--output_user_root=/cache',
  mode === 'test' ? 'test' : 'build',
  ...RATTLE_TARGETS,
]

execFileSync('docker', args, { stdio: 'inherit' })
