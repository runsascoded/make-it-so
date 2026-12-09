-- Held email (`specs/email-sessions.md`): a new thread from someone who isn't a member of the site, or whose `From:`
-- Cloudflare couldn't verify, becomes a session that waits for an admin. Its agent doesn't start, and the sender
-- gets no reply, until an admin accepts it for this thread, or admits the sender as an editor; or rejects it.
ALTER TABLE email_threads ADD COLUMN status TEXT NOT NULL DEFAULT 'open'; -- held|open|rejected
ALTER TABLE email_threads ADD COLUMN verified INTEGER NOT NULL DEFAULT 1; -- DMARC passed for the first message's From:
ALTER TABLE email_threads ADD COLUMN decision TEXT;                      -- thread|sender|reject, by an admin
ALTER TABLE email_threads ADD COLUMN decided_by TEXT;
ALTER TABLE email_threads ADD COLUMN decided_at INTEGER;

CREATE INDEX email_threads_status ON email_threads (status, created_at);
