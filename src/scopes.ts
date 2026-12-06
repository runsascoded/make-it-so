/**
 * Per-site roles, carried as `@open-athena/auth` scopes on allowlist rows: `<site>:propose` and `<site>:approve`.
 *
 * `approve` implies `propose`: a publisher can also start proposals. `admin` manages the allowlist and implies
 * `approve` on every site. Config admins get `*` (`adminPolicy`), which implies everything.
 */
import type { MisConfig } from './config'

/** `@open-athena/auth`'s `ALL_SCOPES`, restated so the UI can use this module without bundling the library's core. */
const ALL_SCOPES = '*'

export type Role = 'propose' | 'approve'
export const ROLES: readonly Role[] = ['propose', 'approve']
export const ADMIN_SCOPE = 'admin'

export const siteScope = (site: string, role: Role) => `${site}:${role}`

export const isAdmin = (scopes: readonly string[]) => scopes.includes(ALL_SCOPES) || scopes.includes(ADMIN_SCOPE)

/** The member's role on `site`, or null if they have none. */
export function roleFor(scopes: readonly string[], site: string): Role | null {
  if (isAdmin(scopes) || scopes.includes(siteScope(site, 'approve'))) return 'approve'
  if (scopes.includes(siteScope(site, 'propose'))) return 'propose'
  return null
}

export const can = (scopes: readonly string[], site: string, role: Role) => {
  const r = roleFor(scopes, site)
  return r === 'approve' || r === role
}

/** Scopes an admin may put on an allowlist row: a role on a configured site, or `admin`. */
export function invalidScopes(scopes: readonly string[], config: MisConfig): string[] {
  return scopes.filter(s => {
    if (s === ADMIN_SCOPE) return false
    const [site, role, ...rest] = s.split(':')
    return rest.length > 0 || !(site in config.sites) || !ROLES.includes(role as Role)
  })
}
