# make-it-so: agent-editable sites, self-hosted per org

Status: design, 2026-12-05, revised the same day after Ryan's review, his follow-up decisions, a review of Loom, the EPC session's runner research, and its answers on GitHub accounts, mirroring and hostnames. Slice 1 is built and tested locally (see First slices); nothing is deployed. The repo is `runsascoded/make-it-so`, public since 2026-12-23 (`make-it-so` on npm was free on 2026-12-05). "mis" is the short name, and the CLI's alias.

Sources:

- `~/c/epc/www/specs/agent-intake.md`: EPC's prototype (core, email adapter, GitHub dispatch, three-job workflow, path allowlist; built and tested, never run end to end). Parts are stale since EPC moved to a Cloudflare Worker and Cloudflare DNS on 2026-11-25.
- `~/c/hccs/hccs.dev/specs/shared-site-editing.md` (2026-10-20): market survey and the "one small controller, kept apart from the sites it edits" direction.
- `~/c/oa/prvw/specs/prvw.md` (2026-11-18, untracked, nothing built): the PR-preview toolkit survey and proposal.
- `@open-athena/auth` (`~/c/oa/auth`), used as a dependency.
- Loom (`~/c/marin-community/loom`, `u/main` at `73761c1`; live at loom.oa.dev) and Marina's `AgentPanel` (`~/c/oa/marin/infra/marina/web/`): see Prior art: Loom.
- transcripts (`~/c/oa/transcripts`): session storage on D1 behind `@open-athena/auth`, redaction, share links, drafts.

## Goal

The cheapest, most self-hosted way for a small organization's people to change its website by talking to an agent on the site itself: they point at what to change and describe it, see the result on a preview within seconds, iterate privately, and a designated person publishes it. It runs entirely on the org's own accounts, with the marginal cost of an edit being roughly its model tokens.

Editors need no GitHub account, and the ones who have one can keep working on GitHub. The site stays an ordinary repo with ordinary hosting; make-it-so is the editing, review and publishing layer, plus the tooling to deploy and operate it.

Initial orgs: EPC (embankment.org), HCCS, 380NWK (HOA), probably BikeJC and Streetspace NJ.

### Market check (2026-12-05)

A dated snapshot. The maintained list, with a feature table, is [`docs/similar.md`](../docs/similar.md) (since 2027-01-02).

Nothing combines editors without GitHub accounts, an existing custom codebase, and self-hosting on the org's own accounts. The short pitch: an open, self-hostable, serverless Builder.io Fusion.

- **Builder.io Fusion** comes closest: existing repos, visual and prompt edits, PRs, path scoping, roles. Hosted, about $24–50 per user per month.
- **Netlify Agent Runners**: needs Netlify hosting and a Netlify seat per proposer.
- **Onlook**: open source, but Next.js + Tailwind only.
- **Cloudflare VibeSDK**: open source and deploys to your own Cloudflare account, but generates new apps; it doesn't review edits to an existing site. Pieces may be reusable.
- **Claude Design** (an artifact type in Claude since 2026-12-01): chat beside a canvas, shared editors. Hosted on claude.ai, with no repo, PRs or publishing to the org's domain.
- **Claude in Chrome** isn't a base either: each user needs their own Claude subscription, it acts on the rendered page rather than the code, and it has no review step or shared log.
- Bolt, Lovable and v0 are their own editors with per-seat pricing; CloudCannon is a paid Git CMS; self-hosted agent-to-PR tools (ProPR) assume GitHub users.
- Cloudflare has the pieces (Sandbox, Worker Previews, VibeSDK) but no product.

## Decisions (Ryan, 2026-12-05)

