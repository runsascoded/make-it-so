/**
 * Email out of make-it-so: each finished turn of a session started by email is one reply on its thread
 * (`specs/email-sessions.md`), with the agent's answer, make-it-so's notes, the preview and the session page.
 */
import type { SiteConfig } from '../config'
import { newId } from '../ids'
import { answerOf, wasStopped } from '../journal'
import type { Block } from '../types'

export interface Outgoing {
  from: string
  to: string
  /** Everyone else in the session (`specs/session-participants.md`). */
  cc?: string[]
  subject: string
  text: string
  /** The site's address, plus-addressed with the session (`replyAddress`), so a reply finds it. */
  replyTo: string
  /** Without angle brackets; a suggestion, where the mailer picks its own (`SendMail`). */
  messageId: string
  inReplyTo: string | null
  references: string[]
}

/**
 * Sends a message, or throws saying why it couldn't. Answers with the Message-ID it went out with, without angle
 * brackets: Cloudflare sets its own, and replies name that one.
 */
export type SendMail = (m: Outgoing) => Promise<string>

const angled = (id: string) => `<${id}>`
const bare = (id: string) => id.trim().replace(/^<|>$/g, '')

/** Cloudflare refuses a message with a header value longer than this. */
const MAX_HEADER_BYTES = 2048

/** `References` within `max` bytes: the thread's first message, which clients group by, then the latest that fit. */
export function fitReferences(ids: string[], max = MAX_HEADER_BYTES): string {
  const size = (s: string) => new TextEncoder().encode(s).length
  const [first, ...rest] = ids.map(angled)
  if (first === undefined || size(first) > max) return ''
  const kept: string[] = []
  let room = max - size(first)
  for (const id of rest.reverse()) {
    room -= size(id) + 1
    if (room < 0) break
    kept.unshift(id)
  }
  return [first, ...kept].join(' ')
}

/** `"Name" <address>` as the binding takes it. */
function address(from: string): string | EmailAddress {
  const m = /^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/.exec(from)
  if (!m) return from.trim()
  return m[1] ? { name: m[1], email: m[2]! } : m[2]!
}

/** Cloudflare's Email Service, through a `send_email` binding. It sets `Message-ID` and `Date` itself. */
export async function cloudflareSend(binding: SendEmail, m: Omit<EmailMessageBuilder, 'from' | 'to'> & { from: string; to: string | string[] }): Promise<string> {
  try {
    const { messageId } = await binding.send({ ...m, from: address(m.from) })
    return bare(messageId)
  } catch (e) {
    const { code, message } = e as { code?: string; message?: string }
    throw new Error(`cloudflare email${code ? ` ${code}` : ''}: ${message ?? String(e)}`)
  }
}

export function cloudflareMail(binding: SendEmail): SendMail {
  return m => {
    const headers: Record<string, string> = { 'Auto-Submitted': 'auto-replied' }
    if (m.inReplyTo) headers['In-Reply-To'] = angled(m.inReplyTo)
    const references = fitReferences(m.references)
    if (references) headers.References = references
    const cc = m.cc?.length ? { cc: m.cc } : {}
    return cloudflareSend(binding, { from: m.from, to: m.to, ...cc, subject: m.subject, text: m.text, replyTo: m.replyTo, headers })
  }
}

/** Resend's API, which takes the threading headers as custom headers. */
export function resendMail(apiKey: string, fetcher: typeof fetch = fetch): SendMail {
  return async m => {
    const headers: Record<string, string> = { 'Message-ID': angled(m.messageId), 'Auto-Submitted': 'auto-replied' }
    if (m.inReplyTo) headers['In-Reply-To'] = angled(m.inReplyTo)
    if (m.references.length) headers.References = m.references.map(angled).join(' ')
    const res = await fetcher('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: m.from, to: [m.to], ...(m.cc?.length ? { cc: m.cc } : {}), subject: m.subject, text: m.text, reply_to: m.replyTo, headers }),
    })
    if (!res.ok) throw new Error(`resend ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
    return m.messageId
  }
}

/** Local development: the message in the Worker's log instead of sent. */
export const consoleMail: SendMail = async m => {
  console.log(`[make-it-so dev mail] to ${m.to}${m.cc?.length ? `, cc ${m.cc.join(', ')}` : ''}, reply-to ${m.replyTo}: ${m.subject}\n${m.text}`)
  return m.messageId
}

/** The site's address with the session as its plus-address: replies to it continue the session. */
export function replyAddress(site: SiteConfig, sessionId: string): string {
  const [local, domain] = site.email!.address.split('@')
  return `${local}+${sessionId}@${domain}`
}

export const newMessageId = (site: SiteConfig) => `${newId()}.mis@${site.email!.address.split('@')[1]}`

export const replySubject = (subject: string) => (/^re:/i.test(subject) ? subject : `Re: ${subject}`)

const text = (b: Block) => {
  const t = (b.body as { text?: unknown } | null)?.text
  return typeof t === 'string' ? t : ''
}
const status = (b: Block) => (b.kind === 'status' ? (b.body as { status?: unknown }).status : undefined)

/**
 * A turn's reply: the agent's last message, then what make-it-so has to add (a failure, or changes it couldn't
 * propose), the preview, and the session's page. Not the agent's steps, nor make-it-so's routine notes.
 */
export function turnReplyText(o: { blocks: Block[]; previewUrl: string | null; sessionUrl: string | null; siteName: string }): string {
  const answer = answerOf(o.blocks)
  const stopped = wasStopped(o.blocks)
  const problems = o.blocks.filter(b => status(b) === 'error').map(text)
  return [
    // A failure that stopped the agent is the news, without a missing answer to apologize for.
    ...(answer ? [text(answer)] : problems.length || stopped ? [] : ['The agent finished without a reply.']),
    // Not by whom: the chat says, to members.
    ...(stopped ? ["This was stopped before it finished, so nothing from it is proposed."] : []),
    ...problems,
    ...(o.previewUrl ? [`Preview of the changes (it updates a few minutes after each change): ${o.previewUrl}`] : []),
    ...(o.sessionUrl ? [`The whole conversation, and every change: ${o.sessionUrl}`] : []),
    `Reply to this email to ask for more, or to answer the agent. (make-it-so, for ${o.siteName})`,
  ].join('\n\n')
}
