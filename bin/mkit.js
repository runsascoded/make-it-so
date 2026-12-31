#!/usr/bin/env node
// @ts-check
/**
 * `mkit`: run and deploy a make-it-so deployment from its directory (an org's config repo, or `dev/` here). See
 * `README.md` (Deploying) and `specs/config-repos.md`.
 */
import { join } from 'node:path'
import {
  builtConfig,
  deployMessage,
  deployProblems,
  deployment,
  driftMessage,
  linkDevVars,
  lockDrift,
  pinNotInstalled,
  Refusal,
  shown,
  viteConfig,
  wrangler,
  writeOverrides,
  writeWorkerConfig,
} from '../src/cli/deployment.js'
import { WorkerConfigError } from '../src/cli/merge.js'

const USAGE = `usage:
  mkit dev [dir]                   serve the deployment locally (http://localhost:4158; MKIT_PORT changes it), after
                                   migrating its local databases; MKIT_CONTAINERS=1 runs session sandboxes (needs
                                   Docker), MKIT_CONFIG=<make-it-so.jsonc> serves another config on this Worker config
  mkit deploy [dir] [--dry-run]    migrate the deployment's databases, build, and upload the committed code; with
                                   --dry-run, only build
  mkit wr [dir] -- <wrangler args> run wrangler as the deployment's Cloudflare login, on its merged Worker config
  mkit lock                        pin make-it-so's dependencies to its lockfile, in the config repo's
                                   pnpm-workspace.yaml (\`overrides\`); then \`pnpm install\` and commit

dir defaults to the current directory: one holding make-it-so.jsonc and wrangler.jsonc.`

class Usage extends Error {}

/** @param {string[]} args */
async function main(args) {
  const [command, ...rest] = args
  switch (command) {
    case 'dev': {
      const [dir = '.', ...extra] = rest
      if (extra.length) throw new Usage(`unexpected arguments: ${extra.join(' ')}`)
      return dev(dir)
    }
    case 'deploy': {
      const dry = rest.includes('--dry-run')
      const positional = rest.filter(a => a !== '--dry-run')
      if (positional.length > 1 || positional.some(a => a.startsWith('-')))
        throw new Usage(`unexpected arguments: ${positional.join(' ')}`)
      return deploy(positional[0] ?? '.', dry)
    }
    case 'lock': {
      if (rest.length) throw new Usage(`unexpected arguments: ${rest.join(' ')}`)
      return lock()
    }
    case 'wr': {
      const sep = rest.indexOf('--')
      if (sep < 0) throw new Usage('mkit wr needs `--` before wrangler\'s arguments')
      const before = rest.slice(0, sep)
      if (before.length > 1) throw new Usage(`unexpected arguments: ${before.join(' ')}`)
      return wr(before[0] ?? '.', rest.slice(sep + 1))
    }
    case undefined:
    case 'help':
    case '-h':
    case '--help':
      console.log(USAGE)
      return
    default:
      throw new Usage(`unknown command: ${command}`)
  }
}

/** @param {string} dir */
async function dev(dir) {
  const d = deployment(dir)
  warnDrift()
  // Miniflare caches Cloudflare's request metadata (`cf.json`) under `node_modules` unless told otherwise.
  process.env.MINIFLARE_CACHE_DIR ??= join(d.out, 'cache')
  writeWorkerConfig(d)
  linkDevVars(d, true)
  for (const db of ['AUTH_DB', 'DB'])
    await wrangler(d, ['d1', 'migrations', 'apply', db, '--local', '--persist-to', d.state, '-c', d.merged], { login: false })
  const { createServer } = await import('vite')
  const configFile = process.env.MKIT_CONFIG ? process.env.MKIT_CONFIG : d.configFile
  const server = await createServer(await viteConfig(d, 'serve', configFile))
  await server.listen()
  server.printUrls()
  server.bindCLIShortcuts({ print: true })
}

/** @param {string} dir @param {boolean} dry */
async function deploy(dir, dry) {
  const d = deployment(dir)
  const merged = writeWorkerConfig(d)
  const problems = deployProblems(merged)
  // A dry run needs only the account; the databases can come later.
  const blocking = dry ? problems.filter(p => p.startsWith('`account_id`')) : problems
  if (blocking.length) throw new WorkerConfigError(shown(d.wranglerFile), blocking)
  if (dry) warnDrift()
  else {
    const stale = pinNotInstalled()
    if (stale) throw new Refusal(stale)
    const lines = lockDrift()
    if (lines.length) throw new Refusal(driftMessage(lines))
  }
  const message = dry ? null : deployMessage(d)
  linkDevVars(d, false)
  const { createBuilder } = await import('vite')
  const builder = await createBuilder(await viteConfig(d, 'build', d.configFile), null)
  await builder.buildApp()
  const built = builtConfig(d)
  // A dry run uploads nothing, so it needs no login.
  if (message === null) return wrangler(d, ['deploy', '--dry-run', '-c', built], { login: false })
  // Migrations only add, so the running version works with them until the new one is up.
  await wrangler(d, ['d1', 'migrations', 'apply', 'AUTH_DB', '--remote', '-c', d.merged])
  await wrangler(d, ['d1', 'migrations', 'apply', 'DB', '--remote', '-c', d.merged])
  await wrangler(d, ['deploy', '--message', message, '-c', built])
}

function lock() {
  const { file, count } = writeOverrides()
  console.log(`wrote ${count} overrides to ${shown(file)}; now \`pnpm install\`, and commit it and pnpm-lock.yaml`)
}

/** Building with other dependency versions than make-it-so locked builds something it didn't test. */
function warnDrift() {
  const stale = pinNotInstalled()
  if (stale) return console.warn(`mkit: warning: ${stale}\n`)
  const lines = lockDrift()
  if (lines.length) console.warn(`mkit: warning: ${driftMessage(lines)}\n`)
}

/** @param {string} dir @param {string[]} args */
async function wr(dir, args) {
  if (args[0] === 'deploy' || (args[0] === 'versions' && args[1] === 'upload'))
    throw new Usage(`use \`mkit deploy\`: it builds first, and wrangler alone can't (the Worker's config module comes from make-it-so's Vite plugin)`)
  const d = deployment(dir)
  writeWorkerConfig(d)
  const config = args.some(a => a === '-c' || a === '--config' || a.startsWith('--config=')) ? [] : ['-c', d.merged]
  return wrangler(d, [...args, ...config])
}

main(process.argv.slice(2)).catch(e => {
  if (e instanceof Usage) {
    console.error(`mkit: ${e.message}\n\n${USAGE}`)
    process.exit(2)
  }
  if (e instanceof Refusal || e instanceof WorkerConfigError) {
    console.error(`mkit: ${e.message}`)
    process.exit(1)
  }
  throw e
})
