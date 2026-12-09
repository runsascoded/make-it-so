// Sessions by email: parsing and screening a message, the `email()` handler's sessions, and a turn's reply.
import { d1Allowlist } from '@open-athena/auth/d1'
import { applyD1Migrations } from 'cloudflare:test'
import { env as testEnv } from 'cloudflare:workers'
import { beforeAll, describe, expect, it } from 'vitest'
import { addressed, dmarcPass, parseEmail, screen, stripQuoted } from '../src/email/inbound'
import type { Inbound } from '../src/email/inbound'
import type { Outgoing } from '../src/email/outbound'
import { handleEmail, replyToTurn } from '../src/worker/email'
import type { Env } from '../src/worker/env'
import type { RunnerInit } from '../src/worker/runner'
import { store } from '../src/worker/store'
import { enc } from './fake-sandbox'
import { TEST_CONFIG } from './worker'

const ED = 'ed@example.org'
const FLO = 'flo@example.org'
const SITE = 'www@mis.example.org'
const PASS = 'mx.cloudflare.net; spf=pass smtp.mailfrom=example.org; dkim=pass header.d=example.org; dmarc=pass header.from=example.org'
const env = testEnv as unknown as Env
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7])

interface Raw {
  from?: string
  subject?: string
  body?: string
  messageId: string
  inReplyTo?: string
  references?: string
  auth?: string | null
  headers?: string[]
  files?: { name: string; type: string; data: Uint8Array }[]
}

/** A message as Cloudflare's MX hands it over: its `Authentication-Results` first. */
function raw(o: Raw): Uint8Array {
  const head = [
    ...(o.auth === null ? [] : [`Authentication-Results: ${o.auth ?? PASS}`]),
    `From: Ed Example <${o.from ?? ED}>`,
    `To: ${SITE}`,
    `Subject: ${o.subject ?? 'Add the cleanup to the events page'}`,
    `Message-ID: <${o.messageId}>`,
    ...(o.inReplyTo ? [`In-Reply-To: <${o.inReplyTo}>`] : []),
    ...(o.references ? [`References: ${o.references}`] : []),
    ...(o.headers ?? []),
    'MIME-Version: 1.0',
  ]
  const body = o.body ?? 'Saturday the 14th at 10, at the Sixth Street end.\n\n-- \nEd'
  if (!o.files?.length) return enc([...head, 'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\r\n'))
  const parts = [
    ['Content-Type: text/plain; charset=utf-8', '', body].join('\r\n'),
    ...o.files.map(f =>
      [
        `Content-Type: ${f.type}; name="${f.name}"`,
        `Content-Disposition: attachment; filename="${f.name}"`,
        'Content-Transfer-Encoding: base64',
        '',
        btoa(String.fromCharCode(...f.data)),
      ].join('\r\n'),
    ),
  ]
  return enc([...head, 'Content-Type: multipart/mixed; boundary="b"', '', ...parts.map(p => `--b\r\n${p}`), '--b--', ''].join('\r\n'))
}

beforeAll(async () => {
  await applyD1Migrations(testEnv.AUTH_DB, testEnv.AUTH_MIGRATIONS)
  await applyD1Migrations(testEnv.DB, testEnv.MIGRATIONS)
  const allow = d1Allowlist(env.AUTH_DB)
  for (const email of [ED, FLO]) await allow.put({ email, scopes: ['www:propose'], source: 'manual', note: null, addedBy: null, updatedAt: 0 })
})

