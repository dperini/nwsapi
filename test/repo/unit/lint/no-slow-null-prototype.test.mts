import { RuleTester } from 'oxlint/plugins-dev'
import { describe, it } from 'vitest'
import rule from '../../../../.config/repo/oxlint-plugin/rules/no-slow-null-prototype/index.mts'

RuleTester.describe = describe as RuleTester.DescribeFn
RuleTester.it = it as RuleTester.ItFn

const ruleTester = new RuleTester()

ruleTester.run(
  'no-slow-null-prototype',
  rule as Parameters<RuleTester['run']>[1],
  {
    valid: [
      'const obj = Object.setPrototypeOf({ a: 1 }, null)',
      'function Record() {} Object.setPrototypeOf(Record.prototype, null)',
      'class Record {} Object.setPrototypeOf(Record.prototype, null)',
      'const obj = { a: 1 }',
      'const obj = Object.create(proto)',
      'const obj = Object.create({})',
      'const obj = { __proto__: proto }',
      "const obj = { ['__proto__']: null }",
      'const obj = { [key]: null }',
      'const obj = other.create(null)',
      "const obj = Object['create'](null)",
      'const obj = Object.create()',
    ],
    invalid: [
      {
        code: 'const obj = { __proto__: null }',
        errors: [{ messageId: 'slowNullPrototype' }],
      },
      {
        code: 'const obj = { __proto__: null, a: 1 }',
        errors: [{ messageId: 'slowNullPrototype' }],
      },
      {
        code: "const obj = { '__proto__': null }",
        errors: [{ messageId: 'slowNullPrototype' }],
      },
      {
        code: 'const obj = { "__proto__": null, a: 1 }',
        errors: [{ messageId: 'slowNullPrototype' }],
      },
      {
        code: 'const obj = Object.create(null)',
        errors: [{ messageId: 'slowNullPrototype' }],
      },
      {
        code: 'const obj = Object.create(null, { a: { value: 1 } })',
        errors: [{ messageId: 'slowNullPrototype' }],
      },
    ],
  },
)
