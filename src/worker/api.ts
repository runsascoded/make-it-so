/**
 * make-it-so's `/api/*`, for signed-in members.
 *
 * A site a member has no role on is a 404, as is a session they may not see: neither existence is disclosed.
 */
import { isEmailish } from '@open-athena/auth'
import { d1Allowlist } from '@open-athena/auth/d1'
import type { MisConfig } from '../config'
import { subjectOf } from '../github'
import { invalidScopes, isAdmin, roleFor } from '../scopes'
import type { Members, Meta, Participant, Session, SiteSummary } from '../types'
import { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, MAX_UPLOAD_SIZE, UPLOAD_TYPES, UPLOADS_PER_DAY, uploadName, uploadType } from '../uploads'
import { devSignInEnabled, mailer } from './auth'
import { decideHold, decideReply, emailDeps } from './email'
import type { Gate } from './auth'
import type { Env } from './env'
import { saveUpload, uploadBody } from './files'
import { HttpError, json, jsonBody, optString } from './http'
import { isOwnAddress, mayPrompt, mayRemove, scopesOf } from './participants'
import { MAX_PARTICIPANTS, store } from './store'
import type { Store, Viewer } from './store'

const DAY_S = 86_400
const MAX_TITLE = 200
const MAX_PROMPT = 20_000
const MAX_NOTE = 500

interface Member {
  email: string
  scopes: string[]
}

function siteSummary(config: MisConfig, id: string, member: Member): SiteSummary | null {
  const site = config.sites[id]
  const role = site ? roleFor(member.scopes, id) : null
  return site && role ? { id, name: site.name, url: site.url, role } : null
}

