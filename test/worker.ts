// The test pool's entry. Tests call `createApp(config).fetch` directly, with their own configs; the Durable Object
// and entrypoint exports satisfy `dev/wrangler.jsonc`'s bindings, with a config of their own.
import { WorkerEntrypoint } from 'cloudflare:workers'
import { validateConfig } from '../src/config'
import type { Env } from '../src/worker/env'
import { handleOutbound } from '../src/worker/outbound'
import type { OutboundProps } from '../src/worker/outbound'
import { runnerClass } from '../src/worker/runner'

export const TEST_CONFIG = validateConfig({
  org: 'Test Org',
  admins: ['admin@example.org'],
  sites: {
    www: {
      name: 'www',
      url: 'https://www.example.org',
      repos: { private: 'example-org/www-dev' },
      editable: [{ prefix: 'pages/', ext: ['.tsx'] }],
      commands: { install: 'pnpm install', dev: 'pnpm dev' },
      preview: 'pages',
      prompt: 'Edit pages.',
    },
  },
})

export const Runner = runnerClass(TEST_CONFIG)

export class Outbound extends WorkerEntrypoint<Env, OutboundProps> {
  fetch(req: Request): Promise<Response> {
    return handleOutbound(req, { env: this.env, config: TEST_CONFIG, props: this.ctx.props, upstream: r => fetch(r), waitUntil: p => this.ctx.waitUntil(p) })
  }
}

export default { fetch: () => new Response('test harness') }
