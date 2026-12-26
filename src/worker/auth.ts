/**
 * Sign-in, through `@open-athena/auth` in one of two modes:
 *
 * - bundled (no `loginHost` in config): emailed codes (a magic link plus a 6-digit code), sent through Cloudflare or Resend;
 * - login host: an OIDC client of the org's existing login host (OA: `login.oa.dev`), plus emailed codes if its
 *   `emailCodes` is set (EPC: a Google-only broker, and members without Google accounts).
 *
 * Either way the controller keeps its own sessions and allowlist (`AUTH_DB`), and the allowlist decides who gets in:
 * config admins get every scope, everyone else the scopes on their `allowed_emails` row, re-read on every request.
 */
import { allowlistPolicy, authRoutes, createGate, emailCodeAuth, safeNext } from '@open-athena/auth'
import type { SendEmail } from '@open-athena/auth'
import { d1Allowlist, d1AuditSink, d1GrantStore, d1PendingAuthStore, d1ProfileStore } from '@open-athena/auth/d1'
import { oidcCallback, oidcStart } from '@open-athena/auth/oidc'
import { resendEmail } from '@open-athena/auth/resend'
import type { MisConfig } from '../config'
import { cloudflareSend } from '../email/outbound'
import { ADMIN_SCOPE } from '../scopes'
import type { Env } from './env'
import { NO_STORE, json } from './http'

/**
 * The only gate. It holds the email sign-ins (`pending_auth`) that sessions minted by a link or code name: each request
 * re-reads its sign-in, so revoking one (signing out, or an admin's `POST /api/auth/signins/<id>/revoke`) ends that
 * session alone. Sessions from the login host, or from before revocable sign-ins, name none and can't be revoked so.
 */
export function gateFor(config: MisConfig, env: Env) {
  return createGate({
    store: d1GrantStore(env.AUTH_DB),
    audit: d1AuditSink(env.AUTH_DB),
    profiles: d1ProfileStore(env.AUTH_DB),
    emailSignIns: d1PendingAuthStore(env.AUTH_DB),
    secret: env.SESSION_SECRET,
    adminEmails: config.admins,
    policy: allowlistPolicy(d1Allowlist(env.AUTH_DB)),
  })
}

export type Gate = ReturnType<typeof gateFor>

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
export const isLoopback = (url: URL) => LOOPBACK.has(url.hostname)

export const devSignInEnabled = (env: Env, url: URL) => env.DEV_SIGNIN === '1' && isLoopback(url)

/** Logs the message where `vite` / `wrangler dev` print the Worker's console, for local sign-in without Resend. */
const consoleMail: SendEmail = async msg => {
  console.log(`[make-it-so dev mail] to ${String(msg.to)}: ${msg.subject}\n${msg.text}`)
  return { ok: true }
}

const cloudflareCodes = (binding: NonNullable<Env['EMAIL']>, from: string): SendEmail => async msg => {
  const { to, subject, text, html, replyTo } = msg
  try {
    const id = await cloudflareSend(binding, {
      from: msg.from ?? from,
      to: [to].flat(),
      subject,
      text,
      ...(html ? { html } : {}),
      ...(replyTo ? { replyTo } : {}),
    })
    return { ok: true, id }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

/** How emailed codes are delivered here, or null when they're off (a login host without `emailCodes`, or no mailer). */
export function mailer(config: MisConfig, env: Env, url: URL): { send: SendEmail; from: string } | null {
  if (config.loginHost && !config.loginHost.emailCodes) return null
  if (env.EMAIL && env.MAIL_FROM) return { send: cloudflareCodes(env.EMAIL, env.MAIL_FROM), from: env.MAIL_FROM }
  if (env.RESEND_API_KEY && env.MAIL_FROM)
    return { send: resendEmail({ apiKey: env.RESEND_API_KEY, from: env.MAIL_FROM }), from: env.MAIL_FROM }
  if (env.DEV_MAIL === 'console' && isLoopback(url)) return { send: consoleMail, from: 'make-it-so <dev@localhost>' }
  return null
}

const EMAIL_BASE = '/api/auth/email/'
const LOGIN = '/auth/login'
const LOGIN_CALLBACK = '/auth/login/callback'

/** Paths of `authRoutes` that make-it-so doesn't use: share links and request-access. */
const UNUSED_AUTH_ROUTES = /^\/api\/auth\/(grants|request|decide)(\/|$)/

/**
 * Every sign-in route: emailed codes, the login host's OIDC round trip, dev sign-in, and `authRoutes`' `/api/auth/*`
 * (whoami, logout). Null for any other path.
 */
export async function authRoute(req: Request, env: Env, config: MisConfig, gate: Gate, ctx: ExecutionContext): Promise<Response | null> {
  const url = new URL(req.url)
  const path = url.pathname

  if (path.startsWith(EMAIL_BASE)) {
    const m = mailer(config, env, url)
    if (!m) return json({ error: 'email sign-in is not configured' }, 503)
    const handlers = emailCodeAuth({
      gate,
      send: m.send,
      from: m.from,
      linkFor: token => `${url.origin}${EMAIL_BASE}verify?token=${encodeURIComponent(token)}`,
      appName: config.org,
    })
    switch (path.slice(EMAIL_BASE.length)) {
      case 'start':
        return req.method === 'POST' ? handlers.start({ request: req, waitUntil: p => ctx.waitUntil(p) }) : null
      case 'code':
        return req.method === 'POST' ? handlers.verifyCode({ request: req }) : null
      case 'verify':
        return handlers.verifyLink({ request: req })
      case 'poll':
        return handlers.poll({ request: req })
    }
    return null
  }

  if (path === LOGIN || path === LOGIN_CALLBACK) {
    const host = config.loginHost
    if (!host || !env.LOGIN_CLIENT_SECRET) return json({ error: 'login host is not configured' }, 503)
    const oidc = {
      gate,
      clientId: host.clientId,
      clientSecret: env.LOGIN_CLIENT_SECRET,
      redirectUri: `${url.origin}${LOGIN_CALLBACK}`,
      provider: {
        authUrl: `${host.issuer}/oidc/authorize`,
        tokenUrl: `${host.issuer}/oidc/token`,
        jwksUrl: `${host.issuer}/oidc/jwks`,
        issuer: host.issuer,
        scope: 'openid email profile',
      },
    }
    return path === LOGIN ? oidcStart(oidc)({ request: req }) : oidcCallback(oidc)({ request: req })
  }

  if (path === '/dev/signin') {
    if (!devSignInEnabled(env, url)) return null
    const signedIn = await gate.signIn((url.searchParams.get('email') ?? '').trim().toLowerCase(), req)
    if (!signedIn) return new Response('not on the allowlist\n', { status: 403, headers: NO_STORE })
    const headers = new Headers({ ...NO_STORE, location: safeNext(url.searchParams.get('next'), '/') })
    for (const c of signedIn.cookies) headers.append('set-cookie', c)
    return new Response(null, { status: 302, headers })
  }

  if (path.startsWith('/api/auth/')) {
    if (UNUSED_AUTH_ROUTES.test(path)) return json({ error: 'not found' }, 404)
    return (await authRoutes(gate, { basePath: '/api/auth', adminScope: ADMIN_SCOPE })(req)) ?? json({ error: 'not found' }, 404)
  }

  return null
}
