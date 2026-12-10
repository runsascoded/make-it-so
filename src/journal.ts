/**
 * The session page's chat, turn by turn: the member's messages, the agent's answer and make-it-so's results stay in
 * view, and the agent's working steps (its tool calls and outputs, and its notes between them) fold into one group
 * where they begin. A turn still running has no answer yet, so all its agent text counts as steps: after the agent's
 * first answer, make-it-so's checks may send it back to fix something.
 */
import type { Block } from './types'

export interface Steps {
  turn: number
  steps: Block[]
  /** Tool calls among the steps. */
  actions: number
  /** Whether the turn is over: the agent isn't still on it. */
  ended: boolean
  durationMs: number | null
}

export type Item = { block: Block } | { steps: Steps }

const bodyOf = (b: Block) => (b.body && typeof b.body === 'object' ? (b.body as Record<string, unknown>) : {})
const statusOf = (b: Block) => (b.kind === 'status' ? bodyOf(b).status : undefined)
/** The status that ends an agent's turn (`src/runner/events.ts`) carries the run's turn count and duration. */
const isTurnEnd = (b: Block) => b.kind === 'status' && ('numTurns' in bodyOf(b) || 'durationMs' in bodyOf(b))

/**
 * The agent's answer in a turn that's over: its last message. In a stopped turn that may be a note it was working
 * from, so only one from a run it finished counts (before a check, or a fix, was stopped).
 */
export function answerOf(blocks: Block[]): Block | undefined {
  const end = wasStopped(blocks) ? blocks.findLastIndex(isTurnEnd) : blocks.length
  return blocks.slice(0, Math.max(end, 0)).findLast(b => b.kind === 'agent')
}

export const wasStopped = (blocks: Block[]) => blocks.some(b => b.kind === 'status' && 'stopped' in bodyOf(b))

/** `activeTurn`: the turn the agent is on, if any (`Session.activeTurn`). */
export function journalItems(journal: Block[], activeTurn: number | null): Item[] {
  const items: Item[] = []
  for (let i = 0; i < journal.length; ) {
    let j = i
    while (j < journal.length && journal[j].turn === journal[i].turn) j++
    items.push(...turnItems(journal.slice(i, j), journal[i].turn !== activeTurn))
    i = j
  }
  return items
}

function turnItems(blocks: Block[], ended: boolean): Item[] {
  const answer = ended ? answerOf(blocks) : undefined
  const isStep = (b: Block) =>
    b.kind === 'tool' ||
    (b.kind === 'agent' && b !== answer) ||
    statusOf(b) === 'working' ||
    (isTurnEnd(b) && statusOf(b) === 'done')
  const steps = blocks.filter(isStep)
  if (!steps.length) return blocks.map(block => ({ block }))
  // The agent's runs: its first, and a fix after each failed check.
  const durations = blocks.map(b => (isTurnEnd(b) ? bodyOf(b).durationMs : null)).filter(d => typeof d === 'number')
  const durationMs = durations.length ? durations.reduce((t, d) => t + d, 0) : null
  const group: Steps = {
    turn: blocks[0].turn,
    steps,
    actions: steps.filter(b => b.kind === 'tool' && 'tool' in bodyOf(b)).length,
    ended,
    durationMs,
  }
  const first = blocks.findIndex(isStep)
  return blocks.flatMap((block, i): Item[] => (i === first ? [{ steps: group }] : isStep(block) ? [] : [{ block }]))
}
