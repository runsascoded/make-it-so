-- The turn a session's agent is on, from its claim to its end, so the page knows which one is running (a later
-- message may already wait behind it) and can ask to stop it. Null while the agent waits.
ALTER TABLE sessions ADD COLUMN active_turn INTEGER;
