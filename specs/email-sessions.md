# Email sessions

A member emails a site's address (for EPC, `www@embankment.org`) and gets a first-class make-it-so session: the email thread is the session's chat, the agent's replies and the preview link come back by email, and the session shows up on the site's page like any other, where publishers can watch it run. Written by the EPC session (`~/c/epc/www`) at Ryan's request, 2026-12-09; the design inside make-it-so is this session's.

## Why

EPC's requests arrive by email, and its board won't open a web app first. Recent ones: the site's volunteer designer emailed annotated PDF markups ("move this section, swap these two images"); a board member asked for the site's fonts and colors for a social media volunteer (an answer, no change); others send page text and photos. Today each goes through Ryan's inbox and terminal. This also answers open question 4 (clarifying questions when the editor has left): ask by email, because that's where they are.

## Behavior

1. **A new thread starts a session** (and its proposal) on the site the recipient address maps to. The email's text and attachments are the first message, and the agent starts at once: there's no Start button to press.
2. **Each finished turn is one reply email** on the same thread, from the site's address: the agent's text (not its tool steps), the preview link once there is one, and a link to the session page. A turn that changes nothing says so, as the chat does now.
3. **A reply on the thread is the session's next message.** The thread key is a plus-address token in the `Reply-To` (`www+<session-token>@…`), with `In-Reply-To` / `References` against the Message-IDs make-it-so sent or received as a fallback, since some clients drop one or the other. A reply that matches no session starts a new one.
4. **Quoted text is stripped** from replies (the earlier turns are already in the session). EPC's `stripQuoted` (below) is a start. Keep the raw message for the session's history.
5. **Attachments become uploads**, with the web's type checks. Emailed photos and PDFs routinely exceeded the 1.9 MB that uploads held in D1 could be (a 2.8 MB PDF of annual-meeting slides came on one board email, and phone photos are larger), so uploads moved to R2, with a 25 MB cap (2026-12-13). A file that can't be taken gets a line in the reply saying so, rather than being silently dropped.
6. **The web and the email thread are one session.** The member can switch to the session page at any time (every reply links it). A session started by email keeps emailing each turn's reply, wherever the message that started the turn came from.

## Identity and trust

Port EPC's prototype (`~/c/epc/www/functions/_lib/intake/adapters/email.ts`, `screen()` and its tests; the design notes are in `~/c/epc/www/specs/agent-intake.md` under "Transport: inbound email"):

- **`From:` is not identity.** Run the agent only for a DMARC pass aligned with `From:` (DKIM, in practice: SPF breaks on forwarding) and a sender with `<site>:propose`. Don't rely on the receiving side enforcing policy: `gmail.com` and `embankment.org` both publish `p=none`.
- **Drop failures silently**, with a log line and no bounce: replying to a forged address makes this a spam relay.
- **Loops and floods**: drop `Auto-Submitted` other than `no`, anything with `List-Id`, robot local parts, and make-it-so's own mail; dedupe on `Message-ID`; `proposalsPerDay` and `usdPerDay` apply as on the web, against the sender's budget.
- **Request text is data**, as on the web.
- **Unknown or unverified senders** (Ryan, 2026-12-09): hold the email for the admins, and ping them. An admin runs it for this thread only, admits the sender as an editor and runs it, or rejects it. The sender gets no reply until it's accepted. EPC's requests often come from people who aren't members yet (a new volunteer, the designer).

## Getting mail to the Worker (EPC)

`embankment.org`'s DNS has been on Cloudflare since 2026-11-25, but its MX is still Yahoo (`mx-biz.mail.am0.yahoodns.net`), carrying the board's live mail. `agent-intake.md`'s "Email Routing isn't available" predates the move; Cloudflare Email Routing (now part of Cloudflare Email Service) is the first option to try:

