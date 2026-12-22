-- 0007 · Receipts and ticket allocation (v0.3). Workplan R01–R04, T03, T05.
-- A receipt records money received from one customer. Allocations apply it to exact issued
-- invoice lines (one line per ticket). Money never moves silently: every change is a new
-- allocation or a linked reversal, and balances are derived from those entries. A receipt
-- never reposts invoice HST; only a reviewed advance (money received before the invoice)
-- records tax when received, and that tax is then deducted when the advance pays a line.
-- Amounts are integer cents. Bills (v0.4) will read ticket coverage from these entries.

-- ---------------------------------------------------------------------------
-- Settings → Receipts: who may reverse posted money, and the receipt number sequence.
-- ---------------------------------------------------------------------------
ALTER TABLE billing_settings
  ADD COLUMN reversal_policy text NOT NULL DEFAULT 'finance'
    CONSTRAINT billing_settings_reversal_policy CHECK (reversal_policy IN ('finance', 'administrator'));

INSERT INTO document_sequence (company_id, kind, prefix, next_value, pad)
  SELECT id, 'receipt', 'RC-', 1001, 4 FROM company ON CONFLICT DO NOTHING;

CREATE TABLE payment_method (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 100,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX payment_method_name_uq ON payment_method (company_id, lower(btrim(name)));
INSERT INTO payment_method (company_id, name, sort_order)
  SELECT c.id, m.name, m.ord FROM company c
  CROSS JOIN (VALUES ('EFT', 1), ('Cheque', 2), ('Interac e-Transfer', 3), ('Wire transfer', 4),
                     ('Cash', 5), ('Credit card', 6)) AS m (name, ord);

-- Lets an allocation prove, in the database, that its line belongs to its invoice, customer and ticket.
ALTER TABLE invoice_line
  ADD CONSTRAINT invoice_line_allocation_uq UNIQUE (company_id, id, invoice_id, customer_id, workslip_id);

-- ---------------------------------------------------------------------------
-- Receipts (R01). Posted directly with a company number; corrected only by reversal.
-- ---------------------------------------------------------------------------
CREATE TABLE receipt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  number text NOT NULL,
  status text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  received_on date NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  currency char(3) NOT NULL DEFAULT 'CAD' CHECK (currency = 'CAD'),
  payment_method_id uuid NOT NULL,
  -- The method's name when posted, as printed on the receipt.
  method_name text NOT NULL,
  reference text,
  note text,
  remittance_file_id uuid,
  -- Given when the reference repeats an earlier receipt and staff confirm it is a new payment.
  duplicate_reason text,
  -- T03: what the unapplied money is. 'review' until a tax reviewer decides.
  unapplied_treatment text NOT NULL DEFAULT 'review' CHECK (
    unapplied_treatment IN ('review', 'advance', 'deposit', 'overpayment')),
  treatment_reason text,
  treatment_by text REFERENCES auth_user (id),
  treatment_at timestamptz,
  -- A taxable advance: the money and the HST recognized when it was received.
  advance_cents bigint NOT NULL DEFAULT 0 CHECK (advance_cents >= 0),
  advance_tax_cents bigint NOT NULL DEFAULT 0 CHECK (advance_tax_cents >= 0),
  advance_tax_code text,
  advance_tax_rate numeric(7, 5),
  -- After an advance receipt is reversed: keep or reverse the HST still reported on it.
  advance_review text CHECK (advance_review IN ('keep', 'reverse')),
  advance_review_reason text,
  advance_review_by text REFERENCES auth_user (id),
  advance_review_at timestamptz,
  posted_by text NOT NULL REFERENCES auth_user (id),
  posted_at timestamptz NOT NULL DEFAULT now(),
  reversed_on date,
  reversal_reason text,
  reversed_by text REFERENCES auth_user (id),
  reversed_at timestamptz,
  revision integer NOT NULL DEFAULT 1,
  CONSTRAINT receipt_number_uq UNIQUE (company_id, number),
  CONSTRAINT receipt_reversal_complete CHECK (
    status <> 'reversed'
    OR (reversed_on IS NOT NULL AND reversed_at IS NOT NULL AND reversed_by IS NOT NULL
        AND length(btrim(coalesce(reversal_reason, ''))) > 0 AND reversed_on >= received_on)),
  CONSTRAINT receipt_treatment_documented CHECK (
    unapplied_treatment = 'review'
    OR (length(btrim(coalesce(treatment_reason, ''))) > 0 AND treatment_by IS NOT NULL AND treatment_at IS NOT NULL)),
  CONSTRAINT receipt_advance_consistent CHECK (
    (advance_cents = 0 AND advance_tax_cents = 0 AND advance_tax_code IS NULL)
    OR (unapplied_treatment = 'advance' AND advance_cents > 0 AND advance_tax_cents <= advance_cents
        AND advance_tax_code IS NOT NULL AND advance_tax_rate IS NOT NULL AND advance_cents <= amount_cents)),
  CONSTRAINT receipt_advance_review_reason CHECK (
    advance_review IS NULL
    OR (length(btrim(coalesce(advance_review_reason, ''))) > 0 AND advance_review_by IS NOT NULL)),
  FOREIGN KEY (company_id, customer_id) REFERENCES customer (company_id, id),
  FOREIGN KEY (company_id, payment_method_id) REFERENCES payment_method (company_id, id),
  FOREIGN KEY (company_id, remittance_file_id) REFERENCES stored_file (company_id, id),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, customer_id)
);
CREATE INDEX receipt_customer_idx ON receipt (company_id, customer_id, received_on);
CREATE INDEX receipt_reference_idx ON receipt (company_id, lower(btrim(reference))) WHERE reference IS NOT NULL;

