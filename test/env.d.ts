import type { D1Migration } from '@cloudflare/vitest-plugin'
import type { Runner } from '../src/worker/runner'

declare global {
  namespace Cloudflare {
    interface Env {
      AUTH_DB: D1Database
      DB: D1Database
      UPLOADS: R2Bucket
      RUNNERS: DurableObjectNamespace<Runner>
      AUTH_MIGRATIONS: D1Migration[]
      MIGRATIONS: D1Migration[]
      SESSION_SECRET: string
      DEV_SIGNIN: string
      DEV_MAIL: string
      GITHUB_TOKEN: string
    }
  }
}
