import { useState } from 'react'
import type { FormEvent } from 'react'
import { ADMIN_SCOPE, roleFor, siteScope } from '../scopes'
import type { Role } from '../scopes'
import type { Member, Members } from '../types'
import { useMembers, usePutMember, useRemoveMember } from './api'
import { When } from './Tip'

type Roles = Record<string, Role | null>

/** A row's scopes, from a role per site plus the admin flag. */
function scopesOf(roles: Roles, admin: boolean): string[] {
  const out = Object.entries(roles).flatMap(([site, role]) => (role ? [siteScope(site, role)] : []))
  return admin ? [ADMIN_SCOPE, ...out] : out
}

/** Roles as stored, not as implied: an `admin` row shows only its own per-site scopes. */
const rolesOf = (m: Member, sites: Members['sites']): Roles =>
  Object.fromEntries(sites.map(s => [s.id, roleFor(m.scopes.filter(x => x !== ADMIN_SCOPE), s.id)]))

function RoleSelect({ value, onChange, label }: { value: Role | null; onChange: (r: Role | null) => void; label: string }) {
  return (
    <select className="input" aria-label={label} value={value ?? ''} onChange={e => onChange((e.target.value || null) as Role | null)}>
      <option value="">—</option>
      <option value="propose">Editor</option>
      <option value="approve">Publisher</option>
    </select>
  )
}

export function MembersPage() {
  const members = useMembers()
  if (members.error) return <p className="error">{members.error.message}</p>
  if (!members.data) return null
  const { admins, sites, members: rows } = members.data
  return (
    <section>
      <h1>Members</h1>
      <p className="muted">
        Editors start sessions and proposals on a site; publishers also approve them for publishing. Admins manage this
        list and publish on every site.
      </p>
      <AddMember sites={sites} existing={new Set([...admins, ...rows.map(r => r.email)])} />
      <table className="list members">
        <thead>
          <tr>
            <th>Email</th>
            {sites.map(s => <th key={s.id}>{s.name}</th>)}
            <th>Admin</th>
            <th>Note</th>
            <th>Updated</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {admins.map(a => (
            <tr key={`config:${a}`} className="config">
              <td>{a}</td>
              {sites.map(s => <td key={s.id} className="muted">Publisher</td>)}
              <td>✓</td>
              <td className="muted" colSpan={3}>From make-it-so.jsonc</td>
            </tr>
          ))}
          {rows.map(m => <MemberRow key={m.email} member={m} sites={sites} />)}
        </tbody>
      </table>
      {rows.length === 0 && <p className="muted">No members besides the config admins yet.</p>}
    </section>
  )
}

function MemberRow({ member, sites }: { member: Member; sites: Members['sites'] }) {
  const put = usePutMember()
  const remove = useRemoveMember()
  const roles = rolesOf(member, sites)
  const admin = member.scopes.includes(ADMIN_SCOPE)
  const save = (r: Roles, a: boolean) => {
    const scopes = scopesOf(r, a)
    if (scopes.length) put.mutate({ email: member.email, scopes, note: member.note })
    else remove.mutate(member.email)
  }
  const error = put.error ?? remove.error
  return (
    <tr>
      <td>
        {member.email}
        {error && <div className="error">{error.message}</div>}
      </td>
      {sites.map(s => (
        <td key={s.id}>
          <RoleSelect label={`${member.email} on ${s.name}`} value={roles[s.id]} onChange={r => save({ ...roles, [s.id]: r }, admin)} />
        </td>
      ))}
      <td>
        <input type="checkbox" aria-label={`${member.email} is an admin`} checked={admin} onChange={e => save(roles, e.target.checked)} />
      </td>
      <td className="muted">{member.note}</td>
      <td className="muted">
        <When t={member.updatedAt} />
        {member.addedBy && <> by {member.addedBy}</>}
      </td>
      <td>
        <button className="button link danger" disabled={remove.isPending} onClick={() => remove.mutate(member.email)}>
          Remove
        </button>
      </td>
    </tr>
  )
}

function AddMember({ sites, existing }: { sites: Members['sites']; existing: Set<string> }) {
  const put = usePutMember()
  const empty = (): Roles => Object.fromEntries(sites.map(s => [s.id, null]))
  const [email, setEmail] = useState('')
  const [note, setNote] = useState('')
  const [roles, setRoles] = useState<Roles>(empty)
  const [admin, setAdmin] = useState(false)
  const scopes = scopesOf(roles, admin)
  const already = existing.has(email.trim().toLowerCase())
  const submit = (e: FormEvent) => {
    e.preventDefault()
    put.mutate(
      { email: email.trim(), scopes, note: note.trim() || null },
      {
        onSuccess: () => {
          setEmail('')
          setNote('')
          setRoles(empty())
          setAdmin(false)
        },
      },
    )
  }
  return (
    <form className="panel stack" onSubmit={submit}>
      <h2>Add a member</h2>
      <div className="row wrap">
        <input className="input" type="email" placeholder="name@example.org" value={email} onChange={e => setEmail(e.target.value)} required />
        <input className="input" placeholder="Note (optional)" value={note} onChange={e => setNote(e.target.value)} maxLength={500} />
      </div>
      <div className="row wrap">
        {sites.map(s => (
          <label key={s.id} className="field">
            <span className="muted">{s.name}</span>
            <RoleSelect label={`New member on ${s.name}`} value={roles[s.id]} onChange={r => setRoles({ ...roles, [s.id]: r })} />
          </label>
        ))}
        <label className="field inline">
          <input type="checkbox" checked={admin} onChange={e => setAdmin(e.target.checked)} /> Admin
        </label>
      </div>
      <div className="row">
        <button className="button primary" type="submit" disabled={put.isPending || !email.trim() || !scopes.length || already}>
          Add
        </button>
        {already ? (
          <span className="muted">Already a member: change their roles in the table.</span>
        ) : (
          !scopes.length && email.trim() && <span className="muted">Give them a role on at least one site, or admin.</span>
        )}
        {put.error && <span className="error">{put.error.message}</span>}
      </div>
    </form>
  )
}
