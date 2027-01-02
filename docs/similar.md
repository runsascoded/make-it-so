# Similar and competing projects

A maintained list of tools that overlap with make-it-so. Add a row when a new one comes up, and re-check a row's facts when its date gets old. Prices are in US dollars.

**How make-it-so differs.** Git-based CMSes let people without Git experience edit the content a repo declares (Markdown collections, data files, media) through forms. make-it-so lets members tell an agent what to change, and the agent edits the site's code and content within the site's allowlist, with builds and tests run before anything is committed. An org can run both: a Git CMS for structured content, and make-it-so for the rest. AI site builders, the other neighbors, mostly generate new apps in their own editors rather than reviewing edits to an org's existing site.

## Git-based CMSes

Checked 2027-01-02 against each project's docs and repository. make-it-so's own row comes first, for comparison.

| | Editors without a Git-host account | What's edited, and how | Preview before publishing | Review before publishing | Self-hosted | License | Pricing | Git hosts |
|---|---|---|---|---|---|---|---|---|
| **make-it-so** | Yes: emailed codes, or the org's login host | Any file the site's allowlist permits, by telling an agent | The site's own branch build, linked from each proposal (a live preview from the sandbox is planned) | Every change is a PR on the site's private repo; approving and publishing in make-it-so is planned (today a developer merges on GitHub) | Yes, with no hosted service: the org's own Cloudflare account and Anthropic organization | None yet (the repository is public) | No fee; the org pays Cloudflare (Workers Paid, $5/month, plus container time) and model use, metered per member | GitHub |
| **[Pages CMS]** | Yes: invited by email, signing in with an emailed code or Google; managers need GitHub write access | Collections, files and media declared in `.pages.yml`, by form; not layout or code | Live preview of unsaved fields in an iframe of the site (Pro on the hosted service) | No: each save commits to the branch the editor picks | Yes: Node or Cloudflare Workers, SQLite, its own GitHub App | MIT | Free; Pro $29/month per project (one repo) | GitHub |
| **[Decap CMS]** (formerly Netlify CMS) | Through Git Gateway (Netlify Identity, or self-hosted with GoTrue or another JWT service), or the paid Decap Turbo | Collections and fields declared in `config.yml`, by form | A preview pane beside the form, styled by the site's templates; links to deploy previews | Editorial workflow: drafts are PRs, publishing merges them (not on Gitea) | Yes: a static app in the site's `/admin`, plus an OAuth proxy (e.g. a Cloudflare Worker) | MIT | Free; Decap Turbo, a hosted backend, is paid | GitHub, GitLab, Gitea, Forgejo, Bitbucket, Azure |
| **[Sveltia CMS]** | Not in the core; the free, self-hosted Sveltia CMS Additions (a Cloudflare Worker) adds username and password sign-in | Collections and fields declared in config, by form; an AI assistant proposes field changes, with the org's own model key | Live preview of the real page (needs `preview_path`; plugins for Astro and Eleventy) | Three workflows: direct commits, a PR per change checked on a deploy preview, and editorial review | Yes: a static app; sign-in through a GitHub App or OAuth | MIT | Free; no paid service | GitHub, GitLab, Gitea, Forgejo |
| **[TinaCMS]** | Yes: TinaCloud accounts by email; self-hosted, users in the org's own database | Markdown, MDX and JSON collections declared in `tina/config.ts`, by form, with visual editing on React sites | Visual editing on the rendered page (React sites) | Editorial workflow (a branch and PR per change) on Team and above | Yes: the org's database, auth and Git provider, behind one Node function; without TinaCloud's Git-backed media, branch switching and search | Apache-2.0 | Free for 2 users; Team $24/month per project (3 users included); Business $249/month per project | GitHub (self-hosted: others through a custom Git provider) |
| **[Keystatic]** | Only through Keystatic Cloud; in GitHub mode, editors need GitHub write access | Collections and singletons declared in config, by form | A Next.js draft-mode recipe; nothing built in that its docs describe | Branches (limited by a prefix); no PR workflow in its docs | Yes in GitHub mode: the org's own GitHub App and a Node host for its API routes; Keystatic Cloud is optional | MIT | Free; Keystatic Cloud free for up to 3 users per team, then Pro from $10/month plus $5 per user past 3 | GitHub |

