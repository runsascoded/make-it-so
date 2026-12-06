-- make-it-so's own tables. Sign-in, sessions-as-cookies, the allowlist and the access log live in a separate
-- database, `AUTH_DB`, migrated from `@open-athena/auth`'s own migrations.
--
-- Times are Unix seconds. Member identities are lowercased email addresses (the allowlist's key).

-- One row per change: a branch, later a PR. Every session belongs to one; a proposal can have several sessions
-- (iterations, or different members picking it up). Generalized from EPC's `proposals` to many sites.
CREATE TABLE proposals (
  id          TEXT PRIMARY KEY,           -- also the branch suffix: mis/<id>
  site        TEXT NOT NULL,              -- a key of make-it-so.jsonc's `sites`
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  title       TEXT,
  status      TEXT NOT NULL,              -- draft|open|approved|merged|published|closed
  branch      TEXT NOT NULL,
  pr_number   INTEGER,
  head_sha    TEXT,
  preview_url TEXT,
  summary     TEXT                        -- the session doc's current summary; no request text
);

CREATE INDEX proposals_site_updated ON proposals (site, updated_at);
CREATE INDEX proposals_creator_created ON proposals (created_by, created_at);

-- The index of sessions. The live journal is the session Durable Object's; `journal` below is its durable copy.
-- Two status axes, as in Loom: `lifecycle` is mechanical, `attention` is the agent's signal to people.
CREATE TABLE sessions (
  id                TEXT PRIMARY KEY,
  site              TEXT NOT NULL,
  proposal_id       TEXT NOT NULL REFERENCES proposals (id),
  created_by        TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  title             TEXT,
  lifecycle         TEXT NOT NULL,        -- created|running|suspended|done|error|archived
  attention         TEXT NOT NULL DEFAULT 'ok',  -- ok|attention|blocked
  attention_message TEXT,
  visibility        TEXT NOT NULL DEFAULT 'draft', -- draft (its creator and the site's publishers) | org
  base_sha          TEXT                  -- the commit the session's checkout started from
);

CREATE INDEX sessions_site_updated ON sessions (site, updated_at);
CREATE INDEX sessions_proposal ON sessions (proposal_id, created_at);
CREATE INDEX sessions_creator_updated ON sessions (created_by, updated_at);

-- The chat journal: blocks keyed (session, turn, seq), written idempotently, as in Loom. Turns count from 1;
-- `seq` orders blocks within a turn from 0.
CREATE TABLE journal (
  session_id TEXT NOT NULL REFERENCES sessions (id),
  turn       INTEGER NOT NULL,
  seq        INTEGER NOT NULL,
  kind       TEXT NOT NULL,               -- user|agent|tool|permission|status
  author     TEXT,                        -- the member, for `user` blocks
  body       TEXT NOT NULL,               -- JSON
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, turn, seq)
);

-- Append-only history per proposal: who asked for what and when, who approved which SHA, what was published.
CREATE TABLE proposal_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id TEXT NOT NULL REFERENCES proposals (id),
  session_id  TEXT REFERENCES sessions (id),
  created_at  INTEGER NOT NULL,
  actor       TEXT,                       -- a member, or null for make-it-so itself
  kind        TEXT NOT NULL,              -- created|session|patch|pr|approved|merged|deployed|published|closed
  detail      TEXT
);

CREATE INDEX proposal_events_proposal ON proposal_events (proposal_id, id);

-- Model usage per model call, against member, site and session: make-it-so's own usage view and per-member
-- limits. AI Gateway Policies cap dollars separately.
CREATE TABLE usage (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  member             TEXT NOT NULL,
  site               TEXT NOT NULL,
  session_id         TEXT NOT NULL REFERENCES sessions (id),
  turn               INTEGER,
  created_at         INTEGER NOT NULL,
  model              TEXT NOT NULL,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_microusd      INTEGER                -- make-it-so's estimate (`src/usage.ts`); null for an unpriced model
);

CREATE INDEX usage_member_created ON usage (member, created_at);
CREATE INDEX usage_session ON usage (session_id);
