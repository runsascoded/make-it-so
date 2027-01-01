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
