-- 0009 · GST/HST returns (v0.5). Workplan T05–T07.
-- The worksheet is calculated from the sales and purchase tax events already recorded, plus a
-- limited register of entries from outside the app (other revenue, other input tax credits,
-- adjustments, instalments). A finance reviewer approves and locks a version; the locked version,
-- its PDF and CSV never change. Filing and payment happen outside the app and are recorded after.
-- Additive only: existing records are untouched.

-- ---------------------------------------------------------------------------
-- Retention (T07): keep tax records at least six years from the end of the year they relate to.
-- ---------------------------------------------------------------------------
ALTER TABLE company_tax_profile
  ADD COLUMN retention_years integer NOT NULL DEFAULT 6
    CONSTRAINT tax_profile_retention_minimum CHECK (retention_years BETWEEN 6 AND 99);

-- ---------------------------------------------------------------------------
-- Period close state. Outside records must be reconciled to the company's books, or confirmed
-- as none, before the period can be locked.
-- ---------------------------------------------------------------------------
ALTER TABLE tax_reporting_period
  ADD COLUMN outside_status text NOT NULL DEFAULT 'pending'
    CONSTRAINT tax_period_outside_status_known CHECK (outside_status IN ('pending', 'reconciled', 'none')),
  ADD COLUMN outside_books_sales_cents bigint,
  ADD COLUMN outside_books_tax_cents bigint,
  ADD COLUMN outside_books_itc_cents bigint,
  ADD COLUMN outside_note text,
  ADD COLUMN outside_by text REFERENCES auth_user (id),
  ADD COLUMN outside_at timestamptz,
  ADD COLUMN locked_at timestamptz,
  ADD COLUMN locked_by text REFERENCES auth_user (id),
  ADD COLUMN revision integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT tax_period_outside_decided CHECK (
    outside_status = 'pending' OR (outside_by IS NOT NULL AND outside_at IS NOT NULL)),
  ADD CONSTRAINT tax_period_books_totals CHECK (
    outside_status <> 'reconciled' OR (outside_books_sales_cents IS NOT NULL
      AND outside_books_tax_cents IS NOT NULL AND outside_books_itc_cents IS NOT NULL)),
  ADD CONSTRAINT tax_period_locked_by CHECK ((status = 'locked') = (locked_at IS NOT NULL AND locked_by IS NOT NULL));

-- ---------------------------------------------------------------------------
-- Return versions (T07). Each approval stores the line values, control totals, an evidence index
-- and the PDF and CSV made at that moment. A version can be withdrawn ("unlocked") only before a
-- filing is recorded, by an administrator with a reason; it is kept, never changed.
-- ---------------------------------------------------------------------------
CREATE TABLE tax_return_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  reporting_period_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  method text NOT NULL CHECK (method = 'regular'),
  lines jsonb NOT NULL,
  control jsonb NOT NULL,
  evidence jsonb NOT NULL,
  fingerprint text NOT NULL,
  pdf_file_id uuid NOT NULL,
  csv_file_id uuid NOT NULL,
  approval_note text,
  approved_by text NOT NULL REFERENCES auth_user (id),
  approved_at timestamptz NOT NULL DEFAULT now(),
  unlocked_at timestamptz,
  unlocked_by text REFERENCES auth_user (id),
  unlock_reason text,
  CHECK ((unlocked_at IS NULL) = (unlocked_by IS NULL)),
  CHECK (unlocked_at IS NULL OR length(btrim(coalesce(unlock_reason, ''))) > 0),
  CONSTRAINT tax_return_version_number_uq UNIQUE (company_id, reporting_period_id, version),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, reporting_period_id) REFERENCES tax_reporting_period (company_id, id),
  FOREIGN KEY (company_id, pdf_file_id) REFERENCES stored_file (company_id, id),
  FOREIGN KEY (company_id, csv_file_id) REFERENCES stored_file (company_id, id)
);
-- At most one version in force per period.
CREATE UNIQUE INDEX tax_return_version_current_uq ON tax_return_version (company_id, reporting_period_id)
  WHERE unlocked_at IS NULL;

