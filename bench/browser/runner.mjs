import { do_not_optimize, measure } from '/vendor/mitata.mjs'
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
let stopped = false
let running = false

const byId = id => document.getElementById(id)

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

function createIframe(engine, customHtml = '') {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement('iframe')
    iframe.style.cssText =
      'position:absolute;width:0;height:0;border:0;visibility:hidden;'
    if (customHtml.trim()) {
      iframe.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${customHtml}</body></html>`
    } else {
      iframe.src = FIXTURE_URL
    }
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

async function measureSelector(doc, queryFn, selector) {
  const stats = await measure(() => {
    do_not_optimize(queryFn(doc, selector))
  })
  return stats.p50 / 1000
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
  msg.textContent = `Running ${selectors.length} selectors with mitata...`

  const handles = []
  try {
    for (const engine of ENGINES) {
      handles.push(await createIframe(engine))
    }
    for (let r = 0; r < rows.length; r++) {
      if (stopped) {
        msg.textContent = 'Stopped.'
        break
      }
      const { selector, cells } = rows[r]
      msg.textContent = `Benchmarking (${r + 1}/${rows.length}): ${selector}`
      const results = []
      const times = []

      for (let e = 0; e < ENGINES.length; e++) {
        const { doc } = handles[e]
        try {
          const out = Array.from(ENGINES[e].query(doc, selector))
          results.push(out)
          const us = await measureSelector(doc, ENGINES[e].query, selector)
          times.push(us)
          cells[e].textContent = formatResult(us)
        } catch (err) {
          results.push(null)
          times.push(Infinity)
          cells[e].className = 'black'
          cells[e].textContent = err instanceof Error ? err.message : 'Error'
        }
      }

      const baseline = results[results.length - 1]
      const minTime = Math.min(...times)
      for (let e = 0; e < ENGINES.length; e++) {
        if (times[e] === Infinity) continue
        if (baseline && !resultsAgree(results[e], baseline)) {
          cells[e].className = 'yellow'
        } else if (times[e] <= minTime * 1.05) {
          cells[e].className = 'green'
        } else {
          cells[e].className = 'red'
        }
      }
    }
    if (!stopped) {
      msg.textContent = `Completed ${rows.length} selectors in "${presetName}".`
    }
  } finally {
    for (const h of handles) h.iframe.remove()
    running = false
  }
}

let xrayHandle = null
let xrayHtmlKey = null

async function ensureXrayFrame(customHtml) {
  const key = customHtml.trim()
  if (xrayHandle && xrayHtmlKey === key) {
    return xrayHandle
  }
  if (xrayHandle) {
    xrayHandle.iframe.remove()
  }
  xrayHandle = await createIframe(ENGINES[0], key)
  xrayHtmlKey = key
  return xrayHandle
}

function describeElement(el) {
  let label = `<${el.localName}`
  if (el.id) label += `#${el.id}`
  if (typeof el.className === 'string' && el.className.trim()) {
    label += `.${el.className.trim().split(/\s+/).slice(0, 3).join('.')}`
  }
  label += '>'
  const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48)
  return txt ? `${label} "${txt}"` : label
}

async function runXray() {
  const selector = byId('xray-selector').value.trim()
  const customHtml = byId('xray-html').value
  if (!selector) return

  const { doc } = await ensureXrayFrame(customHtml)
  const nw = doc.defaultView.NW.Dom
  const plan = nw.explain(selector, doc)

  byId('m-strategy').textContent = plan.strategy
  byId('m-spec').textContent = `[${plan.specificity.join(', ')}]`
  byId('m-matches').textContent = `${plan.matchCount} / ${plan.totalElements}`

  const funnel = byId('xray-funnel')
  funnel.innerHTML = ''
  const maxCount = Math.max(1, plan.totalElements)
  for (const st of plan.stages) {
    const row = document.createElement('div')
    row.className = 'funnel-row'
    const pctWidth = Math.max(2, Math.round((st.outputCount / maxCount) * 100))
    row.innerHTML = `<div class="funnel-meta"><span>${st.label}</span><span>${st.outputCount} (${st.prunedPct}% pruned)</span></div><div class="funnel-track"><div class="funnel-fill" style="width:${pctWidth}%"></div></div>`
    funnel.appendChild(row)
  }

  const diags = byId('xray-diagnostics')
  diags.innerHTML = ''
  if (!plan.valid && plan.error) {
    const d = document.createElement('div')
    d.className = 'diag-item error'
    d.textContent = plan.error
    diags.appendChild(d)
  }
  for (const w of plan.warnings) {
    const d = document.createElement('div')
    d.className = 'diag-item warn'
    d.textContent = w
    diags.appendChild(d)
  }
  for (const h of plan.hints) {
    const d = document.createElement('div')
    d.className = 'diag-item'
    d.textContent = h
    diags.appendChild(d)
  }

  const repairsBox = byId('xray-repairs')
  repairsBox.innerHTML = ''
  for (const rep of plan.repairs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'repair-btn'
    btn.innerHTML = `<span>Apply repair: <strong>${rep.selector}</strong></span><span>${rep.matchCount} match(es)</span>`
    btn.addEventListener('click', () => {
      byId('xray-selector').value = rep.selector
      void runXray()
    })
    repairsBox.appendChild(btn)
  }

  const list = byId('xray-elements')
  const minBox = byId('xray-minimal-output')
  list.innerHTML = ''
  minBox.hidden = true

  if (plan.valid) {
    const matches = Array.from(nw.select(selector, doc))
    for (const el of matches.slice(0, 60)) {
      const li = document.createElement('li')
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'element-btn'
      btn.textContent = describeElement(el)
      btn.addEventListener('click', () => {
        const minSel = nw.minimalSelector(el, doc, { stable: true })
        minBox.hidden = false
        minBox.textContent = `minimalSelector(): ${minSel}`
      })
      li.appendChild(btn)
      list.appendChild(li)
    }

    // Quick head-to-head mitata race on this selector
    byId('m-speedup').textContent = 'Racing...'
    try {
      const nwUs = await measureSelector(doc, ENGINES[0].query, selector)
      const qsaUs = await measureSelector(doc, ENGINES[1].query, selector)
      const ratio = qsaUs / Math.max(nwUs, 0.001)
      byId('m-speedup').textContent =
        ratio >= 1
          ? `${ratio.toFixed(2)}× faster (${nwUs.toFixed(1)} vs ${qsaUs.toFixed(1)} µs)`
          : `${(1 / ratio).toFixed(2)}× slower (${nwUs.toFixed(1)} vs ${qsaUs.toFixed(1)} µs)`
    } catch {
      byId('m-speedup').textContent = 'Native QSA unsupported'
    }
  } else {
    byId('m-speedup').textContent = 'Invalid selector'
  }
}

