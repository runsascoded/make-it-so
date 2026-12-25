# Builds run proposal code next to deploy credentials

From the `hccs.dev` session, 2026-12-06. Status: problem statement plus the recommended fix, not scheduled. Applies to every site, EPC included.

## Context

The spec's trust rule is "nothing holding a write credential runs code the agent wrote". The sandbox and the controller follow it. The site's builds don't.

**Proposal code runs at build time.**
- HCCS's `pnpm build` runs `scripts/prerender.mjs`, which imports every page module and renders it in Node. So agent-edited `pages/*.tsx` and `components/*.tsx` execute during the build.
- Any site with prerendering, SSR, build-time data loading, or Vite/MDX plugins that evaluate content does the same.
- EPC: check what its build executes.

**Workers Builds puts an account-wide token next to that code.** Per Cloudflare's docs (`developers.cloudflare.com/workers/ci-cd/builds/configuration/`, checked 2026-12-06 and 2026-12-07), the token Workers Builds creates by default has:
- Account: Workers Scripts edit, Workers KV Storage edit, Workers R2 Storage edit, Account Settings read;
- Zone: Workers Routes edit, on all zones.

You can pick your own token instead, but "only user tokens are supported" for now, and the per-Worker scoping below needs an account-owned token. The docs don't say whether the token is visible to the build command as an environment variable. But the build and deploy commands run in the same CI container, so build-time code can change what the deploy step runs (e.g. replace `node_modules/.bin/wrangler`) even if the variable is withheld.

**Consequence:** a proposal, before anyone approves it, gets a preview build that can:
- deploy over the production Worker;
- attach routes on any of the org's zones;
- read and write its R2 and KV.

Decision 18 (a preview-only Worker with its own D1 and no third-party keys) fixes runtime data, but not this. HCCS has no database yet; the token is the exposure.

**Production builds have the same shape.** Merged code runs in the production build. The PR carries the diff and the session is linked to it, but publishers are usually not developers: they approve what the preview and the session show. Build-time behavior shows in neither, so the approval can't be relied on to catch it.

For comparison, the `.dvc` `cmd` risk in `specs/large-files.md` needs a merge and then a developer's `dvx run`. This needs neither.

### Why tokens and a second account aren't the fix

- **Tokens can now be scoped to one Worker, but that doesn't separate preview from production data.** Since 2026-09, account-owned tokens can have a "Specified Workers" scope, with roles Metadata Read-Only, Content Read-Only, Editor (update and deploy, not delete) and Admin ([Workers roles and permissions], [changelog]). An Editor token on `<site>-preview` can't deploy `<site>`. But bindings aren't checked against the token: "You do not need separate permissions on the bound resources to deploy the Worker." So a token that can deploy the preview Worker can deploy it bound to production's D1, R2 or KV. The preview's code then reads production data at runtime.
- **So runtime separation within one account rests on which bindings get deployed.** A Worker reaches D1, R2 and KV only through the bindings in its deployed config, never through an API token. The preview Worker must be deployed with only its own D1 and preview resources, and only trusted code can guarantee that. When proposal code produces the deploy config, the deploy step must check it.
- **A second Cloudflare account per org was this spec's first recommendation and is dropped.** Ryan (2026-12-06): it's the wrong abstraction, and too much to ask of every org that deploys make-it-so. It would only have been a workaround for Workers Builds running build and deploy in one container.

So the boundary is the same one the sandbox already uses: proposal code runs only where there's nothing to steal.

## Requirements

1. **Build and deploy are separate jobs, for previews and production alike, in the org's one Cloudflare account.** The build runs proposal code with no credentials. The deploy holds the token and runs no repo code.
   - **Build job:** no secrets, `permissions: {}`. Runs install and `build`, uploads `dist/` as an artifact.
   - **Deploy job:** holds an account-owned Cloudflare token (Workers Scripts edit). It downloads the artifact and runs a pinned `wrangler` from a trusted checkout, never the artifact's `node_modules`, and restores no caches.
   - **The deploy job doesn't trust the artifact's config.** The build ran proposal code, so the deploy job checks the generated Wrangler config (e.g. `dist/<worker>/wrangler.json`) against the trusted `wrangler.jsonc`: name, routes, bindings, compatibility settings. Or it regenerates the config from the trusted checkout. It refuses anything outside the expected asset and script outputs.
     - For previews, that means the name must be `<site>-preview`, with `routes: []` and the preview bindings.
     - The deployed Worker script is still proposal code, but it runs in the Workers runtime with only those bindings.
   - **The workflow definition comes from the base branch.** Use `pull_request_target` or `workflow_run`, so the deploy job's steps come from `main` even if a branch changes `.github/`. The floor already refuses `.github/`; this keeps the deploy safe even if a developer's push changes it.
   - **Where it runs:**
     - Previews: GitHub Actions on the private repo; decision 8 allows Actions there.
     - Production: GitHub Actions on the public repo.
     - Workers Builds is out for any Worker whose build executes repo code.
2. **Later, optionally: make-it-so builds previews itself.** The sandbox (no credentials) builds. The controller validates the output as above, then uploads the assets and the Worker through the API, executing nothing. That also covers session previews and removes Actions from the preview path.
3. **Per-Worker tokens for the deploy jobs.** These limit the damage if a deploy job itself goes wrong; they aren't the boundary, since bindings are unchecked.
   - Account-owned tokens, separate for preview and production deploys. Each lives in a GitHub environment restricted to its workflow.
   - Preview: Editor on `<site>-preview` only, with no Zone permissions, since it has `routes: []`.
   - Production: Editor on `<site>`. Deploy with `wrangler versions upload` + `wrangler versions deploy`, which leave routes and custom domains alone, so the token needs no Zone permissions. Routes and custom domains change by hand (`wrangler triggers deploy`) with a broader credential.
   - **Creating a Worker needs product-level Admin.** Per-Worker roles can't be granted on a Worker that doesn't exist yet. So `mkit up`, with an admin credential, creates both Workers once, then mints the per-Worker tokens.
   - **"Custom Domains do not currently support per-Worker roles"** (planned). Until they do, attaching a custom domain needs the broader credential, once, at setup or cutover.

