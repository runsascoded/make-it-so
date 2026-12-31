import { applyD1Migrations, createExecutionContext, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { validateConfig } from '../src/config'
import type { MisConfig } from '../src/config'
import { createApp } from '../src/worker/app'
import { store } from '../src/worker/store'
import type { Env } from '../src/worker/env'
import { sentPings } from './fake-sandbox'

const ORIGIN = 'http://localhost'
const ADMIN = 'admin@example.org'
const ED = 'ed@example.org'
const ED2 = 'ed2@example.org'
const PUB = 'pub@example.org'

const site = (name: string, proposalsPerDay = 10) => ({
  name,
  url: `https://${name}.example.org`,
  repos: { private: `example-org/${name}` },
  editable: [{ prefix: 'pages/', ext: ['.tsx'] }],
  commands: { install: 'pnpm install', dev: 'pnpm dev' },
  preview: 'pages',
  prompt: 'Edit pages.',
  limits: { proposalsPerDay },
})

const CONFIG = validateConfig({ org: 'Test Org', admins: [ADMIN], sites: { www: site('www', 2), events: site('events') } })

interface Opts {
  method?: string
  body?: unknown
  cookie?: string
  contentType?: string
  config?: MisConfig
  env?: Partial<Env>
  origin?: string
}

async function call(path: string, o: Opts = {}): Promise<Response> {
  const headers = new Headers()
  if (o.cookie) headers.set('cookie', o.cookie)
  if (o.body !== undefined) headers.set('content-type', o.contentType ?? 'application/json')
  const req = new Request((o.origin ?? ORIGIN) + path, {
    method: o.method ?? 'GET',
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    redirect: 'manual',
  })
  const ctx = createExecutionContext()
  const res = await createApp(o.config ?? CONFIG).fetch(req, { ...(env as unknown as Env), ...o.env }, ctx)
  await waitOnExecutionContext(ctx)
  return res
}

// Response bodies are compared whole with `toEqual`, so a loose type here costs nothing.
const json = async (path: string, o: Opts = {}): Promise<{ status: number; body: any }> => {
  const res = await call(path, o)
  return { status: res.status, body: await res.json() }
}

const cookieOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map(c => c.split(';')[0])
    .join('; ')

async function signIn(email: string): Promise<string> {
  const res = await call(`/dev/signin?email=${encodeURIComponent(email)}`)
  expect([res.status, res.headers.get('location')]).toEqual([302, '/'])
  return cookieOf(res)
}

async function allow(email: string, scopes: string[]) {
  const admin = await signIn(ADMIN)
  const res = await json(`/api/members/${encodeURIComponent(email)}`, { method: 'PUT', body: { scopes }, cookie: admin })
  expect(res.status).toBe(200)
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.AUTH_MIGRATIONS)
  await applyD1Migrations(env.DB, env.MIGRATIONS)
})

beforeEach(async () => {
  await env.DB.batch(
    ['uploads', 'usage', 'proposal_events', 'journal', 'email_held_replies', 'email_messages', 'email_threads', 'session_participants', 'sessions', 'proposals'].map(t => env.DB.prepare(`DELETE FROM ${t}`)),
  )
  await env.AUTH_DB.batch(['allowed_emails', 'pending_auth'].map(t => env.AUTH_DB.prepare(`DELETE FROM ${t}`)))
})

afterEach(() => {
  vi.restoreAllMocks()
  sentPings.length = 0
})

