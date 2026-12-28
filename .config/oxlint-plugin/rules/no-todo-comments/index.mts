import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

const TODO_MARKER_RE = /\b(?:TODO|FIXME|XXX)\b/

const rule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow unfinished TODO, FIXME, or XXX comments.',
      category: 'Best Practices',
      recommended: true,
    },
    messages: {
      noTodo:
        'Unfinished {{marker}} comment found. Finish the work or remove the marker.',
    },
    schema: [],
  },

  create(context: RuleContext) {
    const filename = context.filename ?? context.getFilename?.() ?? ''
    if (
      /\/test\//.test(filename) ||
      /\.test\.(?:[mc]?[jt]s)$/.test(filename) ||
      filename.includes('no-todo-comments')
    ) {
      return {}
    }
    const sourceCode = context.getSourceCode
      ? context.getSourceCode()
      : context.sourceCode
    return {
      Program(_node: AstNode<'Program'>) {
        const comments =
          (sourceCode.getAllComments && sourceCode.getAllComments()) || []
        for (let i = 0, { length } = comments; i < length; i += 1) {
          const comment = comments[i]!
          const match = TODO_MARKER_RE.exec(comment.value)
          if (match) {
            context.report({
              node: comment,
              messageId: 'noTodo',
              data: { marker: match[0] },
            })
          }
        }
      },
    }
  },
}

export default rule
