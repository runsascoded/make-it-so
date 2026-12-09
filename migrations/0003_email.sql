-- Sessions by email (`specs/email-sessions.md`): the thread a session answers on, and every message in or out of
-- it, to thread a reply that lost its plus-address and to take a message delivered twice only once.
CREATE TABLE email_threads (
  session_id TEXT PRIMARY KEY REFERENCES sessions (id),
  member     TEXT NOT NULL,               -- who started it, where its replies go
  subject    TEXT NOT NULL,               -- the first message's, without "Re: "
  created_at INTEGER NOT NULL
);

CREATE TABLE email_messages (
  message_id TEXT PRIMARY KEY,            -- without angle brackets
  session_id TEXT NOT NULL REFERENCES sessions (id),
  direction  TEXT NOT NULL,               -- in|out
  turn       INTEGER,                     -- the turn a reply reports on
  created_at INTEGER NOT NULL
);

CREATE INDEX email_messages_session ON email_messages (session_id, created_at);
