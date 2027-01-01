// A whole session through the runner Durable Object: checkout, install, a turn with an attachment, collection, the
// commit and PR, and a second turn, against a scripted sandbox and a fake GitHub.
import { applyD1Migrations, runDurableObjectAlarm } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { conversationFile, MIS_DIR, restartNote, resumeNote, stopNote, turnInput, UPLOADS_DIR } from '../src/runner/core'
import { SITE_DIR } from '../src/runner/events'
import { saveUpload } from '../src/worker/files'
import { store } from '../src/worker/store'
import { dec, enc, FakeSandbox, fakeSandboxes, ok, sentMail, sentPings } from './fake-sandbox'

const ED = 'ed@example.org'
const ADMIN = 'admin@example.org'
const BASE = 'b'.repeat(40)
const V1 = '1'.repeat(40)
const V2 = '2'.repeat(40)
const C1 = 'c1'.repeat(20)
const C2 = 'c2'.repeat(20)
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7])
const REPO = '/repos/example-org/www-dev'
const line = (o: object) => `${JSON.stringify(o)}\n`

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.AUTH_MIGRATIONS)
  await applyD1Migrations(env.DB, env.MIGRATIONS)
})

afterEach(() => {
  vi.restoreAllMocks()
  fakeSandboxes.clear()
  sentMail.length = 0
  sentPings.length = 0
})

interface GitHubCall {
  method: string
  path: string
  body: unknown
}

/**
 * GitHub's API, as far as a session's commits and PR go. Blobs and trees are content-addressed, as GitHub's are, so
 * an unchanged set makes the same tree; the first `pullFailures` PR requests are refused.
 */
function fakeGitHub(pullFailures = 0) {
  const calls: GitHubCall[] = []
  let commits = 0
  const blobs = new Map<string, string>()
  const trees = new Map<string, string>()
  const commitTrees = new Map<string, string>()
  // Names count every request, unlike `calls`, which tests clear between turns.
  let requests = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    if (url.origin !== 'https://api.github.com') throw new Error(`unexpected fetch: ${req.url}`)
    expect(req.headers.get('authorization')).toBe('Bearer github_pat_test')
    const body = req.body ? JSON.parse(await req.text()) : null
    calls.push({ method: req.method, path: url.pathname, body })
    requests++
    const reply = (o: unknown, status = 201) => new Response(JSON.stringify(o), { status })
    const key = `${req.method} ${url.pathname.replace(REPO, '')}`
    const sha = url.pathname.slice(-40)
    if (key.startsWith('GET /git/commits/')) return reply({ tree: { sha: commitTrees.get(sha) ?? `tree-${sha.slice(0, 4)}` } }, 200)
    const named = (m: Map<string, string>, k: string, name: string) => m.get(k) ?? (m.set(k, name), name)
    if (key === 'POST /git/blobs') return reply({ sha: named(blobs, JSON.stringify(body), `blob-${requests}`) })
    if (key === 'POST /git/trees') return reply({ sha: named(trees, JSON.stringify(body), `tree-new-${requests}`) })
    if (key === 'POST /git/commits') {
      const made = ++commits === 1 ? C1 : C2
      commitTrees.set(made, (body as { tree: string }).tree)
      return reply({ sha: made })
    }
    if (key === 'POST /git/refs' || key.startsWith('PATCH /git/refs/heads/')) return reply({}, 200)
    if (key === 'POST /pulls' && pullFailures-- > 0) return reply({ message: 'Validation Failed', errors: [{ message: 'busy' }] }, 422)
    if (key === 'POST /pulls') return reply({ number: 7, html_url: 'https://github.com/example-org/www-dev/pull/7' })
    return reply({ message: 'Not Found' }, 404)
  })
  return calls
}

/**
 * A session with an attachment on its first message, a scripted sandbox for it, and a fake GitHub. On site
 * `checked`, make-it-so runs a build and tests after each turn that changes files; the checks named in `failing`
 * (`pnpm build`, `pnpm test`) fail.
 */
