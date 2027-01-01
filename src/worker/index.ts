/** The controller Worker's entry: the deployment's `make-it-so.jsonc`, validated at build time by `src/vite.ts`. */
import { WorkerEntrypoint } from 'cloudflare:workers'
import config from 'virtual:make-it-so/config'
import { createApp } from './app'
import { emailDeps, handleEmail } from './email'
import type { Env } from './env'
import { handleOutbound, noteToRunner } from './outbound'
import type { OutboundProps } from './outbound'
import { runnerClass } from './runner'

/** The sandbox's egress (`outbound.ts`), bound per intercepted host by the session Durable Object via `ctx.exports`. */
export class Outbound extends WorkerEntrypoint<Env, OutboundProps> {
  fetch(req: Request): Promise<Response> {
    return handleOutbound(req, {
      env: this.env,
      config,
      props: this.ctx.props,
      upstream: r => fetch(r),
      waitUntil: p => this.ctx.waitUntil(p),
      noteRead: noteToRunner(this.env, this.ctx.props.session),
    })
  }
}

/** The session Durable Object (`runner.ts`), bound as `RUNNERS`. */
export const Runner = runnerClass(config)

const app = createApp(config)

export default {
  fetch: app.fetch,
  /** Email Routing's messages to the sites' addresses (`email.ts`). */
  async email(message, env) {
    await handleEmail(message, env, config, emailDeps(env, config))
  },
} satisfies ExportedHandler<Env>
