import type { Runner } from './runner'

export interface Env {
  ASSETS: Fetcher
  /** `@open-athena/auth`'s tables: sessions, allowlist, pending email codes, access log. */
  AUTH_DB: D1Database
  /** make-it-so's tables (`migrations/`). */
  DB: D1Database
  /** The session Durable Objects, each owning a sandbox container (`runner.ts`). */
  RUNNERS?: DurableObjectNamespace<Runner>
  SESSION_SECRET: string
  /** Emailed codes, in bundled identity mode. Without both, email codes are off (503). */
  RESEND_API_KEY?: string
  MAIL_FROM?: string
  /** The login host client's secret, in login-host mode. */
  LOGIN_CLIENT_SECRET?: string
  /** `1` in `.dev.vars` only: `/dev/signin?email=…` signs in without a code, on a loopback host. */
  DEV_SIGNIN?: string
  /** `console` in `.dev.vars` only: emailed codes are logged instead of sent, on a loopback host. */
  DEV_MAIL?: string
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
}
