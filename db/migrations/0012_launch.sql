-- v1.0 · Company launch (L01–L05), opening balances at cutover, daily reconciliation, backup and
-- restore checks, and export rights. Additive only: no existing row changes meaning.

-- ---------------------------------------------------------------------------
-- Launch state per company. 'setup' until an Administrator records the go-live authorization.
-- ---------------------------------------------------------------------------
CREATE TABLE company_launch (
  company_id uuid PRIMARY KEY REFERENCES company (id) ON DELETE CASCADE,
  cutover_date date,
  status text NOT NULL DEFAULT 'setup' CHECK (status IN ('setup', 'live')),
  live_at timestamptz,
  live_by text REFERENCES auth_user (id),
  live_note text,
  checklist_hidden_at timestamptz,
  checklist_hidden_by text REFERENCES auth_user (id),
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text REFERENCES auth_user (id),
  CONSTRAINT company_launch_live_complete CHECK (
    status <> 'live' OR (live_at IS NOT NULL AND live_by IS NOT NULL AND cutover_date IS NOT NULL))
);

-- Business, accountant, filing and deployment checks someone signed. Append-only: the latest row
-- for an item is its state, and every earlier decision stays readable.
CREATE TABLE launch_signoff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  item text NOT NULL CHECK (item ~ '^[a-z0-9_]{2,60}$'),
  outcome text NOT NULL CHECK (outcome IN ('done', 'not_applicable', 'reopened')),
  note text,
  signed_by text NOT NULL REFERENCES auth_user (id),
  signed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT launch_signoff_note_needed CHECK (outcome = 'done' OR length(btrim(coalesce(note, ''))) > 0)
);
CREATE INDEX launch_signoff_item_idx ON launch_signoff (company_id, item, signed_at DESC);
CREATE TRIGGER launch_signoff_immutable BEFORE UPDATE ON launch_signoff
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER launch_signoff_protect_delete BEFORE DELETE ON launch_signoff
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- L05: who owns each kind of open item after launch.
CREATE TABLE launch_owner (
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  area text NOT NULL CHECK (area IN ('tax_items', 'unpaid_work', 'unmatched_receipts', 'backups', 'period_close')),
  user_id text NOT NULL REFERENCES auth_user (id),
  set_by text NOT NULL REFERENCES auth_user (id),
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, area)
);

-- L05: the daily reconciliation through the first reporting period. Figures are the app's own
-- totals, each worked out two independent ways; a difference needs an explanation.
CREATE TABLE daily_reconciliation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  check_date date NOT NULL,
  figures jsonb NOT NULL,
  difference_cents bigint NOT NULL CHECK (difference_cents >= 0),
  note text,
  recorded_by text NOT NULL REFERENCES auth_user (id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT daily_reconciliation_explained CHECK (difference_cents = 0 OR length(btrim(coalesce(note, ''))) > 0),
  CONSTRAINT daily_reconciliation_one_per_day UNIQUE (company_id, check_date)
);
CREATE TRIGGER daily_reconciliation_immutable BEFORE UPDATE ON daily_reconciliation
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER daily_reconciliation_protect_delete BEFORE DELETE ON daily_reconciliation
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- L02 · Opening balances. Each file is posted once (by its fingerprint) and each original ticket
-- or payment once (by its source key). Opening invoices keep their original number and date.
-- ---------------------------------------------------------------------------
CREATE TABLE opening_batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  file_name text NOT NULL,
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  cutover_date date NOT NULL,
  row_count integer NOT NULL CHECK (row_count > 0),
  totals jsonb NOT NULL,
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'verified')),
  posted_by text NOT NULL REFERENCES auth_user (id),
  posted_at timestamptz NOT NULL DEFAULT now(),
  verified_by text REFERENCES auth_user (id),
  verified_at timestamptz,
  verify_note text,
  CONSTRAINT opening_batch_verified_complete CHECK (
    (status = 'verified') = (verified_at IS NOT NULL AND verified_by IS NOT NULL)),
  CONSTRAINT opening_batch_file_uq UNIQUE (company_id, file_sha256),
  UNIQUE (company_id, id)
);
CREATE TRIGGER opening_batch_protect_delete BEFORE DELETE ON opening_batch
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