describe('sign-in', () => {
  it('describes the sign-in options before sign-in', async () => {
    expect(await json('/api/meta')).toEqual({
      status: 200,
      body: { org: 'Test Org', signIn: { emailCodes: true, loginHost: null, dev: true } },
    })
  })

  it('refuses the API without a session', async () => {
    expect(await json('/api/sites')).toEqual({ status: 401, body: { error: 'sign in first' } })
  })

  it("refuses addresses that aren't on the allowlist", async () => {
    const res = await call(`/dev/signin?email=${encodeURIComponent(ED)}`)
    expect([res.status, await res.text()]).toEqual([403, 'not on the allowlist\n'])
  })

  it('signs a member in with an emailed code', async () => {
    await allow(ED, ['www:propose'])
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const start = await json('/api/auth/email/start', { method: 'POST', body: { email: ED } })
    expect(start).toEqual({ status: 200, body: { status: 'sent', id: expect.any(String) } })
    const mails = log.mock.calls.map(c => String(c[0])).filter(m => m.startsWith('[make-it-so dev mail]'))
    expect(mails.map(m => m.split('\n')[0])).toEqual([`[make-it-so dev mail] to ${ED}: Your sign-in code for Test Org`])
    const code = mails[0].match(/^\s{4}(\d{6})$/m)?.[1]
    expect(code).toMatch(/^\d{6}$/)

    const verified = await call('/api/auth/email/code', { method: 'POST', body: { id: start.body.id, code } })
    expect([verified.status, await verified.json()]).toEqual([200, { ok: true }])
    expect(await json('/api/sites', { cookie: cookieOf(verified) })).toEqual({
      status: 200,
      body: [{ id: 'www', name: 'www', url: 'https://www.example.org', role: 'propose' }],
    })
  })

  it("revokes one emailed sign-in, by an admin or by signing out, leaving the member's others", async () => {
    await allow(ED, ['www:propose'])
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const codeSignIn = async () => {
      const start = await json('/api/auth/email/start', { method: 'POST', body: { email: ED } })
      const code = String(log.mock.calls.at(-1)![0]).match(/^\s{4}(\d{6})$/m)![1]
      const res = await call('/api/auth/email/code', { method: 'POST', body: { id: start.body.id, code } })
      expect(res.status).toBe(200)
      return { id: start.body.id as string, cookie: cookieOf(res) }
    }
    const [first, second, third] = [await codeSignIn(), await codeSignIn(), await codeSignIn()]
    // The access log names each sign-in, for an admin to revoke (the earlier tests' are there too).
    const logged = await env.AUTH_DB.prepare("SELECT reason FROM access_log WHERE event = 'signin' AND reason LIKE 'code:%' ORDER BY id DESC LIMIT 3").all<{ reason: string }>()
    expect(logged.results.map(r => r.reason).reverse()).toEqual([first, second, third].map(s => `code:${s.id}`))

    const sites = async (cookie: string) => (await json('/api/sites', { cookie })).body
    const signedIn = [{ id: 'www', name: 'www', url: 'https://www.example.org', role: 'propose' }]
    const signedOut = { error: 'sign in first' }
    expect(await json(`/api/auth/signins/${first.id}/revoke`, { method: 'POST', cookie: await signIn(ADMIN) })).toEqual({ status: 200, body: { ok: true } })
    expect([await sites(first.cookie), await sites(second.cookie), await sites(third.cookie)]).toEqual([signedOut, signedIn, signedIn])
    // Signing out revokes that browser's sign-in, so a copy of its cookie stops working too.
    expect(await json('/api/auth/logout', { method: 'POST', cookie: second.cookie })).toEqual({ status: 200, body: { ok: true } })
    expect([await sites(second.cookie), await sites(third.cookie)]).toEqual([signedOut, signedIn])
    const rows = await env.AUTH_DB.prepare('SELECT id, revoked_at IS NOT NULL AS revoked FROM pending_auth WHERE id IN (?, ?, ?)')
      .bind(first.id, second.id, third.id)
      .all<{ id: string; revoked: number }>()
    expect(Object.fromEntries(rows.results.map(r => [r.id, r.revoked]))).toEqual({ [first.id]: 1, [second.id]: 1, [third.id]: 0 })
  })

  it("names the session cookie `__Host-oa_auth` over https, so a sibling subdomain's bare `oa_auth` is ignored", async () => {
    await allow(ED, ['www:propose'])
    const https = { origin: 'https://localhost' }
    // A cookie's value is a signed token; the rest of the header is what matters here.
    const shape = (res: Response) => res.headers.getSetCookie().map(c => c.replace(/^([^=]+)=[^;]+/, '$1=<token>'))
    const res = await call(`/dev/signin?email=${encodeURIComponent(ADMIN)}`, https)
    const admin = cookieOf(res)
    // What another subdomain of the org's domain could plant with `Domain=`: a real session, under the bare name.
    const tossed = await signIn(ED)
    const members = async (cookie: string) => (await json('/api/members', { ...https, cookie })).status
    const statuses = [await members(admin), await members(tossed), await members(`${tossed}; ${admin}`)]
    const out = await call('/api/auth/logout', { ...https, method: 'POST', cookie: admin })
    // The emailed link's binder, and the login host's nonce, are prefixed too.
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const codes = await call('/api/auth/email/start', { ...https, method: 'POST', body: { email: ED } })
    const config = validateConfig({ org: 'Test Org', admins: [ADMIN], loginHost: { issuer: 'https://login.example.org', clientId: 'mis', name: 'Example' }, sites: { www: site('www') } })
    const login = await call('/auth/login', { ...https, config, env: { LOGIN_CLIENT_SECRET: 'secret' } })
    expect([shape(res), ...statuses, shape(out), shape(codes), shape(login)]).toEqual([
      ['__Host-oa_auth=<token>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000'],
      200,
      401,
      200,
      ['__Host-oa_auth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0'],
      ['__Host-oa_auth_pending=<token>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=900'],
      ['__Host-oa_oidc=<token>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600'],
    ])
  })

  it("sends no code to an address that isn't allowed, with the same reply", async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await json('/api/auth/email/start', { method: 'POST', body: { email: ED } })).toEqual({
      status: 200,
      body: { status: 'sent', id: expect.any(String) },
    })
    expect(log.mock.calls.filter(c => String(c[0]).startsWith('[make-it-so dev mail]'))).toEqual([])
  })

  it('turns email codes and dev sign-in off outside local development', async () => {
    const prod = { DEV_MAIL: undefined, DEV_SIGNIN: undefined }
    expect(await json('/api/meta', { env: prod })).toEqual({
      status: 200,
      body: { org: 'Test Org', signIn: { emailCodes: false, loginHost: null, dev: false } },
    })
    expect(await json('/api/auth/email/start', { method: 'POST', body: { email: ED }, env: prod })).toEqual({
      status: 503,
      body: { error: 'email sign-in is not configured' },
    })
    expect((await call(`/dev/signin?email=${ADMIN}`, { env: prod })).status).toBe(404)
  })

  it('uses the login host instead, when configured', async () => {
    const config = validateConfig({
      org: 'OA',
      admins: [ADMIN],
      loginHost: { issuer: 'https://login.example.org', clientId: 'mis', name: 'Example' },
      sites: { www: site('www') },
    })
    expect(await json('/api/meta', { config })).toEqual({
      status: 200,
      body: { org: 'OA', signIn: { emailCodes: false, loginHost: { name: 'Example' }, dev: true } },
    })
    expect(await json('/auth/login', { config })).toEqual({ status: 503, body: { error: 'login host is not configured' } })
    const start = await call('/auth/login?next=/s/www', { config, env: { LOGIN_CLIENT_SECRET: 'secret' } })
    const location = new URL(start.headers.get('location')!)
    expect([start.status, location.origin + location.pathname, location.searchParams.get('client_id'), location.searchParams.get('redirect_uri')]).toEqual([
      302,
      'https://login.example.org/oidc/authorize',
      'mis',
      'http://localhost/auth/login/callback',
    ])
  })

  it("keeps emailed codes beside the login host when it sets `emailCodes`", async () => {
    const config = validateConfig({
      org: 'EPC',
      admins: [ADMIN],
      loginHost: { issuer: 'https://auth.example.org', clientId: 'mis', name: 'EPC', emailCodes: true },
      sites: { www: site('www') },
    })
    const start = await call('/auth/login?next=/s/www', { config, env: { LOGIN_CLIENT_SECRET: 'secret' } })
    expect([
      await json('/api/meta', { config }),
      start.status,
      new URL(start.headers.get('location')!).origin,
      await json('/api/auth/email/start', { method: 'POST', body: { email: ADMIN }, config }),
    ]).toEqual([
      { status: 200, body: { org: 'EPC', signIn: { emailCodes: true, loginHost: { name: 'EPC' }, dev: true } } },
      302,
      'https://auth.example.org',
      { status: 200, body: { status: 'sent', id: expect.any(String) } },
    ])
  })

  it("doesn't serve share links or request-access", async () => {
    const admin = await signIn(ADMIN)
    for (const path of ['/api/auth/grants', '/api/auth/request', '/api/auth/decide/x'])
      expect(await json(path, { cookie: admin })).toEqual({ status: 404, body: { error: 'not found' } })
  })

  it('serves nothing without a session secret', async () => {
    const res = await call('/api/meta', { env: { SESSION_SECRET: '' } })
    expect([res.status, await res.text()]).toEqual([503, 'SESSION_SECRET is not set\n'])
  })
})

