// Generated from .config/repo/engine-constants.json by scripts/engine/constants.mts.
// Do not edit by hand — update .config/repo/engine-constants.json and run scripts/engine/constants.mts --write.

export const INTERACTIVE_TAG_NAMES = [
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'details',
] as const

export const LANDMARK_TAG_NAMES = [
  'main',
  'nav',
  'header',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'dialog',
] as const

export const INTERACTIVE_ROLE_NAMES = [
  'button',
  'link',
  'checkbox',
  'radio',
  'textbox',
  'combobox',
  'listbox',
  'menuitem',
  'option',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
] as const

export const AI_TEST_ATTR_NAMES = [
  'data-testid',
  'data-test',
  'data-cy',
] as const

export const AI_LABEL_ATTR_NAMES = [
  'aria-label',
  'placeholder',
  'title',
  'alt',
] as const

export const VOLATILE_ID_RE = /^(?::r[\da-z]+:|react-|ember\d+|mui-\d+|radix-|headlessui-|[0-9a-f]{8}-[0-9a-f]{4}-)/i
