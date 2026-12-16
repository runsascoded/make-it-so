// Sessions by email: parsing and screening a message, the `email()` handler's sessions, and a turn's reply.
import { d1Allowlist } from '@open-athena/auth/d1'
import { applyD1Migrations } from 'cloudflare:test'
import { env as testEnv } from 'cloudflare:workers'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import { base64 } from '../src/base64'
import { addressed, parseEmail, screen, senderVerified, stripQuoted } from '../src/email/inbound'
import type { Inbound } from '../src/email/inbound'
import type { Outgoing } from '../src/email/outbound'
import { decideHold, decideReply, HELD_PER_DAY, handleEmail, replyToTurn } from '../src/worker/email'
import type { Env } from '../src/worker/env'
import type { RunnerInit } from '../src/worker/runner'
import { store } from '../src/worker/store'
import { enc } from './fake-sandbox'
import { TEST_CONFIG } from './worker'

/** The handler's outcome logs (`{"email":…}`), from a `console.log` spy. */
const emailLogs = (log: MockInstance) =>
  log.mock.calls.map(([l]) => String(l)).filter(l => l.startsWith('{"email":')).map(l => JSON.parse(l))

const ED = 'ed@example.org'
const FLO = 'flo@example.org'
const SITE = 'www@mis.example.org'
/** Cloudflare's verdict on a message whose DKIM and DMARC pass for its sender's domain. */
const pass = (from: string) => {
  const d = from.split('@')[1]
  return `mx.cloudflare.net; spf=pass smtp.mailfrom=${d}; dkim=pass header.d=${d}; dmarc=pass header.from=${d}`
}
const PASS = pass(ED)
const env = testEnv as unknown as Env
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 4, 5])

interface Raw {
  from?: string
  subject?: string
  body?: string
  messageId: string
  inReplyTo?: string
  references?: string
  auth?: string | null
  /** `To:`, the site's address by default. */
  to?: string
  cc?: string
  headers?: string[]
  files?: { name: string; type: string; data: Uint8Array }[]
}