Notes:
- **Pages CMS** was added on 2027-01-02, when an HCCS volunteer asked to use it for one of HCCS's sites. Its hosted service also runs an MCP server that lets Claude, ChatGPT or Cursor find, create and update entries; those writes commit straight to the chosen branch. Its own AI writes the `.pages.yml` (3 times free, more on Pro). Live preview, deployment status, custom roles, branch restrictions and cloud media storage are Pro features on the hosted service. [Docs][Pages CMS docs], [pricing][Pages CMS pricing], [collaborators][Pages CMS collaborators].
- **Decap CMS** is the official continuation of Netlify CMS, renamed in 2023. Its docs don't say whether Netlify Identity, behind Git Gateway, is still supported. [Backends][Decap backends], [editorial workflow][Decap workflow], [Decap Turbo][Decap Turbo].
- **Sveltia CMS** is a rewrite, not a fork, that calls itself a drop-in replacement for Decap in most uses; its comparisons with Decap are its own claims. It also offers an MCP server and an agent skill for coding assistants. [Start][Sveltia start], [workflows][Sveltia workflows], [Additions][Sveltia additions].
- **TinaCMS**'s pricing page lists extra seats at both $90 a year and $9 a user on Team (and $180 a year and $18 a user on Business); check there before relying on either. AI features are listed as coming soon. [Pricing][Tina pricing], [self-hosting][Tina self-hosted], [editorial workflow][Tina workflow].
- **Keystatic** has integration guides for Astro, Next.js and Remix. [GitHub mode][Keystatic GitHub mode], [Keystatic Cloud][Keystatic Cloud].

## AI site builders and agents

From the design spec's market check of 2026-12-05 (`specs/make-it-so.md`), not re-checked since. None combines editors without GitHub accounts, an existing custom codebase, and self-hosting on the org's own accounts.

- **[Builder.io Fusion]** comes closest: existing repos, visual and prompt edits, PRs, path scoping, roles. Hosted, about $24–50 per user per month.
- **[Netlify Agent Runners]**: needs Netlify hosting and a Netlify seat per proposer.
- **[Onlook]** (Apache-2.0): open source, but Next.js and Tailwind only.
- **[Cloudflare VibeSDK]** (MIT): deploys to the org's own Cloudflare account, but generates new apps rather than reviewing edits to an existing site.
- **Claude Design** (an artifact type in Claude since 2026-12-01): chat beside a canvas, shared editors. Hosted on claude.ai, with no repo, PRs or publishing to the org's domain.
- **Claude in Chrome**: each user needs their own Claude subscription, it acts on the rendered page rather than the code, and it has no review step or shared log.
- **Bolt, Lovable and v0** are their own editors with per-seat pricing.
- **CloudCannon** is a paid Git CMS (not checked in detail).
- **Self-hosted agent-to-PR tools** (e.g. ProPR) assume their users have GitHub accounts.

[Pages CMS]: https://pagescms.org
[Pages CMS docs]: https://pagescms.org/docs/
[Pages CMS pricing]: https://pagescms.org/pricing/
[Pages CMS collaborators]: https://pagescms.org/docs/guides/collaborators/
[Decap CMS]: https://decapcms.org
[Decap backends]: https://decapcms.org/docs/backends-overview/
[Decap workflow]: https://decapcms.org/docs/editorial-workflows/
[Decap Turbo]: https://decapcms.org/docs/turbo-overview/
[Sveltia CMS]: https://github.com/sveltia/sveltia-cms
[Sveltia start]: https://sveltiacms.app/docs/start
[Sveltia workflows]: https://sveltiacms.app/docs/workflows
[Sveltia additions]: https://sveltiacms.app/docs/additions
[TinaCMS]: https://tina.io
[Tina pricing]: https://tina.io/pricing
[Tina self-hosted]: https://tina.io/docs/self-hosted/overview
[Tina workflow]: https://tina.io/docs/drafts/editorial-workflow
[Keystatic]: https://keystatic.com
[Keystatic GitHub mode]: https://keystatic.com/docs/github-mode
[Keystatic Cloud]: https://keystatic.com/docs/cloud
[Builder.io Fusion]: https://www.builder.io
[Netlify Agent Runners]: https://www.netlify.com
[Onlook]: https://github.com/onlook-dev/onlook
[Cloudflare VibeSDK]: https://github.com/cloudflare/vibesdk
