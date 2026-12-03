-- ============================================================================
-- PER-ATHLETE COMMISSION OVERRIDE
-- ----------------------------------------------------------------------------
-- The comfort-level ladder (supabase_migration_level_commission.sql) is the
-- default pay for everyone at a rung. This adds the exception: an operator can
-- pin one athlete to their own per-order commission %, which wins over the
-- ladder and survives promotions until it is cleared.
--
--   influencers.commission_pct_override IS NULL  ->  earn the level's rate
--   influencers.commission_pct_override = 12     ->  earn 12% whatever the level says
--
-- Deliberately NOT reusing the legacy influencers.commission_rate column: that
-- one belongs to the old influencer marketing dashboard (it seeds the Shopify
-- discount code) and is populated with 5 for every row, so treating it as an
-- override would silently re-price the whole programme on deploy.
--
-- Safe to re-run: adds empty columns and leaves existing values alone.
-- ============================================================================

ALTER TABLE influencers
  ADD COLUMN IF NOT EXISTS commission_pct_override NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS commission_pct_note TEXT,
  ADD COLUMN IF NOT EXISTS commission_pct_updated_at TIMESTAMPTZ;

COMMENT ON COLUMN influencers.commission_pct_override IS
  'Per-athlete commission % paid on the net value of every attributed order, overriding comfort_levels.commission_pct. NULL means follow the level ladder. Set in athlete admin > Override Controls or the athlete drawer; the rate an order was placed at stays frozen on attributed_orders.commission_rate.';
COMMENT ON COLUMN influencers.commission_pct_note IS
  'Why an operator pinned this athlete''s commission rate. Free text, shown in the admin console.';
COMMENT ON COLUMN influencers.commission_pct_updated_at IS
  'When the commission override was last set or cleared.';

-- Same guard rail as the ladder: percentages, not multipliers.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'influencers_commission_pct_override_check'
  ) THEN
    ALTER TABLE influencers
      ADD CONSTRAINT influencers_commission_pct_override_check
      CHECK (commission_pct_override IS NULL OR (commission_pct_override >= 0 AND commission_pct_override <= 60));
  END IF;
END $$;
