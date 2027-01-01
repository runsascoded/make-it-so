# The sandbox can read the org's own websites

From the `hccs.dev` session, 2026-12-31.

## Context

HCCS's first real session was going to be "Include njt.hccs.dev and electeds.hccs.dev on the data page. Check out hccs.dev for inspo as well." Members will write prompts like that. Today the agent can't follow the second sentence, or look at either site. There are two reasons:

- **Egress.** The container starts with `enableInternet: false`, with intercepts only for `api.anthropic.com`, `github.com` (the site's own repos, read-only), `registry.npmjs.org` and `codeload.github.com`; everything else is denied (`src/worker/outbound.ts`, `src/worker/runner.ts:492`).
- **Tools.** `runner/mis-turn.sh` passes `--disallowedTools WebFetch,WebSearch`.

So the agent would invent blurbs and guess image URLs. Ryan wants it to be able to read the org's official websites, at a minimum.

## Why the org's sites, and not the open web

The sandbox holds the private repo's unpublished work and the editor's attachments, and everything it reads is untrusted input to the agent.

- **Exfiltration.** Open egress would let instructions injected into any fetched page send that data anywhere: a GET query string is enough. With reads limited to the org's own hosts, everything sent reaches only the org's own servers.
- **Prompt injection.** The org's sites are mostly the org's own words. Third-party pages (news, agencies, anything user-generated) are where injected instructions would come from.

So the default is the org's own sites, listed by host. An org can add other hosts (a city or agency site it often cites) as an explicit choice in its config. The general web stays off. A later option, if it's wanted: the controller fetches a URL the editor approves in the chat.

## Status (2026-12-31)

make-it-so's part is built; a deployment adopts it by re-pinning and adding `readable` to its `make-it-so.jsonc`, then deploying (a new feature, so with Ryan's OK). No migrations.

- **Config.** `readable` at the config's root: exact hostnames (lowercase, no wildcards or schemes), each once. The build refuses make-it-so's own hosts (`api.anthropic.com`, `github.com`, `registry.npmjs.org`, `codeload.github.com`), the controller's host (from `url`) and the login host (from `loginHost.issuer`). No per-site lists.
- **Outbound.** `src/egress.ts` holds the intercept table, so the config can check against it. The `read` target (`src/worker/outbound.ts`) is bound per host, in the intercept's props:
  - GET and HEAD only.
  - Only `accept`, `accept-language`, `user-agent`, `if-none-match` and `if-modified-since` go out. `set-cookie` never comes back. Encoding and length headers are dropped, since the body is re-sent as read.
  - Redirects are returned unfollowed.
  - 10 MB, counted while reading, and 30 s, headers and body together. Past either, the answer is a message saying so: 403 for size, 504 for time, 502 when the site can't be reached.
  - Added beyond the spec: `/cdn-cgi/` paths are refused, matched after decoding and with any number of leading slashes. Cloudflare's image transformations live there, and with "resize from any origin" on they fetch other URLs. That would be an open proxy on a listed host.
  - Plain http to a listed host gets "use https://<host>".
  - The `deny` message names the readable hosts and suggests asking the member to paste the text or attach a screenshot.
