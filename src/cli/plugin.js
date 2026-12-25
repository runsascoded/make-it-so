// @ts-check
/**
 * Vite plugin providing `virtual:make-it-so/config`: a deployment's `make-it-so.jsonc`, parsed and validated at build
 * time, so a bad config fails the build (or the dev server) rather than requests. A dev server's links lead to itself
 * rather than to the deployment's `url`, which also keeps its email in the log (`mailFor`).
 *
 * `parseConfig` is `src/config.ts`'s, passed in because this file runs in Node, which won't load TypeScript from
 * `node_modules` (`mkit` loads it through Vite's `runnerImport`).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ID = 'virtual:make-it-so/config'
const RESOLVED = `\0${ID}`

/**
 * @param {{ path: string, parseConfig: (text: string) => object }} options
 * @returns {import('vite').Plugin}
 */
export function makeItSoConfig({ path, parseConfig }) {
  const file = resolve(path)
  /** @type {string | null} */
  let devUrl = null
  return {
    name: 'make-it-so-config',
    configResolved(c) {
      if (c.command === 'serve') devUrl = process.env.MKIT_URL || `http://localhost:${c.server.port}`
    },
    resolveId: id => (id === ID ? RESOLVED : undefined),
    load(id) {
      if (id !== RESOLVED) return undefined
      this.addWatchFile(file)
      const config = parseConfig(readFileSync(file, 'utf8'))
      return `export default ${JSON.stringify(devUrl ? { ...config, url: devUrl } : config)}`
    },
  }
}
