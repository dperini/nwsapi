import presets from '../presets.mjs'

const ENGINES = [
  {
    name: 'nwsapi',
    script: '/browser/engines/nwsapi.js',
    query: (doc, selector) => doc.defaultView.NW.Dom.select(selector, doc),
  },
  {
    name: 'qsa',
    script: null,
    query: (doc, selector) => doc.querySelectorAll(selector),
  },
]

const FIXTURE_URL = '/fixtures/selectors.html'
const WARMUP_ITERS = 32
const ROUNDS = 7
const MIN_ROUND_MS = 25
const MIN_ROUND_ITERS = 32

let stopped = false
let running = false

const byId = id => document.getElementById(id)

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid]
}

function formatResult(usPerOp) {
  const opsPerSec = usPerOp > 0 ? Math.round(1e6 / usPerOp) : 0
  const usLabel = usPerOp < 10 ? usPerOp.toFixed(2) : usPerOp.toFixed(1)
  return `${usLabel} µs (${opsPerSec.toLocaleString()} ops/s)`
}

function resultsAgree(a, b) {
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function createIframe(engine) {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement('iframe')
    iframe.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden;'
    iframe.src = FIXTURE_URL
    iframe.onload = () => {
      const doc = iframe.contentDocument
      if (!engine.script) {
        resolve({ iframe, doc })
        return
      }
      const script = doc.createElement('script')
      script.src = engine.script
      script.onload = () => resolve({ iframe, doc })
      script.onerror = () => reject(new Error(`Failed to load ${engine.script}`))
      doc.head.appendChild(script)
    }
    iframe.onerror = () => reject(new Error(`Failed to load ${FIXTURE_URL}`))
    document.body.appendChild(iframe)
  })
}

function measureSelector(doc, queryFn, selector) {
  for (let i = 0; i < WARMUP_ITERS; i++) {
    queryFn(doc, selector)
  }
  const samples = []
  for (let r = 0; r < ROUNDS; r++) {
    let iters = 0
    const start = performance.now()
    while (performance.now() - start < MIN_ROUND_MS || iters < MIN_ROUND_ITERS) {
      for (let i = 0; i < 8; i++) {
        queryFn(doc, selector)
      }
      iters += 8
    }
    const elapsedMs = performance.now() - start
    samples.push((elapsedMs * 1000) / iters)
  }
  return median(samples)
}

function renderTable(selectors) {
  const head = byId('perf-head')
  const body = byId('perf-body')
  head.innerHTML = ''
  body.innerHTML = ''

  const headRow = document.createElement('tr')
  const selTh = document.createElement('th')
  selTh.textContent = 'Selector'
  headRow.appendChild(selTh)
  for (const engine of ENGINES) {
    const th = document.createElement('th')
    th.textContent = engine.name
    headRow.appendChild(th)
  }
  head.appendChild(headRow)

  return selectors.map(selector => {
    const tr = document.createElement('tr')
    const tdSel = document.createElement('td')
    tdSel.className = 'selector'
    tdSel.textContent = selector
    tr.appendChild(tdSel)

    const cells = ENGINES.map(() => {
      const td = document.createElement('td')
      td.textContent = '—'
      tr.appendChild(td)
      return td
    })
    body.appendChild(tr)
    return { selector, cells }
  })
}

async function runPreset(presetName) {
  if (running) return
  running = true
  stopped = false
  const selectors = presets[presetName] ?? []
  const rows = renderTable(selectors)
  const msg = byId('message')
  msg.textContent = `Loading ${ENGINES.length} isolated iframes...`

  const frames = await Promise.all(ENGINES.map(createIframe))
  msg.textContent = `Running ${selectors.length} selectors (${presetName})...`

  try {
    for (const row of rows) {
      if (stopped) break
      const outcomes = frames.map(({ doc }, idx) => {
        const engine = ENGINES[idx]
        try {
          const matched = engine.query(doc, row.selector)
          const us = measureSelector(doc, engine.query, row.selector)
          return { ok: true, matched, us }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      })

      const baseline = outcomes.find(o => o.ok)?.matched
      const validUs = outcomes.filter(o => o.ok).map(o => o.us)
      const minUs = validUs.length > 0 ? Math.min(...validUs) : Infinity

      outcomes.forEach((outcome, idx) => {
        const cell = row.cells[idx]
        if (!outcome.ok) {
          cell.className = 'black'
          cell.textContent = `ERROR: ${outcome.error}`
          return
        }
        const agrees = resultsAgree(outcome.matched, baseline)
        cell.textContent = `${formatResult(outcome.us)} [${outcome.matched.length}]`
        if (!agrees) {
          cell.className = 'yellow'
        } else if (outcome.us <= minUs * 1.05) {
          cell.className = 'green'
        } else {
          cell.className = 'red'
        }
      })

      await new Promise(r => setTimeout(r, 0))
    }
    msg.textContent = stopped ? 'Stopped.' : `Completed ${selectors.length} selectors (${presetName}).`
  } finally {
    for (const { iframe } of frames) {
      iframe.remove()
    }
    running = false
  }
}

function init() {
  const select = byId('presets')
  for (const [name, list] of Object.entries(presets)) {
    const opt = document.createElement('option')
    opt.value = name
    opt.textContent = `${name} (${list.length})`
    select.appendChild(opt)
  }
  select.value = 'default'
  renderTable(presets.default ?? [])

  byId('start').addEventListener('click', () => {
    void runPreset(select.value || 'default')
  })
  byId('stop').addEventListener('click', () => {
    stopped = true
  })
  select.addEventListener('change', () => {
    if (!running) {
      renderTable(presets[select.value] ?? [])
    }
  })
}

init()