-- ---------------------------------------------------------------------------
-- Filing and payment records, entered after filing outside the app.
-- ---------------------------------------------------------------------------
CREATE TABLE tax_filing_record (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  reporting_period_id uuid NOT NULL,
  return_version_id uuid NOT NULL,
  filed_on date NOT NULL,
  method text NOT NULL CHECK (method IN ('netfile', 'my_business_account', 'represent_a_client', 'efile', 'telefile', 'paper', 'other')),
  confirmation text NOT NULL CHECK (length(btrim(confirmation)) > 0),
  note text,
  revision integer NOT NULL DEFAULT 1,
  recorded_by text NOT NULL REFERENCES auth_user (id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tax_filing_record_version_uq UNIQUE (company_id, return_version_id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, reporting_period_id) REFERENCES tax_reporting_period (company_id, id),
  FOREIGN KEY (company_id, return_version_id) REFERENCES tax_return_version (company_id, id)
);

CREATE TABLE tax_remittance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  reporting_period_id uuid NOT NULL,
  return_version_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('payment', 'refund')),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  paid_on date NOT NULL,
  reference text NOT NULL CHECK (length(btrim(reference)) > 0),
  note text,
  status text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'withdrawn')),
  withdrawn_by text REFERENCES auth_user (id),
  withdrawn_at timestamptz,
  withdrawn_reason text,
  recorded_by text NOT NULL REFERENCES auth_user (id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL AND withdrawn_by IS NOT NULL
    AND length(btrim(coalesce(withdrawn_reason, ''))) > 0)),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, reporting_period_id) REFERENCES tax_reporting_period (company_id, id),
  FOREIGN KEY (company_id, return_version_id) REFERENCES tax_return_version (company_id, id)
);

-- ---------------------------------------------------------------------------
-- Entries from outside the app (T07): a tax register only, no payment workflow. Each needs a
-- source reference, the period, evidence and a reviewer's acceptance. A reference is used once
-- per kind. CSV imports are remembered by file so a replay changes nothing.
-- ---------------------------------------------------------------------------
CREATE TABLE tax_external_import (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  reporting_period_id uuid NOT NULL,
  file_id uuid NOT NULL,
  file_sha256 text NOT NULL,
  file_name text NOT NULL,
  rows_total integer NOT NULL,
  rows_added integer NOT NULL,
  rows_skipped integer NOT NULL,
  imported_by text NOT NULL REFERENCES auth_user (id),
  imported_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tax_external_import_file_uq UNIQUE (company_id, reporting_period_id, file_sha256),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, reporting_period_id) REFERENCES tax_reporting_period (company_id, id),
  FOREIGN KEY (company_id, file_id) REFERENCES stored_file (company_id, id)
);

