/**
 * The session Durable Object: one per session, owning its container (`ctx.container`). It sequences the steps in
 * `src/runner/core.ts` from alarms, persisting its state between them, so a turn survives the object being evicted:
 *
 *   starting → (check out, install) → ready → (the next user message) → turn → (agent exits; judge) → ready …
 *
 * A turn that changed files then runs the site's checks (its build, then its tests) before committing: a failed
 * one sends the agent its output to fix, up to `MAX_FIXES` times, and its fix is judged and checked again.
 *
 *   turn → check → (all pass; commit) → ready
 *               → (one fails) → turn (the fix) → check …
 *
 * A member can stop a turn (`stop`): its agent or check is ended where it is, and its changes are kept but not
 * checked or committed. The next turn continues from them.
 *
 * A sandbox that stopped (its idle timeout, or a crash) is restarted from the proposal's branch with the kept change
 * set, as a new Claude Code process; an interrupted turn runs again.
 *
 * The journal and the session row live in D1, as the API reads them. Each judged change set is kept here, and, with
 * GitHub access, committed to the proposal's branch, whose PR opens with the first commit.
 *
 * Admins are pinged (`notify.ts`) when the PR opens, when GitHub refuses a step, when a turn ends blocked on its
 * member, and when the session fails.
 */
import { DurableObject } from 'cloudflare:workers'
import { sameChanges } from '../changes'
import type { Change } from '../changes'
import type { MisConfig, SiteConfig } from '../config'
import { commitChanges, commitIdentity, gitHub, GitHubError, openPullRequest, subjectOf } from '../github'
import { previewUrl } from '../previews'
import {
  checkDrafts,
  checkResult,
  checksOf,
  collect,
  fixNote,
  hasConversation,
  judgedDraft,
  placeUploads,
  poll,
  prepare,
  readConversation,
  restartNote,
  resumeNote,
  restore,
  runName,
  SandboxError,
  startCheck,
  startTurn,
  stopNote,
  stoppedDraft,
  stopRun,
  takeSummary,
  writeConversation,
} from '../runner/core'
import type { Judged } from '../runner/core'
import type { SendMail } from '../email/outbound'
import type { Draft } from '../runner/events'
import { containerSandbox } from '../runner/sandbox'
import type { Sandbox } from '../runner/sandbox'
import { mailFor, replyToTurn } from './email'
import type { Env } from './env'
import { uploadBody } from './files'
import { notifierFor, ping, quoted, sessionUrl } from './notify'
import type { Notify } from './notify'
import { INTERCEPTS } from './outbound'
import type { OutboundProps } from './outbound'
import { store } from './store'

export interface RunnerInit {
  session: string
  site: string
  /** Who started the session, whoever's message starts the runner; each turn is its prompter's (`Store.turnPrompter`). */
  member: string
  proposalId: string
  branch: string
}

export interface RunnerState {
  init: RunnerInit
  /** Claude Code's own session id, so later turns `--resume` the conversation; a new one after a restart without it. */
  claudeSession: string
  /** The Claude Code session whose transcript is kept, as of the latest turn's end, for resuming it after a restart. */
  conversation: string | null
  phase: 'starting' | 'ready' | 'turn' | 'check' | 'failed'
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
  /** Whether the kept change set passed the site's checks, so a commit GitHub refused isn't checked again. */
  checked: boolean
  /** Why the session needs the member, shown while it waits for their next message; cleared when it comes. */
  blocked: string | null
  /**
   * The base the kept change set was collected against. A restart checks out the branch, moving the base past
   * whatever was committed; the kept set then counts as already in the checkout.
   */
  keptBase: string | null
  /** The last turn, if it was stopped: the next one tells the agent. */
  stopped: number | null
  active: Active | null
}

interface Active {
  turn: number
  /** The agent's fixes after failed checks so far; the current run is `runName(turn, fix)`. */
  fix: number
  /** The check running, by its index in `checksOf(site)`, in phase `check`. */
  check: number | null
  /** Bytes of the current run's output read. */
  offset: number
  /** The turn's next journal block. */
  seq: number
}

