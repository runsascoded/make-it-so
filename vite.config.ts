import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { makeItSoConfig } from './src/vite'

// The local-development deployment in `dev/`; `MIS_CONFIG` swaps in another deployment's `make-it-so.jsonc` (e.g.
// `deployments/epc/make-it-so.jsonc`) against the same local Worker. Port: "make-it-so" hashed into 3000–8999;
// `wrangler dev` would use 4159.
export default defineConfig({
  plugins: [
    react(),
    cloudflare({
      configPath: 'dev/wrangler.jsonc',
      // Session sandboxes need a running Docker daemon, so they're opt-in locally.
      config: c => (process.env.MIS_CONTAINERS === '1' ? { dev: { ...c.dev, enable_containers: true } } : undefined),
    }),
    makeItSoConfig({ path: process.env.MIS_CONFIG || 'dev/make-it-so.jsonc' }),
  ],
  server: {
    port: 4158,
    strictPort: true,
    host: true,
    allowedHosts: true, // trusted-tailnet dev server, reached by bare MagicDNS name
  },
})
