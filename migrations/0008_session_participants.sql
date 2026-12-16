-- Session participants (`specs/session-participants.md`): its starter, people who wrote or were CC'd on its email
-- thread in a message that ran, and people added on its page. They see the session, its email replies copy them,
-- and under the deployment's `sessions.prompters` policy they may prompt it.
CREATE TABLE session_participants (
  session_id TEXT NOT NULL REFERENCES sessions (id),
  email      TEXT NOT NULL,               -- lowercase
  via        TEXT NOT NULL,               -- starter|email|web
  added_by   TEXT,                        -- who copied or added them; null for the starter
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (session_id, email)
);

CREATE INDEX session_participants_email ON session_participants (email);

INSERT INTO session_participants (session_id, email, via, added_by, added_at)
  SELECT id, created_by, 'starter', NULL, created_at FROM sessions;

-- Why a reply waits for an admin: Cloudflare couldn't verify its sender (`unverified`), its sender may not prompt the
-- session (`not-a-prompter`), or isn't part of it (`not-a-participant`).
ALTER TABLE email_held_replies ADD COLUMN reason TEXT NOT NULL DEFAULT 'unverified';
