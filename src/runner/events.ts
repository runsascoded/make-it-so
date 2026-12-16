/**
 * Claude Code's `--output-format stream-json` events, turned into journal blocks.
 *
 * The event format follows the Claude Code version pinned in `runner/Dockerfile`; bump both together. Every block
 * body has a `text` line for display. Tool inputs and results are summarized and truncated, not stored whole: the
 * change itself is judged and stored from the workspace (`src/changes.ts`), not from the transcript.
 */
import type { Block } from '../types'

export const SITE_DIR = '/home/agent/site'

export type BlockBody =
  | { text: string }
  | { text: string; tool: string; id: string }
  | { text: string; result: string; isError: boolean }
  /** `numTurns` and `durationMs`: an agent's run ended. `stopped`: the turn was stopped (`stoppedDraft`). */
  | { text: string; status: 'working' | 'done' | 'error'; numTurns?: number; durationMs?: number; stopped?: true }

export interface Draft {
  kind: Block['kind']
  body: BlockBody
}

const SUMMARY_MAX = 200
const RESULT_MAX = 2_000

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)
const firstLine = (s: string) => s.split('\n', 1)[0]
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** Paths inside the checkout, relative to it. */
function rel(path: string): string {
  return path.startsWith(`${SITE_DIR}/`) ? path.slice(SITE_DIR.length + 1) : path
}

/** One line saying what a tool call does. */
export function toolSummary(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const path = str(i.file_path) ?? str(i.notebook_path)
  let detail: string
  if (path) detail = rel(path)
  else if (name === 'Bash' && str(i.command)) detail = firstLine(str(i.command)!)
  else if ((name === 'Grep' || name === 'Glob') && str(i.pattern))
    detail = str(i.path) ? `${str(i.pattern)} in ${rel(str(i.path)!)}` : str(i.pattern)!
  else if (name === 'TodoWrite' && Array.isArray(i.todos)) detail = `${i.todos.length} items`
  else if (str(i.description)) detail = str(i.description)!
  else detail = JSON.stringify(input) ?? ''
  return clip(`${name} ${detail}`.trim(), SUMMARY_MAX)
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(c => {
      const b = c as { type?: unknown; text?: unknown }
      return b.type === 'text' && typeof b.text === 'string' ? b.text : b.type === 'image' ? '[image]' : ''
    })
    .filter(Boolean)
    .join('\n')
}

/** The journal blocks for one stream-json line; none for events the journal doesn't keep (init, thinking, …). */
export function blocksFor(line: string): Draft[] {
  if (!line.trim()) return []
  let e: Record<string, unknown>
  try {
    e = JSON.parse(line)
  } catch {
    return [{ kind: 'status', body: { text: `Unreadable output from the agent: ${clip(line, SUMMARY_MAX)}`, status: 'error' } }]
  }
  const content = (e.message as { content?: unknown } | undefined)?.content
  const items = Array.isArray(content) ? (content as Record<string, unknown>[]) : []

  if (e.type === 'assistant')
    return items.flatMap((c): Draft[] => {
      if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) return [{ kind: 'agent', body: { text: c.text } }]
      if (c.type === 'tool_use' && typeof c.name === 'string')
        return [{ kind: 'tool', body: { text: toolSummary(c.name, c.input), tool: c.name, id: String(c.id ?? '') } }]
      return []
    })

  if (e.type === 'user')
    return items.flatMap((c): Draft[] =>
      c.type === 'tool_result'
        ? [
            {
              kind: 'tool',
              body: { text: clip(resultText(c.content), RESULT_MAX), result: String(c.tool_use_id ?? ''), isError: c.is_error === true },
            },
          ]
        : [],
    )

  if (e.type === 'result') {
    const failed = e.is_error === true || e.subtype !== 'success'
    const numTurns = typeof e.num_turns === 'number' ? { numTurns: e.num_turns } : {}
    const durationMs = typeof e.duration_ms === 'number' ? { durationMs: e.duration_ms } : {}
    // An API failure (no credit, a bad key) arrives as subtype 'success' with `is_error`; that subtype says nothing.
    const why = [e.subtype === 'success' ? null : str(e.subtype), str(e.result)].filter(Boolean).join(': ')
    return [
      {
        kind: 'status',
        body: failed
          ? { text: clip(`The agent stopped with an error (${why || 'unknown'})`, RESULT_MAX), status: 'error', ...numTurns, ...durationMs }
          : { text: 'The agent finished its turn.', status: 'done', ...numTurns, ...durationMs },
      },
    ]
  }

  return []
}

/**
 * Complete lines at the start of `bytes`, and how many bytes they span; a trailing partial line is left for the
 * next read, so a multi-byte character or a JSON event split across reads is never decoded in halves.
 */
export function completeLines(bytes: Uint8Array): { lines: string[]; consumed: number } {
  const end = bytes.lastIndexOf(0x0a)
  if (end < 0) return { lines: [], consumed: 0 }
  const text = new TextDecoder().decode(bytes.subarray(0, end))
  return { lines: text.split('\n').map(l => l.replace(/\r$/, '')), consumed: end + 1 }
}
