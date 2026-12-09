/**
 * Sessions by email (`specs/email-sessions.md`): the Worker's `email()` handler, which turns a member's message into
 * a session's next message (a new thread starts a session), and the reply the session Durable Object sends when a
 * turn of an email session ends.
 */
import { d1Allowlist } from '@open-athena/auth/d1'
import type { MisConfig, SiteConfig } from '../config'
import { addressed, parseEmail, screen } from '../email/inbound'
import { consoleMail, newMessageId, replyAddress, replySubject, resendMail, turnReplyText } from '../email/outbound'
import type { Outgoing, SendMail } from '../email/outbound'
import { subjectOf } from '../github'
import { can, roleFor } from '../scopes'
import { hasType, MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, UPLOAD_TYPES, UPLOADS_PER_DAY, uploadName } from '../uploads'
import type { Attachment } from '../uploads'
import { isLoopback } from './auth'
import type { Env } from './env'
import type { RunnerInit } from './runner'
import { store } from './store'

const DAY_S = 86_400

/** What handling a message does beyond the database: start the session's agent, and send mail. Tests substitute. */
export interface EmailDeps {
  run(init: RunnerInit): Promise<unknown>
  send: SendMail | null
}

/** How this deployment sends email replies: Resend, or in local development the Worker's log. */
export function mailFor(env: Env, config: MisConfig): SendMail | null {
  if (env.RESEND_API_KEY) return resendMail(env.RESEND_API_KEY)
  if (env.DEV_MAIL === 'console' && (!config.url || isLoopback(new URL(config.url)))) return consoleMail
  return null
}

export function emailDeps(env: Env, config: MisConfig): EmailDeps {
  return {
    run: init => {
      if (!env.RUNNERS) throw new Error('this deployment has no session runners')
      return env.RUNNERS.get(env.RUNNERS.idFromName(init.session)).run(init)
    },
    send: mailFor(env, config),
  }
}

/** One line per message, for the Worker's logs: what happened to it, without its content. */
const log = (outcome: string, detail: Record<string, unknown> = {}) => console.log(JSON.stringify({ email: outcome, ...detail }))

const sender = (site: SiteConfig) => `"${site.name.replace(/["\\]/g, '')}" <${site.email!.address}>`
const cleanSubject = (s: string) => s.replace(/^\s*((re|fwd?|aw|sv)\s*:\s*)+/i, '').trim()

export interface IncomingMail {
  /** The envelope recipient: which address, and plus-address, it was sent to. */
  to: string
  raw: ReadableStream<Uint8Array> | Uint8Array
}

/**
 * A message to a site's address. It counts only if Cloudflare found DMARC passing for its `From:`, and that address
 * may propose on the site; anything else is dropped without a reply. A reply continues its session (by the
 * plus-address it was sent to, else by `In-Reply-To` / `References`), if it's from the member who started it; any
 * other message starts a session, and its agent at once.
 */
export async function handleEmail(mail: IncomingMail, env: Env, config: MisConfig, deps: EmailDeps): Promise<void> {
  const route = Object.entries(config.sites).flatMap(([id, site]) => {
    const a = site.email && addressed(mail.to, site.email.address)
    return a ? [{ id, site, token: a.token }] : []
  })[0]
  if (!route) return log('no-site')
  const { id: siteId, site } = route
  const raw = mail.raw instanceof Uint8Array ? mail.raw : new Uint8Array(await new Response(mail.raw).arrayBuffer())
  const e = await parseEmail(raw)
  const own = Object.values(config.sites).flatMap(s => (s.email ? [s.email.address] : []))
  const verdict = screen(e, own)
  if (!verdict.ok) return log('dropped', { site: siteId, reason: verdict.reason })
  const db = store(env.DB)
  if (e.messageId && (await db.hasEmailMessage(e.messageId))) return log('duplicate', { site: siteId })
  const scopes = config.admins.includes(e.from) ? ['*'] : await d1Allowlist(env.AUTH_DB).lookup(e.from)
  if (!scopes || !can(scopes, siteId, 'propose')) return log('dropped', { site: siteId, reason: 'not-a-member' })

  let sessionId = route.token
  if (!sessionId || !(await db.emailThread(sessionId))) sessionId = await db.sessionForMessages([...(e.inReplyTo ? [e.inReplyTo] : []), ...e.references])
  const existing = sessionId ? await db.sessionById(sessionId) : null
  const session = existing?.site === siteId && (await db.emailThread(existing.id)) ? existing : null
  // The agent acts for the member who started the session, on their budget, as on the web.
  if (session && session.createdBy !== e.from) return log('dropped', { site: siteId, reason: 'not-the-sessions-member' })

  const { taken, notes } = await takeAttachments(db, siteId, e.from, e.attachments)
  const text = [
    verdict.text,
    ...(notes.length
      ? [`[make-it-so couldn't take some of the attached files, so tell the member:\n${notes.map(n => `- ${n}`).join('\n')}]`]
      : []),
  ]
    .filter(Boolean)
    .join('\n\n')

  if (session) {
    await db.addMessage(session.id, e.from, text, taken)
    if (e.messageId) await db.addEmailMessage({ messageId: e.messageId, sessionId: session.id, direction: 'in' })
    const proposal = await db.proposalById(session.proposalId)
    if (!proposal) throw new Error(`session ${session.id} has no proposal ${session.proposalId}`)
    await deps.run({ session: session.id, site: siteId, member: e.from, proposalId: proposal.id, branch: proposal.branch })
    return log('continued', { site: siteId, session: session.id })
  }

  const limit = site.limits.proposalsPerDay
  if ((await db.countProposalsSince(siteId, e.from, Math.floor(Date.now() / 1000) - DAY_S)) >= limit) {
    if (deps.send && e.messageId)
      await deps.send({
        from: sender(site),
        to: e.from,
        subject: replySubject(e.subject || 'Your request'),
        text: `make-it-so takes at most ${limit} new requests a day from each member on ${site.name}, so it didn't start on this one. Send it again tomorrow, or reply on the thread of an earlier request to add to it.`,
        replyTo: site.email!.address,
        messageId: newMessageId(site),
        inReplyTo: e.messageId,
        references: [...e.references, e.messageId],
      })
    return log('dropped', { site: siteId, reason: 'proposals-per-day' })
  }
  const subject = cleanSubject(e.subject)
  const created = await db.createSession({
    site: siteId,
    viewer: { email: e.from, publisher: roleFor(scopes, siteId) === 'approve' },
    title: subjectOf(subject || text),
    prompt: subject && !text.startsWith(subject) ? `${subject}\n\n${text}`.trim() : text,
    attachments: taken,
  })
  const { session: s, proposal } = created
  await db.addEmailThread({ sessionId: s.id, member: e.from, subject: subject || subjectOf(text) })
  if (e.messageId) await db.addEmailMessage({ messageId: e.messageId, sessionId: s.id, direction: 'in' })
  await deps.run({ session: s.id, site: siteId, member: e.from, proposalId: proposal.id, branch: proposal.branch })
  log('started', { site: siteId, session: s.id })
}