CREATE TABLE opening_item (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  batch_id uuid NOT NULL,
  row_no integer NOT NULL CHECK (row_no > 0),
  kind text NOT NULL CHECK (kind IN ('ticket', 'unapplied_cash')),
  source_key text NOT NULL CHECK (length(source_key) > 0),
  customer_id uuid NOT NULL,
  workslip_id uuid,
  invoice_id uuid,
  invoice_line_id uuid,
  receipt_id uuid,
  original_invoice text,
  original_reference text,
  gross_cents bigint NOT NULL CHECK (gross_cents > 0),
  tax_cents bigint NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  paid_cents bigint NOT NULL DEFAULT 0 CHECK (paid_cents >= 0 AND paid_cents <= gross_cents),
  tax_reported_before boolean NOT NULL,
  payee_status text CHECK (payee_status IN ('not_paid', 'paid')),
  CONSTRAINT opening_item_ticket_complete CHECK (
    kind <> 'ticket' OR (workslip_id IS NOT NULL AND invoice_id IS NOT NULL AND invoice_line_id IS NOT NULL
                         AND payee_status IS NOT NULL)),
  CONSTRAINT opening_item_cash_complete CHECK (kind <> 'unapplied_cash' OR (receipt_id IS NOT NULL AND tax_cents = 0)),
  CONSTRAINT opening_item_source_uq UNIQUE (company_id, source_key),
  FOREIGN KEY (company_id, batch_id) REFERENCES opening_batch (company_id, id),
  FOREIGN KEY (company_id, customer_id) REFERENCES customer (company_id, id),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES invoice (company_id, id),
  FOREIGN KEY (company_id, invoice_line_id) REFERENCES invoice_line (company_id, id),
  FOREIGN KEY (company_id, receipt_id) REFERENCES receipt (company_id, id)
);
CREATE INDEX opening_item_batch_idx ON opening_item (batch_id, row_no);
CREATE INDEX opening_item_workslip_idx ON opening_item (company_id, workslip_id);
CREATE TRIGGER opening_item_immutable BEFORE UPDATE ON opening_item
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER opening_item_protect_delete BEFORE DELETE ON opening_item
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- Where a document came from. 'opening' = brought in from the previous system at cutover.
ALTER TABLE invoice ADD COLUMN origin text NOT NULL DEFAULT 'app'
  CONSTRAINT invoice_origin CHECK (origin IN ('app', 'opening'));
ALTER TABLE receipt ADD COLUMN origin text NOT NULL DEFAULT 'app'
  CONSTRAINT receipt_origin CHECK (origin IN ('app', 'opening'));
-- GST/HST already reported in the previous system's returns for this line. It counts as recognized,
-- so the app never reports it again, and a later credit note can still reverse it once.
ALTER TABLE invoice_line
  ADD COLUMN reported_before_base_cents bigint NOT NULL DEFAULT 0 CHECK (reported_before_base_cents >= 0),
  ADD COLUMN reported_before_tax_cents bigint NOT NULL DEFAULT 0 CHECK (reported_before_tax_cents >= 0);

CREATE FUNCTION origin_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) ->> 'origin' IS DISTINCT FROM to_jsonb(OLD) ->> 'origin'
     OR to_jsonb(NEW) ->> 'reported_before_base_cents' IS DISTINCT FROM to_jsonb(OLD) ->> 'reported_before_base_cents'
     OR to_jsonb(NEW) ->> 'reported_before_tax_cents' IS DISTINCT FROM to_jsonb(OLD) ->> 'reported_before_tax_cents' THEN
    RAISE EXCEPTION 'Where a record came from cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER a_invoice_origin_fixed BEFORE UPDATE ON invoice FOR EACH ROW EXECUTE FUNCTION origin_fixed();
CREATE TRIGGER a_receipt_origin_fixed BEFORE UPDATE ON receipt FOR EACH ROW EXECUTE FUNCTION origin_fixed();
CREATE TRIGGER a_invoice_line_origin_fixed BEFORE UPDATE ON invoice_line FOR EACH ROW EXECUTE FUNCTION origin_fixed();

-- Same rule as v0.5, with tax reported before cutover counted as already recognized.
CREATE OR REPLACE FUNCTION sales_tax_event_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line_net bigint;
  line_tax bigint;
  before_base bigint;
  before_tax bigint;
  adv bigint;
  adv_tax bigint;
  done_base bigint;
  done_tax bigint;
  p_start date;
  p_end date;
  p_status text;
BEGIN
  IF NEW.invoice_line_id IS NOT NULL THEN
    SELECT net_cents, tax_cents, reported_before_base_cents, reported_before_tax_cents
      INTO line_net, line_tax, before_base, before_tax
      FROM invoice_line WHERE id = NEW.invoice_line_id AND company_id = NEW.company_id FOR UPDATE;
    SELECT coalesce(sum(base_cents), 0) + coalesce(before_base, 0), coalesce(sum(tax_cents), 0) + coalesce(before_tax, 0)
      INTO done_base, done_tax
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

-- ---------------------------------------------------------------------------
-- Export rights (Settings → Exports). 'viewers': anyone who can see a report can download it.
-- 'administrators': only Administrators download financial CSV files and packages.
-- ---------------------------------------------------------------------------
ALTER TABLE company ADD COLUMN export_policy text NOT NULL DEFAULT 'viewers'
  CONSTRAINT company_export_policy CHECK (export_policy IN ('viewers', 'administrators'));

-- ---------------------------------------------------------------------------
-- Backups and restore checks for this installation (all companies). Written by the backup and
-- restore-check tools; read by Settings → Backups. Never contains file contents.
-- ---------------------------------------------------------------------------
CREATE TABLE backup_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('backup', 'restore_check', 'restore')),
  ok boolean NOT NULL,
  backup_name text NOT NULL CHECK (backup_name ~ '^[A-Za-z0-9._-]{1,120}$'),
  database_bytes bigint CHECK (database_bytes IS NULL OR database_bytes >= 0),
  files_bytes bigint CHECK (files_bytes IS NULL OR files_bytes >= 0),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX backup_run_recent_idx ON backup_run (kind, recorded_at DESC);
