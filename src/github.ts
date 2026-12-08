/**
 * Committing a session's accepted change set to its proposal's branch, and opening the PR, through GitHub's REST
 * API. The controller writes every file itself (`src/changes.ts`), so no code from the sandbox runs here, and the
 * credential never enters the sandbox.
 *
 * Until the GitHub App (slice 4), the credential is a token with Contents and Pull requests write on the site's
 * private repo (`GITHUB_TOKEN`); its owner is the commits' committer. With the App, the App is.
 */
import type { Change } from './changes'

const API = 'https://api.github.com'

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly what: string,
    readonly detail: string,
  ) {
    super(`${what}: GitHub said ${status}${detail ? `: ${detail}` : ''}`)
  }
}

export type Fetch = (req: Request) => Promise<Response>

export interface GitHub {
  call<T>(what: string, method: string, path: string, body?: unknown): Promise<T>
}

export function gitHub(token: string, fetcher: Fetch = r => fetch(r)): GitHub {
  return {
    async call<T>(what: string, method: string, path: string, body?: unknown): Promise<T> {
      const res = await fetcher(
        new Request(`${API}${path}`, {
          method,
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'user-agent': 'make-it-so',
            'x-github-api-version': '2022-11-28',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      const text = await res.text()
      if (!res.ok) {
        let detail = text.slice(0, 300)
        try {
          const j = JSON.parse(text) as { message?: string; errors?: { message?: string }[] }
          detail = [j.message, ...(j.errors ?? []).map(e => e.message)].filter(Boolean).join('; ')
        } catch {
          // Not JSON: keep the text.
        }
        throw new GitHubError(res.status, what, detail)
      }
      return (text ? JSON.parse(text) : null) as T
    },
  }
}

function base64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

export interface Identity {
  name: string
  email: string
}

export interface CommitRequest {
  /** `owner/name`. */
  repo: string
  branch: string
  /** The commit the session's checkout started from; the change set is relative to its tree. */
  base: string
  /** The branch's current head, or null if make-it-so hasn't created the branch yet. */
  head: string | null
  changes: Change[]
  author: Identity
  message: string
}

/**
 * Commit the change set onto the branch, creating the branch at the first commit. Null when the set changes nothing
 * since the branch's head (or is empty). The branch moves only forward: if someone else moved it, GitHub refuses.
 */
export async function commitChanges(gh: GitHub, r: CommitRequest): Promise<{ sha: string } | null> {
  if (!r.changes.length) return null
  const repo = `/repos/${r.repo}`
  const parent = r.head ?? r.base
  const commitOf = (sha: string) => gh.call<{ tree: { sha: string } }>(`reading commit ${sha.slice(0, 7)}`, 'GET', `${repo}/git/commits/${sha}`)
  const baseCommit = await commitOf(r.base)
  const parentTree = parent === r.base ? baseCommit.tree.sha : (await commitOf(parent)).tree.sha

  const entries: { path: string; mode: '100644'; type: 'blob'; sha: string | null }[] = []
  for (const c of r.changes) {
    if (c.content === null) {
      entries.push({ path: c.path, mode: '100644', type: 'blob', sha: null })
      continue
    }
    const blob = await gh.call<{ sha: string }>(`uploading ${c.path}`, 'POST', `${repo}/git/blobs`, {
      content: base64(c.content),
      encoding: 'base64',
    })
    entries.push({ path: c.path, mode: '100644', type: 'blob', sha: blob.sha })
  }
  const tree = await gh.call<{ sha: string }>('writing the tree', 'POST', `${repo}/git/trees`, { base_tree: baseCommit.tree.sha, tree: entries })
  if (tree.sha === parentTree) return null

  const commit = await gh.call<{ sha: string }>('writing the commit', 'POST', `${repo}/git/commits`, {
    message: r.message,
    tree: tree.sha,
    parents: [parent],
    author: r.author,
  })
  if (r.head === null)
    await gh.call('creating the branch', 'POST', `${repo}/git/refs`, { ref: `refs/heads/${r.branch}`, sha: commit.sha })
  else await gh.call('moving the branch', 'PATCH', `${repo}/git/refs/heads/${r.branch}`, { sha: commit.sha, force: false })
  return { sha: commit.sha }
}

/** Open the branch's PR into `base`. */
export async function openPullRequest(
  gh: GitHub,
  r: { repo: string; branch: string; base: string; title: string; body: string },
): Promise<{ number: number; url: string }> {
  const pr = await gh.call<{ number: number; html_url: string }>('opening the pull request', 'POST', `/repos/${r.repo}/pulls`, {
    title: r.title,
    head: r.branch,
    base: r.base,
    body: r.body,
    maintainer_can_modify: true,
  })
  return { number: pr.number, url: pr.html_url }
}

/**
 * The name and address a member's commits carry. Members are known by email, which a public mirror would expose, so
 * the address is pseudonymous: stable per member and deployment, on a reserved domain that receives no mail. The
 * spec's open question 8 (which domain, and linked GitHub accounts' noreply addresses) is still open.
 */
export async function commitIdentity(member: string, secret: string): Promise<Identity> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`commit-address:${member}`)))
  const id = [...mac.slice(0, 8)].map(b => b.toString(16).padStart(2, '0')).join('')
  return { name: member.split('@')[0], email: `${id}@members.make-it-so.invalid` }
}

/** A commit subject from a request: its first line, cut to 72 characters. */
export function subjectOf(text: string): string {
  const line = text.trim().split('\n')[0].trim() || 'Changes from make-it-so'
  return line.length > 72 ? `${line.slice(0, 71)}…` : line
}
