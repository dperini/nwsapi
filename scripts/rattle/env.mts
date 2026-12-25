import { spawnSync } from 'node:child_process'
import { REPO_ROOT } from '../lib/paths.mts'

export const RATTLE_DOCKER_IMAGE = 'dmitriiz/rattle:latest'

export const RATTLE_TARGETS: readonly string[] = [
  '//has:all',
  '//stream:all',
  '//dom_core:all',
  '//dom_tree:all',
  '//dom_query:all',
  '//dom_html5:all',
  '//dom_css:all',
  '//dom_web_apis:all',
  '//node:all',
]

export function runDockerBazel(
  cmd: string,
  root: string = REPO_ROOT,
): number {
  const res = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--platform',
      'linux/amd64',
      '-v',
      `${root}/rattle:/work`,
      '-v',
      `${root}/bench/fixtures/selectors.html:/tmp/selectors.html:ro`,
      '-v',
      '/private/tmp/rattle-bazel-cache:/cache',
      '-w',
      '/work',
      RATTLE_DOCKER_IMAGE,
      'bash',
      '-c',
      cmd,
    ],
    { cwd: root, stdio: 'inherit' },
  )
  return res.status ?? 1
}
