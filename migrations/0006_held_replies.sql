-- Held replies (`specs/email-sessions.md`): a reply on an open thread whose `From:` Cloudflare couldn't verify waits
-- for an admin, who uses it as the session's next message or discards it. Its files are attached to the session at
-- once, so admins can look at them; only a reply that's used puts them in the chat.
CREATE TABLE email_held_replies (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions (id),
  sender     TEXT NOT NULL,               -- the From: it claims
  body       TEXT NOT NULL,               -- JSON: the message it would be, `{ text, attachments }`
  status     TEXT NOT NULL DEFAULT 'held', -- held|used|discarded
  decided_by TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX email_held_replies_session ON email_held_replies (session_id, created_at);
CREATE INDEX email_held_replies_created ON email_held_replies (created_at);