CREATE TABLE tax_external_entry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  reporting_period_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('other_sales', 'other_itc', 'prior_itc', 'addition', 'deduction',
    'bad_debt', 'bad_debt_recovery', 'instalment', 'rebate', 'line_205', 'line_405')),
  reference text NOT NULL CHECK (length(btrim(reference)) > 0),
  -- Upper case without spaces, so "inv 12" and "INV12" are the same reference.
  reference_key text NOT NULL CHECK (length(reference_key) > 0),
  entry_date date NOT NULL,
  description text NOT NULL CHECK (length(btrim(description)) > 0),
  base_cents bigint NOT NULL DEFAULT 0 CHECK (base_cents >= 0),
  tax_cents bigint NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  related_invoice_id uuid,
  related_period_id uuid,
  evidence_file_id uuid,
  evidence_note text,
  source text NOT NULL CHECK (source IN ('manual', 'csv')),
  import_id uuid,
  status text NOT NULL DEFAULT 'entered' CHECK (status IN ('entered', 'accepted', 'withdrawn')),
  entered_by text NOT NULL REFERENCES auth_user (id),
  entered_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by text REFERENCES auth_user (id),
  reviewed_at timestamptz,
  review_note text,
  withdrawn_by text REFERENCES auth_user (id),
  withdrawn_at timestamptz,
  withdrawn_reason text,
  revision integer NOT NULL DEFAULT 1,
  CONSTRAINT tax_external_entry_amounts CHECK (
    CASE WHEN kind = 'other_sales' THEN base_cents > 0 OR tax_cents > 0
         WHEN kind = 'other_itc' THEN tax_cents > 0
         ELSE tax_cents > 0 AND base_cents = 0 END),
  CONSTRAINT tax_external_entry_evidence CHECK (
    evidence_file_id IS NOT NULL OR length(btrim(coalesce(evidence_note, ''))) > 0),
  CHECK ((source = 'csv') = (import_id IS NOT NULL)),
  CHECK (status = 'entered' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL) OR status = 'withdrawn'),
  CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL AND withdrawn_by IS NOT NULL
    AND length(btrim(coalesce(withdrawn_reason, ''))) > 0)),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, reporting_period_id) REFERENCES tax_reporting_period (company_id, id),
  FOREIGN KEY (company_id, related_period_id) REFERENCES tax_reporting_period (company_id, id),
  FOREIGN KEY (company_id, related_invoice_id) REFERENCES invoice (company_id, id),
  FOREIGN KEY (company_id, evidence_file_id) REFERENCES stored_file (company_id, id),
  FOREIGN KEY (company_id, import_id) REFERENCES tax_external_import (company_id, id)
);
CREATE UNIQUE INDEX tax_external_entry_reference_uq ON tax_external_entry (company_id, kind, reference_key)
  WHERE status <> 'withdrawn';
CREATE INDEX tax_external_entry_period_idx ON tax_external_entry (company_id, reporting_period_id);

-- ---------------------------------------------------------------------------
-- Reviews of flagged tax events ("Review:" notes, e.g. invoiced late or reported in a later
-- period). The event itself never changes; the review records who looked at it and why it stands.
-- ---------------------------------------------------------------------------
CREATE TABLE tax_event_review (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  sales_tax_event_id uuid,
  purchase_tax_event_id uuid,
  note text NOT NULL CHECK (length(btrim(note)) > 0),
  reviewed_by text NOT NULL REFERENCES auth_user (id),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((sales_tax_event_id IS NULL) <> (purchase_tax_event_id IS NULL)),
  CONSTRAINT tax_event_review_sales_uq UNIQUE (company_id, sales_tax_event_id),
  CONSTRAINT tax_event_review_purchase_uq UNIQUE (company_id, purchase_tax_event_id),
  FOREIGN KEY (company_id, sales_tax_event_id) REFERENCES sales_tax_event (company_id, id),
  FOREIGN KEY (company_id, purchase_tax_event_id) REFERENCES purchase_tax_event (company_id, id)
);

-- ---------------------------------------------------------------------------
-- Guard rails in the database.
-- ---------------------------------------------------------------------------

-- The status of the period a record belongs to, read with a share lock so a record cannot slip
-- into a period while it is being locked (the lock takes the row FOR UPDATE).
CREATE FUNCTION tax_period_status_shared(p_company uuid, p_period uuid) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM tax_reporting_period WHERE id = p_period AND company_id = p_company FOR SHARE;
  RETURN st;
END $$;

-- Outside entries change only by status (accept or withdraw), and only while the period is open.
CREATE FUNCTION tax_external_entry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - ARRAY['status', 'reviewed_by', 'reviewed_at', 'review_note', 'withdrawn_by',
          'withdrawn_at', 'withdrawn_reason', 'revision'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'reviewed_by', 'reviewed_at', 'review_note',
          'withdrawn_by', 'withdrawn_at', 'withdrawn_reason', 'revision']) THEN
      RAISE EXCEPTION 'Outside entries cannot be edited. Withdraw the entry and enter it again.'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.status = 'withdrawn' OR (OLD.status = 'accepted' AND NEW.status <> 'withdrawn') THEN
      RAISE EXCEPTION 'This outside entry was already decided' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF tax_period_status_shared(NEW.company_id, NEW.reporting_period_id) IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'The GST/HST period of this entry is locked' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tax_external_entry_guard BEFORE INSERT OR UPDATE ON tax_external_entry
  FOR EACH ROW EXECUTE FUNCTION tax_external_entry_guard();
