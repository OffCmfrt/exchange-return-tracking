-- Migration: athlete password login (admin-set, no SMS)
-- An athlete whose saved mobile cannot receive an OTP still needs a way in, and a
-- password is the only credential that does not depend on the phone network.
-- password_hash holds the same "scrypt:<saltHex>:<hashHex>" form used for team
-- operators (config/db-helpers.js hashOperatorPassword), so no plaintext is ever
-- stored and a leaked table cannot be replayed against the login endpoint.
-- password_locked_until persists a lockout across restarts: five wrong tries hold
-- an account out for 15 minutes, and a Render deploy must not launder that.
-- Run in the Supabase SQL editor.

ALTER TABLE influencers
  ADD COLUMN IF NOT EXISTS password_hash text,
  ADD COLUMN IF NOT EXISTS password_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS password_locked_until timestamptz;

-- Sign-in resolves an athlete by athlete_no (OFC-0019) or by phone, both equality
-- lookups, on the one table every portal request also has to reach.
CREATE INDEX IF NOT EXISTS influencers_athlete_no_idx ON influencers (athlete_no);
CREATE INDEX IF NOT EXISTS influencers_phone_idx ON influencers (phone);

-- No backfill: password login stays off for an athlete until an admin sets one.
-- athlete_no is missing on 9 of 57 rows; those athletes sign in by mobile, and
-- filling the code from id would need a collision check against the codes the
-- approval route already issued (it numbers from a row count, not from id).
