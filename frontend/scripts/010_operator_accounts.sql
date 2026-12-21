-- 010_operator_accounts.sql - link a registered operator to a sign-in account so the
-- operator can start and end their own breaks (spec section 9). One account per
-- operator; the link is set by the organization's administrator only. Deleting
-- the account just removes the link.
ALTER TABLE operators ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS operators_user_id_key ON operators (user_id) WHERE user_id IS NOT NULL;