CREATE TRIGGER tax_external_entry_protect_delete BEFORE DELETE ON tax_external_entry
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();
CREATE TRIGGER tax_external_import_immutable BEFORE UPDATE ON tax_external_import
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER tax_external_import_protect_delete BEFORE DELETE ON tax_external_import
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- A review is recorded once, while the event's period is open, and never changes.
CREATE FUNCTION tax_event_review_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  period uuid;
BEGIN
  IF NEW.sales_tax_event_id IS NOT NULL THEN
    SELECT reporting_period_id INTO period FROM sales_tax_event
      WHERE id = NEW.sales_tax_event_id AND company_id = NEW.company_id;
  ELSE
    SELECT reporting_period_id INTO period FROM purchase_tax_event
      WHERE id = NEW.purchase_tax_event_id AND company_id = NEW.company_id;
  END IF;
  IF tax_period_status_shared(NEW.company_id, period) IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'The GST/HST period of this entry is locked' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tax_event_review_check BEFORE INSERT ON tax_event_review
  FOR EACH ROW EXECUTE FUNCTION tax_event_review_check();
CREATE TRIGGER tax_event_review_immutable BEFORE UPDATE ON tax_event_review
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER tax_event_review_protect_delete BEFORE DELETE ON tax_event_review
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- A version never changes, except to be withdrawn once before any filing is recorded.
CREATE FUNCTION tax_return_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.unlocked_at IS NOT NULL OR NEW.unlocked_at IS NULL
     OR (to_jsonb(NEW) - ARRAY['unlocked_at', 'unlocked_by', 'unlock_reason'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['unlocked_at', 'unlocked_by', 'unlock_reason']) THEN
    RAISE EXCEPTION 'Approved GST/HST return versions are permanent and cannot be changed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM tax_filing_record WHERE return_version_id = OLD.id) THEN
    RAISE EXCEPTION 'This return was filed, so it cannot be unlocked' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tax_return_version_guard BEFORE UPDATE ON tax_return_version
  FOR EACH ROW EXECUTE FUNCTION tax_return_version_guard();
CREATE TRIGGER tax_return_version_protect_delete BEFORE DELETE ON tax_return_version
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- A filing is recorded against the version in force, of a locked period, and keeps that link.
CREATE FUNCTION tax_filing_record_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.company_id, NEW.reporting_period_id, NEW.return_version_id, NEW.recorded_by, NEW.recorded_at)
     IS DISTINCT FROM (OLD.company_id, OLD.reporting_period_id, OLD.return_version_id, OLD.recorded_by, OLD.recorded_at) THEN
    RAISE EXCEPTION 'A filing record stays with its return version' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM tax_return_version v JOIN tax_reporting_period p ON p.id = v.reporting_period_id
    WHERE v.id = NEW.return_version_id AND v.company_id = NEW.company_id
      AND v.reporting_period_id = NEW.reporting_period_id AND v.unlocked_at IS NULL AND p.status = 'locked'
  ) THEN
    RAISE EXCEPTION 'Record the filing against the approved, locked version of the period'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tax_filing_record_check BEFORE INSERT OR UPDATE ON tax_filing_record
  FOR EACH ROW EXECUTE FUNCTION tax_filing_record_check();
CREATE TRIGGER tax_filing_record_protect_delete BEFORE DELETE ON tax_filing_record
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- Payments and refunds are permanent; a mistaken one is withdrawn with a reason.
CREATE FUNCTION tax_remittance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'recorded' OR NEW.status <> 'withdrawn'
     OR (to_jsonb(NEW) - ARRAY['status', 'withdrawn_by', 'withdrawn_at', 'withdrawn_reason'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'withdrawn_by', 'withdrawn_at', 'withdrawn_reason']) THEN
    RAISE EXCEPTION 'tax_remittance records are permanent and cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tax_remittance_guard BEFORE UPDATE ON tax_remittance
  FOR EACH ROW EXECUTE FUNCTION tax_remittance_guard();
