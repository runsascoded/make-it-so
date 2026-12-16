/**
 * Sessions by email (`specs/email-sessions.md`): the Worker's `email()` handler, which turns a member's message into
 * a session's next message (a new thread starts a session) or holds anyone else's for an admin, an admin's decision
 * on held mail, and the reply the session Durable Object sends when a turn of an email session ends.
 */
import { d1Allowlist } from '@open-athena/auth/d1'
import type { MisConfig, SiteConfig } from '../config'
import { addressed, isRobot, parseEmail, screen } from '../email/inbound'
import type { Inbound } from '../email/inbound'
import { cloudflareMail, consoleMail, newMessageId, replyAddress, replySubject, resendMail, turnReplyText } from '../email/outbound'
import type { Outgoing, SendMail } from '../email/outbound'
import { subjectOf } from '../github'
import type { EmailThread, HoldDecision, HoldReason, ReplyDecision, Session } from '../types'
import { can, roleFor, siteScope } from '../scopes'
import { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, MAX_UPLOAD_SIZE, UPLOADS_PER_DAY, uploadName, uploadType } from '../uploads'
import type { Attachment } from '../uploads'
import { isLoopback } from './auth'
import type { Env } from './env'
import { notifierFor, ping, quoted, sessionUrl } from './notify'
import type { Notify } from './notify'
import { isOwnAddress, mayPrompt, scopesOf } from './participants'
import type { RunnerInit } from './runner'
import { saveUpload } from './files'
import { store } from './store'
import type { Store } from './store'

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
 * `References`) if its sender may prompt it (`mayPrompt`, verified); on a held thread, its starter's joins the held
 * request. Any other reply is held for an admin, who uses it or discards it (`decideReply`), and a verified sender
 * hears so (`specs/session-participants.md`). A message that runs brings its sender and everyone it copied into
 * the session. Automated mail, and mail past the day's cap on holds, is dropped without a reply.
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
  const scopes = await scopesOf(env, config, e.from)
  // Anyone can write any `From:`, so unverified mail never runs the agent by itself, even a member's.
  const member = e.verified && !!scopes && can(scopes, siteId, 'propose')

  let sessionId = route.token
  if (!sessionId || !(await db.emailThread(sessionId))) sessionId = await db.sessionForMessages([...(e.inReplyTo ? [e.inReplyTo] : []), ...e.references])
  const existing = sessionId ? await db.sessionById(sessionId) : null
  const thread = existing?.site === siteId ? await db.emailThread(existing.id) : null
  const session = thread ? existing : null
  // A reply that can't run waits for an admin, with the reason (`HoldReason`); on a held thread, so does all but its starter's.
  let hold: HoldReason | null = null
  if (session && thread) {
    if (thread.status === 'rejected') return log('dropped', { site: siteId, reason: 'rejected' })
    hold = await holdReason(config, db, session, thread, e, scopes)
  }
  if ((hold || (!session && !member)) && (await db.countHeldSince(siteId, Math.floor(Date.now() / 1000) - DAY_S)) >= HELD_PER_DAY)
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

  if (session && thread && hold) {
    await db.holdReply({ sessionId: session.id, sender: e.from, text, attachments: taken, reason: hold })
    if (e.messageId) await db.addEmailMessage({ messageId: e.messageId, sessionId: session.id, direction: 'in' })
    await db.addEvent(session.proposalId, session.id, null, 'reply-held', { reason: hold })
    await ping(deps.notify, heldReplyNotice(config, siteId, site, session.id, e.from, thread.subject, hold))
    // Not to an unverified `From:`: it could be anyone's, and the answer would land on them.
    if (hold !== 'unverified') await acknowledge(deps, db, config, site, session, thread, e, scopes)
    return log('held', { site: siteId, session: session.id, reply: true, reason: hold, verified: e.verified, ...(e.verified ? {} : { auth: e.authResults }) })
  }

  if (session) {
    await db.addMessage(session.id, e.from, text, taken)
    if (e.messageId) await db.addEmailMessage({ messageId: e.messageId, sessionId: session.id, direction: 'in' })
    // Its agent hasn't started, so the message joins the held request's first turn.
    if (thread?.status === 'held') return log('held', { site: siteId, session: session.id, reply: true })
    await joinCopied(db, config, session, e)
    const proposal = await db.proposalById(session.proposalId)
    if (!proposal) throw new Error(`session ${session.id} has no proposal ${session.proposalId}`)
    await deps.run({ session: session.id, site: siteId, member: session.createdBy, proposalId: proposal.id, branch: proposal.branch })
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
  await joinCopied(db, config, s, e)
  await deps.run({ session: s.id, site: siteId, member: e.from, proposalId: proposal.id, branch: proposal.branch })
  log('started', { site: siteId, session: s.id })
}

/**
 * Why a reply on a thread waits for an admin, or null if it runs. Its thread held, only its starter's joins the
 * request an admin will decide on. Otherwise it runs if its sender may prompt (`mayPrompt`; an admin may in any
 * thread), or started a thread an admin ran for them.
 */
async function holdReason(
  config: MisConfig,
  db: Store,
  session: Session,
  thread: EmailThread,
  e: Inbound,
  scopes: string[] | null,
): Promise<HoldReason | null> {
  const starter = session.createdBy === e.from
  if (thread.status === 'held' && starter) return null
  if (!e.verified) return 'unverified'
  if (thread.status === 'held') return 'not-a-participant'
  const people = await db.participants(session.id)
  if (mayPrompt(config, session, people, e.from, scopes)) return null
  const participant = people.some(p => p.email === e.from)
  if (participant && starter && thread.decision === 'thread') return null
  return participant ? 'not-a-prompter' : 'not-a-participant'
}

