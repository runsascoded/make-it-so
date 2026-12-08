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
import type { Members, Meta, SiteSummary } from '../types'
import { devSignInEnabled, mailer } from './auth'
import type { Gate } from './auth'
import type { Env } from './env'
import { HttpError, json, jsonBody, optString } from './http'
import { store } from './store'
import type { Viewer } from './store'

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

  const m = path.match(/^\/api\/sites\/([^/]+)(\/sessions(?:\/([^/]+)(\/run|\/messages)?)?)?$/)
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
    if (!proposalId) {
      const since = Math.floor(Date.now() / 1000) - DAY_S
      const limit = config.sites[site].limits.proposalsPerDay
      if ((await db.countProposalsSince(site, member.email, since)) >= limit)
        return json({ error: `at most ${limit} new proposals per day on this site` }, 429)
    } else if (!(await db.getProposal(proposalId, site, viewer))) {
      return json({ error: 'no such proposal' }, 404)
    }
    const created = await db.createSession({ site, viewer, title, prompt, proposalId: proposalId ?? undefined })
    return json(created, 201)
  }

  if (m[3] && m[4] && method === 'POST') {
    const session = await db.getSession(decodeURIComponent(m[3]), site, viewer)
    if (!session) return json({ error: 'not found' }, 404)
    // A session's agent acts for the member who started it, on their budget.
    if (session.createdBy !== member.email) return json({ error: 'only the member who started a session can use it' }, 403)
    const proposal = await db.getProposal(session.proposalId, site, viewer)
    if (!proposal) throw new Error(`session ${session.id} has no visible proposal ${session.proposalId}`)
    const runner = () => {
      if (!env.RUNNERS) return null
      return env.RUNNERS.get(env.RUNNERS.idFromName(session.id)).run({
        session: session.id,
        site,
        member: member.email,
        proposalId: proposal.id,
        branch: proposal.branch,
      })
    }

    if (m[4] === '/messages') {
      const text = optString(await jsonBody(req), 'text', MAX_PROMPT)
      if (!text) return json({ error: 'text is required' }, 400)
      const at = await db.addMessage(session.id, member.email, text)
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
    const [proposal, journal, events] = await Promise.all([
      // Visible whenever its session is
      db.getProposal(session.proposalId, site, viewer),
      db.journal(session.id),
      db.events(session.proposalId),
    ])
    return json({ site: summary, session, proposal, journal, events })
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
