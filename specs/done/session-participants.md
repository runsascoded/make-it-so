# Multiplayer sessions: people CC'd or added to a session

Requested by Ryan, 2026-12-15, from the EPC deployment (written by the `epc/www` session). Ryan's words: people should be "cc'able and add'able to a given session"; who may prompt the agent should be configurable per deployment; "for EPC's case everyone on the board can have prompt ability on any MIS thread they're cc'd into". Built the same day; [Decisions] records Ryan's answers to the open questions.

## Why

The first real EPC edit (session `924gowc2iu`, proposal `aal57gaf87`: Block 6 wording on `/vision`) is a change Sean, an EPC board member and the designer behind the renders, should review. Before this there was no way to bring him into it:

- **Email** (`src/worker/email.ts`): replies went to the session's starter only (spec `email-sessions.md` question 3, "members only"). A reply from anyone else was dropped with `not-the-sessions-member`: no bounce to the sender, no ping to admins, so a reply-all vanished silently.
- **Web**: a `draft` session was visible to its starter and the site's publishers only. `visibility: 'org'` exists in the type and the query, but nothing sets it. Only the starter could post into a session, so even an admin couldn't add a turn to a session someone else started.
- A side effect of that last rule: `924gowc2iu` was started from Ryan's personal Gmail address, which isn't on the allowlist. So Ryan could continue it only by email, not from the session page he's signed in to as an admin.

## Design (as built)

### Participants

A session has a list of participants: table `session_participants(session_id, email, via, added_by, added_at)` (migration `0008`), `via` one of `starter`, `email`, `web`. The migration backfills each session's starter.

- **The starter**, added when the session is created.
- **By email**: when the session takes a message (a new request, or a reply that runs), its sender and everyone on its To and Cc join (`via: 'email'`, added by the sender). So CC'ing someone is how they're invited; a held message adds no one, so a stranger's reply-all can't bring anyone in, and a held new request's Cc's aren't kept. An admin who uses a held reply brings its sender in (added by the admin).
- **On the web**: a "People" panel on the session page, where anyone who may prompt the session adds an address (`via: 'web'`). Anyone who posts into a session from the web joins it, e.g. an admin.
- Never added: make-it-so's own addresses (any address at a site's email domain, e.g. `www+<id>@…`, `signin@…`), and robots (`noreply@…` and the like, `isRobot`).
- At most 10 people per session (`MAX_PARTICIPANTS`, the starter included), against fan-out such as a CC'd mailing list. Email stops adding at the cap; the web refuses with 409.
- Removing: admins remove anyone; only admins remove the starter; anyone else may be removed by someone who may prompt, or may leave.

`src/worker/participants.ts` holds the rules (`mayPrompt`, `mayRemove`, `isOwnAddress`); the web API and the email handler both use it.

### Replies go to every participant

