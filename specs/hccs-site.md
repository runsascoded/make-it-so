# HCCS's website as a make-it-so site

From the `hccs.dev` session, 2026-12-05. HCCS (Hudson County Complete Streets) is the second org after EPC (slice 7: "Then HCCS"). Its new site now exists as a mis-shaped repo; this spec is what a HCCS deployment needs to know about it. Nothing here blocks slice 2.

## The site repo

- Local: `~/c/hccs/www`. Remotes `d` = [`hudcostreets/www-dev`] (private, created 2026-12-05) and `h` = [`hudcostreets/www`] (public, created 2026-12-05). `main` pushed to both 2026-12-06. Production `hccs-www` was first deployed to `new.hccs.dev` 2026-12-07, by a manual `wrangler deploy` with an account-owned token (`hccs-www deploy`: Workers Scripts edit on the account, Workers Routes edit and Zone read on `hccs.dev`). CI deploys exist since 2026-12-08 (Deploys, below), waiting only on their tokens.
- Content: a React port of Jack McKee's HCCS redesign (Claude Design), all 29 pages (2026-12-05), plus the rest of the Squarespace site at its current paths (2026-12-06): 216 events and 9 news posts as Markdown in `content/`, and 21 other pages. Every URL in the live sitemap resolves. `README.md` lists what's left. Vite + React + TS + SCSS, React Router, one Cloudflare Worker with static assets (`@cloudflare/vite-plugin`).
- `wrangler.jsonc`: Worker `hccs-www` (production, custom domain `new.hccs.dev` until cutover) and `env.preview` → `hccs-www-preview` (`routes: []`). No D1, no secrets yet.
- `public/_headers` sends `X-Robots-Tag: noindex` on `new.hccs.dev` and `*.workers.dev` hosts only, so `hudcostreets.org` is indexable at cutover without changes.
- Builds are prerendered: `pnpm build` = `tsc -b && vite build && vite build -c vite.prerender.config.ts && node scripts/prerender.mjs`, writing `dist/client/<path>.html` per route plus `404.html` (`not_found_handling: "404-page"`).
- With the Vite plugin, the environment is chosen at build time: `CLOUDFLARE_ENV=preview pnpm build`, then `wrangler versions upload` against the generated `dist/hccs_www/wrangler.json` (not `wrangler deploy --env preview`). The deploy job in `specs/build-isolation.md` validates that generated config. EPC's `epc-www` doesn't use the Vite plugin, so this differs from the reference setup in `make-it-so.md`.
- Dev server: `pnpm dev` on port 4454.

## Proposed site config (HCCS deployment)

HCCS would get its own deployment in its Cloudflare account (`2363642879f18d37d52dca114059937e`):

```jsonc
"www": {
  "name": "Hudson County Complete Streets website",
  "url": "https://hudcostreets.org",
  "repos": { "private": "hudcostreets/www-dev", "public": "hudcostreets/www" },
  "base": "main",
  "editable": [
    { "prefix": "pages/", "ext": [".ts", ".tsx", ".css", ".scss"] },
    { "prefix": "components/", "ext": [".ts", ".tsx", ".css", ".scss"] },
    { "prefix": "styles/", "ext": [".scss"] },
    { "prefix": "public/images/", "ext": [".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"] },
    { "prefix": "public/docs/", "ext": [".pdf"] },
    { "prefix": "content/", "ext": [".md"] },              // events and news (Markdown + frontmatter; raw HTML escaped at build)
  ],
  "commands": { "install": "pnpm install", "dev": "pnpm dev", "build": "pnpm build" },
  "preview": "github-actions",                      // not Workers Builds: the build runs page code (specs/build-isolation.md)
  "prompt": "You edit Hudson County Complete Streets' website for its members. Page text lives inline in pages/*.tsx; components/site.ts lists every page and the header menus. Change content, components, styles and images only. Ask before restructuring a page. Hand anything else to a developer.",
}
```

`public/_redirects` and `public/maps/*.html` (d3 walkshed maps) stay out of reach: the floor already refuses `_redirects` and `.html`.

Also out of reach: `originals/` (unserved originals, DVX-tracked: Jack's design export and everything imported from Squarespace) and `.dvc/` (hidden, so floor-refused). `scripts/import-squarespace.py` re-imports events and news from Squarespace until cutover; after that `content/` is the source of truth, edited through make-it-so.

## Open items (on the HCCS side; for awareness)

- Domains: hudcostreets.org's DNS is on Google Domains (A records → Squarespace). Ryan will move it to Cloudflare later (2026-12-06). Meanwhile the site lives at `new.hccs.dev`: `hccs.dev` is already a Cloudflare zone in the HCCS account.
  - Editors' entry point: `edit.hccs.dev` since 2026-12-25 (from `hudcostreets/.make-it-so`), like EPC's `edit.embankment.org`. After the DNS move, `edit.hudcostreets.org`: members sign in there, so it should be the org's own domain.
  - The earlier partial port (`~/c/hccs/hccs.dev/org/`) was removed from that repo 2026-12-08. Its Cloudflare leftovers still exist, pending Ryan's OK to delete: Pages project `hccs-www-dev`, the `dev.www.hccs.dev` CNAME, the "org-site preview deploy" token, and `hudcostreets/hccs.dev`'s `org-preview` environment.
- Deploys (2026-12-08): GitHub Actions build/deploy splits per `specs/build-isolation.md`; the site's README (Deploys) has the details.
  - `preview-build.yml` + `preview-deploy.yml` on `hudcostreets/www-dev`: every branch becomes a `hccs-www-preview` version aliased by branch, `https://<branch>-hccs-www-preview.hccs-ctbk.workers.dev`, linked from the commit's `preview` status.
  - `deploy.yml` on `hudcostreets/www` `main`: production `hccs-www`, in the `production` environment (deployments from `main` only).
  - Tokens are account-owned and scoped to one Worker each (Editor). Their secrets are pending: Ryan creates the tokens and sets them in GitHub.
- Preview domain: EPC-style cheap separate domain, not chosen yet.
- Large files: `specs/large-files.md` (DVX + R2, embeds). HCCS doesn't need it yet: its 22 Squarespace PDFs are in Git (two decks recompressed), ~31 MB in `public/docs/`. The R2 bucket `hccs-media` exists (2026-12-08, private) for the unserved originals; its access key `hccs-media RW` (Object Read & Write, that bucket only) is pending.

[`hudcostreets/www-dev`]: https://github.com/hudcostreets/www-dev
[`hudcostreets/www`]: https://github.com/hudcostreets/www
