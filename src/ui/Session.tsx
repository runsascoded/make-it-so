import type { Block } from '../types'
import { ApiError, useSession } from './api'
import { NotFound } from './App'
import { Link, sitePath } from './router'
import { When } from './Tip'

/** History lines for `proposal_events.kind`; later slices add PRs, approvals, merges and publishing. */
const EVENT_LABEL: Record<string, string> = {
  created: 'Proposal started',
  session: 'Session started',
}

const text = (b: Block) => {
  const body = b.body as { text?: unknown }
  return typeof body?.text === 'string' ? body.text : JSON.stringify(b.body)
}

export function SessionPage({ site, id }: { site: string; id: string }) {
  const detail = useSession(site, id)
  if (detail.error) return detail.error instanceof ApiError && detail.error.status === 404 ? <NotFound /> : <p className="error">{detail.error.message}</p>
  if (!detail.data) return null
  const { site: s, session, proposal, journal, events } = detail.data
  return (
    <section>
      <p className="crumbs">
        <Link href="/">Sites</Link> / <Link href={sitePath(s.id)}>{s.name}</Link>
      </p>
      <h1>{session.title ?? `Session ${session.id}`}</h1>
      <p className="muted">
        Started by {session.createdBy} <When t={session.createdAt} /> ·{' '}
        <span className={`chip ${session.lifecycle}`}>{session.lifecycle}</span>
        {session.visibility === 'draft' && <span className="chip private">private</span>}
      </p>
      <p className="muted">
        Proposal <strong>{proposal.title ?? proposal.id}</strong> on <code>{proposal.branch}</code> ·{' '}
        <span className={`chip ${proposal.status}`}>{proposal.status}</span>
      </p>

      <h2>Chat</h2>
      {journal.length === 0 ? (
        <p className="muted">No messages yet.</p>
      ) : (
        <ol className="journal">
          {journal.map(b => (
            <li key={`${b.turn}.${b.seq}`} className={`block ${b.kind}`}>
              <div className="meta muted">
                {b.kind === 'user' ? b.author : b.kind} · <When t={b.createdAt} />
              </div>
              <div className="text">{text(b)}</div>
            </li>
          ))}
        </ol>
      )}
      <p className="notice">Agent runs aren't enabled yet, so nothing acts on this session. It's recorded, with its proposal.</p>

      <h2>History</h2>
      <ol className="events">
        {events.map((e, i) => (
          <li key={i}>
            <span className="muted"><When t={e.createdAt} /></span> {EVENT_LABEL[e.kind] ?? e.kind}
            {e.actor && <> by {e.actor}</>}
            {e.sessionId && e.sessionId !== session.id && <> (session {e.sessionId})</>}
            {e.detail && <>: {e.detail}</>}
          </li>
        ))}
      </ol>
    </section>
  )
}
