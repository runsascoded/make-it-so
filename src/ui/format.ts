const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86_400],
  ['month', 30 * 86_400],
  ['week', 7 * 86_400],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
]

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })

/** "3 hours ago", from Unix seconds. */
export function ago(t: number, nowS = Date.now() / 1000): string {
  const d = t - nowS
  for (const [unit, s] of UNITS) if (Math.abs(d) >= s) return rtf.format(Math.round(d / s), unit)
  return 'just now'
}

export const fullTime = (t: number) => new Date(t * 1000).toLocaleString()
