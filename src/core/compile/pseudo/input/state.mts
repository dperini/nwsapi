import {
  FORM_READWRITE_INPUT_TYPES,
  HTML_NS,
} from '../../../unicode/constants.generated.mts'
import type { CompileState } from '../../state.mts'

const READWRITE_INPUT_TYPE_EXPR = FORM_READWRITE_INPUT_TYPES.map(
  t => `_t=="${t}"`,
).join('||')

export function compilePseudoInput(
  state: CompileState,
): string | false | undefined {
  state.match![1] = state.match![1]!.toLowerCase()
  switch (state.match![1]!) {
    case 'enabled':
      // the complement of ':disabled' over the same elements
      state.source =
        'n=e.localName;' +
        'if((("form" in e||("optgroup"==n||/^optgroup$/i.test(n)))&&' +
        '"disabled" in e&&!s.isDisabled(e))||(n.indexOf("-")>=0&&s.matchesNative(e,":enabled"))){' +
        state.source +
        '}'
      break
    case 'disabled':
      state.source =
        'n=e.localName;' +
        'if((("form" in e||("optgroup"==n||/^optgroup$/i.test(n)))&&' +
        '"disabled" in e&&s.isDisabled(e))||(n.indexOf("-")>=0&&s.matchesNative(e,":disabled"))){' +
        state.source +
        '}'
      break
    // Missing HTML input type is text. Avoid the host's type
    // normalization getter on this common path.
    case 'read-only':
    case 'read-write':
      compileReadonlyInput(state)
      break
    case 'autofill':
    case '-webkit-autofill':
      state.source =
        'if(s.matchesNative(e,":autofill")||s.matchesNative(e,":-webkit-autofill")){' +
        state.source +
        '}'
      break
    case 'placeholder-shown':
      state.source =
        'n=e.localName;if((' +
        '(("input"==n||"textarea"==n)||/^(?:input|textarea)$/i.test(n))&&e.hasAttribute("placeholder")&&' +
        '(s.includes("|textarea|password|number|search|email|text|tel|url|","|"+e.type+"|"))&&' +
        'e.value==""' +
        ')){' +
        state.source +
        '}'
      break
    case 'default':
      // Reads are hoisted per candidate; the scan index gets its own
      // slot because reusing the resolver's context parameter would
      // hand later tests a number instead of the context.
      if (state.engine.S_VARS.indexOf('_t') < 0) {
        state.engine.S_VARS.push('_t')
      }
      if (state.engine.S_VARS.indexOf('_u') < 0) {
        state.engine.S_VARS.push('_u')
      }
      if (state.engine.S_VARS.indexOf('_d') < 0) {
        state.engine.S_VARS.push('_d=0')
      }
      if (state.engine.S_VARS.indexOf('_v') < 0) {
        state.engine.S_VARS.push('_v')
      }
      state.source =
        '_u=e.localName;_t=e.type;' +
        'if(("form" in e&&(o=e.form))){' +
        '_v=null;n=o.elements;_d=0;' +
        'while(n&&n[_d]){if(n[_d].type=="submit"){_v=n[_d];break;}_d++;}' +
        'n=o.getElementsByTagName("input");_d=0;' +
        'while(n&&n[_d]){' +
        'if(n[_d].form===o&&n[_d].type=="image"&&(!_v||(_v.compareDocumentPosition(n[_d])&2))){_v=n[_d];}' +
        '_d++;' +
        '}' +
        'n=o.ownerDocument.getElementsByTagName("input");_d=0;' +
        'while(n&&n[_d]){' +
        'if(n[_d].form===o&&n[_d].type=="image"&&(!_v||(_v.compareDocumentPosition(n[_d])&2))){_v=n[_d];}' +
        '_d++;' +
        '}' +
        '}' +
        'if((o=e.form)&&(e===_v)&&s.includes("|image|submit|","|"+_t+"|")||' +
        '(("option"==_u||/^option$/i.test(_u))&&e.defaultSelected)||' +
        '((s.includes("|radio|checkbox|","|"+_t+"|"))&&e.defaultChecked)' +
        '){' +
        state.source +
        '}'
      break
    default:
      state.engine.emit("'" + state.expression + "'" + state.engine.qsInvalid)
      break
  }
  return undefined
}

function compileReadonlyInput(state: CompileState) {
  if (state.engine.S_VARS.indexOf('_t') < 0) {
    state.engine.S_VARS.push('_t')
  }
  state.source =
    'n=e.localName;if(' +
    (state.match![1]!.indexOf('read-only') >= 0 ? '!' : '') +
    '(("input"==n||/^input$/i.test(n))?' +
    '((e.namespaceURI=="' +
    HTML_NS +
    '"&&!e.hasAttribute("type")||(_t=e.type,' +
    READWRITE_INPUT_TYPE_EXPR +
    '))&&!e.readOnly&&!s.isDisabled(e)):' +
    '("textarea"==n||/^textarea$/i.test(n))?!e.readOnly&&!s.isDisabled(e):s.isContentEditable(e))' +
    '){' +
    state.source +
    '}'
}
