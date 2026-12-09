import type { Lifecycle, Session } from '../types'

const LIFECYCLE: Record<Lifecycle, string> = {
  created: 'not started',
  running: 'working',
  suspended: 'paused',
  done: 'done',
  error: 'error',
  archived: 'archived',
}

/**
 * A session's state as members read it. A running session is "working", or "waiting for a reply" once the agent has
 * answered (other members see the session too, so not "your turn"), or "blocked"; an error says so itself.
 */
export function SessionState({ s }: { s: Pick<Session, 'lifecycle' | 'attention'> }) {
  if (s.lifecycle === 'running' && s.attention !== 'ok')
    return <span className={`chip ${s.attention}`}>{s.attention === 'attention' ? 'waiting for a reply' : 'blocked'}</span>
  return (
    <>
      <span className={`chip ${s.lifecycle}`}>{LIFECYCLE[s.lifecycle]}</span>
      {s.attention === 'blocked' && s.lifecycle !== 'error' && <span className="chip blocked">blocked</span>}
    </>
  )
}
