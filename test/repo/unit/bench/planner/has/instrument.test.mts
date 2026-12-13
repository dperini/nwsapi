import { expect, test } from 'vitest'
import vm from 'node:vm'
import {
  bypassSoaHas,
  functionSource,
  replaceFunction,
  routeBundle,
} from '../../../../../../scripts/bench/planner/has/instrument.mts'

const source = `
function shouldDeclineBulkHas(plan, anchors, witnesses) {
  return witnesses > anchors * 2;
}
function selectBulkHas(engine,plan,context,anchors) {
  if (!anchors.length) { return []; }
  var witnesses = engine.witnesses;
  if (!witnesses.length) { return []; }
  if (shouldDeclineBulkHas(plan, anchors.length, witnesses.length)) { return 'forward'; }
  if (!engine.weak) { return 'capability'; }
  return 'inverse';
}
function runSingle() { return 'resolver'; }
module.exports={bulk:selectBulkHas,single:runSingle};`
function execute(code: string) {
  const module = {
    exports: {} as {
      bulk: (
        engine: unknown,
        plan: unknown,
        context: unknown,
        anchors: unknown[],
      ) => unknown
      single: () => string
      trace: () => { route: string; facts: { weakMapAvailable: boolean } }
      probes: () => number
      features: () => number[]
    },
  }
  vm.runInNewContext(code, { module })
  return module.exports
}
test('extracts and replaces parsed functions without changing unrelated literals', () => {
  const code = 'function probe(){return /a/.test("a")} var other="probe";'
  const fn = functionSource(code, 'probe')
  expect(vm.runInNewContext(fn + ';probe()')).toBe(true)
  const replaced = replaceFunction(
    code,
    'probe',
    'function probe(){return false}',
  )
  expect(vm.runInNewContext(replaced + ';[probe(),other]')).toEqual([
    false,
    'probe',
  ])
})
test.each(['forward', 'inverse'] as const)(
  'forces only the parsed decision to %s',
  choice => {
    const engine = execute(routeBundle(source, choice))
    expect(
      engine.bulk({ witnesses: Array(4), weak: true }, {}, null, Array(32)),
    ).toBe(choice)
  },
)
test('traces preflight capability resolver and supported route decisions', () => {
  const engine = execute(routeBundle(source, 'baseline', true))
  const plan = { denseInverse: true, plannerMask: 1 }
  expect(engine.bulk({ witnesses: [] }, plan, null, [])).toEqual([])
  expect(engine.trace().route).toBe('empty')
  expect(
    engine.bulk({ witnesses: Array(8), weak: true }, plan, null, Array(2)),
  ).toBe('forward')
  expect(engine.trace().route).toBe('forward')
  expect(
    engine.bulk({ witnesses: Array(1), weak: false }, plan, null, Array(2)),
  ).toBe('capability')
  expect(engine.trace().facts.weakMapAvailable).toBe(false)
  expect(
    engine.bulk({ witnesses: Array(1), weak: true }, plan, null, Array(2)),
  ).toBe('inverse')
  expect(engine.probes()).toBe(3)
  expect(engine.features()).toEqual([2, 1, 1, 0.5])
  expect(engine.single()).toBe('resolver')
})
test('does not count unsupported planner inputs as model decisions', () => {
  const engine = execute(routeBundle(source, 'baseline', true))
  engine.bulk({ witnesses: Array(1), weak: true }, {}, null, Array(2))
  expect(engine.trace().route).toBe('inverse')
  expect(engine.probes()).toBe(0)
  expect(engine.features()).toBeNull()
})
test.each(['function other(){}', 'function probe(){}function probe(){}'])(
  'rejects missing or duplicate functions',
  code => {
    expect(() => functionSource(code, 'probe')).toThrow(Error)
  },
)
test('rejects overlapping edits created by nested return expressions', () => {
  const nested = `function shouldDeclineBulkHas(plan, anchors, witnesses){return witnesses > anchors * 2}
  function selectBulkHas(engine,plan,context,anchors){
    if (!anchors.length) { return function(){return []}; }
    var witnesses=engine.witnesses;
    if(shouldDeclineBulkHas(plan, anchors.length, witnesses.length)){return 'forward'}
    return 'inverse';
  }function runSingle(){return 'resolver'}module.exports={};`
  expect(() => routeBundle(nested, 'baseline', true)).toThrow(Error)
})
test('requires one routing call in the bulk selector', () => {
  const withoutRoute = source.replace(
    "if (shouldDeclineBulkHas(plan, anchors.length, witnesses.length)) { return 'forward'; }",
    "if (witnesses.length) { return 'forward'; }",
  )
  expect(() => routeBundle(withoutRoute, 'baseline')).toThrow(
    'complete has routing condition',
  )
})
test('bypassSoaHas skips usesHas plans using the actual returned identifier and fails closed', () => {
  expect(bypassSoaHas('function other(){return 1}')).toBe(
    'function other(){return 1}',
  )
  const renamed = `
function getEligiblePlan(sel) {
  var result = sel === 'has' ? { usesHas: true } : { usesHas: false };
  return result;
}
module.exports = { getEligiblePlan: getEligiblePlan };`
  const patched = bypassSoaHas(renamed)
  const mod = {
    exports: {} as { getEligiblePlan: (sel: string) => unknown },
  }
  vm.runInNewContext(patched, { module: mod })
  expect(mod.exports.getEligiblePlan('has')).toBeUndefined()
  expect(mod.exports.getEligiblePlan('plain')).toEqual({ usesHas: false })

  expect(() =>
    bypassSoaHas(
      'function getEligiblePlan(){return a} function getEligiblePlan(){return a}',
    ),
  ).toThrow('getEligiblePlan function')
  expect(() =>
    bypassSoaHas('function getEligiblePlan(x){return x; return x;}'),
  ).toThrow('getEligiblePlan return')
  expect(() =>
    bypassSoaHas('function getEligiblePlan(){return getCached();}'),
  ).toThrow('getEligiblePlan return identifier')
})
