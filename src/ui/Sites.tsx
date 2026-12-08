import { useState } from 'react'
import type { FormEvent } from 'react'
import type { Proposal, Session } from '../types'
import { ApiError, useCreateSession, useSite, useSites } from './api'
import { AttachButton, PendingAttachments, useAttachments } from './Attach'
import { NotFound } from './App'
import { Link, navigate, sessionPath, sitePath } from './router'
import { When } from './Tip'

const ROLE_LABEL = { propose: 'Editor', approve: 'Publisher' } as const

export function SitesPage() {
  const sites = useSites()
  if (sites.error) return <p className="error">{sites.error.message}</p>
  if (!sites.data) return null
  return (
    <section>
      <h1>Sites</h1>
      {sites.data.length === 0 ? (
        <p className="muted">You don't have a role on any site yet. Ask an admin to add you.</p>
      ) : (
        <ul className="cards">
          {sites.data.map(s => (
            <li key={s.id}>
              <Link href={sitePath(s.id)} className="card">
                <strong>{s.name}</strong>
                <span className="muted">{new URL(s.url).host}</span>
                <span className={`badge ${s.role}`}>{ROLE_LABEL[s.role]}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function SitePage({ site }: { site: string }) {
  const detail = useSite(site)
  if (detail.error) return detail.error instanceof ApiError && detail.error.status === 404 ? <NotFound /> : <p className="error">{detail.error.message}</p>
  if (!detail.data) return null
  const { site: s, sessions, proposals } = detail.data
  return (
    <section>
      <p className="crumbs"><Link href="/">Sites</Link></p>
      <h1>{s.name}</h1>
      <p className="muted">
        <a href={s.url} target="_blank" rel="noreferrer">{new URL(s.url).host}</a> · you're{' '}
        {s.role === 'approve' ? 'a publisher' : 'an editor'}
      </p>
      <NewSession site={s.id} />
      <h2>Sessions</h2>
      <Sessions site={s.id} sessions={sessions} />
      <h2>Proposals</h2>
      <Proposals proposals={proposals} />
    </section>
  )
}

function NewSession({ site }: { site: string }) {
  const create = useCreateSession(site)
  const att = useAttachments(site)
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const submit = (e: FormEvent) => {
    e.preventDefault()
    create.mutate(
      { title: title || undefined, prompt: prompt || undefined, attachments: att.ids },
      { onSuccess: ({ session }) => navigate(sessionPath(site, session.id)) },
    )
  }
  return (
    <form className="panel stack" onSubmit={submit} onDrop={att.onDrop} onDragOver={att.onDragOver}>
      <h2>Suggest a change</h2>
      <input className="input" placeholder="Title (optional)" value={title} onChange={e => setTitle(e.target.value)} maxLength={200} />
      <textarea
        className="input"
        placeholder="What should change? e.g. “Add the March 14 cleanup to the events page”"
        value={prompt}
        onChange={e => setPrompt(e.target.value)}
        onPaste={att.onPaste}
        rows={4}
        maxLength={20_000}
      />
      <PendingAttachments att={att} />
      <div className="row">
        <button className="button primary" type="submit" disabled={create.isPending || att.busy || !prompt.trim()}>
          {create.isPending ? 'Starting…' : 'Start a session'}
        </button>
        <AttachButton att={att} />
        {create.error && <span className="error">{create.error.message}</span>}
      </div>
    </form>
  )
}

function Sessions({ site, sessions }: { site: string; sessions: Session[] }) {
  if (!sessions.length) return <p className="muted">No sessions yet.</p>
  return (
    <table className="list">
      <thead>
        <tr><th>Session</th><th>Started by</th><th>Status</th><th>Updated</th></tr>
      </thead>
      <tbody>
        {sessions.map(s => (
          <tr key={s.id}>
            <td><Link href={sessionPath(site, s.id)}>{s.title ?? s.id}</Link></td>
            <td>{s.createdBy}</td>
            <td>
              <span className={`chip ${s.lifecycle}`}>{s.lifecycle}</span>
              {s.attention !== 'ok' && <span className={`chip ${s.attention}`}>{s.attention}</span>}
              {s.visibility === 'draft' && <span className="chip private">private</span>}
            </td>
            <td><When t={s.updatedAt} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function Proposals({ proposals }: { proposals: Proposal[] }) {
  if (!proposals.length) return <p className="muted">No proposals yet.</p>
  return (
    <table className="list">
      <thead>
        <tr><th>Proposal</th><th>Branch</th><th>Status</th><th>Updated</th></tr>
      </thead>
      <tbody>
        {proposals.map(p => (
          <tr key={p.id}>
            <td>{p.title ?? p.id}</td>
            <td><code>{p.branch}</code></td>
            <td><span className={`chip ${p.status}`}>{p.status}</span></td>
            <td><When t={p.updatedAt} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
