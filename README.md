# make-it-so

Agent-editable websites, self-hosted per organization on Cloudflare: an org's members sign in on its site, tell an agent what to change, review a preview, and a publisher approves it. "mis" for short.

Design and status: [`specs/make-it-so.md`](specs/make-it-so.md). Built so far: slice 1, the controller skeleton (sign-in, per-site roles, site config, the database, and a UI for sites, sessions and members), and most of slice 2, the runner (a sandbox container per session running Claude Code, its egress proxy and metering, and the check on what it changes), sessions started by email ([`specs/email-sessions.md`](specs/email-sessions.md)), and sessions several people take part in ([`specs/done/session-participants.md`](specs/done/session-participants.md)). EPC's deployment (`deployments/epc/`) runs at https://mis.embankment.org.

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

### Running the agent

Session sandboxes are containers, which need Docker, so they're off by default: without them, a session's Start fails with a note in its chat. To run the agent locally, start Docker and run `MIS_CONTAINERS=1 pnpm dev` (the first start builds `runner/Dockerfile`). `dev/.dev.vars` then also needs model access, either directly or through AI Gateway:

```
ANTHROPIC_API_KEY=…
# or
AI_GATEWAY_URL=https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic
AI_GATEWAY_TOKEN=…
```

and, to commit each turn's accepted changes to the proposal's branch and open its PR, `GITHUB_TOKEN`: a fine-grained token with Contents and Pull requests write on the site's private repo (until the GitHub App in slice 4). The sandbox clones private repos with it too, read-only; `GIT_READ_TOKEN` overrides that with a read-only token. None of these reach the container: its outbound proxy and the controller add them.

`MIS_CONFIG` runs another deployment's config against the same local Worker, e.g. EPC's:

```bash
MIS_CONFIG=deployments/epc/make-it-so.jsonc MIS_CONTAINERS=1 pnpm dev
```

Without Docker here, run it on a Linux VM that has it (e.g. an [exe.dev] VM): `scripts/devbox setup <host>` installs Node and pnpm there if missing, pushes `main` over SSH, copies `dev/.dev.vars` and migrates; `scripts/devbox start <host>` starts the dev server with containers (EPC's config by default); `scripts/devbox tunnel <host>` serves it at http://127.0.0.1:4160, where dev sign-in works.

## Deploying

Each org's deployment is `deployments/<org>/`: its `make-it-so.jsonc` and a `wrangler.jsonc` pinning its Cloudflare account, which needs the Workers Paid plan for containers. `scripts/wr <org> …` runs wrangler as that org: with the API token in `deployments/<org>/.envrc` (`export CLOUDFLARE_API_TOKEN=…`, mode 600, never committed), or else the wrangler profile named by `WRANGLER_PROFILE`. An account-owned token needs Workers Scripts, D1, Workers R2 Storage, Containers and Cloudchamber edit and Account Settings read on the account, and Workers Routes edit and Zone read on the site's zone; without DNS edit it can't touch the zone's other records. The first time:

```bash
scripts/wr <org> d1 create make-it-so-auth          # put both databases' ids in wrangler.jsonc
scripts/wr <org> d1 create make-it-so
scripts/wr <org> r2 bucket create make-it-so-uploads  # members' uploaded files; D1 has their records
scripts/wr <org> email sending enable <mail domain>   # needs Email Sending edit; otherwise onboard the domain in the dashboard
scripts/deploy <org>
scripts/wr <org> secret put SESSION_SECRET -c deployments/<org>/wrangler.jsonc   # and the others in src/worker/env.ts
```

Until `SESSION_SECRET` is set, the Worker answers everything with 503. For a site's email, add an Email Routing rule sending its exact address to the Worker, and turn on subaddressing in Email Routing's settings, since replies go to `<address>+<session>@…`.

After that, `scripts/deploy <org>` migrates, builds and uploads the committed code, and `--dry-run` only builds. A deployment from before uploads moved to R2 (migration `0007`) needs the bucket created, and its token's R2 edit, before its next deploy; its earlier uploads stay in D1, and are still served from there. Docker builds the sandbox image; without it here, use a VM's: `DOCKER_HOST=ssh://<host> scripts/deploy <org>`.

[exe.dev]: https://exe.dev