async function runDistill() {
  const customHtml = byId('xray-html').value
  const { doc } = await ensureXrayFrame(customHtml)
  const nw = doc.defaultView.NW.Dom
  const summary = nw.distill(doc, { maxElements: 60 })
  const list = byId('xray-elements')
  const minBox = byId('xray-minimal-output')
  list.innerHTML = ''
  minBox.hidden = false
  minBox.textContent = `distill(): ${summary.distilledCount} key elements from ${summary.totalElements} DOM nodes`
  for (const item of summary.elements) {
    const li = document.createElement('li')
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'element-btn'
    btn.textContent = `${item.selector}  [${item.tag}${item.interactive ? ' • interactive' : ''}] ${item.text}`
    btn.addEventListener('click', () => {
      byId('xray-selector').value = item.selector
      void runXray()
    })
    li.appendChild(btn)
    list.appendChild(li)
  }
}

async function runSelectorSetRace() {
  const raw = byId('set-selectors').value
  const selectors = raw
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean)
  if (selectors.length === 0) return

  const status = byId('set-status')
  status.textContent = `Racing ${selectors.length} selectors...`
  const { doc } = await ensureXrayFrame('')
  const nw = doc.defaultView.NW.Dom
  const compiledSet = nw.compileSet(selectors)

  // Warm & verify parity
  const setRes = compiledSet.matchAll(doc)
  const setStats = await measure(() => {
    do_not_optimize(compiledSet.matchAll(doc))
  })
  const qsaStats = await measure(() => {
    let total = 0
    for (let i = 0; i < selectors.length; i++) {
      total += doc.querySelectorAll(selectors[i]).length
    }
    do_not_optimize(total)
  })
  const setUs = setStats.p50 / 1000
  const qsaUs = qsaStats.p50 / 1000
  const ratio = qsaUs / Math.max(setUs, 0.001)

  byId('set-nwsapi').textContent = formatResult(setUs)
  byId('set-qsa').textContent = formatResult(qsaUs)
  byId('set-speedup').textContent = `${ratio.toFixed(2)}×`
  byId('set-bloom').textContent = `${setRes.bloomPruned.toLocaleString()} pruned`
  status.textContent = `Matched ${setRes.matchedRuleCount}/${selectors.length} rules across ${setRes.elementsScanned} elements.`
}

function wireTabs() {
  const tabs = Array.from(document.querySelectorAll('.tab'))
  const panels = Array.from(document.querySelectorAll('.panel'))
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const target = tab.dataset.tab
      for (const t of tabs) {
        const active = t === tab
        t.classList.toggle('active', active)
        t.setAttribute('aria-selected', String(active))
      }
      for (const p of panels) {
        const active = p.id === `panel-${target}`
        p.classList.toggle('active', active)
        p.hidden = !active
      }
    })
  }
}

window.addEventListener('DOMContentLoaded', () => {
  wireTabs()

  const selectEl = byId('presets')
  const presetNames = Object.keys(presets)
  for (const name of presetNames) {
    const opt = document.createElement('option')
    opt.value = name
    opt.textContent = `${name} (${presets[name].length} selectors)`
    selectEl.appendChild(opt)
  }
  if (presetNames.length > 0) {
    selectEl.value = presetNames[0]
  }

  // Prepopulate SelectorSet textarea with combined presets
  const batchSample = presetNames.flatMap(k => presets[k]).slice(0, 60)
  byId('set-selectors').value = batchSample.join('\n')

  byId('start').addEventListener('click', () => {
    if (selectEl.value) void runPreset(selectEl.value)
  })
  byId('stop').addEventListener('click', () => {
    stopped = true
  })
  byId('xray-run').addEventListener('click', () => void runXray())
  byId('xray-distill').addEventListener('click', () => void runDistill())
  byId('xray-selector').addEventListener('keydown', ev => {
    if (ev.key === 'Enter') void runXray()
  })
  byId('set-run').addEventListener('click', () => void runSelectorSetRace())

  // Initial X-Ray run on page load
  void runXray()
})