/** A request to stop a turn, stored apart from the state, which the step under way holds and saves. */
interface StopRequest {
  turn: number
  /** The member's email. */
  by: string
}

type State = RunnerState

const POLL_MS = 1_000
/** Storage keys of reads noted for the journal (`noteRead`), in the order they were noted. */
const READ_PREFIX = 'read:'
const IDLE_MS = 30 * 60_000
const READY_TRIES = 60
/** A kept file's parts, under SQLite's 2 MB row limit. */
const PART_BYTES = 1 << 20
/** A sandbox that keeps stopping isn't restarted forever. */
const MAX_RESTARTS = 5
/** The agent's tries at fixing a failed check, per turn, before the turn ends with its changes unproposed. */
const MAX_FIXES = 2
/** True once the entrypoint has added the interception CA to the system bundle (or found none to add). */
const READY = 'test -f /run/mis-ready'

type OutboundStub = (o: { props: OutboundProps }) => Fetcher

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** A turn's commit: the agent's summary (or the request's first line), then the member's request, quoted. */
export function commitMessage(subject: string, request: string, session: string, turn: number): string {
  const quote = request.trim().slice(0, 1_000).split('\n').map(l => (l ? `> ${l}` : '>')).join('\n')
  return `${subject}\n\nRequested in make-it-so session ${session}, turn ${turn}:\n\n${quote}\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n`
}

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
        conversation: null,
        phase: 'starting',
        baseSha: null,
        turnsRun: 0,
        agentTurns: 0,
        restarts: 0,
        restarted: false,
        committed: false,
        checked: false,
        blocked: null,
        keptBase: null,
        stopped: null,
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

    /**
     * Ask for a turn to be stopped, for `by`; false if the agent isn't on it. The turn's next step, due within a
     * second unless one is under way, does it.
     */
    async stop(turn: number, by: string): Promise<boolean> {
      const s = await this.ctx.storage.get<State>('state')
      if (!s || !(await store(this.env.DB).markStopping(s.init.session, turn))) return false
      await this.ctx.storage.put<StopRequest>('stop', { turn, by })
      return true
    }

    /**
     * Note a line in the journal from the sandbox's outbound proxy (a read of one of the org's sites), kept here until
     * the next blocks are appended: this object numbers the journal's blocks, so only it writes them.
     */
    async noteRead(text: string) {
      await this.ctx.storage.put<Draft>(`${READ_PREFIX}${String(Date.now()).padStart(15, '0')}-${String(this.reads++).padStart(9, '0')}`, {
        kind: 'tool',
        body: { text },
      })
    }

    /** Numbers reads noted in the same millisecond. */
    private reads = 0

    /** The request to stop `turn`, if there is one. */
    private async stopping(turn: number): Promise<StopRequest | null> {
      const r = await this.ctx.storage.get<StopRequest>('stop')
      return r?.turn === turn ? r : null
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
        if (s.restarted) {
          await restore(sb, this.kept())
          if (this.resumes(s)) await writeConversation(sb, s.claudeSession, this.keptConversation())
        }
        s.phase = 'ready'
        await this.save(s)
        await db.updateSession(id, { lifecycle: 'running', baseSha: s.baseSha })
      }

      if (s.phase === 'ready') {
        const turn = s.turnsRun + 1
        const claimed = await db.claimTurn(id, turn)
        if (!claimed) {
          await db.updateSession(id, {
            attention: s.blocked ? 'blocked' : 'attention',
            attentionMessage: s.blocked ?? 'Waiting for your next message',
            // Cleared at the turn's end, unless the object was evicted just then.
            activeTurn: null,
          })
          return
        }
        s.blocked = null
        const stop = await this.stopping(turn)
        if (stop) {
          s.active = { turn, fix: 0, check: null, offset: 0, seq: claimed.nextSeq }
          return this.endStopped(s, sb, stop, 'unstarted')
        }
        let content = claimed.content
        if (claimed.attachments.length) {
          const files = claimed.attachments.map(a => ({ name: a.name, type: a.type, size: a.size, open: () => uploadBody(this.env, s.init.site, a.id) }))
          content = [...content, ...(await placeUploads(sb, turn, files))]
        }
        const resumed = s.restarted && this.resumes(s)
        const notes: string[] = []
        if (s.stopped) notes.push(stopNote(await db.turnRequest(id, s.stopped)))
        if (resumed) notes.push(resumeNote(s.init.branch))
        else if (s.agentTurns === 0 && s.turnsRun > 0) {
          const earlier = await Promise.all(Array.from({ length: s.turnsRun }, (_, i) => db.turnRequest(id, i + 1)))
          notes.push(restartNote(s.init.branch, earlier, s.restarted))
        }
        content = [...notes.map(text => ({ type: 'text', text })), ...content]
        await startTurn(sb, { site, readable: config.readable, run: runName(turn), content, claudeSession: s.claudeSession, resume: s.agentTurns > 0 })
        s.active = { turn, fix: 0, check: null, offset: 0, seq: claimed.nextSeq }
        if (s.restarted) {
          const text = resumed
            ? `The sandbox had stopped, so make-it-so restarted it from ${s.init.branch}, and the agent continues this chat.`
            : `The sandbox had stopped, so make-it-so restarted it from ${s.init.branch}. The agent starts without this chat's earlier turns, but with their changes.`
          await this.append(s, [{ kind: 'status', body: { text, status: 'done' } }])
          s.restarted = false
        }
        s.stopped = null
        s.agentTurns += 1
        s.phase = 'turn'
        await this.save(s)
        await db.updateSession(id, { attention: 'ok', attentionMessage: null })
      }

      const a = s.active
      if (!a) throw new Error(`session ${id} in phase ${s.phase} with no active turn`)
      const stop = await this.stopping(a.turn)
      if (s.phase === 'check') return this.checking(s, sb, site, stop)

      if (stop) await stopRun(sb, `turn-${runName(a.turn, a.fix)}`)
      const p = await poll(sb, runName(a.turn, a.fix), a.offset)
      // A stopped agent's errors are about being stopped.
      const drafts: Draft[] = p.drafts.filter(d => !(stop && d.kind === 'status' && 'status' in d.body && d.body.status === 'error'))
      let judged: Judged | null = null
      let unchanged = false
      if (p.exit !== null) {
        if (p.exit !== 0 && !stop)
          drafts.push({ kind: 'status', body: { text: `The agent exited with status ${p.exit}: ${p.stderr.trim() || '(no output)'}`, status: 'error' } })
        judged = await collect(sb, site, s.baseSha!)
        const before = s.keptBase === s.baseSha ? this.kept() : []
        unchanged = (a.turn > 1 || a.fix > 0) && !judged.violations.length && sameChanges(before, judged.changes ?? [])
        // A fix's files are the turn's, listed already; the check that follows reports on it.
        // Half-done work isn't refused: the agent may have been about to undo what breaks a rule.
        if (judged.violations.length ? !stop : !a.fix) drafts.push(judgedDraft(judged, unchanged))
      }
      a.offset += p.consumed
      await this.append(s, drafts)

      if (!judged) {
        await this.save(s)
        await this.ctx.storage.setAlarm(Date.now() + POLL_MS)
        return
      }
      // The set kept before it stays.
      if (stop && judged.violations.length) return this.endStopped(s, sb, stop, 'refused')
      this.keep(judged)
      s.keptBase = s.baseSha
      if (!unchanged) {
        s.committed = false
        s.checked = false
      }
      await db.addEvent(s.init.proposalId, id, null, 'patch', {
        turn: a.turn,
        ...(a.fix ? { fix: a.fix } : {}),
        files: judged.entries.map(e => ({ path: e.path, status: e.status })),
        violations: judged.violations,
      })
      if (judged.violations.length) return this.endTurn(s, sb, 'make-it-so refused some of the changes')
      // An unchanged set already on the branch has nothing to commit; one whose commit failed is tried again.
      const settled = !judged.changes?.length || (unchanged && s.committed)
      if (stop) return this.endStopped(s, sb, stop, settled ? 'unchanged' : 'kept')
      if (settled) return this.endTurn(s, sb)
      if (!s.checked && checksOf(site).length) {
        await this.append(s, [checkDrafts.started(checksOf(site))])
        return this.startChecking(s, sb, site, 0)
      }
      await this.propose(s, site, sb)
      return this.endTurn(s, sb)
    }

    /** Start the turn's `i`th check, and poll for it. */
    private async startChecking(s: State, sb: Sandbox, site: SiteConfig, i: number) {
      const a = s.active!
      await startCheck(sb, runName(a.turn, a.fix), i, checksOf(site)[i])
      a.check = i
      s.phase = 'check'
      await this.save(s)
      await store(this.env.DB).updateSession(s.init.session, { attention: 'ok', attentionMessage: 'Checking that the site still works with these changes' })
      await this.ctx.storage.setAlarm(Date.now() + POLL_MS)
    }

    /**
     * A running check: once it passes, the next one, or with all passed, the commit. Once it fails, the agent gets
     * its output to fix, or, after `MAX_FIXES` tries, the turn ends with the changes kept but not proposed, as it
     * does when stopped.
     */
    private async checking(s: State, sb: Sandbox, site: SiteConfig, stop: StopRequest | null) {
      const a = s.active!
      const checks = checksOf(site)
      const i = a.check!
      const check = checks[i]
      if (!check) throw new SandboxError(`the site's checks changed while one ran`)
      const run = runName(a.turn, a.fix)
      if (stop) {
        await stopRun(sb, `check-${run}-${i}`)
        return this.endStopped(s, sb, stop, 'kept')
      }
      const r = await checkResult(sb, run, i)
      if (!r) {
        await this.ctx.storage.setAlarm(Date.now() + POLL_MS)
        return
      }
      if (r.exit === 0) {
        if (i + 1 < checks.length) return this.startChecking(s, sb, site, i + 1)
        s.checked = true
        await this.append(s, [checkDrafts.passed(checks)])
        await this.propose(s, site, sb)
        return this.endTurn(s, sb)
      }
      const fixing = a.fix < MAX_FIXES
      await this.append(s, [...checkDrafts.output(run, i, check, r), checkDrafts.failed(check, fixing)])
      if (!fixing) return this.endTurn(s, sb, `The site's ${check.name} fail with these changes: reply to have the agent try again`)
      a.fix += 1
      a.check = null
      a.offset = 0
      await startTurn(sb, {
        site,
        readable: config.readable,
        run: runName(a.turn, a.fix),
        content: [{ type: 'text', text: fixNote(check, r) }],
        claudeSession: s.claudeSession,
        resume: s.agentTurns > 0,
      })
      s.agentTurns += 1
      s.phase = 'turn'
      await this.save(s)
      await store(this.env.DB).updateSession(s.init.session, { attention: 'ok', attentionMessage: null })
      await this.ctx.storage.setAlarm(Date.now() + POLL_MS)
    }

    /** Add blocks to the active turn's journal, then the reads noted since the last. */
    private async append(s: State, drafts: Draft[]) {
      const a = s.active!
      const reads = await this.ctx.storage.list<Draft>({ prefix: READ_PREFIX })
      const all = [...drafts, ...reads.values()]
      await store(this.env.DB).appendBlocks(s.init.session, a.turn, a.seq, all)
      a.seq += all.length
      if (reads.size) await this.ctx.storage.delete([...reads.keys()])
    }

    /** Commit the kept change set, under the agent's summary of it if it left one, and say how that went. */
    private async propose(s: State, site: SiteConfig, sb: Sandbox) {
      const summary = await takeSummary(sb)
      const note = await this.commit(s, site, s.active!.turn, this.kept(), summary)
      s.committed = note.committed
      await this.append(s, [note.draft])
    }

    /** Finish a turn that was stopped, saying so to the member and, at the next turn, to the agent. */
    private async endStopped(s: State, sb: Sandbox, stop: StopRequest, left: Parameters<typeof stoppedDraft>[1]) {
      await this.append(s, [stoppedDraft(stop.by, left)])
      await store(this.env.DB).addEvent(s.init.proposalId, s.init.session, stop.by, 'stopped', { turn: stop.turn })
      s.stopped = stop.turn
      if (s.agentTurns > 0 && !(await hasConversation(sb, s.claudeSession))) {
        s.agentTurns = 0
        s.claudeSession = crypto.randomUUID()
      }
      return this.endTurn(s, sb)
    }

    /**
     * Finish the active turn, emailing it to a session started by email; a message sent during it starts the next.
     * `blocked`: what the member should know.
     */
    private async endTurn(s: State, sb: Sandbox, blocked: string | null = null) {
      const turn = s.active!.turn
      await this.keepConversation(s, sb)
      s.turnsRun = turn
      s.active = null
      s.phase = 'ready'
      s.blocked = blocked
      await this.save(s)
      await this.ctx.storage.delete('stop')
      await store(this.env.DB).updateSession(s.init.session, { activeTurn: null, attentionMessage: null })
      await this.emailTurn(s, turn)
      if (blocked) await this.pingAdmins(s, `Turn ${turn} ended blocked`, [quoted(blocked)])
      await this.ctx.storage.setAlarm(Date.now())
    }

    /** The turn's email reply, if the session is an email thread. A failure to send is logged, not the session's. */
    private async emailTurn(s: State, turn: number) {
      try {
        await replyToTurn(this.env, config, s.init.session, turn, this.mailer())
      } catch (e) {
        console.error('emailing turn failed', s.init.session, turn, e)
      }
    }

    /** How replies are sent; tests substitute a recorder. */
    protected mailer(): SendMail | null {
      return mailFor(this.env, config)
    }

    /** How admins are pinged; tests substitute a recorder. */
    protected notifier(): Notify | null {
      return notifierFor(this.env)
    }

    /** Ping the admins that `what` happened in this session: its site, member and title, `lines`, then its page. */
    private async pingAdmins(s: State, what: string, lines: string[] = []) {
      const { site, session: id, member } = s.init
      const title = (await store(this.env.DB).sessionById(id))?.title
      const url = sessionUrl(config, site, id)
      const head = `${what} on ${config.sites[site]?.name ?? site}, for ${member}: ${title ? quoted(title) : `session ${id}`}`
      await ping(this.notifier(), [head, ...lines, ...(url ? [`Session: ${url}`] : [])].join('\n'))
    }

    /** The container, started (with its egress intercepts) if it isn't running. Tests substitute a scripted one. */
    protected async sandbox(s: State): Promise<Sandbox> {
      const c = this.ctx.container
      if (!c)
        throw new SandboxError(
          'this deployment runs no sandbox containers (in local development, start Docker and run `MKIT_CONTAINERS=1 pnpm dev`)',
        )
      const sb = containerSandbox(c)
      if (c.running) return sb
      await this.restarting(s)

      const outbound = (this.ctx.exports as unknown as { Outbound: OutboundStub }).Outbound
      const props = (target: OutboundProps['target'], host?: string): { props: OutboundProps } => ({
        props: { target, site: s.init.site, session: s.init.session, member: s.init.member, ...(host ? { host } : {}) },
      })
      // Hosts first: the catch-alls registered after them would otherwise take precedence.
      for (const [host, target] of INTERCEPTS) await c.interceptOutboundHttps(host, outbound(props(target)))
      for (const host of config.readable) await c.interceptOutboundHttps(host, outbound(props('read', host)))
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
      // Without a kept conversation, a new Claude Code session.
      if (!this.resumes(s)) {
        s.agentTurns = 0
        s.claudeSession = crypto.randomUUID()
      }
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
    private async commit(s: State, site: SiteConfig, turn: number, changes: Change[], summary: string | null): Promise<{ draft: Draft; committed: boolean }> {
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
          author: await commitIdentity((await db.turnPrompter(id, turn)) ?? s.init.member, this.env.SESSION_SECRET),
          message: commitMessage(summary ?? subjectOf(request), request, id, turn),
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
          // The request that started the session, even when the PR opens at a later turn.
          const first = turn === 1 ? request : await db.turnRequest(id, 1)
          const quote = first.slice(0, 2_000).split('\n').map(l => `> ${l}`).join('\n')
          pr = await openPullRequest(gh, {
            repo,
            branch: proposal.branch,
            base: site.base,
            title: proposal.title ?? subjectOf(first),
            body: [
              `Requested by ${s.init.member.split('@')[0]} in make-it-so session \`${id}\`:`,
              quote,
              ...(preview ? [`Preview: ${preview}`] : []),
              'make-it-so commits each turn of the session to this branch.',
            ].join('\n\n'),
          })
          await db.recordCommit(proposal.id, { headSha: head!, previewUrl: preview, prNumber: pr.number })
          await db.addEvent(proposal.id, id, null, 'pr', { number: pr.number, url: pr.url })
          await this.pingAdmins(s, `Pull request #${pr.number} opened`, [pr.url, ...(preview ? [`Preview, once it builds: ${preview}`] : [])])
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
        await this.pingAdmins(s, 'GitHub refused a step', [quoted(e.message)])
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

    /** Whether a restart resumes the agent's conversation: one was kept for its current Claude Code session. */
    private resumes(s: State) {
      return s.conversation === s.claudeSession
    }

    /**
     * Keep the agent's conversation as of a turn's end, replacing the previous one, so a restart resumes it; none
     * if it can't be read (a failure is logged, not the session's). Stored in parts, like the kept change set.
     */
    private async keepConversation(s: State, sb: Sandbox) {
      let gzipped: Uint8Array | null = null
      try {
        gzipped = await readConversation(sb, s.claudeSession)
      } catch (e) {
        console.error('keeping the conversation failed', s.init.session, e)
      }
      const sql = this.conversationTable()
      sql.exec('DELETE FROM conversation')
      for (let at = 0, part = 0; gzipped && at < gzipped.length; at += PART_BYTES, part++)
        sql.exec('INSERT INTO conversation (part, content) VALUES (?, ?)', part, gzipped.slice(at, at + PART_BYTES).buffer)
      s.conversation = gzipped ? s.claudeSession : null
    }

    /** The kept conversation, gzipped (`keepConversation`). */
    private keptConversation(): Uint8Array {
      const parts = this.conversationTable()
        .exec<{ content: ArrayBuffer }>('SELECT content FROM conversation ORDER BY part')
        .toArray()
        .map(r => new Uint8Array(r.content))
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
      let at = 0
      for (const p of parts) {
        all.set(p, at)
        at += p.length
      }
      return all
    }

    private conversationTable() {
      const sql = this.ctx.storage.sql
      sql.exec('CREATE TABLE IF NOT EXISTS conversation (part INTEGER PRIMARY KEY, content BLOB NOT NULL)')
      return sql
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
      await db.updateSession(s.init.session, { lifecycle: 'error', attention: 'blocked', attentionMessage: message.slice(0, 500), activeTurn: null })
      s.phase = 'failed'
      await this.save(s)
      await this.emailTurn(s, turn)
      await this.pingAdmins(s, 'Session failed', [quoted(message)])
      // Nothing more will run in it; its last judged changes are kept here.
      if (this.ctx.container?.running) await this.ctx.container.destroy()
    }
  }
}

export type Runner = InstanceType<ReturnType<typeof runnerClass>>