1. **Repo** `runsascoded/make-it-so` (public, created 2026-12-23).
2. **Per-org deployment, no shared infrastructure.** Each org has its own Cloudflare account (Workers Paid, $5/month, is assumed), Resend account, Anthropic organization, and sign-in. Nothing assumes global state shared across orgs.
3. **Deployed and operated, from a pinned release.** An org's config repo pins a make-it-so release, the way apps pin `@open-athena/auth`. `mkit init` scaffolds it, `mkit up` reconciles its infrastructure, and upgrading is bumping the pin and re-running `mkit up` (see Operating). make-it-so uses `@open-athena/auth` and `prvw` the same way: as a user, not a fork. Gaps found in either go upstream as specs in those repos.
4. **A private working repo; the public repo gets what goes live.** Each site's working repo is private (`<org>/www-dev`), so iteration, discarded ideas and draft copy stay private. The public repo receives `main` exactly, with intermediate commits and request text already gone because `main` only takes clean squash merges, and production deploys from it (see Publishing). Some sites stay private entirely.
5. **Proposals sync both ways with PRs.** Each proposal is backed by a PR in the private repo. Agent changes are pushed to it; a developer's commits and comments on it show up in the proposal.
6. **Setup is IaC plus agent skills.** Scripts and APIs where they exist; Claude Code skills that drive the browser for console-only steps.
7. **make-it-so owns {user}×{agent} access.** Per-user metering, rate limits and budgets, enforced before each model call, with its own usage view. A core value-add, not something to approximate with per-user API keys (see Model access).
8. **Agents run in the org's Cloudflare account** (Ryan: "Cloudflare Sandbox"; the mechanism is a Containers container per session, see Runner). Session transcripts never go into GitHub Actions logs; Actions is used, if at all, only on private repos.
9. **The primary UX is a chat on the live site**, for signed-in editors, with an element picker and a live preview: the site's dev server in the sandbox, hot-reloading as the agent edits. The live preview is in v0 (see Editing).
10. **Sessions are first-class**: every session is logged and browsable, linked to its PRs, commits and previews, and private until published.
11. **The agent builds and runs the site's tests** in the sandbox before proposing. (The EPC session's recommendation; Ryan was undecided.)
12. **Direct text edits** are specced as a later slice; v0 is the element picker plus telling the agent the text.
13. **`prvw` lives in Open-Athena.**
14. **Model keys.** v0 uses API keys from Ryan's Anthropic Console org, one workspace per org. Once there is real use, each org gets its own Console organization on API billing only (no subscription).
15. **GitHub stays a good place to work.** make-it-so must not recreate a worse GitHub user layer, with one bot posting for everyone. Commits are authored by the requesting member, with the agent as co-author; members can link GitHub accounts; the PR carries a tidy summary, not the chat (see GitHub). (Ryan's concern and commit-author idea; the details are the EPC session's.)
16. **Sign-in: the org's login host if it has one, else a bundled one** on `login.<org-domain>` (see Identity). (Ryan asked whether orgs would differ this way; this is the EPC session's answer.)
17. **Loom: copy what fits rather than reinvent it** (see Prior art: Loom).
18. **Production deploys from the public repo** (Ryan chose option B for EPC, 2026-12-05; make-it-so's default for sites with a public repo). The public repo is then literally the source of the live site, and make-it-so's reference deployment. The private repo gets a second, preview-only Worker, `<site>-preview` (see Previews); the production Worker's branch builds are off. Sites without a public repo deploy production from the private one.

## Shape

```
editor signs in (oa/auth) on the live site → opens the chat, picks elements, describes the change (+ attachments)
  → session (Durable Object): streams events to viewers; logged to D1/R2
  → sandbox: checkout of the proposal branch, the agent, the site's dev server (hot-reloading preview), build + tests
  → controller: judges the agent's patch against the site's allowlist, commits it to the proposal's PR (authored by the editor)
  → the site's own branch build gives a durable preview URL, gated by sign-in
  → others review the preview and the session; follow-ups continue it, or start another session on the same PR
  → a publisher approves a specific head SHA (a check run the `main` ruleset requires) → squash merge into the private `main`
  → push `main` (same commits) to the public repo, whose build deploys production
```

**One deployment per org, serving that org's sites.** A deployment is a small config repo holding `make-it-so.jsonc` and `wrangler.jsonc`, pinning the make-it-so version. Per site: private and public repos (or no public one), base branch, editable-path allowlist, dev/build/test commands, preview method, system prompt, per-user limits. Who edits and publishes each site is the allowlist's job, not the config's (see Identity). One org's people sign in once for all of its sites.

**The controller is a separate Worker from the site**, deployed from the make-it-so package, never from a repo an agent can edit. Otherwise an agent could change the code that authorizes its own changes. Same Cloudflare account as the site, different Worker. In orgs without a login host, it also serves the org's sign-in (see Identity).

### Editing

- **Chat on the live site.** Signed-in editors see a chat panel on the site. It talks to the session's Durable Object, which streams events (agent messages, tool calls, file changes, build and test results) to everyone viewing the session. Marina's `AgentPanel` is the starting point (see Prior art: Loom).
- **Live preview (v0).** The sandbox runs the site's dev server on the session's working tree, so the preview hot-reloads within seconds of an edit. It is served through the controller, behind sign-in.
- **Element picker.** Clicking an element on the page (live site or preview) sends its text, selector and, where the build can provide one, source location into the chat, as bounded page context marked as untrusted data.
- **Files and images in the composer** (Ryan, 2026-12-05): drag and drop, paste (screenshots, copied images and files), and the OS file picker with multiple selection. Images go inline, where the cursor was: Claude Code's terminal UI inserts an `[Image #1]` placeholder at the cursor, while claude.ai's web and mobile apps attach images beside the message rather than at a position in its text. Position matters here ("put this photo here, and this one under it").
  - v0: a plain text box with placeholders at the cursor and a thumbnail strip; the message is stored and sent as interleaved text and image blocks, which the Messages API accepts in one user turn, and the chat shows the images in place. A rich editor that renders images inside the text box is a later option if placeholders feel clunky.
  - Images and files are attachments (see Proposals and PRs): R2, caps on count, size and type, checked server-side. Images the site will use (a new photo for a page) reach the agent both as image input and as files in the workspace, so it can place them in `public/images/`.
  - **Built first, simpler** (2026-12-08, for EPC's demo): JPEG, PNG, WebP, GIF and PDF uploads (`POST /api/sites/<site>/uploads`, the file as the body, its type checked against its leading bytes), up to 25 MB each, 6 to a message, 60 a day per member and site. Files are in R2 (`UPLOADS`, at `<site>/<id>`; 2026-12-13, `src/worker/files.ts`), their records in D1 (`uploads`); uploads from before then (up to 1.9 MB, when D1 held the files) are still served from D1. The UI uploads on pick, paste or drop, and converts what the browser can read but uploads can't take (HEIC) to a JPEG first, as it does a photo over the cap. A message attaches uploads by id, once each, its uploader's own. The runner streams a turn's attachments from R2 into `~/uploads/turn-<n>/`, outside the checkout, and the agent's message lists their paths, followed by the images: as they are up to 1 MB, otherwise a JPEG ImageMagick shrinks to a 1568-pixel long edge (Claude's own limit), so a conversation of large photos stays small. The chat shows thumbnails, served to the uploader and whoever may see the session. Attachments sit beside the message, not at positions in its text; inline placement and archives are still to come. The sandbox image now has ImageMagick, which EPC's conventions use to size photos.
- **A system prompt per site**, with guardrails: what the agent may change, tone, when to hand off to a developer. It is a Loom-style restricted profile. The prompt guides; the hard limits (allowlist, no write credentials, approval to publish) are enforced outside the model.
- **Direct text edits (later slice).** Edit a text element in place and get a commit without an agent run. Needs a mapping from rendered text back to source; until then the picker plus "change this to …" covers it.

### Sessions

A session is the record of who asked for what, and what the agent did about it.

- Stored per org: an index in D1, the chat journal in the session's Durable Object (and D1/R2 for history), attachments in R2.
- Linked to its proposal: the PR, commits and preview deploys. A proposal can have several sessions (iterations, different editors).
- A private draft until published, like transcripts.oa.dev drafts: visible to the editor who started it and the site's publishers. Publishing makes it visible within the org, or publicly.
- **Open transcripts, per site** (Ryan's idea: "open source = open transcripts", since the session is closer to the real source than the diff; the EPC session's framing, undecided): sessions have transcripts.oa.dev's visibility levels (private, org, public), with secrets redacted before publishing, and a public commit links to the session that produced it once that session is public. Each site sets the default: for EPC, the requester's choice, defaulting to private, since a chat is their own words and often internal; for OA, public.
- Browsable: sessions per site and per person; each proposal page lists its sessions.
- Lifecycle, journal, history and review contracts follow Loom's (see Prior art: Loom).

### Runner

Everything runs in the org's Cloudflare account and scales to zero. The EPC session researched this on 2026-12-05 (sources below):

- **One Durable Object per session**, built on the Agents SDK. It holds the widget's WebSocket (hibernating when idle) and the chat journal in its SQLite.
- **One container per session**, started from that Durable Object via `ctx.container` (`standard-2`). The image has node, pnpm, git and the agent harness. Use `ctx.container`, not the legacy `Container` / `Sandbox` classes (Sandbox SDK 0.x, `exposePort`), which only get updates through 2026-12-31.
- **Keepalive.** A process inside the container doesn't keep it alive; Durable Object activity or alarms do, with an inactivity timeout of up to 6 hours. Idle sessions stop and resume from the branch and the journal (Loom's suspend/wake).
- **Snapshots.** After `pnpm install`, snapshot the workspace, keyed on the lockfile hash, so later sessions skip the install. Snapshots are root filesystem only, expire after 30 days, max 20 GB, free during the beta.
- A checkout of the proposal branch (or of `main` at a pinned SHA, for a new proposal), read-only.
- **The harness is pluggable.** v0 is Claude Code (Claude only; works through AI Gateway via `ANTHROPIC_BASE_URL`). OpenCode (MIT, model-agnostic) is the route to other and cheaper models; the Agents SDK has an `OpenCodeHarness` that runs its loop in the Durable Object, with its shell and file tools wired to the container. ACP (as Loom uses) is the other candidate interface between session and harness. Either way the session's journal is built from the harness's events.
- Agent configuration (system prompt, tool permissions) comes from the site's make-it-so profile and the base branch's trusted checkout, never from the proposal branch.
- The site's dev server for the live preview, and its build and tests, run before a patch is proposed.
- **Nothing worth stealing.** The agent has a shell, so assume anything in the container can leak: no GitHub credential, no production secrets, no model key. Both stay in the Worker's `Outbound` egress entrypoint, which injects them on the container's outbound requests (to AI Gateway, and read-only Git), and is where per-user limits are enforced. Cloudflare's "Build a coding agent runner" tutorial does this with Claude Code via AI Gateway, though without event streaming.
- Output is a patch; the controller judges and commits it.
- Cost: Workers Paid includes 25 GiB-hours of memory, 375 vCPU-minutes and 200 GB-hours of disk a month; about 20 session-hours a month adds roughly $1–2. Tokens dominate.

Not taken:

