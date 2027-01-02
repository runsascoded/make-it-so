# make-it-so

Agent-editable websites, self-hosted per organization on Cloudflare: an org's members sign in on its site, tell an agent what to change, review a preview, and a publisher approves it. "mkit" for short.

Similar and competing projects, with a feature table: [`docs/similar.md`](docs/similar.md).

Design and status: [`specs/make-it-so.md`](specs/make-it-so.md). Built so far: slice 1, the controller skeleton (sign-in, per-site roles, site config, the database, and a UI for sites, sessions and members), and most of slice 2, the runner (a sandbox container per session running Claude Code, its egress proxy and metering, and the check on what it changes), sessions started by email ([`specs/email-sessions.md`](specs/email-sessions.md)), and sessions several people take part in ([`specs/done/session-participants.md`](specs/done/session-participants.md)). EPC's deployment ([`embankmentjc/.make-it-so`]) runs at https://edit.embankment.org.

## Local development

`dev/` holds an example deployment: `make-it-so.jsonc` (an org with two sites) and `wrangler.jsonc` (the org's part only, as in a config repo; see Deploying).

```bash
pnpm install
pnpm dev          # `mkit dev dev`: migrates the local D1 databases (in dev/.mkit/state), then serves http://localhost:4158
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

Session sandboxes are containers, which need Docker, so they're off by default: without them, a session's Start fails with a note in its chat. To run the agent locally, start Docker and run `MKIT_CONTAINERS=1 pnpm dev` (the first start builds `runner/Dockerfile`). `dev/.dev.vars` then also needs model access, either directly or through AI Gateway:

```
ANTHROPIC_API_KEY=…
# or
AI_GATEWAY_URL=https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic
AI_GATEWAY_TOKEN=…
```

and, to commit each turn's accepted changes to the proposal's branch and open its PR, `GITHUB_TOKEN`: a fine-grained token with Contents and Pull requests write on the site's private repo (until the GitHub App in slice 4). The sandbox clones private repos with it too, read-only; `GIT_READ_TOKEN` overrides that with a read-only token. None of these reach the container: its outbound proxy and the controller add them.

The sandbox reaches nothing else, except the org's own websites if `make-it-so.jsonc` lists them in `readable`, by exact hostname (e.g. `"readable": ["hudcostreets.org", "njt.hccs.dev"]`). The agent can then read them with `curl`: GET and HEAD only, without cookies in either direction, at most 10 MB and 30 seconds per request, with redirects handed back unfollowed so each hop is checked again. Each read shows among the agent's steps in the session's chat. A listed host receives whatever the agent puts in a URL, so list only the org's own servers: not its login host, and nothing that fetches other URLs on request (an image proxy, say). A host on the controller's own zone may need checking from a sandbox: the controller's `fetch` skips Workers attached to that zone by route, though it reaches Workers on Custom Domains.

`MKIT_CONFIG` runs another deployment's config against the same local Worker, e.g. HCCS's, from a checkout of its config repo:

```bash
MKIT_CONFIG=~/c/hccs/.make-it-so/make-it-so.jsonc MKIT_CONTAINERS=1 pnpm dev
```

Without Docker here, run it on a Linux VM that has it (e.g. an [exe.dev] VM): `scripts/devbox setup <host>` installs Node and pnpm there if missing, pushes `main` over SSH, copies `dev/.dev.vars` and installs; `scripts/devbox start <host> [config]` starts the dev server with containers (the dev deployment's config, or a `make-it-so.jsonc` path on the VM); `scripts/devbox tunnel <host>` serves it at http://127.0.0.1:4160, where dev sign-in works.

## Deploying

A deployment is a directory holding an org's `make-it-so.jsonc` and `wrangler.jsonc`. Each org keeps its own in a small config repo, which pins make-it-so by commit, as a user rather than a fork (`specs/config-repos.md`). Name it `<org>/.make-it-so` (it holds config, like an org's `.github`) and clone it at `~/c/<org>/.make-it-so`, as [`hudcostreets/.make-it-so`] and [`embankmentjc/.make-it-so`] are:

```
make-it-so.jsonc     the deployment's config
wrangler.jsonc       the org's Cloudflare settings only (below)
package.json         {"dependencies": {"make-it-so": "github:runsascoded/make-it-so#<full sha>"}, "scripts": {"mkit": "mkit"}}
pnpm-workspace.yaml  onlyBuiltDependencies: esbuild, workerd, @parcel/watcher; and `overrides`, written by `mkit lock`
pnpm-lock.yaml
.envrc               export CLOUDFLARE_API_TOKEN=… (mode 600, never committed)
```

The `mkit` script makes `pnpm mkit deploy` work, since `pnpm deploy` is one of pnpm's own commands. A `name` in `package.json` can't start with a dot (npm's rule), so HCCS's is `hccs-make-it-so`.

A pin by commit doesn't pin make-it-so's dependencies: pnpm resolves them afresh in the config repo, within their ranges, so a fresh install builds with newer ones than make-it-so was tested with. make-it-so ships its `pnpm-lock.yaml`, and `mkit lock` writes `overrides` matching it into the config repo's `pnpm-workspace.yaml`, replacing any there. It reads the installed make-it-so's lockfile, so after each change of pin run `pnpm install`, then `mkit lock`, then `pnpm install` again, and commit both files. Until the pin is installed, `mkit lock` and `mkit deploy` refuse, and `mkit dev` and dry runs warn.

The org's `wrangler.jsonc` sets only what the org owns: `account_id`, `routes`, `send_email`, `vars`, its D1 databases' `database_name` and `database_id` (bindings `AUTH_DB` and `DB`), its R2 `bucket_name` (`UPLOADS`), and optionally `name`. `mkit` adds make-it-so's part (its code, bindings, assets and sandbox container) and refuses a file that sets any of it. The Worker, databases and bucket default to `make-it-so`, `make-it-so-auth`, `make-it-so` and `make-it-so-uploads`. What `mkit` generates goes in the directory's `.mkit/`, which ignores itself.

```bash
mkit dev                # migrate the local databases, then serve http://localhost:4158 (secrets in .dev.vars)
mkit deploy --dry-run   # build everything; upload and migrate nothing
mkit deploy             # migrate both databases, build, and upload the committed code
mkit wr -- <args>       # wrangler as the org's login (.envrc), on the merged Worker config
mkit lock               # pin make-it-so's dependencies to its lockfile (after `pnpm install`); then `pnpm install`
```

Each takes the deployment's directory, defaulting to the current one; in this repo, `pnpm mkit …` runs the same CLI. A real deploy refuses uncommitted changes, database ids that are missing or placeholders, a make-it-so that isn't pinned by full commit SHA, and dependencies that differ from make-it-so's lockfile (`mkit dev` and dry runs only warn). The version's message names the config repo's commit and make-it-so's. To work on make-it-so and a config repo together, point the config repo at a checkout (`pds l make-it-so`); a deploy then needs that checkout clean too.

The account needs the Workers Paid plan for containers. `mkit wr` and `mkit deploy` run wrangler with the API token in the deployment's `.envrc` (refused unless it's mode 600), or else the wrangler profile named by `WRANGLER_PROFILE`, dropping the shell's own `CLOUDFLARE_*`; with neither, they refuse rather than fall back to wrangler's global login. An account-owned token needs Workers Scripts, D1, Workers R2 Storage, Containers and Cloudchamber edit and Account Settings read on the account, and Workers Routes edit and Zone read on the site's zone; without DNS edit it can't touch the zone's other records. The first time:

```bash
mkit wr -- d1 create make-it-so-auth            # put both databases' ids in wrangler.jsonc
mkit wr -- d1 create make-it-so
mkit wr -- r2 bucket create make-it-so-uploads  # members' uploaded files; D1 has their records
mkit wr -- email sending enable <mail domain>   # needs Email Sending edit; otherwise onboard the domain in the dashboard
mkit deploy
mkit wr -- secret put SESSION_SECRET            # and the others in src/worker/env.ts
```

Until `SESSION_SECRET` is set, the Worker answers everything with 503. For a site's email, add an Email Routing rule sending its exact address to the Worker, and turn on subaddressing in Email Routing's settings, since replies go to `<address>+<session>@…`.

Members sign in with emailed codes, from `MAIL_FROM`, sent through the `EMAIL` binding (Cloudflare's Email Service) or Resend (`RESEND_API_KEY`). With a `loginHost` in `make-it-so.jsonc` (an [@open-athena/auth] login host's `issuer`, `clientId` and button `name`), they sign in there instead: register the deployment with it as a client, with redirect URI `https://<host>/auth/login/callback`, and set the client's secret as `LOGIN_CLIENT_SECRET`. Add `"emailCodes": true` to the `loginHost` to offer both, for members the login host can't sign in. Either way only the allowlist (`admins` and the Members page) lets anyone in: a login-host sign-in from an address that isn't on it comes back to the sign-in page saying so. Over https the session and sign-in cookies are named `__Host-…`, so another subdomain of the org's domain can't plant one; local development over http keeps the bare names (`oa_auth`).

A deployment from before uploads moved to R2 (migration `0007`) needs the bucket created, and its token's R2 edit, before its next deploy; its earlier uploads stay in D1, and are still served from there. Docker builds the sandbox image; without it here, use a VM's: `DOCKER_HOST=ssh://<host> mkit deploy`.

[exe.dev]: https://exe.dev
[@open-athena/auth]: https://github.com/open-athena/auth
[`hudcostreets/.make-it-so`]: https://github.com/hudcostreets/.make-it-so
[`embankmentjc/.make-it-so`]: https://github.com/embankmentjc/.make-it-so
