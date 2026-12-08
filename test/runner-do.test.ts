import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import type { Runner } from '../src/worker/runner'

const enc = (s: string) => new TextEncoder().encode(s)

describe("the session runner's kept change set", () => {
  it('round-trips files larger than a SQLite row, deletions and empty files, and is replaced whole', async () => {
    const big = new Uint8Array(2_500_000).map((_, i) => i % 251)
    const changes = [
      { path: 'public/images/trail.jpg', content: big },
      { path: 'pages/vision.tsx', content: enc('export {}\n') },
      { path: 'pages/old.tsx', content: null },
      { path: 'pages/empty.tsx', content: new Uint8Array() },
    ]
    await runInDurableObject(env.RUNNERS!.get(env.RUNNERS!.idFromName('kept-test')), async (r: Runner) => {
      r.keep({ entries: [], violations: [], changes })
      expect(r.kept()).toEqual([
        { path: 'pages/empty.tsx', content: new Uint8Array() },
        { path: 'pages/old.tsx', content: null },
        { path: 'pages/vision.tsx', content: enc('export {}\n') },
        { path: 'public/images/trail.jpg', content: big },
      ])
      r.keep({ entries: [], violations: [], changes: [{ path: 'pages/vision.tsx', content: enc('v2') }] })
      expect(r.kept()).toEqual([{ path: 'pages/vision.tsx', content: enc('v2') }])
      r.keep({ entries: [], violations: [{ path: 'package.json', reason: 'not editable' }], changes: null })
      expect(r.kept()).toEqual([])
    })
  })
})
