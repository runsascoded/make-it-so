# Deploy from an org's config repo

From the hccs-www session, 2026-12-23. Status: agreed with Ryan the same day (Decisions). Phase 1 done (`ca8b72d`, 2026-12-23), with a follow-up pinning make-it-so's dependencies (2026-12-24). Phase 2 done (`hudcostreets/.make-it-so`, 2026-12-24), short of HCCS's real deploy, which waits on Ryan's steps. Phase 3 done (`embankmentjc/.make-it-so`, 2026-12-24) but for a session start on EPC's new host. The CLI was `mis` until 2026-12-25, when it became `mkit` (with `.mkit/` and `MKIT_*` variables); this spec uses the new names. Config repos were `<org>/mis` until the same day, when Ryan named them `<org>/.make-it-so`: they hold config, like an org's `.github`, and `.mkit` would read like the `.mkit/` that `mkit` writes inside one. HCCS's is `hudcostreets/.make-it-so`, and EPC's `embankmentjc/.make-it-so`. It is the first part of slice 7 (`mkit init` / `mkit up`): enough to deploy from outside this repo, not the full reconciler.

## Context

Principle 3 says an org's config repo pins a make-it-so release, "as a user, not a fork". Today the opposite holds:
- Each org's deployment is `deployments/<org>/` in this repo: `make-it-so.jsonc`, a `wrangler.jsonc` and an uncommitted `.envrc`.
- `scripts/deploy <org>` builds from this checkout. `deployments/epc/wrangler.jsonc` points into it (`"main": "../../src/worker/index.ts"`, `migrations_dir`, `runner/Dockerfile`), and the auth migrations come from `../../node_modules/@open-athena/auth/migrations`.

Since 2026-12-23 make-it-so is public (`runsascoded/make-it-so`), so tenants' configs no longer belong in the product repo. Ryan also doesn't want the make-it-so session owning other orgs' deployments.

Why not put the config in the site repo (e.g. `hudcostreets/www`): "The controller is a separate Worker from the site, deployed from the make-it-so package, never from a repo an agent can edit." The site repo is the one the agent edits, and the controller's GitHub token pushes to it. A deployment also serves all of an org's `sites`, not just one.

Why not per-org clones or branches, the way `~/c/hccs/{auth,odo}` are: those drift. `~/c/hccs/odo`'s `hccs` branch is 36 commits behind `main` and 30 ahead, and every upgrade is a rebase.

## Shape

One small repo per org, named `<org>/.make-it-so` and cloned at `~/c/<org>/.make-it-so`:

```
make-it-so.jsonc   the deployment's config, as now
wrangler.jsonc     org-owned Cloudflare settings only (below)
package.json       {"dependencies": {"make-it-so": "github:runsascoded/make-it-so#<full sha>"}}
pnpm-lock.yaml
README.md          what this is, how to deploy, link to make-it-so
.envrc             CLOUDFLARE_API_TOKEN (mode 600, never committed; the global excludes cover it)
```

These repos can be public: nothing in them is a credential. Cloudflare account and D1 ids don't work without a token. Admin addresses are org addresses. Secrets stay Worker secrets (`wrangler secret put`), and the token stays in `.envrc`. Being public also makes them real examples, which make-it-so's README links to.

**Who owns which keys in `wrangler.jsonc`:**
- The org's file sets `account_id`, `routes`, `send_email`, `vars`, each D1 binding's `database_name` and `database_id`, and the R2 `bucket_name`.
- `name` defaults to `make-it-so`, as EPC's is (Decision 3); an org's file may set another.
- make-it-so supplies everything tied to its code: `main`, `compatibility_date` and flags, `assets`, `durable_objects`, `exports`, `containers` (image name and Dockerfile), both D1 `migrations_dir`s, binding names (`AUTH_DB`, `DB`, `UPLOADS`, `RUNNERS`, `EMAIL`), `observability`, `workers_dev`, `preview_urls`.
- If the org's file sets a key make-it-so owns, `mkit` refuses with an error that names the key, rather than silently overriding it.

## Requirements

### Phase 1: deployable from outside this repo (make-it-so session)

- A `mkit` CLI (`mis` until 2026-12-25): `bin` in `package.json`. Each command takes the config repo's directory, defaulting to the current directory:
  - `mkit dev [dir]`: what `MKIT_CONFIG=… pnpm dev` does now, against that deployment.
  - `mkit deploy [dir] [--dry-run]`: what `scripts/deploy <org>` does. That covers the clean-tree check (now on the config repo), the placeholder-id check, both D1 migrations, the build, and `wrangler deploy`.
  - `mkit wr [dir] -- <wrangler args>`: what `scripts/wr` does. It sources the config repo's `.envrc` and refuses unless it is mode 600, and it drops the shell's own `CLOUDFLARE_*` first.
