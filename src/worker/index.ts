/** The controller Worker's entry: the deployment's `make-it-so.jsonc`, validated at build time by `src/vite.ts`. */
import { WorkerEntrypoint } from 'cloudflare:workers'
import config from 'virtual:make-it-so/config'
import { createApp } from './app'
import type { Env } from './env'
import { handleOutbound } from './outbound'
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
    })
  }
}

/** The session Durable Object (`runner.ts`), bound as `RUNNERS`. */
export const Runner = runnerClass(config)

export default createApp(config)
