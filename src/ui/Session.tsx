import { Fragment, useState } from 'react'
import type { FormEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { journalItems } from '../journal'
import type { Steps } from '../journal'
import { linkParts } from '../links'
import type { Block, EmailThread, HeldReply, HoldReason, Participant, ProposalEvent, Session } from '../types'
import type { Attachment } from '../uploads'
import { ApiError, useAddParticipant, useDecideHold, useDecideReply, useRemoveParticipant, useRunSession, useSendMessage, useSession, useStopTurn } from './api'
import { AttachButton, AttachmentList, PendingAttachments, useAttachments } from './Attach'
import { NotFound } from './App'
import { eventDetail } from './format'
import { Link, sitePath } from './router'
import { SessionState } from './SessionState'
import { Tip, When } from './Tip'

/** History lines for `proposal_events.kind`; later slices add PRs, approvals, merges and publishing. */
const EVENT_LABEL: Record<string, string> = {
  created: 'Proposal started',
  session: 'Session started',
  patch: 'Changes collected',
  commit: 'Committed',
  pr: 'Pull request opened',
  stopped: 'Agent stopped',
  held: 'Email held for an admin',
  accepted: 'Emailed request accepted',
  rejected: 'Emailed request rejected',
  'reply-held': 'Emailed reply held for an admin',
  'reply-used': 'Held reply used',
  'reply-discarded': 'Held reply discarded',
  'participant-added': 'Added to the session',
  'participant-removed': 'Removed from the session',
}

/** The agent's messages: Markdown (GitHub's flavor, no raw HTML), its links opening in a new tab. */
function AgentText({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ href, children }) => (
          <a href={href} target="_blank" rel="noreferrer">
            {children}
          </a>
        ),
      }}
    >
      {text}
    </ReactMarkdown>
  )
}

