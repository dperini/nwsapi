import { isMainModule, runNode } from '../lib/run-node.mts'
import {
  BENCHMARK_CACHE_PATH,
  BENCHMARK_MEMORY_PATH,
  BENCHMARK_SELECTORS_PATH,
} from '../lib/paths.mts'

const entries = {
  cache: BENCHMARK_CACHE_PATH,
  memory: BENCHMARK_MEMORY_PATH,
  selectors: BENCHMARK_SELECTORS_PATH,
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(
      'Usage: pnpm run bench:selectors [cache|memory|selectors] [args...]',
    )
  } else {
    const [name, ...args] = argv
    if (!name || !Object.hasOwn(entries, name)) {
      throw new Error('Choose cache, memory, or selectors.')
    }
    // The outer repository runner supplies the compile-cache environment.
    runNode('--expose-gc', [entries[name as keyof typeof entries], ...args])
  }
}
