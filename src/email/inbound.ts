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
  /** The `From:` address, lowercase. Not identity by itself: see `verified`. */
  from: string
  /** `To:` and `Cc:` addresses, lowercase: whom the sender copied, who join its session if it runs. */
  to: string[]
  cc: string[]
  subject: string
  text: string
  inReplyTo: string | null
  references: string[]
  /** `Auto-Submitted` other than `no`. */
  autoSubmitted: boolean
  listId: boolean
  /** Whether Cloudflare's receiving MX verified that it came from the `From:` domain (`senderVerified`). */
  verified: boolean
  /** The first `Authentication-Results`, which `verified` was judged by: logged when it isn't verified, never stored. */
  authResults: string | null
  attachments: InboundFile[]
}

/** Cloudflare Email Routing's `authserv-id`: only its own `Authentication-Results` is believed. */
export const CLOUDFLARE_MX = 'mx.cloudflare.net'

const bare = (id: string) => id.trim().replace(/^<|>$/g, '').trim()
const ids = (v: string | undefined) => (v ? (v.match(/<[^<>\s]+>/g) ?? v.split(/\s+/)).map(bare).filter(Boolean) : [])
const firstAddress = (a: Address | undefined): string => (a && 'address' in a && a.address ? a.address.toLowerCase() : '')
/** Every address in a header, groups' members included, lowercase. */
const allAddresses = (list: Address[] | undefined): string[] =>
  (list ?? []).flatMap(a => ('group' in a && a.group ? a.group : [a])).flatMap(a => ('address' in a && a.address ? [a.address.toLowerCase()] : []))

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
  const auth = header('authentication-results')
  return {
    messageId: m.messageId ? bare(m.messageId) : null,
    from,
    to: allAddresses(m.to),
    cc: allAddresses(m.cc),
    subject: (m.subject ?? '').trim(),
    text: (m.text ?? (m.html ? htmlText(m.html) : '')).replace(/\r\n/g, '\n'),
    inReplyTo: ids(m.inReplyTo)[0] ?? null,
    references: ids(m.references),
    autoSubmitted: auto !== undefined && auto.trim().toLowerCase() !== 'no',
    listId: header('list-id') !== undefined,
    verified: senderVerified(auth, from),
    authResults: auth ?? null,
    attachments: ownFiles(m.attachments, m.html).map(a => ({
      name: a.filename ?? 'attachment',
      type: a.mimeType.toLowerCase(),
      data: a.content instanceof ArrayBuffer ? new Uint8Array(a.content) : typeof a.content === 'string' ? new TextEncoder().encode(a.content) : a.content,
    })),
  }
}

/** Google Workspace's signature for a domain that hasn't set up its own: its dots as dashes, then a date. */
const GOOGLE_DEFAULT = /^([a-z0-9-]+)\.\d{8}\.gappssmtp\.com$/

/**
 * Whether Cloudflare verified that the message came from `from`'s domain, by the first `Authentication-Results` (the
 * one its MX prepends; RFC 8601). Senders can add headers of their own, so only the first counts, if it's Cloudflare's.
 *
 * DMARC passing proves it: SPF or DKIM passed aligned with the domain. Where the domain publishes no DMARC policy
 * (`dmarc=none`), SPF or DKIM passing for exactly that domain does. That's looser (another customer of the domain's mail
 * provider may pass its SPF), and what it allows is asking for changes, which a publisher still approves.
 *
 * Google Workspace's default signature counts as the domain's when no other domain shares it: `foo.co.uk` and
 * `foo-co.uk` are both `foo-co-uk` there, so only for a domain with one dot and no dash.
 */
export function senderVerified(results: string | undefined, from: string): boolean {
  if (!results || !from.includes('@')) return false
  // Quoted strings go first: an envelope sender's can hold anything, this syntax included.
  const [by, ...parts] = results
    .replace(/"(?:[^"\\]|\\.)*"/g, '_')
    .replace(/\([^()]*\)/g, ' ')
    .split(';')
    .map(p => p.trim().toLowerCase().split(/\s+/))
  if (by[0] !== CLOUDFLARE_MX) return false
  const domain = from.split('@').pop()!
  const prop = (words: string[], name: string) => words.find(w => w.startsWith(`${name}=`))?.slice(name.length + 1)
  const dmarc = parts.filter(p => p[0].startsWith('dmarc='))
  if (dmarc.length !== 1 || (prop(dmarc[0], 'header.from') ?? domain) !== domain) return false
  if (dmarc[0][0] === 'dmarc=pass') return true
  if (dmarc[0][0] !== 'dmarc=none') return false
  const googles = /^[^.-]+\.[^.-]+$/.test(domain) ? domain.replace('.', '-') : null
  return parts.some(p => {
    if (p[0] === 'spf=pass') return prop(p, 'smtp.mailfrom')?.split('@').pop() === domain
    if (p[0] !== 'dkim=pass') return false
    const d = prop(p, 'header.d') ?? ''
    return d === domain || (googles !== null && GOOGLE_DEFAULT.exec(d)?.[1] === googles)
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

export const isRobot = (address: string) => ROBOTS.test(address)

export type DropReason = 'automated' | 'empty' | 'own'

/**
 * Whether a message may become a request, before asking who sent it (and whether that's verified: the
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
