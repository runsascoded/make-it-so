import { describe, expect, it } from 'vitest'
import { commitChanges, commitIdentity, gitHub, GitHubError, openPullRequest, subjectOf } from '../src/github'
import type { CommitRequest } from '../src/github'

const BASE = 'b'.repeat(40)
const HEAD = 'h'.repeat(40)
const enc = (s: string) => new TextEncoder().encode(s)

interface Call {
  method: string
  path: string
  body: unknown
}

/** A scripted GitHub: each `METHOD path` maps to a reply; every request is recorded, with its auth header checked. */
function fakeGitHub(replies: Record<string, unknown | ((body: unknown) => unknown)>) {
  const calls: Call[] = []
  const gh = gitHub('github_pat_test', async req => {
    expect([req.headers.get('authorization'), req.headers.get('accept')]).toEqual(['Bearer github_pat_test', 'application/vnd.github+json'])
    const url = new URL(req.url)
    const body = req.body ? JSON.parse(await req.text()) : null
    const key = `${req.method} ${url.pathname}`
    calls.push({ method: req.method, path: url.pathname, body })
    if (!(key in replies)) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
    const r = replies[key]
    const out = typeof r === 'function' ? r(body) : r
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 201 })
  })
  return { gh, calls }
}

const REPO = '/repos/org/site-dev'
const request = (o: Partial<CommitRequest> = {}): CommitRequest => ({
  repo: 'org/site-dev',
  branch: 'mis/abc',
  base: BASE,
  head: null,
  changes: [
    { path: 'pages/about.tsx', content: enc('export const x = 1\n') },
    { path: 'pages/old.tsx', content: null },
  ],
  author: { name: 'maureen', email: 'x@members.make-it-so.invalid' },
  message: 'Fix the about page',
  ...o,
})

