import type { HoldDecision } from '../types'

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86_400],
  ['month', 30 * 86_400],
  ['week', 7 * 86_400],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
]

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })

/** "3 hours ago", from Unix seconds. */
export function ago(t: number, nowS = Date.now() / 1000): string {
  const d = t - nowS
  for (const [unit, s] of UNITS) if (Math.abs(d) >= s) return rtf.format(Math.round(d / s), unit)
  return 'just now'
}

export const fullTime = (t: number) => new Date(t * 1000).toLocaleString()

const ACCEPTED: Record<Exclude<HoldDecision, 'reject'>, string> = { thread: 'this thread only', sender: 'and its sender admitted as an editor' }

/** A `proposal_events` detail as History shows it: a summary for the kinds whose detail is JSON, or null for nothing to add. */
export function eventDetail(kind: string, detail: string): string | null {
  switch (kind) {
    case 'commit': {
      const d = JSON.parse(detail) as { turn: number; sha: string }
      return `turn ${d.turn}, ${d.sha.slice(0, 7)}`
    }
    case 'pr':
      return `#${(JSON.parse(detail) as { number: number }).number}`
    case 'patch': {
      const d = JSON.parse(detail) as { turn: number; files: unknown[]; violations: unknown[] }
      const files = `${d.files.length} file${d.files.length === 1 ? '' : 's'}`
      return d.violations.length ? `turn ${d.turn}, ${files}, refused` : `turn ${d.turn}, ${files}`
    }
    case 'stopped':
      return `turn ${(JSON.parse(detail) as { turn: number }).turn}`
    case 'held':
      return (JSON.parse(detail) as { verified: boolean }).verified ? null : "its sender's address wasn't verified"
    case 'accepted':
      return ACCEPTED[(JSON.parse(detail) as { decision: 'thread' | 'sender' }).decision]
    default:
      return detail
  }
}
