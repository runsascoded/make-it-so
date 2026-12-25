import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import { codePaths, deployment, writeWorkerConfig } from './src/cli/deployment.js'

// Tests run in workerd against the dev deployment's bindings (its Worker config merged with make-it-so's, as `mkit`
// does), with both databases migrated from scratch. The merged config gets a directory of its own: beside
// `.mkit/wrangler.json`, `mkit dev` links `dev/.dev.vars`, whose secrets the tests must not see.
const dev = deployment('dev')
const workerConfig = join(dev.out, 'test/wrangler.json')
writeWorkerConfig(dev, workerConfig)
const paths = codePaths()

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: 'test/worker.ts',
      wrangler: { configPath: workerConfig },
      miniflare: {
        bindings: {
          AUTH_MIGRATIONS: await readD1Migrations(paths.authMigrations),
          MIGRATIONS: await readD1Migrations(paths.migrations),
          SESSION_SECRET: 'test-only-session-secret-with-at-least-32-characters',
          DEV_SIGNIN: '1',
          DEV_MAIL: 'console',
          // Whole-session tests (`test/session.test.ts`) answer GitHub's API with a fake.
          GITHUB_TOKEN: 'github_pat_test',
        },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'] },
})