async function route(req: Request, env: Env, config: MisConfig, gate: Gate, url: URL): Promise<Response> {
  const path = url.pathname
  const method = req.method

  if (path === '/api/meta' && method === 'GET') {
    const meta: Meta = {
      org: config.org,
      signIn: {
        emailCodes: mailer(config, env, url) !== null,
        loginHost: config.loginHost ? { name: config.loginHost.name } : null,
        dev: devSignInEnabled(env, url),
      },
    }
    return json(meta)
  }

  const auth = await gate.authenticate(req)
  // Share-link sessions aren't members; make-it-so mints none, but a gate can carry one.
  if (!auth || auth.kind !== 'sso') return json({ error: 'sign in first' }, 401)
  const member: Member = { email: auth.email, scopes: auth.scopes }
  const db = store(env.DB)

  if (path === '/api/sites' && method === 'GET')
    return json(Object.keys(config.sites).map(id => siteSummary(config, id, member)).filter(Boolean))

  if (path === '/api/members' || path.startsWith('/api/members/')) {
    if (!isAdmin(member.scopes)) return json({ error: 'admins only' }, 403)
    return members(req, config, env, member, path.slice('/api/members'.length))
  }

  const up = path.match(/^\/api\/sites\/([^/]+)\/uploads(?:\/([^/]+))?$/)
  if (up) {
    const s = siteSummary(config, decodeURIComponent(up[1]), member)
    if (!s) return json({ error: 'not found' }, 404)
    return uploads(req, env, s, member, up[2] ? decodeURIComponent(up[2]) : null)
  }

  const m = path.match(/^\/api\/sites\/([^/]+)(\/sessions(?:\/([^/]+)(\/run|\/messages|\/hold|\/stop|\/replies\/([^/]+)|\/participants(?:\/([^/]+))?)?)?)?$/)
  const summary = m && siteSummary(config, decodeURIComponent(m[1]), member)
  if (!m || !summary) return json({ error: 'not found' }, 404)
  const site = summary.id
  const viewer: Viewer = { email: member.email, publisher: summary.role === 'approve' }

  if (!m[2] && method === 'GET') {
    const [sessions, proposals] = await Promise.all([db.listSessions(site, viewer), db.listProposals(site, viewer)])
    return json({ site: summary, sessions, proposals })
  }

  if (m[2] && !m[3] && method === 'POST') {
    const body = await jsonBody(req)
    const prompt = optString(body, 'prompt', MAX_PROMPT)
    // Untitled, a session is named by its request's first line, as its commits and PR are.
    const title = optString(body, 'title', MAX_TITLE) ?? (prompt ? subjectOf(prompt) : null)
    const proposalId = optString(body, 'proposalId', 64)
    const attachments = await db.attachable(attachmentIds(body), site, member.email)
    if (!attachments) return json({ error: NOT_ATTACHABLE }, 400)
    if (!proposalId) {
      const since = Math.floor(Date.now() / 1000) - DAY_S
      const limit = config.sites[site].limits.proposalsPerDay
      if ((await db.countProposalsSince(site, member.email, since)) >= limit)
        return json({ error: `at most ${limit} new proposals per day on this site` }, 429)
    } else if (!(await db.getProposal(proposalId, site, viewer))) {
      return json({ error: 'no such proposal' }, 404)
    }
    const created = await db.createSession({ site, viewer, title, prompt, attachments, proposalId: proposalId ?? undefined })
    return json(created, 201)
  }

  if (m[3] && m[4] === '/hold' && method === 'POST') {
    // Held email: admins run it, admit its sender, or reject it (`decideHold`).
    if (!isAdmin(member.scopes)) return json({ error: 'admins only' }, 403)
    const decision = (await jsonBody(req)).decision
    if (decision !== 'thread' && decision !== 'sender' && decision !== 'reject')
      return json({ error: 'decision must be thread, sender or reject' }, 400)
    if (!env.RUNNERS && decision !== 'reject') return json({ error: 'this deployment has no session runners' }, 503)
    const r = await decideHold(env, emailDeps(env, config).run, { site, sessionId: decodeURIComponent(m[3]), decision, admin: member.email })
    if (!r.ok) return json({ error: r.error }, r.status)
    return json({ thread: await db.emailThread(decodeURIComponent(m[3])) })
  }

  if (m[3] && m[5] && method === 'POST') {
    // A held reply: admins use it as the session's next message, or discard it (`decideReply`).
    if (!isAdmin(member.scopes)) return json({ error: 'admins only' }, 403)
    const decision = (await jsonBody(req)).decision
    if (decision !== 'use' && decision !== 'discard') return json({ error: 'decision must be use or discard' }, 400)
    if (!env.RUNNERS && decision === 'use') return json({ error: 'this deployment has no session runners' }, 503)
    const sessionId = decodeURIComponent(m[3])
    const r = await decideReply(env, emailDeps(env, config).run, { site, sessionId, replyId: decodeURIComponent(m[5]), decision, admin: member.email })
    if (!r.ok) return json({ error: r.error }, r.status)
    return json({ heldReplies: await db.heldReplies(sessionId) })
  }

  if (m[3] && m[4] === '/stop' && method === 'POST') {
    // For whoever started the session, and for admins, to halt anyone's that's going wrong.
    const turn = (await jsonBody(req)).turn
    if (!Number.isInteger(turn)) return json({ error: 'turn must be a whole number' }, 400)
    const session = await db.getSession(decodeURIComponent(m[3]), site, viewer)
    if (!session) return json({ error: 'not found' }, 404)
    if (!mayPrompt(config, session, await db.participants(session.id), member.email, member.scopes))
      return json({ error: 'only those who may prompt a session can stop it' }, 403)
    if (!env.RUNNERS) return json({ error: 'this deployment has no session runners' }, 503)
    if (!(await env.RUNNERS.get(env.RUNNERS.idFromName(session.id)).stop(turn as number, member.email)))
      return json({ error: "the agent isn't working on that turn" }, 409)
    return json({ status: 'stopping' }, 202)
  }

  if (m[3] && m[4]?.startsWith('/participants')) {
    const session = await db.getSession(decodeURIComponent(m[3]), site, viewer)
    if (!session) return json({ error: 'not found' }, 404)
    return participants(req, env, config, db, session, member, m[6] ? decodeURIComponent(m[6]).trim().toLowerCase() : null)
  }

  if (m[3] && m[4] && method === 'POST') {
    const session = await db.getSession(decodeURIComponent(m[3]), site, viewer)
    if (!session) return json({ error: 'not found' }, 404)
    // Each turn acts for whoever prompted it, on their budget (`turnPrompter`).
    if (!mayPrompt(config, session, await db.participants(session.id), member.email, member.scopes))
      return json({ error: 'you may not prompt this session' }, 403)
    // Held email waits for an admin, whoever its `From:` names.
    const thread = await db.emailThread(session.id)
    if (thread && thread.status !== 'open') return json({ error: `this emailed request is ${thread.status === 'held' ? 'held for an admin' : 'rejected'}` }, 409)
    const proposal = await db.getProposal(session.proposalId, site, viewer)
    if (!proposal) throw new Error(`session ${session.id} has no visible proposal ${session.proposalId}`)
    const runner = () => {
      if (!env.RUNNERS) return null
      return env.RUNNERS.get(env.RUNNERS.idFromName(session.id)).run({
        session: session.id,
        site,
        member: session.createdBy,
        proposalId: proposal.id,
        branch: proposal.branch,
      })
    }

    if (m[4] === '/messages') {
      const body = await jsonBody(req)
      const text = optString(body, 'text', MAX_PROMPT)
      const attachments = await db.attachable(attachmentIds(body), site, member.email)
      if (!attachments) return json({ error: NOT_ATTACHABLE }, 400)
      if (!text && !attachments.length) return json({ error: 'text is required' }, 400)
      const at = await db.addMessage(session.id, member.email, text ?? '', attachments)
      if ((await db.addParticipants(session.id, [member.email], 'web', member.email)).length)
        await db.addEvent(session.proposalId, session.id, member.email, 'participant-added', { email: member.email, via: 'web' })
      // A started session takes it up; one not yet started gets it with its first turn.
      const status = session.lifecycle === 'created' ? null : await runner()
      return json({ ...at, status }, 201)
    }

    const status = await runner()
    if (!status) return json({ error: 'this deployment has no session runners' }, 503)
    return json({ status }, 202)
  }

  if (m[3] && !m[4] && method === 'GET') {
    const session = await db.getSession(decodeURIComponent(m[3]), site, viewer)
    if (!session) return json({ error: 'not found' }, 404)
    const [proposal, journal, events, usage, email, heldReplies, people] = await Promise.all([
      // Visible whenever its session is
      db.getProposal(session.proposalId, site, viewer),
      db.journal(session.id),
      db.events(session.proposalId),
      db.sessionUsage(session.id),
      db.emailThread(session.id),
      // Their text claims to be the member's, unverified: for admins to judge, not for the session's other viewers.
      isAdmin(member.scopes) ? db.heldReplies(session.id) : [],
      peopleOf(env, config, db, session),
    ])
    const canPrompt = mayPrompt(config, session, people, member.email, member.scopes)
    return json({ site: summary, session, proposal, journal, events, usage, email, heldReplies, participants: people, canPrompt })
  }

  return json({ error: 'not found' }, 404)
}

