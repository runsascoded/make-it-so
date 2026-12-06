/** Path routing without a router dependency: the app has a handful of routes. */
import { useSyncExternalStore } from 'react'
import type { AnchorHTMLAttributes, MouseEvent } from 'react'

const EVENT = 'mis:navigate'

const subscribe = (cb: () => void) => {
  window.addEventListener('popstate', cb)
  window.addEventListener(EVENT, cb)
  return () => {
    window.removeEventListener('popstate', cb)
    window.removeEventListener(EVENT, cb)
  }
}

export const usePath = () => useSyncExternalStore(subscribe, () => window.location.pathname)

export function navigate(to: string) {
  window.history.pushState(null, '', to)
  window.dispatchEvent(new Event(EVENT))
  window.scrollTo(0, 0)
}

export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e)
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    navigate(href)
  }
  return <a href={href} onClick={click} {...rest} />
}

export type Route =
  | { page: 'sites' }
  | { page: 'site'; site: string }
  | { page: 'session'; site: string; session: string }
  | { page: 'members' }
  | { page: 'not-found' }

export function parseRoute(path: string): Route {
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent)
  if (!parts.length) return { page: 'sites' }
  if (parts[0] === 'members' && parts.length === 1) return { page: 'members' }
  if (parts[0] === 's' && parts.length === 2) return { page: 'site', site: parts[1] }
  if (parts[0] === 's' && parts[2] === 'sessions' && parts.length === 4) return { page: 'session', site: parts[1], session: parts[3] }
  return { page: 'not-found' }
}

export const sitePath = (site: string) => `/s/${encodeURIComponent(site)}`
export const sessionPath = (site: string, id: string) => `${sitePath(site)}/sessions/${encodeURIComponent(id)}`
