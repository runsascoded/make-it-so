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
