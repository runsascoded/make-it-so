/**
 * Sessions by email (`specs/email-sessions.md`): the Worker's `email()` handler, which turns a member's message into
 * a session's next message (a new thread starts a session) or holds anyone else's for an admin, an admin's decision
 * on held mail, and the reply the session Durable Object sends when a turn of an email session ends.
 */
import { d1Allowlist } from '@open-athena/auth/d1'
import type { MisConfig, SiteConfig } from '../config'
import { addressed, parseEmail, screen } from '../email/inbound'
import { cloudflareMail, consoleMail, newMessageId, replyAddress, replySubject, resendMail, turnReplyText } from '../email/outbound'
import type { Outgoing, SendMail } from '../email/outbound'
import { subjectOf } from '../github'
import type { HoldDecision, ReplyDecision } from '../types'
import { can, roleFor, siteScope } from '../scopes'
import { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, MAX_UPLOAD_SIZE, UPLOADS_PER_DAY, uploadName, uploadType } from '../uploads'
import type { Attachment } from '../uploads'
import { isLoopback } from './auth'
import type { Env } from './env'
import { notifierFor, ping, quoted, sessionUrl } from './notify'
import type { Notify } from './notify'
import type { RunnerInit } from './runner'
import { saveUpload } from './files'
import { store } from './store'

const DAY_S = 86_400
/** Held threads and replies a site takes a day, before dropping more: each pings the admins, and its files take room. */
export const HELD_PER_DAY = 10

/** What handling a message does beyond the database: start the session's agent, send mail, ping admins. Tests substitute. */
export interface EmailDeps {
  run(init: RunnerInit): Promise<unknown>
  send: SendMail | null
  notify: Notify | null
}

/** How this deployment sends email replies: Cloudflare, Resend, or in local development the Worker's log. */
export function mailFor(env: Env, config: MisConfig): SendMail | null {
  if (env.EMAIL) return cloudflareMail(env.EMAIL)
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
    notify: notifierFor(env),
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
 * A message to a site's address. A new thread from a member (one who may propose on the site, with
 * their `From:` verified) starts a session, and its agent at once. Anyone else's new thread is held for an admin: a
 * session whose agent waits, with no reply to the sender, until an admin runs it or admits the sender
 * (`decideHold`). A reply continues its session (by the plus-address it was sent to, else by `In-Reply-To` /
 * `References`), if it's from the member who started it and verified; on a held thread it joins the held request.
 * An unverified reply on an open thread is held for an admin, who uses it or discards it (`decideReply`). Anything
 * else is dropped without a reply.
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
  // Anyone can write any `From:`, so unverified mail never runs the agent by itself, even a member's.
  const member = e.verified && !!scopes && can(scopes, siteId, 'propose')

  let sessionId = route.token
  if (!sessionId || !(await db.emailThread(sessionId))) sessionId = await db.sessionForMessages([...(e.inReplyTo ? [e.inReplyTo] : []), ...e.references])
  const existing = sessionId ? await db.sessionById(sessionId) : null
  const thread = existing?.site === siteId ? await db.emailThread(existing.id) : null
  const session = thread ? existing : null
  // Anyone could have sent an unverified reply on an open thread, so it waits for an admin.
  let holdReply = false
  if (session && thread) {
    // The agent acts for the member who started the session, on their budget, as on the web.
    if (session.createdBy !== e.from) return log('dropped', { site: siteId, reason: 'not-the-sessions-member' })
    if (thread.status === 'rejected') return log('dropped', { site: siteId, reason: 'rejected' })
    if (thread.status === 'open') {
      holdReply = !e.verified
      // A thread an admin ran for its sender continues for them; otherwise they must still be a member.
      if (!holdReply && !member && thread.decision !== 'thread') return log('dropped', { site: siteId, reason: 'not-a-member' })
    }
  }
  if ((holdReply || (!session && !member)) && (await db.countHeldSince(siteId, Math.floor(Date.now() / 1000) - DAY_S)) >= HELD_PER_DAY)
    return log('dropped', { site: siteId, reason: 'held-per-day' })

  const { taken, notes } = await takeAttachments(env, siteId, e.from, e.attachments)
  const text = [
    verdict.text,
    ...(notes.length
      ? [`[make-it-so couldn't take some of the attached files, so tell the member:\n${notes.map(n => `- ${n}`).join('\n')}]`]
      : []),
  ]
    .filter(Boolean)
    .join('\n\n')

  if (session && holdReply) {
    await db.holdReply({ sessionId: session.id, sender: e.from, text, attachments: taken })
    if (e.messageId) await db.addEmailMessage({ messageId: e.messageId, sessionId: session.id, direction: 'in' })
    await db.addEvent(session.proposalId, session.id, null, 'reply-held', null)
    await ping(deps.notify, heldReplyNotice(config, siteId, site, session.id, e.from, thread!.subject))
    return log('held', { site: siteId, session: session.id, reply: true, verified: false, auth: e.authResults })
  }

  if (session) {
    await db.addMessage(session.id, e.from, text, taken)
    if (e.messageId) await db.addEmailMessage({ messageId: e.messageId, sessionId: session.id, direction: 'in' })
    // Its agent hasn't started, so the message joins the held request's first turn.
    if (thread?.status === 'held') return log('held', { site: siteId, session: session.id, reply: true })
    const proposal = await db.proposalById(session.proposalId)
    if (!proposal) throw new Error(`session ${session.id} has no proposal ${session.proposalId}`)
    await deps.run({ session: session.id, site: siteId, member: e.from, proposalId: proposal.id, branch: proposal.branch })
    return log('continued', { site: siteId, session: session.id })
  }

  const limit = site.limits.proposalsPerDay
  if (member && (await db.countProposalsSince(siteId, e.from, Math.floor(Date.now() / 1000) - DAY_S)) >= limit) {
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
    viewer: { email: e.from, publisher: member && !!scopes && roleFor(scopes, siteId) === 'approve' },
    title: subjectOf(subject || text),
    prompt: subject && !text.startsWith(subject) ? `${subject}\n\n${text}`.trim() : text,
    attachments: taken,
  })
  const { session: s, proposal } = created
  await db.addEmailThread({ sessionId: s.id, member: e.from, subject: subject || subjectOf(text), held: !member, verified: e.verified })
  if (e.messageId) await db.addEmailMessage({ messageId: e.messageId, sessionId: s.id, direction: 'in' })
  if (!member) {
    const why = e.verified ? `${e.from} isn't a member of this site` : `Cloudflare couldn't verify that this email came from ${e.from}`
    await db.updateSession(s.id, { attention: 'blocked', attentionMessage: `Held for an admin: ${why}` })
    await db.addEvent(proposal.id, s.id, null, 'held', { verified: e.verified })
    await ping(deps.notify, heldNotice(config, siteId, site, s.id, e.from, e.verified, subject || subjectOf(text)))
    return log('held', { site: siteId, session: s.id, verified: e.verified, ...(e.verified ? {} : { auth: e.authResults }) })
  }
  await deps.run({ session: s.id, site: siteId, member: e.from, proposalId: proposal.id, branch: proposal.branch })
  log('started', { site: siteId, session: s.id })
}

