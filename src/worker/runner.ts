/**
 * The session Durable Object: one per session, owning its container (`ctx.container`). It sequences the steps in
 * `src/runner/core.ts` from alarms, persisting its state between them, so a turn survives the object being evicted:
 *
 *   starting → (check out, install) → ready → (the next user message) → turn → (agent exits; judge) → ready …
 *
 * The journal and the session row live in D1, as the API reads them; the latest judged change set lives here, for
 * the GitHub slice to commit.
 */
import { DurableObject } from 'cloudflare:workers'
import type { MisConfig } from '../config'
import { collect, judgedDraft, poll, prepare, SandboxError, startTurn } from '../runner/core'
import type { Judged } from '../runner/core'
import type { Draft } from '../runner/events'
import { containerSandbox } from '../runner/sandbox'
import type { Sandbox } from '../runner/sandbox'
import type { Env } from './env'
import { INTERCEPTS } from './outbound'
import type { OutboundProps } from './outbound'
import { store } from './store'

export interface RunnerInit {
  session: string
  site: string
  member: string
  proposalId: string
  branch: string
}

interface State {
  init: RunnerInit
  /** Claude Code's own session id, so later turns `--resume` the conversation. */
  claudeSession: string
  phase: 'starting' | 'ready' | 'turn' | 'failed'
  baseSha: string | null
  turnsRun: number
  active: { turn: number; offset: number; seq: number } | null
}

const POLL_MS = 1_000
const IDLE_MS = 30 * 60_000
const READY_TRIES = 60
/** True once the entrypoint has installed the interception CA (or there is none to install). */
const READY = 'test -f /usr/local/share/ca-certificates/cloudflare-containers-ca.crt || test ! -f /etc/cloudflare/certs/cloudflare-containers-ca.crt'