/** An email's files, as the member's uploads, with the web's checks; a line for each one not taken. */
async function takeAttachments(
  db: ReturnType<typeof store>,
  site: string,
  member: string,
  files: { name: string; type: string; data: Uint8Array }[],
): Promise<{ taken: Attachment[]; notes: string[] }> {
  const taken: Attachment[] = []
  const notes: string[] = []
  let room = UPLOADS_PER_DAY - (await db.countUploadsSince(site, member, Math.floor(Date.now() / 1000) - DAY_S))
  for (const [i, f] of files.entries()) {
    const name = f.name.replace(/[\r\n]+/g, ' ').slice(0, 120)
    if (i >= MAX_ATTACHMENTS) notes.push(`${name}: at most ${MAX_ATTACHMENTS} files are taken from one email`)
    else if (!UPLOAD_TYPES[f.type] || !hasType(f.data, f.type)) notes.push(`${name}: only JPEG, PNG, WebP or GIF images and PDFs are taken`)
    else if (f.data.byteLength > MAX_UPLOAD_BYTES) notes.push(`${name}: larger than ${(MAX_UPLOAD_BYTES / 1e6).toFixed(1)} MB, the most taken for now`)
    else if (room <= 0) notes.push(`${name}: at most ${UPLOADS_PER_DAY} files a day are taken from each member`)
    else {
      taken.push(await db.addUpload({ site, member, name: uploadName(f.name, f.type), type: f.type, data: f.data }))
      room -= 1
    }
  }
  return { taken, notes }
}

/**
 * Email the end of a turn to the member who started the session by email, as a reply on its thread: once per turn,
 * so a retried step doesn't send it twice. Sessions started on the web get none.
 */
export async function replyToTurn(env: Env, config: MisConfig, sessionId: string, turn: number, send: SendMail | null): Promise<void> {
  const db = store(env.DB)
  const thread = await db.emailThread(sessionId)
  if (!thread) return
  const session = await db.sessionById(sessionId)
  const site = session && config.sites[session.site]
  if (!session || !site?.email) return
  if (!send) throw new Error('this deployment has no way to send email (`RESEND_API_KEY`)')
  if (await db.emailReplied(sessionId, turn)) return
  const [blocks, proposal, refs] = await Promise.all([
    db.journal(sessionId).then(j => j.filter(b => b.turn === turn)),
    db.proposalById(session.proposalId),
    db.emailMessageIds(sessionId),
  ])
  const m: Outgoing = {
    from: sender(site),
    to: thread.member,
    subject: replySubject(thread.subject),
    text: turnReplyText({
      blocks,
      previewUrl: proposal?.previewUrl ?? null,
      sessionUrl: config.url ? `${config.url}/s/${session.site}/sessions/${sessionId}` : null,
      siteName: site.name,
    }),
    replyTo: replyAddress(site, sessionId),
    messageId: newMessageId(site),
    inReplyTo: refs.at(-1) ?? null,
    references: refs,
  }
  await send(m)
  await db.addEmailMessage({ messageId: m.messageId, sessionId, direction: 'out', turn })
}
