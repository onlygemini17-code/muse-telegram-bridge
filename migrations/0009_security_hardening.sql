-- Muse credentials are hash-only. Existing reversible copies are destroyed;
-- a lost key must be rotated because it can no longer be revealed.
UPDATE muses SET key_box=NULL;
ALTER TABLE muses DROP COLUMN key_box;

-- Shared/group context is transient. Drop legacy plaintext copies instead of
-- trying to encrypt them in SQL; new rows are encrypted by the Worker.
UPDATE jobs SET shared_reply=NULL WHERE shared_reply IS NOT NULL;
DELETE FROM group_messages;

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_limits_expiry ON rate_limits(expires);
CREATE INDEX IF NOT EXISTS jobs_created_pending ON jobs(created,id) WHERE done IS NULL;
CREATE INDEX IF NOT EXISTS jobs_chat_pending ON jobs(chat_id,id) WHERE done IS NULL;