Each emailed turn reply goes To the person who prompted that turn (the author of its first message; else the thread's member) and Cc every other participant, with `Reply-To: <site>+<session>@…` as before. Then reply-all from any participant lands back in the session and keeps everyone on it. The session page's status line says who it went to: "Emailed this turn's reply to X, copying A, B." Outgoing mail keeps `Auto-Submitted: auto-replied`, and mail that is itself automated or from a list (`List-Id`, `Precedence: bulk`) is still dropped without a reply.

### Prompting

A per-deployment policy, `sessions.prompters` in `make-it-so.jsonc`, applies on the web and by email:

- `"starter"` (the default): only the session's starter, and admins.
- `"members"`: any participant with at least `propose` on the site. **EPC uses this**: every board member gets `www:propose` on the Members page, so any board member CC'd on a thread can prompt it.

Admins may prompt any session. Email adds one case: the starter of a thread an admin ran for them (a held new request, `decision: 'thread'`).

A message that may not start a turn is never dropped silently. It's held like an unverified reply (`email_held_replies.reason`: `unverified`, `not-a-prompter` or `not-a-participant`): admins see it on the session page with the reason, and use or discard it; a Discord ping names the sender and the reason. Unless it's unverified, its sender gets a one-line reply saying it was recorded and is waiting for an admin, with why ("you aren't a member of www", "only the member who started this request can ask for changes to it", "you aren't part of this request yet (anyone on it can add you)"). Other viewers don't see a held message until an admin uses it. On a held new request, a reply from anyone but its starter is held too, and can't be used before an admin decides on the request (409).

Attribution and budget: each turn is attributed to whoever prompted it (`turnPrompter`: the author of the turn's first message). The site's `usdPerDay` cap is checked against, and usage recorded for, that person (`outbound.ts`), and the turn's commits are authored as them (`runner.ts`). The session itself stays its starter's whoever starts its agent (`RunnerInit.member`, which the PR's "Requested by" names), and `proposalsPerDay` counts sessions started, so it stays with the starter too.

The agent's prompt says others can take part, that a message from anyone but the starter begins with a line naming who wrote it (`[From name@example.org]`, added in `claimTurn`), and that everyone in the session reads its replies.

### Web

- A participant with a role on the site sees the session, in the site's list and on its page (`sessionVisible`: publishers see all; others see `org` sessions and the ones they're in).
- A participant who may prompt can post into it and stop its agent; the session API returns `canPrompt` and `participants` (each with `canPrompt`).
- The People panel lists each participant, how they joined and who added them, marks who can prompt, and offers Remove (or Leave) where allowed. Its add form is shown to those who may prompt. API: `POST /api/sites/<site>/sessions/<id>/participants` `{ email }`, `DELETE …/participants/<email>`; both record a `participant-added` / `participant-removed` event, shown in History.
- Participants who aren't members (so they can't sign in) see nothing on the web, but every email reply includes the preview link, which is public.

### Adding Sean

Ryan adds Sean on `/members` with `www: propose`; then Sean can sign in, start his own sessions, email `www@mis.embankment.org`, and, under EPC's `members` policy, prompt any session he's CC'd on or added to. Sean's email domain publishes no DMARC record, so his mail verifies only through the `dmarc=none` + aligned SPF/DKIM rule; his first email is a live check of `email-sessions.md` question 1 (`5b7cacc` logs `auth` if it's held).

## Decisions

Ryan's answers to the open questions (2026-12-15):

1. **Who prompts**: any participant with at least `<site>:propose` (under `members`); no separate scope. A `<site>:collaborate` scope (prompt sessions you're added to without starting your own) waits until some deployment wants commenters who can't start sessions. The `"participants"` policy (anyone invited may prompt) wasn't built either.
2. **Removing the starter**: admins only. Prompters add people and remove anyone else.
3. **Daily caps**: the prompter. `usdPerDay` spend and the commit author go to whoever prompted the turn.
4. **A CC'd non-member's reply**: held like an unverified reply, for an admin to use or discard; the sender is told it's waiting for an admin, admins get a ping, and other viewers don't see it until it's used.

## Tests

- `test/email.test.ts` `participants`: a running message brings in its sender and To/Cc, but not make-it-so's addresses or robots, nor past 10; a CC'd member's reply-all under `members` runs as their turn, prefixed `[From …]`, and the turn's reply goes To them with Cc to everyone else; under `starter` it's held, with an ack and a ping; a CC'd non-member's and a stranger's replies are held with their reasons, add no one, and an unverified one gets no ack; using a held reply brings its sender in; on a held new request, others' replies are held and can't be used first.
- `test/api.test.ts` `participants`: a participant sees the session (and a non-participant without `approve` gets 404); under `members` they post, under `starter` they can't; a publisher sees but can't prompt; an admin's post adds them; adding (validation, own addresses, the cap, prompters only) and removing (the starter by admins only, leaving).
- `test/outbound.test.ts`: a turn another participant prompted is checked against, and recorded for, their budget.
- `test/config.test.ts`: `sessions.prompters` defaults and validation.

[Decisions]: #decisions
