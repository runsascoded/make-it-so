import { describe, expect, it } from 'vitest'
import { MAX_FILES, parseRawDiff, sameChanges, sizeViolations, violations } from '../src/changes'
import type { RawEntry } from '../src/changes'
import type { EditableRule } from '../src/config'

const CODE = ['.ts', '.tsx', '.css', '.scss']
const IMAGE = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.pdf']

/** EPC's `check-paths.mjs` allowlist, as `editable` rules. */
const rules: EditableRule[] = [
  { prefix: 'pages/', ext: CODE },
  { prefix: 'components/', ext: CODE },
  { prefix: 'public/images/', ext: IMAGE },
  { prefix: 'public/pdf/', ext: ['.pdf'] },
  { prefix: 'public/css/', ext: ['.css'] },
]

const SHA = 'a'.repeat(40)
const ZERO = '0'.repeat(40)
const entry = (path: string, newMode = '100644', oldMode = '000000'): RawEntry => ({
  oldMode,
  newMode,
  newSha: newMode === '000000' ? ZERO : SHA,
  status: newMode === '000000' ? 'D' : oldMode === '000000' ? 'A' : 'M',
  path,
})

describe('the change boundary', () => {
  it.each([
    'pages/index.tsx',
    'pages/index.module.scss',
    'pages/embankment-on-my-mind.module.css',
    'components/theme.tsx',
    'components/ids.ts',
    'components/deep/nested.module.scss',
    'public/images/sponsors/logo.png',
    'public/images/2025-renders/30p/Bridge.JPEG',
    'public/images/flyer.pdf',
    'public/images/new page photo.jpg',
    'public/pdf/report.pdf',
    'public/css/style.css',
  ])('allows %s', path => {
    expect(violations(rules, [entry(path)])).toEqual([])
  })

  it.each([
    ['functions/api/exfil.ts', 'path not allowed'],
    ['functions/_middleware.ts', 'path not allowed'],
    ['scripts/generate-static-pages.sh', 'path not allowed'],
    ['vite.config.ts', 'path not allowed'],
    ['migrations/0003_x.sql', 'path not allowed'],
    ['specs/agent-intake.md', 'path not allowed'],
    ['src/App.tsx', 'path not allowed'],
    ['public/bat/cc-signup-with-email.php', 'path not allowed'],
    ['public/css/evil.js', 'path not allowed'],
    ['pagesfoo/index.tsx', 'path not allowed'],
    ['pages/README', 'path not allowed'],
    ['package.json', 'package manifest'],
    ['pnpm-lock.yaml', 'package manifest'],
    ['wrangler.jsonc', 'package manifest'],
    ['CLAUDE.md', 'agent instructions'],
    ['.claude/settings.json', 'hidden path'],
    ['.mcp.json', 'hidden path'],
    ['.github/workflows/agent-intake.yml', 'hidden path'],
    ['.github/scripts/check-paths.mjs', 'hidden path'],
    ['index.html', 'SVG or HTML'],
    ['public/images/evil.svg', 'SVG or HTML'],
    ['public/images/evil.html', 'SVG or HTML'],
    ['pages/page.html', 'SVG or HTML'],
    ['public/_headers', 'hosting control file'],
    ['public/_redirects', 'hosting control file'],
    ['public/_routes.json', 'hosting control file'],
    ['public/_worker.js', 'hosting control file'],
    ['public/images/_worker.js', 'hosting control file'],
    ['_routes.json', 'hosting control file'],
  ])('rejects %s: %s', (path, reason) => {
    expect(violations(rules, [entry(path)])).toEqual([{ path, reason }])
  })

  it.each([
    ['pages/CLAUDE.md', 'agent instructions'],
    ['components/AGENTS.md', 'agent instructions'],
    ['pages/package.json', 'package manifest'],
    ['components/.env', 'hidden path'],
    ['pages/.hidden/x.tsx', 'hidden path'],
    ['public/images/logo.SVG', 'SVG or HTML'],
    ['public/images/logo.svgz', 'SVG or HTML'],
    ['public/images/_headers', 'hosting control file'],
  ])('rejects %s inside an allowed directory: %s', (path, reason) => {
    expect(violations(rules, [entry(path)])).toEqual([{ path, reason }])
  })

  it.each([
    '',
    '/pages/x.tsx',
    'pages/',
    'pages//x.tsx',
    'pages/./x.tsx',
    'pages/../functions/api/x.ts',
    'pages\\x.tsx',
    'pages/a\nb.tsx',
    'pages/a\u0085b.tsx',
    `pages/${'x'.repeat(1100)}.tsx`,
  ])('rejects the malformed path %j', path => {
    expect(violations(rules, [entry(path)])).toEqual([{ path, reason: 'invalid path' }])
  })

  it('rejects a symlink inside an allowed directory', () => {
    expect(violations(rules, [entry('public/images/link.png', '120000')])).toEqual([
      { path: 'public/images/link.png', reason: 'mode 120000 not allowed' },
    ])
  })

  it('rejects an executable bit and a submodule', () => {
    expect(violations(rules, [entry('pages/a.tsx', '100755'), entry('components/b.ts', '160000')])).toEqual([
      { path: 'pages/a.tsx', reason: 'mode 100755 not allowed' },
      { path: 'components/b.ts', reason: 'mode 160000 not allowed' },
    ])
  })

  it('allows deleting a file in bounds, and refuses deleting one out of bounds', () => {
    expect(
      violations(rules, [entry('pages/old.tsx', '000000', '100644'), entry('functions/api/signup.ts', '000000', '100644')]),
    ).toEqual([{ path: 'functions/api/signup.ts', reason: 'path not allowed' }])
  })

  it('refuses a path listed twice, since which version would be written is ambiguous', () => {
    expect(violations(rules, [entry('pages/a.tsx'), entry('pages/a.tsx', '100644', '100644')])).toEqual([
      { path: 'pages/a.tsx', reason: 'listed twice' },
    ])
  })

  it('refuses more than MAX_FILES files, and still judges each', () => {
    const many = Array.from({ length: MAX_FILES + 1 }, (_, i) => entry(`pages/p${i}.tsx`))
    expect(violations(rules, [...many, entry('vite.config.ts')])).toEqual([
      { path: '', reason: `more than ${MAX_FILES} files changed` },
      { path: 'vite.config.ts', reason: 'path not allowed' },
    ])
  })

  it('treats an empty change as nothing to reject', () => {
    expect(violations(rules, [])).toEqual([])
  })
})

