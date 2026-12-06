import { describe, expect, it } from 'vitest'
import { costMicroUsd, knownModel, usageFromMessage, usageFromStream } from '../src/usage'
import type { Usage } from '../src/usage'

const usage = (model: string, u: Partial<Usage> = {}): Usage => ({
  model,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  fast: false,
  ...u,
})

describe('cost', () => {
  it('prices each token class at its own rate (Claude Opus 5.5: $4 in, $20 out, $0.20 cache reads)', () => {
    expect(costMicroUsd(usage('claude-opus-5-5', { inputTokens: 1_000_000 }))).toBe(4_000_000)
    expect(costMicroUsd(usage('claude-opus-5-5', { outputTokens: 1_000 }))).toBe(20_000)
    expect(costMicroUsd(usage('claude-opus-5-5', { cacheReadTokens: 1_000_000 }))).toBe(200_000)
    expect(costMicroUsd(usage('claude-opus-5-5', { cacheWrite5mTokens: 1_000_000 }))).toBe(5_000_000)
    expect(costMicroUsd(usage('claude-opus-5-5', { cacheWrite1hTokens: 1_000_000 }))).toBe(8_000_000)
  })

  it('sums the classes of one call', () => {
    expect(
      costMicroUsd(
        usage('claude-sonnet-5-5', { inputTokens: 1_200, outputTokens: 850, cacheReadTokens: 40_000, cacheWrite5mTokens: 3_000 }),
      ),
    ).toBe(22_400) // 1,200 × $2 + 850 × $10 + 40,000 × $0.10 + 3,000 × $2.50
  })

  it("bills Claude Haiku 5.5 prompts over 100K tokens at its long-prompt rates", () => {
    expect(costMicroUsd(usage('claude-haiku-5-5', { inputTokens: 100_000, outputTokens: 1_000 }))).toBe(10_000 + 500)
    expect(costMicroUsd(usage('claude-haiku-5-5', { inputTokens: 60_000, cacheReadTokens: 40_001, outputTokens: 1_000 }))).toBe(
      Math.round(60_000 * 0.5 + 40_001 * 0.05 + 1_000 * 2.5),
    )
  })

  it('doubles fast mode', () => {
    expect(costMicroUsd(usage('claude-opus-5-5', { inputTokens: 1_000, outputTokens: 1_000, fast: true }))).toBe(48_000)
  })

  it('accepts a date-suffixed snapshot id, and prices no unknown model', () => {
    expect(knownModel('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5')
    expect(knownModel('claude-opus-5-5')).toBe('claude-opus-5-5')
    expect(knownModel('gpt-5')).toBe(null)
    expect(knownModel('claude-opus-5-5-fast')).toBe(null)
    expect(costMicroUsd(usage('claude-imaginary-9', { inputTokens: 1 }))).toBe(null)
  })
})

describe('usage from a Messages response', () => {
  it('reads a non-streaming message, splitting 5-minute and 1-hour cache writes', () => {
    expect(
      usageFromMessage({
        type: 'message',
        model: 'claude-opus-5-5',
        content: [],
        usage: {
          input_tokens: 12,
          output_tokens: 340,
          cache_read_input_tokens: 9_000,
          cache_creation_input_tokens: 1_500,
          cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 1_000 },
          speed: 'standard',
        },
      }),
    ).toEqual(
      usage('claude-opus-5-5', {
        inputTokens: 12,
        outputTokens: 340,
        cacheReadTokens: 9_000,
        cacheWrite5mTokens: 500,
        cacheWrite1hTokens: 1_000,
      }),
    )
  })

  it('counts cache writes without a breakdown as 5-minute writes, and reads fast mode', () => {
    expect(
      usageFromMessage({
        type: 'message',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 300, speed: 'fast' },
      }),
    ).toEqual(usage('claude-opus-5-5', { inputTokens: 1, outputTokens: 2, cacheWrite5mTokens: 300, fast: true }))
  })

  it('is null for anything else', () => {
    expect(usageFromMessage({ type: 'error', error: { type: 'overloaded_error' } })).toBe(null)
    expect(usageFromMessage(null)).toBe(null)
    expect(usageFromMessage({ type: 'message', usage: {} })).toBe(null)
  })
})

describe('usage from a streamed response', () => {
  const sse = (events: object[]) =>
    events.map(e => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('')

  /** The stream cut into chunks of `size` bytes, so lines and multi-byte characters straddle chunks. */
  const chunked = (text: string, size: number) => {
    const bytes = new TextEncoder().encode(text)
    return new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size))
        c.close()
      },
    })
  }

  const STREAM = sse([
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        model: 'claude-sonnet-5-5',
        content: [],
        usage: { input_tokens: 25, cache_read_input_tokens: 12_000, cache_creation_input_tokens: 800, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Héllo — wörld' } },
    { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 40 } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 96, input_tokens: 25 } },
    { type: 'message_stop' },
  ])

  it.each([1, 7, 64, 100_000])('takes the model from message_start and the last cumulative counts (chunks of %i bytes)', async size => {
    expect(await usageFromStream(chunked(STREAM, size))).toEqual(
      usage('claude-sonnet-5-5', { inputTokens: 25, outputTokens: 96, cacheReadTokens: 12_000, cacheWrite5mTokens: 800 }),
    )
  })

  it('reads CRLF line endings and a final line without a newline', async () => {
    const text = STREAM.replace(/\n/g, '\r\n').replace(/\r\n\r\n$/, '')
    expect(await usageFromStream(chunked(text, 5))).toEqual(
      usage('claude-sonnet-5-5', { inputTokens: 25, outputTokens: 96, cacheReadTokens: 12_000, cacheWrite5mTokens: 800 }),
    )
  })

  it('is null when the stream never starts a message', async () => {
    expect(await usageFromStream(chunked(sse([{ type: 'error', error: { type: 'overloaded_error' } }]), 10))).toBe(null)
  })
})