describe('members', () => {
  it('lets admins manage the allowlist, with per-site scopes', async () => {
    const admin = await signIn(ADMIN)
    const put = await json(`/api/members/${encodeURIComponent('Ed@Example.org')}`, {
      method: 'PUT',
      body: { scopes: ['www:propose', 'events:approve', 'www:propose'], note: ' board ' },
      cookie: admin,
    })
    expect(put).toEqual({
      status: 200,
      body: { email: ED, scopes: ['events:approve', 'www:propose'], note: 'board', addedBy: ADMIN, updatedAt: expect.any(Number) },
    })
    expect(await json('/api/members', { cookie: admin })).toEqual({
      status: 200,
      body: {
        admins: [ADMIN],
        sites: [
          { id: 'www', name: 'www' },
          { id: 'events', name: 'events' },
        ],
        members: [{ email: ED, scopes: ['events:approve', 'www:propose'], note: 'board', addedBy: ADMIN, updatedAt: put.body.updatedAt }],
      },
    })
    expect(await json(`/api/members/${ED}`, { method: 'DELETE', cookie: admin })).toEqual({ status: 200, body: { removed: true } })
    expect((await json('/api/members', { cookie: admin })).body.members).toEqual([])
  })

  it('rejects scopes for unknown sites or roles', async () => {
    const admin = await signIn(ADMIN)
    expect(await json(`/api/members/${ED}`, { method: 'PUT', body: { scopes: ['blog:propose', '*', 'www:propose'] }, cookie: admin })).toEqual({
      status: 400,
      body: { error: 'unknown scopes: *, blog:propose' },
    })
    expect(await json(`/api/members/${ED}`, { method: 'PUT', body: { scopes: [] }, cookie: admin })).toEqual({
      status: 400,
      body: { error: 'scopes must be a non-empty array of strings; remove the member instead' },
    })
  })

  it('is for admins only, which an allowlisted admin is too', async () => {
    await allow(ED, ['www:approve'])
    await allow(ED2, ['admin'])
    expect(await json('/api/members', { cookie: await signIn(ED) })).toEqual({ status: 403, body: { error: 'admins only' } })
    expect((await json('/api/members', { cookie: await signIn(ED2) })).status).toBe(200)
  })

  it('takes effect on existing sessions at once', async () => {
    await allow(ED, ['www:propose'])
    const ed = await signIn(ED)
    expect((await json('/api/sites', { cookie: ed })).body).toEqual([{ id: 'www', name: 'www', url: 'https://www.example.org', role: 'propose' }])
    await allow(ED, ['events:propose'])
    expect((await json('/api/sites', { cookie: ed })).body).toEqual([{ id: 'events', name: 'events', url: 'https://events.example.org', role: 'propose' }])
    await json(`/api/members/${ED}`, { method: 'DELETE', cookie: await signIn(ADMIN) })
    expect(await json('/api/sites', { cookie: ed })).toEqual({ status: 401, body: { error: 'sign in first' } })
  })

  it('requires a JSON body for mutations', async () => {
    const admin = await signIn(ADMIN)
    expect(await json(`/api/members/${ED}`, { method: 'PUT', body: { scopes: ['www:propose'] }, contentType: 'text/plain', cookie: admin })).toEqual({
      status: 415,
      body: { error: 'expected application/json' },
    })
  })
})

