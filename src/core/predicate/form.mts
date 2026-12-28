import { NODE_TYPE_ELEMENT } from '../unicode/constants.generated.mts'
import type {
  EngineState,
  EngineElement,
  EngineContext,
} from '../state/types.mts'

export function isRadioGroupChecked(
  engine: EngineState,
  element: EngineElement,
) {
  var radio = element as HTMLInputElement,
    name = radio.name,
    form = radio.form,
    root: Node = element,
    peers: ArrayLike<Element>,
    peer: HTMLInputElement

  if (!name) {
    return false
  }
  while (root.parentNode) {
    root = root.parentNode
  }
  peers = form ? form.elements : engine.byTag('input', root as EngineContext)
  if (!form && root.nodeType == NODE_TYPE_ELEMENT && root !== element) {
    peer = root as HTMLInputElement
    if (isCheckedRadio(peer, element, name, form, root)) {
      return true
    }
  }
  for (var index = 0, length = peers.length; index < length; index++) {
    peer = peers[index] as HTMLInputElement
    if (isCheckedRadio(peer, element, name, form, root)) {
      return true
    }
  }
  return false
}

function isCheckedRadio(
  peer: HTMLInputElement,
  element: Element,
  name: string,
  form: HTMLFormElement | null,
  root: Node,
) {
  var peerRoot: Node = peer
  if (
    peer === element ||
    peer.type !== 'radio' ||
    peer.name !== name ||
    peer.form !== form ||
    !peer.checked
  ) {
    return false
  }
  while (peerRoot.parentNode) {
    peerRoot = peerRoot.parentNode
  }
  return peerRoot === root
}

export function isDisabled(engine: EngineState, element: EngineElement) {
  var legend,
    name = engine.tagOf(element),
    node

  if (element.disabled === true) {
    return true
  }

  const native = nativeInputDisabled(engine, element, name)
  if (native !== undefined) {
    return native
  }

  // Options inherit disabled optgroups through ordinary wrappers, but
  // nested options, optgroups, selects, datalists, and rules bound the search.
  if (name == 'option') {
    node = engine.upOf(element)
    while (node) {
      name = engine.tagOf(node)
      if (name == 'optgroup') {
        if ((node as EngineElement).disabled === true) {
          return true
        }
        break
      }
      if (/^(?:option|select|datalist|hr)$/.test(name)) {
        break
      }
      node = engine.upOf(node)
    }
  }

  // any disabled fieldset above it, unless it sits in that fieldset's
  // first legend child, which excuses that fieldset and no other
  node = engine.upOf(element)
  while (node) {
    if (
      (node as EngineElement).disabled === true &&
      engine.tagOf(node) == 'fieldset'
    ) {
      legend = engine.firstOf(node)
      while (legend && engine.tagOf(legend) != 'legend') {
        legend = engine.nextOf(legend)
      }
      if (!(legend && legend.contains(element))) {
        return true
      }
    }
    node = engine.upOf(node)
  }

  return false
}

function nativeInputDisabled(
  engine: EngineState,
  element: EngineElement,
  name: string,
) {
  if (
    name == 'input' &&
    !engine.Config.LEGACY &&
    engine.HTML_DOCUMENT &&
    element.namespaceURI == engine.NAMESPACE
  ) {
    // Native state handles disabled fieldsets without a script-side ancestor walk.
    return engine.matchesNative(element, ':disabled', undefined)
  }
  return undefined
}

export function isFocusable(engine: EngineState, node: EngineElement) {
  var native = engine.Snapshot.matchesNative(node, ':focus', undefined),
    doc = node.ownerDocument
  if (native !== undefined) {
    return native ? node : false
  }
  if (node.contentDocument && engine.tagOf(node) == 'iframe') {
    return false
  }
  // BODY is activeElement when the document has focus but nothing does.
  // Require an explicit focus attribute before treating that fallback as real.
  if (
    (node === doc.body || node === doc.documentElement) &&
    !node.hasAttribute('tabindex') &&
    !node.hasAttribute('contenteditable')
  ) {
    return false
  }
  if (doc.hasFocus() && node === doc.activeElement) {
    if (node.type || node.href || typeof node.tabIndex == 'number') {
      return node
    }
  }
  return false
}