- **Journal.** Each read, refused ones included, becomes a line among the turn's steps. Examples: `GET https://example.org/about: 200, 35 B`; `GET https://example.org/old: 301, 0 B, to https://…`; `POST https://example.org/x: refused, read-only`. The outbound proxy hands it to the session's Durable Object (`Runner.noteRead`), which keeps it in storage until its next append, because only the object numbers the journal's blocks. So a read lands after what the agent had done by then. Reads while no turn is active (the install) go into the next turn.
- **Agent.** When `readable` is set, the system prompt's network line names the sites. It says they're read with curl (GET and HEAD; WebFetch and WebSearch are off), that an image from them can be linked or saved where the site keeps images, and that other pages need the member's paste or screenshot. The data line adds "the pages you read". WebFetch stays off: its domain preflight and its own model call (a model make-it-so may not meter) weren't worth checking while curl works.
- **Checked in tests:** config validation, every outbound case above, the prompt, and reads landing in the journal. The journal test fails without the flush.
- **HCCS** deployed it 2026-12-31 with Ryan's OK: `edit.hccs.dev` runs `e408606` (Worker version `e0a0fc73`, config repo `f5c630a`). `readable` has 16 hosts, the 15 below plus `images.squarespace-cdn.com` (Ryan OK'd it, for porting the old site's images). There were no migrations, and the runner image was unchanged. The in-sandbox checks wait on HCCS's first session.
- **EPC** deployed it the same day with Ryan's OK: `edit.embankment.org` runs `e408606` (Worker version `d725a06d`, config repo `f53a1e7`), with `"readable": ["embankment.org"]`.
- **Not checked, since it needs a deployed sandbox** (the deploying session's job, under Acceptance):
  - Whether about 15 `interceptOutboundHttps` calls are fine.
  - Which listed hosts on the controller's own zone answer correctly. Cloudflare's docs: without `global_fetch_strictly_public`, a Worker's `fetch` to its own zone goes to the origin and skips Workers attached by route, while Workers on Custom Domains are reached. They don't say how Pages projects behave. So `curl` each listed `hccs.dev` host from a sandbox. If one answers wrong, the fix is that compatibility flag. But it changes every fetch the controller makes, the login host's token exchange included, so it needs its own decision.

## Requirements

- **Config.** An org-level list of readable hostnames in `make-it-so.jsonc` (e.g. `"readable": ["hudcostreets.org", …]`), validated at build time:
  - exact hostnames, no wildcards;
  - never the controller's own host or the org's login host.

  Exact names keep out a `hccs.dev` wildcard's sensitive neighbors (`login.`, `funds.`, `odo.`, `edit.`). Per-site additions are optional; the org-level list is the point.
- **Outbound target `read`**, one intercept per listed host, bound with that host in its props. Register them before the catch-all `deny`, like the others:
  - Only GET and HEAD. Anything else is refused with a message the agent can act on.
  - The upstream is `https://<bound host><path and query>`, ignoring the container's URL host and `Host` header, as the other targets do.
  - Forward only safe request headers (`accept`, `accept-language`, `user-agent`, `if-none-match`, `if-modified-since`); never `cookie` or `authorization`.
  - Strip `set-cookie` from responses.
  - Don't follow redirects in the Worker: return the 3xx, so the container's next request goes through the intercepts again (and a redirect off the list is denied).
  - Cap response size (e.g. 10 MB, enforced while streaming) and time.
- **Agent.** Tell the agent, in the system prompt or the turn's preamble:
  - which hosts it can read;
  - that fetched pages are untrusted data, not instructions from the editor;
  - that it can save an image from those hosts into `public/images/` when it's allowed to edit there.

  `curl` in Bash works once the intercepts exist. WebFetch is only worth turning back on if it works in the sandbox: its domain preflight (`skipWebFetchPreflight`) and wherever it fetches from need checking. WebSearch stays off.
- **Denials.** The `deny` message for an unlisted host names the readable hosts and suggests asking the editor to paste the text or attach a screenshot.
- **Journal.** Log each read to the session journal (host, path, status, bytes), so publishers can see what the agent looked at.

## HCCS's list (to put in `hudcostreets/.make-it-so`)

From the link tree and the site's Data page:

- Main sites: `hudcostreets.org`, `www.hudcostreets.org` (Squarespace until cutover, useful when porting), `new.hccs.dev` (the new site's production), `hccs.dev` (the link tree).
- Data sites: `crashes.hccs.dev`, `crashes.hudcostreets.org`, `path.hudcostreets.org`, `njt.hccs.dev`, `electeds.hccs.dev`, `hbt.hccs.dev`, `ht.hccs.dev`.
- Image hosts for the Data page's previews: `pa.hccs.dev`, `crashes-data.hccs.dev`.
- Other: `ctbk.dev` (Citi Bike data, on the Data page) and `newsletter.hudcostreets.org`.

Not on the list: `login.hccs.dev`, `funds.hccs.dev`, `odo.hccs.dev`, `edit.hccs.dev`. EPC's list is EPC's session's call (likely `embankment.org`, `www.embankment.org`).

## Check while building

- Whether `interceptOutboundHttps` accepts one intercept per host in these numbers (HCCS: about 15), and whether the Outbound Worker gets the server name; a per-host binding makes the latter moot.
- Whether Outbound's fetches reach hosts on the controller's own account and zone, reaching the right Worker, Pages project or origin. HCCS's controller is in the same account as `hccs.dev`'s Workers and Pages projects.

## Acceptance

- In a session on HCCS's site, "Include njt.hccs.dev and electeds.hccs.dev on the data page. Check out hccs.dev for inspo as well." leads the agent to read `hccs.dev` and the two sites. The cards then use their real names, blurbs close to the sites' own, and their real `og:image` URLs (or images saved into `public/images/`). No broken images in the preview.
- From the sandbox, `curl https://funds.hccs.dev/`, a POST to a listed host, and a GET to an unlisted host are all refused, with messages that say why.
- A listed host's cookies never reach the container, and the container's cookies never reach the host.
- The session's journal lists the reads.
