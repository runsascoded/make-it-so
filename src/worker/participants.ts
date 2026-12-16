/**
 * Who may do what in a session several people take part in (`specs/session-participants.md`): prompt its agent, and
 * add or remove people. The web API and the email handler both ask here.
 */
import { d1Allowlist } from '@open-athena/auth/d1'
import type { MisConfig } from '../config'
import { can, isAdmin } from '../scopes'
import type { Participant, Session } from '../types'
import type { Env } from './env'

/** Someone's scopes: `*` for a config admin, their allowlist row's otherwise, null for an address that isn't a member. */
export async function scopesOf(env: Env, config: MisConfig, email: string): Promise<string[] | null> {
  return config.admins.includes(email) ? ['*'] : await d1Allowlist(env.AUTH_DB).lookup(email)
}

/**
 * Whether someone may start an agent turn in a session: an admin, always; else a participant with a role on its
 * site who started it, or any such participant under the `members` policy. (Email adds one case, in `email.ts`: the
 * starter of a thread an admin ran for them.)
 */
export function mayPrompt(config: MisConfig, session: Session, participants: Participant[], email: string, scopes: readonly string[] | null): boolean {
  if (scopes && isAdmin(scopes)) return true
  if (!scopes || !can(scopes, session.site, 'propose') || !participants.some(p => p.email === email)) return false
  return session.createdBy === email || config.sessions.prompters === 'members'
}

/** Whether `by` may remove `email` from a session: admins anyone; its starter, only admins; anyone else, a prompter or themselves. */
export function mayRemove(session: Session, by: string, byScopes: readonly string[], prompts: boolean, email: string): boolean {
  if (isAdmin(byScopes)) return true
  if (email === session.createdBy) return false
  return by === email || prompts
}

/** make-it-so's own mail domains, the sites' addresses': never a participant. */
export const ownDomains = (config: MisConfig) =>
  new Set(Object.values(config.sites).flatMap(s => (s.email ? [s.email.address.split('@')[1]] : [])))

export const isOwnAddress = (config: MisConfig, email: string) => ownDomains(config).has(email.split('@')[1] ?? '')