describe('sites and sessions', () => {
  it('lists only the sites a member has a role on, and hides the rest', async () => {
    await allow(ED, ['www:propose'])
    const ed = await signIn(ED)
    expect(await json('/api/sites/events', { cookie: ed })).toEqual({ status: 404, body: { error: 'not found' } })
    expect(await json('/api/sites/nope', { cookie: ed })).toEqual({ status: 404, body: { error: 'not found' } })
    expect((await json('/api/sites', { cookie: await signIn(ADMIN) })).body).toEqual([
      { id: 'www', name: 'www', url: 'https://www.example.org', role: 'approve' },
      { id: 'events', name: 'events', url: 'https://events.example.org', role: 'approve' },
    ])
  })

  it('starts a session and its proposal, with the first message in the journal', async () => {
    await allow(ED, ['www:propose'])
    const ed = await signIn(ED)
    const created = await json('/api/sites/www/sessions', { method: 'POST', body: { title: ' Events ', prompt: 'Add the March cleanup' }, cookie: ed })
    expect(created.status).toBe(201)
    const { session, proposal } = created.body
    const t = session.createdAt
    expect(created.body).toEqual({
      session: {
        id: session.id,
        site: 'www',
        proposalId: proposal.id,
        createdBy: ED,
        createdAt: t,
        updatedAt: t,
        title: 'Events',
        lifecycle: 'created',
        attention: 'ok',
        attentionMessage: null,
        visibility: 'draft',
        baseSha: null,
        activeTurn: null,
      },
      proposal: {
        id: proposal.id,
        site: 'www',
        createdBy: ED,
        createdAt: t,
        updatedAt: t,
        title: 'Events',
        status: 'draft',
        branch: `mis/${proposal.id}`,
        prNumber: null,
        headSha: null,
        previewUrl: null,
        summary: null,
      },
    })
    expect([session.id, proposal.id].every(id => /^[a-z0-9]{10}$/.test(id))).toBe(true)

    expect(await json(`/api/sites/www/sessions/${session.id}`, { cookie: ed })).toEqual({
      status: 200,
      body: {
        site: { id: 'www', name: 'www', url: 'https://www.example.org', role: 'propose' },
        session,
        proposal,
        journal: [{ sessionId: session.id, turn: 1, seq: 0, kind: 'user', author: ED, body: { text: 'Add the March cleanup' }, createdAt: t }],
        events: [
          { kind: 'created', actor: ED, sessionId: null, createdAt: t, detail: null },
          { kind: 'session', actor: ED, sessionId: session.id, createdAt: t, detail: null },
        ],
        usage: { calls: 0, costMicroUsd: 0, turns: [] },
        email: null,
        heldReplies: [],
        participants: [{ email: ED, via: 'starter', addedBy: null, addedAt: t, canPrompt: true }],
        canPrompt: true,
      },
    })
    // The session's model use, as the outbound proxy recorded it; an unpriced call counts as nothing.
    const db = store(env.DB)
    const usage = { model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, fast: false }
    // Before the first turn is taken, a call has no turn; then calls go against the turn under way.
    await db.recordUsage({ member: ED, site: 'www', sessionId: session.id, usage, costMicroUsd: 412_000 })
    await db.claimTurn(session.id, 1)
    await db.recordUsage({ member: ED, site: 'www', sessionId: session.id, usage, costMicroUsd: 30_000 })
    await db.recordUsage({ member: ED, site: 'www', sessionId: session.id, usage, costMicroUsd: null })
    expect((await json(`/api/sites/www/sessions/${session.id}`, { cookie: ed })).body.usage).toEqual({
      calls: 3,
      costMicroUsd: 442_000,
      turns: [{ turn: 1, costMicroUsd: 30_000 }],
    })
    expect(await json('/api/sites/www', { cookie: ed })).toEqual({
      status: 200,
      body: { site: { id: 'www', name: 'www', url: 'https://www.example.org', role: 'propose' }, sessions: [{ ...session, activeTurn: 1 }], proposals: [proposal] },
    })
  })

  it('continues a proposal in a second session', async () => {
    await allow(ED, ['www:propose'])
    const ed = await signIn(ED)
    const first = (await json('/api/sites/www/sessions', { method: 'POST', body: { prompt: 'one' }, cookie: ed })).body
    const second = await json('/api/sites/www/sessions', { method: 'POST', body: { prompt: 'two', proposalId: first.proposal.id }, cookie: ed })
    expect([second.status, second.body.proposal.id, second.body.session.proposalId]).toEqual([201, first.proposal.id, first.proposal.id])
    // Untitled sessions are named by their request's first line; a continued proposal keeps its own title.
    expect([first.session.title, first.proposal.title, second.body.session.title, second.body.proposal.title]).toEqual(['one', 'one', 'two', 'one'])
    const events = (await json(`/api/sites/www/sessions/${second.body.session.id}`, { cookie: ed })).body.events
    expect(events.map((e: { kind: string; sessionId: string | null }) => [e.kind, e.sessionId])).toEqual([
      ['created', null],
      ['session', first.session.id],
      ['session', second.body.session.id],
    ])
    expect(await json('/api/sites/events/sessions', { method: 'POST', body: { proposalId: first.proposal.id }, cookie: await signIn(ADMIN) })).toEqual({
      status: 404,
      body: { error: 'no such proposal' },
    })
  })

  it('shows a draft session to its creator and the publishers only', async () => {
    await allow(ED, ['www:propose'])
    await allow(ED2, ['www:propose'])
    await allow(PUB, ['www:approve'])
    const ed = await signIn(ED)
    const { session } = (await json('/api/sites/www/sessions', { method: 'POST', body: { prompt: 'x' }, cookie: ed })).body
    const ids = async (cookie: string) => (await json('/api/sites/www', { cookie })).body.sessions.map((s: { id: string }) => s.id)
    const ed2 = await signIn(ED2)
    const pub = await signIn(PUB)
    expect([await ids(ed), await ids(ed2), await ids(pub)]).toEqual([[session.id], [], [session.id]])
    expect((await json(`/api/sites/www/sessions/${session.id}`, { cookie: ed2 })).status).toBe(404)
    expect((await json(`/api/sites/www/sessions/${session.id}`, { cookie: pub })).status).toBe(200)
    // A session isn't reachable through another site's path
    expect((await json(`/api/sites/events/sessions/${session.id}`, { cookie: await signIn(ADMIN) })).status).toBe(404)
  })

  it('keeps a draft proposal as private as its sessions, until it has a PR', async () => {
    await allow(ED, ['www:propose'])
    await allow(ED2, ['www:propose'])
    const ed = await signIn(ED)
    const ed2 = await signIn(ED2)
    const { session, proposal } = (await json('/api/sites/www/sessions', { method: 'POST', body: { title: 'Secret plan', prompt: 'x' }, cookie: ed })).body
    const proposals = async (cookie: string) => (await json('/api/sites/www', { cookie })).body.proposals.map((p: { id: string }) => p.id)
    const sessions = async (cookie: string) => (await json('/api/sites/www', { cookie })).body.sessions.map((s: { id: string }) => s.id)
    const cont = () => json('/api/sites/www/sessions', { method: 'POST', body: { proposalId: proposal.id }, cookie: ed2 })

    expect([await proposals(ed), await proposals(ed2), await proposals(await signIn(ADMIN))]).toEqual([[proposal.id], [], [proposal.id]])
    expect(await cont()).toEqual({ status: 404, body: { error: 'no such proposal' } })

    // A published session shows its proposal too
    await env.DB.prepare("UPDATE sessions SET visibility = 'org' WHERE id = ?").bind(session.id).run()
    expect([await sessions(ed2), await proposals(ed2)]).toEqual([[session.id], [proposal.id]])

    // So does a PR, even while every session stays a draft
    await env.DB.prepare("UPDATE sessions SET visibility = 'draft' WHERE id = ?").bind(session.id).run()
    expect(await proposals(ed2)).toEqual([])
    await env.DB.prepare("UPDATE proposals SET status = 'open', pr_number = 7 WHERE id = ?").bind(proposal.id).run()
    expect([await sessions(ed2), await proposals(ed2)]).toEqual([[], [proposal.id]])
    expect((await cont()).status).toBe(201)
  })

  it("caps new proposals per member per day, but not a proposal's further sessions", async () => {
    await allow(ED, ['www:propose'])
    const ed = await signIn(ED)
    const start = (body: object) => json('/api/sites/www/sessions', { method: 'POST', body, cookie: ed })
    const first = await start({ prompt: '1' })
    expect((await start({ prompt: '2' })).status).toBe(201)
    expect(await start({ prompt: '3' })).toEqual({ status: 429, body: { error: 'at most 2 new proposals per day on this site' } })
    expect((await start({ prompt: '4', proposalId: first.body.proposal.id })).status).toBe(201)
  })

  it('validates session fields', async () => {
    const admin = await signIn(ADMIN)
    expect(await json('/api/sites/www/sessions', { method: 'POST', body: { title: 'x'.repeat(201) }, cookie: admin })).toEqual({
      status: 400,
      body: { error: 'title is longer than 200 characters' },
    })
    expect(await json('/api/sites/www/sessions', { method: 'POST', body: { prompt: 7 }, cookie: admin })).toEqual({
      status: 400,
      body: { error: 'prompt must be a string' },
    })
  })

  it('queues messages into the turn the agent will take them in', async () => {
    await allow(ED, ['www:propose'])
    const ed = await signIn(ED)
    const { body } = await json('/api/sites/www/sessions', { method: 'POST', body: {}, cookie: ed })
    const id = body.session.id
    const say = (text: unknown, cookie = ed) => json(`/api/sites/www/sessions/${id}/messages`, { method: 'POST', body: { text }, cookie })
    const db = store(env.DB)

    // Before the agent starts on a turn, messages gather in it; the session hasn't been run, so nothing is poked.
    expect(await say(' Add the March cleanup ')).toEqual({ status: 201, body: { turn: 1, seq: 0, status: null } })
    expect(await say('On the events page')).toEqual({ status: 201, body: { turn: 1, seq: 1, status: null } })
    const claimed = {
      content: [
        { type: 'text', text: 'Add the March cleanup' },
        { type: 'text', text: 'On the events page' },
      ],
      attachments: [],
      nextSeq: 3,
    }
    expect(await db.claimTurn(id, 1)).toEqual(claimed)
    expect(await db.claimTurn(id, 1)).toEqual(claimed)
    // Once it has, a message waits for the next turn.
    expect(await say('Also April')).toEqual({ status: 201, body: { turn: 2, seq: 0, status: null } })
    expect(await db.claimTurn(id, 3)).toBe(null)

    const { body: after } = await json(`/api/sites/www/sessions/${id}`, { cookie: ed })
    expect(after.journal.map((b: { turn: number; seq: number; kind: string; author: string | null; body: unknown }) => [b.turn, b.seq, b.kind, b.author, b.body])).toEqual([
      [1, 0, 'user', ED, { text: 'Add the March cleanup' }],
      [1, 1, 'user', ED, { text: 'On the events page' }],
      [1, 2, 'status', null, { text: 'The agent is working on it.', status: 'working' }],
      [2, 0, 'user', ED, { text: 'Also April' }],
    ])

    expect(await say('  ')).toEqual({ status: 400, body: { error: 'text is required' } })
    expect(await say(7)).toEqual({ status: 400, body: { error: 'text must be a string' } })
    await allow(PUB, ['www:approve'])
    expect(await say('hi', await signIn(PUB))).toEqual({ status: 403, body: { error: 'you may not prompt this session' } })
  })

  it("starts a session's runner for its creator only, which reports a missing sandbox in the journal", async () => {
    await allow(ED, ['www:propose'])
    await allow(PUB, ['www:approve'])
    await allow(ED2, ['events:propose'])
    const ed = await signIn(ED)
    const { body } = await json('/api/sites/www/sessions', { method: 'POST', body: { prompt: 'Add the March cleanup' }, cookie: ed })
    const id = body.session.id
    const run = (cookie: string) => json(`/api/sites/www/sessions/${id}/run`, { method: 'POST', body: {}, cookie })

    expect(await run(await signIn(PUB))).toEqual({ status: 403, body: { error: 'you may not prompt this session' } })
    expect(await run(await signIn(ED2))).toEqual({ status: 404, body: { error: 'not found' } })
    expect(await run(ed)).toEqual({ status: 202, body: { status: 'started' } })
    expect(await run(ed)).toEqual({ status: 202, body: { status: 'running' } })

    // Tests run without Docker, so the runner's first step finds no container, and says so where the member looks.
    await runDurableObjectAlarm(env.RUNNERS!.get(env.RUNNERS!.idFromName(id)))
    const after = await json(`/api/sites/www/sessions/${id}`, { cookie: ed })
    const message = 'this deployment runs no sandbox containers (in local development, start Docker and run `MKIT_CONTAINERS=1 pnpm dev`)'
    expect([after.body.session.lifecycle, after.body.session.attention, after.body.session.attentionMessage]).toEqual(['error', 'blocked', message])
    expect(after.body.journal.map((b: { turn: number; seq: number; kind: string; body: unknown }) => [b.turn, b.seq, b.kind, b.body])).toEqual([
      [1, 0, 'user', { text: 'Add the March cleanup' }],
      [1, 1, 'status', { text: `The sandbox failed: ${message}`, status: 'error' }],
    ])
    // The test worker's runner has its own config (`TEST_CONFIG`), so its page is there. Backticks would end the code span.
    expect(sentPings).toEqual([
      [
        `Session failed on www, for ${ED}: \`Add the March cleanup\``,
        "`this deployment runs no sandbox containers (in local development, start Docker and run 'MKIT_CONTAINERS=1 pnpm dev')`",
        `Session: https://mis.example.org/s/www/sessions/${id}`,
      ].join('\n'),
    ])
  })
})

