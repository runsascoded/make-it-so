/**
 * The session page's chat, turn by turn: the member's messages, the agent's answer and make-it-so's results stay in
 * view, and the agent's working steps (its tool calls and outputs, and its notes between them) fold into one group
 * where they begin. A turn still running has no answer yet, so all its agent text counts as steps.
 */
import type { Block } from './types'

export interface Steps {
  turn: number
  steps: Block[]
  /** Tool calls among the steps. */
  actions: number
  /** Whether the agent's turn has ended (done, or stopped with an error). */
  ended: boolean
  durationMs: number | null
}

export type Item = { block: Block } | { steps: Steps }

const bodyOf = (b: Block) => (b.body && typeof b.body === 'object' ? (b.body as Record<string, unknown>) : {})
const statusOf = (b: Block) => (b.kind === 'status' ? bodyOf(b).status : undefined)
/** The status that ends an agent's turn (`src/runner/events.ts`) carries the run's turn count and duration. */
const isTurnEnd = (b: Block) => b.kind === 'status' && ('numTurns' in bodyOf(b) || 'durationMs' in bodyOf(b))

export function journalItems(journal: Block[]): Item[] {
  const items: Item[] = []
  for (let i = 0; i < journal.length; ) {
    let j = i
    while (j < journal.length && journal[j].turn === journal[i].turn) j++
    items.push(...turnItems(journal.slice(i, j)))
    i = j
  }
  return items
}

function turnItems(blocks: Block[]): Item[] {
  const ended = blocks.some(b => statusOf(b) === 'done' || statusOf(b) === 'error')
  const answer = ended ? blocks.findLast(b => b.kind === 'agent') : undefined
  const isStep = (b: Block) =>
    b.kind === 'tool' ||
    (b.kind === 'agent' && b !== answer) ||
    statusOf(b) === 'working' ||
    (isTurnEnd(b) && statusOf(b) === 'done')
  const steps = blocks.filter(isStep)
  if (!steps.length) return blocks.map(block => ({ block }))
  const end = blocks.find(isTurnEnd)
  const durationMs = end && typeof bodyOf(end).durationMs === 'number' ? (bodyOf(end).durationMs as number) : null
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
