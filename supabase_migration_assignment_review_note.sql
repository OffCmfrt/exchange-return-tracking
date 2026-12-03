-- ============================================================================
-- Review note on assignments
-- ----------------------------------------------------------------------------
-- When an admin requests changes (or rejects) a submission, the reason text
-- was accepted by the review endpoint but never stored, so the athlete portal
-- could only show the raw CHANGES_REQUESTED status. This column carries the
-- human note verbatim to the athlete, per the domain spec
-- ("reason text sent verbatim to the athlete").
-- ============================================================================

ALTER TABLE assignments ADD COLUMN IF NOT EXISTS review_note TEXT;

COMMENT ON COLUMN assignments.review_note IS 'Admin note shown to the athlete on changes-requested/rejected reviews; cleared on resubmission';

-- Verify the adopted shape (paste back the result if this is not one row):
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_name = 'assignments' AND column_name = 'review_note';