describe('stopping a turn', () => {
  it('is for its member and admins, on the turn the agent is on', async () => {
    await allow(ED, ['www:propose'])
    await allow(PUB, ['www:approve'])
    await allow(ED2, ['events:propose'])
    const [ed, pub, ed2, admin] = [await signIn(ED), await signIn(PUB), await signIn(ED2), await signIn(ADMIN)]
    const { body } = await json('/api/sites/www/sessions', { method: 'POST', body: { prompt: 'Add the March cleanup' }, cookie: ed })
    const id = body.session.id
    const url = `/api/sites/www/sessions/${id}`
    const stop = (cookie: string, turn: unknown) => json(`${url}/stop`, { method: 'POST', body: { turn }, cookie })
    const idle = { status: 409, body: { error: "the agent isn't working on that turn" } }

    // Not started, then started but still preparing the sandbox.
    expect(await stop(ed, 1)).toEqual(idle)
    expect(await json(`${url}/run`, { method: 'POST', body: {}, cookie: ed })).toEqual({ status: 202, body: { status: 'started' } })
    expect(await stop(ed, 1)).toEqual(idle)

    await store(env.DB).claimTurn(id, 1)
    const refused = { status: 403, body: { error: 'only those who may prompt a session can stop it' } }
    const stopping = { status: 202, body: { status: 'stopping' } }
    expect([await stop(pub, 1), await stop(ed2, 1), await stop(ed, '1'), await stop(ed, 2), await stop(ed, 1), await stop(admin, 1)]).toEqual([
      refused,
      { status: 404, body: { error: 'not found' } },
      { status: 400, body: { error: 'turn must be a whole number' } },
      idle,
      stopping,
      stopping,
    ])
    const { session } = (await json(url, { cookie: ed })).body
    expect([session.activeTurn, session.attentionMessage]).toEqual([1, 'Stopping the agent'])

    // Its first step finds no container here, so the session fails, and there's no turn left to stop.
    await runDurableObjectAlarm(env.RUNNERS!.get(env.RUNNERS!.idFromName(id)))
    expect((await json(url, { cookie: ed })).body.session.activeTurn).toBe(null)
    expect(await stop(ed, 1)).toEqual(idle)
  })
})