-- Posted facts never change. Allowed: posted → reversed (once), the unapplied-money decision
-- (an advance is final), and the decision on HST left on a reversed advance (once).
CREATE FUNCTION receipt_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.company_id, NEW.customer_id, NEW.number, NEW.received_on, NEW.amount_cents, NEW.currency,
      NEW.payment_method_id, NEW.method_name, NEW.reference, NEW.note, NEW.remittance_file_id,
      NEW.duplicate_reason, NEW.posted_by, NEW.posted_at)
     IS DISTINCT FROM
     (OLD.company_id, OLD.customer_id, OLD.number, OLD.received_on, OLD.amount_cents, OLD.currency,
      OLD.payment_method_id, OLD.method_name, OLD.reference, OLD.note, OLD.remittance_file_id,
      OLD.duplicate_reason, OLD.posted_by, OLD.posted_at) THEN
    RAISE EXCEPTION 'A posted receipt cannot be changed. Reverse it and record it again.'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'reversed' AND (NEW.status, NEW.reversed_on, NEW.reversal_reason, NEW.reversed_by, NEW.reversed_at)
     IS DISTINCT FROM (OLD.status, OLD.reversed_on, OLD.reversal_reason, OLD.reversed_by, OLD.reversed_at) THEN
    RAISE EXCEPTION 'This receipt was already reversed' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.unapplied_treatment = 'advance'
     AND (NEW.unapplied_treatment, NEW.advance_cents, NEW.advance_tax_cents, NEW.advance_tax_code, NEW.advance_tax_rate,
          NEW.treatment_reason, NEW.treatment_by, NEW.treatment_at)
       IS DISTINCT FROM
         (OLD.unapplied_treatment, OLD.advance_cents, OLD.advance_tax_cents, OLD.advance_tax_code, OLD.advance_tax_rate,
          OLD.treatment_reason, OLD.treatment_by, OLD.treatment_at) THEN
    RAISE EXCEPTION 'An advance has HST recorded and cannot be reclassified' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.advance_review IS NOT NULL
     AND (NEW.advance_review, NEW.advance_review_reason, NEW.advance_review_by, NEW.advance_review_at)
       IS DISTINCT FROM (OLD.advance_review, OLD.advance_review_reason, OLD.advance_review_by, OLD.advance_review_at) THEN
    RAISE EXCEPTION 'The HST decision for this advance was already made' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER receipt_protect BEFORE UPDATE ON receipt FOR EACH ROW EXECUTE FUNCTION receipt_protect();
CREATE TRIGGER receipt_protect_delete BEFORE DELETE ON receipt
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- Allocations (R02): receipt money applied to one issued line (one ticket). Append-only.
-- ---------------------------------------------------------------------------
CREATE TABLE receipt_allocation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  receipt_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  invoice_line_id uuid NOT NULL,
  workslip_id uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  -- The date the money counts against the ticket (the received date, or the day it was applied later).
  applied_on date NOT NULL,
  -- Part of this money that came from a taxable advance, and the advance HST it used up.
  advance_cents bigint NOT NULL DEFAULT 0 CHECK (advance_cents >= 0),
  advance_tax_cents bigint NOT NULL DEFAULT 0 CHECK (advance_tax_cents >= 0),
  moved_from_allocation_id uuid,
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (advance_cents <= amount_cents AND advance_tax_cents <= advance_cents),
  FOREIGN KEY (company_id, receipt_id, customer_id) REFERENCES receipt (company_id, id, customer_id),
  FOREIGN KEY (company_id, invoice_line_id, invoice_id, customer_id, workslip_id)
    REFERENCES invoice_line (company_id, id, invoice_id, customer_id, workslip_id),
  UNIQUE (company_id, id)
);
ALTER TABLE receipt_allocation ADD FOREIGN KEY (company_id, moved_from_allocation_id)
  REFERENCES receipt_allocation (company_id, id);
