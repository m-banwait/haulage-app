-- v1.1 · Scans can be deleted while no workslip depends on them (no drafts made from them, and
-- their pages attached to no workslip). Additive only.
--
-- A deleted scan's readings stay, without what was read (the app clears their output first), so the
-- month's estimated cost, the monthly limit and Reports → Scanning still count what was spent.

ALTER TABLE scan_reading ALTER COLUMN submission_id DROP NOT NULL;
ALTER TABLE scan_reading DROP CONSTRAINT scan_reading_company_id_submission_id_fkey;
ALTER TABLE scan_reading ADD CONSTRAINT scan_reading_company_id_submission_id_fkey
  FOREIGN KEY (company_id, submission_id) REFERENCES scan_submission (company_id, id)
  ON DELETE SET NULL (submission_id);
