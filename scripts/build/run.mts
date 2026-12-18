import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'rolldown'
import { transform as swcTransform } from '@swc/core'
import { transform } from 'rolldown/utils'
import {
  browserOutputs,
  entries,
  externalEntries,
} from '../../.config/build.config.mts'
import { externalLoaderPlugin } from '../../.config/repo/rolldown/external-loaders.mts'
import { checkUnicodeEs5 } from '../unicode-es5/check.mts'
import { bundleEngine } from '../rolldown/engine.mts'
import { postBuild } from './post.mts'
import { lowerToEs5 } from './post/es5.mts'
import { isMainModule } from '../lib/run-node.mts'

export async function buildIifeFragment(
  input: string,
  name: string,
  plugins = false,
) {
  const result = await build({
    input,
    platform: 'browser',
    ...(plugins ? { plugins: [externalLoaderPlugin()] } : {}),
    write: false,
    output: { format: 'iife', name, generatedCode: { symbols: false } },
  })
  const chunk = result.output[0]
  if (!chunk || chunk.type !== 'chunk') {
    throw new Error(`Rolldown produced no output for ${name}`)
  }
  return chunk.code
}

export async function buildDomSelectorAdapter(source: string, output: string) {
  await build({
    input: source,
    platform: 'node',
    external: ['../nwsapi.js', '../modules/nwsapi-legacy.js', 'css-tree'],
    output: { file: output, format: 'cjs' },
  })
  const adapter = await readFile(output, 'utf8')
  const lowered = await swcTransform(adapter, {
    swcrc: false,
    configFile: false,
    isModule: false,
    env: { targets: { node: '12' } },
    jsc: { parser: { syntax: 'ecmascript' } },
  })
  await writeFile(output, lowered.code, 'utf8')
}

export async function buildCoreAndExtensionEntries(
  coreCode: string,
  directionCode: string,
  attributesCode: string,
) {
  for (const entry of entries) {
    if (
      entry.source === 'src/bin/nwsapi.mts' ||
      entry.source === 'src/bin/tui.mts' ||
      entry.source === 'src/runtime/index.mts' ||
      entry.source === 'src/aot/plugin.mts'
    ) {
      continue
    }
    if (entry.source === 'src/adapter/dom-selector.mts') {
      await buildDomSelectorAdapter(entry.source, entry.output)
      continue
    }
    let source = await readFile(entry.source, 'utf8')
    if (entry.source === 'src/extension/legacy/register.mts') {
      const marker = '/* @bundle:legacy-attributes */ {}'
      if (!source.includes(marker)) {
        throw new Error('Missing legacy attributes bundle marker')
      }
      source = source.replace(
        marker,
        () =>
          `(function () {\n${attributesCode}\nreturn legacyAttributes\n})()`,
      )
    }
    if (entry.source === 'src/core/initialize/load.mts') {
      const coreMarker = '/* @bundle:core */ {}'
      if (!source.includes(coreMarker)) {
        throw new Error('Missing core factory bundle marker')
      }
      source = source.replace(
        coreMarker,
        () => `(function () {\n${coreCode}\nreturn core\n})()`,
      )
      const marker = '/* @bundle:direction */ {}'
      if (!source.includes(marker)) {
        throw new Error('Missing Unicode direction bundle marker')
      }
      source = source.replace(
        marker,
        () => `(function () {\n${directionCode}\nreturn unicodeDirection\n})()`,
      )
    }
    const result = await transform(entry.source, source, {
      lang: 'ts',
      sourceType: 'script',
    })
    if (result.errors.length) {
      throw new Error(result.errors.map(error => error.message).join('\n'))
    }
    await mkdir(path.dirname(entry.output), { recursive: true })
    let code =
      entry.source === 'src/core/initialize/load.mts'
        ? await bundleEngine(result.code)
        : result.code
    if (browserOutputs.has(entry.output)) {
      code = await lowerToEs5(code)
    }
    await writeFile(entry.output, code, 'utf8')
  }
}

export async function buildCliAndAotBundles() {
  const enginePath = fileURLToPath(
    new URL('../../dist/nwsapi.js', import.meta.url),
  )
  const legacyPath = fileURLToPath(
    new URL('../../dist/modules/nwsapi-legacy.js', import.meta.url),
  )
  const paths = {
    [enginePath]: '../nwsapi.js',
    [legacyPath]: '../modules/nwsapi-legacy.js',
  }
  await build({
    input: './src/bin/nwsapi.mts',
    platform: 'node',
    external: ['jsdom', 'css-tree', enginePath, legacyPath],
    output: { file: './dist/bin/nwsapi.js', format: 'cjs', paths },
  })
  await build({
    input: './src/bin/tui.mts',
    platform: 'node',
    external: ['jsdom', 'css-tree', enginePath, legacyPath],
    output: {
      file: './dist/bin/tui.mjs',
      format: 'esm',
      codeSplitting: false,
      paths,
    },
  })
  await build({
    input: './src/runtime/index.mts',
    platform: 'browser',
    output: {
      file: './dist/runtime.mjs',
      format: 'esm',
      minify: false,
      generatedCode: { symbols: false },
    },
  })
  await build({
    input: './src/aot/plugin.mts',
    platform: 'node',
    external: ['acorn', 'node:fs', 'node:path'],
    output: { file: './dist/aot/plugin.mjs', format: 'esm' },
  })
}

export async function runBuild() {
  checkUnicodeEs5()
  for (const name of externalEntries) {
    await build({
      input: `./src/external/${name}.js`,
      platform: 'neutral',
      plugins: [externalLoaderPlugin()],
      output: { file: `./dist/external/${name}.js`, format: 'cjs' },
    })
  }
  const directionCode = await buildIifeFragment(
    './src/core/unicode/direction.mts',
    'unicodeDirection',
    true,
  )
  const attributesCode = await buildIifeFragment(
    './src/extension/legacy/attributes.mts',
    'legacyAttributes',
  )
  const coreCode = await buildIifeFragment(
    './src/core/initialize/factory.mts',
    'core',
  )
  await buildCoreAndExtensionEntries(coreCode, directionCode, attributesCode)
  await buildCliAndAotBundles()
  const { copyOpenTuiAssets, currentOpenTuiTarget } =
    await import('../cli/ui/assets.mts')
  await copyOpenTuiAssets('.', currentOpenTuiTarget())
  await postBuild()
  console.error('Built JavaScript in dist/')
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: pnpm run build')
  } else {
    await runBuild()
  }
}
