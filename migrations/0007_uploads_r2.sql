-- Uploads' files move to R2 (`UPLOADS`, at `<site>/<id>`; `src/worker/files.ts`), so `data` is NULL from now on.
-- Uploads from before keep their files here, and are read from here. SQLite can't drop a NOT NULL in place, so the
-- table is rebuilt; the running version, which still writes `data`, works with the new one until it's replaced.
CREATE TABLE uploads_new (
  id         TEXT PRIMARY KEY,
  site       TEXT NOT NULL,
  member     TEXT NOT NULL,
  session_id TEXT REFERENCES sessions (id),
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  data       BLOB,
  created_at INTEGER NOT NULL
);
INSERT INTO uploads_new (id, site, member, session_id, name, type, size, data, created_at)
  SELECT id, site, member, session_id, name, type, size, data, created_at FROM uploads;
DROP TABLE uploads;
ALTER TABLE uploads_new RENAME TO uploads;

CREATE INDEX uploads_member ON uploads (site, member, created_at);
CREATE INDEX uploads_session ON uploads (session_id);
