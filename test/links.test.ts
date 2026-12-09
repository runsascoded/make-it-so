import { describe, expect, it } from 'vitest'
import { linkParts } from '../src/links'

describe('linkParts', () => {
  it('links https URLs, leaving out punctuation that ends the sentence around them', () => {
    expect(linkParts('It now links to https://jclibrary.org. It uses the same style.')).toEqual([
      { text: 'It now links to ' },
      { url: 'https://jclibrary.org' },
      { text: '. It uses the same style.' },
    ])
    expect(
      [
        'Committed (abe37b6); pull request #1: https://github.com/o/r/pull/1',
        '(see https://x.org/a?b=1&c=2), then https://x.org/path/ and https://x.org/a.b.html!',
        'Preview: "https://p.workers.dev/"; http://plain.org stays text',
      ].map(linkParts),
    ).toEqual([
      [{ text: 'Committed (abe37b6); pull request #1: ' }, { url: 'https://github.com/o/r/pull/1' }],
      [
        { text: '(see ' },
        { url: 'https://x.org/a?b=1&c=2' },
        { text: '), then ' },
        { url: 'https://x.org/path/' },
        { text: ' and ' },
        { url: 'https://x.org/a.b.html' },
        { text: '!' },
      ],
      [{ text: 'Preview: "' }, { url: 'https://p.workers.dev/' }, { text: '"; http://plain.org stays text' }],
    ])
  })
})
