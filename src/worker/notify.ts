/**
 * Pings for admins: for now a Discord webhook (`DISCORD_WEBHOOK_URL`, a secret). A ping says what to look at and
 * links it; it never carries a request's text. Admins read the rest in make-it-so.
 */
import type { Env } from './env'

export type Notify = (text: string) => Promise<void>

/** Discord's flag for a message without link previews. */
const SUPPRESS_EMBEDS = 1 << 2

export function discordNotify(url: string, fetcher: typeof fetch = fetch): Notify {
  return async text => {
    const res = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // No mentions: a subject saying "@everyone" pings no one.
      body: JSON.stringify({ content: text.slice(0, 2_000), allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }),
    })
    if (!res.ok) throw new Error(`the Discord webhook answered ${res.status}`)
  }
}

export const notifierFor = (env: Env): Notify | null => (env.DISCORD_WEBHOOK_URL ? discordNotify(env.DISCORD_WEBHOOK_URL) : null)

/** Text from outside (an email's subject, its sender), inert in a Discord message: a code span, so no Markdown or links. */
export const quoted = (s: string) => `\`${s.replace(/[`\r\n]+/g, "'").slice(0, 200)}\``
