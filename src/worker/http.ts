export const NO_STORE = { 'cache-control': 'private, no-store' }

export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { ...NO_STORE, 'x-content-type-options': 'nosniff' } })

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/**
 * A mutation's JSON body. Requiring `application/json` means a cross-site form can't send one without a CORS
 * preflight, on top of the session cookie's SameSite.
 */
export async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json'))
    throw new HttpError(415, 'expected application/json')
  const body = await req.json().catch(() => null)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'expected a JSON object')
  return body as Record<string, unknown>
}

/** An optional string field, trimmed; null when absent or blank. */
export function optString(body: Record<string, unknown>, key: string, max: number): string | null {
  const v = body[key]
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') throw new HttpError(400, `${key} must be a string`)
  const t = v.trim()
  if (t.length > max) throw new HttpError(400, `${key} is longer than ${max} characters`)
  return t || null
}