### Agent review: a second layer, not the boundary

Ryan asked whether an agent could review the session's transcript before any proposal code runs, since editors only reach the agent through a brokered, logged chat.

It's worth having, aimed at the diff and at publishers:
- **A diff summary for the approval page:** what changes that the preview can't show. For example: code that runs at import or build time, network or filesystem access, new file kinds, `.dvc` content, unusual dependencies. That's the part publishers can't judge themselves.
- **Transcript review is moderation**, e.g. an editor trying to steer the agent outside the site's purpose. It's useful, but it's not code safety.

It can't be the boundary:
- The likelier attack isn't a malicious editor. Editors are signed-in, allowlisted members, and their sessions are logged. It's injected content: an attachment, a pasted email, a page the agent read. The transcript then shows an agent doing plausible work.
- A reviewing agent reads the same injected text and can be misled the same way.
- Its verdicts are probabilistic. Requirement 1 is deterministic and cheap.

**Decision (Ryan, 2026-12-07): every session is archived and reviewed by a standalone agent, and a technical admin supervises that review.** This answers "nobody technical is watching": the reviewer reads every proposal, and the admin reads the reviewer's flags rather than every diff.
- The reviewer runs outside the session, with no tools that write, and sees the diff, the transcript and its attachments. It reports in two parts. The diff summary goes on the approval page; transcript findings (attempts to steer the agent off-purpose, instructions found in attachments or fetched pages) go to the admin.
- It runs before a proposal can be merged. It can't run before the preview build, since previews build as the session works, so requirement 1 still guards previews.
- To keep editing self-service, the admin shouldn't have to approve every merge. Proposed, not decided: a clean review of a content-only diff lets a publisher merge; a flag, or any other kind of change, needs the admin.

## Implementation Notes

- **Working references in the same shape:**
  - HCCS's site (`hudcostreets/www`, `.github/workflows/`), since 2026-12-08: requirement 1 for both Workers, plus `scripts/check-deploy.mjs` and its tests. Details below.
  - HCCS's earlier `org-preview` workflow (`~/c/hccs/hccs.dev` at `4686cc6`, since removed), for Pages:
    - `pull_request_target` gate, then a credential-free build job;
    - a deploy job in GitHub environment `org-preview`, holding an account-owned token (Pages Edit only);
    - before uploading, it checks the PR head SHA is unchanged and validates the static artifact.
  - `use-prms` PR previews (`runsascoded/use-prms#1`):
    - a credential-free build job;
    - the deploy runs from trusted `main` to a per-PR Worker, which is deleted when the PR closes.
- **EPC is the reference site.** Its preview builds are currently preview versions of the production Worker, built by Workers Builds. Requirement 1 moves both its preview and production deploys to split jobs. Confirm with the EPC session what its build executes.
- **HCCS** (`~/c/hccs/www`) implements requirement 1 (2026-12-08). What it found:
  - The config check resolves the trusted `wrangler.jsonc` with Wrangler's own `unstable_readConfig({ config, env })`, so environment inheritance follows Wrangler's rules. It compares name, `main`, routes, assets, compatibility settings, observability, `preview_urls` and vars. It ignores a fixed list of build-metadata keys (`configPath`, `userConfigPath`, `topLevelName`, `definedEnvironments`, `targetEnvironment`, `dev`, …), and requires every other key to be empty. So a binding type added in a later Wrangler is refused until someone allows it.
  - Deploy jobs also replace the build's `_headers` and `_redirects` with the trusted checkout's, since build-time code can write them.
  - A preview deploy validates against `main`'s `wrangler.jsonc`, so a branch that changes it gets no preview until merged.
  - GitHub Free has no environments for private repos. On `www-dev` the preview token is a repository secret, readable by any workflow on any branch; only developers can add workflows, since the floor refuses `.github/`. GitHub's nonprofit offer (free Team plan) would allow environments restricted to `main`.
  - Both repos carry all three workflows, so each job checks `github.repository`.
- Record the check of Cloudflare's docs when this is implemented. Two changes would matter:
  - If Workers Builds accepts account-owned (scopable) tokens, it still isn't enough while bindings are unchecked.
  - If Cloudflare starts checking bindings against the token, a per-Worker token alone would separate previews, and Workers Builds could do preview builds.

## Acceptance Criteria

- Take a test proposal whose page module, at import time, tries to read `CLOUDFLARE_API_TOKEN` and to rewrite `node_modules/.bin/wrangler`.
  - Its preview build finds no token.
  - The rewrite has no effect on the preview deploy.
  - Once merged, it deploys production through the split workflow, again without the rewrite taking effect.
- The deploy jobs refuse an artifact whose generated Wrangler config adds a route, changes the Worker name, or adds a binding.
- Everything runs in the org's one Cloudflare account.
- `specs/make-it-so.md`'s Trust section states the rule for builds and links here. Its Previews section stops prescribing Workers Builds for `<site>-preview`.

[Workers roles and permissions]: https://developers.cloudflare.com/workers/authorization/workers/
[changelog]: https://developers.cloudflare.com/changelog/post/2026-09-15-granular-worker-permissions/