type OutboundStub = (o: { props: OutboundProps }) => Fetcher

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export function runnerClass(config: MisConfig) {
  return class Runner extends DurableObject<Env> {
    /** Start the session's sandbox and its first turn; afterwards, have it look for a new message. */
    async run(init: RunnerInit): Promise<'started' | 'running' | 'failed'> {
      const existing = await this.ctx.storage.get<State>('state')
      if (existing?.phase === 'failed') return 'failed'
      if (existing) {
        // While a turn runs, its own polling alarm is due within a second anyway.
        if (existing.phase === 'ready') await this.ctx.storage.setAlarm(Date.now())
        return 'running'
      }
      const s: State = { init, claudeSession: crypto.randomUUID(), phase: 'starting', baseSha: null, turnsRun: 0, active: null }
      await this.ctx.storage.put('state', s)
      await store(this.env.DB).updateSession(init.session, {
        lifecycle: 'running',
        attention: 'ok',
        attentionMessage: 'Preparing a sandbox: checking out and installing the site',
      })
      await this.ctx.storage.setAlarm(Date.now())
      return 'started'
    }

    async alarm() {
      const s = await this.ctx.storage.get<State>('state')
      if (!s || s.phase === 'failed') return
      try {
        await this.step(s)
      } catch (e) {
        await this.fail(s, e)
      }
    }

    private save(s: State) {
      return this.ctx.storage.put('state', s)
    }

    private async step(s: State) {
      const site = config.sites[s.init.site]
      if (!site) throw new SandboxError(`site ${s.init.site} is no longer configured`)
      const id = s.init.session
      const db = store(this.env.DB)
      const sb = await this.sandbox(s)

      if (s.phase === 'starting') {
        s.baseSha = await prepare(sb, site, s.init.branch)
        s.phase = 'ready'
        await this.save(s)
        await db.updateSession(id, { lifecycle: 'running', baseSha: s.baseSha })
      }

      if (s.phase === 'ready') {
        const turn = s.turnsRun + 1
        const claimed = await db.claimTurn(id, turn)
        if (!claimed) {
          await db.updateSession(id, { attention: 'attention', attentionMessage: 'Waiting for your next message' })
          return
        }
        await startTurn(sb, { site, turn, content: claimed.content, claudeSession: s.claudeSession, resume: s.turnsRun > 0 })
        s.phase = 'turn'
        s.active = { turn, offset: 0, seq: claimed.nextSeq }
        await this.save(s)
        await db.updateSession(id, { attention: 'ok', attentionMessage: null })
      }

      const a = s.active
      if (s.phase !== 'turn' || !a) throw new Error(`session ${id} in phase ${s.phase} with no active turn`)
      const p = await poll(sb, a.turn, a.offset)
      const drafts: Draft[] = [...p.drafts]
      let judged: Judged | null = null
      if (p.exit !== null) {
        if (p.exit !== 0)
          drafts.push({ kind: 'status', body: { text: `The agent exited with status ${p.exit}: ${p.stderr.trim() || '(no output)'}`, status: 'error' } })
        judged = await collect(sb, site, s.baseSha!)
        drafts.push(judgedDraft(judged))
      }
      await db.appendBlocks(id, a.turn, a.seq, drafts)
      a.offset += p.consumed
      a.seq += drafts.length

      if (!judged) {
        await this.save(s)
        await this.ctx.storage.setAlarm(Date.now() + POLL_MS)
        return
      }
      this.keep(judged)
      await db.addEvent(s.init.proposalId, id, null, 'patch', {
        turn: a.turn,
        files: judged.entries.map(e => ({ path: e.path, status: e.status })),
        violations: judged.violations,
      })
      s.turnsRun = a.turn
      s.active = null
      s.phase = 'ready'
      await this.save(s)
      if (judged.violations.length)
        await db.updateSession(id, { attention: 'blocked', attentionMessage: 'make-it-so refused some of the changes' })
      // A message sent during the turn starts the next one.
      await this.ctx.storage.setAlarm(Date.now())
    }

    /** The container, started (with its egress intercepts) if it isn't running. */
    private async sandbox(s: State): Promise<Sandbox> {
      const c = this.ctx.container
      if (!c)
        throw new SandboxError(
          'this deployment runs no sandbox containers (in local development, start Docker and run `MIS_CONTAINERS=1 pnpm dev`)',
        )
      const sb = containerSandbox(c)
      if (c.running) return sb
      // A restarted container has lost the workspace; resuming from the branch and the journal comes later.
      if (s.phase !== 'starting') throw new SandboxError('the sandbox stopped, and its work with it; start a new session')

      const outbound = (this.ctx.exports as unknown as { Outbound: OutboundStub }).Outbound
      const props = (target: OutboundProps['target']): { props: OutboundProps } => ({
        props: { target, site: s.init.site, session: s.init.session, member: s.init.member, turn: null },
      })
      // Hosts first: the catch-alls registered after them would otherwise take precedence.
      for (const [host, target] of INTERCEPTS) await c.interceptOutboundHttps(host, outbound(props(target)))
      await c.interceptOutboundHttps('*', outbound(props('deny')))
      await c.interceptAllOutboundHttp(outbound(props('deny')))
      c.start({ image: c.images.runner, enableInternet: false, instance: 'standard-2' })
      await c.setInactivityTimeout(IDLE_MS)
      for (let i = 0; ; i++) {
        try {
          if ((await sb.run(['sh', '-c', READY])).code === 0) return sb
        } catch (e) {
          if (i >= READY_TRIES) throw e
        }
        if (i >= READY_TRIES) throw new SandboxError('the sandbox did not become ready')
        await sleep(1_000)
      }
    }

    /** The latest judged change set, replacing the previous one; empty when the agent's work was refused. */
    private keep(j: Judged) {
      const sql = this.ctx.storage.sql
      sql.exec('CREATE TABLE IF NOT EXISTS changes (path TEXT PRIMARY KEY, content BLOB)')
      sql.exec('DELETE FROM changes')
      for (const c of j.changes ?? []) sql.exec('INSERT INTO changes (path, content) VALUES (?, ?)', c.path, c.content)
    }

    private async fail(s: State, e: unknown) {
      const expected = e instanceof SandboxError
      if (!expected) console.error('session runner failed', s.init.session, e)
      const message = e instanceof Error ? e.message : String(e)
      const db = store(this.env.DB)
      const turn = s.active?.turn ?? s.turnsRun + 1
      await db.appendBlocks(s.init.session, turn, await db.nextSeq(s.init.session, turn), [
        { kind: 'status', body: { text: expected ? `The sandbox failed: ${message}` : `make-it-so failed: ${message}`, status: 'error' } },
      ])
      await db.updateSession(s.init.session, { lifecycle: 'error', attention: 'blocked', attentionMessage: message.slice(0, 500) })
      s.phase = 'failed'
      await this.save(s)
      // Nothing more will run in it; its last judged changes are kept here.
      if (this.ctx.container?.running) await this.ctx.container.destroy()
    }
  }
}

export type Runner = InstanceType<ReturnType<typeof runnerClass>>
