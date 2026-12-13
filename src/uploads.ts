/**
 * Files a member attaches to a request: photos and PDFs for the agent to place in the site. Uploaded one at a time
 * (`POST /api/sites/<site>/uploads`), then attached to a message by id; the runner saves them in the sandbox, in
 * `~/uploads/`, and shows the agent the images. The files are in R2 (`src/worker/files.ts`), their records in D1.
 */

/** The types an upload may have, with the extension its saved name gets. No SVG or HTML: they can carry script. */
export const UPLOAD_TYPES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
}

/** Email Routing takes messages up to 25 MiB, so an emailed file is smaller still. The UI shrinks larger photos. */
export const MAX_UPLOAD_BYTES = 25_000_000
/** `MAX_UPLOAD_BYTES`, as members read it. */
export const MAX_UPLOAD_SIZE = `${MAX_UPLOAD_BYTES / 1e6} MB`
export const MAX_ATTACHMENTS = 6
/** A member's uploads per site per day. */
export const UPLOADS_PER_DAY = 60

export interface Attachment {
  id: string
  name: string
  type: string
  size: number
}

export const isImage = (type: string) => type.startsWith('image/')

/**
 * A file name safe to save and to show: its base name's letters, digits, dots, dashes and underscores (others become
 * dashes), at most 80 characters, ending in the type's extension.
 */
export function uploadName(name: string, type: string): string {
  const ext = UPLOAD_TYPES[type]
  if (!ext) throw new Error(`not an upload type: ${type}`)
  const base = (name.split(/[\\/]/).pop() ?? '')
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80 - ext.length)
  return `${base || 'upload'}${ext}`
}

/** Each type's leading bytes. */
const MAGIC: Record<string, (b: Uint8Array) => boolean> = {
  'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': b => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x),
  'image/gif': b => new TextDecoder().decode(b.subarray(0, 4)) === 'GIF8',
  'image/webp': b => new TextDecoder().decode(b.subarray(0, 4)) === 'RIFF' && new TextDecoder().decode(b.subarray(8, 12)) === 'WEBP',
  'application/pdf': b => new TextDecoder().decode(b.subarray(0, 5)) === '%PDF-',
}

/**
 * The type `data` is, by its leading bytes; null if it isn't one uploads may have. An upload is saved and served as
 * this, never as the type it was sent as: people do send JPEGs named `.png`.
 */
export const uploadType = (data: Uint8Array): string | null => Object.keys(MAGIC).find(t => MAGIC[t](data)) ?? null