/** Text with its https URLs as links. */
function Linked({ text }: { text: string }) {
  return (
    <>
      {linkParts(text).map((p, i) =>
        'url' in p ? (
          <a key={i} href={p.url} target="_blank" rel="noreferrer">
            {p.url}
          </a>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </>
  )
}

/** The proposal's PR, from the event that recorded opening it. */
function prOf(events: ProposalEvent[]): { number: number; url: string } | null {
  const e = events.findLast(e => e.kind === 'pr' && e.detail)
  return e ? (JSON.parse(e.detail!) as { number: number; url: string }) : null
}

interface Body {
  text?: unknown
  attachments?: Attachment[]
  tool?: unknown
  result?: unknown
  isError?: unknown
  status?: unknown
}

const bodyOf = (b: Block) => (b.body && typeof b.body === 'object' ? (b.body as Body) : {})
const text = (b: Block) => {
  const t = bodyOf(b).text
  return typeof t === 'string' ? t : JSON.stringify(b.body)
}

/** A tool's or a check's output, folded: it's long, and mostly for checking the agent's work. */
function JournalBlock({ site, b }: { site: string; b: Block }) {
  const body = bodyOf(b)
  if (b.kind === 'tool' && typeof body.result === 'string')
    return (
      <li className={`block tool result${body.isError === true ? ' failed' : ''}`}>
        <details>
          <summary className="muted">{body.result.startsWith('check-') ? 'Check output' : body.isError === true ? 'Tool error' : 'Tool output'}</summary>
          <pre>{text(b)}</pre>
        </details>
      </li>
    )
  if (b.kind === 'tool') return <li className="block tool"><code>{text(b)}</code></li>
  const status = typeof body.status === 'string' ? body.status : ''
  return (
    <li className={`block ${b.kind} ${status}`}>
      <div className="meta muted">
        {b.kind === 'user' ? b.author : b.kind === 'agent' ? 'Agent' : 'make-it-so'} · <When t={b.createdAt} />
      </div>
      {b.kind === 'agent' ? (
        <div className="text md">
          <AgentText text={text(b)} />
        </div>
      ) : (
        (b.kind !== 'user' || text(b)) && <div className="text">{b.kind === 'user' ? text(b) : <Linked text={text(b)} />}</div>
      )}
      {b.kind === 'user' && body.attachments?.length ? <AttachmentList site={site} attachments={body.attachments} /> : null}
    </li>
  )
}

/** A turn's working steps, folded once the agent has answered; open while it works. */
function StepsBlock({ site, g, costMicroUsd }: { site: string; g: Steps; costMicroUsd: number | null }) {
  const n = `${g.actions} step${g.actions === 1 ? '' : 's'}`
  const secs = g.durationMs === null ? '' : `, ${Math.max(1, Math.round(g.durationMs / 1000))} s`
  const cost = costMicroUsd === null ? '' : `, $${(costMicroUsd / 1e6).toFixed(2)}`
  return (
    <li className="block steps">
      <details open={!g.ended}>
        <summary className="muted">{g.ended ? `The agent's work: ${n}${secs}${cost}` : `Working: ${n} so far`}</summary>
        <ol className="journal">
          {g.steps.map(b => (
            <JournalBlock key={`${b.turn}.${b.seq}`} site={site} b={b} />
          ))}
        </ol>
      </details>
    </li>
  )
}

const FINISHED: Session['lifecycle'][] = ['done', 'error', 'archived']

function Controls({ site, session, journal }: { site: string; session: Session; journal: Block[] }) {
  const run = useRunSession(site, session.id)
  const send = useSendMessage(site, session.id)
  const att = useAttachments(site)
  const [draft, setDraft] = useState('')
  const queued = journal.some(b => b.kind === 'user')
  const submit = (e: FormEvent) => {
    e.preventDefault()
    send.mutate(
      { text: draft, attachments: att.ids },
      {
        onSuccess: () => {
          setDraft('')
          att.clear()
        },
      },
    )
  }
  return (
    <form className="panel stack" onSubmit={submit} onDrop={att.onDrop} onDragOver={att.onDragOver}>
      <textarea
        onPaste={att.onPaste}
        className="input"
        placeholder={session.lifecycle === 'created' ? 'Add to the request before starting' : 'Reply to the agent, or ask for more changes'}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        rows={3}
        maxLength={20_000}
      />
      <PendingAttachments att={att} />
      <div className="row">
        <button className="button" type="submit" disabled={send.isPending || att.busy || !(draft.trim() || att.ids.length)}>
          {send.isPending ? 'Sending…' : 'Send'}
        </button>
        <AttachButton att={att} />
        {session.lifecycle === 'created' && (
          <button className="button primary" type="button" disabled={run.isPending || !queued} onClick={() => run.mutate()}>
            {run.isPending ? 'Starting…' : 'Start the agent'}
          </button>
        )}
        {(send.error ?? run.error) && <span className="error">{(send.error ?? run.error)!.message}</span>}
      </div>
    </form>
  )
}

/** Stops the turn the agent is on, for whoever may prompt the session. */
function StopControl({ site, id, turn }: { site: string; id: string; turn: number }) {
  const stop = useStopTurn(site, id)
  // Until the page sees the turn end: a later turn's button is live again.
  const asked = stop.variables === turn && !stop.isError
  return (
    <div className="row wrap">
      <Tip content="End this turn now. The changes so far are kept but not proposed, and a message sent meanwhile starts the next turn.">
        <button type="button" className="button" disabled={asked} onClick={() => stop.mutate(turn)}>
          {asked ? 'Stopping…' : 'Stop the agent'}
        </button>
      </Tip>
      {stop.error && <span className="error">{stop.error.message}</span>}
    </div>
  )
}

/** Held email, for an admin to decide on: nothing has run, and its sender hasn't been answered. */
function HeldControls({ site, session, email }: { site: string; session: Session; email: EmailThread }) {
  const decide = useDecideHold(site, session.id)
  return (
    <div className="panel held">
      <p className="muted">Nothing has run, and {email.verified ? email.member : 'the sender'} hasn't been answered.</p>
      <div className="row wrap">
        <Tip content="Run the agent on this email thread only. The sender's replies on it continue it, and they get its replies.">
          <button type="button" className="button primary" disabled={decide.isPending} onClick={() => decide.mutate('thread')}>
            Run this thread
          </button>
        </Tip>
        {email.verified && (
          <Tip content={`Add ${email.member} to Members, able to propose on this site, then run this thread.`}>
            <button type="button" className="button" disabled={decide.isPending} onClick={() => decide.mutate('sender')}>
              Admit {email.member} and run
            </button>
          </Tip>
        )}
        <Tip content="Archive it without running it. The sender hears nothing.">
          <button type="button" className="button danger" disabled={decide.isPending} onClick={() => decide.mutate('reject')}>
            Reject
          </button>
        </Tip>
      </div>
      {decide.error && <p className="error">{decide.error.message}</p>}
    </div>
  )
}

/** Who a held reply is from, and why it waits (`HoldReason`). */
const HELD_FROM: Record<HoldReason, (sender: string) => string> = {
  unverified: sender => `Claiming to be from ${sender}: Cloudflare couldn't verify it came from there`,
  'not-a-prompter': sender => `From ${sender}, who may not prompt this session`,
  'not-a-participant': sender => `From ${sender}, who isn't part of this session`,
}

/**
 * Emailed replies that couldn't run, for an admin to judge (`HoldReason`). Only a reply that's used reaches the
 * chat and the agent.
 */
function HeldReplies({ site, id, replies }: { site: string; id: string; replies: HeldReply[] }) {
  const decide = useDecideReply(site, id)
  const one = replies.length === 1
  return (
    <div className="panel held">
      <p className="muted">
        {one ? 'An emailed reply is' : `${replies.length} emailed replies are`} held for an admin. The agent hasn't seen {one ? 'it' : 'them'}.
      </p>
      <ol className="journal">
        {replies.map(r => (
          <li key={r.id} className="block user">
            <div className="meta muted">
              {HELD_FROM[r.reason](r.sender)} · <When t={r.createdAt} />
            </div>
            {r.text && <div className="text">{r.text}</div>}
            {r.attachments.length ? <AttachmentList site={site} attachments={r.attachments} /> : null}
            <div className="row wrap">
              <Tip content="Add it to the chat as the sender's next message, and start the agent on it.">
                <button type="button" className="button primary" disabled={decide.isPending} onClick={() => decide.mutate({ reply: r.id, decision: 'use' })}>
                  Use it
                </button>
              </Tip>
              <Tip content="Drop it. Nothing more is sent to its sender.">
                <button type="button" className="button danger" disabled={decide.isPending} onClick={() => decide.mutate({ reply: r.id, decision: 'discard' })}>
                  Discard
                </button>
              </Tip>
            </div>
          </li>
        ))}
      </ol>
      {decide.error && <p className="error">{decide.error.message}</p>}
    </div>
  )
}

/** How someone came to be in a session. */
function joined(p: Participant): string {
  if (p.via === 'starter') return 'started it'
  if (p.addedBy === p.email) return p.via === 'email' ? 'joined by email' : 'joined'
  return `added by ${p.addedBy}${p.via === 'email' ? ', by email' : ''}`
}

/**
 * The session's people (`specs/session-participants.md`): who sees it and gets its email replies, and who may
 * prompt it. Whoever may prompt adds people; an admin removes anyone, a prompter anyone but its starter, and
 * anyone themselves.
 */
function People({ site, session, people, canPrompt, me, admin }: {
  site: string
  session: Session
  people: (Participant & { canPrompt: boolean })[]
  canPrompt: boolean
  me: string
  admin: boolean
}) {
  const add = useAddParticipant(site, session.id)
  const remove = useRemoveParticipant(site, session.id)
  const [email, setEmail] = useState('')
  const removable = (p: Participant) => admin || (p.email !== session.createdBy && (p.email === me || canPrompt))
  const submit = (e: FormEvent) => {
    e.preventDefault()
    add.mutate(email.trim(), { onSuccess: () => setEmail('') })
  }
  return (
    <div className="panel stack">
      <ul className="people">
        {people.map(p => (
          <li key={p.email} className="row wrap">
            <span>{p.email}</span>
            <span className="muted">{joined(p)}</span>
            {p.canPrompt && (
              <Tip content="Can ask the agent for changes here, on this page or by replying to its email.">
                <span className="chip">can prompt</span>
              </Tip>
            )}
            {removable(p) && (
              <button type="button" className="button link" disabled={remove.isPending} onClick={() => remove.mutate(p.email)}>
                {p.email === me ? 'Leave' : 'Remove'}
              </button>
            )}
          </li>
        ))}
      </ul>
      {canPrompt && (
        <form className="row" onSubmit={submit}>
          <input
            className="input"
            type="email"
            placeholder="Add someone by email: they'll see this session and get its email replies"
            value={email}
            onChange={e => setEmail(e.target.value)}
          />
          <button className="button" type="submit" disabled={add.isPending || !email.trim()}>
            {add.isPending ? 'Adding…' : 'Add'}
          </button>
        </form>
      )}
      {(add.error ?? remove.error) && <span className="error">{(add.error ?? remove.error)!.message}</span>}
    </div>
  )
}

export function SessionPage({ site, id, me, admin }: { site: string; id: string; me: string; admin: boolean }) {
  const detail = useSession(site, id)
  if (detail.error) return detail.error instanceof ApiError && detail.error.status === 404 ? <NotFound /> : <p className="error">{detail.error.message}</p>
  if (!detail.data) return null
  const { site: s, session, proposal, journal, events, usage, email, heldReplies, participants, canPrompt } = detail.data
  const pr = prOf(events)
  return (
    <section>
      <p className="crumbs">
        <Link href="/">Sites</Link> / <Link href={sitePath(s.id)}>{s.name}</Link>
      </p>
      <h1>{session.title ?? `Session ${session.id}`}</h1>
      <p className="muted">
        {!email ? 'Started by' : email.verified ? 'Emailed by' : 'Emailed by someone claiming to be'} {session.createdBy} <When t={session.createdAt} /> ·{' '}
        <SessionState s={session} />
        {session.visibility === 'draft' && <span className="chip private">private</span>}
        {usage.calls > 0 && (
          <>
            {' '}· Model use: <Tip content={`${usage.calls} model call${usage.calls === 1 ? '' : 's'}, as make-it-so metered them`}>${(usage.costMicroUsd / 1e6).toFixed(2)}</Tip>
          </>
        )}
      </p>
      <p className="muted">
        Proposal <strong>{proposal.title ?? proposal.id}</strong> on <code>{proposal.branch}</code> ·{' '}
        <span className={`chip ${proposal.status}`}>{proposal.status}</span>
        {pr && (
          <>
            {' '}· <a href={pr.url} target="_blank" rel="noreferrer">Pull request #{pr.number}</a>
          </>
        )}
        {proposal.previewUrl && (
          <>
            {' '}· <a href={proposal.previewUrl} target="_blank" rel="noreferrer">Preview</a>
          </>
        )}
      </p>

      <h2>Chat</h2>
      {journal.length === 0 ? (
        <p className="muted">No messages yet.</p>
      ) : (
        <ol className="journal">
          {journalItems(journal, session.activeTurn).map(it =>
            'block' in it ? (
              <JournalBlock key={`${it.block.turn}.${it.block.seq}`} site={site} b={it.block} />
            ) : (
              <StepsBlock
                key={`${it.steps.turn}.steps`}
                site={site}
                g={it.steps}
                costMicroUsd={usage.turns.find(t => t.turn === it.steps.turn)?.costMicroUsd ?? null}
              />
            ),
          )}
        </ol>
      )}
      {/* Progress and prompts; a failure is already in the chat. */}
      {session.attentionMessage && session.lifecycle !== 'error' && (
        <p className={session.attention === 'blocked' ? 'error' : 'muted'}>{session.attentionMessage}</p>
      )}
      {session.activeTurn !== null && canPrompt && <StopControl site={site} id={session.id} turn={session.activeTurn} />}
      {email?.status === 'held' && admin && <HeldControls site={site} session={session} email={email} />}
      {admin && heldReplies.length > 0 && <HeldReplies site={site} id={session.id} replies={heldReplies} />}
      {canPrompt && !FINISHED.includes(session.lifecycle) && (!email || email.status === 'open') && <Controls site={site} session={session} journal={journal} />}

      <h2>People</h2>
      <People site={site} session={session} people={participants} canPrompt={canPrompt} me={me} admin={admin} />

      <h2>History</h2>
      <ol className="events">
        {events.map((e, i) => {
          const detail = e.detail && eventDetail(e.kind, e.detail)
          return (
            <li key={i}>
              <span className="muted"><When t={e.createdAt} /></span> {EVENT_LABEL[e.kind] ?? e.kind}
              {e.actor && <> by {e.actor}</>}
              {e.sessionId && e.sessionId !== session.id && <> (session {e.sessionId})</>}
              {detail && <>: {detail}</>}
            </li>
          )
        })}
      </ol>
    </section>
  )
}