describe('size limits', () => {
  const bytes = (n: number) => new Uint8Array(n)

  it('allows files up to 10 MiB each and 25 MiB in all, and deletions', () => {
    expect(
      sizeViolations([
        { path: 'public/images/a.jpg', content: bytes(10 << 20) },
        { path: 'public/images/b.jpg', content: bytes(10 << 20) },
        { path: 'public/images/c.jpg', content: bytes(5 << 20) },
        { path: 'pages/old.tsx', content: null },
      ]),
    ).toEqual([])
  })

  it('refuses a file over 10 MiB, and a total over 25 MiB', () => {
    expect(
      sizeViolations([
        { path: 'public/images/a.jpg', content: bytes((10 << 20) + 1) },
        { path: 'public/images/b.jpg', content: bytes(10 << 20) },
        { path: 'public/images/c.jpg', content: bytes(5 << 20) },
      ]),
    ).toEqual([
      { path: 'public/images/a.jpg', reason: 'larger than 10 MiB' },
      { path: '', reason: 'more than 25 MiB in all' },
    ])
  })
})

describe('raw diff parsing', () => {
  const B = 'b'.repeat(40)
  const C = 'c'.repeat(40)

  it('parses NUL-delimited `git diff --raw --no-renames -z --no-abbrev` output, including odd names', () => {
    const raw = [
      `:000000 100644 ${ZERO} ${B} A`,
      'pages/new page.tsx',
      `:100644 000000 ${B} ${ZERO} D`,
      'pages/old\nname.tsx',
      `:100644 100755 ${B} ${C} M`,
      'components/a.ts',
      `:100644 120000 ${B} ${C} T`,
      'public/images/x.png',
      '',
    ].join('\0')
    expect(parseRawDiff(raw)).toEqual([
      { oldMode: '000000', newMode: '100644', newSha: B, status: 'A', path: 'pages/new page.tsx' },
      { oldMode: '100644', newMode: '000000', newSha: ZERO, status: 'D', path: 'pages/old\nname.tsx' },
      { oldMode: '100644', newMode: '100755', newSha: C, status: 'M', path: 'components/a.ts' },
      { oldMode: '100644', newMode: '120000', newSha: C, status: 'T', path: 'public/images/x.png' },
    ])
  })

  it('parses empty output as no entries', () => {
    expect(parseRawDiff('')).toEqual([])
  })

  it('raises on output it cannot read, rather than passing it', () => {
    expect(() => parseRawDiff('garbage\0path\0')).toThrow('unparseable raw diff header: "garbage"')
    expect(() => parseRawDiff(`:100644 100644 abc1234 def5678 M\0pages/a.tsx\0`)).toThrow(
      'unparseable raw diff header: ":100644 100644 abc1234 def5678 M"',
    )
    expect(() => parseRawDiff(`:100644 100644 ${B} ${C} R100\0a\0b\0`)).toThrow(
      'raw diff output must be NUL-terminated header and path pairs',
    )
  })

  it('raises on a header without its path, or output not ending in NUL', () => {
    expect(() => parseRawDiff(`:000000 100644 ${ZERO} ${B} A\0`)).toThrow(
      'raw diff output must be NUL-terminated header and path pairs',
    )
    expect(() => parseRawDiff(`:000000 100644 ${ZERO} ${B} A\0pages/a.tsx`)).toThrow(
      'raw diff output must be NUL-terminated header and path pairs',
    )
  })
})

describe('sameChanges', () => {
  it('compares change sets by path, bytes and deletion, in any order', () => {
    const a = { path: 'a.tsx', content: new TextEncoder().encode('x') }
    const b = { path: 'b.tsx', content: null }
    expect([
      sameChanges([a, b], [b, { path: 'a.tsx', content: new TextEncoder().encode('x') }]),
      sameChanges([a, b], [a, { path: 'b.tsx', content: new Uint8Array() }]),
      sameChanges([a], [{ path: 'a.tsx', content: new TextEncoder().encode('y') }]),
      sameChanges([a], [a, b]),
      sameChanges([], []),
    ]).toEqual([true, false, false, false, true])
  })
})
