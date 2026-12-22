-- 0010 · GST/HST return preparation can be turned off for companies that prepare and file their
-- returns in other software (QuickBooks Online or similar). Additive only.
--
-- 'app'      : the worksheet, outside entries, approval and lock, filing and payment records (v0.5).
-- 'external' : the app still records sales tax and input tax credits and shows them by reporting
--              period, but no return is prepared, approved, filed or paid here.
--
-- Existing companies keep preparing returns in the app. Locked periods stay locked either way.

ALTER TABLE company_tax_profile
  ADD COLUMN return_mode text NOT NULL DEFAULT 'app'
    CONSTRAINT company_tax_profile_return_mode CHECK (return_mode IN ('app', 'external'));

-- New return work is refused in the database too while preparation is turned off. Triggers of
-- one kind fire in name order: "a_" puts this check ahead of the v0.5 guards, so the message
-- names the real reason.
CREATE FUNCTION require_returns_in_app() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  m text;
BEGIN
  SELECT return_mode INTO m FROM company_tax_profile WHERE company_id = NEW.company_id;
  IF m IS DISTINCT FROM 'app' THEN
    RAISE EXCEPTION 'GST/HST return preparation is turned off in Settings → GST/HST'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER a_tax_return_version_returns_in_app BEFORE INSERT ON tax_return_version
  FOR EACH ROW EXECUTE FUNCTION require_returns_in_app();
CREATE TRIGGER a_tax_filing_record_returns_in_app BEFORE INSERT ON tax_filing_record
  FOR EACH ROW EXECUTE FUNCTION require_returns_in_app();
CREATE TRIGGER a_tax_remittance_returns_in_app BEFORE INSERT ON tax_remittance
  FOR EACH ROW EXECUTE FUNCTION require_returns_in_app();
CREATE TRIGGER a_tax_external_entry_returns_in_app BEFORE INSERT ON tax_external_entry
  FOR EACH ROW EXECUTE FUNCTION require_returns_in_app();
