# Session cookie: `__Host-oa_auth`, from an `@open-athena/auth` bump

From the `hccs.dev` session, 2026-12-31.

## Context

The controller's session cookie is `@open-athena/auth`'s default, `oa_auth`: host-only, `HttpOnly; Secure; SameSite=Lax; Path=/`. Other origins can't read it. But any sibling subdomain can set a cookie named `oa_auth` with `Domain=<registrable domain>`, and the browser then sends it to the controller as well ("cookie tossing"). A planted session could sign an editor into another account. The library's nonce cookies (`oa_oidc`, `oa_login_nonce`) can be planted the same way.

Siblings exist today. `edit.hccs.dev` shares `hccs.dev` with:

- `login.hccs.dev` (the broker);
- `funds.hccs.dev`;
- `odo.hccs.dev`;
- `new.hccs.dev`;
- the data sites and the link tree.

They all run reviewed code, so the risk is low now.

A `__Host-` name stops it: browsers accept a `__Host-` cookie only if it's `Secure`, has `Path=/` and has no `Domain`.

The fix goes upstream, because funds, odo and every other consumer have the same exposure. `~/c/oa/auth/specs/host-prefix-cookies.md` makes `__Host-` the library's default on https, for every cookie it sets. make-it-so then needs no code of its own, only the bump. The oa/auth session will say when it has landed.

Session previews aren't the reason for this. They move off org domains entirely (`specs/session-preview-host.md`).

## Status (2026-12-31)

make-it-so's part is done: `@open-athena/auth` is pinned to `8a56e15` (`0.1.0-dist.376ee59`, auth `376ee59`), with no code of make-it-so's own.

- Nothing in make-it-so names a library cookie. `/dev/signin` passes the gate's `signedIn.cookies` through, and the OIDC routes are the library's `oidcStart` / `oidcCallback`.
- `test/api.test.ts` "names the session cookie `__Host-oa_auth` over https…" signs in on `https://localhost`. It checks `__Host-oa_auth` (and its clearing on sign-out), `__Host-oa_auth_pending` from an emailed-code start, and `__Host-oa_oidc` from `/auth/login`, all `Path=/`. It also plants an editor's session as a bare `oa_auth`: alone it's signed out (401), and beside the admin's `__Host-oa_auth` the admin is still signed in (200). On the old pin the same test gets 403 for both: the planted session won.
- Local dev (`http://localhost:4158`) still signs in, with `oa_auth`.
- The bump also brings auth's migrations `0011_retained_sessions_src` and `0012_pending_auth_ref` (columns only), which `mkit deploy` applies to `AUTH_DB`. The lockfile changed (`@open-athena/thrds` from npm), so config repos re-lock: `pnpm install`, `mkit lock`, `pnpm install` again (`mkit lock` reads the installed copy's lockfile; hccs-www caught the order). Their overrides change only in `@open-athena/auth` and `@open-athena/thrds`.
- HCCS: `edit.hccs.dev` runs make-it-so `0e921f7` (Worker version `4c6b2254`, config repo `61e937f`), deployed 2026-12-31 with Ryan's OK; `mkit deploy` applied both migrations. Checked live: `/auth/login` sets `__Host-oa_oidc=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`, with no `Domain`; signed out, `/api/sites` is 401 with no cookie, a bare `oa_auth` or a planted `__Host-oa_auth`. Signed in (Ryan, after the deploy): `/api/sites` is 200, and `document.cookie` is empty, so the session cookie is `HttpOnly`. It is `__Host-oa_auth`, since over https this version reads no other name. That's inferred from the 200; nobody has looked at it in DevTools. With `oa_auth=x; Domain=hccs.dev; Path=/; Secure; SameSite=Lax` planted, `/api/sites` stayed 200; the planted cookie was then cleared. Still to check: sign-out clears `__Host-oa_auth`, the next time Ryan signs out.
- EPC: `edit.embankment.org` runs make-it-so `e408606` (Worker version `d725a06d`, config repo `f53a1e7`), deployed 2026-12-31 with Ryan's OK; `mkit deploy` applied both migrations. Checked live: `/auth/login` sets `__Host-oa_oidc=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`, with no `Domain`. EPC's other sites took the same auth release: `board.embankment.org` (auth `8a56e15`, migration 0012) and its login host `auth.embankment.org` (auth `376ee59`). Both set `__Host-oa_oidc` the same way.
- Still to check: at EPC, `__Host-oa_auth` after a real sign-in, which Ryan's next session there will cover; at both, sign-out clearing it.

## Requirements

- Bump `@open-athena/auth` to the release with host-prefixed cookies. Keep `gateFor` (`src/worker/auth.ts`) passing no `cookieName`.
- Re-check that nothing in make-it-so names a library cookie itself. On 2026-12-31 nothing outside the library did. Check the OIDC sign-in paths (`oidcStart` / `oidcCallback`) and the `signedIn.cookies` passthrough too.
- Deploying it signs every editor out once, at both HCCS and EPC: their old `oa_auth` is ignored. Tell them, or deploy at a quiet time.
- When the widget's credentialed CORS is built (open question 1), allow exact origins only, never `*.<org-domain>`. CORS is per origin, so a sibling is trusted only if the allowlist names it.

## Acceptance

- On `edit.hccs.dev` and `edit.embankment.org`:
  - Signing in, by code, by link or through the broker, sets `__Host-oa_auth=…; HttpOnly; Secure; SameSite=Lax; Path=/`, with no `Domain`.
  - The link binder is `__Host-oa_auth_pending`, with `Path=/`.
  - The broker round trip's nonce cookie is `__Host-` too.
- Signing out clears `__Host-oa_auth`.
- Local dev still signs in, with `oa_auth`.
- A cookie `oa_auth=<anything>; Domain=hccs.dev` set from another `hccs.dev` subdomain changes nothing: requests to `edit.hccs.dev` stay signed in, or signed out, as before.
