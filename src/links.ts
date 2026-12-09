/** Chat text's https URLs, linked by the session page (agent and status text name PRs and previews). */

// A URL stops before whitespace, quotes and brackets, and before punctuation that ends the sentence around it, as in
// "…now links to https://jclibrary.org."
const URL_RE = /https:\/\/[^\s<>"'()]*[^\s<>"'().,;:!?]/g

export type Part = { text: string } | { url: string }

/** Text split into its https URLs and the runs of text between them. */
export function linkParts(text: string): Part[] {
  const parts: Part[] = []
  let at = 0
  for (const m of text.matchAll(URL_RE)) {
    if (m.index > at) parts.push({ text: text.slice(at, m.index) })
    parts.push({ url: m[0] })
    at = m.index + m[0].length
  }
  if (at < text.length) parts.push({ text: text.slice(at) })
  return parts
}