CREATE TRIGGER tax_remittance_protect_delete BEFORE DELETE ON tax_remittance
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- A locked period keeps its dates and outside-records decision. It reopens only when its version
-- is withdrawn before filing.
CREATE FUNCTION tax_period_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'locked' THEN
    IF (to_jsonb(NEW) - ARRAY['status', 'locked_at', 'locked_by', 'revision'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'locked_at', 'locked_by', 'revision']) THEN
      RAISE EXCEPTION 'A locked GST/HST period cannot be changed' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.status = 'open' AND EXISTS (
      SELECT 1 FROM tax_return_version WHERE reporting_period_id = OLD.id AND unlocked_at IS NULL) THEN
      RAISE EXCEPTION 'Withdraw the approved version before reopening the period' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF NEW.status = 'locked' AND OLD.status = 'open' AND NOT EXISTS (
    SELECT 1 FROM tax_return_version WHERE reporting_period_id = NEW.id AND unlocked_at IS NULL) THEN
    RAISE EXCEPTION 'A period is locked by approving a return version' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tax_period_guard BEFORE UPDATE ON tax_reporting_period
  FOR EACH ROW EXECUTE FUNCTION tax_period_guard();

-- Tax events now take a share lock on their period (see tax_period_status_shared), so an invoice
-- or credit claim racing a period lock either lands before the worksheet is read or is refused.
CREATE OR REPLACE FUNCTION sales_tax_event_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line_net bigint;
  line_tax bigint;
  adv bigint;
  adv_tax bigint;
  done_base bigint;
  done_tax bigint;
  p_start date;
  p_end date;
  p_status text;
BEGIN
  IF NEW.invoice_line_id IS NOT NULL THEN
    SELECT net_cents, tax_cents INTO line_net, line_tax
      FROM invoice_line WHERE id = NEW.invoice_line_id AND company_id = NEW.company_id FOR UPDATE;
    SELECT coalesce(sum(base_cents), 0), coalesce(sum(tax_cents), 0) INTO done_base, done_tax
      FROM sales_tax_event WHERE invoice_line_id = NEW.invoice_line_id;
    IF line_tax IS NULL OR done_tax + NEW.tax_cents > line_tax OR done_tax + NEW.tax_cents < 0
       OR done_base + NEW.base_cents > line_net OR done_base + NEW.base_cents < 0 THEN
      RAISE EXCEPTION 'Tax for this invoice line would be recognized more than once or below zero'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.receipt_id IS NOT NULL THEN
    SELECT advance_cents, advance_tax_cents INTO adv, adv_tax
      FROM receipt WHERE id = NEW.receipt_id AND company_id = NEW.company_id FOR UPDATE;
    SELECT coalesce(sum(base_cents), 0), coalesce(sum(tax_cents), 0) INTO done_base, done_tax
      FROM sales_tax_event WHERE receipt_id = NEW.receipt_id;
    IF adv IS NULL OR done_tax + NEW.tax_cents > adv_tax OR done_tax + NEW.tax_cents < 0
       OR done_base + NEW.base_cents > adv - adv_tax OR done_base + NEW.base_cents < 0 THEN
      RAISE EXCEPTION 'Tax for this advance would be recognized more than once or below zero'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  SELECT start_date, end_date, status INTO p_start, p_end, p_status
    FROM tax_reporting_period WHERE id = NEW.reporting_period_id AND company_id = NEW.company_id FOR SHARE;
  IF p_status IS DISTINCT FROM 'open' OR NEW.tax_date < p_start OR NEW.tax_date > p_end THEN
    RAISE EXCEPTION 'The tax date must fall in an open GST/HST reporting period' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION purchase_tax_event_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p_start date;
  p_end date;
  p_status text;
BEGIN
  SELECT start_date, end_date, status INTO p_start, p_end, p_status FROM tax_reporting_period
    WHERE id = NEW.reporting_period_id AND company_id = NEW.company_id FOR SHARE;
  IF p_status IS DISTINCT FROM 'open' OR NEW.tax_date < p_start OR NEW.tax_date > p_end THEN
    RAISE EXCEPTION 'The tax date must fall in an open GST/HST reporting period' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
