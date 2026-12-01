import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import nwsapiFactory from '../../src/nwsapi.js'
import presets from '../presets.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_PATH = path.join(here, '..', 'fixtures', 'selectors.html')

function parseArgs(argv) {
  const opts = { list: false, preset: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--list') opts.list = true
    else if (argv[i] === '--preset' && argv[i + 1]) opts.preset = argv[++i]
  }
  return opts
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid]
}

function measure(fn) {
  for (let i = 0; i < 32; i++) fn()
  const samples = []
  for (let r = 0; r < 7; r++) {
    let iters = 0
    const start = performance.now()
    while (performance.now() - start < 25 || iters < 32) {
      for (let i = 0; i < 8; i++) fn()
      iters += 8
    }
    samples.push(((performance.now() - start) * 1000) / iters)
  }
  return median(samples)
}

const opts = parseArgs(process.argv.slice(2))
if (opts.list) {
  for (const [name, list] of Object.entries(presets)) {
    console.log(`${name.padEnd(48)} ${String(list.length).padStart(3)} selectors`)
  }
  process.exit(0)
}

const html = readFileSync(FIXTURE_PATH, 'utf8')
const dom = new JSDOM(html)
const doc = dom.window.document
const NW = nwsapiFactory({ document: doc, DOMException: dom.window.DOMException })

const groups = opts.preset ? [opts.preset] : Object.keys(presets)
for (const groupName of groups) {
  const selectors = presets[groupName]
  if (!selectors) {
    console.error(`Unknown preset: ${groupName}`)
    process.exit(1)
  }
  console.log(`\n=== ${groupName} (${selectors.length}) ===`)
  for (const selector of selectors) {
    try {
      const a = NW.select(selector, doc)
      const b = doc.querySelectorAll(selector)
      const nwUs = measure(() => NW.select(selector, doc))
      const qsaUs = measure(() => doc.querySelectorAll(selector))
      const ratio = qsaUs / nwUs
      console.log(
        `${selector.padEnd(44)} nwsapi=${nwUs.toFixed(1)}µs  qsa=${qsaUs.toFixed(1)}µs  (${ratio.toFixed(2)}x) [${a.length}/${b.length}]`,
      )
    } catch (err) {
      console.log(`${selector.padEnd(44)} ERROR: ${err.message}`)
    }
  }
}