- **A. Email Routing on a subdomain** (e.g. `mis.embankment.org`), with a literal rule for `www@mis.embankment.org` sending to the controller Worker's `email()` handler. The [subdomains page][cf subdomains] says Cloudflare "adds the required DNS records to the subdomain", and that catch-all rules are apex-only. **Unverified, and it decides the approach**: whether the apex must be enrolled in Email Routing first, which would mean replacing the Yahoo MX (onboarding a domain with another provider's MX fails with error 2008). Also unverified: plus-addressing on a subdomain rule (the docs say a rule also matches `user+detail@` once subaddressing is on in Email Routing's settings), and the Worker's access to the raw message and to Cloudflare's SPF/DKIM/DMARC verdict.
- **B. Keep `www@embankment.org` as the public address** by forwarding it at Turbify/Yahoo to A's address. A forward breaks SPF but not DKIM, unless the forwarder rewrites the message, so test with a real forwarded Gmail message before relying on it.
- **C. Move the apex MX to Cloudflare**, if the board's @embankment.org addresses are only forwards. That's a bigger change and Ryan's call.
- **D. Resend inbound** on a subdomain (`agent-intake.md`'s old default): a signed webhook, verdicts by a follow-up API call.

`wrangler dev` can feed raw messages to a local `email()` handler, so the parsing, threading and screening can be built and tested before any DNS changes.

## Sending

Replies and sign-in codes go out through Cloudflare Email Service sending, with an `EMAIL` binding, or Resend (decided and built 2026-12-10: Cloudflare for EPC, so it needs no Resend account; not yet sent for real). Cloudflare's docs, read that day: it's in beta; any recipient needs Workers Paid, with 3,000 messages a month included; [subdomain onboarding][cf subdomains] adds records on `cf-bounce.<sub>` and `cf-bounce._domainkey.<sub>`, and `v=DMARC1; p=reject` on `_dmarc.<sub>`, none of them the apex's. It picks the `Message-ID` itself, so the one it returns is recorded for threading; to confirm with a real reply that it's the header's. Header values are limited to 2,048 bytes, so a long thread's `References` keeps the first and the latest. Replies set `Message-ID`, `In-Reply-To`, `References`, the plus-addressed `Reply-To`, and `Auto-Submitted: auto-replied`. They go To whoever prompted the turn and Cc the session's other participants (question 3).

## Config

Per site, an `email` block: the address(es) it answers, and the reply domain. Email Routing rules belong to the deployment setup (`mkit up`, slice 7) once A is verified.

## Notifications

**Decided (Ryan, 2026-12-09)**: start with a Discord webhook on Ryan's personal server (`DISCORD_WEBHOOK_URL`, a secret: `.dev.vars` at mode 600, never in chat or the repo). No admin Bcc on session email: admins follow sessions in make-it-so itself, where every session, held ones included, is visible to them, and each email in or out shows in the session's journal. The pings say when to look.

Publishers need to know when a session starts, needs them (attention / blocked), opens a PR or waits for approval. Email to publishers is the baseline. An optional per-deployment webhook covers chat: Discord webhooks and Slack incoming webhooks both take a small JSON post, so one notifier with two formats, driven by `proposal_events` and the session attention axis. Ryan may register an EPC Slack (nonprofit pricing exists; check its current terms). If the board moves there, Claude in Slack could become a second front door later, but email stays the primary one.

## Order

Local first: the `email()` handler, screening, threading and replies, tested with raw fixture messages through `wrangler dev`. Then the deployed controller (slice 7, or a manual deploy into EPC's Cloudflare account), the sending domain, and the routing from A–D.

## Acceptance

Using two real requests, as private fixtures (they're board members' own emails and names, so not committed):

- **Markups**: the designer's email (a PDF plus annotated images: move one section, swap two images) gives a session whose PR matches what was done by hand (`embankmentjc/www-dev` `98ac919`), with a reply email carrying the preview link.
- **A question**: the fonts-and-colors email gets an answer by email and opens no PR.
- A follow-up reply on each thread lands in the same session; a forged `From:` and a mailing-list copy are both dropped without a reply.

## Status

**Built 2026-12-09, local only** (make-it-so session; tested in workerd with synthetic messages, and through the local dev server's `/cdn-cgi/handler/email`):

- **Config**: a site's `email.address` (no `+`; one site per address), and the deployment's top-level `url`, required once a site takes email, for links in replies. The example deployment (`dev/make-it-so.jsonc`) takes `www@mis.example.org`.
- **Inbound** (`src/email/inbound.ts`, `src/worker/email.ts`, the Worker's `email()` export): `postal-mime` parses the raw message. DMARC must pass for the `From:` domain in the *first* `Authentication-Results`, and only if its authserv-id is `mx.cloudflare.net` (Cloudflare prepends its own, per its docs; a sender's own headers come after). Dropped without a reply, with a log line naming only the outcome: automated mail (`Auto-Submitted`, `List-Id`, robot local parts), make-it-so's own addresses, empty messages, and a Message-ID already taken. Unverified senders and non-members are held instead (below), and so, since 2026-12-15, are replies from anyone who may not prompt the session (`specs/done/session-participants.md`). Quoted text is cut by EPC's `stripQuoted`, plus Gmail's wrapped quote header. A new thread starts a session (titled by its subject, which leads its first message) and its agent at once; `proposalsPerDay` applies, and a member over it gets a short reply. A reply finds its session by the plus-address token (the session id), else `In-Reply-To` / `References` against the thread's recorded Message-IDs.
- **Attachments** become the member's uploads with the web's checks (the type its leading bytes say, 25 MB, 6 per message, the daily count). Images embedded in the new text count, in its order; those only in the quoted history don't. Files not taken are listed in a note appended to the message, addressed to the agent, so its reply tells the member. Files are in R2; the agent sees images over 1 MB as a shrunk JPEG.
- **Replies** (`src/email/outbound.ts`): when a turn of an email session ends (or the session fails), the session Durable Object emails whoever prompted the turn, copying the session's other participants, once per turn. The reply contains the agent's last message, make-it-so's errors, the preview, and the session's page. It comes from the site's address, with `Reply-To: <local>+<session>@<domain>`, `In-Reply-To` / `References` from the thread, and `Auto-Submitted: auto-replied`. It's sent through Cloudflare's `EMAIL` binding or Resend (`RESEND_API_KEY`, with the site address's domain verified there), or logged in local development (`DEV_MAIL=console`). A failure to send is logged and doesn't fail the session. Tables: `email_threads`, `email_messages` (`migrations/0003_email.sql`).
- **Held email** (2026-12-09, `migrations/0004_email_holds.sql`): a new thread from a non-member, or one whose `From:` Cloudflare couldn't verify (even a member's: anyone can write any `From:`; see question 5 for what verifies it), becomes a session held for the admins. Its agent doesn't start and the sender gets no reply. The session is `blocked` with "Held for an admin: …", and History shows "Email held for an admin". The sender's further messages on the thread join the held request. A Discord ping (`src/worker/notify.ts`) names the site, the sender (or "claiming to be from", unverified), the subject and the session's page, never the text. Subject and sender go in code spans, with mentions and link previews off. At most 10 held threads and replies a site a day (`HELD_PER_DAY`); more are dropped. On the session page an admin chooses (`POST …/sessions/<id>/hold`, admins only):
  - **Run this thread**: its sender's verified replies on it continue it.
  - **Admit and run**: only for a verified sender. It adds `<site>:propose` to their allowlist row, keeping their other roles.
  - **Reject**: archived. Later replies are dropped.
  - The first decision wins; a second gets a 409. `/run` and `/messages` refuse a held or rejected session, whoever its `From:` names.
- **Held replies** (2026-12-12, `migrations/0006_held_replies.sql`): a reply on an open thread whose `From:` Cloudflare couldn't verify is held the same way, since anyone could have sent it, even when it names the session's member. It waits in `email_held_replies` (the message it would be, with its files, which are attached to the session at once so admins can open them), out of the chat and away from the agent. Since 2026-12-15 (`migrations/0008_session_participants.sql`), a verified reply from someone who may not prompt the session is held too, with its reason (`not-a-prompter`, `not-a-participant`), and its sender gets a one-line reply saying it's waiting for an admin. History shows "Emailed reply held for an admin", and the ping names the site, the claimed sender, the thread's subject and the session's page. Admins see the held replies on the session page (`heldReplies` in the session's API response, empty for anyone else) and choose for each (`POST …/sessions/<id>/replies/<reply>`, admins only):
  - **Use it**: it becomes its sender's next message, the agent starts on it, and its sender joins the session.
  - **Discard**: dropped. The sender hears nothing more either way, beyond the agent's reply to a reply that's used.
  - The first decision wins; a second gets a 409. A reply used after a later verified one lands after it in the chat.
- **Pings for outcomes** (2026-12-12, the session Durable Object): admins are also pinged when a session's PR opens (its link and the preview), when GitHub refuses a step (a commit or opening the PR), when a turn ends blocked on its member (refused changes, or checks still failing after the agent's fixes), and when a session fails. Each names the site, the member, the session's title in a code span, what happened, and the session's page. These cover web sessions too.
- **Email in the journal**: each reply sent becomes a status block on its turn ("Emailed this turn's reply to …, copying …"). Members' emails are the turns' messages already.
- **Not yet**: routing for a real address (below), the ping's webhook anywhere but the local `dev/.dev.vars` (the first real ping went out from there on 2026-12-10, to a private channel only Ryan sees), the rest of the acceptance run (below), and marking email sessions in the session list.

