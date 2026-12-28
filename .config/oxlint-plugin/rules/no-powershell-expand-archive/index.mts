import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

const EXPAND_ARCHIVE_RE = new RegExp(
  `(?<![\\w-])${['Expand', 'Archive'].join('-')}(?![\\w-])`,
  'i',
)

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      expandArchive:
        'Avoid PowerShell archive cmdlet (PSModulePath conflict); use [System.IO.Compression.ZipFile]::ExtractToDirectory.',
    },
  },
  create(context: RuleContext) {
    return {
      Literal(node: AstNode<'Literal'>) {
        if (
          (node.parent?.type === 'Property' && node.parent.key === node) ||
          node.parent?.type === 'ImportDeclaration' ||
          node.parent?.type === 'ExportNamedDeclaration' ||
          node.parent?.type === 'ExportAllDeclaration'
        ) {
          return
        }
        if (
          typeof node.value === 'string' &&
          EXPAND_ARCHIVE_RE.test(node.value)
        ) {
          context.report({ node, messageId: 'expandArchive' })
        }
      },
      TemplateElement(node: AstNode<'TemplateElement'>) {
        if (
          typeof node.value.raw === 'string' &&
          EXPAND_ARCHIVE_RE.test(node.value.raw)
        ) {
          context.report({ node, messageId: 'expandArchive' })
        }
      },
    }
  },
}
