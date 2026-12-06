# make-it-so

Agent-editable websites, self-hosted per organization on Cloudflare: an org's members sign in on its site, tell an agent what to change, review a preview, and a publisher approves it. "mis" for short.

Design and status: [`specs/make-it-so.md`](specs/make-it-so.md). Built so far: slice 1, the controller skeleton (sign-in, per-site roles, site config, the database, and a UI for sites, sessions and members). Nothing is deployed.

## Local development

`dev/` holds an example deployment: `make-it-so.jsonc` (an org with two sites) and `wrangler.jsonc`.

```bash
pnpm install
pnpm db:local     # migrate the local D1 databases (in .wrangler/state)
pnpm dev          # http://localhost:4158
```

`dev/.dev.vars` (untracked, mode 600) needs:

```
SESSION_SECRET=<32+ random characters>
DEV_SIGNIN=1      # /dev/signin?email=… signs in without a code
DEV_MAIL=console  # emailed sign-in codes are printed by the dev server instead of sent
```

Both dev switches work only on loopback hosts. Sign in as `admin@example.org` (the config's admin), then add members on the Members page.

```bash
pnpm typecheck
pnpm test         # vitest in workerd, against real D1
```