/** The admins' ping for a held thread: who, verified or not, the subject, and where to decide. Never its text. */
function heldNotice(config: MisConfig, siteId: string, site: SiteConfig, id: string, from: string, verified: boolean, subject: string): string {
  const url = sessionUrl(config, siteId, id)
  return [
    `Email held for ${site.name}: ${verified ? `from ${quoted(from)}, who isn't a member` : `claiming to be from ${quoted(from)}, unverified`}, subject ${quoted(subject)}.`,
    url ? `Run it, admit the sender, or reject it: ${url}` : 'Run it, admit the sender, or reject it on its session page.',
  ].join(' ')
}

/** The admins' ping for a reply on an open thread held because Cloudflare couldn't verify its sender. Never its text. */
function heldReplyNotice(config: MisConfig, siteId: string, site: SiteConfig, id: string, from: string, subject: string): string {
  const url = sessionUrl(config, siteId, id)
  return `Unverified reply held on ${site.name}, claiming to be from ${quoted(from)}, on ${quoted(subject)}. ${url ? `Use it or discard it: ${url}` : 'Use it or discard it on its session page.'}`
}

export type DecideResult = { ok: true } | { ok: false; status: 400 | 404 | 409; error: string }

/**
 * An admin's decision on a held thread: run it for its sender (`thread`: their replies on it continue it), admit
 * the sender as an editor of the site and run it (`sender`; only for a verified sender), or reject it. The sender
 * hears nothing until the agent's first turn ends.
 */
export async function decideHold(
  env: Env,
  run: EmailDeps['run'],
  o: { site: string; sessionId: string; decision: HoldDecision; admin: string },
): Promise<DecideResult> {
  const db = store(env.DB)
  const [thread, session] = await Promise.all([db.emailThread(o.sessionId), db.sessionById(o.sessionId)])
  if (!thread || !session || session.site !== o.site) return { ok: false, status: 404, error: 'not found' }
  if (thread.status !== 'held') return { ok: false, status: 409, error: 'this email is not held: an admin has decided on it' }
  if (o.decision === 'sender' && !thread.verified)
    return { ok: false, status: 400, error: "the sender's address wasn't verified, so it can't be admitted; run this thread instead" }
  if (!(await db.decideHold(o.sessionId, o.decision, o.admin))) return { ok: false, status: 409, error: 'this email is not held: an admin has decided on it' }
  const proposal = await db.proposalById(session.proposalId)
  if (!proposal) throw new Error(`session ${session.id} has no proposal ${session.proposalId}`)
  if (o.decision === 'reject') {
    await db.updateSession(session.id, { lifecycle: 'archived', attention: 'ok', attentionMessage: `Rejected by ${o.admin}` })
    await db.addEvent(proposal.id, session.id, o.admin, 'rejected', null)
    log('rejected', { site: o.site, session: session.id })
    return { ok: true }
  }
  if (o.decision === 'sender') {
    const allow = d1Allowlist(env.AUTH_DB)
    const row = (await allow.list()).find(r => r.email === thread.member)
    await allow.put({
      email: thread.member,
      scopes: [...new Set([...(row?.scopes ?? []), siteScope(o.site, 'propose')])].sort(),
      source: row?.source ?? 'manual',
      note: row?.note ?? 'Admitted from an emailed request',
      addedBy: o.admin,
      updatedAt: Math.floor(Date.now() / 1000),
    })
  }
  await db.updateSession(session.id, { attention: 'ok', attentionMessage: null })
  await db.addEvent(proposal.id, session.id, o.admin, 'accepted', { decision: o.decision })
  await run({ session: session.id, site: o.site, member: thread.member, proposalId: proposal.id, branch: proposal.branch })
  log('accepted', { site: o.site, session: session.id, decision: o.decision })
  return { ok: true }
}

