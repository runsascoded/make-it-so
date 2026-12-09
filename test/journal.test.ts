import { describe, expect, it } from 'vitest'
import { journalItems } from '../src/journal'
import type { Item } from '../src/journal'
import type { Block } from '../src/types'

let seq = 0
const block = (turn: number, kind: Block['kind'], body: Record<string, unknown>): Block => ({
  sessionId: 's',
  turn,
  seq: seq++,
  kind,
  author: kind === 'user' ? 'ed@example.org' : null,
  body,
  createdAt: 0,
})
/** Each item as a short label: a block's text, or a steps group's summary and its blocks' texts. */
const shape = (items: Item[]) =>
  items.map(it =>
    'block' in it
      ? `${it.block.kind}: ${it.block.body && (it.block.body as { text: string }).text}`
      : { actions: it.steps.actions, ended: it.steps.ended, durationMs: it.steps.durationMs, steps: it.steps.steps.map(b => `${b.kind}: ${(b.body as { text: string }).text}`) },
  )

describe('journalItems', () => {
  it("folds each turn's working steps where they begin, keeping the request, the answer and make-it-so's results in view", () => {
    seq = 0
    const journal = [
      block(1, 'user', { text: 'Link the library' }),
      block(1, 'status', { text: 'The agent is working on it.', status: 'working' }),
      block(1, 'tool', { text: 'Bash grep -rn Library pages', tool: 'Bash', id: 't1' }),
      block(1, 'tool', { text: 'pages/2026-events.tsx:63', result: 't1', isError: false }),
      block(1, 'agent', { text: 'The page uses `A` for links.' }),
      block(1, 'tool', { text: 'Bash sed -i …', tool: 'Bash', id: 't2' }),
      block(1, 'tool', { text: 'build 0, test 0', result: 't2', isError: false }),
      block(1, 'agent', { text: 'It now links to https://jclibrary.org.' }),
      block(1, 'status', { text: 'The agent finished its turn.', status: 'done', numTurns: 4, durationMs: 15_173 }),
      block(1, 'status', { text: 'Changed files:\n- pages/2026-events.tsx (changed)', status: 'done' }),
      block(1, 'status', { text: 'Committed to mis/x (abe37b6); pull request #1', status: 'done' }),
      block(2, 'user', { text: 'And on the News page' }),
      block(2, 'status', { text: 'The agent is working on it.', status: 'working' }),
      block(2, 'tool', { text: 'Bash grep href components/news.tsx', tool: 'Bash', id: 't3' }),
      block(2, 'agent', { text: 'The news file uses plain links.' }),
    ]
    expect(shape(journalItems(journal))).toEqual([
      'user: Link the library',
      {
        actions: 2,
        ended: true,
        durationMs: 15_173,
        steps: [
          'status: The agent is working on it.',
          'tool: Bash grep -rn Library pages',
          'tool: pages/2026-events.tsx:63',
          'agent: The page uses `A` for links.',
          'tool: Bash sed -i …',
          'tool: build 0, test 0',
          'status: The agent finished its turn.',
        ],
      },
      'agent: It now links to https://jclibrary.org.',
      'status: Changed files:\n- pages/2026-events.tsx (changed)',
      'status: Committed to mis/x (abe37b6); pull request #1',
      'user: And on the News page',
      // Still working: no answer yet, so its note is a step too.
      {
        actions: 1,
        ended: false,
        durationMs: null,
        steps: ['status: The agent is working on it.', 'tool: Bash grep href components/news.tsx', 'agent: The news file uses plain links.'],
      },
    ])
  })

  it("keeps an error in view, and leaves a turn the agent hasn't started as it is", () => {
    seq = 0
    const journal = [
      block(1, 'user', { text: 'Fix the footer' }),
      block(1, 'status', { text: 'The agent is working on it.', status: 'working' }),
      block(1, 'agent', { text: 'Looking at the footer.' }),
      block(1, 'status', { text: 'The agent stopped with an error (error_max_turns)', status: 'error', numTurns: 30 }),
      block(2, 'user', { text: 'Try again' }),
    ]
    expect(shape(journalItems(journal))).toEqual([
      'user: Fix the footer',
      { actions: 0, ended: true, durationMs: null, steps: ['status: The agent is working on it.'] },
      'agent: Looking at the footer.',
      'status: The agent stopped with an error (error_max_turns)',
      'user: Try again',
    ])
  })
})
