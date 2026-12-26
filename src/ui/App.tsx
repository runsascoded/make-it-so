import { AuthGate, EmailCodeForm } from '@open-athena/auth/react'
import type { Whoami } from '@open-athena/auth/react'
import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { isAdmin } from '../scopes'
import type { Meta } from '../types'
import { signOut, useMeta } from './api'
import { MembersPage } from './Members'
import { Link, parseRoute, usePath } from './router'
import { SessionPage } from './Session'
import { SitePage, SitesPage } from './Sites'

export function App() {
  const meta = useMeta()
  if (meta.error) return <main className="wall"><p className="error">Couldn't reach make-it-so: {meta.error.message}</p></main>
  if (!meta.data) return null
  const m = meta.data
  return (
    <AuthGate signIn={refresh => <SignIn meta={m} onSignedIn={refresh} />}>
      {(whoami, refresh) => <Shell meta={m} whoami={whoami} refresh={refresh} />}
    </AuthGate>
  )
}

function SignIn({ meta, onSignedIn }: { meta: Meta; onSignedIn: () => void }) {
  const { emailCodes, loginHost, dev } = meta.signIn
  const [here] = useState(() => new URL(window.location.href))
  const denied = here.searchParams.get('denied')
  useEffect(() => {
    if (denied === null) return
    const url = new URL(window.location.href)
    url.searchParams.delete('denied')
    history.replaceState(history.state, '', url.pathname + url.search + url.hash)
  }, [denied])
  const back = new URLSearchParams(here.search)
  back.delete('denied')
  const query = back.toString()
  const next = encodeURIComponent(here.pathname + (query ? `?${query}` : ''))
  return (
    <main className="wall">
      <h1>{meta.org}</h1>
      <p className="muted">Sign in to suggest changes to {meta.org}'s websites.</p>
      {denied !== null && <p className="error">{denied} isn't on {meta.org}'s member list. Ask an admin to add it, or sign in with another address.</p>}
      {loginHost && (
        <a className="button primary" href={`/auth/login?next=${next}`}>
          Sign in with {loginHost.name}
        </a>
      )}
      {loginHost && emailCodes && <p className="or muted">or</p>}
      {emailCodes && (
        <EmailCodeForm
          onSignedIn={onSignedIn}
          classNames={{ form: 'stack', field: 'field', label: 'muted', input: 'input', button: 'button primary', message: 'muted', back: 'button link' }}
          labels={{ email: 'Email address', send: 'Email me a sign-in code' }}
          sentHint={email => `We sent a code to ${email}, if it's on the member list. Enter it here, or click the link in the email.`}
        />
      )}
      {!loginHost && !emailCodes && <p className="error">Sign-in isn't configured yet: emailed codes need MAIL_FROM, and the EMAIL binding or RESEND_API_KEY.</p>}
      {dev && <DevSignIn next={next} />}
    </main>
  )
}

/** Local development only (`DEV_SIGNIN=1`, loopback host): sign in as any allowlisted address without a code. */
function DevSignIn({ next }: { next: string }) {
  const [email, setEmail] = useState('admin@example.org')
  const submit = (e: FormEvent) => {
    e.preventDefault()
    window.location.href = `/dev/signin?email=${encodeURIComponent(email)}&next=${next}`
  }
  return (
    <form className="dev stack" onSubmit={submit}>
      <label className="muted" htmlFor="dev-email">Development sign-in (no code)</label>
      <div className="row">
        <input id="dev-email" className="input" type="email" value={email} onChange={e => setEmail(e.target.value)} />
        <button className="button" type="submit">Sign in</button>
      </div>
    </form>
  )
}

function Shell({ meta, whoami, refresh }: { meta: Meta; whoami: Whoami; refresh: () => void }) {
  const path = usePath()
  if (whoami.kind !== 'sso')
    return <main className="wall"><p>Share links can't be used here. Sign out and sign in with your email address.</p></main>
  const admin = isAdmin(whoami.scopes)
  const route = parseRoute(path)
  const out = async () => {
    await signOut()
    refresh()
  }
  return (
    <>
      <header className="top">
        <Link href="/" className="org">{meta.org}</Link>
        <nav>
          <Link href="/" className={route.page === 'members' ? undefined : 'active'}>Sites</Link>
          {admin && <Link href="/members" className={route.page === 'members' ? 'active' : undefined}>Members</Link>}
        </nav>
        <span className="spacer" />
        <span className="muted who">{whoami.email}</span>
        <button className="button link" onClick={out}>Sign out</button>
      </header>
      <main className="page">
        {route.page === 'sites' && <SitesPage />}
        {route.page === 'site' && <SitePage site={route.site} />}
        {route.page === 'session' && <SessionPage site={route.site} id={route.session} me={whoami.email} admin={admin} />}
        {route.page === 'members' && (admin ? <MembersPage /> : <NotFound />)}
        {route.page === 'not-found' && <NotFound />}
      </main>
    </>
  )
}

export const NotFound = () => (
  <section>
    <h1>Not found</h1>
    <p><Link href="/">All sites</Link></p>
  </section>
)