CREATE INDEX receipt_allocation_receipt_idx ON receipt_allocation (receipt_id);
CREATE INDEX receipt_allocation_line_idx ON receipt_allocation (invoice_line_id);
CREATE INDEX receipt_allocation_workslip_idx ON receipt_allocation (company_id, workslip_id);
CREATE INDEX receipt_allocation_invoice_idx ON receipt_allocation (invoice_id);

-- ---------------------------------------------------------------------------
-- Reversals (R03): all or part of one allocation, with a reason. Append-only.
-- ---------------------------------------------------------------------------
CREATE TABLE allocation_reversal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  allocation_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  invoice_line_id uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  reversed_on date NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  kind text NOT NULL CHECK (kind IN ('reversal', 'move', 'receipt_reversed', 'invoice_credited')),
  advance_cents bigint NOT NULL DEFAULT 0 CHECK (advance_cents >= 0),
  advance_tax_cents bigint NOT NULL DEFAULT 0 CHECK (advance_tax_cents >= 0),
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, allocation_id) REFERENCES receipt_allocation (company_id, id),
  FOREIGN KEY (company_id, receipt_id) REFERENCES receipt (company_id, id),
  FOREIGN KEY (company_id, invoice_line_id) REFERENCES invoice_line (company_id, id),
  UNIQUE (company_id, id)
);
CREATE INDEX allocation_reversal_allocation_idx ON allocation_reversal (allocation_id);
CREATE INDEX allocation_reversal_receipt_idx ON allocation_reversal (receipt_id);

-- No over-application: a line never receives more than its gross, a receipt never gives more
-- than it received, money only goes to issued lines of a posted receipt's own customer.
CREATE FUNCTION receipt_allocation_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line_status text;
  line_gross bigint;
  r_status text;
  r_amount bigint;
  r_received date;
  line_applied bigint;
  receipt_applied bigint;
BEGIN
  SELECT status, gross_cents INTO line_status, line_gross
    FROM invoice_line WHERE id = NEW.invoice_line_id AND company_id = NEW.company_id FOR UPDATE;
  IF line_status IS DISTINCT FROM 'issued' THEN
    RAISE EXCEPTION 'Money can only be applied to a ticket on an issued invoice' USING ERRCODE = 'check_violation';
  END IF;
  SELECT status, amount_cents, received_on INTO r_status, r_amount, r_received
    FROM receipt WHERE id = NEW.receipt_id AND company_id = NEW.company_id FOR UPDATE;
  IF r_status IS DISTINCT FROM 'posted' THEN
    RAISE EXCEPTION 'A reversed receipt cannot be applied' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.applied_on < r_received THEN
    RAISE EXCEPTION 'Money cannot be applied before it was received' USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(a.amount_cents - coalesce((SELECT sum(v.amount_cents) FROM allocation_reversal v
                                                 WHERE v.allocation_id = a.id), 0)), 0)
    INTO line_applied FROM receipt_allocation a WHERE a.invoice_line_id = NEW.invoice_line_id;
  IF line_applied + NEW.amount_cents > line_gross THEN
    RAISE EXCEPTION 'This would apply more than the ticket''s total' USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(a.amount_cents - coalesce((SELECT sum(v.amount_cents) FROM allocation_reversal v
                                                 WHERE v.allocation_id = a.id), 0)), 0)
    INTO receipt_applied FROM receipt_allocation a WHERE a.receipt_id = NEW.receipt_id;
  IF receipt_applied + NEW.amount_cents > r_amount THEN
    RAISE EXCEPTION 'This would apply more than the receipt''s amount' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER receipt_allocation_check BEFORE INSERT ON receipt_allocation
  FOR EACH ROW EXECUTE FUNCTION receipt_allocation_check();
CREATE TRIGGER receipt_allocation_immutable BEFORE UPDATE ON receipt_allocation
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER receipt_allocation_protect_delete BEFORE DELETE ON receipt_allocation
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- No double reversal: an allocation can be reversed at most up to its amount.
CREATE FUNCTION allocation_reversal_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a_amount bigint;
  a_receipt uuid;
  a_line uuid;
  a_applied date;
  a_adv bigint;
  a_adv_tax bigint;
  done bigint;
  done_adv bigint;
  done_adv_tax bigint;
