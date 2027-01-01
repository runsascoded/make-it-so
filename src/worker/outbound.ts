/**
 * The sandbox's only way out (see the spec's Runner section). The session's container starts with
 * `enableInternet: false` and an intercept per allowed host, each bound to a target here by the TLS server name the
 * container connected to (`OutboundProps.target`). The request's own URL and Host header are the container's to
 * write, so only its path and query are used, against the target's fixed upstream. Credentials are added here and
 * never enter the container.
 *
 * - `model`: the Messages API, metered per member and site, through the org's AI Gateway when one is configured.
 * - `git`: read-only fetches of the site's own repos from GitHub.
 * - `npm`: the public registry, read-only, for `pnpm install`.
 * - `tarball`: GitHub's tarballs of public repos at a full commit SHA, which lockfiles pin `github:` dependencies to
 *   (EPC's `use-prms`). Immutable and credential-free, so nothing the sandbox can change or exfiltrate through.
 * - `read`: one of the org's own websites (the config's `readable`), read-only and without cookies either way. Each
 *   read is noted in the session's journal.
 * - `deny`: everything else, with a message the agent can act on.
 */
import type { MisConfig, SiteConfig } from '../config'
import type { OutboundTarget } from '../egress'
import { costMicroUsd, knownModel, usageFromMessage, usageFromStream } from '../usage'
import type { Env } from './env'
import { store } from './store'

export { INTERCEPTS } from '../egress'
export type { OutboundTarget } from '../egress'

/** Bound per intercept by the session Durable Object when it starts the container. Usage finds its turn in the journal. */
export interface OutboundProps {
  target: OutboundTarget
  site: string
  session: string
  member: string
  /** A `read` intercept's host, one of the config's `readable`. */
  host?: string
}

export interface OutboundDeps {
  env: Env
  config: MisConfig
  props: OutboundProps
  /** The network; a fake in tests. */
  upstream: (req: Request) => Promise<Response>
  waitUntil: (p: Promise<unknown>) => void
  /** Add a line to the session's journal, through its Durable Object, which numbers the blocks (`Runner.noteRead`). */
  noteRead: (text: string) => Promise<void>
}

const ANTHROPIC = 'https://api.anthropic.com'
const GITHUB = 'https://github.com'
const NPM = 'https://registry.npmjs.org'
const CODELOAD = 'https://codeload.github.com'
const DAY_S = 86_400

const MESSAGES = '/v1/messages'
const COUNT_TOKENS = '/v1/messages/count_tokens'
const MODEL_HEADERS = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta', 'user-agent']
const GIT_HEADERS = ['content-type', 'content-encoding', 'accept', 'git-protocol', 'user-agent']
const NPM_HEADERS = ['accept', 'user-agent', 'if-none-match', 'if-modified-since']
const READ_HEADERS = ['accept', 'accept-language', 'user-agent', 'if-none-match', 'if-modified-since']
/** Response headers a read doesn't pass on: cookies, and framing that no longer fits the body as read here. */
const READ_DROPPED = ['set-cookie', 'content-encoding', 'content-length', 'transfer-encoding']
/** A read's limits. */
export const READ_MAX_BYTES = 10_000_000
export const READ_MS = 30_000
/**
 * Cloudflare's own endpoints on a zone; image transformations among them can fetch other URLs. Matched decoded, as
 * Cloudflare's edge normalizes `%63dn-cgi` to `cdn-cgi`.
 */
const CDN_CGI = /^\/+cdn-cgi\//i
const URL_MAX = 200
/** Statuses a `Response` can't have a body with. */
const NULL_BODY = [101, 204, 205, 304]

/** `owner/repo`, then a tarball at a full commit SHA: what pnpm's lockfile records for a `github:` dependency. */
const TARBALL_PATH = /^\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/(?:legacy\.)?tar\.gz\/[0-9a-f]{40}$/

/** `owner/repo` with an optional `.git`, then a smart-HTTP fetch endpoint. Pushes (`git-receive-pack`) never match. */
const GIT_PATH = /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/(info\/refs|git-upload-pack)$/

const now = () => Math.floor(Date.now() / 1000)

function pick(from: Headers, names: string[]): Headers {
  const out = new Headers()
  for (const name of names) {
    const v = from.get(name)
    if (v !== null) out.set(name, v)
  }
  return out
}

/** An error in the Messages API's own shape, so the harness reports it as the model call's failure. */
function apiError(status: number, type: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ type: 'error', error: { type, message: `make-it-so: ${message}` } }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

const refuse = (message: string) =>
  new Response(`make-it-so: ${message}\n`, { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } })

function siteOf(d: OutboundDeps): SiteConfig {
  const site = d.config.sites[d.props.site]
  if (!site) throw new Error(`outbound intercept bound to unknown site ${JSON.stringify(d.props.site)}`)
  return site
}