const NOT_ATTACHABLE = 'attachments must be your own uploads to this site, each attached once'

/** A session's participants, each with whether they may prompt it. */
async function peopleOf(env: Env, config: MisConfig, db: Store, session: Session): Promise<(Participant & { canPrompt: boolean })[]> {
  const people = await db.participants(session.id)
  return Promise.all(people.map(async p => ({ ...p, canPrompt: mayPrompt(config, session, people, p.email, await scopesOf(env, config, p.email)) })))
}

/**
 * `POST …/sessions/<id>/participants` `{ email }`: someone who may prompt the session adds a person, who then sees it
 * and gets its email replies. `DELETE …/participants/<email>`: an admin removes anyone; a prompter, anyone but its
 * starter; anyone, themselves.
 */
async function participants(req: Request, env: Env, config: MisConfig, db: Store, session: Session, member: Member, email: string | null): Promise<Response> {
  const people = await db.participants(session.id)
  const prompts = mayPrompt(config, session, people, member.email, member.scopes)
  const done = async () => json({ participants: await peopleOf(env, config, db, session) })

  if (!email && req.method === 'POST') {
    if (!prompts) return json({ error: 'only those who may prompt a session can add people to it' }, 403)
    const add = optString(await jsonBody(req), 'email', 254)?.trim().toLowerCase()
    if (!add || !isEmailish(add)) return json({ error: 'email must be an email address' }, 400)
    if (isOwnAddress(config, add)) return json({ error: "that's one of make-it-so's own addresses" }, 400)
    if (people.some(p => p.email === add)) return done()
    if (people.length >= MAX_PARTICIPANTS) return json({ error: `a session can have at most ${MAX_PARTICIPANTS} people` }, 409)
    await db.addParticipants(session.id, [add], 'web', member.email)
    await db.addEvent(session.proposalId, session.id, member.email, 'participant-added', { email: add, via: 'web' })
    return done()
  }

  if (email && req.method === 'DELETE') {
    if (!people.some(p => p.email === email)) return json({ error: 'not found' }, 404)
    if (!mayRemove(session, member.email, member.scopes, prompts, email))
      return json({ error: email === session.createdBy ? 'only an admin can remove the member who started a session' : 'only those who may prompt a session can remove people from it' }, 403)
    await db.removeParticipant(session.id, email)
    await db.addEvent(session.proposalId, session.id, member.email, 'participant-removed', { email })
    return done()
  }

  return json({ error: 'not found' }, 404)
}

/** A message's `attachments`: upload ids. */
function attachmentIds(body: Record<string, unknown>): string[] {
  const v = body.attachments
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || !v.every(x => typeof x === 'string' && x.length <= 64)) throw new HttpError(400, 'attachments must be a list of upload ids')
  if (v.length > MAX_ATTACHMENTS) throw new HttpError(400, `at most ${MAX_ATTACHMENTS} attachments to a message`)
  return v as string[]
}