/** A message as Cloudflare's MX hands it over: its `Authentication-Results` first. */
function raw(o: Raw): Uint8Array {
  const head = [
    ...(o.auth === null ? [] : [`Authentication-Results: ${o.auth ?? pass(o.from ?? ED)}`]),
    `From: Ed Example <${o.from ?? ED}>`,
    `To: ${o.to ?? SITE}`,
    ...(o.cc ? [`Cc: ${o.cc}`] : []),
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
        // In 76-character lines, as mail clients send it.
        base64(f.data).replace(/.{76}/g, '$&\r\n'),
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

// Each test starts from no sessions, so one's holds don't count against the next's daily cap.
beforeEach(async () => {
  const tables = ['uploads', 'usage', 'proposal_events', 'journal', 'email_held_replies', 'email_messages', 'email_threads', 'session_participants', 'sessions', 'proposals']
  await env.DB.batch(tables.map(t => env.DB.prepare(`DELETE FROM ${t}`)))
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
        cc: '"Sean S." <Sean@Example.com>, flo@example.org',
        files: [{ name: 'cleanup.png', type: 'image/png', data: PNG }],
      }),
    )
    expect(e).toEqual({
      messageId: 'm2@example.org',
      from: ED,
      to: [SITE],
      cc: ['sean@example.com', FLO],
      subject: 'Re: Add the cleanup',
      text: 'Make it 11.',
      inReplyTo: 'r1.mis@mis.example.org',
      references: ['m1@example.org', 'r1.mis@mis.example.org'],
      autoSubmitted: false,
      listId: false,
      verified: true,
      authResults: pass(ED),
      attachments: [{ name: 'cleanup.png', type: 'image/png', data: PNG }],
    } satisfies Inbound)
    const flags = await parseEmail(raw({ messageId: 'm3@example.org', headers: ['Auto-Submitted: auto-replied', 'List-Id: <board.example.org>'] }))
    expect([flags.autoSubmitted, flags.listId]).toEqual([true, true])
  })

  it('takes images embedded in the new text, in its order, and leaves those of quoted history', async () => {
    // As Gmail sends photos placed in a message: `inline` parts of a multipart/related, shown by Content-ID.
    const image = (name: string, n: number) =>
      [
        `Content-Type: image/png; name="${name}"`,
        `Content-Disposition: inline; filename="${name}"`,
        `Content-ID: <${name}@mail>`,
        'Content-Transfer-Encoding: base64',
        '',
        btoa(String.fromCharCode(...PNG, n)),
      ].join('\r\n')
    const message = (html: string) =>
      enc(
        [
          `From: ${ED}`,
          'Message-ID: <inline@example.org>',
          'MIME-Version: 1.0',
          'Content-Type: multipart/related; boundary="r"',
          '',
          ...[`Content-Type: text/html; charset=utf-8\r\n\r\n${html}`, image('a.png', 1), image('b.png', 2), image('old.png', 3), image('loose.png', 4)].map(x => `--r\r\n${x}`),
          '--r--',
          '',
        ].join('\r\n'),
      )
    const img = (name: string) => `<img src="cid:${name}@mail">`
    const taken = async (html: string) => (await parseEmail(message(html))).attachments.map(a => [a.name, a.data.at(-1)])
    // `loose.png` isn't shown anywhere in the HTML, so nothing says it's history.
    const expected = [['b.png', 2], ['a.png', 1], ['loose.png', 4]]
    expect([
      await taken(`<p>The new images</p>${img('b.png')}${img('a.png')}<div class="gmail_quote"><blockquote>${img('old.png')}</blockquote></div>`),
      await taken(`${img('b.png')}<blockquote style="margin-left: 40px">${img('a.png')}</blockquote><blockquote type="cite">${img('old.png')}</blockquote>`),
    ]).toEqual([expected, expected])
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
      ].map(r => senderVerified(r, ED)),
    ).toEqual([true, true, false, false, false, false])
  })

  it("takes SPF or DKIM passing for the From domain itself where it publishes no DMARC policy, and only there", () => {
    const verdicts: [string, boolean][] = [
      ['dmarc=none header.from=example.org; spf=pass smtp.mailfrom=bounce@example.org', true],
      ['dmarc=none header.from=example.org; spf=none smtp.helo=mail.example.org; dkim=pass header.d=Example.org header.s=s1', true],
      // Passing, but for another domain: anyone's mail does that. So does a subdomain, or the server's own name.
      ['dmarc=none header.from=example.org; spf=pass smtp.mailfrom=x@elsewhere.org; dkim=pass header.d=elsewhere.org', false],
      ['dmarc=none header.from=example.org; spf=pass smtp.mailfrom=x@news.example.org; dkim=pass header.d=news.example.org', false],
      ['dmarc=none header.from=example.org; spf=pass smtp.helo=example.org', false],
      ['dmarc=none header.from=example.org; spf=softfail smtp.mailfrom=example.org; dkim=fail header.d=example.org', false],
      // A policy that failed, a check that didn't finish, none reported, or another domain's.
      ['dmarc=fail header.from=example.org; spf=pass smtp.mailfrom=example.org', false],
      ['dmarc=temperror header.from=example.org; spf=pass smtp.mailfrom=example.org', false],
      ['spf=pass smtp.mailfrom=example.org; dkim=pass header.d=example.org', false],
      ['dmarc=none header.from=elsewhere.org; spf=pass smtp.mailfrom=example.org', false],
    ]
    expect(verdicts.map(([r]) => [r, senderVerified(`mx.cloudflare.net; ${r}`, ED)])).toEqual(verdicts)
  })

  it("counts Google Workspace's default signature as the domain's only where no other domain shares it", () => {
    const signed = (from: string, d: string) => senderVerified(`mx.cloudflare.net; dkim=pass header.d=${d}; dmarc=none header.from=${from.split('@')[1]}; spf=fail smtp.mailfrom=${from}`, from)
    const cases: [string, string, boolean][] = [
      ['ed@example.org', 'example-org.20260707.gappssmtp.com', true],
      ['ed@example.org', 'example-com.20260707.gappssmtp.com', false],
      ['ed@example.org', 'example-org.20260707.gappssmtp.com.elsewhere.org', false],
      ['ed@example.org', 'example-org.gappssmtp.com', false],
      // `foo.co.uk` and `foo-co.uk` both sign as `foo-co-uk`.
      ['ed@foo.co.uk', 'foo-co-uk.20260707.gappssmtp.com', false],
      ['ed@foo-co.uk', 'foo-co-uk.20260707.gappssmtp.com', false],
    ]
    expect(cases.map(([from, d]) => [from, d, signed(from, d)])).toEqual(cases)
  })

  it("isn't taken in by results written into the envelope sender, which Cloudflare's header quotes", () => {
    const forged = '"x; dmarc=pass header.from=example.org; y"@evil.example'
    expect(
      [
        `mx.cloudflare.net; spf=pass (mx.cloudflare.net: domain of ${forged} designates 192.0.2.1 as permitted sender) smtp.mailfrom=${forged}; dmarc=fail header.from=example.org`,
        // Were the quotes dropped: two DMARC results, so neither counts.
        'mx.cloudflare.net; spf=pass smtp.mailfrom=x; dmarc=pass header.from=example.org; y@evil.example; dmarc=fail header.from=example.org',
        'mx.cloudflare.net; spf=pass smtp.mailfrom="a; spf=pass smtp.mailfrom=example.org; b"@evil.example; dmarc=none header.from=example.org',
        // A quoted value that's only a signature's is no trouble.
        'mx.cloudflare.net; dkim=pass header.d=example.org header.b="a/b+c="; dmarc=pass header.from=example.org',
      ].map(r => senderVerified(r, ED)),
    ).toEqual([false, false, false, true])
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
    to: [SITE],
    cc: [],
    subject: 'Hi',
    text: 'Add the cleanup.',
    inReplyTo: null,
    references: [],
    autoSubmitted: false,
    listId: false,
    verified: true,
    authResults: null,
    attachments: [],
    ...o,
  })
  it('drops automated mail, its own and empty messages, leaving unverified senders to the handler', () => {
    expect(
      [
        e({}),
        e({ autoSubmitted: true }),
        e({ listId: true }),
        e({ from: 'no-reply@example.org' }),
        e({ from: SITE }),
        e({ verified: false }),
        e({ text: '> quoted only' }),
        e({ text: '', attachments: [{ name: 'a.png', type: 'image/png', data: PNG }] }),
      ].map(x => screen(x, [SITE])),
    ).toEqual([
      { ok: true, text: 'Add the cleanup.' },
      { ok: false, reason: 'automated' },
      { ok: false, reason: 'automated' },
      { ok: false, reason: 'automated' },
      { ok: false, reason: 'own' },
      { ok: true, text: 'Add the cleanup.' },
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

/** The handler, with runs, mail and admins' pings recorded. */
function handler(config = TEST_CONFIG) {
  const runs: RunnerInit[] = []
  const sent: Outgoing[] = []
  const pings: string[] = []
  const deps = {
    run: async (i: RunnerInit) => void runs.push(i),
    send: async (m: Outgoing) => (sent.push(m), m.messageId),
    notify: async (text: string) => void pings.push(text),
  }
  const receive = (r: Raw, to = SITE) => handleEmail({ to, raw: raw(r) }, env, config, deps)
  return { runs, sent, pings, receive, run: deps.run }
}

/** The session a message started, by its Message-ID. */
const sessionOf = async (messageId: string) => (await store(env.DB).sessionForMessages([messageId]))!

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
      { sessionId: id, member: ED, subject: 'Add the cleanup to the events page', status: 'open', verified: true, decision: null },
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

  it("drops automated mail and mail to no site's address, without replying", async () => {
    const { runs, sent, pings, receive } = handler()
    await receive({ messageId: 'b1@example.org' })
    const id = runs[0].session
    await receive({ messageId: 'b4@example.org', headers: ['List-Id: <board.example.org>'] })
    await receive({ messageId: 'b7@example.org' }, 'events@mis.example.org')
    expect([runs.length, sent, pings, await userTexts(id)]).toEqual([1, [], [], ['Add the cleanup to the events page\n\nSaturday the 14th at 10, at the Sixth Street end.']])
  })

  it("holds a non-member's new thread, and an unverified one, for an admin: no agent, no reply, a ping", async () => {
    const { runs, sent, pings, receive } = handler()
    const db = store(env.DB)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await receive({ messageId: 'h1@example.org', from: 'sean@example.com', subject: 'Re: Website collaboration', body: 'Here are the markups.' })
    await receive({ messageId: 'h2@example.org', subject: 'Add the cleanup', auth: 'mx.cloudflare.net; dmarc=fail header.from=example.org' })
    const [held, forged] = [await sessionOf('h1@example.org'), await sessionOf('h2@example.org')]
    // The held sender's reply joins their held request.
    await receive({ messageId: 'h3@example.org', from: 'sean@example.com', subject: 'Re: Website collaboration', body: 'And the logo.', inReplyTo: 'h1@example.org' })
    const session = (await db.sessionById(held))!
    expect([
      runs,
      sent,
      await db.emailThread(held),
      await db.emailThread(forged),
      [session.createdBy, session.lifecycle, session.attention, session.attentionMessage],
      (await db.sessionById(forged))!.attentionMessage,
      await userTexts(held),
      (await db.events(session.proposalId)).map(e => [e.kind, e.actor, e.detail && JSON.parse(e.detail)]),
      pings,
      emailLogs(log),
    ]).toEqual([
      [],
      [],
      { sessionId: held, member: 'sean@example.com', subject: 'Website collaboration', status: 'held', verified: true, decision: null },
      { sessionId: forged, member: ED, subject: 'Add the cleanup', status: 'held', verified: false, decision: null },
      ['sean@example.com', 'created', 'blocked', "Held for an admin: sean@example.com isn't a member of this site"],
      `Held for an admin: Cloudflare couldn't verify that this email came from ${ED}`,
      ['Website collaboration\n\nHere are the markups.', 'And the logo.'],
      [
        ['created', 'sean@example.com', null],
        ['session', 'sean@example.com', null],
        ['held', null, { verified: true }],
      ],
      [
        `Email held for www: from \`sean@example.com\`, who isn't a member, subject \`Website collaboration\`. Run it, admit the sender, or reject it: https://mis.example.org/s/www/sessions/${held}`,
        `Email held for www: claiming to be from \`${ED}\`, unverified, subject \`Add the cleanup\`. Run it, admit the sender, or reject it: https://mis.example.org/s/www/sessions/${forged}`,
      ],
      // Cloudflare's verdict is logged only for the unverified one, so a held member's mail can be explained.
      [
        { email: 'held', site: 'www', session: held, verified: true },
        { email: 'held', site: 'www', session: forged, verified: false, auth: 'mx.cloudflare.net; dmarc=fail header.from=example.org' },
        { email: 'held', site: 'www', session: held, reply: true },
      ],
    ])
    log.mockRestore()
  })

  it("takes attached images and PDFs as the member's uploads, and tells the agent which files it couldn't take", async () => {
    const { runs, receive } = handler()
    // Over the 1.9 MB that uploads held in D1 could be, as the board's slides were.
    const slides = new Uint8Array(2_800_000)
    slides.set(enc('%PDF-1.7\n'))
    const tooLarge = new Uint8Array(25_000_001)
    tooLarge.set(enc('%PDF-1.7\n'))
    await receive({
      messageId: 'c1@example.org',
      subject: 'Photo for the vision page',
      body: 'Use this one.',
      files: [
        { name: 'trail.png', type: 'image/png', data: PNG },
        { name: 'notes.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: enc('PK') },
        { name: 'fake.jpg', type: 'image/jpeg', data: enc('not a jpeg') },
        { name: 'markup.png', type: 'image/png', data: JPEG },
        { name: 'Annual meeting.pdf', type: 'application/pdf', data: slides },
        { name: 'scan.pdf', type: 'application/pdf', data: tooLarge },
      ],
    })
    const [message] = (await store(env.DB).journal(runs[0].session)).filter(b => b.kind === 'user')
    const body = message.body as { text: string; attachments: { id: string; name: string; type: string; size: number }[] }
    expect([body.text, body.attachments.map(({ name, type, size }) => ({ name, type, size }))]).toEqual([
      "Photo for the vision page\n\nUse this one.\n\n[make-it-so couldn't take some of the attached files, so tell the member:\n- notes.docx: only JPEG, PNG, WebP or GIF images and PDFs are taken\n- fake.jpg: only JPEG, PNG, WebP or GIF images and PDFs are taken\n- scan.pdf: larger than 25 MB, the most taken]",
      [
        { name: 'trail.png', type: 'image/png', size: PNG.length },
        // A JPEG saved as a PNG is taken as the JPEG it is.
        { name: 'markup.jpg', type: 'image/jpeg', size: JPEG.length },
        { name: 'Annual-meeting.pdf', type: 'application/pdf', size: slides.length },
      ],
    ])
    const stored = await env.UPLOADS.get(`www/${body.attachments[2].id}`)
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(slides)
  })
})

describe('decideHold', () => {
  const decide = (run: (i: RunnerInit) => Promise<void>, sessionId: string, decision: 'thread' | 'sender' | 'reject') =>
    decideHold(env, run, { site: 'www', sessionId, decision, admin: 'admin@example.org' })

  it("runs a held thread for its sender, whose verified replies on it continue it, and only once", async () => {
    const { runs, pings, receive, run } = handler()
    const db = store(env.DB)
    await receive({ messageId: 't1@example.org', from: 'volunteer@example.com', subject: 'Cleanup photos', body: 'Two photos from Saturday.' })
    const id = await sessionOf('t1@example.org')
    expect([await decide(run, id, 'thread'), await decide(run, id, 'reject')]).toEqual([
      { ok: true },
      { ok: false, status: 409, error: 'this email is not held: an admin has decided on it' },
    ])
    await receive({ messageId: 't2@example.org', from: 'volunteer@example.com', body: 'Use the second.' }, `www+${id}@mis.example.org`)
    await receive({ messageId: 't3@example.org', from: 'volunteer@example.com', body: 'Unverified.', auth: null }, `www+${id}@mis.example.org`)
    // Admitted for this thread only: a new thread from them is held again.
    await receive({ messageId: 't4@example.org', from: 'volunteer@example.com', subject: 'Another request' })
    const session = (await db.sessionById(id))!
    expect([
      runs.map(r => [r.session, r.member]),
      [session.attention, session.attentionMessage],
      (await db.emailThread(id))!.decision,
      await userTexts(id),
      (await db.events(session.proposalId)).slice(3).map(e => [e.kind, e.actor, e.detail && JSON.parse(e.detail)]),
      pings[1],
      (await db.emailThread(await sessionOf('t4@example.org')))!.status,
      await d1Allowlist(testEnv.AUTH_DB).lookup('volunteer@example.com'),
    ]).toEqual([
      [
        [id, 'volunteer@example.com'],
        [id, 'volunteer@example.com'],
      ],
      ['ok', null],
      'thread',
      ['Cleanup photos\n\nTwo photos from Saturday.', 'Use the second.'],
      // The unverified reply waits for an admin.
      [
        ['accepted', 'admin@example.org', { decision: 'thread' }],
        ['reply-held', null, { reason: 'unverified' }],
      ],
      `Unverified reply held on www, claiming to be from \`volunteer@example.com\`, on \`Cleanup photos\`. Use it or discard it: https://mis.example.org/s/www/sessions/${id}`,
      'held',
      null,
    ])
  })

  it('admits a verified sender as an editor of the site, keeping their other roles, and runs their thread', async () => {
    const { runs, receive, run } = handler()
    const allow = d1Allowlist(testEnv.AUTH_DB)
    await allow.put({ email: 'designer@example.com', scopes: ['events:propose'], source: 'manual', note: 'Designer', addedBy: null, updatedAt: 0 })
    await receive({ messageId: 's1@example.org', from: 'designer@example.com', subject: 'Markups' })
    await receive({ messageId: 's2@example.org', from: 'nobody@example.com', subject: 'Unverified', auth: null })
    const [id, unverified] = [await sessionOf('s1@example.org'), await sessionOf('s2@example.org')]
    expect([
      await decide(run, unverified, 'sender'),
      await decide(run, id, 'sender'),
      (await allow.list()).find(r => r.email === 'designer@example.com')!.scopes,
      runs.map(r => r.session),
    ]).toEqual([
      { ok: false, status: 400, error: "the sender's address wasn't verified, so it can't be admitted; run this thread instead" },
      { ok: true },
      ['events:propose', 'www:propose'],
      [id],
    ])
    // Now a member: their next thread starts at once.
    await receive({ messageId: 's3@example.org', from: 'designer@example.com', subject: 'More markups' })
    expect(runs.map(r => r.session)).toEqual([id, await sessionOf('s3@example.org')])
  })

  it('rejects a held thread: archived, never run, and its replies dropped', async () => {
    const { runs, receive, run } = handler()
    const db = store(env.DB)
    await receive({ messageId: 'r1@example.org', from: 'seller@example.com', subject: 'SEO services', body: 'We can help.' })
    const id = await sessionOf('r1@example.org')
    expect(await decide(run, id, 'reject')).toEqual({ ok: true })
    await receive({ messageId: 'r2@example.org', from: 'seller@example.com', body: 'Following up.' }, `www+${id}@mis.example.org`)
    const session = (await db.sessionById(id))!
    expect([runs, [session.lifecycle, session.attentionMessage], await userTexts(id), (await db.emailThread(id))!.status]).toEqual([
      [],
      ['archived', 'Rejected by admin@example.org'],
      ['SEO services\n\nWe can help.'],
      'rejected',
    ])
  })
})

describe('held replies', () => {
  const decide = (run: (i: RunnerInit) => Promise<void>, sessionId: string, replyId: string, decision: 'use' | 'discard', site = 'www') =>
    decideReply(env, run, { site, sessionId, replyId, decision, admin: 'admin@example.org' })
  const decided = { ok: false, status: 409, error: 'this reply is not held: an admin has decided on it' }

  it("holds a member's unverified reply on an open thread, with its files, until an admin uses it as the next message", async () => {
    const { runs, sent, pings, receive, run } = handler()
    const db = store(env.DB)
    await receive({ messageId: 'u1@example.org' })
    const id = runs[0].session
    const first = 'Add the cleanup to the events page\n\nSaturday the 14th at 10, at the Sixth Street end.'
    const auth = 'mx.cloudflare.net; spf=softfail smtp.mailfrom=example.org; dmarc=none header.from=example.org'
    const reply = { messageId: 'u2@example.org', body: 'Make it 11.', auth, files: [{ name: 'map.png', type: 'image/png', data: PNG }] }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await receive(reply, `www+${id}@mis.example.org`)
    // Delivered twice: held once.
    await receive(reply, `www+${id}@mis.example.org`)
    const [held] = await db.heldReplies(id)
    const attachments = [{ id: held.attachments[0]?.id, name: 'map.png', type: 'image/png', size: PNG.length }]
    expect([emailLogs(log), runs.length, sent, pings, await userTexts(id), await db.heldReplies(id)]).toEqual([
      [{ email: 'held', site: 'www', session: id, reply: true, reason: 'unverified', verified: false, auth }, { email: 'duplicate', site: 'www' }],
      1,
      [],
      [`Unverified reply held on www, claiming to be from \`${ED}\`, on \`Add the cleanup to the events page\`. Use it or discard it: https://mis.example.org/s/www/sessions/${id}`],
      [first],
      [{ id: held.id, sessionId: id, sender: ED, text: 'Make it 11.', attachments, status: 'held', reason: 'unverified', createdAt: held.createdAt }],
    ])
    log.mockRestore()
    // Its file is the session's, so admins can look at it before deciding.
    expect((await db.uploadInfo(attachments[0].id!, 'www'))!.sessionId).toBe(id)

    expect([await decide(run, id, held.id, 'use'), await decide(run, id, held.id, 'discard')]).toEqual([{ ok: true }, decided])
    const session = (await db.sessionById(id))!
    const [, message] = (await db.journal(id)).filter(b => b.kind === 'user')
    expect([
      runs.map(r => [r.session, r.member]),
      [message.author, message.body],
      await db.heldReplies(id),
      (await db.heldReply(held.id))!.status,
      (await db.events(session.proposalId)).slice(2).map(e => [e.kind, e.actor]),
    ]).toEqual([
      [
        [id, ED],
        [id, ED],
      ],
      [ED, { text: 'Make it 11.', attachments }],
      [],
      'used',
      [
        ['reply-held', null],
        ['reply-used', 'admin@example.org'],
      ],
    ])
  })

  it("discards a held reply without running the agent, and finds no reply under another session or site", async () => {
    const { runs, receive, run } = handler()
    const db = store(env.DB)
    await receive({ messageId: 'v1@example.org' })
    await receive({ messageId: 'v2@example.org', subject: 'Another request' })
    const [id, other] = [runs[0].session, runs[1].session]
    await receive({ messageId: 'v3@example.org', body: 'Never mind.', auth: null }, `www+${id}@mis.example.org`)
    const [held] = await db.heldReplies(id)
    const notFound = { ok: false, status: 404, error: 'not found' }
    expect([
      await decide(run, other, held.id, 'use'),
      await decide(run, id, held.id, 'use', 'checked'),
      await decide(run, id, 'nosuchreply', 'use'),
      await decide(run, id, held.id, 'discard'),
      await decide(run, id, held.id, 'use'),
    ]).toEqual([notFound, notFound, notFound, { ok: true }, decided])
    expect([runs.length, await userTexts(id), await db.heldReplies(id), (await db.events((await db.sessionById(id))!.proposalId)).slice(2).map(e => [e.kind, e.actor])]).toEqual([
      2,
      ['Add the cleanup to the events page\n\nSaturday the 14th at 10, at the Sixth Street end.'],
      [],
      [
        ['reply-held', null],
        ['reply-discarded', 'admin@example.org'],
      ],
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
    // Cloudflare sends it under a Message-ID of its own.
    const send = async (m: Outgoing) => (sent.push(m), 'cf-1@mis.example.org')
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
    // The member's reply to it threads by In-Reply-To too, and the session's page says it was sent.
    expect([await db.sessionForMessages(['cf-1@mis.example.org']), await db.sessionForMessages([m.messageId]), (await db.journal(id)).map(b => [b.turn, b.seq, b.kind, b.body]).slice(-2)]).toEqual([
      id,
      null,
      [
        [1, 6, 'status', { text: 'GitHub refused a step (busy). The changes are kept, and the next turn tries again.', status: 'error' }],
        [1, 7, 'status', { text: `Emailed this turn's reply to ${ED}.`, status: 'done' }],
      ],
    ])
  })

  it("leads with make-it-so's problem when the agent didn't answer", async () => {
    const { runs, receive } = handler()
    await receive({ messageId: 'e1@example.org' })
    const id = runs[0].session
    await store(env.DB).appendBlocks(id, 1, 1, [{ kind: 'status', body: { text: 'The sandbox failed: it did not become ready', status: 'error' } }])
    const sent: Outgoing[] = []
    await replyToTurn(env, TEST_CONFIG, id, 1, async m => (sent.push(m), m.messageId))
    expect(sent.map(m => m.text.split('\n\n'))).toEqual([
      [
        'The sandbox failed: it did not become ready',
        `The whole conversation, and every change: https://mis.example.org/s/www/sessions/${id}`,
        'Reply to this email to ask for more, or to answer the agent. (make-it-so, for www)',
      ],
    ])
  })
})

// Last: it fills the day's held threads, which other tests' holds count against.
describe('held threads a day', () => {
  it("takes at most a day's held threads a site, then drops the rest", async () => {
    const { pings, receive } = handler()
    const already = await store(env.DB).countHeldSince('www', Math.floor(Date.now() / 1000) - 86_400)
    for (let i = already; i <= HELD_PER_DAY; i++) await receive({ messageId: `cap${i}@example.org`, from: `stranger${i}@example.com` })
    expect([pings.length, await store(env.DB).sessionForMessages([`cap${HELD_PER_DAY}@example.org`])]).toEqual([HELD_PER_DAY - already, null])
    // A member's thread still starts, but an unverified reply on it is dropped too.
    const member = handler()
    await member.receive({ messageId: 'cap-member@example.org' })
    const id = member.runs[0].session
    await member.receive({ messageId: 'cap-reply@example.org', body: 'Make it 11.', auth: null }, `www+${id}@mis.example.org`)
    expect([member.runs.length, member.pings, await store(env.DB).heldReplies(id)]).toEqual([1, [], []])
  })
})

describe('participants', () => {
  const MEMBERS = { ...TEST_CONFIG, sessions: { prompters: 'members' as const } }
  /** Not a member. */
  const SEAN = 'sean@example.com'
  /** Never copied on anything. */
  const PAT = 'pat@example.com'
  const people = async (id: string) => (await store(env.DB).participants(id)).map(p => [p.email, p.via, p.addedBy])
  const url = (id: string) => `https://mis.example.org/s/www/sessions/${id}`
  const waiting = (why: string) => `make-it-so got your message, but ${why}, so it's waiting for an admin of www to use it or set it aside. (make-it-so, for www)`
  const SUBJECT = '`Add the cleanup to the events page`'

  it("brings a running message's sender and everyone it copied into the session, but not make-it-so's own addresses or robots, nor more than 10", async () => {
    const { runs, receive } = handler(MEMBERS)
    await receive({ messageId: 'p1@example.org', cc: `Sean <Sean@Example.com>, ${FLO}, signin@mis.example.org, noreply@example.com` })
    await receive({ messageId: 'p2@example.org', subject: 'Another', cc: Array.from({ length: 12 }, (_, i) => `v${i}@example.com`).join(', ') })
    const [id, other] = runs.map(r => r.session)
    expect([await people(id), (await people(other)).map(([email]) => email)]).toEqual([
      [
        [ED, 'starter', null],
        [SEAN, 'email', ED],
        [FLO, 'email', ED],
      ],
      [ED, ...Array.from({ length: 9 }, (_, i) => `v${i}@example.com`)],
    ])
  })

  it("runs a copied member's reply-all as their turn under the members policy, and answers them, copying everyone else", async () => {
    const { runs, sent, pings, receive } = handler(MEMBERS)
    const db = store(env.DB)
    await receive({ messageId: 'q1@example.org', cc: `${FLO}, ${SEAN}` })
    const id = runs[0].session
    // The agent took the first turn, so the reply starts the next.
    await db.claimTurn(id, 1)
    await receive({ messageId: 'q2@example.org', from: FLO, body: 'Make it 11.', cc: `${ED}, ${SEAN}`, references: '<q1@example.org>' }, `www+${id}@mis.example.org`)
    const turn2 = await db.claimTurn(id, 2)
    await db.appendBlocks(id, 2, turn2!.nextSeq, [{ kind: 'agent', body: { text: 'It now says 11.' } }])
    const replies: Outgoing[] = []
    await replyToTurn(env, MEMBERS, id, 2, async m => (replies.push(m), m.messageId))
    expect([
      runs.map(r => r.member),
      sent,
      pings,
      turn2!.content,
      await db.turnPrompter(id, 2),
      replies.map(m => [m.to, m.cc]),
      (await db.journal(id)).at(-1)!.body,
    ]).toEqual([
      // The runner stays its starter's; the turn is Flo's.
      [ED, ED],
      [],
      [],
      // The agent is told who wrote it.
      [
        { type: 'text', text: `[From ${FLO}]` },
        { type: 'text', text: 'Make it 11.' },
      ],
      FLO,
      [[FLO, [ED, SEAN]]],
      { text: `Emailed this turn's reply to ${FLO}, copying ${ED}, ${SEAN}.`, status: 'done' },
    ])
  })

  it("holds a copied member's reply under the starter policy, telling them and the admins; nothing runs", async () => {
    const { runs, sent, pings, receive } = handler()
    const db = store(env.DB)
    await receive({ messageId: 'r1@example.org', cc: FLO })
    const id = runs[0].session
    await receive({ messageId: 'r2@example.org', from: FLO, body: 'Make it 11.', references: '<r1@example.org>' }, `www+${id}@mis.example.org`)
    expect([runs.length, sent.map(m => ({ ...m, messageId: '<id>' })), pings, (await db.heldReplies(id)).map(h => [h.sender, h.reason])]).toEqual([
      1,
      [
        {
          from: '"www" <www@mis.example.org>',
          to: FLO,
          subject: 'Re: Add the cleanup to the events page',
          text: waiting('only the member who started this request can ask for changes to it'),
          replyTo: `www+${id}@mis.example.org`,
          messageId: '<id>',
          inReplyTo: 'r2@example.org',
          references: ['r1@example.org', 'r2@example.org'],
        },
      ],
      [`Reply held on www from \`${FLO}\`, who may not prompt its session, on ${SUBJECT}. Use it or discard it: ${url(id)}`],
      [[FLO, 'not-a-prompter']],
    ])
  })

  it("holds a copied non-member's reply and a stranger's, bringing no one in; an unverified one gets no answer; an admin who uses one brings its sender in", async () => {
    const { runs, sent, pings, receive, run } = handler(MEMBERS)
    const db = store(env.DB)
    await receive({ messageId: 's1@example.org', cc: SEAN })
    const id = runs[0].session
    const to = `www+${id}@mis.example.org`
    await receive({ messageId: 's2@example.org', from: SEAN, body: 'Use the new render.', cc: 'friend@example.com' }, to)
    await receive({ messageId: 's3@example.org', from: PAT, body: 'Me too.', cc: 'friend@example.com' }, to)
    await receive({ messageId: 's4@example.org', from: PAT, body: 'Again.', auth: null }, to)
    expect([runs.length, sent.map(m => [m.to, m.text]), pings, (await db.heldReplies(id)).map(h => [h.sender, h.reason]), await people(id)]).toEqual([
      1,
      [
        [SEAN, waiting("you aren't a member of www")],
        [PAT, waiting("you aren't part of this request yet (anyone on it can add you)")],
      ],
      [
        `Reply held on www from \`${SEAN}\`, who may not prompt its session, on ${SUBJECT}. Use it or discard it: ${url(id)}`,
        `Reply held on www from \`${PAT}\`, who isn't part of its session, on ${SUBJECT}. Use it or discard it: ${url(id)}`,
        `Unverified reply held on www, claiming to be from \`${PAT}\`, on ${SUBJECT}. Use it or discard it: ${url(id)}`,
      ],
      [
        [SEAN, 'not-a-prompter'],
        [PAT, 'not-a-participant'],
        [PAT, 'unverified'],
      ],
      [
        [ED, 'starter', null],
        [SEAN, 'email', ED],
      ],
    ])
    const [, pat] = await db.heldReplies(id)
    expect([await decideReply(env, run, { site: 'www', sessionId: id, replyId: pat.id, decision: 'use', admin: 'admin@example.org' }), await people(id)]).toEqual([
      { ok: true },
      [
        [ED, 'starter', null],
        [SEAN, 'email', ED],
        [PAT, 'email', 'admin@example.org'],
      ],
    ])
  })

  it('holds anyone but its starter on a held thread, and uses none of it before an admin decides on the thread', async () => {
    const { runs, receive, run } = handler(MEMBERS)
    const db = store(env.DB)
    await receive({ messageId: 'h1@example.org', from: SEAN, subject: 'Website collaboration', body: 'Here are the markups.', cc: FLO })
    const id = await sessionOf('h1@example.org')
    await receive({ messageId: 'h2@example.org', from: FLO, body: 'Looks good.' }, `www+${id}@mis.example.org`)
    const [held] = await db.heldReplies(id)
    expect([
      runs.length,
      [held.sender, held.reason],
      await people(id),
      await decideReply(env, run, { site: 'www', sessionId: id, replyId: held.id, decision: 'use', admin: 'admin@example.org' }),
    ]).toEqual([
      0,
      [FLO, 'not-a-participant'],
      [[SEAN, 'starter', null]],
      { ok: false, status: 409, error: "decide on the emailed request first: its agent hasn't started" },
    ])
  })
})
