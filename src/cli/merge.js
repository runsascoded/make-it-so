// @ts-check
/**
 * A deployment's Worker config is two parts: the org's `wrangler.jsonc`, which holds only what the org owns (its
 * account, routes, mail senders, vars, and the names and ids of its databases and bucket), and make-it-so's part,
 * which holds everything tied to its code. `mergeWorkerConfig` joins them, refusing any key the org sets that
 * make-it-so owns, rather than letting one side silently win (`specs/config-repos.md`).
 *
 * Plain JavaScript, with types checked through JSDoc: the `mkit` CLI runs it from `node_modules`, where Node won't strip
 * TypeScript.
 */

/** Paths make-it-so's part points at, absolute, so the merged file works from wherever it's written. */
/**
 * @typedef {object} CodePaths
 * @property {string} main the Worker's entry module
 * @property {string} authMigrations `@open-athena/auth`'s D1 migrations
 * @property {string} migrations make-it-so's own D1 migrations
 * @property {string} dockerfile the session sandbox's image
 */

export const DEFAULT_NAME = 'make-it-so'
export const CONTAINER = 'make-it-so-runner'

/** D1 bindings make-it-so's code uses, each with its migrations and default database name. */
const D1 = [
  { binding: 'AUTH_DB', name: 'make-it-so-auth', migrations: /** @type {const} */ ('authMigrations') },
  { binding: 'DB', name: 'make-it-so', migrations: /** @type {const} */ ('migrations') },
]
const R2 = [{ binding: 'UPLOADS', name: 'make-it-so-uploads' }]

/** Top-level keys make-it-so supplies; an org's file setting one is refused. */
export const OWNED = [
  'main',
  'compatibility_date',
  'compatibility_flags',
  'assets',
  'durable_objects',
  'exports',
  'containers',
  'migrations',
  'observability',
  'workers_dev',
  'preview_urls',
  'dev',
]
/** Keys in a binding's entry that make-it-so supplies. */
const OWNED_D1_KEYS = ['migrations_dir', 'migrations_table']

export class WorkerConfigError extends Error {
  /** @param {string} file @param {string[]} problems */
  constructor(file, problems) {
    super(`${file}:\n${problems.map(p => `  - ${p}`).join('\n')}`)
    this.name = 'WorkerConfigError'
    this.problems = problems
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Join an org's Worker config with make-it-so's part. Database ids may be missing or placeholders here: a deploy
 * checks them (`deployProblems`), local development doesn't need real ones.
 * @param {unknown} org the org's `wrangler.jsonc`, parsed
 * @param {CodePaths} paths
 * @param {string} [file] the org file's name, for errors
 * @returns {Record<string, unknown>}
 */
export function mergeWorkerConfig(org, paths, file = 'wrangler.jsonc') {
  if (!isObject(org)) throw new WorkerConfigError(file, ['must be an object'])
  /** @type {string[]} */
  const problems = []
  for (const key of OWNED)
    if (key in org) problems.push(`\`${key}\` is make-it-so's to set; remove it`)
  const { $schema: _schema, name = DEFAULT_NAME, d1_databases = [], r2_buckets = [], ...rest } = org
  if (typeof name !== 'string' || !name) problems.push('`name` must be a non-empty string')

  const d1 = bindings(d1_databases, 'd1_databases', D1.map(d => d.binding), problems)
  for (const [binding, entry] of d1)
    for (const key of OWNED_D1_KEYS)
      if (key in entry) problems.push(`\`d1_databases\` ${binding}: \`${key}\` is make-it-so's to set; remove it`)
  const r2 = bindings(r2_buckets, 'r2_buckets', R2.map(r => r.binding), problems)
  if (problems.length) throw new WorkerConfigError(file, problems)

  const { account_id, routes, send_email, vars, ...others } = rest
  return {
    name,
    ...(account_id === undefined ? {} : { account_id }),
    main: paths.main,
    compatibility_date: '2026-11-01',
    ...(routes === undefined ? {} : { routes }),
    workers_dev: false,
    preview_urls: false,
    assets: {
      binding: 'ASSETS',
      not_found_handling: 'single-page-application',
      run_worker_first: ['/api/*', '/auth/*', '/dev/*'],
    },
    ...(send_email === undefined ? {} : { send_email }),
    ...(vars === undefined ? {} : { vars }),
    d1_databases: D1.map(({ binding, name, migrations }) => ({
      binding,
      database_name: name,
      ...d1.get(binding),
      migrations_dir: paths[migrations],
    })),
    r2_buckets: R2.map(({ binding, name }) => ({ binding, bucket_name: name, ...r2.get(binding) })),
    durable_objects: { bindings: [{ name: 'RUNNERS', class_name: 'Runner' }] },
    exports: { Runner: { type: 'durable-object', storage: 'sqlite', container: CONTAINER } },
    containers: [
      {
        name: CONTAINER,
        class_name: 'Runner',
        scheduling_policy: 'durable_object',
        images: { runner: { dockerfile: paths.dockerfile } },
      },
    ],
    // Containers need Docker, so they're opt-in locally (`MKIT_CONTAINERS=1 mkit dev`); deploys don't read this.
    dev: { enable_containers: false },
    observability: { enabled: true },
    ...others,
  }
}

/**
 * An org's entries for one kind of binding, by binding name. Each must name one of make-it-so's bindings, once.
 * @param {unknown} entries
 * @param {string} key
 * @param {string[]} known
 * @param {string[]} problems
 * @returns {Map<string, Record<string, unknown>>}
 */
function bindings(entries, key, known, problems) {
  /** @type {Map<string, Record<string, unknown>>} */
  const found = new Map()
  if (!Array.isArray(entries)) {
    problems.push(`\`${key}\` must be a list`)
    return found
  }
  for (const entry of entries) {
    if (!isObject(entry) || typeof entry.binding !== 'string') {
      problems.push(`\`${key}\`: each entry needs a \`binding\``)
      continue
    }
    const { binding } = entry
    if (!known.includes(binding))
      problems.push(`\`${key}\`: make-it-so has no binding \`${binding}\` (it has ${known.map(k => `\`${k}\``).join(', ')})`)
    else if (found.has(binding)) problems.push(`\`${key}\`: \`${binding}\` is listed twice`)
    else found.set(binding, entry)
  }
  return found
}

/** A placeholder database id, as `dev/wrangler.jsonc` uses: `00000000-…`. */
const PLACEHOLDER = /^0{8}-/

/**
 * What stops a merged config from being deployed: no account pinned, or a database without a real id.
 * @param {Record<string, unknown>} merged
 * @returns {string[]}
 */
export function deployProblems(merged) {
  /** @type {string[]} */
  const problems = []
  if (typeof merged.account_id !== 'string' || !merged.account_id)
    problems.push("`account_id` isn't set: pin the org's account, so a shell set up for another account can't deploy there")
  for (const db of /** @type {Record<string, unknown>[]} */ (merged.d1_databases)) {
    const id = db.database_id
    if (typeof id !== 'string' || !id || PLACEHOLDER.test(id))
      problems.push(`\`d1_databases\` ${db.binding} has no real \`database_id\`: create the database first (\`mkit wr <dir> -- d1 create ${db.database_name}\`)`)
  }
  return problems
}
