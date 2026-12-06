/**
 * Model usage and its cost, read from Anthropic Messages API responses as they pass through the outbound proxy.
 *
 * Costs are make-it-so's own estimate, for its usage view and per-member limits; AI Gateway's own logs and Policies
 * are the authoritative dollar figures. Prices are first-party API rates in US dollars per million tokens, as
 * published 2026-11-03. A model missing from the table gets no cost (null) and so never counts toward a limit:
 * the proxy refuses such models instead (see `knownModel`).
 */

export interface Usage {
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  /** Fast mode (`speed: "fast"`), billed at twice the standard rates on the models that offer it. */
  fast: boolean
}

interface Price {
  input: number
  output: number
  cacheRead: number
}

/** 5-minute cache writes cost 1.25x input; 1-hour writes 2x. */
const WRITE_5M = 1.25
const WRITE_1H = 2

const PRICES: Record<string, Price> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
}

/** Claude Haiku 5.5 bills prompts over 100K tokens at a second rate card. */
const HAIKU_5_5_LONG: Price = { input: 0.5, output: 2.5, cacheRead: 0.05 }
const HAIKU_5_5_SHORT_MAX = 100_000

const FAST_MULTIPLIER = 2

/** The price-table key for a model id, tolerating a date-suffixed snapshot id; null if unpriced. */
export function knownModel(model: string): string | null {
  if (model in PRICES) return model
  const base = model.replace(/-\d{8}$/, '')
  return base in PRICES ? base : null
}

/** Cost in millionths of a US dollar (tokens times dollars per million tokens), or null for an unpriced model. */
export function costMicroUsd(u: Usage): number | null {
  const key = knownModel(u.model)
  if (!key) return null
  const prompt = u.inputTokens + u.cacheReadTokens + u.cacheWrite5mTokens + u.cacheWrite1hTokens
  const p = key === 'claude-haiku-5-5' && prompt > HAIKU_5_5_SHORT_MAX ? HAIKU_5_5_LONG : PRICES[key]
  const cost =
    u.inputTokens * p.input +
    u.outputTokens * p.output +
    u.cacheReadTokens * p.cacheRead +
    u.cacheWrite5mTokens * p.input * WRITE_5M +
    u.cacheWrite1hTokens * p.input * WRITE_1H
  return Math.round(cost * (u.fast ? FAST_MULTIPLIER : 1))
}

/** The Messages API's `usage` object, as far as cost needs it. */
interface ApiUsage {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null
  speed?: string | null
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

/** Later usage objects in a stream are cumulative, so their fields replace earlier ones. */
function merge(into: ApiUsage, from: unknown) {
  if (!from || typeof from !== 'object') return
  for (const [k, v] of Object.entries(from)) if (v !== null && v !== undefined) (into as Record<string, unknown>)[k] = v
}

function toUsage(model: string, u: ApiUsage): Usage {
  const split = u.cache_creation
  return {
    model,
    inputTokens: n(u.input_tokens),
    outputTokens: n(u.output_tokens),
    cacheReadTokens: n(u.cache_read_input_tokens),
    // Without the 5m/1h breakdown, every write is billed as a 5-minute one.
    cacheWrite5mTokens: split ? n(split.ephemeral_5m_input_tokens) : n(u.cache_creation_input_tokens),
    cacheWrite1hTokens: split ? n(split.ephemeral_1h_input_tokens) : 0,
    fast: u.speed === 'fast',
  }
}

/** Usage from a non-streaming Messages response body; null if it isn't one. */
export function usageFromMessage(body: unknown): Usage | null {
  if (!body || typeof body !== 'object') return null
  const { type, model, usage } = body as { type?: unknown; model?: unknown; usage?: unknown }
  if (type !== 'message' || typeof model !== 'string' || !usage || typeof usage !== 'object') return null
  return toUsage(model, usage as ApiUsage)
}

/**
 * Usage from a streamed Messages response (server-sent events): `message_start` carries the model and the input
 * counts, and each `message_delta` the cumulative counts so far. Null if the stream never started a message.
 */
export async function usageFromStream(body: ReadableStream<Uint8Array>): Promise<Usage | null> {
  const decoder = new TextDecoder()
  let model: string | null = null
  const usage: ApiUsage = {}
  let buffer = ''
  const line = (l: string) => {
    if (!l.startsWith('data:')) return
    let event: { type?: unknown; message?: { model?: unknown; usage?: unknown }; usage?: unknown }
    try {
      event = JSON.parse(l.slice(5))
    } catch {
      return // A truncated or non-JSON data line carries no usage; the rest of the stream still does.
    }
    if (event.type === 'message_start' && event.message) {
      if (typeof event.message.model === 'string') model = event.message.model
      merge(usage, event.message.usage)
    } else if (event.type === 'message_delta') {
      merge(usage, event.usage)
    }
  }
  const reader = body.getReader()
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    buffer += decoder.decode(r.value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop()!
    lines.forEach(l => line(l.replace(/\r$/, '')))
  }
  line((buffer + decoder.decode()).replace(/\r$/, ''))
  return model === null ? null : toUsage(model, usage)
}
