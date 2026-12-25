import { describe, expect, it } from 'vitest'
import { deployProblems, mergeWorkerConfig, WorkerConfigError } from '../src/cli/merge.js'

const paths = {
  main: '/mis/src/worker/index.ts',
  authMigrations: '/mis/node_modules/@open-athena/auth/migrations',
  migrations: '/mis/migrations',
  dockerfile: '/mis/runner/Dockerfile',
}

/** make-it-so's part, around an org's `name`, D1 and R2 entries and other keys. */
const merged = ({
  name = 'make-it-so',
  head = {},
  middle = {},
  auth = {},
  db = {},
  uploads = {},
  tail = {},
}: {
  name?: string
  head?: object
  middle?: object
  auth?: object
  db?: object
  uploads?: object
  tail?: object
}) => ({
  name,
  ...head,
  main: '/mis/src/worker/index.ts',
  compatibility_date: '2026-11-01',
  workers_dev: false,
  preview_urls: false,
  assets: {
    binding: 'ASSETS',
    not_found_handling: 'single-page-application',
    run_worker_first: ['/api/*', '/auth/*', '/dev/*'],
  },
  ...middle,
  d1_databases: [
    {
      binding: 'AUTH_DB',
      database_name: 'make-it-so-auth',
      ...auth,
      migrations_dir: '/mis/node_modules/@open-athena/auth/migrations',
    },
    { binding: 'DB', database_name: 'make-it-so', ...db, migrations_dir: '/mis/migrations' },
  ],
  r2_buckets: [{ binding: 'UPLOADS', bucket_name: 'make-it-so-uploads', ...uploads }],
  durable_objects: { bindings: [{ name: 'RUNNERS', class_name: 'Runner' }] },
  exports: { Runner: { type: 'durable-object', storage: 'sqlite', container: 'make-it-so-runner' } },
  containers: [
    {
      name: 'make-it-so-runner',
      class_name: 'Runner',
      scheduling_policy: 'durable_object',
      images: { runner: { dockerfile: '/mis/runner/Dockerfile' } },
    },
  ],
  dev: { enable_containers: false },
  observability: { enabled: true },
  ...tail,
})

const problems = (org: unknown): string[] => {
  try {
    mergeWorkerConfig(org, paths, 'org/wrangler.jsonc')
  } catch (e) {
    if (e instanceof WorkerConfigError) return e.problems
    throw e
  }
  throw new Error('expected a WorkerConfigError')
}

