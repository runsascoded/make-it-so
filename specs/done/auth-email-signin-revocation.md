# Adopt auth's revocable email sign-ins (and mail-scanner-proof links)

From the `oa/auth` session, 2026-12-13, at Ryan's request. Auth `main` `bf5f9d0` makes an email sign-in revocable like a share link: the session an email link or code mints names its `pending_auth` row, every request re-joins that row, and revoking the row ends that session (only that one) on its next request. It builds on `6ec2b88`, which makes sign-in links survive corporate mail scanners. make-it-so is pinned to dist `6cf6864` (source `006c605`), before both. Background: the "Mail scanners." and "Revoking an email sign-in." paragraphs of [auth's README].

## Pin

`"@open-athena/auth": "github:Open-Athena/auth#4309b306aa8f232dc65a61edb05369b00acc6379"` (dist of `bf5f9d0`; CI green).

## Schema: apply before deploying

The D1 store now reads two new `pending_auth` columns, so email sign-in fails on a database without them:

- `0009_pending_auth_binder.sql`: `ALTER TABLE pending_auth ADD COLUMN binder_hash TEXT;`
- `0010_pending_auth_revoked.sql`: `ALTER TABLE pending_auth ADD COLUMN revoked_at INTEGER;`

`AUTH_DB`'s `migrations_dir` is the package's, so after the bump `pnpm db:local` applies them locally, and `wrangler d1 migrations apply AUTH_DB --remote -c deployments/epc/wrangler.jsonc` applies them to `make-it-so-auth`. That is a production DB change: get Ryan's yes, apply, then deploy.

`scripts/deploy` already applies `AUTH_DB`'s migrations before it deploys, so EPC gets both with its next (approved) deploy and needs no separate step. Both only add columns that the code before this ignores, so applying them early is safe too.

## Code

In `src/worker/auth.ts`:

- `gateFor`: add `emailSignIns: d1PendingAuthStore(env.AUTH_DB)` to `createGate`.
- The `emailCodeAuth` call: drop `store`; it defaults to the gate's `emailSignIns`.

Every gate that reads the session cookie needs `emailSignIns`: a gate without it refuses sessions that name a sign-in. `gateFor` looks like the only gate; confirm.

The email routes already fit the scanner change: `verify` answers any method (its pages sign in by `POST` to the same URL), and those pages post to `start` and `code`, which sit beside it under `EMAIL_BASE`.

## What changes for people

- **Revoking one sign-in:** `gate.revokeSignIn(id)`, or `POST /api/auth/signins/:id/revoke` as an admin (`client.signIns.revoke(id)`). The id is in the access log's `signin` row, whose `reason` is `link:<id>` or `code:<id>`. A link not yet used is spent by revoking it. The person whose session ends is told only that it's no longer valid; the log's `deny` row says `revoked`.
- **Signing out** revokes that browser's sign-in, so a copy of its cookie stops working too.
- **Sessions without a sign-in** work as before and can't be revoked this way: Google and OA-login sessions, and every session minted before this deploy. To end one of those, delist the address or change `SESSION_SECRET`.
- **Keep `pending_auth` rows** at least as long as sessions last. Nothing in make-it-so prunes them; keep it that way, or prune only rows older than the session TTL.
- **Mail scanners:** a link opened in a browser other than the one that asked for it shows a small page that signs in once it's visible, instead of signing in on the `GET`. A known scanner never signs in; it is logged as a `preview` and shown a page asking for the code. A spent, expired or unknown link says so and offers a new one.

## Verify

- `pnpm typecheck` and the tests.
- Local (`DEV_SIGNIN=1`, console mail): sign in by link in the asking browser (one tap); open the same kind of link in another browser (the confirm page, then signed in); sign in by code.
- Revoke a sign-in by its id from the access log: that browser's next request is a 401 with `reason: 'invalid'`, other sessions unaffected. Sign out, then confirm the sign-in's row has `revoked_at` set.

## Done

- Pin bumped to `4309b30` (dist of `bf5f9d0`). `gateFor` is the only gate (`createGate` appears nowhere else); it now gets `emailSignIns: d1PendingAuthStore(env.AUTH_DB)`, and `emailCodeAuth` dropped its `store`.
- `test/api.test.ts` "revokes one emailed sign-in, by an admin or by signing out, leaving the member's others": three code sign-ins as one member; the access log names each (`code:<id>`); an admin revokes the first (the others still work); signing out of the second ends it too; `revoked_at` is set on exactly those two rows. With the gate's `emailSignIns` removed, the revoke answers 501 and the test fails. 244 tests pass.
- Checked on local dev (Chrome, plus `curl` as a second browser): a link in the browser that asked signs in at once; the same kind of link from another client shows the confirm page with no cookie, and its `POST` signs in; a spent link says it's expired; a scanner's user-agent is logged as a `preview` and gets no session; an admin's revoke gives the other client a 401 with `reason: 'invalid'` (log: `deny`, `revoked`) while the admin's own session carries on; signing out stamps `revoked_at`; a code signs in.
- Gotcha while checking: `start` sends at most 3 mails per address per 15 minutes and answers a 4th identically without sending (so the allowlist can't be probed). A code from an earlier mail then fails with a 400, which looks like a broken form but isn't.

[auth's README]: https://github.com/Open-Athena/auth/blob/main/README.md
