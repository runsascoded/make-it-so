// The test pool's entry. Tests call `createApp(config).fetch` directly, with their own configs; the Durable Object
// and entrypoint exports satisfy `dev/wrangler.jsonc`'s bindings, with a config of their own.
import { WorkerEntrypoint } from 'cloudflare:workers'
import { validateConfig } from '../src/config'
import type { Env } from '../src/worker/env'
import { handleOutbound, noteToRunner } from '../src/worker/outbound'
import type { OutboundProps } from '../src/worker/outbound'
import { runnerClass } from '../src/worker/runner'
import type { RunnerState } from '../src/worker/runner'
import type { Sandbox } from '../src/runner/sandbox'
import type { SendMail } from '../src/email/outbound'
import type { Notify } from '../src/worker/notify'
import { fakeSandboxes, sentMail, sentPings } from './fake-sandbox'

export const TEST_CONFIG = validateConfig({
  org: 'Test Org',
  url: 'https://mis.example.org',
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
      email: { address: 'www@mis.example.org' },
    },
    // The same repository, with a build and tests for make-it-so to run before it commits.
    checked: {
      name: 'checked',
      url: 'https://checked.example.org',
      repos: { private: 'example-org/www-dev' },
      editable: [{ prefix: 'pages/', ext: ['.tsx'] }],
      commands: { install: 'pnpm install', dev: 'pnpm dev', build: 'pnpm build', test: 'pnpm test' },
      preview: 'pages',
      prompt: 'Edit pages.',
    },
  },
})

/**
 * The runner, with the scripted sandbox a test registered for the session in place of a container, if any, email
 * replies recorded in `sentMail`, and admin pings in `sentPings`.
 */
export class Runner extends runnerClass(TEST_CONFIG) {
  protected override mailer(): SendMail {
    return async m => {
      sentMail.push(m)
      return m.messageId
    }
  }

  protected override notifier(): Notify {
    return async text => {
      sentPings.push(text)
    }
  }

  protected override async sandbox(s: RunnerState): Promise<Sandbox> {
    const fake = fakeSandboxes.get(s.init.session)
    if (!fake) return super.sandbox(s)
    if (fake.stopped) {
      // A container found stopped: it restarts empty.
      fake.stopped = false
      fake.files.clear()
      await this.restarting(s)
    }
    return fake
  }
}

export class Outbound extends WorkerEntrypoint<Env, OutboundProps> {
  fetch(req: Request): Promise<Response> {
    return handleOutbound(req, {
      env: this.env,
      config: TEST_CONFIG,
      props: this.ctx.props,
      upstream: r => fetch(r),
      waitUntil: p => this.ctx.waitUntil(p),
      noteRead: noteToRunner(this.env, this.ctx.props.session),
    })
  }
}

export default { fetch: () => new Response('test harness') }