async function setup(pullFailures = 0, site = 'www') {
  const gh = fakeGitHub(pullFailures)
  const db = store(env.DB)
  const upload = await saveUpload(env, { site, member: ED, name: 'trail.png', type: 'image/png', data: PNG })
  const { session, proposal } = await db.createSession({
    site,
    viewer: { email: ED, publisher: false },
    title: null,
    prompt: 'Add the trail photo to the vision page',
    attachments: [upload],
  })
  const branch = proposal.branch
  const list = `git -C ${SITE_DIR} diff --cached --raw --no-renames -z --no-abbrev ${BASE}`
  const changed = (sha: string) => ok(`:100644 100644 ${'a'.repeat(40)} ${sha} M\0pages/vision.tsx\0`)
  const sb = new FakeSandbox({
    [`rm -rf ${SITE_DIR}`]: ok(),
    [`git clone --quiet --single-branch --branch main https://github.com/example-org/www-dev.git ${SITE_DIR}`]: ok(),
    [`git -C ${SITE_DIR} switch --quiet -c ${branch}`]: ok(),
    [`git -C ${SITE_DIR} rev-parse HEAD`]: ok(`${BASE}\n`),
    'sh -lc pnpm install': ok(),
    [`mkdir -p ${UPLOADS_DIR}/turn-1`]: ok(),
    [`git -C ${SITE_DIR} add --all`]: ok(),
    [list]: changed(V1),
    [`git -C ${SITE_DIR} cat-file blob ${V1}`]: ok('export const photo = "/images/trail.png"\n'),
    [`git -C ${SITE_DIR} cat-file blob ${V2}`]: ok('export const photo = "/images/trail-small.png"\n'),
  })
  const failing = new Set<string>()
  // Each turn: some text, then its result, then the exit status. Each check: its output, then its exit status.
  sb.onSpawn = ([cmd, turn, command], s) => {
    if (cmd === 'mis-check') {
      const fails = failing.has(command)
      s.files.set(`${MIS_DIR}/check-${turn}.out`, enc(fails ? `\x1b[31mFAIL\x1b[39m test/og.test.ts > every section has a card\n` : 'ok\n'))
      s.files.set(`${MIS_DIR}/check-${turn}.exit`, enc(fails ? '1\n' : '0\n'))
      return
    }
    s.files.set(
      `${MIS_DIR}/turn-${turn}.out`,
      enc(
        line({ type: 'assistant', message: { content: [{ type: 'text', text: `Working on turn ${turn}.` }] } }) +
          line({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', num_turns: 2, duration_ms: 9_000 }),
      ),
    )
    s.files.set(`${MIS_DIR}/turn-${turn}.exit`, enc('0\n'))
  }
  fakeSandboxes.set(session.id, sb)
  const stub = env.RUNNERS!.get(env.RUNNERS!.idFromName(session.id))
  const init = { session: session.id, site, member: ED, proposalId: proposal.id, branch }
  const journal = async () => (await db.journal(session.id)).map(b => [b.turn, b.seq, b.kind, b.body])
  const finished = { text: 'The agent finished its turn.', status: 'done', numTurns: 2, durationMs: 9_000 }
  return { gh, db, sb, stub, init, journal, upload, session, proposal, branch, list, changed, finished, failing }
}

/**
 * Turn 1 stays at work until it's stopped: a note and a tool call, then nothing. With `saved`, Claude Code has written
 * its transcript by then. Later turns play out as `setup` has them.
 */
function keepWorking(sb: FakeSandbox, saved = true) {
  const play = sb.onSpawn
  sb.onSpawn = (argv, s) => {
    if (argv[0] === 'mis-turn' && saved) s.files.set(conversationFile(argv[3]), enc('{}\n'))
    if (argv[0] !== 'mis-turn' || argv[1] !== '1') return play(argv, s)
    const content = [
      { type: 'text', text: 'Looking at the page.' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm build' } },
    ]
    s.files.set(`${MIS_DIR}/turn-1.out`, enc(line({ type: 'assistant', message: { content } })))
  }
}

const working = (text = 'The agent is working on it.') => ({ text, status: 'working' })
const stopped = (text: string) => ({ text, status: 'done', stopped: true })
const KEPT = 'The changes so far are kept but not proposed: the next message can continue from them, or have the agent undo them.'

describe('a session', () => {
  it('checks out, runs turns with attachments, and commits each to the proposal branch, opening its PR once', async () => {
    const { gh, db, sb, stub, init, journal, upload, session, proposal, branch, list, changed, finished } = await setup()
    expect(await stub.run(init)).toBe('started')
    // One step: check out, install, start the turn (whose output is all there at once), then judge and commit it.
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const pr = 'https://github.com/example-org/www-dev/pull/7'
    const turn1 = [
      [1, 0, 'user', { text: 'Add the trail photo to the vision page', attachments: [upload] }],
      [1, 1, 'status', { text: 'The agent is working on it.', status: 'working' }],
      [1, 2, 'agent', { text: 'Working on turn 1.' }],
      [1, 3, 'status', finished],
      [1, 4, 'status', { text: 'Changed files:\n- pages/vision.tsx (changed)', status: 'done' }],
      [1, 5, 'status', { text: `Committed to ${branch} (${C1.slice(0, 7)}); pull request #7: ${pr}`, status: 'done' }],
    ]
    expect(await journal()).toEqual(turn1)
    expect(sb.spawned).toEqual([['mis-turn', '1', 'claude-opus-5-5', sb.spawned[0][3], 'new']])
    expect([...sb.files.keys()]).toEqual([
      `${UPLOADS_DIR}/turn-1/trail.png`,
      `${MIS_DIR}/system.md`,
      `${MIS_DIR}/turn-1.in`,
      `${MIS_DIR}/turn-1.out`,
      `${MIS_DIR}/turn-1.exit`,
    ])
    expect(sb.files.get(`${UPLOADS_DIR}/turn-1/trail.png`)).toEqual(PNG)
    expect(dec(sb.files.get(`${MIS_DIR}/turn-1.in`)!)).toBe(
      turnInput([
        { type: 'text', text: 'Add the trail photo to the vision page' },
        {
          type: 'text',
          text: `The member attached a file, saved here:\n- ${UPLOADS_DIR}/turn-1/trail.png (image/png, 0 KB)\nCopy what you use into the site, resized and compressed as the site's conventions say; the uploads folder isn't part of your change.`,
        },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: btoa(String.fromCharCode(...PNG)) } },
      ]),
    )
    const commitBody = gh.find(c => c.path === `${REPO}/git/commits` && c.method === 'POST')!.body as { author: { email: string } }
    const author = { name: 'ed', email: commitBody.author.email }
    expect(author.email).toMatch(/^[0-9a-f]{16}@members\.make-it-so\.invalid$/)
    const message = (turn: number, subject: string, request: string) =>
      `${subject}\n\nRequested in make-it-so session ${session.id}, turn ${turn}:\n\n> ${request}\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n`
    expect(gh).toEqual([
      { method: 'GET', path: `${REPO}/git/commits/${BASE}`, body: null },
      { method: 'POST', path: `${REPO}/git/blobs`, body: { content: btoa('export const photo = "/images/trail.png"\n'), encoding: 'base64' } },
      { method: 'POST', path: `${REPO}/git/trees`, body: { base_tree: 'tree-bbbb', tree: [{ path: 'pages/vision.tsx', mode: '100644', type: 'blob', sha: 'blob-2' }] } },
      { method: 'POST', path: `${REPO}/git/commits`, body: { message: message(1, 'Add the trail photo to the vision page', 'Add the trail photo to the vision page'), tree: 'tree-new-3', parents: [BASE], author } },
      { method: 'POST', path: `${REPO}/git/refs`, body: { ref: `refs/heads/${branch}`, sha: C1 } },
      {
        method: 'POST',
        path: `${REPO}/pulls`,
        body: {
          title: 'Add the trail photo to the vision page',
          head: branch,
          base: 'main',
          body: `Requested by ed in make-it-so session \`${session.id}\`:\n\n> Add the trail photo to the vision page\n\nmake-it-so commits each turn of the session to this branch.`,
          maintainer_can_modify: true,
        },
      },
    ])
    const p1 = await db.proposalById(proposal.id)
    expect([p1!.headSha, p1!.prNumber, p1!.status]).toEqual([C1, 7, 'open'])
    // The admins hear of the PR once; later commits to it aren't news.
    const prPing = [`Pull request #7 opened on www, for ${ED}: session ${session.id}`, pr, `Session: https://mis.example.org/s/www/sessions/${session.id}`].join('\n')
    expect(sentPings).toEqual([prPing])

    // With no message waiting, the next step asks for one.
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const waiting = (await db.getSession(session.id, 'www', { email: ED, publisher: false }))!
    expect([waiting.lifecycle, waiting.attention, waiting.attentionMessage]).toEqual(['running', 'attention', 'Waiting for your next message'])

    // A second message: the same Claude Code session resumes, and its commit moves the branch on, with no new PR, under
    // the agent's summary of the change, which make-it-so then removes.
    gh.length = 0
    sb.script[list] = changed(V2)
    sb.files.set(`${MIS_DIR}/summary`, enc('Use the smaller trail photo on the vision page\n'))
    await db.addMessage(session.id, ED, 'Use the smaller version')
    expect(await stub.run(init)).toBe('running')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(sb.spawned).toEqual([
      ['mis-turn', '1', 'claude-opus-5-5', sb.spawned[0][3], 'new'],
      ['mis-turn', '2', 'claude-opus-5-5', sb.spawned[0][3], 'resume'],
    ])
    expect((await journal()).slice(turn1.length)).toEqual([
      [2, 0, 'user', { text: 'Use the smaller version' }],
      [2, 1, 'status', { text: 'The agent is working on it.', status: 'working' }],
      [2, 2, 'agent', { text: 'Working on turn 2.' }],
      [2, 3, 'status', finished],
      [2, 4, 'status', { text: 'Changed files:\n- pages/vision.tsx (changed)', status: 'done' }],
      [2, 5, 'status', { text: `Committed to ${branch} (${C2.slice(0, 7)}); pull request #7: ${pr}`, status: 'done' }],
    ])
    expect(gh.map(c => [c.method, c.path.replace(REPO, ''), c.path.endsWith('/commits') && c.method === 'POST' ? (c.body as { parents: string[] }).parents : null])).toEqual([
      ['GET', `/git/commits/${BASE}`, null],
      ['GET', `/git/commits/${C1}`, null],
      ['POST', '/git/blobs', null],
      ['POST', '/git/trees', null],
      ['POST', '/git/commits', [C1]],
      ['PATCH', `/git/refs/heads/${branch}`, null],
    ])
    expect([(gh.find(c => c.path === `${REPO}/git/commits` && c.method === 'POST')!.body as { message: string }).message, sb.files.has(`${MIS_DIR}/summary`)]).toEqual([
      message(2, 'Use the smaller trail photo on the vision page', 'Use the smaller version'),
      false,
    ])
    expect((await db.events(proposal.id)).map(e => [e.kind, e.detail && JSON.parse(e.detail)])).toEqual([
      ['created', null],
      ['session', null],
      ['patch', { turn: 1, files: [{ path: 'pages/vision.tsx', status: 'M' }], violations: [] }],
      ['commit', { turn: 1, sha: C1 }],
      ['pr', { number: 7, url: pr }],
      ['patch', { turn: 2, files: [{ path: 'pages/vision.tsx', status: 'M' }], violations: [] }],
      ['commit', { turn: 2, sha: C2 }],
    ])
    expect((await db.proposalById(proposal.id))!.headSha).toBe(C2)
    expect(sentPings).toEqual([prPing])

    // A turn that changes nothing says so, rather than listing the session's files again, and commits nothing.
    gh.length = 0
    const turns12 = await journal()
    await db.addMessage(session.id, ED, 'What does the vision page say now?')
    expect(await stub.run(init)).toBe('running')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect((await journal()).slice(turns12.length)).toEqual([
      [3, 0, 'user', { text: 'What does the vision page say now?' }],
      [3, 1, 'status', { text: 'The agent is working on it.', status: 'working' }],
      [3, 2, 'agent', { text: 'Working on turn 3.' }],
      [3, 3, 'status', finished],
      [3, 4, 'status', { text: 'No files changed this turn.', status: 'done' }],
    ])
    expect([gh, (await db.proposalById(proposal.id))!.headSha]).toEqual([[], C2])
  })

  it("opens the PR at a later turn when GitHub refused it, even with nothing new to commit", async () => {
    const { gh, db, stub, init, journal, proposal, branch } = await setup(1)
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const statuses = async (turn: number) =>
      (await journal()).filter(([t, , kind]) => t === turn && kind === 'status').map(([, , , body]) => (body as { text: string }).text)
    expect((await statuses(1)).slice(-1)).toEqual([
      'GitHub refused a step (opening the pull request: GitHub said 422: Validation Failed; busy). The changes are kept, and the next turn tries again.',
    ])
    const p1 = (await db.proposalById(proposal.id))!
    expect([p1.headSha, p1.prNumber]).toEqual([C1, null])
    const page = `Session: https://mis.example.org/s/www/sessions/${init.session}`
    expect(sentPings).toEqual([
      [`GitHub refused a step on www, for ${ED}: session ${init.session}`, '`opening the pull request: GitHub said 422: Validation Failed; busy`', page].join('\n'),
    ])
    sentPings.length = 0

    // The next turn changes nothing: the same tree, so no commit, and the PR opens.
    gh.length = 0
    await db.addMessage(init.session, ED, 'Is it done?')
    expect(await stub.run(init)).toBe('running')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect((await statuses(2)).slice(-2)).toEqual([
      'No files changed this turn.',
      `Opened pull request #7 for ${branch}: https://github.com/example-org/www-dev/pull/7`,
    ])
    expect(gh.map(c => `${c.method} ${c.path.replace(REPO, '')}`)).toEqual([
      `GET /git/commits/${BASE}`,
      `GET /git/commits/${C1}`,
      'POST /git/blobs',
      'POST /git/trees',
      'POST /pulls',
    ])
    // Titled with, and quoting, the request that started the proposal, not the message the PR opened at.
    const { title, body } = gh.at(-1)!.body as { title: string; body: string }
    expect([title, body]).toEqual([
      'Add the trail photo to the vision page',
      `Requested by ed in make-it-so session \`${init.session}\`:\n\n> Add the trail photo to the vision page\n\nmake-it-so commits each turn of the session to this branch.`,
    ])
    const p2 = (await db.proposalById(proposal.id))!
    expect([p2.headSha, p2.prNumber]).toEqual([C1, 7])
    expect(sentPings).toEqual([[`Pull request #7 opened on www, for ${ED}: session ${init.session}`, 'https://github.com/example-org/www-dev/pull/7', page].join('\n')])
  })

  it('restarts a stopped sandbox from the proposal branch, restoring the kept changes, and tells the agent and the member', async () => {
    const { gh, db, sb, stub, init, journal, session, branch, list, changed } = await setup()
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const turn1 = await journal()
    const firstClaude = sb.spawned[0][3]

    // The container idles out; then the member writes again.
    sb.stopped = true
    sb.calls = []
    gh.length = 0
    sb.script[list] = changed(V2)
    Object.assign(sb.script, {
      [`git -C ${SITE_DIR} fetch --quiet origin refs/heads/${branch}`]: ok(),
      [`git -C ${SITE_DIR} switch --quiet -c ${branch} FETCH_HEAD`]: ok(),
      [`git -C ${SITE_DIR} rev-parse HEAD`]: ok(`${C1}\n`),
      [`git -C ${SITE_DIR} diff --cached --raw --no-renames -z --no-abbrev ${C1}`]: changed(V2),
    })
    await db.addMessage(session.id, ED, 'Use the smaller version')
    expect(await stub.run(init)).toBe('running')
    expect(await runDurableObjectAlarm(stub)).toBe(true)

    // A fresh checkout of the branch as committed, the kept change set written back, then the turn, in a new
    // Claude Code session that's told what it's missing.
    expect(sb.calls.map(c => c.argv.join(' ')).slice(0, 7)).toEqual([
      `rm -rf ${SITE_DIR}`,
      `git clone --quiet --single-branch --branch main https://github.com/example-org/www-dev.git ${SITE_DIR}`,
      `git -C ${SITE_DIR} fetch --quiet origin refs/heads/${branch}`,
      `git -C ${SITE_DIR} switch --quiet -c ${branch} FETCH_HEAD`,
      `git -C ${SITE_DIR} rev-parse HEAD`,
      'sh -lc pnpm install',
      `sh -c mkdir -p "$(dirname "$1")" && cat > "$1" sh ${SITE_DIR}/pages/vision.tsx`,
    ])
    expect(sb.calls[6].stdin).toBe('export const photo = "/images/trail.png"\n')
    const secondClaude = sb.spawned[1][3]
    expect([sb.spawned[1], secondClaude === firstClaude]).toEqual([['mis-turn', '2', 'claude-opus-5-5', secondClaude, 'new'], false])
    expect(dec(sb.files.get(`${MIS_DIR}/turn-2.in`)!)).toBe(
      turnInput([
        {
          type: 'text',
          text: `make-it-so restarted your sandbox, so you don't have this session's earlier conversation. The checkout (${branch}) has the changes from it.\n\nThe member's earlier requests, oldest first:\n- Add the trail photo to the vision page\n\nTheir new message follows.`,
        },
        { type: 'text', text: 'Use the smaller version' },
      ]),
    )
    expect((await journal()).slice(turn1.length).map(([turn, seq, kind, body]) => [turn, seq, kind, (body as { text: string }).text])).toEqual([
      [2, 0, 'user', 'Use the smaller version'],
      [2, 1, 'status', 'The agent is working on it.'],
      [2, 2, 'status', `The sandbox had stopped, so make-it-so restarted it from ${branch}. The agent starts without this chat's earlier turns, but with their changes.`],
      [2, 3, 'agent', 'Working on turn 2.'],
      [2, 4, 'status', 'The agent finished its turn.'],
      [2, 5, 'status', 'Changed files:\n- pages/vision.tsx (changed)'],
      [2, 6, 'status', `Committed to ${branch} (${C2.slice(0, 7)}); pull request #7: https://github.com/example-org/www-dev/pull/7`],
    ])
    // The commit builds on the branch's head, which is also now the checkout's base.
    expect(gh.map(c => `${c.method} ${c.path.replace(REPO, '')}`)).toEqual([
      `GET /git/commits/${C1}`,
      'POST /git/blobs',
      'POST /git/trees',
      'POST /git/commits',
      `PATCH /git/refs/heads/${branch}`,
    ])
    const after = (await db.getSession(session.id, 'www', { email: ED, publisher: false }))!
    expect([after.lifecycle, after.baseSha]).toEqual(['running', C1])

    // Stopped again, and a turn that only answers a question: the checkout of the branch has every change, so the
    // turn changed nothing, and there's nothing to commit.
    sb.stopped = true
    gh.length = 0
    const turns12 = await journal()
    Object.assign(sb.script, {
      [`git -C ${SITE_DIR} rev-parse HEAD`]: ok(`${C2}\n`),
      [`git -C ${SITE_DIR} diff --cached --raw --no-renames -z --no-abbrev ${C2}`]: ok(''),
    })
    await db.addMessage(session.id, ED, 'What does the vision page say now?')
    expect(await stub.run(init)).toBe('running')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect((await journal()).slice(turns12.length).map(([turn, seq, kind, body]) => [turn, seq, kind, (body as { text: string }).text])).toEqual([
      [3, 0, 'user', 'What does the vision page say now?'],
      [3, 1, 'status', 'The agent is working on it.'],
      [3, 2, 'status', `The sandbox had stopped, so make-it-so restarted it from ${branch}. The agent starts without this chat's earlier turns, but with their changes.`],
      [3, 3, 'agent', 'Working on turn 3.'],
      [3, 4, 'status', 'The agent finished its turn.'],
      [3, 5, 'status', 'No files changed this turn.'],
    ])
    expect(gh).toEqual([])
  })

  it("resumes the agent's conversation after a restart, from its transcript as of the last turn's end", async () => {
    const { db, sb, stub, init, journal, session, branch, list, changed } = await setup()
    // Claude Code appends each turn to its transcript.
    const play = sb.onSpawn
    sb.onSpawn = (argv, s) => {
      play(argv, s)
      if (argv[0] !== 'mis-turn') return
      const file = conversationFile(argv[3])
      s.files.set(file, enc(dec(s.files.get(file) ?? new Uint8Array()) + `{"turn":"${argv[1]}"}\n`))
    }
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const turn1 = await journal()
    const claude = sb.spawned[0][3]

    sb.stopped = true
    sb.calls = []
    sb.script[list] = changed(V2)
    Object.assign(sb.script, {
      [`git -C ${SITE_DIR} fetch --quiet origin refs/heads/${branch}`]: ok(),
      [`git -C ${SITE_DIR} switch --quiet -c ${branch} FETCH_HEAD`]: ok(),
      [`git -C ${SITE_DIR} rev-parse HEAD`]: ok(`${C1}\n`),
      [`git -C ${SITE_DIR} diff --cached --raw --no-renames -z --no-abbrev ${C1}`]: changed(V2),
    })
    await db.addMessage(session.id, ED, 'Use the smaller version')
    expect(await stub.run(init)).toBe('running')
    expect(await runDurableObjectAlarm(stub)).toBe(true)

    // The kept files, then the transcript, written back; the same Claude Code session resumes, told what's gone.
    expect(sb.calls.slice(6, 8).map(c => [c.argv.at(-1), c.stdin])).toEqual([
      [`${SITE_DIR}/pages/vision.tsx`, 'export const photo = "/images/trail.png"\n'],
      [conversationFile(claude), '{"turn":"1"}\n'],
    ])
    expect(sb.spawned[1]).toEqual(['mis-turn', '2', 'claude-opus-5-5', claude, 'resume'])
    expect(dec(sb.files.get(`${MIS_DIR}/turn-2.in`)!)).toBe(
      turnInput([
        { type: 'text', text: resumeNote(branch) },
        { type: 'text', text: 'Use the smaller version' },
      ]),
    )
    expect(dec(sb.files.get(conversationFile(claude))!)).toBe('{"turn":"1"}\n{"turn":"2"}\n')
    expect((await journal()).slice(turn1.length, turn1.length + 3).map(([turn, seq, kind, body]) => [turn, seq, kind, (body as { text: string }).text])).toEqual([
      [2, 0, 'user', 'Use the smaller version'],
      [2, 1, 'status', 'The agent is working on it.'],
      [2, 2, 'status', `The sandbox had stopped, so make-it-so restarted it from ${branch}, and the agent continues this chat.`],
    ])

    // Stopped again: the transcript kept at turn 2's end is the one restored.
    sb.stopped = true
    sb.calls = []
    Object.assign(sb.script, {
      [`git -C ${SITE_DIR} rev-parse HEAD`]: ok(`${C2}\n`),
      [`git -C ${SITE_DIR} diff --cached --raw --no-renames -z --no-abbrev ${C2}`]: ok(''),
    })
    await db.addMessage(session.id, ED, 'What does the vision page say now?')
    expect(await stub.run(init)).toBe('running')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect([sb.spawned[2], dec(sb.files.get(conversationFile(claude))!)]).toEqual([
      ['mis-turn', '3', 'claude-opus-5-5', claude, 'resume'],
      '{"turn":"1"}\n{"turn":"2"}\n{"turn":"3"}\n',
    ])
  })

  it("runs the site's build and tests before committing, and has the agent fix a check that fails", async () => {
    const { gh, db, sb, stub, init, journal, session, branch, list, changed, finished, failing } = await setup(0, 'checked')
    failing.add('pnpm test')
    const play = sb.onSpawn
    sb.onSpawn = (argv, s) => {
      play(argv, s)
      // The fix changes the file again, and the tests pass on it.
      if (argv[0] === 'mis-turn' && argv[1] === '1-1') {
        s.script[list] = changed(V2)
        failing.clear()
      }
    }
    expect(await stub.run(init)).toBe('started')
    // The turn, then each check and the fix, a step each, until the commit.
    for (let i = 0; i < 6; i++) expect(await runDurableObjectAlarm(stub)).toBe(true)
    const claude = sb.spawned[0][3]
    expect(sb.spawned).toEqual([
      ['mis-turn', '1', 'claude-opus-5-5', claude, 'new'],
      ['mis-check', '1-0', 'pnpm build'],
      ['mis-check', '1-1', 'pnpm test'],
      ['mis-turn', '1-1', 'claude-opus-5-5', claude, 'resume'],
      ['mis-check', '1-1-0', 'pnpm build'],
      ['mis-check', '1-1-1', 'pnpm test'],
    ])
    expect(dec(sb.files.get(`${MIS_DIR}/turn-1-1.in`)!)).toBe(
      turnInput([
        {
          type: 'text',
          text: "make-it-so ran the site's tests (`pnpm test`) on your changes, and it failed (exit 1). The end of its output:\n\n```\nFAIL test/og.test.ts > every section has a card\n```\n\nFix what your changes broke, without changing or skipping the check. If the failure isn't caused by your changes, say so instead. Your last message goes to the member, who was told only that the check failed.",
        },
      ]),
    )
    const checking = { text: 'make-it-so is checking that the site builds and its tests pass.', status: 'working' }
    expect((await journal()).slice(1)).toEqual([
      [1, 1, 'status', { text: 'The agent is working on it.', status: 'working' }],
      [1, 2, 'agent', { text: 'Working on turn 1.' }],
      [1, 3, 'status', finished],
      [1, 4, 'status', { text: 'Changed files:\n- pages/vision.tsx (changed)', status: 'done' }],
      [1, 5, 'status', checking],
      [1, 6, 'tool', { text: 'make-it-so ran pnpm test', tool: 'check', id: 'check-1-1' }],
      [1, 7, 'tool', { text: 'FAIL test/og.test.ts > every section has a card', result: 'check-1-1', isError: true }],
      [1, 8, 'status', { text: "The site's tests fail with these changes, so the agent is fixing that first.", status: 'working' }],
      [1, 9, 'agent', { text: 'Working on turn 1-1.' }],
      [1, 10, 'status', finished],
      [1, 11, 'status', checking],
      [1, 12, 'status', { text: 'Checked: the site builds and its tests pass.', status: 'done' }],
      [1, 13, 'status', { text: `Committed to ${branch} (${C1.slice(0, 7)}); pull request #7: https://github.com/example-org/www-dev/pull/7`, status: 'done' }],
    ])
    // One commit, of the fixed file.
    expect(gh.filter(c => c.path.endsWith('/git/blobs')).map(c => atob((c.body as { content: string }).content))).toEqual([
      'export const photo = "/images/trail-small.png"\n',
    ])
    expect((await db.events(init.proposalId)).map(e => [e.kind, e.detail && JSON.parse(e.detail)]).slice(2, 4)).toEqual([
      ['patch', { turn: 1, files: [{ path: 'pages/vision.tsx', status: 'M' }], violations: [] }],
      ['patch', { turn: 1, fix: 1, files: [{ path: 'pages/vision.tsx', status: 'M' }], violations: [] }],
    ])
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const after = (await db.getSession(session.id, 'checked', { email: ED, publisher: false }))!
    expect([after.attention, after.attentionMessage]).toEqual(['attention', 'Waiting for your next message'])
  })

  it('proposes nothing while a check still fails after the fixes, and checks the kept changes again at the next turn', async () => {
    const { gh, db, sb, stub, init, journal, session, branch, failing } = await setup(0, 'checked')
    failing.add('pnpm test')
    expect(await stub.run(init)).toBe('started')
    // The turn, then build, tests and a fix, twice, then build and tests a last time; then waiting.
    for (let i = 0; i < 10; i++) expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(sb.spawned.map(a => a.slice(0, 2).join(' '))).toEqual([
      'mis-turn 1',
      'mis-check 1-0',
      'mis-check 1-1',
      'mis-turn 1-1',
      'mis-check 1-1-0',
      'mis-check 1-1-1',
      'mis-turn 1-2',
      'mis-check 1-2-0',
      'mis-check 1-2-1',
    ])
    const texts = async () => (await journal()).map(([, , , body]) => (body as { text: string }).text)
    expect((await texts()).slice(-4)).toEqual([
      'make-it-so is checking that the site builds and its tests pass.',
      'make-it-so ran pnpm test',
      'FAIL test/og.test.ts > every section has a card',
      "The site's tests fail with these changes, so they aren't proposed. They're kept: reply to have the agent try again, or ask a developer.",
    ])
    expect(gh).toEqual([])
    const blocked = (await db.getSession(session.id, 'checked', { email: ED, publisher: false }))!
    expect([blocked.attention, blocked.attentionMessage]).toEqual(['blocked', "The site's tests fail with these changes: reply to have the agent try again"])
    expect(sentPings).toEqual([
      [
        `Turn 1 ended blocked on checked, for ${ED}: session ${session.id}`,
        "`The site's tests fail with these changes: reply to have the agent try again`",
        `Session: https://mis.example.org/s/checked/sessions/${session.id}`,
      ].join('\n'),
    ])

    // The member asks again; the agent changes nothing more, the tests pass this time, and the kept changes go in.
    failing.clear()
    const before = (await journal()).length
    await db.addMessage(session.id, ED, 'Try again')
    expect(await stub.run(init)).toBe('running')
    for (let i = 0; i < 3; i++) expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect((await texts()).slice(before)).toEqual([
      'Try again',
      'The agent is working on it.',
      'Working on turn 2.',
      'The agent finished its turn.',
      'No files changed this turn.',
      'make-it-so is checking that the site builds and its tests pass.',
      'Checked: the site builds and its tests pass.',
      `Committed to ${branch} (${C1.slice(0, 7)}); pull request #7: https://github.com/example-org/www-dev/pull/7`,
    ])
  })

  it('emails the end of each turn to the member, when the session started by email', async () => {
    const { db, stub, init, session } = await setup()
    await db.addEmailThread({ sessionId: session.id, member: ED, subject: 'Add the trail photo to the vision page' })
    await db.addEmailMessage({ messageId: 'm1@example.org', sessionId: session.id, direction: 'in' })
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(sentMail.map(m => ({ ...m, messageId: m.messageId.replace(/^[a-z0-9]{10}\./, '<id>.') }))).toEqual([
      {
        from: '"www" <www@mis.example.org>',
        to: ED,
        subject: 'Re: Add the trail photo to the vision page',
        text: [
          'Working on turn 1.',
          `The whole conversation, and every change: https://mis.example.org/s/www/sessions/${session.id}`,
          'Reply to this email to ask for more, or to answer the agent. (make-it-so, for www)',
        ].join('\n\n'),
        replyTo: `www+${session.id}@mis.example.org`,
        messageId: '<id>.mis@mis.example.org',
        inReplyTo: 'm1@example.org',
        references: ['m1@example.org'],
      },
    ])
  })
})

describe("reads of the org's sites", () => {
  it("land in the turn's journal at its next step, after what the agent did by then, each once", async () => {
    const { sb, stub, init, journal } = await setup()
    keepWorking(sb)
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const started = (await journal()).slice(1)
    await stub.noteRead('GET https://example.org/: 200, 35 B')
    await stub.noteRead('GET https://data.example.org/og.png: 200, 48 KB')
    sb.files.set(`${MIS_DIR}/turn-1.out`, enc(dec(sb.files.get(`${MIS_DIR}/turn-1.out`)!) + line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Read the pages.' }] } })))
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect([started, (await journal()).slice(1 + started.length)]).toEqual([
      [
        [1, 1, 'status', working()],
        [1, 2, 'agent', { text: 'Looking at the page.' }],
        [1, 3, 'tool', { text: 'Bash pnpm build', tool: 'Bash', id: 't1' }],
      ],
      [
        [1, 4, 'agent', { text: 'Read the pages.' }],
        [1, 5, 'tool', { text: 'GET https://example.org/: 200, 35 B' }],
        [1, 6, 'tool', { text: 'GET https://data.example.org/og.png: 200, 48 KB' }],
      ],
    ])
  })
})

describe('stopping a turn', () => {
  it("ends the agent's work, keeps its changes unproposed, and starts on the message waiting behind it", async () => {
    const { gh, db, sb, stub, init, journal, session, branch, list, changed } = await setup()
    keepWorking(sb)
    expect(await stub.run(init)).toBe('started')
    expect(await stub.stop(1, ED)).toBe(false)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    await db.addMessage(session.id, ED, 'Use the smaller version')
    // Only the turn the agent is on.
    expect([await stub.stop(2, ADMIN), await stub.stop(1, ADMIN)]).toEqual([false, true])
    const stopping = (await db.sessionById(session.id))!
    expect([stopping.activeTurn, stopping.attention, stopping.attentionMessage]).toEqual([1, 'ok', 'Stopping the agent'])

    // Claude Code ends with an error of its own, which says nothing the stop doesn't.
    sb.files.set(`${MIS_DIR}/turn-1.out`, enc(dec(sb.files.get(`${MIS_DIR}/turn-1.out`)!) + line({ type: 'result', subtype: 'error_during_execution', is_error: true })))
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(sb.calls.filter(c => c.argv[0] === 'mis-stop').map(c => c.argv)).toEqual([['mis-stop', 'turn-1']])
    expect((await journal()).slice(1)).toEqual([
      [1, 1, 'status', working()],
      [1, 2, 'agent', { text: 'Looking at the page.' }],
      [1, 3, 'tool', { text: 'Bash pnpm build', tool: 'Bash', id: 't1' }],
      [1, 4, 'status', { text: 'Changed files:\n- pages/vision.tsx (changed)', status: 'done' }],
      [1, 5, 'status', stopped(`Stopped by ${ADMIN}. ${KEPT}`)],
      [2, 0, 'user', { text: 'Use the smaller version' }],
    ])
    expect(gh).toEqual([])
    const after = (await db.sessionById(session.id))!
    expect([after.activeTurn, after.attentionMessage]).toEqual([null, null])
    expect(await stub.stop(1, ADMIN)).toBe(false)

    // The waiting message: the same conversation, told of the stop; what's in the checkout by its end is proposed.
    sb.script[list] = changed(V2)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(sb.spawned).toEqual([
      ['mis-turn', '1', 'claude-opus-5-5', sb.spawned[0][3], 'new'],
      ['mis-turn', '2', 'claude-opus-5-5', sb.spawned[0][3], 'resume'],
    ])
    expect(dec(sb.files.get(`${MIS_DIR}/turn-2.in`)!)).toBe(
      turnInput([
        { type: 'text', text: stopNote('Add the trail photo to the vision page') },
        { type: 'text', text: 'Use the smaller version' },
      ]),
    )
    expect((await journal()).slice(-1)).toEqual([
      [2, 5, 'status', { text: `Committed to ${branch} (${C1.slice(0, 7)}); pull request #7: https://github.com/example-org/www-dev/pull/7`, status: 'done' }],
    ])
    expect(gh.filter(c => c.path.endsWith('/git/blobs')).map(c => atob((c.body as { content: string }).content))).toEqual(['export const photo = "/images/trail-small.png"\n'])
    expect((await db.events(init.proposalId)).map(e => [e.kind, e.actor, e.detail && JSON.parse(e.detail)]).slice(2, 4)).toEqual([
      ['patch', null, { turn: 1, files: [{ path: 'pages/vision.tsx', status: 'M' }], violations: [] }],
      ['stopped', ADMIN, { turn: 1 }],
    ])

    // The turn after that isn't told again.
    await db.addMessage(session.id, ED, 'Thanks')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(dec(sb.files.get(`${MIS_DIR}/turn-3.in`)!)).toBe(turnInput([{ type: 'text', text: 'Thanks' }]))
  })

  it('starts a new conversation when stopped before Claude Code saved one, telling the agent what it missed', async () => {
    const { db, sb, stub, init, session, branch } = await setup()
    keepWorking(sb, false)
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await stub.stop(1, ED)).toBe(true)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    await db.addMessage(session.id, ED, 'Use the smaller version')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const [first, second] = sb.spawned
    expect([second, second[3] === first[3]]).toEqual([['mis-turn', '2', 'claude-opus-5-5', second[3], 'new'], false])
    const request = 'Add the trail photo to the vision page'
    expect(dec(sb.files.get(`${MIS_DIR}/turn-2.in`)!)).toBe(
      turnInput([
        { type: 'text', text: stopNote(request) },
        { type: 'text', text: restartNote(branch, [request], false) },
        { type: 'text', text: 'Use the smaller version' },
      ]),
    )
  })

  it("ends make-it-so's checks, which run again on the kept changes at the next turn", async () => {
    const { gh, db, sb, stub, init, journal, session, branch, finished } = await setup(0, 'checked')
    const play = sb.onSpawn
    sb.onSpawn = (argv, s) => {
      if (argv[0] === 'mis-turn') s.files.set(conversationFile(argv[3]), enc('{}\n'))
      // The first build hangs.
      if (argv[0] !== 'mis-check' || argv[1] !== '1-0') play(argv, s)
    }
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await stub.stop(1, ED)).toBe(true)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(sb.calls.filter(c => c.argv[0] === 'mis-stop').map(c => c.argv)).toEqual([['mis-stop', 'check-1-0']])
    const checking = working('make-it-so is checking that the site builds and its tests pass.')
    expect((await journal()).slice(2)).toEqual([
      [1, 2, 'agent', { text: 'Working on turn 1.' }],
      [1, 3, 'status', finished],
      [1, 4, 'status', { text: 'Changed files:\n- pages/vision.tsx (changed)', status: 'done' }],
      [1, 5, 'status', checking],
      [1, 6, 'status', stopped(`Stopped by ${ED}. ${KEPT}`)],
    ])
    expect(gh).toEqual([])
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const waiting = (await db.sessionById(session.id))!
    expect([waiting.attention, waiting.attentionMessage]).toEqual(['attention', 'Waiting for your next message'])

    await db.addMessage(session.id, ED, 'Go ahead')
    expect(await stub.run(init)).toBe('running')
    for (let i = 0; i < 3; i++) expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect((await journal()).slice(9).map(([, , , body]) => (body as { text: string }).text)).toEqual([
      'Working on turn 2.',
      'The agent finished its turn.',
      'No files changed this turn.',
      checking.text,
      'Checked: the site builds and its tests pass.',
      `Committed to ${branch} (${C1.slice(0, 7)}); pull request #7: https://github.com/example-org/www-dev/pull/7`,
    ])
  })

  it("doesn't restart a turn cut off by its sandbox stopping, once asked to stop it", async () => {
    const { sb, stub, init, journal } = await setup()
    keepWorking(sb)
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    sb.stopped = true
    expect(await stub.stop(1, ED)).toBe(true)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(sb.spawned.length).toBe(1)
    expect((await journal()).slice(4)).toEqual([[1, 4, 'status', stopped(`Stopped by ${ED} before the agent started.`)]])
  })

  it('keeps the last changes that passed when the half-done ones break a rule, without refusing them', async () => {
    const { db, sb, stub, init, journal, session, list } = await setup()
    keepWorking(sb)
    sb.script[list] = ok(`:000000 100644 ${'0'.repeat(40)} ${V1} A\0notes.md\0`)
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await stub.stop(1, ED)).toBe(true)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const left = "The agent's unfinished changes aren't proposed: the next message can continue from them, or have the agent undo them."
    expect((await journal()).slice(4)).toEqual([[1, 4, 'status', stopped(`Stopped by ${ED}. ${left}`)]])
    expect((await db.events(init.proposalId)).map(e => e.kind)).toEqual(['created', 'session', 'stopped'])
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect((await db.sessionById(session.id))!.attention).toBe('attention')
  })

  it('tells someone who asked by email that it was stopped, not by whom, nor the note it was working from', async () => {
    const { db, sb, stub, init, session } = await setup()
    keepWorking(sb)
    await db.addEmailThread({ sessionId: session.id, member: ED, subject: 'Add the trail photo' })
    expect(await stub.run(init)).toBe('started')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await stub.stop(1, ADMIN)).toBe(true)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(sentMail.map(m => m.text)).toEqual([
      [
        "This was stopped before it finished, so nothing from it is proposed.",
        `The whole conversation, and every change: https://mis.example.org/s/www/sessions/${session.id}`,
        'Reply to this email to ask for more, or to answer the agent. (make-it-so, for www)',
      ].join('\n\n'),
    ])
  })
})