- **Merging:** `mkit` writes the full Worker config (make-it-so's part plus the org's) to a generated, untracked file. Wrangler subcommands like `d1 migrations apply -c` need a real file.
- **Message:** `wrangler deploy --message` names both commits: the config repo's and the pinned make-it-so commit's.
- **In this repo:** `dev/` stays the in-repo example and what `pnpm dev` runs (`mkit dev dev`). `scripts/deploy` and `scripts/wr` become thin wrappers or go away.
- **Tests:** cover the merge, including refusing an org key that make-it-so owns. Assert the merged config exactly, not with `in`.

#### Phase 1, as built (2026-12-23)

- **Plain JavaScript:** `bin/mkit.js` and `src/cli/*.js`, with types checked through JSDoc (`checkJs`), because Node won't strip TypeScript from files under `node_modules`. `mkit` loads `src/config.ts` through Vite's `runnerImport`, so a bad `make-it-so.jsonc` still fails the build.
- **`.mkit/`:** everything `mkit` generates goes in the deployment's `.mkit/`, which ignores itself with its own `.gitignore`. It holds:
  - `wrangler.json`, the merged config, with absolute paths into the package;
  - Vite's root, with an `index.html` that loads make-it-so's UI (`/@fs/<path>` when served, a relative path when built);
  - `vite/` (the cache), `dist/` (the build), and `.wrangler/` (the Vite plugin's deploy redirect);
  - `state/` (local D1, R2 and Durable Objects) and `cache/` (Miniflare's `cf.json`, through `MINIFLARE_CACHE_DIR`).
- **The merge** (`src/cli/merge.js`), beyond the list above:
  - make-it-so owns `dev`, with `enable_containers: false`; `MKIT_CONTAINERS=1 mkit dev` turns containers on.
  - In a D1 entry, `migrations_dir` and `migrations_table` are refused. So is any binding other than `AUTH_DB`, `DB` and `UPLOADS`.
  - The Worker, database and bucket names have defaults (`make-it-so`, `make-it-so-auth`, `make-it-so`, `make-it-so-uploads`).
  - Other top-level keys pass through, for wrangler to check.
  - `make-it-so-runner` is now the container's name everywhere, `dev/` included.
- **`mkit dev`:**
  - It applies the local migrations first, which replaces `pnpm db:local`.
  - It links the deployment's `.dev.vars` and `.env` into `.mkit/`, beside the merged config, where the Vite plugin reads them. A build doesn't get them, since it would copy them into its output.
  - `MKIT_CONFIG` still serves another `make-it-so.jsonc` on the same Worker config (`scripts/devbox` uses it), and `MKIT_PORT` changes the port.
- **`mkit deploy`:**
  - It sets `NODE_ENV` per command. Otherwise `runnerImport`'s config resolution set it to `development`, and builds shipped React's development build.
  - A dry run needs only `account_id`.
  - The message is `<config sha> <subject> (make-it-so <sha>)`, or just `<sha> <subject>` when both are this repo, within wrangler's 100 characters.
  - It uploads the `wrangler.json` the build wrote.
- **`mkit wr`:** it refuses `deploy` and `versions upload`, since those need the build. It adds `-c .mkit/wrangler.json` unless given another config.
- **Tests:** their merged config is written to `dev/.mkit/test/`, apart from the `.dev.vars` that `mkit dev` links. `test/merge.test.ts` covers the merge, the refusals and `deployProblems`. Checked that removing the owned-key refusal fails two of its tests.
- **In this repo:**
  - `scripts/deploy`, `scripts/wr`, `vite.config.ts` and `src/vite.ts` are gone.
  - `pnpm mkit …` runs the CLI, and `pnpm dev` is `mkit dev dev`.
  - `dev/wrangler.jsonc` and `deployments/epc/wrangler.jsonc` hold only the org's part. EPC's spells out its database and bucket names, since a live deployment's names mustn't follow a change of default.
  - The build tools are `dependencies`, and `package.json` has `bin` and `files`.
- **EPC parity**, checked now because EPC's file changed shape here:
  - `pnpm mkit deploy deployments/epc --dry-run` builds a Worker bundle and client assets byte-identical to the old `scripts/deploy epc`'s.
  - The built Worker config differs only in paths and `dev.enable_containers`.
  - The dry run lists the same bindings and container.
- **Acceptance:**
  - **Scratch repo:** `~/c/rac/mis-scratch`, first with make-it-so installed from a `pnpm pack` tarball (runtime dependencies only). There:
    - `mkit dev` serves, signs in and shows sites;
    - `mkit deploy --dry-run` builds, sandbox image included;
    - nothing is written under `node_modules`.
  - **Refusals:** each one fired from it: placeholder ids, uncommitted changes, an unpinned make-it-so, a linked checkout with uncommitted changes, an org key make-it-so owns, a non-600 `.envrc`, and `mkit wr -- deploy`.
  - **From GitHub (2026-12-24):** with the scratch repo pinned to `github:runsascoded/make-it-so#ca8b72d0e77b8b9ccf6d9404251dd35872bebdc7`, the install has no dev-only tools, `mkit deploy --dry-run` builds, `mkit dev` serves the page, the UI entry from the installed package, and the API, and nothing is written under `node_modules`. But that build used newer dependencies than make-it-so's lockfile (see the follow-up below), which this check missed and EPC's session caught.

#### Phase 1 follow-up: pinning make-it-so's dependencies (2026-12-24)

EPC's session found that a pin by commit doesn't pin make-it-so's dependencies. pnpm doesn't apply a dependency's lockfile to its consumers, and `files` left `pnpm-lock.yaml` out anyway, so a config repo resolved everything afresh within make-it-so's ranges. That gave newer vite, rolldown, wrangler and sass, a different client bundle, and postal-mime 4.3.0, whose rewritten address parser reads email sessions' From and Cc. EPC's first dry run needed 25 `pnpm.overrides` to match make-it-so's build.

- **Shipped lockfile:** `pnpm-lock.yaml` is in `files`.
- **The check** (`src/cli/lock.js`): it compares make-it-so's runtime closure in its own lockfile (dev dependencies left out) with the closure below make-it-so in the config repo's `pnpm-lock.yaml`.
  - The walk skips peer edges. A snapshot's `dependencies` include the peers it resolved, and make-it-so's own dev dependencies satisfy some of them: wrangler's optional `vitest` peer, for one.
  - It reads the committed lockfile, not `node_modules/.pnpm/lock.yaml`, because the latter leaves out other platforms' optional packages.
  - A real `mkit deploy` refuses on any difference; `mkit dev` and dry runs warn.
- **`mkit lock`:** it writes `overrides` into the config repo's `pnpm-workspace.yaml`, replacing any there, and refuses if `package.json` has `pnpm.overrides`.
  - A package locked at one version is pinned by name.
  - One locked at several (`@types/node`, `@types/unist`, `undici-types` today, all type-only) is pinned per dependent (`parent@version>name`). A version range can't say which dependent gets which: `@types/node-fetch` asks for `@types/node: *`, which resolves to 26 here, where a dev dependency installs it, and to 18 in a consumer.
- **Result in the scratch repo:**
  - 325 overrides, and no drift after `pnpm install`.
  - Against this repo's build of the same config: the client is byte-identical. The Worker bundle differs only in path comments, including pnpm's store directory name for `@open-athena/auth`, which encodes its peers. The built `wrangler.json` differs only in paths.
- **Accepted from GitHub** (`f2d2026`):
  - The scratch repo pinned there showed 82 differences, and a real deploy refused.
  - After `mkit lock` and `pnpm install`, it showed none.
  - The dry run's client is byte-identical to this repo's build, and its Worker code is identical apart from path comments.
  - `mkit dev` serves, and nothing is written under `node_modules`.
- **Also:** `mkit wr` and `mkit deploy` now refuse when there's neither a `.envrc` nor `WRANGLER_PROFILE`, instead of falling back to wrangler's global login (hccs-www's suggestion). Dry runs need no login (`f2d2026`; `8386164` had refused them too). The README suggests a `"mkit": "mkit"` script, since `pnpm deploy` is pnpm's own command.
- **Tests:** `test/lock.test.ts` checks the closures, the drift and the overrides against a miniature lockfile. Without the peer skip, three of its tests fail.

### Phase 2: HCCS's config repo (hccs-www session, as the first outside user)

- **Done (2026-12-24):**
  - `hudcostreets/mis` (now `hudcostreets/.make-it-so`) is public, pinned to `ca8b72d`.
  - Its dry run builds, from a fresh clone too, and `mkit dev` signs in and lists the site.
  - Its site's url is https://new.hccs.dev, since hudcostreets.org still serves Squarespace; the root url is https://mis.hccs.dev.
  - `deployments/hccs/` is deleted here.
  - Re-pinned to `f2d2026` with `mkit lock` (`af17f15`): the dry run shows no drift and needs no `.envrc`.
  - Its D1 databases and R2 bucket exist, and their ids replace the placeholders (`e619142`): D1 `make-it-so-auth` and `make-it-so`, R2 `make-it-so-uploads`.
  - On 2026-12-25 it moved to `edit.hccs.dev`, as EPC moved to `edit.embankment.org`, with sign-in codes from `signin@edit.hccs.dev` (`68bd84b`). It re-pinned to `6d67101` (`mkit`; `7cbeddf`) and was renamed `hudcostreets/.make-it-so` (`7ae4384`). From the dot-folder, `mkit lock` leaves the same 325 overrides, the dry run passes, and `mkit dev` serves.
  - On 2026-12-26 it re-pinned to `bb4ba65` (`cd0faf5`) and added a `loginHost` (`https://login.hccs.dev`, client `hccs-edit`) with `"emailCodes": true`, so members can sign in with HCCS or an emailed code. `mkit lock` leaves the same 325 overrides, and the dry run passes.
  - Deployed on 2026-12-26 (`ed496aa`, version `1fabc949`), with its four secrets set. Live, `/api/meta` reports both routes, and `/auth/login` redirects to `login.hccs.dev` with PKCE.
  - Ryan's first "Sign in with HCCS" worked (2026-12-26, from his phone). It re-pinned to `be7fde0` for the phone-width header that sign-in showed (`3374d1b`, version `b5536629`).
  - Still to confirm: a session start on edit.hccs.dev, which Ryan does himself.

- **Who:** the hccs-www session builds `~/c/hccs/.make-it-so` from `deployments/hccs/` with the Phase 1 CLI. It reports any gaps back as specs here, per principle 3.
  - That keeps this session out of HCCS's deployment, as Ryan asked.
  - Once the new repo works, this session deletes `deployments/hccs/`.
- **Files:**
  - `make-it-so.jsonc` moves over. Its header comment points to this repo's `specs/hccs-site.md` by URL, and drops the "runs only in local development" note once the repo deploys.
  - `wrangler.jsonc` is new: HCCS's account (`2363642879f18d37d52dca114059937e`), route `mis.hccs.dev` (Decision 2), and fresh D1 and R2 names.
- The hccs-www session creates the public `hudcostreets/.make-it-so` (Decision 1).
- **Ryan's steps:** standing HCCS up for real means creating the D1 databases, the token, the secrets and the Email Routing rule. Those steps are Ryan's or need his OK, and the README here lists them. The `/tee` pattern sets up the console steps for him to finish.

### Phase 3: EPC moves (EPC's session, Decision 4)

- EPC's session moves `deployments/epc/` to `~/c/epc/.make-it-so` and creates the public `embankmentjc/.make-it-so`. EPC owns its site and its use of make-it-so. This session hands over what it knows about the live deployment and deletes `deployments/` once the move works.
- EPC is live, so nothing the deployment names may change: Worker `make-it-so`, D1 `make-it-so-auth` and `make-it-so`, R2 `make-it-so-uploads`, container `make-it-so-runner`, route `mis.embankment.org`, the senders.
  - `make-it-so-runner` is make-it-so's default container name (Phase 1).
- Before the first real deploy from the new repo, compare its `mkit deploy --dry-run` build with `pnpm mkit deploy deployments/epc --dry-run`'s here (Phase 1 already compared that with the old `scripts/deploy epc`). They should differ only in paths.
- After the deploy, check sign-in and a session start on mis.embankment.org. Then delete `deployments/`. Older commits keep it, which is fine: Ryan accepted those ids being public when the repo was published.
- **Done (2026-12-24):**
  - EPC's session built `embankmentjc/mis` (now `embankmentjc/.make-it-so`) from `deployments/epc/` (`dcd1d42`) and deployed it (version `3ba9b3a6`, no migrations). Its dry run matched this repo's: the client byte for byte, the Worker after normalizing paths.
  - Re-pinned to `f2d2026` with `mkit lock` (`ebb3200`).
  - On 2026-12-25 it moved, by config alone, to `edit.embankment.org` (`295d253`, version `5a9a1de8`): the site's address `site@edit.embankment.org`, sign-in codes from `signin@edit.embankment.org`. mis.embankment.org's custom domain is gone; Ryan didn't need its one old thread.
  - `deployments/` is deleted here.
  - On 2026-12-25 it re-pinned to `6d67101` (`mkit`; `62d638d`) and was renamed `embankmentjc/.make-it-so` (`0e97f71`), cloned at `~/c/epc/.make-it-so`. Both commits wait for EPC's next deploy. The dry run from the new folder uploads the same 501.60 KiB.
  - On 2026-12-26 it re-pinned to `bb4ba65` and added a `loginHost` (EPC's Google-only broker at `https://auth.embankment.org`, client `epc-make-it-so`, button "Google") with `"emailCodes": true`, for board members without Google accounts (`3be7c6d`, version `f422f882`, with Ryan's go-ahead). That deploy also carried `62d638d` and `0e97f71`. Live, `/api/meta` reports both routes, and `/auth/login` redirects to the broker with PKCE.
  - Ryan's Google sign-in worked end to end (2026-12-26). It re-pinned to `be7fde0` for the phone-width header (`6059961`, version `66d8b2ed`).
  - Still to confirm: a new session start on edit.embankment.org. Opening `924gowc2iu` doesn't count: it predates the config-repo builds, and only a new session boots the sandbox image they build.

## Implementation Notes

- **Dependencies:** a consumer installing make-it-so from GitHub doesn't get its `devDependencies`. Everything `mkit dev` and `mkit deploy` run has to be in `dependencies`: `vite`, `@cloudflare/vite-plugin`, `@vitejs/plugin-react`, `sass`, `wrangler`, and `typescript` if anything still needs it at build time.
- **Don't write into `node_modules`:** set Vite's `outDir` and `cacheDir` under the config repo. Watch where `@cloudflare/vite-plugin` writes its deploy redirect (`.wrangler/deploy/config.json`, under Vite's root) and where wrangler keeps local state, so `mkit deploy`'s wrangler finds the build.
- **Resolve paths from the package, not the consumer:** with pnpm, `@open-athena/auth` isn't at the consumer's top-level `node_modules`. Resolve its migrations with `createRequire(import.meta.url).resolve('@open-athena/auth/package.json')` from inside make-it-so. Do the same for `runner/Dockerfile`, `migrations/` and `src/worker/index.ts`.
- **`$schema`:** the org's `wrangler.jsonc` can drop it. `node_modules/wrangler` isn't hoisted for a consumer that depends only on make-it-so.
- **Working on make-it-so and a config repo together:** point the config repo at a local checkout (`pds l make-it-so`, i.e. `link:`). `mkit deploy` should then refuse a real deploy unless that checkout is clean, and should name its commit in the message.
- **Pinning:** by full SHA, as make-it-so pins `@open-athena/auth`. npm releases (the name was free on 2026-12-05) can come later.
- **Not in scope:** the rest of slice 7's `mkit up` (AI Gateway, repos and rulesets, preview Workers), a Slack notifier, and sign-in through `login.hccs.dev`.
  - **Slack notifier:** `notify.ts` is Discord-only and optional (`notifierFor` returns null without `DISCORD_WEBHOOK_URL`). HCCS uses Slack, not Discord, so it needs one; that's a separate spec.
  - **Sign-in:** `LoginHost` already covers `login.hccs.dev`. Registering the client is the hccs-auth session's work.

## Acceptance Criteria

- From a scratch config repo outside this one, with make-it-so pinned by SHA from GitHub, `mkit dev` serves and `mkit deploy --dry-run` builds. Nothing is written under `node_modules`.
- The merge tests pass, refusal included.
- `~/c/hccs/.make-it-so` builds with `mkit deploy --dry-run`, and `deployments/hccs/` is gone.
- EPC deploys from `~/c/epc/.make-it-so` with no change to its Worker, databases, bucket, container or route. Its host (edit.embankment.org since 2026-12-25) signs in and starts a session, and `deployments/` is gone.
- README "Deploying" describes config repos and links `hudcostreets/.make-it-so` and `embankmentjc/.make-it-so` as examples. `specs/make-it-so.md`'s Operating section and slice 7 note what landed.

## Decisions (Ryan, 2026-12-23)

1. **Repos:** public `hudcostreets/mis` and `embankmentjc/mis`, created when their phase gets there, by the session that owns each. Named `<org>/.make-it-so` from 2026-12-25 (Ryan).
2. **HCCS's host:** `mis.hccs.dev` for now (`edit.hccs.dev` since 2026-12-25). Once hudcostreets.org's DNS is on Cloudflare, it can move to `dev.hudcostreets.org` or `mis.hudcostreets.org` (`edit.hudcostreets.org`, since the move to `edit.`); `routes` can hold both during the switch.
3. **Worker name:** `make-it-so`, as the default. Worker names are per account, so orgs never clash. One name everywhere keeps the README's commands and the dashboard the same for every org.
4. **EPC's move:** EPC's session does it.