/**
 * `POST /api/sites/<site>/uploads`: the file is the body, its type the content type (which a cross-site form can't
 * send without a CORS preflight), its name `x-file-name` (URI-encoded). `GET …/uploads/<id>`: the file, for its
 * uploader and whoever may see the session it's attached to.
 */
async function uploads(req: Request, env: Env, site: SiteSummary, member: Member, id: string | null): Promise<Response> {
  const db = store(env.DB)
  if (!id && req.method === 'POST') {
    const wrongType = json({ error: 'only JPEG, PNG, WebP or GIF images and PDFs can be attached' }, 415)
    if (!UPLOAD_TYPES[(req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()]) return wrongType
    const tooLarge = json({ error: `files can be at most ${MAX_UPLOAD_SIZE}` }, 413)
    if (Number(req.headers.get('content-length') ?? 0) > MAX_UPLOAD_BYTES) return tooLarge
    const data = new Uint8Array(await req.arrayBuffer())
    if (data.byteLength > MAX_UPLOAD_BYTES) return tooLarge
    const type = uploadType(data)
    if (!type) return wrongType
    if ((await db.countUploadsSince(site.id, member.email, Math.floor(Date.now() / 1000) - DAY_S)) >= UPLOADS_PER_DAY)
      return json({ error: `at most ${UPLOADS_PER_DAY} uploads per day on this site` }, 429)
    let name = ''
    try {
      name = decodeURIComponent(req.headers.get('x-file-name') ?? '')
    } catch {
      // Not URI-encoded: `uploadName` falls back to "upload".
    }
    return json(await saveUpload(env, { site: site.id, member: member.email, name: uploadName(name, type), type, data }), 201)
  }
  if (id && req.method === 'GET') {
    const u = await db.uploadInfo(id, site.id)
    const viewer: Viewer = { email: member.email, publisher: site.role === 'approve' }
    const visible = u && (u.member === member.email || (u.sessionId && (await db.getSession(u.sessionId, site.id, viewer))))
    if (!u || !visible) return json({ error: 'not found' }, 404)
    return new Response(await uploadBody(env, site.id, id), {
      headers: {
        'content-type': u.type,
        'content-disposition': `inline; filename="${u.name}"`,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      },
    })
  }
  return json({ error: 'not found' }, 404)
}

/** The allowlist, with scopes checked against the configured sites. `@open-athena/auth`'s own `/allowed` isn't mounted. */
async function members(req: Request, config: MisConfig, env: Env, admin: Member, rest: string): Promise<Response> {
  const allowlist = d1Allowlist(env.AUTH_DB)

  if (rest === '' && req.method === 'GET') {
    const rows = await allowlist.list()
    const out: Members = {
      admins: config.admins,
      sites: Object.entries(config.sites).map(([id, s]) => ({ id, name: s.name })),
      members: rows
        .map(r => ({ email: r.email, scopes: r.scopes, note: r.note, addedBy: r.addedBy, updatedAt: r.updatedAt }))
        .sort((a, b) => a.email.localeCompare(b.email)),
    }
    return json(out)
  }

  const email = decodeURIComponent(rest.replace(/^\//, '')).trim().toLowerCase()
  if (!rest || !isEmailish(email)) return json({ error: 'not found' }, 404)

  if (req.method === 'PUT') {
    const body = await jsonBody(req)
    const scopes = body.scopes
    if (!Array.isArray(scopes) || !scopes.length || !scopes.every(s => typeof s === 'string'))
      return json({ error: 'scopes must be a non-empty array of strings; remove the member instead' }, 400)
    const unique = [...new Set(scopes as string[])].sort()
    const bad = invalidScopes(unique, config)
    if (bad.length) return json({ error: `unknown scopes: ${bad.join(', ')}` }, 400)
    const entry = {
      email,
      scopes: unique,
      source: 'manual',
      note: optString(body, 'note', MAX_NOTE),
      addedBy: admin.email,
      updatedAt: Math.floor(Date.now() / 1000),
    }
    await allowlist.put(entry)
    return json({ email, scopes: entry.scopes, note: entry.note, addedBy: entry.addedBy, updatedAt: entry.updatedAt })
  }

  if (req.method === 'DELETE') return json({ removed: await allowlist.remove(email) })

  return json({ error: 'not found' }, 404)
}

export async function api(req: Request, env: Env, config: MisConfig, gate: Gate): Promise<Response> {
  try {
    return await route(req, env, config, gate, new URL(req.url))
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status)
    throw e
  }
}
