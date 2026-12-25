export type ResultStatus = 'passed' | 'failed' | 'skipped' | 'preview'

export interface ResultFinding {
  severity: 'error' | 'warning' | 'info'
  code?: string | undefined
  file?: string | undefined
  message: string
}

export interface ResultArtifact {
  path: string
  kind?: string | undefined
  bytes?: number | undefined
  gzip?: number | undefined
  brotli?: number | undefined
}

export interface CommandResult {
  schemaVersion: 1
  command: string
  status: ResultStatus
  durationMs: number
  findings: ResultFinding[]
  artifacts: ResultArtifact[]
  nextAction: string | null
  data?: unknown
}

export interface CreateResultInput {
  command: string
  status: ResultStatus
  startedAt?: number | undefined
  durationMs?: number | undefined
  findings?: ResultFinding[] | undefined
  artifacts?: ResultArtifact[] | undefined
  nextAction?: string | null | undefined
  data?: unknown
}

export function createResult(input: CreateResultInput): CommandResult {
  const durationMs =
    input.durationMs ??
    (input.startedAt !== undefined
      ? Math.max(0, Math.round(performance.now() - input.startedAt))
      : 0)
  return {
    schemaVersion: 1,
    command: input.command,
    status: input.status,
    durationMs,
    findings: input.findings ?? [],
    artifacts: input.artifacts ?? [],
    nextAction: input.nextAction ?? null,
    ...(input.data !== undefined ? { data: input.data } : {}),
  }
}

export function formatResultText(result: CommandResult): string {
  const lines = [
    `[${result.status}] ${result.command} (${result.durationMs}ms)`,
  ]
  for (const finding of result.findings) {
    const location = finding.file ? ` ${finding.file}:` : ''
    const code = finding.code ? ` [${finding.code}]` : ''
    lines.push(`  - ${finding.severity}${code}:${location} ${finding.message}`)
  }
  for (const artifact of result.artifacts) {
    const sizes = [
      artifact.bytes !== undefined ? `${artifact.bytes} B` : undefined,
      artifact.gzip !== undefined ? `gz ${artifact.gzip} B` : undefined,
      artifact.brotli !== undefined ? `br ${artifact.brotli} B` : undefined,
    ]
      .filter(Boolean)
      .join(', ')
    lines.push(`  * ${artifact.path}${sizes ? ` (${sizes})` : ''}`)
  }
  if (result.nextAction) {
    lines.push(`Next: ${result.nextAction}`)
  }
  return lines.join('\n')
}

export function isCommandResult(value: unknown): value is CommandResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const record = value as Record<string, unknown>
  return (
    record['schemaVersion'] === 1 &&
    typeof record['command'] === 'string' &&
    (record['status'] === 'passed' ||
      record['status'] === 'failed' ||
      record['status'] === 'skipped' ||
      record['status'] === 'preview') &&
    Array.isArray(record['findings']) &&
    Array.isArray(record['artifacts'])
  )
}

export function emitResult(
  result: CommandResult,
  json: boolean,
  log: (line: string) => void = console.log,
): number {
  log(json ? JSON.stringify(result, null, 2) : formatResultText(result))
  return result.status === 'failed' ? 1 : 0
}