/** `OutboundDeps.noteRead` for a session: its Durable Object's. */
export function noteToRunner(env: Env, session: string): (text: string) => Promise<void> {
  return async text => {
    if (!env.RUNNERS) throw new Error(`no session runners to note a read in session ${session} to`)
    await env.RUNNERS.get(env.RUNNERS.idFromName(session)).noteRead(text)
  }
}

function decoded(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    // Malformed escapes: nothing to decode them to.
    return path
  }
}

const clip = (s: string) => (s.length > URL_MAX ? `${s.slice(0, URL_MAX - 1)}…` : s)
const size = (n: number) => (n < 1e3 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1e3)} KB` : `${(n / 1e6).toFixed(1)} MB`)

/** The body, up to `max` bytes; null past that, having stopped reading. */
async function readUpTo(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

/**
 * A GET or HEAD of one of the org's own sites, at the intercept's host whatever the container named, without the
 * container's cookies or credentials, and without passing the site's cookies back. Redirects come back to the
 * container unfollowed, so the next request goes through the intercepts again: a redirect to another host is denied.
 */
async function read(req: Request, url: URL, d: OutboundDeps): Promise<Response> {
  const host = d.props.host
  if (!host) throw new Error('read intercept bound without a host')
  const shown = `${req.method} ${clip(`https://${host}${url.pathname}${url.search}`)}`
  const note = (outcome: string) => d.waitUntil(d.noteRead(`${shown}: ${outcome}`))
  const refusal = (why: string, message: string) => {
    note(`refused, ${why}`)
    return refuse(message)
  }
  if (!d.config.readable.includes(host)) return refusal('no longer readable', `${host} is no longer one of the sites the sandbox can read`)
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return refusal('read-only', `the sandbox can only read ${host} (GET and HEAD), not ${req.method} to it`)
  if (CDN_CGI.test(decoded(url.pathname))) return refusal('a Cloudflare endpoint', `the sandbox can't use ${host}'s /cdn-cgi/ endpoints; read the page or image itself`)

  let res: Response
  let body: Uint8Array<ArrayBuffer> | null
  try {
    res = await d.upstream(
      new Request(`https://${host}${url.pathname}${url.search}`, {
        method: req.method,
        headers: pick(req.headers, READ_HEADERS),
        redirect: 'manual',
        signal: AbortSignal.timeout(READ_MS),
      }),
    )
    body = res.body && req.method === 'GET' ? await readUpTo(res.body, READ_MAX_BYTES) : new Uint8Array()
  } catch (e) {
    const timedOut = (e as { name?: unknown } | null)?.name === 'TimeoutError'
    const why = timedOut ? `no answer in ${READ_MS / 1000} s` : `failed: ${e instanceof Error ? e.message : String(e)}`
    note(why)
    return new Response(`make-it-so: reading ${host} ${why}\n`, { status: timedOut ? 504 : 502, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }
  if (!body) return refusal(`over ${size(READ_MAX_BYTES)}`, `that is over ${size(READ_MAX_BYTES)}, more than the sandbox reads from ${host}`)
  const headers = new Headers(res.headers)
  for (const h of READ_DROPPED) headers.delete(h)
  const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
  note(`${res.status}${req.method === 'GET' ? `, ${size(body.byteLength)}` : ''}${location ? `, to ${clip(location)}` : ''}`)
  return new Response(req.method === 'GET' && !NULL_BODY.includes(res.status) ? body : null, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

async function model(req: Request, url: URL, d: OutboundDeps): Promise<Response> {
  const counting = url.pathname === COUNT_TOKENS
  if (req.method !== 'POST' || (url.pathname !== MESSAGES && !counting))
    return apiError(403, 'permission_error', `the sandbox may only call POST ${MESSAGES}, not ${req.method} ${url.pathname}`)

  const { env, props } = d
  const gateway = env.AI_GATEWAY_URL?.replace(/\/+$/, '')
  if (!gateway && !env.ANTHROPIC_API_KEY)
    return apiError(503, 'api_error', 'no model access is configured (AI_GATEWAY_URL or ANTHROPIC_API_KEY)')

  const body = await req.text()
  let requested: unknown
  try {
    requested = (JSON.parse(body) as { model?: unknown }).model
  } catch {
    return apiError(400, 'invalid_request_error', 'the request body is not JSON')
  }
  if (typeof requested !== 'string' || !knownModel(requested))
    return apiError(400, 'invalid_request_error', `model ${JSON.stringify(requested)} has no price in make-it-so's table, so it can't be metered`)

  // Each turn is on its prompter's budget (`specs/session-participants.md`); the sandbox's member until one has started.
  const member = (await store(env.DB).turnPrompter(props.session)) ?? props.member
  if (!counting) {
    const limit = siteOf(d).limits.usdPerDay
    const spent = await store(env.DB).spentSince(member, props.site, now() - DAY_S)
    if (spent >= limit * 1e6)
      return apiError(
        429,
        'rate_limit_error',
        `${member} has used this site's model budget ($${limit} per 24 hours); it frees up as earlier use ages out`,
        // The Anthropic SDKs, Claude Code's included, honor this instead of retrying.
        { 'x-should-retry': 'false' },
      )
  }

  const headers = pick(req.headers, MODEL_HEADERS)
  if (env.ANTHROPIC_API_KEY) headers.set('x-api-key', env.ANTHROPIC_API_KEY)
  if (gateway) {
    if (env.AI_GATEWAY_TOKEN) headers.set('cf-aig-authorization', `Bearer ${env.AI_GATEWAY_TOKEN}`)
    headers.set('cf-aig-metadata', JSON.stringify({ user_id: member, site: props.site, session: props.session }))
  }
  const res = await d.upstream(
    new Request(`${gateway ?? ANTHROPIC}${url.pathname}${url.search}`, { method: 'POST', headers, body, redirect: 'manual' }),
  )
  if (counting || !res.ok || !res.body) return res

  const [mine, theirs] = res.body.tee()
  const streamed = (res.headers.get('content-type') ?? '').includes('text/event-stream')
  d.waitUntil(
    (async () => {
      const usage = streamed ? await usageFromStream(mine) : usageFromMessage(await new Response(mine).json())
      if (!usage) throw new Error(`model response for session ${props.session} carried no usage; spend went unrecorded`)
      await store(env.DB).recordUsage({
        member,
        site: props.site,
        sessionId: props.session,
        usage,
        costMicroUsd: costMicroUsd(usage),
      })
    })(),
  )
  return new Response(theirs, res)
}

function git(req: Request, url: URL, d: OutboundDeps): Promise<Response> | Response {
  const site = siteOf(d)
  const allowed = [site.repos.private, site.repos.public].filter((r): r is string => !!r).map(r => r.toLowerCase())
  const m = url.pathname.match(GIT_PATH)
  if (!m || !allowed.includes(`${m[1]}/${m[2]}`.toLowerCase()))
    return refuse(`the sandbox may fetch only ${allowed.join(' and ')} from GitHub`)
  const fetching =
    m[3] === 'info/refs'
      ? req.method === 'GET' && url.searchParams.get('service') === 'git-upload-pack'
      : req.method === 'POST'
  if (!fetching) return refuse('git is read-only from the sandbox; make-it-so commits the session\'s changes itself')

  const headers = pick(req.headers, GIT_HEADERS)
  // Only fetch endpoints reach here, so a write token is used read-only.
  const token = d.env.GIT_READ_TOKEN ?? d.env.GITHUB_TOKEN
  if (token) headers.set('authorization', `Basic ${btoa(`x-access-token:${token}`)}`)
  return d.upstream(
    new Request(`${GITHUB}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: req.method === 'POST' ? req.body : null,
      redirect: 'manual',
    }),
  )
}

function npm(req: Request, url: URL, d: OutboundDeps): Promise<Response> | Response {
  if (req.method !== 'GET' && req.method !== 'HEAD') return refuse('the npm registry is read-only from the sandbox')
  return d.upstream(
    new Request(`${NPM}${url.pathname}${url.search}`, { method: req.method, headers: pick(req.headers, NPM_HEADERS), redirect: 'manual' }),
  )
}

function tarball(req: Request, url: URL, d: OutboundDeps): Promise<Response> | Response {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || !TARBALL_PATH.test(url.pathname) || url.search)
    return refuse('the sandbox may only download tarballs of GitHub repos at a full commit SHA, as lockfiles pin them')
  return d.upstream(
    new Request(`${CODELOAD}${url.pathname}`, { method: req.method, headers: pick(req.headers, NPM_HEADERS), redirect: 'manual' }),
  )
}

export async function handleOutbound(req: Request, d: OutboundDeps): Promise<Response> {
  const url = new URL(req.url)
  switch (d.props.target) {
    case 'model':
      return model(req, url, d)
    case 'git':
      return git(req, url, d)
    case 'npm':
      return npm(req, url, d)
    case 'tarball':
      return tarball(req, url, d)
    case 'read':
      return read(req, url, d)
    case 'deny': {
      const readable = d.config.readable
      if (url.protocol === 'http:' && readable.includes(url.hostname)) return refuse(`use https://${url.hostname}: the sandbox reads it over https only`)
      const sites = readable.length ? `, and these sites, read-only: ${readable.join(', ')}` : ''
      return refuse(
        `the sandbox can't reach ${url.host}. It can reach the model API, this site's own repos on GitHub (read-only), the npm registry, GitHub tarballs at pinned commits${sites}. For anything else, ask the member to paste the text or attach a screenshot.`,
      )
    }
  }
}
