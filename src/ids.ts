const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'
const LENGTH = 10
/** Largest multiple of the alphabet size in a byte; bytes at or above it would bias the id. */
const BYTE_LIMIT = 256 - (256 % ALPHABET.length)

/**
 * Short, URL-safe and unguessable (~51 bits): proposal branch names are visible to anyone with access to the private
 * repo, and session ids appear in preview hostnames. From EPC's `proposalId`.
 */
export function newId(fill: (bytes: Uint8Array) => void = bytes => crypto.getRandomValues(bytes)): string {
  const bytes = new Uint8Array(LENGTH)
  let out = ''
  while (out.length < LENGTH) {
    fill(bytes)
    for (const byte of bytes)
      if (byte < BYTE_LIMIT && out.length < LENGTH) out += ALPHABET[byte % ALPHABET.length]
  }
  return out
}

export const branchFor = (proposalId: string) => `mis/${proposalId}`
