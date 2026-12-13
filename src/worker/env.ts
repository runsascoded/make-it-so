import type { Runner } from './runner'

export interface Env {
  ASSETS: Fetcher
  /** `@open-athena/auth`'s tables: sessions, allowlist, pending email codes, access log. */
  AUTH_DB: D1Database
  /** make-it-so's tables (`migrations/`). */
  DB: D1Database
  /** Members' uploaded files (`files.ts`); D1 has their records. */
  UPLOADS: R2Bucket
  /** The session Durable Objects, each owning a sandbox container (`runner.ts`). */
  RUNNERS?: DurableObjectNamespace<Runner>
  SESSION_SECRET: string
  /**
   * How it sends email: Cloudflare's Email Service (a `send_email` binding; the sending domain must be onboarded), or
   * Resend. Emailed codes, in bundled identity mode, also need `MAIL_FROM`; without it they're off (503). Replies to
   * email sessions come from their site's own address.
   */
  EMAIL?: SendEmail
  RESEND_API_KEY?: string
  MAIL_FROM?: string
  /** The login host client's secret, in login-host mode. */
  LOGIN_CLIENT_SECRET?: string
  /** `1` in `.dev.vars` only: `/dev/signin?email=…` signs in without a code, on a loopback host. */
  DEV_SIGNIN?: string
  /** `console` in `.dev.vars` only: emailed codes are logged instead of sent, on a loopback host. */
  DEV_MAIL?: string
  /** A Discord webhook (a secret) for admins' pings: email held for them (`notify.ts`). Without it, none. */
  DISCORD_WEBHOOK_URL?: string
  /**
   * Model access for sandboxes, injected by the outbound proxy (`outbound.ts`); sandboxes never hold either.
   * `AI_GATEWAY_URL` is the org's gateway's Anthropic endpoint (`https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic`),
   * with the provider key stored in the gateway, or `ANTHROPIC_API_KEY` sent along; without a gateway, calls go
   * straight to the Anthropic API with `ANTHROPIC_API_KEY`.
   */
  AI_GATEWAY_URL?: string
  /** For an authenticated gateway: sent as `cf-aig-authorization`. */
  AI_GATEWAY_TOKEN?: string
  ANTHROPIC_API_KEY?: string
  /**
   * Local development only, until the GitHub App (slice 4) mints installation tokens: a read-only token for
   * fetching the sites' private repos into sandboxes. Public repos need none.
   */
  GIT_READ_TOKEN?: string
  /**
   * Until the GitHub App (slice 4): a token with Contents and Pull requests write on the sites' private repos, with
   * which the controller commits accepted change sets and opens PRs. The sandbox's read-only git route falls back to
   * it when there's no `GIT_READ_TOKEN`; it never reaches the sandbox.
   */
  GITHUB_TOKEN?: string
}
