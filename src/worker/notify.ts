/**
 * Pings for admins: for now a Discord webhook (`DISCORD_WEBHOOK_URL`, a secret). A ping says what happened and
 * links it, naming a session by its title at most; it never carries a request's text. Admins read the rest in
 * make-it-so.
 */
import type { MisConfig } from '../config'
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

/** Ping the admins, if this deployment can; a failure is logged, not the caller's. */
export async function ping(notify: Notify | null, text: string): Promise<void> {
  if (!notify) return console.log(JSON.stringify({ ping: 'no-notifier' }))
  try {
    await notify(text)
  } catch (e) {
    console.error('notifying admins failed', e)
  }
}

/** Text from outside (an email's subject, its sender), inert in a Discord message: a code span, so no Markdown or links. */
export const quoted = (s: string) => `\`${s.replace(/[`\r\n]+/g, "'").slice(0, 200)}\``

/** A session's page, for links in pings and emails; null for a deployment without a `url`. */
export const sessionUrl = (config: MisConfig, site: string, id: string) => (config.url ? `${config.url}/s/${site}/sessions/${id}` : null)
