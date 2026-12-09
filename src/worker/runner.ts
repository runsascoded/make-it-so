/**
 * The session Durable Object: one per session, owning its container (`ctx.container`). It sequences the steps in
 * `src/runner/core.ts` from alarms, persisting its state between them, so a turn survives the object being evicted:
 *
 *   starting → (check out, install) → ready → (the next user message) → turn → (agent exits; judge) → ready …
 *
 * A sandbox that stopped (its idle timeout, or a crash) is restarted from the proposal's branch with the kept change
 * set, as a new Claude Code process; an interrupted turn runs again.
 *
 * The journal and the session row live in D1, as the API reads them. Each judged change set is kept here, and, with
 * GitHub access, committed to the proposal's branch, whose PR opens with the first commit.
 */
import { DurableObject } from 'cloudflare:workers'
import { sameChanges } from '../changes'
import type { Change } from '../changes'
import type { MisConfig, SiteConfig } from '../config'
import { commitChanges, commitIdentity, gitHub, GitHubError, openPullRequest, subjectOf } from '../github'
import { previewUrl } from '../previews'
import { collect, judgedDraft, placeUploads, poll, prepare, restartNote, restore, SandboxError, startTurn } from '../runner/core'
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

export interface RunnerState {
  init: RunnerInit
  /** Claude Code's own session id, so later turns `--resume` the conversation; a new one after a restart. */
  claudeSession: string
  phase: 'starting' | 'ready' | 'turn' | 'failed'
  baseSha: string | null
  /** The session's completed turns. */
  turnsRun: number
  /** Turns started in the current Claude Code session: after the first, `--resume`. */
  agentTurns: number
  /** Restarts of a stopped sandbox; the latest is told to the agent and the member at the next turn's start. */
  restarts: number
  restarted: boolean
  /** Whether the kept change set is on the proposal's branch: a turn that changes nothing then commits nothing. */
  committed: boolean
  /**
   * The base the kept change set was collected against. A restart checks out the branch, moving the base past
   * whatever was committed; the kept set then counts as already in the checkout.
   */
  keptBase: string | null
  active: { turn: number; offset: number; seq: number } | null
}

type State = RunnerState

