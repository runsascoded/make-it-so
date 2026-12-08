-- Files members attach to requests (`src/uploads.ts`). An upload belongs to the member who sent it until a message
-- attaches it to a session; from then on, whoever may see the session may see it.
CREATE TABLE uploads (
  id         TEXT PRIMARY KEY,
  site       TEXT NOT NULL,
  member     TEXT NOT NULL,
  session_id TEXT REFERENCES sessions (id),
  name       TEXT NOT NULL,               -- `uploadName`: safe to save and show
  type       TEXT NOT NULL,               -- a key of `UPLOAD_TYPES`
  size       INTEGER NOT NULL,
  data       BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX uploads_member ON uploads (site, member, created_at);
CREATE INDEX uploads_session ON uploads (session_id);
