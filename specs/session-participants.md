# Multiplayer sessions: people CC'd or added to a session

Requested by Ryan, 2026-12-15, from the EPC deployment (written by the `epc/www` session). Ryan's words: people should be "cc'able and add'able to a given session"; who may prompt the agent should be configurable per deployment; "for EPC's case everyone on the board can have prompt ability on any MIS thread they're cc'd into". Exactly how to tell prompters from everyone else is still open (see [Open questions]); the design below is a recommendation.

## Why

The first real EPC edit (session `924gowc2iu`, proposal `aal57gaf87`: Block 6 wording on `/vision`) is a change Sean, an EPC board member and the designer behind the renders, should review. Today there is no way to bring him into it:

- **Email** (`src/worker/email.ts`): replies go to the session's starter only (spec `email-sessions.md` question 3, "members only"). A reply from anyone else is dropped with `not-the-sessions-member`: no bounce to the sender, no ping to admins, so a reply-all vanishes silently.
- **Web**: a `draft` session is visible to its starter and the site's publishers only (`store.ts` `visibility` filter). `visibility: 'org'` exists in the type and the query, but nothing sets it. Only the starter can post into a session (`api.ts` "only the member who started a session can use it"), so even an admin can't add a turn to a session someone else started.
- A side effect of that last rule: `924gowc2iu` was started from Ryan's personal Gmail address, which isn't on the allowlist. So Ryan can continue it only by email, not from the session page he's signed in to as an admin.

## Design

### Participants

A session has a list of participants (a new table, e.g. `session_participants(session_id, email, added_by, added_at, via)`, where `via` is `starter`, `cc`, or `web`):

- **The starter**, as today.
- **Anyone on To or Cc** of a message that the session accepts, i.e. one from a participant who may prompt (see [Prompting]). The site's own addresses (`www@…`, `www+<id>@…`, `signin@…`) are excluded. CC'ing someone is how they're invited, so a stranger's reply-all can't add anyone.
- **Anyone added on the session page**: a "People" panel where the starter, a prompter, or an admin adds or removes an address.
- A cap per session (e.g. 10) guards against fan-out, e.g. someone CC'ing a mailing-list address.

### Replies go to every participant

Each outbound reply goes To the person whose message it answers and Cc every other participant, with `Reply-To: <site>+<session>@…` as today. Then reply-all from any participant lands back in the session and keeps everyone on it. Keep `Auto-Submitted: auto-replied`, and never answer mail that is itself auto-submitted or from a list (`List-Id`, `Precedence: bulk`).

### Prompting

Every message from a participant is shown in the session with its author. Whether it **starts an agent turn** depends on a per-deployment policy, e.g. `email.prompters` (better, `sessions.prompters`, since it should apply on the web too) in `make-it-so.jsonc`:

- `"starter"`: today's behavior. Other participants' messages are recorded and held for the starter or an admin to run.
- `"members"`: any participant who has at least `propose` on the site. **EPC uses this**: every board member gets `www:propose` on the Members page, so any board member CC'd on a thread can prompt it.
- `"participants"`: anyone the session's prompters invited. Their verified replies run the agent, attributed to them.

Under every policy the existing verification rules still apply: an unverified reply is held for an admin, as today. And a message that doesn't start a turn is never dropped silently: the sender gets a one-line reply saying it was recorded and is waiting for the starter or an admin, and the admins get a ping (Discord), like a held reply.

Attribution and budget: each turn records who prompted it (the journal and the UI show it). Spending counts against the site's limits as now. Whether a per-member daily cap applies to the prompter or the starter is for you to decide; the prompter seems right.

The agent's prompt should say the thread can have several people, who wrote each message, and that its reply goes to all of them.

### Web

- A participant who is a member can see the session page. Generalize `visibility` from `draft | org` to "starter, participants, and publishers" (plus `org` if you still want it).
- A participant who may prompt can post into it from the web too, which removes the starter-only rule in `api.ts`.
- The People panel shows each participant, how they were added, and whether they can prompt; members with the right role can add and remove people there.
- Participants who aren't members (so they can't sign in) see nothing on the web, but every email reply includes the preview link, which is public.

### Adding Sean today

None of the above is needed for that: Ryan can add Sean on `/members` with `www: propose`, then Sean can sign in, start his own sessions, and email `www@mis.embankment.org`. Note that Sean's email domain publishes no DMARC record, so his mail verifies only through the `dmarc=none` + aligned SPF/DKIM rule; his first email is a live check of `email-sessions.md` question 1 (`5b7cacc` logs `auth` if it's held).

## Open questions

1. How to tell prompters apart: a site role (`propose`, as above), or a separate scope such as `<site>:collaborate` that lets someone prompt sessions they're added to without starting their own? Ryan: "tbd". The `"members"` policy with `propose` covers EPC for now; a separate scope only matters once some deployment wants commenters who can't start sessions.
2. Should a prompter be able to remove the starter, or only admins?
3. Per-member daily caps (`proposalsPerDay`): count against the prompter or the starter?
4. Should mail from a CC'd non-member who replies (under `"starter"` / `"members"`) be shown in the session immediately, or only once the starter or an admin accepts it?

## Tests

- A reply-all from a CC'd member under `"members"` runs a turn attributed to them; the reply goes To them and Cc everyone else.
- A CC'd non-member's reply under `"members"` is recorded, not run; the sender gets the explanation; admins get the ping.
- A stranger who replies-all (never CC'd by a prompter) is not added and doesn't run anything; still not silent.
- Site addresses are never added as participants; the cap holds; auto-submitted and list mail get no reply.
- Web: a participant member sees the session and can post; a non-participant member without `approve` gets 404 as today.

[Open questions]: #open-questions
[Prompting]: #prompting