describe('commitChanges', () => {
  it("creates the branch at the first commit: the change set over the base's tree, deletions included", async () => {
    const { gh, calls } = fakeGitHub({
      [`GET ${REPO}/git/commits/${BASE}`]: { tree: { sha: 'tree-base' } },
      [`POST ${REPO}/git/blobs`]: { sha: 'blob-1' },
      [`POST ${REPO}/git/trees`]: { sha: 'tree-new' },
      [`POST ${REPO}/git/commits`]: { sha: 'commit-1' },
      [`POST ${REPO}/git/refs`]: { ref: 'refs/heads/mis/abc' },
    })
    expect(await commitChanges(gh, request())).toEqual({ sha: 'commit-1' })
    expect(calls).toEqual([
      { method: 'GET', path: `${REPO}/git/commits/${BASE}`, body: null },
      { method: 'POST', path: `${REPO}/git/blobs`, body: { content: btoa('export const x = 1\n'), encoding: 'base64' } },
      {
        method: 'POST',
        path: `${REPO}/git/trees`,
        body: {
          base_tree: 'tree-base',
          tree: [
            { path: 'pages/about.tsx', mode: '100644', type: 'blob', sha: 'blob-1' },
            { path: 'pages/old.tsx', mode: '100644', type: 'blob', sha: null },
          ],
        },
      },
      {
        method: 'POST',
        path: `${REPO}/git/commits`,
        body: { message: 'Fix the about page', tree: 'tree-new', parents: [BASE], author: { name: 'maureen', email: 'x@members.make-it-so.invalid' } },
      },
      { method: 'POST', path: `${REPO}/git/refs`, body: { ref: 'refs/heads/mis/abc', sha: 'commit-1' } },
    ])
  })

  it('moves an existing branch forward only, still building the tree on the base', async () => {
    const { gh, calls } = fakeGitHub({
      [`GET ${REPO}/git/commits/${BASE}`]: { tree: { sha: 'tree-base' } },
      [`GET ${REPO}/git/commits/${HEAD}`]: { tree: { sha: 'tree-head' } },
      [`POST ${REPO}/git/trees`]: { sha: 'tree-new' },
      [`POST ${REPO}/git/commits`]: { sha: 'commit-2' },
      [`PATCH ${REPO}/git/refs/heads/mis/abc`]: { ref: 'refs/heads/mis/abc' },
    })
    const changes = [{ path: 'pages/old.tsx', content: null }]
    expect(await commitChanges(gh, request({ head: HEAD, changes }))).toEqual({ sha: 'commit-2' })
    expect(calls.map(c => [c.method, c.path, c.path.endsWith('/trees') ? null : c.body])).toEqual([
      ['GET', `${REPO}/git/commits/${BASE}`, null],
      ['GET', `${REPO}/git/commits/${HEAD}`, null],
      ['POST', `${REPO}/git/trees`, null],
      ['POST', `${REPO}/git/commits`, { message: 'Fix the about page', tree: 'tree-new', parents: [HEAD], author: request().author }],
      ['PATCH', `${REPO}/git/refs/heads/mis/abc`, { sha: 'commit-2', force: false }],
    ])
  })

  it("commits nothing when the tree is the head's, or the change set is empty", async () => {
    const { gh, calls } = fakeGitHub({
      [`GET ${REPO}/git/commits/${BASE}`]: { tree: { sha: 'tree-base' } },
      [`GET ${REPO}/git/commits/${HEAD}`]: { tree: { sha: 'tree-head' } },
      [`POST ${REPO}/git/trees`]: { sha: 'tree-head' },
    })
    const changes = [{ path: 'pages/old.tsx', content: null }]
    expect([await commitChanges(gh, request({ head: HEAD, changes })), await commitChanges(gh, request({ changes: [] }))]).toEqual([null, null])
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([
      `GET ${REPO}/git/commits/${BASE}`,
      `GET ${REPO}/git/commits/${HEAD}`,
      `POST ${REPO}/git/trees`,
    ])
  })

  it("names the step and GitHub's reasons when GitHub refuses", async () => {
    const { gh } = fakeGitHub({
      [`GET ${REPO}/git/commits/${BASE}`]: { tree: { sha: 'tree-base' } },
      [`POST ${REPO}/git/trees`]: { sha: 'tree-new' },
      [`POST ${REPO}/git/commits`]: { sha: 'commit-2' },
      [`PATCH ${REPO}/git/refs/heads/mis/abc`]: new Response(JSON.stringify({ message: 'Update is not a fast forward' }), { status: 422 }),
    })
    const err = await commitChanges(gh, request({ head: BASE, changes: [{ path: 'pages/old.tsx', content: null }] })).catch(e => e)
    expect([err instanceof GitHubError, err.message]).toEqual([true, 'moving the branch: GitHub said 422: Update is not a fast forward'])
  })
})

describe('openPullRequest', () => {
  it("opens the branch's PR into the base branch", async () => {
    const { gh, calls } = fakeGitHub({ [`POST ${REPO}/pulls`]: { number: 7, html_url: 'https://github.com/org/site-dev/pull/7' } })
    expect(await openPullRequest(gh, { repo: 'org/site-dev', branch: 'mis/abc', base: 'main', title: 'Fix', body: 'Body' })).toEqual({
      number: 7,
      url: 'https://github.com/org/site-dev/pull/7',
    })
    expect(calls).toEqual([
      { method: 'POST', path: `${REPO}/pulls`, body: { title: 'Fix', head: 'mis/abc', base: 'main', body: 'Body', maintainer_can_modify: true } },
    ])
  })
})

describe('commit identities and subjects', () => {
  it("name a member by their address's local part, at a pseudonymous address stable per deployment secret", async () => {
    expect(await commitIdentity('maureen@example.org', 's3cret')).toEqual({
      name: 'maureen',
      email: 'fd3f4dc4405b8255@members.make-it-so.invalid',
    })
  })

  it("take a request's first line, cut to 72 characters", () => {
    expect([subjectOf('  Fix the typo on /about\nand the footer'), subjectOf(''), subjectOf('x'.repeat(80))]).toEqual([
      'Fix the typo on /about',
      'Changes from make-it-so',
      `${'x'.repeat(71)}…`,
    ])
  })
})
