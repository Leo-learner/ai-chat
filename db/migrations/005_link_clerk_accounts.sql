-- 005: sign-in moves to the shared dkz12345 Clerk account.
-- A local user is linked to one Clerk user: either created on first sign-in
-- (password '') or an existing account claimed once with its old password.
ALTER TABLE users ADD COLUMN clerk_user_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_clerk_user_id ON users(clerk_user_id) WHERE clerk_user_id IS NOT NULL;
