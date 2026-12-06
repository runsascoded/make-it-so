export interface Env {
  ASSETS: Fetcher
  /** `@open-athena/auth`'s tables: sessions, allowlist, pending email codes, access log. */
  AUTH_DB: D1Database
  /** make-it-so's tables (`migrations/`). */
  DB: D1Database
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
}
