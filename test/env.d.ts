import type { D1Migration } from '@cloudflare/vitest-plugin'

declare global {
  namespace Cloudflare {
    interface Env {
      AUTH_DB: D1Database
      DB: D1Database
      AUTH_MIGRATIONS: D1Migration[]
      MIGRATIONS: D1Migration[]
      SESSION_SECRET: string
      DEV_SIGNIN: string
      DEV_MAIL: string
    }
  }
}
