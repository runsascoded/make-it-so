/**
 * Where the session sandbox's requests may go: make-it-so's own fixed hosts, each bound to an outbound target
 * (`src/worker/outbound.ts`), then the org's `readable` sites (`src/config.ts`), read-only. Everything else is denied.
 * Apart from the outbound code so the config's validation can refuse a `readable` host that is already one of these.
 */
export type OutboundTarget = 'model' | 'git' | 'npm' | 'tarball' | 'read' | 'deny'

/** Hosts the container may reach, in the order the Durable Object registers them (before its catch-all `deny`). */
export const INTERCEPTS: [host: string, target: OutboundTarget][] = [
  ['api.anthropic.com', 'model'],
  ['github.com', 'git'],
  ['registry.npmjs.org', 'npm'],
  ['codeload.github.com', 'tarball'],
]
