/**
 * Email into make-it-so (`specs/email-sessions.md`): parse a raw message, decide whether it may become a request,
 * and find the session it continues. Pure, for tests; `src/worker/email.ts` does the I/O.
 *
 * Screening and quote-stripping are ported from EPC's prototype (`~/c/epc/www/functions/_lib/intake/adapters/email.ts`).
 */
import PostalMime from 'postal-mime'
import type { Address, Attachment as Part } from 'postal-mime'

export interface InboundFile {
  name: string
  type: string
  data: Uint8Array
}

export interface Inbound {
  /** Without angle brackets. */
  messageId: string | null
  /** The `From:` address, lowercase. Not identity by itself: see `dmarc`. */
  from: string
  subject: string
  text: string
  inReplyTo: string | null
  references: string[]
  /** `Auto-Submitted` other than `no`. */
  autoSubmitted: boolean
  listId: boolean
  /** Whether Cloudflare's receiving MX found DMARC passing for the `From:` domain (`dmarcPass`). */
  dmarc: boolean
  attachments: InboundFile[]
}

/** Cloudflare Email Routing's `authserv-id`: only its own `Authentication-Results` is believed. */
export const CLOUDFLARE_MX = 'mx.cloudflare.net'

const bare = (id: string) => id.trim().replace(/^<|>$/g, '').trim()
const ids = (v: string | undefined) => (v ? (v.match(/<[^<>\s]+>/g) ?? v.split(/\s+/)).map(bare).filter(Boolean) : [])
const firstAddress = (a: Address | undefined): string => (a && 'address' in a && a.address ? a.address.toLowerCase() : '')

/** Text from an HTML-only message: its paragraphs and line breaks, without tags. */
function htmlText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Where quoted history starts in HTML, by the markers of Gmail, Apple Mail, Thunderbird and Outlook. */
const QUOTED_HTML = /class="[^"]*\b(?:gmail_quote|moz-cite-prefix)|<blockquote[^>]*type="?cite|id="(?:divRplyFwdMsg|appendonsend)"/i

/**
 * A message's own files: those attached, and images embedded in its new text (how Gmail and phones send photos
 * placed in a message), in the text's order. Images embedded only in the quoted history are an earlier message's.
 */
function ownFiles(files: Part[], html: string | undefined): Part[] {
  const end = html?.search(QUOTED_HTML) ?? -1
  const shown = files.map(file => ({ file, at: html && file.related && file.contentId ? html.indexOf(`cid:${bare(file.contentId)}`) : -1 }))
  const embedded = shown.filter(s => s.at !== -1).sort((a, b) => a.at - b.at)
  return [...embedded.filter(s => end === -1 || s.at < end), ...shown.filter(s => s.at === -1)].map(s => s.file)
}

export async function parseEmail(raw: ArrayBuffer | Uint8Array): Promise<Inbound> {
  const m = await PostalMime.parse(raw, { attachmentEncoding: 'arraybuffer' })
  const header = (key: string) => m.headers.find(h => h.key === key)?.value
  const from = firstAddress(m.from)
  const auto = header('auto-submitted')
  return {
    messageId: m.messageId ? bare(m.messageId) : null,
    from,
    subject: (m.subject ?? '').trim(),
    text: (m.text ?? (m.html ? htmlText(m.html) : '')).replace(/\r\n/g, '\n'),
    inReplyTo: ids(m.inReplyTo)[0] ?? null,
    references: ids(m.references),
    autoSubmitted: auto !== undefined && auto.trim().toLowerCase() !== 'no',
    listId: header('list-id') !== undefined,
    dmarc: dmarcPass(header('authentication-results'), from),
    attachments: ownFiles(m.attachments, m.html).map(a => ({
      name: a.filename ?? 'attachment',
      type: a.mimeType.toLowerCase(),
      data: a.content instanceof ArrayBuffer ? new Uint8Array(a.content) : typeof a.content === 'string' ? new TextEncoder().encode(a.content) : a.content,
    })),
  }
}

/**
 * Whether the first `Authentication-Results` (the one Cloudflare's MX prepends; RFC 8601) is Cloudflare's and has
 * DMARC passing for `from`'s domain. A DMARC pass means SPF or DKIM passed aligned with that domain, so it's what
 * ties the message to its `From:`. SPF alone isn't enough: it breaks on forwarding. Senders can add headers of
 * their own, so only the first counts.
 */
export function dmarcPass(results: string | undefined, from: string): boolean {
  if (!results || !from.includes('@')) return false
  const parts = results
    .replace(/\([^()]*\)/g, ' ')
    .split(';')
    .map(p => p.trim())
  if (parts[0].split(/\s+/)[0].toLowerCase() !== CLOUDFLARE_MX) return false
  const domain = from.split('@').pop()!
  return parts.slice(1).some(p => {
    const words = p.split(/\s+/)
    if (words[0].toLowerCase() !== 'dmarc=pass') return false
    const hf = words.find(w => w.toLowerCase().startsWith('header.from='))
    return !hf || hf.slice('header.from='.length).toLowerCase() === domain
  })
}

/**
 * The member's new text: quoted history and signatures cut, so a one-line reply doesn't arrive as the whole
 * thread. Cuts at the first line that looks like a quote header, a `>` block, or a signature delimiter.
 */
export function stripQuoted(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const cut = lines.findIndex((line, i) => {
    const t = line.trim()
    return (
      /^>/.test(line) ||
      /^-- ?$/.test(line.trimEnd()) ||
      /^On .+ wrote:$/.test(t) ||
      // Gmail wraps a long quote header: "On Tue, …, Ed <" then "ed@example.org> wrote:".
      (/^On .+/.test(t) && /^\S*>? ?wrote:$/.test(lines[i + 1]?.trim() ?? '')) ||
      /^_{10,}$/.test(t) ||
      /^-{3,}\s*Original Message\s*-{3,}$/i.test(t) ||
      /^From: .+/.test(t) ||
      /^Sent from my /.test(t)
    )
  })
  return (cut === -1 ? lines : lines.slice(0, cut)).join('\n').trim()
}

/** Addresses that never represent a person asking for something. */
const ROBOTS = /^(no-?reply|donotreply|mailer-daemon|postmaster|bounces?)(\+|@|$)/i

export type DropReason = 'automated' | 'empty' | 'own'

/**
 * Whether a message may become a request, before asking who sent it (and whether DMARC vouches for that: the
 * handler holds unverified mail for an admin). `own`: make-it-so's own addresses. Failures are dropped silently: a
 * reply to a robot starts a loop.
 */
export function screen(e: Inbound, own: string[]): { ok: true; text: string } | { ok: false; reason: DropReason } {
  if (e.autoSubmitted || e.listId || ROBOTS.test(e.from)) return { ok: false, reason: 'automated' }
  if (own.includes(e.from)) return { ok: false, reason: 'own' }
  const text = stripQuoted(e.text)
  if (!text && !e.attachments.length) return { ok: false, reason: 'empty' }
  return { ok: true, text }
}

/** The plus-address in a recipient (`www+<token>@…`), if it's addressed to `address`. */
export function addressed(recipient: string, address: string): { token: string | null } | null {
  const [local, domain] = recipient.toLowerCase().split('@')
  const [want, wantDomain] = address.split('@')
  if (domain !== wantDomain) return null
  if (local === want) return { token: null }
  return local.startsWith(`${want}+`) ? { token: local.slice(want.length + 1) || null } : null
}