describe('parseEmail', () => {
  it("reads a message's addresses, threading, text and files, and believes only Cloudflare's DMARC verdict", async () => {
    const e = await parseEmail(
      raw({
        messageId: 'm2@example.org',
        inReplyTo: 'r1.mis@mis.example.org',
        references: '<m1@example.org>\r\n <r1.mis@mis.example.org>',
        subject: 'Re: Add the cleanup',
        body: 'Make it 11.',
        files: [{ name: 'cleanup.png', type: 'image/png', data: PNG }],
      }),
    )
    expect(e).toEqual({
      messageId: 'm2@example.org',
      from: ED,
      subject: 'Re: Add the cleanup',
      text: 'Make it 11.',
      inReplyTo: 'r1.mis@mis.example.org',
      references: ['m1@example.org', 'r1.mis@mis.example.org'],
      autoSubmitted: false,
      listId: false,
      dmarc: true,
      attachments: [{ name: 'cleanup.png', type: 'image/png', data: PNG }],
    } satisfies Inbound)
    const flags = await parseEmail(raw({ messageId: 'm3@example.org', headers: ['Auto-Submitted: auto-replied', 'List-Id: <board.example.org>'] }))
    expect([flags.autoSubmitted, flags.listId]).toEqual([true, true])
  })

  it('takes DMARC passing for the From domain from the first Authentication-Results, if Cloudflare wrote it', () => {
    expect(
      [
        PASS,
        'mx.cloudflare.net (comment); spf=fail; dkim=pass (aligned) header.d=example.org; dmarc=pass (p=none) header.from=example.org',
        'mx.cloudflare.net; dmarc=pass header.from=elsewhere.org',
        'mx.cloudflare.net; spf=pass; dkim=pass; dmarc=fail header.from=example.org',
        'mx.google.com; dmarc=pass header.from=example.org',
        undefined,
      ].map(r => dmarcPass(r, ED)),
    ).toEqual([true, true, false, false, false, false])
  })
})

describe('stripQuoted', () => {
  it('keeps the new text, cutting quoted replies, wrapped quote headers and signatures', () => {
    expect(
      [
        'Make it 11.\n\nOn Tue, Dec 9, 2026 at 10:00 AM make-it-so <www@mis.example.org> wrote:\n> Done.',
        'Make it 11.\n\nOn Tue, Dec 9, 2026 at 10:00 AM make-it-so <\nwww@mis.example.org> wrote:\n> Done.',
        'On the events page,\nadd the cleanup.\n\n-- \nEd',
        'Two things:\n1. The date\n2. The time\n\nSent from my iPhone',
        '> Done.',
      ].map(stripQuoted),
    ).toEqual(['Make it 11.', 'Make it 11.', 'On the events page,\nadd the cleanup.', 'Two things:\n1. The date\n2. The time', ''])
  })
})

describe('screen', () => {
  const e = (o: Partial<Inbound>): Inbound => ({
    messageId: 'm@example.org',
    from: ED,
    subject: 'Hi',
    text: 'Add the cleanup.',
    inReplyTo: null,
    references: [],
    autoSubmitted: false,
    listId: false,
    dmarc: true,
    attachments: [],
    ...o,
  })
  it('drops automated mail, its own, unverified senders and empty messages', () => {
    expect(
      [
        e({}),
        e({ autoSubmitted: true }),
        e({ listId: true }),
        e({ from: 'no-reply@example.org' }),
        e({ from: SITE }),
        e({ dmarc: false }),
        e({ text: '> quoted only' }),
        e({ text: '', attachments: [{ name: 'a.png', type: 'image/png', data: PNG }] }),
      ].map(x => screen(x, [SITE])),
    ).toEqual([
      { ok: true, text: 'Add the cleanup.' },
      { ok: false, reason: 'automated' },
      { ok: false, reason: 'automated' },
      { ok: false, reason: 'automated' },
      { ok: false, reason: 'own' },
      { ok: false, reason: 'unverified' },
      { ok: false, reason: 'empty' },
      { ok: true, text: '' },
    ])
  })

  it("matches a site's address, with or without a plus-address", () => {
    expect(['www@mis.example.org', 'WWW+abc123@mis.example.org', 'www+@mis.example.org', 'www@example.org', 'wwwx@mis.example.org'].map(r => addressed(r, SITE))).toEqual([
      { token: null },
      { token: 'abc123' },
      { token: null },
      null,
      null,
    ])
  })
})