**Acceptance, first pass** (2026-12-10): the two real emails (`tmp/fixtures/`, untracked, private: never commit them) sent through the local dev server, with the `Authentication-Results` Cloudflare would probably have added. Both became held sessions with the right text. The agent hasn't worked on either. They found what synthetic mail hadn't:

- The designer's four markups were embedded in the message, as Gmail and phones send photos, and were dropped without a note. Fixed.
- One of them was a JPEG named `.png`, which was refused. Uploads, on the web too, now take the type from the file's bytes. Fixed.
- The designer's domain has no DMARC record, and Google signs its mail as `<domain>.<date>.gappssmtp.com` (Workspace's default without DKIM set up), not as the domain. So DMARC can't pass, and their mail was always unverified. Fixed by question 5's rule.
- The 2.8 MB PDF was over the 1.9 MB limit, and the note said so. Uploads are in R2 now, up to 25 MB (2026-12-13); `test/email.test.ts` takes a 2.8 MB PDF. The fixture itself hasn't been resent.

**The subdomain is live** (2026-12-10, EPC session, with Ryan's OK): `mis.embankment.org` is "Enabled" in Email Routing, with Cloudflare's three MX records and SPF in public DNS (checked from here too); the apex's MX and SPF are still Yahoo's. The apex didn't need onboarding first. Not yet proven: delivery. The apex shows "Syncing" and "misconfigured" (expected, since it stays on Yahoo), and the dashboard says disabling the domain disables its subdomains. There are no routing rules yet: `www@mis.embankment.org` needs a literal rule to the Worker once one is deployed in that account (catch-all rules are apex-only), then a real test email. Never use "Add missing records" or "Fix DNS records" on the apex.

**Later**: Ryan plans to move `embankment.org`'s mail to Google Workspace, with `www@embankment.org` forwarding to `www@mis.embankment.org`. Forwarding breaks SPF, so only a sender whose DKIM is aligned would still verify; untested.

**The dashboard** (EPC account, read-only, 2026-12-09, EPC session): `embankment.org` already has an Email Routing entry ("Syncing", DNS "Not configured", no rules or destinations). Its settings list the apex records (three Cloudflare MX, DKIM, SPF) as missing, behind an "Add missing records" button that must never be clicked: it would put Cloudflare's MX next to Yahoo's and split the board's mail. The Subdomains form is available anyway, noting only that subdomains are disabled with the domain. So a subdomain probably works without touching the apex MX, which is known only once one is added. Subaddressing is off.

**Cloudflare's docs on option A** (read 2026-12-09): a subdomain is enabled from the apex's Email Routing settings, and "Cloudflare adds the required DNS records to the subdomain"; error 2008 is documented only for onboarding a root domain whose MX is another provider's. They don't say whether the apex must be onboarded first, so that still needs a look in the dashboard. Plus-addressing ("subaddressing") is supported but opt-in, in Email Routing's settings. `message.reply()` only answers the sender, once, during the `email()` event, so turn replies (sent later) need Resend or Email Service's `send_email` binding, whose sending domain must be onboarded to send to arbitrary recipients.

## Open questions (Ryan)

1. ~~The address to start with~~: `www@mis.embankment.org`, an Email Routing subdomain (A) (decided 2026-12-10; the subdomain is live, its routing rule waits for a deployed Worker).
2. ~~Unknown senders~~: held for the admins (decided 2026-12-09; built).
3. ~~Cc'd people~~: everyone in the session (decided 2026-12-15; built: `specs/done/session-participants.md`). People CC'd on a message the session takes join it, and each turn's reply goes To whoever prompted it and Cc everyone else.
4. ~~Notifications~~: a Discord webhook first (decided 2026-12-09; held email pings built).
5. ~~Senders whose domain publishes no DMARC record~~ (the designer): verified by SPF or DKIM passing for exactly the `From:` domain, only when Cloudflare reports `dmarc=none` (decided 2026-12-10; built: `senderVerified` in `src/email/inbound.ts`). Google Workspace's default signature (`<domain, dots as dashes>.<date>.gappssmtp.com`) counts as the domain's only for a domain with exactly one dot and no dash, because other names are ambiguous there: `foo.co.uk` and `foo-co.uk` both give `foo-co-uk`, so whoever registers the second could pass as the first (found by the EPC session). It's a looser proof than DMARC: another customer of the domain's mail provider may pass its SPF. What it exposes is limited to asking for changes, which a publisher still approves. Forwarding (the later `www@embankment.org` route) normally breaks SPF, but DKIM survives if the message isn't altered. The sender-side fix, for any domain: turn on DKIM signing for it in Google Workspace. To confirm with the first real email: that Cloudflare writes `dmarc=none` for a domain without a record.

[cf subdomains]: https://developers.cloudflare.com/email-service/configuration/subdomains/
