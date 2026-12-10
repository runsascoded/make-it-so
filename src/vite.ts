/**
 * Vite plugin providing `virtual:make-it-so/config`: a deployment's `make-it-so.jsonc`, parsed and validated at build
 * time, so a bad config fails the build (or the dev server) rather than requests. A dev server's links lead to itself
 * rather than to the deployment's `url`, which also keeps its email in the log (`mailFor`).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'
import { parseConfig } from './config'

const ID = 'virtual:make-it-so/config'
const RESOLVED = `\0${ID}`

export function makeItSoConfig({ path }: { path: string }): Plugin {
  const file = resolve(path)
  let devUrl: string | null = null
  return {
    name: 'make-it-so-config',
    configResolved(c) {
      if (c.command === 'serve') devUrl = process.env.MIS_URL || `http://localhost:${c.server.port}`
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
