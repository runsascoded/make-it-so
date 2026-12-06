import type { MisConfig } from '../config'
import { api } from './api'
import { authRoute, gateFor } from './auth'
import type { Env } from './env'
import { NO_STORE, json } from './http'

/** The controller Worker for one deployment's config. */
export function createApp(config: MisConfig) {
  return {
    async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      // Without a signing key nothing can be authenticated, so nothing is served.
      if (!env.SESSION_SECRET) return new Response('SESSION_SECRET is not set\n', { status: 503, headers: NO_STORE })
      const path = new URL(req.url).pathname
      const gate = gateFor(config, env)

      const auth = await authRoute(req, env, config, gate, ctx)
      if (auth) return auth
      if (path.startsWith('/api/')) return api(req, env, config, gate)
      if (path.startsWith('/auth/') || path.startsWith('/dev/')) return json({ error: 'not found' }, 404)
      // The UI: static assets, and `index.html` for its routes (`not_found_handling`)
      return env.ASSETS.fetch(req)
    },
  } satisfies ExportedHandler<Env>
}
