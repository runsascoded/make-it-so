import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { cloudflareMail, fitReferences } from '../src/email/outbound'
import type { Outgoing } from '../src/email/outbound'
import { mailer } from '../src/worker/auth'
import type { Env } from '../src/worker/env'
import { TEST_CONFIG } from './worker'

/** Cloudflare's `send_email` binding, recording what it's given. */
function fakeBinding(answer: () => Promise<EmailSendResult> = async () => ({ messageId: '<cf-1@mis.example.org>' })) {
  const sent: unknown[] = []
  const binding = { send: (m: unknown) => (sent.push(m), answer()) } as unknown as SendEmail
  return { sent, binding }
}

const MESSAGE: Outgoing = {
  from: '"www" <www@mis.example.org>',
  to: 'member@example.org',
  subject: 'Re: Photos',
  text: 'Done.',
  replyTo: 'www+abc@mis.example.org',
  messageId: 'ours.mis@mis.example.org',
  inReplyTo: 'b@example.org',
  references: ['a@example.org', 'b@example.org'],
}

describe('replies through Cloudflare', () => {
  it('sends on the thread, and answers with the Message-ID Cloudflare chose', async () => {
    const { sent, binding } = fakeBinding()
    expect(await cloudflareMail(binding)(MESSAGE)).toBe('cf-1@mis.example.org')
    expect(sent).toEqual([
      {
        from: { email: 'www@mis.example.org', name: 'www' },
        to: 'member@example.org',
        subject: 'Re: Photos',
        text: 'Done.',
        replyTo: 'www+abc@mis.example.org',
        headers: { 'Auto-Submitted': 'auto-replied', 'In-Reply-To': '<b@example.org>', References: '<a@example.org> <b@example.org>' },
      },
    ])
  })

  it("says why a message wasn't sent", async () => {
    const { binding } = fakeBinding(async () => {
      throw Object.assign(new Error('recipient not allowed'), { code: 'E_RECIPIENT_NOT_ALLOWED' })
    })
    await expect(cloudflareMail(binding)(MESSAGE)).rejects.toThrow(/^cloudflare email E_RECIPIENT_NOT_ALLOWED: recipient not allowed$/)
  })
})

describe('References within a header limit', () => {
  it("keeps the thread's first message and the latest ones that fit", () => {
    const ids = ['first@x', 'second@x', 'third@x', 'fourth@x']
    expect(fitReferences(ids, 100)).toBe('<first@x> <second@x> <third@x> <fourth@x>')
    expect(fitReferences(ids, 30)).toBe('<first@x> <third@x> <fourth@x>')
    expect(fitReferences(ids, 29)).toBe('<first@x> <fourth@x>')
    expect(fitReferences(['only@x'], 3)).toBe('')
    expect(fitReferences([], 100)).toBe('')
  })
})

describe('sign-in codes through Cloudflare', () => {
  const url = new URL('https://mis.example.org/')
  const base = { ...env, DEV_MAIL: undefined } as unknown as Env

  it('sends from MAIL_FROM', async () => {
    const { sent, binding } = fakeBinding()
    const m = mailer(TEST_CONFIG, { ...base, EMAIL: binding, MAIL_FROM: 'make-it-so <signin@mis.example.org>' }, url)
    expect(m?.from).toBe('make-it-so <signin@mis.example.org>')
    expect(await m!.send({ to: 'member@example.org', subject: 'Your code', text: '123456', html: '<b>123456</b>' })).toEqual({
      ok: true,
      id: 'cf-1@mis.example.org',
    })
    expect(sent).toEqual([
      {
        from: { email: 'signin@mis.example.org', name: 'make-it-so' },
        to: ['member@example.org'],
        subject: 'Your code',
        text: '123456',
        html: '<b>123456</b>',
      },
    ])
  })

  it('reports a failure instead of throwing', async () => {
    const { binding } = fakeBinding(async () => {
      throw new Error('down')
    })
    const m = mailer(TEST_CONFIG, { ...base, EMAIL: binding, MAIL_FROM: 'signin@mis.example.org' }, url)
    expect(await m!.send({ to: 'member@example.org', subject: 'Your code', text: '123456' })).toEqual({ ok: false, error: 'cloudflare email: down' })
  })

  it('is off without MAIL_FROM', () => {
    expect(mailer(TEST_CONFIG, { ...base, EMAIL: fakeBinding().binding }, url)).toBeNull()
  })
})
