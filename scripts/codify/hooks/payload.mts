export type HookProtocol = 'agents' | 'claude' | 'codex' | 'cursor' | 'raw'

export interface ParsedHookRequest {
  protocol: HookProtocol
  kind: 'shell' | 'write' | 'other'
  command?: string | undefined
  targetPath?: string | undefined
  targetPaths?: string[] | undefined
  content?: string | undefined
  contentByPath?: Record<string, string> | undefined
}

const WRITE_TOOLS = new Set([
  'apply_patch',
  'create_file',
  'edit',
  'edit_file',
  'multi_replace_file_content',
  'multiedit',
  'replace_file_content',
  'write',
  'write_file',
  'write_to_file',
])

export function pickStringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string') {
      return val
    }
  }
  return ''
}

export function extractApplyPatchPaths(patchText: string): string[] {
  const paths = new Set<string>()
  for (const match of patchText.matchAll(
    /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move\s+to:\s*(.+)$/gmu,
  )) {
    const candidate = (match[1] ?? match[2] ?? '').trim()
    if (candidate) {
      paths.add(candidate)
    }
  }
  return [...paths]
}

export function extractApplyPatchFileAdditions(
  patchText: string,
): Record<string, string> {
  const byFile: Record<string, string[]> = {}
  let currentFile = ''
  for (const line of patchText.split(/\r?\n/)) {
    const fileMatch =
      /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move\s+to:\s*(.+)$/u.exec(
        line,
      )
    if (fileMatch) {
      currentFile = (fileMatch[1] ?? fileMatch[2] ?? '').trim()
      if (currentFile && !byFile[currentFile]) {
        byFile[currentFile] = []
      }
      continue
    }
    if (currentFile && line.startsWith('+') && !line.startsWith('+++')) {
      byFile[currentFile]!.push(line.slice(1))
    }
  }
  return Object.fromEntries(
    Object.entries(byFile).map(([file, lines]) => [file, lines.join('\n')]),
  )
}

export function buildWriteRequest(
  protocol: HookProtocol,
  toolName: string,
  primary: Record<string, unknown>,
  fallback: Record<string, unknown>,
  pathKeys: readonly string[],
): ParsedHookRequest {
  const patchText =
    toolName === 'apply_patch'
      ? pickStringField(primary, ['input', 'patch', 'content']) ||
        pickStringField(fallback, ['input', 'patch'])
      : ''
  const patchPaths = patchText ? extractApplyPatchPaths(patchText) : []
  const contentByPath = patchText
    ? extractApplyPatchFileAdditions(patchText)
    : undefined
  const targetPath =
    pickStringField(primary, pathKeys) ||
    pickStringField(fallback, ['file_path']) ||
    patchPaths[0] ||
    ''
  const content =
    toolName === 'apply_patch'
      ? undefined
      : pickStringField(primary, [
          'content',
          'Content',
          'new_string',
          'Replacement',
          'ReplacementContent',
          'CodeContent',
        ]) || undefined
  return {
    protocol,
    kind: 'write',
    targetPath,
    ...(patchPaths.length > 0 ? { targetPaths: patchPaths } : {}),
    ...(content ? { content } : {}),
    ...(contentByPath ? { contentByPath } : {}),
  }
}

export function parseAgentToolCall(
  call: Record<string, unknown>,
): ParsedHookRequest {
  const name = pickStringField(call, ['name']).toLowerCase()
  const args = (call['args'] ?? {}) as Record<string, unknown>
  if (WRITE_TOOLS.has(name)) {
    return buildWriteRequest('agents', name, args, {}, [
      'Path',
      'TargetFile',
      'file_path',
    ])
  }
  return {
    protocol: 'agents',
    kind: 'shell',
    command: pickStringField(args, ['CommandLine', 'command']),
  }
}

export function parseHookPayload(rawInput: string): ParsedHookRequest {
  const trimmed = rawInput.trim()
  if (!trimmed.startsWith('{')) {
    return { protocol: 'raw', kind: 'shell', command: trimmed }
  }
  try {
    const payload = JSON.parse(trimmed) as Record<string, unknown>
    if (payload['toolCall'] && typeof payload['toolCall'] === 'object') {
      return parseAgentToolCall(payload['toolCall'] as Record<string, unknown>)
    }
    const toolName = pickStringField(payload, [
      'tool_name',
      'tool',
    ]).toLowerCase()
    const input = (payload['tool_input'] ?? payload['input'] ?? {}) as Record<
      string,
      unknown
    >
    const isCodex =
      payload['rollout_path'] !== undefined ||
      toolName === 'exec_command' ||
      toolName === 'apply_patch'
    const protocol: HookProtocol = isCodex ? 'codex' : 'claude'
    if (WRITE_TOOLS.has(toolName)) {
      return buildWriteRequest(protocol, toolName, input, payload, [
        'file_path',
        'path',
      ])
    }
    return {
      protocol,
      kind: 'shell',
      command:
        pickStringField(input, ['command', 'cmd']) ||
        pickStringField(payload, ['command']),
    }
  } catch {
    return { protocol: 'raw', kind: 'shell', command: trimmed }
  }
}
