/** make-it-so's D1 tables (`migrations/`): proposals, sessions, the chat journal, proposal events, usage. */
import { branchFor, newId } from '../ids'
import type { Block, EmailThread, HeldReply, HoldDecision, HoldReason, Lifecycle, Participant, Proposal, ProposalEvent, ProposalStatus, ReplyDecision, Session, SessionUsage } from '../types'
import type { Draft } from '../runner/events'
import type { Attachment } from '../uploads'
import type { Usage } from '../usage'

const now = () => Math.floor(Date.now() / 1000)

interface ProposalRow {
  id: string
  site: string
  created_by: string
  created_at: number
  updated_at: number
  title: string | null
  status: ProposalStatus
  branch: string
  pr_number: number | null
  head_sha: string | null
  preview_url: string | null
  summary: string | null
}

interface SessionRow {
  id: string
  site: string
  proposal_id: string
  created_by: string
  created_at: number
  updated_at: number
  title: string | null
  lifecycle: Lifecycle
  attention: Session['attention']
  attention_message: string | null
  visibility: Session['visibility']
  base_sha: string | null
  active_turn: number | null
}

interface BlockRow {
  session_id: string
  turn: number
  seq: number
  kind: Block['kind']
  author: string | null
  body: string
  created_at: number
}

const proposal = (r: ProposalRow): Proposal => ({
  id: r.id,
  site: r.site,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  title: r.title,
  status: r.status,
  branch: r.branch,
  prNumber: r.pr_number,
  headSha: r.head_sha,
  previewUrl: r.preview_url,
  summary: r.summary,
})

const session = (r: SessionRow): Session => ({
  id: r.id,
  site: r.site,
  proposalId: r.proposal_id,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  title: r.title,
  lifecycle: r.lifecycle,
  attention: r.attention,
  attentionMessage: r.attention_message,
  visibility: r.visibility,
  baseSha: r.base_sha,
  activeTurn: r.active_turn,
})

const block = (r: BlockRow): Block => ({
  sessionId: r.session_id,
  turn: r.turn,
  seq: r.seq,
  kind: r.kind,
  author: r.author,
  body: JSON.parse(r.body),
  createdAt: r.created_at,
})

/** A member looking at a site, and whether they publish it (which shows them everything on it). */
export interface Viewer {
  email: string
  publisher: boolean
}

const ALL = { sql: '', args: [] as string[] }

/** Most people a session can have, its starter included: CC'ing a mailing list mustn't fan its replies out. */
export const MAX_PARTICIPANTS = 10

const PARTICIPANT = 'EXISTS (SELECT 1 FROM session_participants sp WHERE sp.session_id = s.id AND sp.email = ?)'

/** A session: its participants and the site's publishers while it's a draft; everyone with a role on the site once published. */
const sessionVisible = (v: Viewer) => (v.publisher ? ALL : { sql: ` AND (s.visibility = 'org' OR ${PARTICIPANT})`, args: [v.email] })

/**
 * A proposal without a PR yet (`draft`) is as private as its sessions, since its title can carry request text: its
 * creator, publishers, and anyone who can see one of its sessions. Once it has a PR, everyone with a role on the site.
 */
const proposalVisible = (v: Viewer) =>
  v.publisher
    ? ALL
    : {
        sql: ` AND (p.status != 'draft' OR p.created_by = ? OR EXISTS (SELECT 1 FROM sessions s WHERE s.proposal_id = p.id AND (s.visibility = 'org' OR ${PARTICIPANT})))`,
        args: [v.email, v.email],
      }

export interface NewSession {
  site: string
  viewer: Viewer
  title: string | null
  /** The first user message, if the session starts with one. */
  prompt: string | null
  /** Uploads attached to the first message (`attachable`). */
  attachments?: Attachment[]
  /** Continue an existing proposal; otherwise start one. */
  proposalId?: string
}

/** A user block's body: the member's text, and the files attached to it. */
const messageBody = (text: string, attachments: Attachment[]) => (attachments.length ? { text, attachments } : { text })