describe('mergeWorkerConfig', () => {
  it('fill in make-it-so’s part, and its default names, around an empty org config', () => {
    expect(mergeWorkerConfig({}, paths)).toEqual(merged({}))
  })

  it('keep what an org owns: account, routes, senders, vars, its names and ids; drop `$schema`', () => {
    const org = {
      $schema: 'node_modules/wrangler/config-schema.json',
      name: 'mis',
      account_id: 'acct',
      routes: [{ pattern: 'mis.example.org', custom_domain: true }],
      send_email: [{ name: 'EMAIL', allowed_sender_addresses: ['signin@mis.example.org'] }],
      vars: { MAIL_FROM: 'make-it-so <signin@mis.example.org>' },
      d1_databases: [
        { binding: 'DB', database_name: 'org-mis', database_id: 'id-db' },
        { binding: 'AUTH_DB', database_id: 'id-auth' },
      ],
      r2_buckets: [{ binding: 'UPLOADS', bucket_name: 'org-uploads' }],
      limits: { cpu_ms: 50000 },
    }
    expect(mergeWorkerConfig(org, paths)).toEqual(
      merged({
        name: 'mis',
        head: { account_id: 'acct' },
        auth: { database_id: 'id-auth' },
        db: { database_name: 'org-mis', database_id: 'id-db' },
        uploads: { bucket_name: 'org-uploads' },
        middle: {
          routes: [{ pattern: 'mis.example.org', custom_domain: true }],
          send_email: [{ name: 'EMAIL', allowed_sender_addresses: ['signin@mis.example.org'] }],
          vars: { MAIL_FROM: 'make-it-so <signin@mis.example.org>' },
        },
        tail: { limits: { cpu_ms: 50000 } },
      }),
    )
  })

  it('put an org’s keys in wrangler’s usual order, so a merged file reads like a hand-written one', () => {
    const org = { vars: { A: '1' }, account_id: 'acct', routes: [] }
    expect(Object.keys(mergeWorkerConfig(org, paths))).toEqual([
      'name',
      'account_id',
      'main',
      'compatibility_date',
      'routes',
      'workers_dev',
      'preview_urls',
      'assets',
      'vars',
      'd1_databases',
      'r2_buckets',
      'durable_objects',
      'exports',
      'containers',
      'dev',
      'observability',
    ])
  })

  it('refuse each key make-it-so owns, naming it, rather than letting either side win', () => {
    expect(
      problems({
        main: 'src/index.ts',
        containers: [],
        workers_dev: true,
        d1_databases: [{ binding: 'DB', database_id: 'x', migrations_dir: 'migrations' }],
      }),
    ).toEqual([
      "`main` is make-it-so's to set; remove it",
      "`containers` is make-it-so's to set; remove it",
      "`workers_dev` is make-it-so's to set; remove it",
      "`d1_databases` DB: `migrations_dir` is make-it-so's to set; remove it",
    ])
  })

  it('refuse bindings make-it-so doesn’t have, twice-listed ones, and entries without one', () => {
    expect(
      problems({
        d1_databases: [{ binding: 'DB' }, { binding: 'DB' }, { binding: 'CACHE' }, { database_id: 'x' }],
        r2_buckets: [{ binding: 'FILES', bucket_name: 'files' }],
      }),
    ).toEqual([
      '`d1_databases`: `DB` is listed twice',
      '`d1_databases`: make-it-so has no binding `CACHE` (it has `AUTH_DB`, `DB`)',
      '`d1_databases`: each entry needs a `binding`',
      '`r2_buckets`: make-it-so has no binding `FILES` (it has `UPLOADS`)',
    ])
  })

  it('refuse a config that isn’t an object, a non-list of bindings, and an empty name', () => {
    expect(problems([])).toEqual(['must be an object'])
    expect(problems({ name: '', d1_databases: {} })).toEqual([
      '`name` must be a non-empty string',
      '`d1_databases` must be a list',
    ])
  })

  it('name the org’s file in the error', () => {
    expect(() => mergeWorkerConfig({ main: 'x' }, paths, 'org/wrangler.jsonc')).toThrow(
      "org/wrangler.jsonc:\n  - `main` is make-it-so's to set; remove it",
    )
  })
})

describe('deployProblems', () => {
  const ids = [
    { binding: 'AUTH_DB', database_id: 'c29a970f-9e92-438b-bba4-26f4ba60f54a' },
    { binding: 'DB', database_id: '4403eed0-a398-47c0-a9f6-cfaf077f86b8' },
  ]

  it('pass a config with an account and real database ids', () => {
    expect(deployProblems(mergeWorkerConfig({ account_id: 'acct', d1_databases: ids }, paths))).toEqual([])
  })

  it('stop a deploy without an account, or with a placeholder or missing database id', () => {
    const d1 = [{ binding: 'AUTH_DB', database_id: '00000000-0000-4000-8000-000000000001' }]
    expect(deployProblems(mergeWorkerConfig({ d1_databases: d1 }, paths))).toEqual([
      "`account_id` isn't set: pin the org's account, so a shell set up for another account can't deploy there",
      '`d1_databases` AUTH_DB has no real `database_id`: create the database first (`mkit wr <dir> -- d1 create make-it-so-auth`)',
      '`d1_databases` DB has no real `database_id`: create the database first (`mkit wr <dir> -- d1 create make-it-so`)',
    ])
  })
})
