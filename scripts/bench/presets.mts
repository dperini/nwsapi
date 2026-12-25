// @ts-expect-error untyped ESM data module shared with bench/browser
import rawPresets from '../../bench/presets.mjs'

export type PresetGroup =
  | 'default'
  | 'descendants_only'
  | 'descendant_and_siblings'
  | 'tree-structural_child-indexed'
  | 'tree-structural_typed_child-indexed'
  | 'comma-separated_group_or_selector_list'
  | 'negation_tree-structural_child-indexed'
  | 'negation_tree-structural_typed_child-indexed'
  | 'matches_and_negation_dynamic_and_user_actions'

export const presets = rawPresets as Record<PresetGroup, readonly string[]>
export default presets
