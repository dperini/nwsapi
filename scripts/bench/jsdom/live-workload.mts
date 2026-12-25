import { performance } from 'node:perf_hooks'
import { JSDOM } from 'jsdom'
import { message } from '@optique/core/message'
import { runHelpOnlyCli } from '../../lib/cli/parser.mts'
import { isMainModule } from '../../lib/run-node.mts'
import factory from '../../../dist/nwsapi.js'

export function buildRealisticAppHtml(cardCount: number): string {
  const cards: string[] = []
  for (let i = 0; i < cardCount; i++) {
    const featured = i % 7 === 0 ? ' featured' : ''
    const status = i % 3 === 0 ? 'open' : 'closed'
    cards.push(
      `<article id="card-${i}" class="card${featured}" data-status="${status}">` +
        `<header class="card-head"><h3 class="card-title">Task ${i}</h3><span class="badge">${status}</span></header>` +
        `<p class="card-body">Details for item ${i}</p>` +
        `<footer class="card-actions"><button class="btn primary" data-testid="run-${i}">Run</button><button class="btn ghost">Dismiss</button></footer>` +
        `</article>`,
    )
  }
  return `<!DOCTYPE html><html><body><main id="app" class="shell"><nav class="top-nav"><a href="/home" class="nav-link active">Home</a><a href="/tasks" class="nav-link">Tasks</a></nav><section class="grid">${cards.join('')}</section></main></body></html>`
}

const MUTATION_QUERIES = [
  'main#app section.grid > article.card.featured',
  'article.card button.btn.primary',
  'article[data-status="open"] .badge',
  'section.grid article.card:nth-child(odd) h3.card-title',
  'article.card > footer.card-actions > button.ghost',
  'article.card:has(> footer > button.primary)',
]

export function buildStylesheetRules(count: number): string[] {
  const base = [
    '#app',
    '.shell',
    '.top-nav',
    'nav.top-nav a.nav-link',
    'nav.top-nav a.nav-link.active',
    'section.grid',
    'article.card',
    'article.card.featured',
    'article.card > header.card-head',
    'article.card h3.card-title',
    'article.card .badge',
    'article.card p.card-body',
    'article.card footer.card-actions',
    'article.card button.btn',
    'article.card button.btn.primary',
    'article.card button.btn.ghost',
    'article[data-status="open"]',
    'article[data-status="closed"]',
    'main#app > section.grid > article.featured button.primary',
    'footer.card-actions > button + button',
  ]
  const rules: string[] = []
  for (let i = 0; i < count; i++) {
    if (i < base.length) {
      rules.push(base[i]!)
    } else {
      rules.push(`section.grid .unused-rule-${i} > span.label-${i}`)
    }
  }
  return rules
}