interface HeldReplyRow {
  id: string
  session_id: string
  sender: string
  body: string
  status: HeldReply['status']
  reason: HoldReason
  created_at: number
}

const heldReply = (r: HeldReplyRow): HeldReply => {
  const body = JSON.parse(r.body) as { text: string; attachments?: Attachment[] }
  return {
    id: r.id,
    sessionId: r.session_id,
    sender: r.sender,
    text: body.text,
    attachments: body.attachments ?? [],
    status: r.status,
    reason: r.reason,
    createdAt: r.created_at,
  }
}

/** How the agent tells who wrote a message: any but the starter's begins with this line. */
export const fromLine = (author: string) => `[From ${author}]`


export function store(db: D1Database, ids: () => string = newId) {
  /** Attach uploads to their session; `attachable` checked that they're free. */
  const attachStatements = (attachments: Attachment[], sessionId: string) =>
    attachments.map(a => db.prepare('UPDATE uploads SET session_id = ? WHERE id = ? AND session_id IS NULL').bind(sessionId, a.id))

  return {
    /** Record an upload whose file is in R2 (`files.ts`'s `saveUpload`). */
    async addUpload(u: { id: string; site: string; member: string; name: string; type: string; size: number }): Promise<Attachment> {
      await db
        .prepare('INSERT INTO uploads (id, site, member, name, type, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(u.id, u.site, u.member, u.name, u.type, u.size, now())
        .run()
      return { id: u.id, name: u.name, type: u.type, size: u.size }
    },

    async countUploadsSince(site: string, member: string, since: number): Promise<number> {
      const r = await db
        .prepare('SELECT COUNT(*) AS n FROM uploads WHERE site = ? AND member = ? AND created_at >= ?')
        .bind(site, member, since)
        .first<{ n: number }>()
      return r?.n ?? 0
    },

    /** The member's uploads with these ids, in order, if each is theirs, on this site, and not yet attached; else null. */
    async attachable(uploadIds: string[], site: string, member: string): Promise<Attachment[] | null> {
      if (!uploadIds.length) return []
      const { results } = await db
        .prepare(
          `SELECT id, name, type, size FROM uploads
           WHERE site = ? AND member = ? AND session_id IS NULL AND id IN (${uploadIds.map(() => '?').join(', ')})`,
        )
        .bind(site, member, ...uploadIds)
        .all<Attachment>()
      const byId = new Map(results.map(r => [r.id, r]))
      const found = uploadIds.map(id => byId.get(id))
      return found.every(a => a !== undefined) && new Set(uploadIds).size === uploadIds.length ? (found as Attachment[]) : null
    },

    /** An upload's owner and session, to decide who may see it; null if it isn't on this site. */
    async uploadInfo(id: string, site: string): Promise<{ member: string; sessionId: string | null; name: string; type: string } | null> {
      const r = await db
        .prepare('SELECT member, session_id, name, type FROM uploads WHERE id = ? AND site = ?')
        .bind(id, site)
        .first<{ member: string; session_id: string | null; name: string; type: string }>()
      return r ? { member: r.member, sessionId: r.session_id, name: r.name, type: r.type } : null
    },

    /** The file of an upload from before R2 (migration 0007); null for later ones, whose files are in R2. */
    async uploadDataInD1(id: string): Promise<Uint8Array<ArrayBuffer> | null> {
      const r = await db.prepare('SELECT data FROM uploads WHERE id = ?').bind(id).first<{ data: ArrayBuffer | number[] | null }>()
      // D1 returns BLOBs as arrays of numbers.
      return r?.data ? new Uint8Array(r.data) : null
    },

    async countProposalsSince(site: string, member: string, since: number): Promise<number> {
      const r = await db
        .prepare('SELECT COUNT(*) AS n FROM proposals WHERE site = ? AND created_by = ? AND created_at >= ?')
        .bind(site, member, since)
        .first<{ n: number }>()
      return r?.n ?? 0
    },

    /** Null both when there's no such proposal and when the viewer may not see it, so ids can't be probed. */
    async getProposal(id: string, site: string, viewer: Viewer): Promise<Proposal | null> {
      const vis = proposalVisible(viewer)
      const r = await db
        .prepare(`SELECT p.* FROM proposals p WHERE p.id = ? AND p.site = ?${vis.sql}`)
        .bind(id, site, ...vis.args)
        .first<ProposalRow>()
      return r ? proposal(r) : null
    },

    async listProposals(site: string, viewer: Viewer, limit = 50): Promise<Proposal[]> {
      const vis = proposalVisible(viewer)
      const { results } = await db
        .prepare(`SELECT p.* FROM proposals p WHERE p.site = ?${vis.sql} ORDER BY p.updated_at DESC, p.id LIMIT ?`)
        .bind(site, ...vis.args, limit)
        .all<ProposalRow>()
      return results.map(proposal)
    },

    /** Start a session, and its proposal unless it continues one. One batch, so neither exists without the other. */
    async createSession(n: NewSession): Promise<{ session: Session; proposal: Proposal }> {
      const t = now()
      const sessionId = ids()
      const stmts: D1PreparedStatement[] = []
      let p: Proposal
      const member = n.viewer.email
      if (n.proposalId) {
        const existing = await this.getProposal(n.proposalId, n.site, n.viewer)
        if (!existing) throw new Error(`no proposal ${n.proposalId} on ${n.site} for ${member}`)
        p = { ...existing, updatedAt: t }
        stmts.push(db.prepare('UPDATE proposals SET updated_at = ? WHERE id = ?').bind(t, p.id))
      } else {
        const id = ids()
        p = {
          id,
          site: n.site,
          createdBy: member,
          createdAt: t,
          updatedAt: t,
          title: n.title,
          status: 'draft',
          branch: branchFor(id),
          prNumber: null,
          headSha: null,
          previewUrl: null,
          summary: null,
        }
        stmts.push(
          db
            .prepare(
              'INSERT INTO proposals (id, site, created_by, created_at, updated_at, title, status, branch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            )
            .bind(p.id, p.site, p.createdBy, t, t, p.title, p.status, p.branch),
          db
            .prepare("INSERT INTO proposal_events (proposal_id, created_at, actor, kind) VALUES (?, ?, ?, 'created')")
            .bind(p.id, t, member),
        )
      }
      const s: Session = {
        id: sessionId,
        site: n.site,
        proposalId: p.id,
        createdBy: member,
        createdAt: t,
        updatedAt: t,
        title: n.title,
        lifecycle: 'created',
        attention: 'ok',
        attentionMessage: null,
        visibility: 'draft',
        baseSha: null,
        activeTurn: null,
      }
      stmts.push(
        db
          .prepare(
            "INSERT INTO sessions (id, site, proposal_id, created_by, created_at, updated_at, title, lifecycle) VALUES (?, ?, ?, ?, ?, ?, ?, 'created')",
          )
          .bind(s.id, s.site, s.proposalId, s.createdBy, t, t, s.title),
        db
          .prepare("INSERT INTO session_participants (session_id, email, via, added_by, added_at) VALUES (?, ?, 'starter', NULL, ?)")
          .bind(s.id, member, t),
        db
          .prepare("INSERT INTO proposal_events (proposal_id, session_id, created_at, actor, kind) VALUES (?, ?, ?, ?, 'session')")
          .bind(p.id, s.id, t, member),
      )
      if (n.prompt || n.attachments?.length)
        stmts.push(
          db
            .prepare("INSERT INTO journal (session_id, turn, seq, kind, author, body, created_at) VALUES (?, 1, 0, 'user', ?, ?, ?)")
            .bind(s.id, member, JSON.stringify(messageBody(n.prompt ?? '', n.attachments ?? [])), t),
          ...attachStatements(n.attachments ?? [], s.id),
        )
      await db.batch(stmts)
      return { session: s, proposal: p }
    },

    async listSessions(site: string, viewer: Viewer, limit = 50): Promise<Session[]> {
      const vis = sessionVisible(viewer)
      const { results } = await db
        .prepare(`SELECT s.* FROM sessions s WHERE s.site = ?${vis.sql} ORDER BY s.updated_at DESC, s.id LIMIT ?`)
        .bind(site, ...vis.args, limit)
        .all<SessionRow>()
      return results.map(session)
    },

    /** Null both when there's no such session and when the viewer may not see it, so ids can't be probed. */
    async getSession(id: string, site: string, viewer: Viewer): Promise<Session | null> {
      const vis = sessionVisible(viewer)
      const r = await db
        .prepare(`SELECT s.* FROM sessions s WHERE s.id = ? AND s.site = ?${vis.sql}`)
        .bind(id, site, ...vis.args)
        .first<SessionRow>()
      return r ? session(r) : null
    },

    /** A session's participants, its starter first, then in the order they joined. */
    async participants(sessionId: string): Promise<Participant[]> {
      const { results } = await db
        .prepare(
          "SELECT email, via, added_by, added_at FROM session_participants WHERE session_id = ? ORDER BY via = 'starter' DESC, added_at, rowid",
        )
        .bind(sessionId)
        .all<{ email: string; via: Participant['via']; added_by: string | null; added_at: number }>()
      return results.map(r => ({ email: r.email, via: r.via, addedBy: r.added_by, addedAt: r.added_at }))
    },

    /**
     * Add people to a session, as far as `MAX_PARTICIPANTS` allows; those already in it are left as they joined.
     * Returns who was added, in order.
     */
    async addParticipants(sessionId: string, emails: string[], via: 'email' | 'web', addedBy: string): Promise<string[]> {
      const current = new Set((await this.participants(sessionId)).map(p => p.email))
      const fresh = [...new Set(emails.map(e => e.toLowerCase()))].filter(e => !current.has(e)).slice(0, Math.max(0, MAX_PARTICIPANTS - current.size))
      if (!fresh.length) return []
      const t = now()
      await db.batch(
        fresh.map(e =>
          db
            .prepare('INSERT OR IGNORE INTO session_participants (session_id, email, via, added_by, added_at) VALUES (?, ?, ?, ?, ?)')
            .bind(sessionId, e, via, addedBy, t),
        ),
      )
      return fresh
    },

    async removeParticipant(sessionId: string, email: string): Promise<boolean> {
      const r = await db.prepare('DELETE FROM session_participants WHERE session_id = ? AND email = ?').bind(sessionId, email).run()
      return r.meta.changes > 0
    },

    /**
     * Who prompted a turn: the author of its first message. Without `turn`, the latest the agent has started on, as
     * `recordUsage` counts model calls against. Null before any.
     */
    async turnPrompter(sessionId: string, turn?: number): Promise<string | null> {
      const r = await db
        .prepare(
          `SELECT author FROM journal WHERE session_id = ?1 AND kind = 'user' AND author IS NOT NULL
             AND turn = COALESCE(?2, (SELECT MAX(turn) FROM journal WHERE session_id = ?1 AND kind <> 'user'))
           ORDER BY seq LIMIT 1`,
        )
        .bind(sessionId, turn ?? null)
        .first<{ author: string }>()
      return r?.author ?? null
    },

    async journal(sessionId: string): Promise<Block[]> {
      const { results } = await db
        .prepare('SELECT * FROM journal WHERE session_id = ? ORDER BY turn, seq')
        .bind(sessionId)
        .all<BlockRow>()
      return results.map(block)
    },

    async events(proposalId: string): Promise<ProposalEvent[]> {
      const { results } = await db
        .prepare('SELECT kind, actor, session_id, created_at, detail FROM proposal_events WHERE proposal_id = ? ORDER BY id')
        .bind(proposalId)
        .all<{ kind: string; actor: string | null; session_id: string | null; created_at: number; detail: string | null }>()
      return results.map(r => ({ kind: r.kind, actor: r.actor, sessionId: r.session_id, createdAt: r.created_at, detail: r.detail }))
    },

    /** A proposal by id, for make-it-so's own use (no viewer). */
    async proposalById(id: string): Promise<Proposal | null> {
      const r = await db.prepare('SELECT * FROM proposals WHERE id = ?').bind(id).first<ProposalRow>()
      return r ? proposal(r) : null
    },

    /** What the member asked for in a turn: its messages' text, in order. */
    async turnRequest(sessionId: string, turn: number): Promise<string> {
      const { results } = await db
        .prepare("SELECT body FROM journal WHERE session_id = ? AND turn = ? AND kind = 'user' ORDER BY seq")
        .bind(sessionId, turn)
        .all<{ body: string }>()
      return results
        .map(r => (JSON.parse(r.body) as { text?: unknown }).text)
        .filter((t): t is string => typeof t === 'string')
        .join('\n\n')
    },

    /** The proposal's branch moved to `headSha`; with `pr`, its PR is open. */
    async recordCommit(id: string, c: { headSha: string; previewUrl: string | null; prNumber?: number }) {
      await db
        .prepare(
          `UPDATE proposals SET head_sha = ?, preview_url = ?, updated_at = ?,
             pr_number = COALESCE(?, pr_number), status = CASE WHEN ? IS NOT NULL AND status = 'draft' THEN 'open' ELSE status END
           WHERE id = ?`,
        )
        .bind(c.headSha, c.previewUrl, now(), c.prNumber ?? null, c.prNumber ?? null, id)
        .run()
    },

    /** The next free block number in a turn of the journal. */
    async nextSeq(sessionId: string, turn: number): Promise<number> {
      const row = await db
        .prepare('SELECT COALESCE(MAX(seq) + 1, 0) AS next FROM journal WHERE session_id = ? AND turn = ?')
        .bind(sessionId, turn)
        .first<{ next: number }>()
      return row?.next ?? 0
    },

    /** Append blocks from `seq` on. Idempotent: a block already written at a (turn, seq) is kept, as in Loom. */
    async appendBlocks(sessionId: string, turn: number, seq: number, drafts: Draft[]) {
      if (!drafts.length) return
      const t = now()
      await db.batch([
        ...drafts.map((d, i) =>
          db
            .prepare('INSERT OR IGNORE INTO journal (session_id, turn, seq, kind, author, body, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)')
            .bind(sessionId, turn, seq + i, d.kind, JSON.stringify(d.body), t),
        ),
        db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').bind(t, sessionId),
      ])
    },

    /**
     * A member's message, in the turn the agent will take it in: the latest turn while the agent hasn't started on
     * it (only messages so far), else a new one. One statement, so it serializes with `claimTurn`: a message lands
     * either before the agent's start marker, and is part of that turn, or in the next.
     */
    async addMessage(sessionId: string, author: string, text: string, attachments: Attachment[] = []): Promise<{ turn: number; seq: number }> {
      const row = await db
        .prepare(
          `INSERT INTO journal (session_id, turn, seq, kind, author, body, created_at)
           SELECT ?1, t, (SELECT COALESCE(MAX(seq) + 1, 0) FROM journal WHERE session_id = ?1 AND turn = t), 'user', ?2, ?3, ?4
           FROM (
             SELECT CASE
               WHEN m = 0 THEN 1
               WHEN EXISTS (SELECT 1 FROM journal WHERE session_id = ?1 AND turn = m AND kind <> 'user') THEN m + 1
               ELSE m
             END AS t
             FROM (SELECT COALESCE(MAX(turn), 0) AS m FROM journal WHERE session_id = ?1)
           )
           RETURNING turn, seq`,
        )
        .bind(sessionId, author, JSON.stringify(messageBody(text, attachments)), now())
        .first<{ turn: number; seq: number }>()
      if (!row) throw new Error(`no journal row written for session ${sessionId}`)
      await db.batch([db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').bind(now(), sessionId), ...attachStatements(attachments, sessionId)])
      return row
    },

    /**
     * Start the agent on a turn: in one transaction, mark it started (a status block after its messages) and read
     * the messages, as content for the agent; it's then the session's active turn. Null while the turn has no messages. Claiming a claimed turn changes
     * nothing and returns the same messages, so a retried step is safe.
     */
    async claimTurn(sessionId: string, turn: number): Promise<{ content: unknown[]; attachments: Attachment[]; nextSeq: number } | null> {
      const [, all] = await db.batch<{ seq: number; kind: Block['kind']; body: string; author: string | null; starter: string }>([
        db
          .prepare(
            `INSERT INTO journal (session_id, turn, seq, kind, author, body, created_at)
             SELECT ?1, ?2, (SELECT MAX(seq) + 1 FROM journal WHERE session_id = ?1 AND turn = ?2), 'status', NULL, ?3, ?4
             WHERE EXISTS (SELECT 1 FROM journal WHERE session_id = ?1 AND turn = ?2 AND kind = 'user')
               AND NOT EXISTS (SELECT 1 FROM journal WHERE session_id = ?1 AND turn = ?2 AND kind <> 'user')`,
          )
          .bind(sessionId, turn, JSON.stringify({ text: 'The agent is working on it.', status: 'working' }), now()),
        db
          .prepare(
            'SELECT j.seq, j.kind, j.body, j.author, s.created_by AS starter FROM journal j JOIN sessions s ON s.id = j.session_id WHERE j.session_id = ? AND j.turn = ? ORDER BY j.seq',
          )
          .bind(sessionId, turn),
        db
          .prepare("UPDATE sessions SET active_turn = ?2 WHERE id = ?1 AND EXISTS (SELECT 1 FROM journal WHERE session_id = ?1 AND turn = ?2 AND kind <> 'user')")
          .bind(sessionId, turn),
      ])
      const rows = all.results
      const started = rows.findIndex(r => r.kind !== 'user')
      if (started <= 0) return null
      const messages = rows.slice(0, started).map(r => ({
        body: JSON.parse(r.body) as { text?: unknown; content?: unknown; attachments?: Attachment[] },
        from: r.author && r.author !== r.starter ? r.author : null,
      }))
      const bodies = messages.map(m => m.body)
      const content = messages.flatMap(({ body, from }) => {
        const own = Array.isArray(body.content)
          ? (body.content as unknown[])
          : typeof body.text === 'string' && body.text
            ? [{ type: 'text', text: body.text }]
            : []
        // Others can take part (`specs/session-participants.md`): the agent is told who wrote what.
        return from && own.length ? [{ type: 'text', text: fromLine(from) }, ...own] : own
      })
      return { content, attachments: bodies.flatMap(b => b.attachments ?? []), nextSeq: rows[rows.length - 1].seq + 1 }
    },

    async updateSession(
      sessionId: string,
      patch: { lifecycle?: Lifecycle; baseSha?: string; attention?: Session['attention']; attentionMessage?: string | null; activeTurn?: null },
    ) {
      const cols: Record<string, unknown> = {
        lifecycle: patch.lifecycle,
        base_sha: patch.baseSha,
        attention: patch.attention,
        attention_message: patch.attentionMessage,
        active_turn: patch.activeTurn,
      }
      const set = Object.entries(cols).filter(([, v]) => v !== undefined)
      await db
        .prepare(`UPDATE sessions SET ${[...set.map(([k]) => `${k} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`)
        .bind(...set.map(([, v]) => v), now(), sessionId)
        .run()
    },

    /** Say the agent is being stopped, if `turn` is the one it's on; otherwise false, changing nothing. */
    async markStopping(sessionId: string, turn: number): Promise<boolean> {
      const r = await db
        .prepare("UPDATE sessions SET attention_message = 'Stopping the agent', updated_at = ? WHERE id = ? AND active_turn = ?")
        .bind(now(), sessionId, turn)
        .run()
      return r.meta.changes > 0
    },

    async addEvent(proposalId: string, sessionId: string | null, actor: string | null, kind: string, detail: unknown) {
      await db
        .prepare('INSERT INTO proposal_events (proposal_id, session_id, created_at, actor, kind, detail) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(proposalId, sessionId, now(), actor, kind, detail == null ? null : JSON.stringify(detail))
        .run()
    },

    /** A session by id alone, for the controller's own use (email threading); members go through `getSession`. */
    async sessionById(id: string): Promise<Session | null> {
      const r = await db.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first<SessionRow>()
      return r ? session(r) : null
    },

    /** The session an email thread is, if it's one. */
    async emailThread(sessionId: string): Promise<EmailThread | null> {
      const r = await db
        .prepare('SELECT session_id, member, subject, status, verified, decision FROM email_threads WHERE session_id = ?')
        .bind(sessionId)
        .first<{ session_id: string; member: string; subject: string; status: EmailThread['status']; verified: number; decision: HoldDecision | null }>()
      return r ? { sessionId: r.session_id, member: r.member, subject: r.subject, status: r.status, verified: r.verified === 1, decision: r.decision } : null
    },

    async addEmailThread(t: { sessionId: string; member: string; subject: string; held?: boolean; verified?: boolean }) {
      await db
        .prepare('INSERT INTO email_threads (session_id, member, subject, created_at, status, verified) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(t.sessionId, t.member, t.subject, now(), t.held ? 'held' : 'open', t.verified === false ? 0 : 1)
        .run()
    },

    /** Threads and replies held on a site since `since`: a cap on how many a day can ask for an admin. */
    async countHeldSince(site: string, since: number): Promise<number> {
      const r = await db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM email_threads t JOIN sessions s ON s.id = t.session_id
              WHERE s.site = ?1 AND t.created_at >= ?2 AND (t.status = 'held' OR t.decision IS NOT NULL))
           + (SELECT COUNT(*) FROM email_held_replies r JOIN sessions s ON s.id = r.session_id WHERE s.site = ?1 AND r.created_at >= ?2) AS n`,
        )
        .bind(site, since)
        .first<{ n: number }>()
      return r?.n ?? 0
    },

    /** Hold a reply for an admin, attaching its files to the session (`migrations/0006_held_replies.sql`). */
    async holdReply(h: { sessionId: string; sender: string; text: string; attachments: Attachment[]; reason: HoldReason }): Promise<HeldReply> {
      const reply: HeldReply = { id: ids(), status: 'held', createdAt: now(), ...h }
      await db.batch([
        db
          .prepare('INSERT INTO email_held_replies (id, session_id, sender, body, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(reply.id, h.sessionId, h.sender, JSON.stringify(messageBody(h.text, h.attachments)), h.reason, reply.createdAt),
        ...attachStatements(h.attachments, h.sessionId),
      ])
      return reply
    },

    async heldReply(id: string): Promise<HeldReply | null> {
      const r = await db.prepare('SELECT * FROM email_held_replies WHERE id = ?').bind(id).first<HeldReplyRow>()
      return r && heldReply(r)
    },

    /** A session's replies still waiting for an admin, oldest first. */
    async heldReplies(sessionId: string): Promise<HeldReply[]> {
      const { results } = await db
        .prepare("SELECT * FROM email_held_replies WHERE session_id = ? AND status = 'held' ORDER BY created_at, rowid")
        .bind(sessionId)
        .all<HeldReplyRow>()
      return results.map(heldReply)
    },

    /** An admin's decision on a held reply; false if it isn't held (another admin decided first). */
    async decideReply(id: string, decision: ReplyDecision, by: string): Promise<boolean> {
      const r = await db
        .prepare("UPDATE email_held_replies SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'held'")
        .bind(decision === 'use' ? 'used' : 'discarded', by, now(), id)
        .run()
      return r.meta.changes > 0
    },

    /** An admin's decision on a held thread; false if it isn't held (another admin decided first). */
    async decideHold(sessionId: string, decision: HoldDecision, by: string): Promise<boolean> {
      const r = await db
        .prepare("UPDATE email_threads SET status = ?, decision = ?, decided_by = ?, decided_at = ? WHERE session_id = ? AND status = 'held'")
        .bind(decision === 'reject' ? 'rejected' : 'open', decision, by, now(), sessionId)
        .run()
      return r.meta.changes > 0
    },

    /**
     * Record a message in or out of a session's thread. False if its Message-ID was recorded already: a message
     * delivered twice is taken once.
     */
    async addEmailMessage(m: { messageId: string; sessionId: string; direction: 'in' | 'out'; turn?: number }): Promise<boolean> {
      const r = await db
        .prepare('INSERT INTO email_messages (message_id, session_id, direction, turn, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .bind(m.messageId, m.sessionId, m.direction, m.turn ?? null, now())
        .run()
      return r.meta.changes > 0
    },

    /** Whether the session's thread has had its reply for `turn`. */
    async emailReplied(sessionId: string, turn: number): Promise<boolean> {
      const r = await db.prepare("SELECT 1 FROM email_messages WHERE session_id = ? AND direction = 'out' AND turn = ?").bind(sessionId, turn).first()
      return r !== null
    },

    async hasEmailMessage(messageId: string): Promise<boolean> {
      return (await db.prepare('SELECT 1 FROM email_messages WHERE message_id = ?').bind(messageId).first()) !== null
    },

    /** The session whose thread has any of these Message-IDs, the latest first. */
    async sessionForMessages(messageIds: string[]): Promise<string | null> {
      if (!messageIds.length) return null
      const r = await db
        .prepare(`SELECT session_id FROM email_messages WHERE message_id IN (${messageIds.map(() => '?').join(', ')}) ORDER BY created_at DESC LIMIT 1`)
        .bind(...messageIds)
        .first<{ session_id: string }>()
      return r?.session_id ?? null
    },

    /** A thread's Message-IDs, oldest first: a reply's `References`. */
    async emailMessageIds(sessionId: string, limit = 20): Promise<string[]> {
      const { results } = await db
        .prepare('SELECT message_id FROM (SELECT message_id, created_at, rowid FROM email_messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?) ORDER BY created_at, rowid')
        .bind(sessionId, limit)
        .all<{ message_id: string }>()
      return results.map(r => r.message_id)
    },

    async sessionUsage(sessionId: string): Promise<SessionUsage> {
      const [all, turns] = await db.batch<{ turn: number | null; calls: number; cost: number }>([
        db.prepare('SELECT NULL AS turn, COUNT(*) AS calls, COALESCE(SUM(cost_microusd), 0) AS cost FROM usage WHERE session_id = ?').bind(sessionId),
        db
          .prepare('SELECT turn, COUNT(*) AS calls, COALESCE(SUM(cost_microusd), 0) AS cost FROM usage WHERE session_id = ? AND turn IS NOT NULL GROUP BY turn ORDER BY turn')
          .bind(sessionId),
      ])
      const row = all.results[0]
      return {
        calls: row?.calls ?? 0,
        costMicroUsd: row?.cost ?? 0,
        turns: turns.results.map(r => ({ turn: r.turn!, costMicroUsd: r.cost })),
      }
    },

    /** A member's estimated model spend on a site since `since`, in millionths of a dollar. */
    async spentSince(member: string, site: string, since: number): Promise<number> {
      const row = await db
        .prepare('SELECT COALESCE(SUM(cost_microusd), 0) AS spent FROM usage WHERE member = ? AND site = ? AND created_at >= ?')
        .bind(member, site, since)
        .first<{ spent: number }>()
      return row?.spent ?? 0
    },

    /**
     * A model call's usage, against the session's turn under way: the latest that make-it-so has claimed (one with more
     * than the member's messages), since a message for the next turn can arrive during it. Null before the first.
     */
    async recordUsage(r: { member: string; site: string; sessionId: string; usage: Usage; costMicroUsd: number | null }) {
      const u = r.usage
      await db
        .prepare(
          `INSERT INTO usage (member, site, session_id, turn, created_at, model, input_tokens, output_tokens,
             cache_read_tokens, cache_write_tokens, cost_microusd)
           VALUES (?1, ?2, ?3, (SELECT MAX(turn) FROM journal WHERE session_id = ?3 AND kind <> 'user'), ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
        )
        .bind(
          r.member,
          r.site,
          r.sessionId,
          now(),
          u.model,
          u.inputTokens,
          u.outputTokens,
          u.cacheReadTokens,
          u.cacheWrite5mTokens + u.cacheWrite1hTokens,
          r.costMicroUsd,
        )
        .run()
    },
  }
}

export type Store = ReturnType<typeof store>
