import { describe, expect, it } from 'vitest'
import { eventDetail } from '../src/ui/format'

describe('eventDetail', () => {
  it('says each kind of event in words, never as JSON', () => {
    const cases: [string, unknown][] = [
      ['commit', { turn: 2, sha: '496226b0123456789' }],
      ['pr', { number: 1, url: 'https://github.com/o/r/pull/1' }],
      ['patch', { turn: 1, files: [{ path: 'a.md', status: 'M' }], violations: [] }],
      ['patch', { turn: 3, files: [{ path: 'a.md', status: 'M' }, { path: '.env', status: 'A' }], violations: [{ path: '.env' }] }],
      ['stopped', { turn: 4 }],
      ['held', { verified: true }],
      ['held', { verified: false }],
      ['accepted', { decision: 'thread' }],
      ['accepted', { decision: 'sender' }],
    ]
    expect(cases.map(([kind, detail]) => eventDetail(kind, JSON.stringify(detail)))).toEqual([
      'turn 2, 496226b',
      '#1',
      'turn 1, 1 file',
      'turn 3, 2 files, refused',
      'turn 4',
      null,
      "its sender's address wasn't verified",
      'this thread only',
      'and its sender admitted as an editor',
    ])
  })
})
