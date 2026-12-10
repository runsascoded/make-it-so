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
    expect(shape(journalItems(journal, 2))).toEqual([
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
    expect(shape(journalItems(journal, null))).toEqual([
      'user: Fix the footer',
      { actions: 0, ended: true, durationMs: null, steps: ['status: The agent is working on it.'] },
      'agent: Looking at the footer.',
      'status: The agent stopped with an error (error_max_turns)',
      'user: Try again',
    ])
  })

  it("keeps a turn open through make-it-so's checks and the agent's fix, then answers with the fix's last message", () => {
    seq = 0
    const journal = [
      block(1, 'user', { text: 'Add the cleanup to the events page' }),
      block(1, 'status', { text: 'The agent is working on it.', status: 'working' }),
      block(1, 'tool', { text: 'Edit pages/2026-events.tsx', tool: 'Edit', id: 't1' }),
      block(1, 'agent', { text: 'Added the cleanup.' }),
      block(1, 'status', { text: 'The agent finished its turn.', status: 'done', numTurns: 3, durationMs: 20_000 }),
      block(1, 'status', { text: 'Changed files:\n- pages/2026-events.tsx (changed)', status: 'done' }),
      block(1, 'status', { text: 'make-it-so is checking that the site builds and its tests pass.', status: 'working' }),
      block(1, 'tool', { text: 'make-it-so ran pnpm test', tool: 'check', id: 'check-1-1' }),
      block(1, 'tool', { text: 'FAIL og.test.ts', result: 'check-1-1', isError: true }),
      block(1, 'status', { text: "The site's tests fail with these changes, so the agent is fixing that first.", status: 'working' }),
      block(1, 'tool', { text: 'Bash pnpm og:sections', tool: 'Bash', id: 't2' }),
      block(1, 'agent', { text: 'Added the cleanup, with its preview card.' }),
      block(1, 'status', { text: 'The agent finished its turn.', status: 'done', numTurns: 2, durationMs: 10_000 }),
    ]
    const steps = [
      'status: The agent is working on it.',
      'tool: Edit pages/2026-events.tsx',
      'agent: Added the cleanup.',
      'status: The agent finished its turn.',
      'status: make-it-so is checking that the site builds and its tests pass.',
      'tool: make-it-so ran pnpm test',
      'tool: FAIL og.test.ts',
      "status: The site's tests fail with these changes, so the agent is fixing that first.",
      'tool: Bash pnpm og:sections',
    ]
    // Checking the fix: still working, so no answer yet, though the agent's runs have each finished.
    expect(shape(journalItems(journal, 1))).toEqual([
      'user: Add the cleanup to the events page',
      {
        actions: 3,
        ended: false,
        durationMs: 30_000,
        steps: [...steps, 'agent: Added the cleanup, with its preview card.', 'status: The agent finished its turn.'],
      },
      'status: Changed files:\n- pages/2026-events.tsx (changed)',
    ])
    const done = [...journal, block(1, 'status', { text: 'Checked: the site builds and its tests pass.', status: 'done' })]
    expect(shape(journalItems(done, null))).toEqual([
      'user: Add the cleanup to the events page',
      { actions: 3, ended: true, durationMs: 30_000, steps: [...steps, 'status: The agent finished its turn.'] },
      'status: Changed files:\n- pages/2026-events.tsx (changed)',
      'agent: Added the cleanup, with its preview card.',
      'status: Checked: the site builds and its tests pass.',
    ])
  })

  it('keeps the running turn open while a message waits behind it', () => {
    seq = 0
    const journal = [
      block(1, 'user', { text: 'Fix the footer' }),
      block(1, 'status', { text: 'The agent is working on it.', status: 'working' }),
      block(1, 'agent', { text: 'Looking at the footer.' }),
      block(2, 'user', { text: 'And the header' }),
    ]
    expect(shape(journalItems(journal, 1))).toEqual([
      'user: Fix the footer',
      { actions: 0, ended: false, durationMs: null, steps: ['status: The agent is working on it.', 'agent: Looking at the footer.'] },
      'user: And the header',
    ])
  })

  it("doesn't take a stopped agent's note for its answer, but keeps one from a run it had finished", () => {
    seq = 0
    const journal = [
      block(1, 'user', { text: 'Fix the footer' }),
      block(1, 'status', { text: 'The agent is working on it.', status: 'working' }),
      block(1, 'agent', { text: 'Looking at the footer.' }),
      block(1, 'status', { text: 'Stopped by ed@example.org.', status: 'done', stopped: true }),
      block(2, 'user', { text: 'Fix the header' }),
      block(2, 'status', { text: 'The agent is working on it.', status: 'working' }),
      block(2, 'agent', { text: 'Fixed the header.' }),
      block(2, 'status', { text: 'The agent finished its turn.', status: 'done', numTurns: 2, durationMs: 9_000 }),
      block(2, 'status', { text: 'make-it-so is checking that the site builds.', status: 'working' }),
      block(2, 'status', { text: 'Stopped by ed@example.org.', status: 'done', stopped: true }),
    ]
    expect(shape(journalItems(journal, null))).toEqual([
      'user: Fix the footer',
      { actions: 0, ended: true, durationMs: null, steps: ['status: The agent is working on it.', 'agent: Looking at the footer.'] },
      'status: Stopped by ed@example.org.',
      'user: Fix the header',
      {
        actions: 0,
        ended: true,
        durationMs: 9_000,
        steps: ['status: The agent is working on it.', 'status: The agent finished its turn.', 'status: make-it-so is checking that the site builds.'],
      },
      'agent: Fixed the header.',
      'status: Stopped by ed@example.org.',
    ])
  })
})
