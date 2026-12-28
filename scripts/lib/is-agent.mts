// Detect non-interactive coding agent environments from standard environment variables.
import process from 'node:process'

const agentKeys = [
  'AI_AGENT',
  'AUGMENT_AGENT',
  'CLAUDE_CODE',
  'CLAUDECODE',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'CURSOR_AGENT',
  'GEMINI_CLI',
  'GOOSE_PROVIDER',
  'JUNIE_DATA',
  'JUNIE_SHIM_PATH',
  'OPENCODE',
  'REPL_ID',
]
let detected: boolean | undefined

export function isAgent(): boolean {
  if (detected === undefined) {
    const env = process.env
    detected =
      agentKeys.some(key => Boolean(env[key])) ||
      /\.pi[\\/]agent/.test(env['PATH'] || '') ||
      /devin/.test(env['EDITOR'] || '') ||
      (!process.stdout.isTTY && /kiro/.test(env['TERM_PROGRAM'] || ''))
  }
  return detected
}