/**
 * An admin's decision on a held reply: use it as the session's next message, from its sender, and start the agent on
 * it; or discard it. Its sender hears nothing either way, beyond the agent's reply to a reply that's used.
 */
export async function decideReply(
  env: Env,
  run: EmailDeps['run'],
  o: { site: string; sessionId: string; replyId: string; decision: ReplyDecision; admin: string },
): Promise<DecideResult> {
  const db = store(env.DB)
  const [reply, session] = await Promise.all([db.heldReply(o.replyId), db.sessionById(o.sessionId)])
  if (!reply || !session || reply.sessionId !== session.id || session.site !== o.site) return { ok: false, status: 404, error: 'not found' }
  const decided = { ok: false, status: 409, error: 'this reply is not held: an admin has decided on it' } as const
  if (reply.status !== 'held' || !(await db.decideReply(reply.id, o.decision, o.admin))) return decided
  if (o.decision === 'discard') {
    await db.addEvent(session.proposalId, session.id, o.admin, 'reply-discarded', null)
    log('reply-discarded', { site: o.site, session: session.id })
    return { ok: true }
  }
  await db.addMessage(session.id, reply.sender, reply.text, reply.attachments)
  await db.addEvent(session.proposalId, session.id, o.admin, 'reply-used', null)
  const proposal = await db.proposalById(session.proposalId)
  if (!proposal) throw new Error(`session ${session.id} has no proposal ${session.proposalId}`)
  await run({ session: session.id, site: o.site, member: session.createdBy, proposalId: proposal.id, branch: proposal.branch })
  log('reply-used', { site: o.site, session: session.id })
  return { ok: true }
}

/** An email's files, as the member's uploads, with the web's checks; a line for each one not taken. */
async function takeAttachments(
  env: Env,
  site: string,
  member: string,
  files: { name: string; type: string; data: Uint8Array }[],
): Promise<{ taken: Attachment[]; notes: string[] }> {
  const taken: Attachment[] = []
  const notes: string[] = []
  let room = UPLOADS_PER_DAY - (await store(env.DB).countUploadsSince(site, member, Math.floor(Date.now() / 1000) - DAY_S))
  for (const [i, f] of files.entries()) {
    const name = f.name.replace(/[\r\n]+/g, ' ').slice(0, 120)
    const type = uploadType(f.data)
    if (i >= MAX_ATTACHMENTS) notes.push(`${name}: at most ${MAX_ATTACHMENTS} files are taken from one email`)
    else if (!type) notes.push(`${name}: only JPEG, PNG, WebP or GIF images and PDFs are taken`)
    else if (f.data.byteLength > MAX_UPLOAD_BYTES) notes.push(`${name}: larger than ${MAX_UPLOAD_SIZE}, the most taken`)
    else if (room <= 0) notes.push(`${name}: at most ${UPLOADS_PER_DAY} files a day are taken from each member`)
    else {
      taken.push(await saveUpload(env, { site, member, name: uploadName(f.name, type), type, data: f.data }))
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
  if (!send) throw new Error('this deployment has no way to send email (an `EMAIL` binding, or `RESEND_API_KEY`)')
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
      sessionUrl: sessionUrl(config, session.site, sessionId),
      siteName: site.name,
    }),
    replyTo: replyAddress(site, sessionId),
    messageId: newMessageId(site),
    inReplyTo: refs.at(-1) ?? null,
    references: refs,
  }
  const messageId = await send(m)
  await db.addEmailMessage({ messageId, sessionId, direction: 'out', turn })
  // So whoever reads the session sees what the member was sent.
  await db.appendBlocks(sessionId, turn, await db.nextSeq(sessionId, turn), [
    { kind: 'status', body: { text: `Emailed this turn's reply to ${thread.member}.`, status: 'done' } },
  ])
}