export function runMutationWorkload(rounds: number) {
  const html = buildRealisticAppHtml(120)

  // Baseline: native jsdom (@asamuzakjp/dom-selector)
  const domBase = new JSDOM(html)
  const docBase = domBase.window.document
  const gridBase = docBase.querySelector('section.grid')!
  const t0Base = performance.now()
  let baseMatches = 0
  for (let r = 0; r < rounds; r++) {
    const added = docBase.createElement('article')
    added.id = `dyn-${r}`
    added.className = 'card featured'
    added.setAttribute('data-status', 'open')
    added.innerHTML =
      '<header class="card-head"><h3 class="card-title">New</h3><span class="badge">open</span></header><footer class="card-actions"><button class="btn primary">Go</button><button class="btn ghost">X</button></footer>'
    gridBase.appendChild(added)
    for (let q = 0; q < MUTATION_QUERIES.length; q++) {
      baseMatches += docBase.querySelectorAll(MUTATION_QUERIES[q]!).length
    }
    added.setAttribute('data-tick', String(r))
    added.classList.toggle('featured')
    for (let q = 0; q < MUTATION_QUERIES.length; q++) {
      baseMatches += docBase.querySelectorAll(MUTATION_QUERIES[q]!).length
    }
    gridBase.removeChild(added)
  }
  const baseMs = performance.now() - t0Base
  domBase.window.close()

  // Candidate: nwsapi v3 with incremental SoA
  const domNw = new JSDOM(html)
  const docNw = domNw.window.document
  const nw = factory(domNw.window)
  const gridNw = docNw.querySelector('section.grid')!
  // Warm snapshot once
  nw.select('article.card', docNw)
  nw.select('article.card', docNw)

  const t0Nw = performance.now()
  let nwMatches = 0
  for (let r = 0; r < rounds; r++) {
    const added = docNw.createElement('article')
    added.id = `dyn-${r}`
    added.className = 'card featured'
    added.setAttribute('data-status', 'open')
    added.innerHTML =
      '<header class="card-head"><h3 class="card-title">New</h3><span class="badge">open</span></header><footer class="card-actions"><button class="btn primary">Go</button><button class="btn ghost">X</button></footer>'
    gridNw.appendChild(added)
    for (let q = 0; q < MUTATION_QUERIES.length; q++) {
      nwMatches += nw.select(MUTATION_QUERIES[q]!, docNw).length
    }
    added.setAttribute('data-tick', String(r))
    added.classList.toggle('featured')
    for (let q = 0; q < MUTATION_QUERIES.length; q++) {
      nwMatches += nw.select(MUTATION_QUERIES[q]!, docNw).length
    }
    gridNw.removeChild(added)
  }
  const nwMs = performance.now() - t0Nw
  domNw.window.close()

  return { baseMs, nwMs, speedup: baseMs / nwMs, baseMatches, nwMatches }
}

export function runSelectorSetWorkload(ruleCount: number, iters: number) {
  const html = buildRealisticAppHtml(120)
  const rules = buildStylesheetRules(ruleCount)
  const dom = new JSDOM(html)
  const doc = dom.window.document
  const nw = factory(dom.window)
  const set = nw.compileSet(rules)

  // Warm
  set.matchAll(doc)

  const t0Base = performance.now()
  let baseTotal = 0
  for (let i = 0; i < iters; i++) {
    for (let r = 0; r < rules.length; r++) {
      baseTotal += doc.querySelectorAll(rules[r]!).length
    }
  }
  const baseMs = performance.now() - t0Base

  const t0Set = performance.now()
  let setTotal = 0
  let bloomPruned = 0
  for (let i = 0; i < iters; i++) {
    const res = set.matchAll(doc)
    bloomPruned += res.bloomPruned
    for (let r = 0; r < res.matches.length; r++) {
      setTotal += res.matches[r]!.length
    }
  }
  const setMs = performance.now() - t0Set
  dom.window.close()

  return {
    ruleCount,
    baseMs,
    setMs,
    speedup: baseMs / setMs,
    baseTotal,
    setTotal,
    bloomPruned,
  }
}

export function runLiveWorkloadBenchmark() {
  const mut = runMutationWorkload(15)
  const batch = runSelectorSetWorkload(120, 5)

  return {
    mutationInterleaved: {
      jsdomDefaultMs: Number(mut.baseMs.toFixed(2)),
      nwsapiIncrementalSoaMs: Number(mut.nwMs.toFixed(2)),
      speedup: `${mut.speedup.toFixed(2)}x`,
      parityOk: mut.baseMatches === mut.nwMatches,
    },
    selectorSetCascade: {
      rules: batch.ruleCount,
      jsdomLoopMs: Number(batch.baseMs.toFixed(2)),
      nwsapiSelectorSetMs: Number(batch.setMs.toFixed(2)),
      speedup: `${batch.speedup.toFixed(2)}x`,
      parityOk: batch.baseTotal === batch.setTotal,
      bloomPruned: batch.bloomPruned,
    },
  }
}

if (isMainModule(import.meta.url)) {
  if (
    !runHelpOnlyCli(
      'bench:jsdom:workload',
      process.argv.slice(2),
      message`Benchmark mutation-interleaved and SelectorSet jsdom workloads.`,
    )
  ) {
    console.log(JSON.stringify(runLiveWorkloadBenchmark(), null, 2))
  }
}