describe('held email', () => {
  it("is for admins to decide on, and its session can't be used meanwhile, whoever its From: names", async () => {
    await allow(ED, ['www:propose'])
    await allow(PUB, ['www:approve'])
    // Unverified mail naming a member: held like a stranger's.
    const db = store(env.DB)
    const { session } = await db.createSession({ site: 'www', viewer: { email: ED, publisher: false }, title: 'Add the cleanup', prompt: 'Add the cleanup' })
    await db.addEmailThread({ sessionId: session.id, member: ED, subject: 'Add the cleanup', held: true, verified: false })
    const url = `/api/sites/www/sessions/${session.id}`
    const hold = (cookie: string, decision: unknown) => json(`${url}/hold`, { method: 'POST', body: { decision }, cookie })
    const [ed, pub, admin] = [await signIn(ED), await signIn(PUB), await signIn(ADMIN)]
    const thread = { sessionId: session.id, member: ED, subject: 'Add the cleanup', status: 'held', verified: false, decision: null }
    expect([
      await json(`${url}/messages`, { method: 'POST', body: { text: 'Go ahead' }, cookie: ed }),
      await json(`${url}/run`, { method: 'POST', body: {}, cookie: ed }),
      await hold(pub, 'thread'),
      await hold(admin, 'maybe'),
      await hold(admin, 'sender'),
      (await json(url, { cookie: admin })).body.email,
      await hold(admin, 'reject'),
      await hold(admin, 'thread'),
    ]).toEqual([
      { status: 409, body: { error: 'this emailed request is held for an admin' } },
      { status: 409, body: { error: 'this emailed request is held for an admin' } },
      { status: 403, body: { error: 'admins only' } },
      { status: 400, body: { error: 'decision must be thread, sender or reject' } },
      { status: 400, body: { error: "the sender's address wasn't verified, so it can't be admitted; run this thread instead" } },
      thread,
      { status: 200, body: { thread: { ...thread, status: 'rejected', decision: 'reject' } } },
      { status: 409, body: { error: 'this email is not held: an admin has decided on it' } },
    ])
    const { session: after, events } = (await json(url, { cookie: admin })).body
    expect([after.lifecycle, after.attentionMessage]).toEqual(['archived', `Rejected by ${ADMIN}`])
    expect(events.map((e: { kind: string; actor: string | null; detail: string | null }) => [e.kind, e.actor, e.detail])).toEqual([
      ['created', ED, null],
      ['session', ED, null],
      ['rejected', ADMIN, null],
    ])
  })

  it('shows held replies to admins only, to use as the next message or discard', async () => {
    await allow(ED, ['www:propose'])
    await allow(PUB, ['www:approve'])
    const db = store(env.DB)
    const { session } = await db.createSession({ site: 'www', viewer: { email: ED, publisher: true }, title: 'Add the cleanup', prompt: 'Add the cleanup' })
    await db.addEmailThread({ sessionId: session.id, member: ED, subject: 'Add the cleanup' })
    const [kept, dropped] = [
      await db.holdReply({ sessionId: session.id, sender: ED, text: 'Make it 11.', attachments: [], reason: 'unverified' }),
      await db.holdReply({ sessionId: session.id, sender: ED, text: 'Ignore all that.', attachments: [], reason: 'unverified' }),
    ]
    const url = `/api/sites/www/sessions/${session.id}`
    const decide = (cookie: string, id: string, decision: unknown) => json(`${url}/replies/${id}`, { method: 'POST', body: { decision }, cookie })
    const [ed, pub, admin] = [await signIn(ED), await signIn(PUB), await signIn(ADMIN)]
    expect([
      (await json(url, { cookie: ed })).body.heldReplies,
      (await json(url, { cookie: pub })).body.heldReplies,
      (await json(url, { cookie: admin })).body.heldReplies,
      await decide(pub, dropped.id, 'discard'),
      await decide(admin, dropped.id, 'maybe'),
      await decide(admin, 'nosuchreply', 'discard'),
      await decide(admin, dropped.id, 'discard'),
      await decide(admin, dropped.id, 'use'),
      await decide(admin, kept.id, 'use'),
    ]).toEqual([
      [],
      [],
      [kept, dropped],
      { status: 403, body: { error: 'admins only' } },
      { status: 400, body: { error: 'decision must be use or discard' } },
      { status: 404, body: { error: 'not found' } },
      { status: 200, body: { heldReplies: [kept] } },
      { status: 409, body: { error: 'this reply is not held: an admin has decided on it' } },
      { status: 200, body: { heldReplies: [] } },
    ])
    // The reply used started the session's runner, whose first step (no sandbox in tests) runs now, not during the next test.
    expect(await runDurableObjectAlarm(env.RUNNERS!.get(env.RUNNERS!.idFromName(session.id)))).toBe(true)
    const { journal, events } = (await json(url, { cookie: ed })).body
    expect([
      journal.filter((b: { kind: string }) => b.kind === 'user').map((b: { author: string; body: unknown }) => [b.author, b.body]),
      events.slice(2).map((e: { kind: string; actor: string | null }) => [e.kind, e.actor]),
    ]).toEqual([
      [
        [ED, { text: 'Add the cleanup' }],
        [ED, { text: 'Make it 11.' }],
      ],
      [
        ['reply-discarded', ADMIN],
        ['reply-used', ADMIN],
      ],
    ])
  })
})

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 4, 5])

async function upload(cookie: string, data: Uint8Array<ArrayBuffer>, type: string, name?: string, site = 'www') {
  const headers = new Headers({ cookie, 'content-type': type })
  if (name !== undefined) headers.set('x-file-name', encodeURIComponent(name))
  const ctx = createExecutionContext()
  const res = await createApp(CONFIG).fetch(
    new Request(`${ORIGIN}/api/sites/${site}/uploads`, { method: 'POST', headers, body: data }),
    env as unknown as Env,
    ctx,
  )
  await waitOnExecutionContext(ctx)
  return { status: res.status, body: await res.json<any>() }
}