const POLL_MS = 1_000
const IDLE_MS = 30 * 60_000
const READY_TRIES = 60
/** A kept file's parts, under SQLite's 2 MB row limit. */
const PART_BYTES = 1 << 20
/** A sandbox that keeps stopping isn't restarted forever. */
const MAX_RESTARTS = 5
/** True once the entrypoint has added the interception CA to the system bundle (or found none to add). */
const READY = 'test -f /run/mis-ready'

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
        if (existing.phase === 'ready') {
          await store(this.env.DB).updateSession(init.session, { attention: 'ok', attentionMessage: 'Starting on your message' })
          await this.ctx.storage.setAlarm(Date.now())
        }
        return 'running'
      }
      const s: State = {
        init,
        claudeSession: crypto.randomUUID(),
        phase: 'starting',
        baseSha: null,
        turnsRun: 0,
        agentTurns: 0,
        restarts: 0,
        restarted: false,
        committed: false,
        keptBase: null,
        active: null,
      }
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
        // A proposal make-it-so has committed to continues from its branch: a second session, or a restarted sandbox.
        const proposal = await db.proposalById(s.init.proposalId)
        s.baseSha = await prepare(sb, site, s.init.branch, !!proposal?.headSha)
        if (s.restarted) await restore(sb, this.kept())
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
        let content = claimed.content
        if (claimed.attachments.length) {
          const files = await Promise.all(claimed.attachments.map(async a => ({ name: a.name, type: a.type, data: await db.uploadData(a.id) })))
          content = [...content, ...(await placeUploads(sb, turn, files))]
        }
        if (s.restarted && s.turnsRun > 0) {
          const earlier = await Promise.all(Array.from({ length: s.turnsRun }, (_, i) => db.turnRequest(id, i + 1)))
          content = [{ type: 'text', text: restartNote(s.init.branch, earlier) }, ...content]
        }
        await startTurn(sb, { site, turn, content, claudeSession: s.claudeSession, resume: s.agentTurns > 0 })
        let seq = claimed.nextSeq
        if (s.restarted) {
          const text = `The sandbox had stopped, so make-it-so restarted it from ${s.init.branch}. The agent starts without this chat's earlier turns, but with their changes.`
          await db.appendBlocks(id, turn, seq, [{ kind: 'status', body: { text, status: 'done' } }])
          seq += 1
          s.restarted = false
        }
        s.agentTurns += 1
        s.phase = 'turn'
        s.active = { turn, offset: 0, seq }
        await this.save(s)
        await db.updateSession(id, { attention: 'ok', attentionMessage: null })
      }

      const a = s.active
      if (s.phase !== 'turn' || !a) throw new Error(`session ${id} in phase ${s.phase} with no active turn`)
      const p = await poll(sb, a.turn, a.offset)
      const drafts: Draft[] = [...p.drafts]
      let judged: Judged | null = null
      let unchanged = false
      if (p.exit !== null) {
        if (p.exit !== 0)
          drafts.push({ kind: 'status', body: { text: `The agent exited with status ${p.exit}: ${p.stderr.trim() || '(no output)'}`, status: 'error' } })
        judged = await collect(sb, site, s.baseSha!)
        const before = s.keptBase === s.baseSha ? this.kept() : []
        unchanged = a.turn > 1 && !judged.violations.length && sameChanges(before, judged.changes ?? [])
        drafts.push(judgedDraft(judged, unchanged))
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
      s.keptBase = s.baseSha
      await db.addEvent(s.init.proposalId, id, null, 'patch', {
        turn: a.turn,
        files: judged.entries.map(e => ({ path: e.path, status: e.status })),
        violations: judged.violations,
      })
      // An unchanged set already on the branch has nothing to commit; one whose commit failed is tried again.
      if (judged.changes?.length && !(unchanged && s.committed)) {
        const note = await this.commit(s, site, a.turn, judged.changes)
        s.committed = note.committed
        await db.appendBlocks(id, a.turn, a.seq, [note.draft])
        a.seq += 1
      }
      s.turnsRun = a.turn
      s.active = null
      s.phase = 'ready'
      await this.save(s)
      if (judged.violations.length)
        await db.updateSession(id, { attention: 'blocked', attentionMessage: 'make-it-so refused some of the changes' })
      // A message sent during the turn starts the next one.
      await this.ctx.storage.setAlarm(Date.now())
    }

    /** The container, started (with its egress intercepts) if it isn't running. Tests substitute a scripted one. */
    protected async sandbox(s: State): Promise<Sandbox> {
      const c = this.ctx.container
      if (!c)
        throw new SandboxError(
          'this deployment runs no sandbox containers (in local development, start Docker and run `MIS_CONTAINERS=1 pnpm dev`)',
        )
      const sb = containerSandbox(c)
      if (c.running) return sb
      await this.restarting(s)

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

    /**
     * A sandbox found stopped after it started (idle, or crashed, while waiting or during a turn): the step starts
     * over from the proposal's branch and the kept change set, in a new Claude Code session, and reruns a turn the
     * stop cut off.
     */
    protected async restarting(s: State) {
      if (s.phase === 'starting') return
      if (s.restarts >= MAX_RESTARTS) throw new SandboxError(`the sandbox stopped ${s.restarts + 1} times; start a new session`)
      s.restarts += 1
      s.restarted = true
      s.phase = 'starting'
      s.active = null
      s.agentTurns = 0
      s.claudeSession = crypto.randomUUID()
      await this.save(s)
      await store(this.env.DB).updateSession(s.init.session, {
        attention: 'ok',
        attentionMessage: "The sandbox had stopped: restarting it from the proposal's branch",
      })
    }

    /**
     * Commit an accepted change set to the proposal's branch, opening its PR with the first commit, or later if that
     * failed. GitHub's failures are reported in the chat rather than failing the session: the change set is kept,
     * and the next turn tries again.
     */
    private async commit(s: State, site: SiteConfig, turn: number, changes: Change[]): Promise<{ draft: Draft; committed: boolean }> {
      const token = this.env.GITHUB_TOKEN
      if (!token)
        return {
          draft: {
            kind: 'status',
            body: { text: 'Not committed: this deployment has no GitHub access yet (`GITHUB_TOKEN`). The changes are kept.', status: 'done' },
          },
          committed: false,
        }
      const db = store(this.env.DB)
      const id = s.init.session
      const proposal = await db.proposalById(s.init.proposalId)
      if (!proposal) throw new Error(`session ${id} has no proposal ${s.init.proposalId}`)
      const gh = gitHub(token)
      const repo = site.repos.private
      const request = await db.turnRequest(id, turn)
      try {
        const committed = await commitChanges(gh, {
          repo,
          branch: proposal.branch,
          base: s.baseSha!,
          head: proposal.headSha,
          changes,
          author: await commitIdentity(s.init.member, this.env.SESSION_SECRET),
          message: `${subjectOf(request)}\n\nmake-it-so session ${id}, turn ${turn}.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n`,
        })
        const head = committed?.sha ?? proposal.headSha
        if (!committed && (proposal.prNumber !== null || !head))
          return { draft: { kind: 'status', body: { text: 'Nothing new to commit since the last turn.', status: 'done' } }, committed: true }
        const preview = previewUrl(site, proposal.branch)
        if (committed) {
          // Recorded before the PR, so a failure opening it doesn't strand the commit: the next turn builds on it.
          await db.recordCommit(proposal.id, { headSha: committed.sha, previewUrl: preview })
          await db.addEvent(proposal.id, id, null, 'commit', { turn, sha: committed.sha })
        }
        let pr = proposal.prNumber === null ? null : { number: proposal.prNumber, url: `https://github.com/${repo}/pull/${proposal.prNumber}` }
        if (!pr) {
          const quoted = request.slice(0, 2_000).split('\n').map(l => `> ${l}`).join('\n')
          pr = await openPullRequest(gh, {
            repo,
            branch: proposal.branch,
            base: site.base,
            title: proposal.title ?? subjectOf(request),
            body: [
              `Requested by ${s.init.member.split('@')[0]} in make-it-so session \`${id}\`:`,
              quoted,
              ...(preview ? [`Preview: ${preview}`] : []),
              'make-it-so commits each turn of the session to this branch.',
            ].join('\n\n'),
          })
          await db.recordCommit(proposal.id, { headSha: head!, previewUrl: preview, prNumber: pr.number })
          await db.addEvent(proposal.id, id, null, 'pr', { number: pr.number, url: pr.url })
        }
        const lines = [
          committed
            ? `Committed to ${proposal.branch} (${committed.sha.slice(0, 7)}); pull request #${pr.number}: ${pr.url}`
            : `Opened pull request #${pr.number} for ${proposal.branch}: ${pr.url}`,
        ]
        if (preview) lines.push(`Preview, once it builds (a few minutes): ${preview}`)
        return { draft: { kind: 'status', body: { text: lines.join('\n'), status: 'done' } }, committed: true }
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e
        const text = `GitHub refused a step (${e.message}). The changes are kept, and the next turn tries again.`
        return { draft: { kind: 'status', body: { text, status: 'error' } }, committed: false }
      }
    }

    /** The latest accepted change set (`keep`). */
    kept(): Change[] {
      const sql = this.changesTable()
      const parts = sql
        .exec<{ path: string; part: number; content: ArrayBuffer | null }>('SELECT path, part, content FROM kept_changes ORDER BY path, part')
        .toArray()
      const files = new Map<string, Uint8Array[] | null>()
      for (const r of parts) {
        if (r.content === null) files.set(r.path, null)
        else files.set(r.path, [...(files.get(r.path) ?? []), new Uint8Array(r.content)])
      }
      return [...files].map(([path, chunks]) => {
        if (chunks === null) return { path, content: null }
        const content = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
        let at = 0
        for (const c of chunks) {
          content.set(c, at)
          at += c.length
        }
        return { path, content }
      })
    }

    /**
     * Keep the latest judged change set, replacing the previous one; empty when the agent's work was refused. Files
     * are stored in parts, since a SQLite row holds at most 2 MB and a change set's files up to 10 MiB.
     */
    keep(j: Judged) {
      const sql = this.changesTable()
      sql.exec('DELETE FROM kept_changes')
      for (const c of j.changes ?? []) {
        if (c.content === null) {
          sql.exec('INSERT INTO kept_changes (path, part, content) VALUES (?, 0, NULL)', c.path)
          continue
        }
        for (let at = 0, part = 0; part === 0 || at < c.content.length; at += PART_BYTES, part++) {
          const chunk = c.content.slice(at, at + PART_BYTES)
          sql.exec('INSERT INTO kept_changes (path, part, content) VALUES (?, ?, ?)', c.path, part, chunk.buffer)
        }
      }
    }

    private changesTable() {
      const sql = this.ctx.storage.sql
      sql.exec('CREATE TABLE IF NOT EXISTS kept_changes (path TEXT NOT NULL, part INTEGER NOT NULL, content BLOB, PRIMARY KEY (path, part))')
      return sql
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