- **GitHub Actions.** Logs on public repos are public. On private repos it works, but each run costs minutes, takes 30–60s to start, and keeps no session between turns, which a chat needs. EPC's three-job workflow stays as a reference.
- **Claude Managed Agents**, the managed fallback if self-hosting the runner proves too costly to operate: $0.08 per running session-hour plus tokens, Claude only, transcripts stored at Anthropic (zero data retention doesn't cover them), and no documented inbound ports, so no live preview. An alpha `cloudflare/claude-managed-agents` template runs its tools in your own container.
- **E2B, Daytona, Modal, Vercel Sandbox**: hosted sandboxes; the agent loop would still be ours, and they're outside the org's Cloudflare account. Modal's CPU-only sandboxes would cost about $5 for 20 hours a month, inside its free credit (EPC session); it's the fallback if Cloudflare's containers disappoint.
- **Together AI** is the nearest thing to one vendor for both halves: Together Code Sandbox (CodeSandbox's microVMs, which Together bought in December 2024, with a preview URL per open port, `{id}-{port}.csb.app`) plus inference for many open-weight models. The agent loop would still be ours (OpenCode, since Together serves open-weight models rather than Claude), and it's another account outside the org's Cloudflare. Worth a look if cheaper open models become the default. No hosted agent loop found there (checked 2026-12-05).
- **VibeSDK**: not reusable beyond its wildcard-preview setup.

Sources: [Containers pricing], [Sandbox lifetime], [Sandbox previews], [coding agent runner], [coding agents], [OpenCode harness], [faster agent sandboxes], [Managed Agents environments], [Claude Code LLM gateway].

### Hostnames

Proposed by the EPC session and confirmed by Ryan (2026-12-05):

- **`dev.<org-domain>` is the editors' entry point**: the site plus sign-in and the chat widget, pairing with the `www-dev` repo. The apex and `www` stay the plain public site. (EPC's `dev.embankment.org` is an alias for production until then.)
- **Not staging**: no promote step between merge and live; for orgs like EPC, merged means live.
- **Previews stay on the separate preview domain** (below), not `*.dev.<org-domain>`: Universal SSL covers one subdomain level, so two levels would need the paid Advanced Certificate Manager.

### Previews

- **Session previews**: the container's dev server, live while the session is, at `<session>.<preview-domain>`. Each org gets a cheap separate preview domain: path-based `workers.dev/previews/<name>/` breaks absolute URLs, per-session hostnames need a wildcard route on a zone, Universal SSL covers only one subdomain level, and a separate domain keeps preview code away from the production domain's cookies. Previews sign in through an `@open-athena/auth` preview client, whose one-label wildcard callback fits exactly. A session ends by pushing its branch, which the site's build turns into the durable proposal preview.
- **Proposal previews**: the site's own branch build of the PR, durable, by the private repo's preview-only Worker (decision 18), whose preview bindings hold no production data or third-party keys. Agent-authored PRs on a private repo don't need `prvw`'s untrusted-PR gate (`pull_request_target`, `/preview <sha>` approvals), because the PR author is the pipeline itself.
  - **The preview Worker** (EPC session, 2026-12-05; EPC is the reference): `<site>-preview`, whose Workers Builds builds every branch of the private repo with `wrangler deploy --env preview` / `wrangler versions upload --env preview`. The site's `wrangler.jsonc` gets an `env.preview` with:
    - `routes: []`, which is required: `routes` is inherited, so without it a preview deploy would claim production's custom domains;
    - its own D1;
    - no production secrets, plus site-specific switches (EPC: `SIGNUP_CC = "off"`, so preview signups are recorded but never sent to Constant Contact).
  - Cloudflare's Worker Previews (`wrangler preview`, Wrangler ≥ 4.135, 2026-09; the "Previews Base" settings) could isolate previews within one Worker, but Workers Builds connects one repo per Worker, so the private/public split needs two Workers anyway.
  - Pages projects: branch `pr-N` hosts.

What make-it-so takes from `prvw` and `@open-athena/auth`:

- **Sign-in on proposal previews.** The site's server code (which the allowlist keeps agents out of) checks an `@open-athena/auth` session. Previews sign in through the org's broker as preview clients (`preview: true`, one-label wildcard callback, consent page showing the PR via `previewSource`).
- **Gap: Worker preview hosts.** Preview-client callbacks are `https://*.<suffix>/…` with one wildcard label, designed for `pr-N.<project>.pages.dev`. Worker preview URLs sit under the account-wide `<account>.workers.dev`, so one wildcard would admit every Worker in the account. Needs either a per-Worker pattern in `@open-athena/auth` (e.g. `*-<worker>.<account>.workers.dev`) or a dedicated preview hostname. This is the one upstream ask to `oa/auth` so far.
- **Host detection, retire, receipts.** `prvw`'s `isPreviewHost`, ownership-checked retire and PR comment/receipt code, if `prvw` is built; otherwise their equivalents live here until it is.

### Proposals and PRs

- PR = code state; D1 = proposal metadata, sessions, attachments, approvals. The proposal page shows the PR's commits and comments (webhooks), and a developer's pushes are in the branch the next session checks out.
- An approval is bound to a head SHA: make-it-so records who approved it and posts a check run on that SHA, which the `main` ruleset requires. A new commit has no check, so it voids the approval.
- Attachments: R2, keyed by session, with size and type caps. The sandbox fetches them into a workspace directory excluded from the patch, unpacks archives with path-traversal guards, and never executes them.
- Events: append-only `proposal_events`, the answer to "who asked for this and when".

### GitHub

GitHub stays a first-class place to work for the people who use it.

- **One GitHub App per deployment**, named for the org, with its logo, posting as `<app-slug>[bot]`. No GitHub account per member: GitHub's terms allow one free account per person or legal entity, plus one machine account used only for automation, so org-run accounts like "Maureen (make-it-so)" aren't allowed, and GitHub accounts can't be merged later. GitHub's product for org-provisioned per-person accounts is Enterprise Managed Users, which needs Enterprise Cloud; out of scope. (Ryan asked; the EPC session's research, from GitHub's Terms of Service and "Types of GitHub accounts".)
- **Commits**: the author is the requesting member, the committer is the GitHub App, and an agent `Co-Authored-By` trailer credits the model. Members without GitHub accounts appear under their name with a pseudonymous address, so GitHub shows no avatar; make-it-so's UI shows theirs.
- **Commit addresses**: a member's GitHub noreply address if they've linked a GitHub account (so GitHub shows their avatar and profile), otherwise an org-scoped pseudonymous address on a domain that receives no mail. Their real email only if they opt in, asked once at first sign-in. The same rule applies in the private repo, so a member's address doesn't change when credit reaches the public repo. (Ryan asked why not always use the email make-it-so knows. The EPC session's answer: with `main` mirrored publicly, every author email ends up harvestable in the public history, and most members use personal addresses; an org's own addresses, like @embankment.org once EPC is on Google Workspace, would be a fine default. Ryan: "it comes back to what the point is of the repo being public"; see Publishing.)
- **Speaking for people without GitHub accounts**: the App says whom it acts for ("on behalf of Maureen"), as Linear's and Jira's GitHub integrations do. Loom's `loom-oa-dev[bot]` is an App too, but it speaks for itself, and the people who trigger it already have GitHub accounts.
- **Linking a GitHub account** goes through the GitHub App's own user authorization (Loom's "one registration, not two"), not a separate OAuth app. The App then acts on the member's behalf with a user access token, so GitHub shows their avatar with the App's badge. Linked members are @-mentioned and get review requests, and their PR comments sync back into the proposal, so they can work on the PR directly.
- **The PR stays tidy**:
  - an agent-written description, attributed to the requester and kept current (Loom's session doc)
  - one status comment the App edits in place (Loom's status card)
  - recorded approvals: who approved which SHA
  - links to the sessions
- The chat stays in make-it-so; it is not mirrored into PR comments.

### Publishing

The private repo is where work happens; the public repo mirrors `main`, and production deploys from it (decision 18). This answers Ryan's "stripped of intermediate commits, messages reworked" at merge time rather than at publish time. (The EPC session's design of 2026-12-05, which replaced a one-commit-per-deploy rewrite; Ryan confirmed it by choosing option B.)

- `main` only advances by squash merges (ruleset: PRs required, squash only), each with a message make-it-so writes at merge time: the proposal's title and summary, its author, and `Co-Authored-By` trailers for the agent and for other members who worked on it, by the address rule above. Never request text.
- **Going live is a push.** After the merge, make-it-so pushes the private `main` to the public repo: the same commits and SHAs, fast-forward only. The public repo's production build deploys it, so a public SHA is the deployed SHA.
- A commit is public before its deploy finishes. If the build fails, the fix is another proposal; nothing is retracted, since a public push can't be undone. So the merge-message rules are tested, and the push refuses anything but a fast-forward.
- **Consequence: everything on `main` is public.** Material that must stay private (internal specs, notes) can't live on `main`; it stays on branches, in PRs, or in another repo. The per-site publish exclusions the earlier design had are gone. For EPC this changes nothing: today's `main` is already the public `www`, and `vols/` and signup CSVs aren't tracked.
- Never proposal branches.
- Existing public repos (EPC's `embankmentjc/www`) keep their history: the private repo starts as a copy of it, so the SHAs already match and the public history continues unbroken. Until slice 6, the EPC session merges in `www-dev` and pushes `main` to `www` itself.
- PRs opened on the public repo are imported into the private repo as proposals, crediting their authors; the public PR is closed with a link once the change is published.

Why keep a public repo at all, if the sessions are the real source (Ryan asked, 2026-12-05): as make-it-so's reference deployment, which its docs can point at; for continuity, since anyone can rebuild the site from it; and for transparency. Nobody needs to read it for those to hold, and it costs nothing once automated. Ryan agreed on all three, and wants it as close to the primary source of the live site as possible, hence decision 18.

## Trust

Carried over from EPC's prototype, which the HCCS survey reviewed, and adjusted for an agent with a shell:

- `main` requires a PR (repository ruleset, squash merges only) and make-it-so's approval check; only a publisher can approve.
- Because a push to the public repo's `main` deploys production (decision 18), that branch accepts pushes only from the GitHub App: a ruleset that blocks updates for everyone, with the App as the only bypass actor. Otherwise anyone with write access there could deploy without an approval.
- Nothing holding a write credential runs code the agent wrote. The sandbox returns a patch; the controller applies it to the index only and judges it against the site's allowlist from a trusted checkout of `main` (`check-paths.mjs`, with exact tests).
- The agent may run anything inside its sandbox (build, tests, dev server), and the sandbox holds nothing worth stealing (see Runner).
- The patch is the boundary. Default allowlist (EPC's): page/component sources, styles, images and PDFs; never server code, build config, workflows, package manifests, routes, `_headers`/`_redirects`, SVG or HTML under `public/`, agent configuration, symlinks or executables. A broader request goes to a developer.
- Previews carry no production secrets and require sign-in. Today EPC's branch builds are preview versions of the production Worker, sharing its database and Constant Contact credentials. The private repo's preview-only Worker (decision 18) ends that: its preview bindings get their own small database and no third-party keys.
- Chat text, page context and attachments are data: they reach the agent as conversation and files, marked as untrusted, never interpolated into a shell command or the system prompt.
- The GitHub credential is a GitHub App installed on the org's repos, with Contents and Pull requests write (and Checks write, for approvals) on the configured repos only. Only the controller holds it.

## Identity

`@open-athena/auth`, in one of two modes:

- **The org has a login host** (OA has `login.oa.dev`): make-it-so registers its controller and each site's previews as clients of it (`oa-client.mjs`, client management API) and runs no login service of its own.
- **It doesn't** (EPC, HCCS, the HOA, BikeJC and SPNJ to start): the controller mounts `@open-athena/auth` as a library, with `authRoutes` for sign-in and `oidcProviderRoutes` for the broker, each with its own D1. It is served on `login.<org-domain>`, so the org's later apps can use it as their login too. Co-locating needs no upstream change.

Either way:

- **Email codes are the default.** Board members use Gmail, Yahoo, employer and other addresses; email codes need no OAuth client at all. Resend, provisioned by `@open-athena/auth`'s script (fully scriptable; needs the zone on Cloudflare, which EPC now is).
- **An emailed sign-in can be revoked on its own** ([`specs/done/auth-email-signin-revocation.md`](done/auth-email-signin-revocation.md)): the session a link or code mints names its sign-in, so an admin can end one session (`POST /api/auth/signins/<id>/revoke`, the id from the access log's `signin` row) without touching the member's others, and signing out ends a copied cookie too. Links survive corporate mail scanners: a known scanner is logged as a `preview` and never signs in, and a link opened in another browser asks for a tap first.
- **Google sign-in is optional**: one Google OAuth client per org, for the broker. Google has no API for creating these (`oa/auth` `specs/done/oauth-client-iac.md`), so it's a console click-set a setup skill drives. Apps and previews behind the broker then register as broker clients programmatically, with no further Google clients.
- `login.oa.dev` admits only `openathena.ai`, so it's the login host only for OA's own sites.
- Scopes per site: `<site>:propose` (editor) and `<site>:approve` (publisher, which implies editor), plus `admin` (manages the allowlist, publishes on every site), on `allowed_emails` rows through `allowlistPolicy`. Config `admins` get every scope, so they can add the first members. The gate re-reads scopes on every request, so removing someone takes effect at once. The allowlist is edited on make-it-so's own Members page, which checks scopes against the configured sites, rather than `<AllowlistPanel>`, which grants one fixed scope set.
- Emailed approve links follow `@open-athena/auth`'s decision-link design (signed verb + id, confirm page on GET, commit on POST).

## Model access and cost

make-it-so meters and limits model use per user, because Anthropic's controls are per workspace. It does so with Cloudflare AI Gateway in each org's account plus its own rate limits, rather than homegrown metering alone (EPC session research, 2026-12-05).

- **What Anthropic offers:**
  - The Console and the Usage & Cost API break usage down by key (`group_by[]=api_key_id`) and by workspace.
  - Rate and spend limits are per workspace, not per key. Workspace rate limits can be set by API (`POST …/workspaces/{id}/rate_limits/{id}`, applied in about an hour); spend limits by API are Claude Enterprise only.
  - Keys can only be created in the Console.
- **AI Gateway, per org.** Model calls leave the container through the Worker's `Outbound` entrypoint to the org's gateway, with `cf-aig-metadata` set to the signed-in member's id.
  - Gateway Policies give per-user dollar caps (hourly to monthly), keyed `user:{metadata.user_id}`, settable by API, up to 100 per gateway; per-user usage via `GET …/policies/{id}/usage`, and logs filter by metadata.
  - The core gateway is free. The provider key is stored in it (BYOK), or the org pays through Cloudflare Unified Billing (5% on credits). It covers multiple providers, which is the route to other models.
- **What make-it-so still enforces.** Policies cap only dollars, take up to 15 minutes to propagate and fail open, and the gateway's own rate limits are gateway-wide. So make-it-so keeps a Workers Rate Limiting binding keyed on the member, plus a Durable Object or D1 counter for daily tokens or turns, and records each run's usage against member, session and site for its own usage view (Loom's per-session cost and context meter is the model for the per-session part).
- **Alternative: OpenRouter**, with a key per member created by API (`limit` plus `limit_reset`), 5.5% card fee. **Avoid**: LiteLLM (needs a server and Postgres; compromised twice in 2026), Portkey (governance features are paid; now Palo Alto Networks), Helicone (maintenance mode since Mintlify bought it).
- **Per-user Anthropic keys are optional**, only for per-user graphs in the Console; nothing depends on them.
- Per org: an Anthropic Console organization on API billing (or Unified Billing), one workspace per deployment, with workspace limits as a backstop.

Sources: [AI Gateway policies], [custom metadata], [AI Gateway rate limiting], [Unified Billing], [Workers rate limiting], [OpenRouter provisioning keys], [Rate Limits API], [Spend limits API], [Admin API].
- Never a Claude subscription token: subscriptions are per-person; other people's runs go on API billing.
- Fixed costs per org: Workers Paid ($5/month) and a cheap preview domain. Containers time beyond Workers Paid's allowance is about $1–2 per 20 session-hours. Everything else (Workers, Durable Objects, D1, R2, AI Gateway, Resend's free tier, GitHub's free plan) fits free tiers; model tokens scale with edits.

## Operating

make-it-so is deployed and operated, not just installed. The org's config repo pins a release.

- Landed (2026-12-23, `specs/config-repos.md` Phase 1): the `mkit` CLI's `dev`, `deploy` and `wr`, run from a config repo (`make-it-so.jsonc`, the org's part of `wrangler.jsonc`, make-it-so pinned by commit). `mkit` merges make-it-so's part of the Worker config into a generated file and refuses org keys it owns. `init` and `up` are still to come.
- `mkit init`: scaffold the config repo (`make-it-so.jsonc`, `wrangler.jsonc`), prompting for the org's sites.
- `mkit up`: reconcile infrastructure to the config, idempotently, with a dry run first. Re-run whenever the config or the pinned version changes. (Loom reconciles a declarative deployment manifest the same way.)
- Upgrade: bump the pin, then `mkit up`.
- Console-only steps are skill-guided pauses. `init` and `up` stop at them; a Claude Code skill drives the console in the right browser profile up to the final irreversible click (the `/tee` pattern) and reads back non-secret outputs; `up` resumes once the step's output exists. Secrets go straight from the console into `wrangler secret put`, never through chat.

| Step | How |
|---|---|
| Cloudflare: Worker, Durable Objects, D1, R2, container image, rate limit bindings, migrations, secrets | `wrangler`, from `mkit up` |
| AI Gateway, its provider key (BYOK) and per-member Policies | Cloudflare API, from `mkit up` (and on allowlist changes) |
| Preview domain: registration, zone, wildcard route | registration in the console (skill); zone and route by API |
| Cloudflare API token (bootstrap) | console; skill tees it up for the user to click Create |
| GitHub App | the App Manifest flow (one confirm click; Loom's `loom setup github-app` is the reference), then install on the org's repos |
| Private and public repos, `main` ruleset (PR, squash only, approval check) | `gh` API, from `mkit up` |
| Builds: production from the public repo (branch builds off); `<site>-preview` from every branch of the private repo, with `env.preview` and its own D1 | `wrangler` for the preview Worker and D1; connecting a repo to Workers Builds, and Cloudflare's GitHub app's repo access, are console steps (skill) |
| Sending domain + DNS | Cloudflare Email Service: `wrangler email sending enable` (or Resend, with `@open-athena/auth`'s provisioning script) |
| Google OAuth client (optional) | console click-set; skill drives it, user clicks Create |
| Login host clients, or the bundled broker and its clients | `@open-athena/auth` provider + `oa-client.mjs` |
| Anthropic Console org, workspace, key, workspace rate limits | console; skill tees it up; spend limit via Admin API |
| Allowlist: first publishers and editors | `mkit` CLI or `<AllowlistPanel>` |

## Prior art: Loom

Loom (`marin-community/loom`) is OA's session orchestrator for coding agents, live at loom.oa.dev. It's one Rust binary: a REST + SSE server, a Vue dashboard, a CLI and MCP adapters. It keeps its state in sqlite, runs agents in git worktrees under detached per-session supervisors on its host, and drives them over ACP. loom.oa.dev runs as Docker Compose on a GCE VM (Pulumi stack in `~/c/oa/marin/infra/loom/`), signing people in with GitHub OAuth, a password, or GitHub org membership. Reviewed 2026-12-05: the README, `docs/` (architecture, session lifecycle, session history, artifacts, restricted sessions, MCP profiles, GitHub trigger, UI, configuration), Marina's `AgentPanel` and `loomAgent.ts`, and the live dashboard.

**Adopt (use as is):**

- **ACP** as the agent protocol, so the agent is swappable (Claude Code, Codex, Gemini via Antigravity) and its event stream is a standard one.
- **Loom itself only where an org already runs it.** For OA's own sites, a Loom runner could stand in for the container runner through the same API Marina's panel uses (launch, prompt, stream, interrupt). Keep the runner interface narrow enough for that adapter, but not in v0.

**Copy (contracts and designs; code where the license allows):**

- **The embedded panel** (`marin/infra/marina/web/AgentPanel.vue`, `loomAgent.ts`; Apache-2.0):
  - It calls the agent service cross-origin with credentialed CORS. Only the session operations allow it (identity, launch, state, chat snapshot and stream, prompt, interrupt, permission answers), and only from an exact-origin allowlist (`browser.allowed_origins`).
  - The page-context envelope: sorted JSON capped at 16 KiB, marked as untrusted page data, with the user's request in its own tag, so the transcript shows only the user's words.
  - Starter prompts, inline permission answers, and "Open in Loom".
  - This is make-it-so's widget, with the element picker adding to the page context.
- **The chat journal and its stream.**
  - Blocks are keyed `(session, turn, seq)` with kinds such as user message, agent message, tool call and permission request, and are written idempotently.
  - Snapshots page back with an older-than cursor.
  - SSE events are `block`, `delta`, `tool`, `turn`, `queue` and `resync`.
  - This is the session Durable Object's model.
- **Session history** (`docs/session-history.md`): list and literal search over normalized records, with kinds and role filters, offset paging and stable record cursors. It serves both session browsing and agent recall.
- **Two status axes** (`session-lifecycle.md`): a mechanical lifecycle (created, running, suspended, done, error, archived) kept separate from the agent's attention signal (ok, attention, blocked, plus a one-line message). Also suspend/wake with idle suspend, and capturing a normalized transcript on archive.
- **Composer semantics**: a new message stops the running turn and becomes the next one; queued feedback can be edited or cancelled; permission requests render inline.
- **Restricted profiles** (`restricted-sessions.md`, `mcp-profiles.md`):
  - A profile is a template, resolved into a snapshot stamped on each session, so later edits don't change running sessions.
  - Org-owned opening instructions, with `{{ goal }}` placement.
  - Tool access as pinned capability groups.
  - No repository-controlled agent configuration.
  - Unmatched permission requests are rejected.
  - Credentials stay server-side.
  - make-it-so's per-site system prompt and tool policy are such a profile.
- **Staged reviews** (`artifacts.md`): a private draft review on an exact subject version (an artifact revision, or the change set), with anchored comments. One Submit freezes the review and delivers it to the agent as a single turn. This is how publishers comment on a preview or diff.
- **The session doc**: a versioned document the agent keeps current and people can edit; an edit reaches the agent at its next turn. This becomes the PR description and the proposal summary.
- **The GitHub status card** (`github-trigger.md`): one comment edited in place, with a timestamped status trail and links, so subscribers aren't spammed. Real comments only when a person is needed.
- **GitHub App hygiene**:
  - App creation through the manifest flow.
  - The App's OAuth client also serves GitHub sign-in and account linking.
  - Short-lived per-installation tokens.
  - Webhooks verified by HMAC and deduplicated on the delivery id, handled after a fast `200`.
  - Triggers authorized against the same allowlist as sign-in; repo write access isn't a grant.
- **Scratch**: inbound attachments validated server-side (file count, per-file and total size, names). Artifacts are outbound.
- **Settings precedence**: runtime override, then deployment default, then built-in default. A declarative deployment manifest reconciled on deploy.
- Worth considering: the **operation registry**. One declaration per operation yields its REST route, schema, CLI command, MCP tool and authorization. In TypeScript that would be one schema-declared operation projected to a Hono route, the `mkit` CLI and an MCP tool.

**Doesn't fit:**

- **Deployment shape.** Loom needs a VM: sqlite on local disk, git worktrees, detached supervisors, Docker. make-it-so is serverless per org on Cloudflare, with Durable Objects and D1 instead of sqlite and Sandbox containers instead of worktrees and supervisors. A VM per org would cost more than Workers Paid and would need someone to operate it.
- **Identity.** GitHub OAuth, passwords and org membership assume developers. make-it-so's editors mostly have no GitHub account, so they sign in with `@open-athena/auth` email codes.
- **Audience and surface.** Loom is a dense, keyboard-first operator workbench, built around fleets, shells, code-server, inter-agent channels, the issue backlog, watches and Slack. make-it-so's editors are board members, and the UI is a chat on their own site. Most of Loom's surface is out of scope.
- **Credentials in the session.** Loom's ordinary sessions push with the user's stored GitHub token or the App broker. make-it-so's agent never holds a write credential, and patches are judged outside the sandbox.
- **Per-user limits.** Loom has per-profile concurrency and turn budgets and shows per-session cost, but no per-user budgets or rate limits; those are make-it-so's addition.

**License.** The Loom repo is public but has no license file, so its code can't be copied as is. Ask its maintainers for one (Apache-2.0, like marin); until then copy contracts and designs, not code. Marina's `AgentPanel` is in marin, which is Apache-2.0.

## Relationship to existing code

- **EPC's prototype** (`~/c/epc/www/functions/_lib/intake/`, `.github/workflows/agent-intake.yml`, `.github/scripts/check-paths.mjs`): the core, store, types, path allowlist and its tests move here. The email adapter is kept but optional (inbound email is still second, if requested). The Actions dispatch and workflow stay in EPC as reference only. EPC's own copy is deleted once EPC adopts make-it-so.
- **`prvw`** (`Open-Athena/prvw`): a library make-it-so uses for preview hosting concerns, not an umbrella brand. Its spec stands (two lineages, disky's `cf-preview` as the base). Building it is its own project; make-it-so shouldn't block on it.
- **`@open-athena/auth`**: dependency. Upstream asks: the per-Worker preview-host pattern; `provision-pages-client.mjs --preview` (already noted in the `prvw` spec); whatever a multi-site scope model needs.
- **Loom, Marina, transcripts**: see Prior art: Loom. Marina's `AgentPanel` is the widget's starting point.

## First slices

1. Controller skeleton: `@open-athena/auth` sign-in (bundled, with email codes; or as a client of an existing login host), allowlist with per-site scopes, site config, D1 schema (sessions, chat journal, proposals, events, usage; ported from EPC where it applies).
   - **Built 2026-12-05, local only** (`pnpm dev` on port 4158, against the example deployment in `dev/`; 29 tests in workerd against real D1):
     - **Config**: `make-it-so.jsonc`, validated at build time into `virtual:make-it-so/config` by a Vite plugin (`src/vite.ts`), listing every problem at once (`src/config.ts`). Per site: name, URL, repos, base branch, editable rules (EPC's prefix-plus-extensions shape, for slice 2's patch check), commands, preview method, prompt, `proposalsPerDay`.
     - **Databases**: `AUTH_DB` from `@open-athena/auth`'s migrations; `DB` from `migrations/0001_init.sql` with `proposals`, `sessions` (lifecycle and attention axes, draft or org visibility), `journal` (blocks keyed `(session, turn, seq)`), `proposal_events` and `usage`. Every session belongs to a proposal, created with it unless the session continues one; branches are `mis/<proposal-id>`.
     - **Visibility**: a draft session is visible to its creator and the site's publishers. A draft proposal (no PR yet) is as private as its sessions, since its title can carry request text; once it has a PR, everyone with a role on the site sees it. Sites, sessions and proposals a member can't see are 404s.
     - **Sign-in**: emailed codes through Cloudflare (an `EMAIL` binding) or Resend (`RESEND_API_KEY`), from `MAIL_FROM`, or OIDC against the login host (`/auth/login`, `LOGIN_CLIENT_SECRET`). A login host turns the codes off unless its `emailCodes` is set (2026-12-26, for EPC: its Google-only broker can't sign in members whose mail is on Yahoo or a non-Google domain); either route reaches the same allowlist row. For local work, `DEV_MAIL=console` logs the code mail and `DEV_SIGNIN=1` enables `/dev/signin`, both only on loopback hosts. `@open-athena/auth`'s share links, request-access and `/allowed` routes aren't mounted.
     - **Deferred**: the bundled broker (`oidcProviderRoutes` on `login.<org-domain>`) to slice 5, when previews need it; approvals to slice 6; R2 attachments to slice 3.
     - **UI**: React. Sign-in; sites; a site page (start a session, its sessions and proposals); a session page (journal, history); Members for admins (a role per site, admin, note).
2. Runner: the session Durable Object starts a container on a branch and runs the harness (Claude Code) with the site's profile; model calls through the `Outbound` entrypoint to AI Gateway with the member's metadata and rate limits; build and test; return a patch; controller-side allowlist check.
   - **Built 2026-12-05, local only, not yet run against a real container** (needs Docker and model credentials; 159 tests in workerd, the container steps against a scripted fake):
     - **The change boundary** (`src/changes.ts`). The "patch" is a change set: the container reports `git diff --cached --raw --no-renames -z --no-abbrev <base>`, and the controller judges every path and mode before reading any blob, then holds full file contents and writes each file itself as `100644`. A container that lies can only claim paths the rules already allow. Under every site's rules is a floor no config can lower: malformed paths, hidden paths, agent instruction files (`CLAUDE.md`, `AGENTS.md`, …), hosting control files (`_headers`, `_redirects`, …), package manifests and lockfiles, and SVG or HTML. One refused path refuses the whole set. Limits: 200 files, 10 MiB a file, 25 MiB in all.
     - **Egress** (`src/worker/outbound.ts`). The container gets no internet (`enableInternet: false`); the Durable Object registers intercepts before starting it: `api.anthropic.com` → the model route, `github.com` → read-only Git for the site's two repos, `registry.npmjs.org` → GET and HEAD, `codeload.github.com` → GET and HEAD of a repo's tarball at a full 40-character commit SHA, without credentials (what a pnpm lockfile pins a `github:` dependency to; EPC's `use-prms`), anything else, HTTP or HTTPS → refused. The target comes from which intercept was hit, never from the Host header. The model route forwards only `/v1/messages` and `count_tokens`, with a fixed set of headers, adds the key (or AI Gateway's token and `cf-aig-metadata`), checks the member's rolling 24-hour spend on the site against `limits.usdPerDay` (default $10; refusals carry `x-should-retry: false`), and meters each response, streamed or not, into `usage` (`src/usage.ts` prices every current Claude model; a site's `model` must be one it can price, default `claude-opus-5-5`).
     - **The sandbox** (`runner/Dockerfile`): node 24, pnpm 10, git, ripgrep, and Claude Code pinned at 2.1.337, run as an unprivileged `agent` user. Its entrypoint trusts Cloudflare's interception CA. A placeholder `ANTHROPIC_API_KEY` satisfies Claude Code's startup check; the proxy supplies the real one. `WebFetch` and `WebSearch` are disallowed.
     - **The session Durable Object** (`src/worker/runner.ts`, bound as `RUNNERS`, one per session, container `runner`), stepping on alarms with its state in storage so a turn survives eviction: start the container → clone the private repo's base branch, branch `mis/<proposal>`, install → for each turn, claim the member's messages and start `mis-turn` detached (`setsid -f`; `claude --print` with stream-json in and out, `--session-id` then `--resume`), writing to files that the object polls each second → when the agent exits, collect and judge the change set, keep it in the object's SQLite for slice 4 to commit, and record a `patch` proposal event. Steps run against a `Sandbox` interface (`src/runner/core.ts`), so tests drive them with a fake.
     - **The journal** (`src/runner/events.ts`): Claude Code's events become blocks: the agent's text, a one-line summary per tool call, tool output (cut to 2,000 characters), and status lines. Each turn begins with the member's messages; the runner claims a turn by writing a "working" marker in the same D1 transaction that reads them, and a new message is inserted by one statement that picks its turn, so a message sent as the agent starts lands in this turn or the next, never neither.
     - **API and UI**: `POST …/sessions/:id/run` and `POST …/sessions/:id/messages`, for the session's creator only (the agent spends their budget). The session page has a composer, a Start button, folded tool output, and polls every two seconds while the agent works.
     - **Local development**: containers are off by default (`dev.enable_containers: false`), so `pnpm dev` and the tests need no Docker; Start then fails cleanly in the chat. `MKIT_CONTAINERS=1 pnpm dev` turns them on.
     - **Differences from the Runner section above**: a plain Durable Object, not the Agents SDK; the journal is in D1, where the API reads it, not in the object's SQLite; the page polls instead of holding a WebSocket (slice 3).
     - **Image tools** (2026-12-08): ImageMagick, and Python with click and Pillow behind a `uv` shim that runs only `uv run --script` on the system Python (no PyPI). EPC's tests require an OG card per section anchor, rendered by `pnpm og:sections` (a uv script needing just those), so adding an event works in the sandbox as its CLAUDE.md describes.
     - **Generated output** (2026-12-08): the image sets a system-wide `core.excludesFile` (`runner/gitignore`: `node_modules/`, `dist/`, `out-cf/`, `.vite/`, `.wrangler/`, `tmp/`, …). EPC's and HCCS's repos leave these to their developers' global excludes (HCCS has no `.gitignore`), so collecting with `git add --all` would otherwise stage `node_modules/` and refuse every change set.
     - **Restarts** (2026-12-08): a sandbox that stopped (its 30-minute idle timeout, or a crash) is restarted at the next step, up to 5 times a session: a fresh checkout of the proposal's branch if make-it-so has committed to it (else the base branch), the kept change set written back over it, and Claude Code's conversation, resumed (2026-12-09): at each turn's end the Durable Object keeps the agent's transcript (`~/.claude/projects/-home-agent-site/<session>.jsonl`, gzipped, in parts in its SQLite, up to 32 MB raw), writes it back after a restart, and the next turn runs `--resume` on it, opening with a note that other files from earlier turns (such as uploads) are gone. Without a kept transcript (too large, or unreadable), a new Claude Code session starts instead, its first turn opening with a note listing the member's earlier requests, and the chat says the agent starts without the earlier turns. A turn the stop cut off runs again (claiming it is idempotent). A second session on a proposal also starts from its branch.
     - **First real run** (2026-12-09): `scripts/devbox` on an exe.dev VM (`make-it-so.exe.xyz`: 2 vCPU, 4 GB, Docker), through an SSH tunnel to http://127.0.0.1:4160, with EPC's config, a fine-grained `GITHUB_TOKEN` on `embankmentjc/www-dev` only, and EPC's Anthropic key. Session `87ppwmd76a`, four turns, $0.27 of model use: linking "Jersey City Free Public Library" on the 2026 Events page (one line; the agent ran the build and the 132 tests), which opened `embankmentjc/www-dev#1` and passed its Workers Builds preview; the same link on the News page (turn 2 resumed the agent's conversation and moved the branch on, same PR, second preview passed); a question with a photo attached (the agent saw it, found it byte-identical to `public/images/HOME-STEP2.jpg`, changed nothing); and a question after the Worker reload had stopped the sandbox (restarted from the branch, answered from the restored checkout). Fixed along the way: chat links swallowing a sentence's period; each turn's working steps folded into one disclosure ("The agent's work: 3 steps, 15 s"); session states in members' words ("waiting for a reply"); a turn that changes nothing says so, after a restart too, and commits nothing; a refused PR opens at a later turn.
     - **Checks** (2026-12-09): after a turn that changed files, the Durable Object runs the site's `build` and then its `test` command in the sandbox (`mis-check`, detached and polled like `mis-turn`, 10 minutes each) before committing. A failed check's output (its last 4,000 characters) goes to the agent, resumed in the same conversation, to fix, up to twice a turn; the fix is judged and checked again. A set that still fails is kept but not proposed, and the session waits `blocked` ("reply to have the agent try again"); the next turn checks the kept set again. The chat folds the checks into the turn's steps and shows "Checked: the site builds and its tests pass." These checks are for quality, not a security boundary: the sandbox is the agent's, so it could fake a pass. The trusted build is the preview's (Workers Builds or Actions). They also don't tell a failure the base branch already has from one the change caused; the agent is told to say so when it's the former. First real run: session `87ppwmd76a`'s sixth turn (a line under the 2026 Events page's title) was checked and committed to `www-dev#1` as `4dad262`.
     - **Commit messages** (2026-12-09): a turn's commit is titled by the agent's one-line summary of its change, which the system prompt asks it to leave in `~/.mis/summary` (first line, control characters removed, at most 72 characters; removed once read), else by the request's first line, as before. A follow-up such as "Try again" no longer becomes a subject. The body quotes the member's request and names the session and turn. The PR's title stays the session's first request.
     - **Agent Markdown** (2026-12-09): the chat renders the agent's messages as GitHub-flavored Markdown (`react-markdown`, no raw HTML); members' messages and make-it-so's notes stay plain text, with links.
     - **Usage by turn** (2026-12-09): the intercept's props are bound once, when the container starts, so a model call's usage row takes the session's turn under way from the journal: the latest turn make-it-so has claimed (one with more than the member's messages; a message for the next turn can arrive mid-turn). The session API returns cost by turn, and each turn's "The agent's work" summary shows it.
     - **Stopping a turn** (2026-12-10): `POST …/sessions/<id>/stop {turn}`, for the session's member or an admin, and a "Stop the agent" button while a turn runs. The request names the turn, so one that arrives late can't end the next. The Durable Object's next step (within a second or so) runs `mis-stop` in the sandbox, which ends every process the `agent` user has, not only the turn's process group, since Claude Code starts its tools in groups of their own; what hasn't ended in 10 seconds is killed, and a Git lock it cut off is removed. The changes so far are kept but not checked or committed, half-done work that breaks a rule isn't refused, and the next turn resumes the conversation, told that it was stopped, what it had been asked, and that its changes will be proposed unless it undoes them. Stopped in Claude Code's first fraction of a second, before it has saved a conversation, the agent starts a new one (`--resume` would fail). `sessions.active_turn` records the turn the agent is on, which also keeps a running turn open on the page while a message waits behind it. Unlike Loom, a new message doesn't stop the running turn: it waits, and Stop starts on it at once. Checked against the pinned Claude Code in the sandbox image, and in a real session on the devbox (`feg3w3h376`, $0.10 of model use): the turn ended about 2 seconds after the click, and the agent then said correctly what it had been running and that it hadn't finished.
     - **Not yet**: suspending deliberately (stopping an idle sandbox before its timeout); install snapshots.
3. Chat, the session Durable Object, and the live preview from the sandbox's hot-reloading dev server: on a controller page first, then the widget on the live site (from Marina's `AgentPanel`); element picker.
4. GitHub App and PR sync: create and update the proposal's PR; commit patches authored by the member; the status comment; approval check runs; webhooks into proposal events; GitHub account linking.
   - **Started 2026-12-08, ahead of the App, for EPC's first demo** (local only):
     - **Commits** (`src/github.ts`, called by the session Durable Object after each judged turn): the accepted change set goes to the proposal's branch through GitHub's REST API (blobs, a tree on the session's base commit, a commit whose parent is the branch head, then the ref, created at the first commit and only ever moved forward). The controller writes every file; nothing from the sandbox runs. A turn that changes nothing since the branch head commits nothing.
     - **The PR** opens with the first commit, into the site's base branch: titled with the proposal's title or the first line of the session's first request (even when it opens at a later turn), quoting that request, with the preview link. The proposal records its head SHA (before opening the PR, so a failure there doesn't strand the commit), PR number, preview URL and status `open`; `commit` and `pr` proposal events.
     - **Credential**: `GITHUB_TOKEN`, a fine-grained token with Contents and Pull requests write on the private repo, until the App's installation tokens. Its owner is the committer. The sandbox's read-only git route falls back to it when there's no `GIT_READ_TOKEN`. GitHub's refusals become a note in the chat, not a failed session: the change set stays in the Durable Object, and the next turn's commit includes it.
     - **Authors**: the member's address's local part as the name, at a pseudonymous address, `<HMAC of the address under SESSION_SECRET, 16 hex>@members.make-it-so.invalid`, stable per deployment (open question 8 still decides the real domain and linked accounts' noreply addresses). An agent trailer, `Co-Authored-By: Claude <noreply@anthropic.com>`.
     - **Preview links** (`src/previews.ts`): a `workers-builds` site may set `previewHost` (its preview Worker's `<worker>.<subdomain>.workers.dev`); a branch's preview is then `https://<alias>-<previewHost>/`, with wrangler's alias rule (characters outside `[a-zA-Z0-9-]` become one `-`, trimmed, lowercased), so `mis/<id>` previews at `mis-<id>-…`. So may a `github-actions` site (a build/deploy split, as HCCS has had since 2026-12-08), whose workflow names aliases itself: HCCS's rule agrees with wrangler's on `mis/<id>`. The session page links the PR and the preview, and makes URLs in the chat links.
     - **EPC's deployment config** (`deployments/epc/make-it-so.jsonc`; in `embankmentjc/.make-it-so` since 2026-12-24, at `edit.embankment.org` since 2026-12-25): `embankmentjc/www-dev` → `www`, `check-paths.mjs`'s allowlist plus JSON under `pages/` (the section registries), build `pnpm run build:cf`, previews on `epc-www-preview.ryan-b49.workers.dev`.
     - **HCCS's deployment config** (`deployments/hccs/make-it-so.jsonc`, 2026-12-08; in `hudcostreets/.make-it-so` since 2026-12-24, at `edit.hccs.dev` since 2026-12-25), from `specs/hccs-site.md`'s sketch: `hudcostreets/www-dev` → `www`, `content/` Markdown included, build `pnpm build` (which prerenders), GitHub Actions previews on `hccs-www-preview.hccs-ctbk.workers.dev`, admin `ryanw@hudcostreets.org`.
     - **Not yet**: everything else above, including the PR description kept current, the status comment and approvals.
5. Proposal previews: EPC's Workers Builds branch previews, gated by sign-in through the broker; the Worker preview host gap resolved upstream.
6. Approve → squash merge → push `main` to the public repo, which deploys production; importing public PRs.
7. `mkit init` / `mkit up` and the setup skills. First part landed: deploying from an org's config repo with `mkit dev`, `mkit deploy` and `mkit wr` (`specs/config-repos.md`, Phase 1, 2026-12-23). Then stand up EPC: the private `embankmentjc/www-dev` (created by the EPC session on 2026-12-05, holding the public repo's four branches at the same commits), with a preview-only Worker building its branches, while production keeps building from `embankmentjc/www`, which mirrors `main`. Done ahead of this slice by the EPC session, as the reference: Worker `epc-www-preview` and D1 `epc-preview` are live, and `env.preview` is in `www-dev` commit `2284928`. Pending: Cloudflare's GitHub app getting access to `www-dev` (Ryan's GitHub passkey), then connecting `epc-www-preview` to it and turning off `epc-www`'s branch builds. Then HCCS.
8. Session browsing and publishing; staged reviews; the usage view.
9. Direct text edits.

## Open questions

1. **How the chat reaches the live site.** Marina's `AgentPanel` answers most of it: the widget calls the controller with credentialed CORS. Cookies only work for that when the controller is on the site's own registrable domain (`login.` or `mis.<org-domain>` for a site on `<org-domain>`). A site on another domain needs a token handoff or an editor page on the controller that frames the site. With `dev.<org-domain>` (see Hostnames), a route can send `dev.<org-domain>/mis/*` to the controller Worker and the rest to the site, so the widget calls it same-origin, with no CORS at all.
2. **Dev servers for Worker sites in the sandbox.** EPC's dev setup is Vite plus `wrangler dev`. Check that it runs in a container without production bindings, and that it starts and hot-reloads fast enough. One container image per site or per org?
3. **Session lifetime and cost.** How long a container stays warm after the last message (up to 6 hours), and whether waking restores a workspace snapshot or does a fresh checkout plus the journal.
4. **Clarifying questions when the editor has left**: in the chat only, or also by email?
5. **Draft visibility**: who sees a session before it's published (the editor and publishers, or every editor of the site)?
6. **Model routing: AI Gateway (recommended) or OpenRouter.** The EPC session's research favors AI Gateway in each org's account (see Model access); Ryan hasn't decided.
7. **Loom's license**, before copying any of its code (see Prior art: Loom).
8. **The pseudonymous commit address**: which domain, and whether it should be stable across an org's sites.

[Containers pricing]: https://developers.cloudflare.com/containers/pricing/
[Sandbox lifetime]: https://developers.cloudflare.com/sandbox/concepts/lifetime/
[Sandbox previews]: https://developers.cloudflare.com/sandbox/previews/
[coding agent runner]: https://developers.cloudflare.com/sandbox/get-started/build-a-coding-agent-runner/
[coding agents]: https://developers.cloudflare.com/sandbox/coding-agents/
[OpenCode harness]: https://developers.cloudflare.com/agents/harnesses/opencode/
[faster agent sandboxes]: https://blog.cloudflare.com/faster-agent-sandboxes/
[Managed Agents environments]: https://platform.claude.com/docs/en/managed-agents/environments
[Claude Code LLM gateway]: https://code.claude.com/docs/en/llm-gateway
[AI Gateway policies]: https://developers.cloudflare.com/ai-gateway/features/policies/
[custom metadata]: https://developers.cloudflare.com/ai-gateway/observability/custom-metadata/
[AI Gateway rate limiting]: https://developers.cloudflare.com/ai-gateway/features/rate-limiting/
[Unified Billing]: https://developers.cloudflare.com/ai-gateway/features/unified-billing/
[Workers rate limiting]: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
[OpenRouter provisioning keys]: https://openrouter.ai/docs/features/provisioning-api-keys
[Rate Limits API]: https://platform.claude.com/docs/en/manage-claude/rate-limits-api
[Spend limits API]: https://platform.claude.com/docs/en/manage-claude/spend-limits-api
[Admin API]: https://platform.claude.com/docs/en/manage-claude/admin-api