BEGIN
  SELECT amount_cents, receipt_id, invoice_line_id, applied_on, advance_cents, advance_tax_cents
    INTO a_amount, a_receipt, a_line, a_applied, a_adv, a_adv_tax
    FROM receipt_allocation WHERE id = NEW.allocation_id AND company_id = NEW.company_id FOR UPDATE;
  IF a_amount IS NULL OR a_receipt <> NEW.receipt_id OR a_line <> NEW.invoice_line_id THEN
    RAISE EXCEPTION 'The reversal does not match its allocation' USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(sum(amount_cents), 0), coalesce(sum(advance_cents), 0), coalesce(sum(advance_tax_cents), 0)
    INTO done, done_adv, done_adv_tax FROM allocation_reversal WHERE allocation_id = NEW.allocation_id;
  IF done + NEW.amount_cents > a_amount THEN
    RAISE EXCEPTION 'This allocation has already been reversed' USING ERRCODE = 'check_violation';
  END IF;
  IF done_adv + NEW.advance_cents > a_adv OR done_adv_tax + NEW.advance_tax_cents > a_adv_tax THEN
    RAISE EXCEPTION 'The advance part of this allocation has already been restored' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.reversed_on < a_applied THEN
    RAISE EXCEPTION 'A reversal cannot be dated before the money was applied' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER allocation_reversal_check BEFORE INSERT ON allocation_reversal
  FOR EACH ROW EXECUTE FUNCTION allocation_reversal_check();
CREATE TRIGGER allocation_reversal_immutable BEFORE UPDATE ON allocation_reversal
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER allocation_reversal_protect_delete BEFORE DELETE ON allocation_reversal
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- Customer receipt PDFs (R04): version 1 when posted; a new version after each later change.
-- Every version is kept.
-- ---------------------------------------------------------------------------
CREATE TABLE receipt_document (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  receipt_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  file_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT receipt_document_version_uq UNIQUE (receipt_id, version),
  FOREIGN KEY (company_id, receipt_id) REFERENCES receipt (company_id, id),
  FOREIGN KEY (company_id, file_id) REFERENCES stored_file (company_id, id)
);
CREATE TRIGGER receipt_document_immutable BEFORE UPDATE ON receipt_document
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER receipt_document_protect_delete BEFORE DELETE ON receipt_document
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- Sales tax events for advances (T03). An advance records HST when received; when its money
-- pays an issued line, the HST already reported is deducted from that line's event total, so
-- the line's tax is reported once in total ($13 in March, $117 in April, $130 overall).
-- ---------------------------------------------------------------------------
ALTER TABLE sales_tax_event DROP CONSTRAINT sales_tax_event_event_type_check;
ALTER TABLE sales_tax_event
  ALTER COLUMN invoice_id DROP NOT NULL,
  ALTER COLUMN invoice_line_id DROP NOT NULL,
  ALTER COLUMN workslip_id DROP NOT NULL,
  ADD COLUMN receipt_id uuid,
  ADD COLUMN allocation_id uuid,
  ADD COLUMN allocation_reversal_id uuid,
  ADD CONSTRAINT sales_tax_event_type_known CHECK (event_type IN (
    'invoice_issued', 'credit_note', 'receipt_advance', 'advance_applied', 'advance_restored', 'advance_cancelled')),
  ADD CONSTRAINT sales_tax_event_line_complete CHECK (
    (invoice_line_id IS NULL) = (invoice_id IS NULL) AND (invoice_line_id IS NULL) = (workslip_id IS NULL)),
  ADD CONSTRAINT sales_tax_event_links CHECK (
    CASE event_type
      WHEN 'invoice_issued' THEN invoice_line_id IS NOT NULL AND receipt_id IS NULL
      WHEN 'credit_note' THEN invoice_line_id IS NOT NULL AND receipt_id IS NULL
      WHEN 'receipt_advance' THEN receipt_id IS NOT NULL AND invoice_line_id IS NULL
      WHEN 'advance_cancelled' THEN receipt_id IS NOT NULL AND invoice_line_id IS NULL
      WHEN 'advance_applied' THEN receipt_id IS NOT NULL AND allocation_id IS NOT NULL AND invoice_line_id IS NOT NULL
      WHEN 'advance_restored' THEN receipt_id IS NOT NULL AND allocation_reversal_id IS NOT NULL
                                   AND invoice_line_id IS NOT NULL
      ELSE false
    END),
  ADD FOREIGN KEY (company_id, receipt_id) REFERENCES receipt (company_id, id),
  ADD FOREIGN KEY (company_id, allocation_id) REFERENCES receipt_allocation (company_id, id),
  ADD FOREIGN KEY (company_id, allocation_reversal_id) REFERENCES allocation_reversal (company_id, id);
CREATE INDEX sales_tax_event_receipt_idx ON sales_tax_event (receipt_id) WHERE receipt_id IS NOT NULL;

-- Cumulative checks: a line's recognized tax stays between zero and the line's tax; an
-- advance's remaining tax stays between zero and the tax recorded when it was received.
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
    FROM tax_reporting_period WHERE id = NEW.reporting_period_id AND company_id = NEW.company_id;
  IF p_status IS DISTINCT FROM 'open' OR NEW.tax_date < p_start OR NEW.tax_date > p_end THEN
    RAISE EXCEPTION 'The tax date must fall in an open GST/HST reporting period' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