/** A message that runs brings its sender, and everyone it was to or copied, into the session; never make-it-so's own addresses. */
async function joinCopied(db: Store, config: MisConfig, session: Session, e: Inbound) {
  const people = [e.from, ...e.to, ...e.cc].filter(a => !isOwnAddress(config, a) && !isRobot(a))
  for (const email of await db.addParticipants(session.id, people, 'email', e.from))
    await db.addEvent(session.proposalId, session.id, e.from, 'participant-added', { email, via: 'email' })
}

/** One line to a verified sender whose reply waits for an admin, so it isn't lost silently. On the thread, to them only. */
async function acknowledge(
  deps: EmailDeps,
  db: Store,
  config: MisConfig,
  site: SiteConfig,
  session: Session,
  thread: EmailThread,
  e: Inbound,
  scopes: string[] | null,
) {
  if (!deps.send || !e.messageId) return
  const isMember = !!scopes && can(scopes, session.site, 'propose')
  const why = !(await db.participants(session.id)).some(p => p.email === e.from)
    ? "you aren't part of this request yet (anyone on it can add you)"
    : !isMember
      ? `you aren't a member of ${site.name}`
      : config.sessions.prompters === 'starter'
        ? 'only the member who started this request can ask for changes to it'
        : "you can't ask for changes to this request"
  const messageId = await deps.send({
    from: sender(site),
    to: e.from,
    subject: replySubject(thread.subject),
    text: `make-it-so got your message, but ${why}, so it's waiting for an admin of ${site.name} to use it or set it aside. (make-it-so, for ${site.name})`,
    replyTo: replyAddress(site, session.id),
    messageId: newMessageId(site),
    inReplyTo: e.messageId,
    references: [...e.references, e.messageId],
  })
  await db.addEmailMessage({ messageId, sessionId: session.id, direction: 'out' })
}

/** The admins' ping for a held thread: who, verified or not, the subject, and where to decide. Never its text. */
function heldNotice(config: MisConfig, siteId: string, site: SiteConfig, id: string, from: string, verified: boolean, subject: string): string {
  const url = sessionUrl(config, siteId, id)
  return [
    `Email held for ${site.name}: ${verified ? `from ${quoted(from)}, who isn't a member` : `claiming to be from ${quoted(from)}, unverified`}, subject ${quoted(subject)}.`,
    url ? `Run it, admit the sender, or reject it: ${url}` : 'Run it, admit the sender, or reject it on its session page.',
  ].join(' ')
}

/** The admins' ping for a reply held on a thread (`HoldReason`). Never its text. */
function heldReplyNotice(config: MisConfig, siteId: string, site: SiteConfig, id: string, from: string, subject: string, reason: HoldReason): string {
  const url = sessionUrl(config, siteId, id)
  const who = {
    unverified: `Unverified reply held on ${site.name}, claiming to be from ${quoted(from)}`,
    'not-a-prompter': `Reply held on ${site.name} from ${quoted(from)}, who may not prompt its session`,
    'not-a-participant': `Reply held on ${site.name} from ${quoted(from)}, who isn't part of its session`,
  }[reason]
  return `${who}, on ${quoted(subject)}. ${url ? `Use it or discard it: ${url}` : 'Use it or discard it on its session page.'}`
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
  if (reply.status !== 'held') return decided
  if (o.decision === 'use' && (await db.emailThread(session.id))?.status === 'held')
    return { ok: false, status: 409, error: 'decide on the emailed request first: its agent hasn\'t started' }
  if (!(await db.decideReply(reply.id, o.decision, o.admin))) return decided
  if (o.decision === 'discard') {
    await db.addEvent(session.proposalId, session.id, o.admin, 'reply-discarded', null)
    log('reply-discarded', { site: o.site, session: session.id })
    return { ok: true }
  }
  await db.addMessage(session.id, reply.sender, reply.text, reply.attachments)
  await db.addEvent(session.proposalId, session.id, o.admin, 'reply-used', null)
  // An admin took their message, so its sender is in the conversation now.
  for (const email of await db.addParticipants(session.id, [reply.sender], 'email', o.admin))
    await db.addEvent(session.proposalId, session.id, o.admin, 'participant-added', { email, via: 'email' })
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
 * Email the end of a turn on a session started by email, as a reply on its thread: to whoever prompted the turn,
 * copying everyone else in the session. Once per turn, so a retried step doesn't send it twice. Sessions started on
 * the web get none.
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
  const [blocks, proposal, refs, prompter, people] = await Promise.all([
    db.journal(sessionId).then(j => j.filter(b => b.turn === turn)),
    db.proposalById(session.proposalId),
    db.emailMessageIds(sessionId),
    db.turnPrompter(sessionId, turn),
    db.participants(sessionId),
  ])
  const to = prompter ?? thread.member
  const cc = people.map(p => p.email).filter(p => p !== to)
  const m: Outgoing = {
    from: sender(site),
    to,
    ...(cc.length ? { cc } : {}),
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
    { kind: 'status', body: { text: `Emailed this turn's reply to ${to}${cc.length ? `, copying ${cc.join(', ')}` : ''}.`, status: 'done' } },
  ])
}