/** The handler, with runs and mail recorded. */
function handler() {
  const runs: RunnerInit[] = []
  const sent: Outgoing[] = []
  const deps = { run: async (i: RunnerInit) => void runs.push(i), send: async (m: Outgoing) => void sent.push(m) }
  const receive = (r: Raw, to = SITE) => handleEmail({ to, raw: raw(r) }, env, TEST_CONFIG, deps)
  return { runs, sent, receive }
}

const userTexts = async (session: string) =>
  (await store(env.DB).journal(session)).filter(b => b.kind === 'user').map(b => (b.body as { text: string }).text)

describe('handleEmail', () => {
  it('starts a session from a new thread at once, and continues it from replies, by plus-address or by In-Reply-To', async () => {
    const { runs, sent, receive } = handler()
    const db = store(env.DB)
    await receive({ messageId: 'a1@example.org' })
    expect(runs.length).toBe(1)
    const id = runs[0].session
    const proposal = (await db.proposalById(runs[0].proposalId))!
    expect(runs[0]).toEqual({ session: id, site: 'www', member: ED, proposalId: proposal.id, branch: proposal.branch })
    expect([(await db.sessionById(id))!.title, await db.emailThread(id), await userTexts(id)]).toEqual([
      'Add the cleanup to the events page',
      { sessionId: id, member: ED, subject: 'Add the cleanup to the events page' },
      ['Add the cleanup to the events page\n\nSaturday the 14th at 10, at the Sixth Street end.'],
    ])

    // Delivered twice: taken once.
    await receive({ messageId: 'a1@example.org' })
    expect(runs.length).toBe(1)

    await receive(
      { messageId: 'a2@example.org', subject: 'Re: Add the cleanup to the events page', body: 'Make it 11.\n\nOn Tue, Dec 9, 2026 at 10:00 AM make-it-so <www@mis.example.org> wrote:\n> Done.' },
      `www+${id}@mis.example.org`,
    )
    // A client that dropped the plus-address still threads by In-Reply-To.
    await receive({ messageId: 'a3@example.org', subject: 'Re: Add the cleanup to the events page', body: 'And bring gloves.', inReplyTo: 'a2@example.org' })
    expect([runs.map(r => r.session), await userTexts(id), sent]).toEqual([
      [id, id, id],
      ['Add the cleanup to the events page\n\nSaturday the 14th at 10, at the Sixth Street end.', 'Make it 11.', 'And bring gloves.'],
      [],
    ])
  })

  it("drops forged, automated and non-members' mail, and other members' replies, without replying", async () => {
    const { runs, sent, receive } = handler()
    await receive({ messageId: 'b1@example.org' })
    const id = runs[0].session
    await receive({ messageId: 'b2@example.org', auth: null })
    await receive({ messageId: 'b3@example.org', auth: 'mx.cloudflare.net; dmarc=fail header.from=example.org' })
    await receive({ messageId: 'b4@example.org', headers: ['List-Id: <board.example.org>'] })
    await receive({ messageId: 'b5@example.org', from: 'stranger@example.org' })
    await receive({ messageId: 'b6@example.org', from: FLO, body: 'Me too.' }, `www+${id}@mis.example.org`)
    await receive({ messageId: 'b7@example.org' }, 'events@mis.example.org')
    expect([runs.length, sent, await userTexts(id)]).toEqual([1, [], ['Add the cleanup to the events page\n\nSaturday the 14th at 10, at the Sixth Street end.']])
  })

  it("takes attached images and PDFs as the member's uploads, and tells the agent which files it couldn't take", async () => {
    const { runs, receive } = handler()
    await receive({
      messageId: 'c1@example.org',
      subject: 'Photo for the vision page',
      body: 'Use this one.',
      files: [
        { name: 'trail.png', type: 'image/png', data: PNG },
        { name: 'notes.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: enc('PK') },
        { name: 'fake.jpg', type: 'image/jpeg', data: enc('not a jpeg') },
      ],
    })
    const [message] = (await store(env.DB).journal(runs[0].session)).filter(b => b.kind === 'user')
    const body = message.body as { text: string; attachments: { name: string; type: string; size: number }[] }
    expect([body.text, body.attachments.map(({ name, type, size }) => ({ name, type, size }))]).toEqual([
      "Photo for the vision page\n\nUse this one.\n\n[make-it-so couldn't take some of the attached files, so tell the member:\n- notes.docx: only JPEG, PNG, WebP or GIF images and PDFs are taken\n- fake.jpg: only JPEG, PNG, WebP or GIF images and PDFs are taken]",
      [{ name: 'trail.png', type: 'image/png', size: PNG.length }],
    ])
  })
})

describe('replyToTurn', () => {
  it("emails the turn's answer, make-it-so's problems, the preview and the session page, once, on the thread", async () => {
    const { runs, receive } = handler()
    await receive({ messageId: 'd1@example.org' })
    const { session: id, proposalId } = runs[0]
    const db = store(env.DB)
    await db.appendBlocks(id, 1, 1, [
      { kind: 'status', body: { text: 'The agent is working on it.', status: 'working' } },
      { kind: 'agent', body: { text: 'Looking at the events page.' } },
      { kind: 'agent', body: { text: 'The 2026 Events page now lists the cleanup on Saturday the 14th at 10.' } },
      { kind: 'status', body: { text: 'The agent finished its turn.', status: 'done', numTurns: 3, durationMs: 9_000 } },
      { kind: 'status', body: { text: 'Checked: the site builds and its tests pass.', status: 'done' } },
      { kind: 'status', body: { text: 'GitHub refused a step (busy). The changes are kept, and the next turn tries again.', status: 'error' } },
    ])
    await db.recordCommit(proposalId, { headSha: 'c'.repeat(40), previewUrl: 'https://mis-x-www-preview.example.workers.dev/' })
    const sent: Outgoing[] = []
    const send = async (m: Outgoing) => void sent.push(m)
    await replyToTurn(env, TEST_CONFIG, id, 1, send)
    await replyToTurn(env, TEST_CONFIG, id, 1, send)
    expect(sent.length).toBe(1)
    const [m] = sent
    expect(m.messageId).toMatch(/^[a-z0-9]{10}\.mis@mis\.example\.org$/)
    expect({ ...m, messageId: '<id>' }).toEqual({
      from: '"www" <www@mis.example.org>',
      to: ED,
      subject: 'Re: Add the cleanup to the events page',
      text: [
        'The 2026 Events page now lists the cleanup on Saturday the 14th at 10.',
        'GitHub refused a step (busy). The changes are kept, and the next turn tries again.',
        'Preview of the changes (it updates a few minutes after each change): https://mis-x-www-preview.example.workers.dev/',
        `The whole conversation, and every change: https://mis.example.org/s/www/sessions/${id}`,
        'Reply to this email to ask for more, or to answer the agent. (make-it-so, for www)',
      ].join('\n\n'),
      replyTo: `www+${id}@mis.example.org`,
      messageId: '<id>',
      inReplyTo: 'd1@example.org',
      references: ['d1@example.org'],
    })
    // The member's reply to it threads by In-Reply-To too.
    expect(await db.sessionForMessages([m.messageId])).toBe(id)
  })

  it("leads with make-it-so's problem when the agent didn't answer", async () => {
    const { runs, receive } = handler()
    await receive({ messageId: 'e1@example.org' })
    const id = runs[0].session
    await store(env.DB).appendBlocks(id, 1, 1, [{ kind: 'status', body: { text: 'The sandbox failed: it did not become ready', status: 'error' } }])
    const sent: Outgoing[] = []
    await replyToTurn(env, TEST_CONFIG, id, 1, async m => void sent.push(m))
    expect(sent.map(m => m.text.split('\n\n'))).toEqual([
      [
        'The sandbox failed: it did not become ready',
        `The whole conversation, and every change: https://mis.example.org/s/www/sessions/${id}`,
        'Reply to this email to ask for more, or to answer the agent. (make-it-so, for www)',
      ],
    ])
  })
})