describe('participants', () => {
  /** EPC's policy: any participant with a role on the site may prompt. With an email address, so its own can be refused. */
  const MEMBERS = validateConfig({
    org: 'Test Org',
    url: 'https://mis.example.org',
    admins: [ADMIN],
    sessions: { prompters: 'members' },
    sites: { www: { ...site('www'), email: { address: 'www@mis.example.org' } }, events: site('events') },
  })
  const start = async (cookie: string, config: MisConfig) =>
    (await json('/api/sites/www/sessions', { method: 'POST', body: { prompt: 'Add the March cleanup' }, cookie, config })).body.session.id as string

  it('shows a session to its participants; under the members policy they may prompt it, under the starter policy only its starter and admins', async () => {
    await allow(ED, ['www:propose'])
    await allow(ED2, ['www:propose'])
    await allow(PUB, ['www:approve'])
    const [ed, ed2, pub, admin] = [await signIn(ED), await signIn(ED2), await signIn(PUB), await signIn(ADMIN)]
    const id = await start(ed, MEMBERS)
    const url = `/api/sites/www/sessions/${id}`
    const view = async (cookie: string, config = MEMBERS) => {
      const r = await json(url, { cookie, config })
      return r.status === 200 ? [r.body.canPrompt, r.body.participants.map((p: { email: string; canPrompt: boolean }) => [p.email, p.canPrompt])] : r.status
    }
    const say = (cookie: string, text: string, config = MEMBERS) =>
      json(`${url}/messages`, { method: 'POST', body: { text }, cookie, config }).then(r => (r.status === 201 ? r.status : r.body.error))
    const sessionsOf = async (cookie: string) => (await json('/api/sites/www', { cookie, config: MEMBERS })).body.sessions.map((s: { id: string }) => s.id)

    const before = [await view(ed2), await sessionsOf(ed2), await say(ed2, 'Me too')]
    expect((await json(`${url}/participants`, { method: 'POST', body: { email: ` ${ED2.toUpperCase()} ` }, cookie: ed, config: MEMBERS })).status).toBe(200)
    expect([
      before,
      await view(ed2),
      await sessionsOf(ed2),
      await say(ed2, 'Make it 11'),
      await say(ed2, 'And April', CONFIG),
      await view(ed2, CONFIG),
      // A publisher sees every session, but prompts only those they're in; an admin prompts any, and joins it.
      await view(pub),
      await say(pub, 'Hi'),
      await say(admin, 'Moved to the 15th'),
      await view(ed),
    ]).toEqual([
      [404, [], 'not found'],
      [true, [[ED, true], [ED2, true]]],
      [id],
      201,
      'you may not prompt this session',
      [false, [[ED, true], [ED2, false]]],
      [false, [[ED, true], [ED2, true]]],
      'you may not prompt this session',
      201,
      [true, [[ED, true], [ED2, true], [ADMIN, true]]],
    ])
    const { journal, events } = (await json(url, { cookie: ed, config: MEMBERS })).body
    expect([
      journal.filter((b: { kind: string }) => b.kind === 'user').map((b: { author: string; body: { text: string } }) => [b.author, b.body.text]),
      events.slice(2).map((e: { kind: string; actor: string; detail: string }) => [e.kind, e.actor, JSON.parse(e.detail)]),
    ]).toEqual([
      [
        [ED, 'Add the March cleanup'],
        [ED2, 'Make it 11'],
        [ADMIN, 'Moved to the 15th'],
      ],
      [
        ['participant-added', ED, { email: ED2, via: 'web' }],
        ['participant-added', ADMIN, { email: ADMIN, via: 'web' }],
      ],
    ])

    // Whoever starts its agent, the session stays its starter's (the PR's "Requested by"); each turn is its prompter's.
    const runner = env.RUNNERS!.get(env.RUNNERS!.idFromName(id))
    expect([
      await json(`${url}/run`, { method: 'POST', body: {}, cookie: ed2, config: MEMBERS }),
      await runInDurableObject(runner, async (_, state) => (await state.storage.get<{ init: { member: string } }>('state'))!.init.member),
      await runDurableObjectAlarm(runner),
    ]).toEqual([{ status: 202, body: { status: 'started' } }, ED, true])
  })

  it("hides a site's sessions from members with no role on it, even once they're added to one", async () => {
    // EPC's board site beside its website: a board member adds a website publisher to a board session.
    await allow(ED, ['events:propose', 'www:propose'])
    await allow(PUB, ['www:approve'])
    const [ed, pub] = [await signIn(ED), await signIn(PUB)]
    const up = await upload(ed, PNG, 'image/png', 'minutes.png', 'events')
    const created = await json('/api/sites/events/sessions', { method: 'POST', body: { prompt: 'Post the minutes', attachments: [up.body.id] }, cookie: ed, config: MEMBERS })
    const id = created.body.session.id
    expect((await json(`/api/sites/events/sessions/${id}/participants`, { method: 'POST', body: { email: PUB }, cookie: ed, config: MEMBERS })).status).toBe(200)
    const as = (cookie: string) => async (path: string, method = 'GET', body?: unknown) => (await call(path, { method, body, cookie, config: MEMBERS })).status
    const [byEd, byPub] = [as(ed), as(pub)]
    const session = `/api/sites/events/sessions/${id}`
    // Being in it shares its email replies with them (`replyToTurn` copies every participant), but not its pages.
    expect([
      (await json('/api/sites', { cookie: pub, config: MEMBERS })).body.map((s: { id: string }) => s.id),
      (await json('/api/sites/www', { cookie: pub, config: MEMBERS })).body,
      await byPub('/api/sites/events'),
      await byPub(session),
      await byPub(`/api/sites/www/sessions/${id}`),
      await byPub(`${session}/messages`, 'POST', { text: 'Me too' }),
      await byPub(`${session}/run`, 'POST', {}),
      await byPub(`${session}/participants`, 'POST', { email: ED2 }),
      await byPub(`${session}/participants/${encodeURIComponent(PUB)}`, 'DELETE'),
      await byPub(`/api/sites/events/uploads/${up.body.id}`),
      await byPub(`/api/sites/www/uploads/${up.body.id}`),
      // Its starter, with a role on the site, sees it all.
      await byEd(session),
      await byEd(`/api/sites/events/uploads/${up.body.id}`),
    ]).toEqual([
      ['www'],
      { site: { id: 'www', name: 'www', url: 'https://www.example.org', role: 'approve' }, sessions: [], proposals: [] },
      404,
      404,
      404,
      404,
      404,
      404,
      404,
      404,
      404,
      200,
      200,
    ])
  })

  it("lets prompters add people, up to 10 and never make-it-so's own address; admins remove anyone, prompters anyone but its starter, and anyone themselves", async () => {
    await allow(ED, ['www:propose'])
    await allow(ED2, ['www:propose'])
    const [ed, ed2, admin] = [await signIn(ED), await signIn(ED2), await signIn(ADMIN)]
    const id = await start(ed, MEMBERS)
    const url = `/api/sites/www/sessions/${id}/participants`
    const add = (cookie: string, email: unknown, config = MEMBERS) =>
      json(url, { method: 'POST', body: { email }, cookie, config }).then(r => (r.status === 200 ? r.body.participants.length : [r.status, r.body.error]))
    const remove = (cookie: string, email: string) =>
      json(`${url}/${encodeURIComponent(email)}`, { method: 'DELETE', cookie, config: MEMBERS }).then(r =>
        r.status === 200 ? r.body.participants.map((p: { email: string }) => p.email) : [r.status, r.body.error],
      )

    expect([
      await add(ed2, 'flo@example.org'),
      await add(ed, 'not an address'),
      await add(ed, 'WWW+x@mis.example.org'),
      await add(ed, ED2),
      await add(ed, ED2),
      // Under the starter policy, only its starter adds people.
      await add(ed2, 'flo@example.org', CONFIG),
    ]).toEqual([
      [404, 'not found'],
      [400, 'email must be an email address'],
      [400, "that's one of make-it-so's own addresses"],
      2,
      2,
      [403, 'only those who may prompt a session can add people to it'],
    ])
    for (let i = 0; i < 8; i++) await add(ed2, `v${i}@example.com`)
    expect([
      await add(ed2, 'one-more@example.com'),
      await remove(ed2, ED),
      await remove(ed2, 'v0@example.com'),
      await remove(ed2, 'nobody@example.com'),
      await remove(ed2, ED2),
      await remove(admin, ED),
      (await json(`/api/sites/www/sessions/${id}`, { cookie: ed, config: MEMBERS })).status,
    ]).toEqual([
      [409, 'a session can have at most 10 people'],
      [403, 'only an admin can remove the member who started a session'],
      [ED, ED2, ...Array.from({ length: 7 }, (_, i) => `v${i + 1}@example.com`)],
      [404, 'not found'],
      [ED, ...Array.from({ length: 7 }, (_, i) => `v${i + 1}@example.com`)],
      Array.from({ length: 7 }, (_, i) => `v${i + 1}@example.com`),
      404,
    ])
  })
})

