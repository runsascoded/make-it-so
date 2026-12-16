/** Shapes the controller's API returns, shared by the Worker and the UI. */
import type { Role } from './scopes'
import type { Attachment } from './uploads'

export type ProposalStatus = 'draft' | 'open' | 'approved' | 'merged' | 'published' | 'closed'
export type Lifecycle = 'created' | 'running' | 'suspended' | 'done' | 'error' | 'archived'

export interface Proposal {
  id: string
  site: string
  createdBy: string
  createdAt: number
  updatedAt: number
  title: string | null
  status: ProposalStatus
  branch: string
  prNumber: number | null
  headSha: string | null
  previewUrl: string | null
  summary: string | null
}

export interface Session {
  id: string
  site: string
  proposalId: string
  createdBy: string
  createdAt: number
  updatedAt: number
  title: string | null
  lifecycle: Lifecycle
  attention: 'ok' | 'attention' | 'blocked'
  attentionMessage: string | null
  visibility: 'draft' | 'org'
  baseSha: string | null
  /** The turn its agent is on; null while it waits. A later turn's messages may be waiting behind it. */
  activeTurn: number | null
}

export interface Block {
  sessionId: string
  turn: number
  seq: number
  kind: 'user' | 'agent' | 'tool' | 'permission' | 'status'
  author: string | null
  body: unknown
  createdAt: number
}

/** A session's model use so far, as make-it-so's outbound proxy metered it. */
/** A session started by email (`specs/email-sessions.md`): its thread, and an admin's decision if it was held. */
export interface EmailThread {
  sessionId: string
  member: string
  subject: string
  /** `held` until an admin decides on it; `open` once its agent may run; `rejected`. */
  status: 'held' | 'open' | 'rejected'
  /** Whether the first message's `From:` was verified (`senderVerified` in `src/email/inbound.ts`). */
  verified: boolean
  /** An admin's decision on a held thread: run this thread, admit its sender, or reject it. */
  decision: HoldDecision | null
}

export type HoldDecision = 'thread' | 'sender' | 'reject'

/**
 * Why an emailed reply waits for an admin: Cloudflare couldn't verify its `From:`, its sender may not prompt the
 * session (`sessions.prompters`), or they aren't part of it.
 */
export type HoldReason = 'unverified' | 'not-a-prompter' | 'not-a-participant'

/** A reply on an email thread that waits for an admin (`HoldReason`): the message it would be, if used. */
export interface HeldReply {
  id: string
  sessionId: string
  /** The `From:` it claims. */
  sender: string
  text: string
  attachments: Attachment[]
  status: 'held' | 'used' | 'discarded'
  reason: HoldReason
  createdAt: number
}

/**
 * Someone taking part in a session (`specs/session-participants.md`): its starter; by `email`, the sender of a
 * message on its thread that ran and everyone they copied; or someone added on its page (`web`). They see it, and
 * its email replies copy them.
 */
export interface Participant {
  email: string
  via: 'starter' | 'email' | 'web'
  /** Who copied or added them; null for the starter. */
  addedBy: string | null
  addedAt: number
}

export type ReplyDecision = 'use' | 'discard'

export interface SessionUsage {
  calls: number
  /** make-it-so's estimate, in millionths of a dollar; unpriced models count as nothing. */
  costMicroUsd: number
  /** The estimate by turn, for turns with model calls, in order. */
  turns: { turn: number; costMicroUsd: number }[]
}

export interface ProposalEvent {
  kind: string
  actor: string | null
  sessionId: string | null
  createdAt: number
  detail: string | null
}

/** `GET /api/meta`, before sign-in: what the sign-in page should offer. */
export interface Meta {
  org: string
  signIn: {
    /** Emailed codes are configured (bundled identity, Resend or the dev console mailer). */
    emailCodes: boolean
    loginHost: { name: string } | null
    /** `/dev/signin` is available (local dev only). */
    dev: boolean
  }
}

export interface SiteSummary {
  id: string
  name: string
  url: string
  role: Role
}

export interface Member {
  email: string
  scopes: string[]
  note: string | null
  addedBy: string | null
  updatedAt: number
}

/** `GET /api/members` (admins). */
export interface Members {
  admins: string[]
  sites: { id: string; name: string }[]
  members: Member[]
}
