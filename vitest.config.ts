import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// Tests run in workerd against the dev deployment's bindings, with both databases migrated from scratch.
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: 'test/worker.ts',
      wrangler: { configPath: 'dev/wrangler.jsonc' },
      miniflare: {
        bindings: {
          AUTH_MIGRATIONS: await readD1Migrations('node_modules/@open-athena/auth/migrations'),
          MIGRATIONS: await readD1Migrations('migrations'),
          SESSION_SECRET: 'test-only-session-secret-with-at-least-32-characters',
          DEV_SIGNIN: '1',
          DEV_MAIL: 'console',
        },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'] },
})