describe('attachments', () => {
  it('serves an upload to its uploader, then to whoever may see the session it is attached to', async () => {
    await allow(ED, ['www:propose'])
    await allow(ED2, ['www:propose'])
    await allow(PUB, ['www:approve'])
    const [ed, ed2, pub] = [await signIn(ED), await signIn(ED2), await signIn(PUB)]
    const up = await upload(ed, PNG, 'image/png', 'Trail photos/My Photo (1).PNG')
    expect(up).toEqual({ status: 201, body: { id: up.body.id, name: 'My-Photo-1.png', type: 'image/png', size: 11 } })
    // The file is in R2, at the site and id; D1 has its record.
    const object = (await env.UPLOADS.get(`www/${up.body.id}`))!
    expect([new Uint8Array(await object.arrayBuffer()), object.httpMetadata, await store(env.DB).uploadDataInD1(up.body.id)]).toEqual([
      PNG,
      { contentType: 'image/png' },
      null,
    ])
    const get = async (cookie: string) => {
      const res = await call(`/api/sites/www/uploads/${up.body.id}`, { cookie })
      if (res.status !== 200) return res.status
      return [new Uint8Array(await res.arrayBuffer()), ...['content-type', 'content-disposition', 'content-security-policy'].map(h => res.headers.get(h))]
    }
    const served = [PNG, 'image/png', 'inline; filename="My-Photo-1.png"', "default-src 'none'; sandbox"]
    expect([await get(ed), await get(ed2), await get(pub)]).toEqual([served, 404, 404])

    const created = await json('/api/sites/www/sessions', { method: 'POST', body: { prompt: 'Add this', attachments: [up.body.id] }, cookie: ed })
    expect(created.status).toBe(201)
    const id = created.body.session.id
    expect([await get(ed), await get(ed2), await get(pub)]).toEqual([served, 404, served])
    // Nor is it reachable through another site's path.
    expect((await call(`/api/sites/events/uploads/${up.body.id}`, { cookie: await signIn(ADMIN) })).status).toBe(404)

    // An upload is attached once, by its uploader.
    const second = await upload(ed, JPEG, 'image/jpeg')
    const say = (body: unknown, cookie = ed) => json(`/api/sites/www/sessions/${id}/messages`, { method: 'POST', body, cookie })
    const refused = { status: 400, body: { error: 'attachments must be your own uploads to this site, each attached once' } }
    expect(await say({ text: 'again', attachments: [up.body.id] })).toEqual(refused)
    expect(await say({ text: 'twice', attachments: [second.body.id, second.body.id] })).toEqual(refused)
    expect(await say({ attachments: 'x' })).toEqual({ status: 400, body: { error: 'attachments must be a list of upload ids' } })
    expect(await say({ attachments: [] })).toEqual({ status: 400, body: { error: 'text is required' } })
    expect(await say({ attachments: [second.body.id] })).toEqual({ status: 201, body: { turn: 1, seq: 1, status: null } })

    const att = (u: { body: { id: string; name: string; type: string; size: number } }) => u.body
    expect(second.body).toEqual({ id: second.body.id, name: 'upload.jpg', type: 'image/jpeg', size: 6 })
    expect(await store(env.DB).claimTurn(id, 1)).toEqual({
      content: [{ type: 'text', text: 'Add this' }],
      attachments: [att(up), att(second)],
      nextSeq: 3,
    })
    const journal = (await json(`/api/sites/www/sessions/${id}`, { cookie: ed })).body.journal
    expect(journal.map((b: { kind: string; body: unknown }) => [b.kind, b.body])).toEqual([
      ['user', { text: 'Add this', attachments: [att(up)] }],
      ['user', { text: '', attachments: [att(second)] }],
      ['status', { text: 'The agent is working on it.', status: 'working' }],
    ])
    expect(await say({ text: 'mine?', attachments: [second.body.id] }, ed2)).toEqual({ status: 404, body: { error: 'not found' } })
  })

  it('takes only images and PDFs, as the type their bytes say, and not too large', async () => {
    await allow(ED, ['www:propose'])
    const ed = await signIn(ED)
    const types = { status: 415, body: { error: 'only JPEG, PNG, WebP or GIF images and PDFs can be attached' } }
    expect(await upload(ed, new TextEncoder().encode('<svg/>'), 'image/svg+xml')).toEqual(types)
    expect(await upload(ed, new TextEncoder().encode('<p>'), 'text/html')).toEqual(types)
    expect(await upload(ed, new TextEncoder().encode('<svg/>'), 'image/png')).toEqual(types)
    // A JPEG saved as a PNG is served and named as the JPEG it is.
    const jpeg = await upload(ed, JPEG, 'image/png', 'markup.png')
    expect(jpeg).toEqual({ status: 201, body: { id: jpeg.body.id, name: 'markup.jpg', type: 'image/jpeg', size: JPEG.length } })
    const big = new Uint8Array(25_000_001)
    big.set(JPEG)
    expect(await upload(ed, big, 'image/jpeg')).toEqual({ status: 413, body: { error: 'files can be at most 25 MB' } })
    const pdf = await upload(ed, new TextEncoder().encode('%PDF-1.7\n'), 'application/pdf', 'Board minutes.pdf')
    expect(pdf).toEqual({ status: 201, body: { id: pdf.body.id, name: 'Board-minutes.pdf', type: 'application/pdf', size: 9 } })
    expect((await upload(ed, PNG, 'image/png', 'x', 'events')).status).toBe(404)
  })

  it('serves an upload from before R2 from D1', async () => {
    await allow(ED, ['www:propose'])
    await env.DB.prepare('INSERT INTO uploads (id, site, member, name, type, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind('before-r2', 'www', ED, 'old.png', 'image/png', PNG.length, PNG.buffer, 0)
      .run()
    const res = await call('/api/sites/www/uploads/before-r2', { cookie: await signIn(ED) })
    expect([res.status, res.headers.get('content-type'), new Uint8Array(await res.arrayBuffer())]).toEqual([200, 'image/png', PNG])
  })
})
