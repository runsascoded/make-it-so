/**
 * The agent's change boundary, enforced by the controller rather than by the prompt: EPC's `check-paths.mjs`,
 * generalized to each site's `editable` rules, plus a floor no config can lower.
 *
 * The sandbox reports its work as `git diff --cached --raw --no-renames -z --no-abbrev <base>` and each new blob's
 * bytes. Nothing it reports is trusted: an agent with a shell can replace `git`. The controller judges every path
 * and mode, and writes every file itself with mode 100644 on top of the base it already knows. So a lying report can
 * only claim in-bounds paths with arbitrary contents, which an honest one could do too.
 */
import type { EditableRule } from './config'

export interface RawEntry {
  oldMode: string
  newMode: string
  /** The blob in the sandbox's index; all zeros for a deletion. */
  newSha: string
  /** A, D, M or T (type change); `--no-renames` rules out R and C. */
  status: string
  path: string
}

export interface Violation {
  path: string
  reason: string
}

/** A file the controller will write (`content`), or delete (`null`). */
export interface Change {
  path: string
  content: Uint8Array | null
}

/** Whether two change sets write the same files with the same bytes, and delete the same files. */
export function sameChanges(a: Change[], b: Change[]): boolean {
  if (a.length !== b.length) return false
  const byPath = new Map(a.map(c => [c.path, c.content]))
  return b.every(c => {
    if (!byPath.has(c.path)) return false
    const other = byPath.get(c.path)!
    if (c.content === null || other === null) return c.content === other
    return c.content.length === other.length && c.content.every((x, i) => x === other[i])
  })
}

export const MAX_FILES = 200
export const MAX_FILE_BYTES = 10 << 20
export const MAX_TOTAL_BYTES = 25 << 20

const DELETED = '000000'
const ALLOWED_MODES = new Set(['100644', DELETED])

/** Executable when served or opened from the site's origin; config validation refuses these in `editable` too. */
export const ACTIVE_EXT = new Set(['.svg', '.svgz', '.html', '.htm', '.xhtml', '.shtml', '.xht'])

const AGENT_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'gemini.md'])
const HOSTING_FILES = new Set(['_headers', '_redirects', '_routes.json', '_worker.js'])
const MANIFESTS = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'wrangler.json',
  'wrangler.jsonc',
  'wrangler.toml',
])

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const MAX_PATH = 1024

/** The extension of a path's last segment, lowercased, with its dot; '' if it has none. */
export function extOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

/** Why `path` can never be edited, whatever the site's rules say; null if the floor allows it. */
export function floorViolation(path: string): string | null {
  const segments = path.split('/')
  if (
    !path ||
    path.length > MAX_PATH ||
    CONTROL.test(path) ||
    path.includes('\\') ||
    segments.some(s => s === '' || s === '.' || s === '..')
  )
    return 'invalid path'
  if (segments.some(s => s.startsWith('.'))) return 'hidden path'
  const base = segments[segments.length - 1].toLowerCase()
  if (AGENT_FILES.has(base)) return 'agent instructions'
  if (HOSTING_FILES.has(base)) return 'hosting control file'
  if (MANIFESTS.has(base)) return 'package manifest'
  if (ACTIVE_EXT.has(extOf(path))) return 'SVG or HTML'
  return null
}

export function allowedBy(rules: EditableRule[], path: string): boolean {
  const ext = extOf(path)
  return rules.some(r => path.startsWith(r.prefix) && r.ext.includes(ext))
}

/** Every path and mode in the sandbox's report that the controller refuses. */
export function violations(rules: EditableRule[], entries: RawEntry[]): Violation[] {
  const found: Violation[] = []
  if (entries.length > MAX_FILES) found.push({ path: '', reason: `more than ${MAX_FILES} files changed` })
  const seen = new Set<string>()
  for (const { newMode, path } of entries) {
    const floor = floorViolation(path)
    if (seen.has(path)) found.push({ path, reason: 'listed twice' })
    else if (floor) found.push({ path, reason: floor })
    else if (!allowedBy(rules, path)) found.push({ path, reason: 'path not allowed' })
    else if (!ALLOWED_MODES.has(newMode)) found.push({ path, reason: `mode ${newMode} not allowed` })
    seen.add(path)
  }
  return found
}

/** Size limits on the blobs read back from the sandbox, once their paths have passed. */
export function sizeViolations(changes: Change[]): Violation[] {
  const found: Violation[] = []
  let total = 0
  for (const { path, content } of changes) {
    const n = content?.byteLength ?? 0
    total += n
    if (n > MAX_FILE_BYTES) found.push({ path, reason: `larger than ${MAX_FILE_BYTES >> 20} MiB` })
  }
  if (total > MAX_TOTAL_BYTES) found.push({ path: '', reason: `more than ${MAX_TOTAL_BYTES >> 20} MiB in all` })
  return found
}

const HEADER = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([ADMT])$/

/** Parse `git diff --raw --no-renames -z --no-abbrev` output; raises on anything else, rather than passing it. */
export function parseRawDiff(raw: string): RawEntry[] {
  const fields = raw.split('\0')
  if (fields[fields.length - 1] !== '' || fields.length % 2 !== 1)
    throw new Error('raw diff output must be NUL-terminated header and path pairs')
  const entries: RawEntry[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const header = fields[i].match(HEADER)
    if (!header) throw new Error(`unparseable raw diff header: ${JSON.stringify(fields[i].slice(0, 120))}`)
    entries.push({ oldMode: header[1], newMode: header[2], newSha: header[4], status: header[5], path: fields[i + 1] })
  }
  return entries
}

export const isDeletion = (e: RawEntry) => e.newMode === DELETED
