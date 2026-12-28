import type { EngineContext, EngineState } from '../state/types.mts'
import { distillDiffDom } from './distill/diff.mts'
import { distillDom } from './distill/distill.mts'
import { explainSelector } from './explain.mts'
import { minimalSelector } from './minimal.mts'
import { repairSelector } from './repair.mts'

export interface WebMcpToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  execute: (input: Record<string, unknown>) => unknown
}

/**
 * Creates WebMCP / MCP-compatible tool descriptors exposing `nwsapi`'s
 * `explain`, `repairSelector`, `minimalSelector`, and `distill` capabilities
 * directly to AI browser agents.
 */
export function createWebMcpTools(
  engine: EngineState,
  context?: EngineContext | null,
): WebMcpToolDescriptor[] {
  const scope: EngineContext = context || engine.doc
  return [
    {
      name: 'nwsapi_explain_selector',
      description:
        'Runs EXPLAIN ANALYZE on a CSS4 selector, returning strategy, specificity, candidate pruning funnel, timing, optimization hints, and fuzzy typo repairs.',
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector to analyze' },
        },
        required: ['selector'],
      },
      execute(input) {
        const sel =
          typeof input['selector'] === 'string' ? input['selector'] : ''
        return explainSelector(engine, sel, scope)
      },
    },
    {
      name: 'nwsapi_repair_selector',
      description:
        'Suggests fuzzy repairs for a zero-match CSS selector using the live SoA document index.',
      inputSchema: {
        type: 'object',
        properties: {
          selector: {
            type: 'string',
            description: 'Broken or zero-match CSS selector',
          },
        },
        required: ['selector'],
      },
      execute(input) {
        const sel =
          typeof input['selector'] === 'string' ? input['selector'] : ''
        return repairSelector(engine, sel, scope)
      },
    },
    {
      name: 'nwsapi_minimal_selector',
      description:
        'Synthesizes the shortest stable unique CSS4 selector for the first element matching a locator selector.',
      inputSchema: {
        type: 'object',
        properties: {
          selector: {
            type: 'string',
            description: 'Initial selector locating the target element',
          },
          stable: {
            type: 'boolean',
            description: 'Avoid volatile auto-generated IDs',
          },
        },
        required: ['selector'],
      },
      execute(input) {
        const sel =
          typeof input['selector'] === 'string' ? input['selector'] : ''
        const stable = input['stable'] !== false
        const el = engine.first(sel, scope)
        if (!el) {
          return {
            found: false,
            selector: null,
            repairs: repairSelector(engine, sel, scope),
          }
        }
        return {
          found: true,
          selector: minimalSelector(engine, el, scope, { stable }),
        }
      },
    },
    {
      name: 'nwsapi_distill_dom',
      description:
        'Distills the DOM into a compact token-efficient list of visible interactive and landmark elements with unique minimal selectors.',
      inputSchema: {
        type: 'object',
        properties: {
          interactiveOnly: { type: 'boolean' },
          maxElements: { type: 'number' },
          maxTextLength: { type: 'number' },
        },
      },
      execute(input) {
        return distillDom(engine, scope, {
          interactiveOnly: input['interactiveOnly'] === true,
          maxElements:
            typeof input['maxElements'] === 'number'
              ? input['maxElements']
              : 200,
          maxTextLength:
            typeof input['maxTextLength'] === 'number'
              ? input['maxTextLength']
              : 80,
        })
      },
    },
    {
      name: 'nwsapi_distill_diff',
      description:
        'Incrementally diffs visible interactive and landmark DOM elements since a previous cursor, returning only added, removed, and updated elements with persistent ref IDs.',
      inputSchema: {
        type: 'object',
        properties: {
          cursor: {
            type: 'string',
            description: 'Opaque cursor returned by a prior distillDiff call',
          },
          interactiveOnly: { type: 'boolean' },
          maxElements: { type: 'number' },
          maxTextLength: { type: 'number' },
          fullResetThreshold: { type: 'number' },
        },
      },
      execute(input) {
        const cursor =
          typeof input['cursor'] === 'string' ? input['cursor'] : null
        const diffOpts: {
          interactiveOnly: boolean
          maxElements: number
          maxTextLength: number
          fullResetThreshold?: number
        } = {
          interactiveOnly: input['interactiveOnly'] === true,
          maxElements:
            typeof input['maxElements'] === 'number'
              ? input['maxElements']
              : 200,
          maxTextLength:
            typeof input['maxTextLength'] === 'number'
              ? input['maxTextLength']
              : 80,
        }
        if (typeof input['fullResetThreshold'] === 'number') {
          diffOpts.fullResetThreshold = input['fullResetThreshold']
        }
        return distillDiffDom(engine, cursor, scope, diffOpts)
      },
    },
  ]
}
