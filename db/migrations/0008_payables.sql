-- v0.4: driver and broker bills (B01–B05), purchase-side tax rules (T02), supplier invoices and
-- input tax credits (T04), supplier credit and debit notes (T05).
-- Additive only: existing companies keep all their records and receive the new defaults.

-- ---------------------------------------------------------------------------
-- Settings → Bills
-- ---------------------------------------------------------------------------
ALTER TABLE billing_settings
  ADD COLUMN pay_period text NOT NULL DEFAULT 'weekly'
    CHECK (pay_period IN ('weekly', 'biweekly', 'semimonthly', 'monthly')),
  -- First day of any one pay period; weekly and two-week periods repeat from it.
  ADD COLUMN pay_period_anchor date NOT NULL DEFAULT DATE '2026-01-05',
  ADD COLUMN payee_terms_days integer NOT NULL DEFAULT 14 CHECK (payee_terms_days BETWEEN 0 AND 365),
  ADD COLUMN bill_approval_policy text NOT NULL DEFAULT 'finance'
    CHECK (bill_approval_policy IN ('finance', 'administrator')),
  ADD COLUMN settlement_policy text NOT NULL DEFAULT 'finance'
    CHECK (settlement_policy IN ('finance', 'administrator')),
  -- When on, the person who approved a bill cannot also record its payment.
  ADD COLUMN settlement_second_person boolean NOT NULL DEFAULT false;

INSERT INTO document_sequence (company_id, kind, prefix, next_value, pad)
  SELECT id, 'driver_bill', 'DB-', 1001, 4 FROM company ON CONFLICT DO NOTHING;
INSERT INTO document_sequence (company_id, kind, prefix, next_value, pad)
  SELECT id, 'broker_bill', 'BB-', 1001, 4 FROM company ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Purchase-side GST/HST rule per payee (T02). Drivers who run a company truck are reviewed as a
-- driver service and are never zero-rated automatically. A broker may be zero-rated freight
-- (interlining) only with a written reason from a tax reviewer.
-- ---------------------------------------------------------------------------
ALTER TABLE driver
  ADD COLUMN purchase_tax_rule text NOT NULL DEFAULT 'standard' CHECK (purchase_tax_rule IN ('standard', 'review')),
  ADD COLUMN purchase_tax_reason text,
  ADD COLUMN purchase_tax_decided_by text REFERENCES auth_user (id),
  ADD COLUMN purchase_tax_decided_on date;
ALTER TABLE broker
  ADD COLUMN purchase_tax_rule text NOT NULL DEFAULT 'standard'
    CHECK (purchase_tax_rule IN ('standard', 'zero_rated_freight', 'review')),
  ADD COLUMN purchase_tax_reason text,
  ADD COLUMN purchase_tax_decided_by text REFERENCES auth_user (id),
  ADD COLUMN purchase_tax_decided_on date,
  ADD CONSTRAINT broker_zero_rated_reviewed CHECK (
    purchase_tax_rule <> 'zero_rated_freight'
    OR (purchase_tax_reason IS NOT NULL AND purchase_tax_decided_by IS NOT NULL));

-- ---------------------------------------------------------------------------
-- One durable pay obligation per company and ticket (B04). Created when the ticket is first fully
-- paid by the customer, or earlier when a payment made outside the app is recorded (B05).
-- ---------------------------------------------------------------------------
CREATE TABLE payable_obligation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  workslip_id uuid NOT NULL,
  approval_id uuid NOT NULL,
  payee_type text NOT NULL CHECK (payee_type IN ('driver', 'broker')),
  driver_id uuid,
  broker_id uuid,
  payee_key uuid GENERATED ALWAYS AS (coalesce(driver_id, broker_id)) STORED,
  -- Agreed terms. Empty until a pay rate is known; 'approval' = the rate frozen when the ticket was
  -- approved, 'later' = the rate in force on the service date found afterwards, 'override' = an
  -- amount set by hand with a reason.
  rate_source text CHECK (rate_source IN ('approval', 'later', 'override')),
  payee_rate_id uuid,
  basis text CHECK (basis IN ('per_unit', 'flat_ticket', 'override')),
  rate numeric(14, 4),
  net_cents bigint CHECK (net_cents >= 0),
  override_reason text,
  terms_days integer NOT NULL CHECK (terms_days BETWEEN 0 AND 365),
  due_date date NOT NULL,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payable_obligation_one_payee CHECK (
    (payee_type = 'driver' AND driver_id IS NOT NULL AND broker_id IS NULL)
    OR (payee_type = 'broker' AND broker_id IS NOT NULL AND driver_id IS NULL)),
  CHECK ((rate_source IS NULL) = (net_cents IS NULL)),
  CHECK (rate_source <> 'override' OR override_reason IS NOT NULL),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id),
  FOREIGN KEY (company_id, approval_id) REFERENCES workslip_approval (company_id, id),
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  FOREIGN KEY (company_id, payee_rate_id) REFERENCES payee_rate (company_id, id),
  CONSTRAINT payable_obligation_one_per_ticket UNIQUE (company_id, workslip_id),
  UNIQUE (company_id, id)
);
CREATE INDEX payable_obligation_payee_idx ON payable_obligation (company_id, payee_key);
CREATE TRIGGER payable_obligation_protect_delete BEFORE DELETE ON payable_obligation
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- A reason a fully paid ticket cannot be drafted yet, with who should act (B01).
CREATE TABLE payable_hold (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  obligation_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN (
    'missing_rate', 'payee_tax_unknown', 'purchase_tax_review', 'tax_rate_missing', 'payee_changed', 'manual')),
  detail text NOT NULL,
  owner text NOT NULL,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text REFERENCES auth_user (id),
  resolution text,
  CHECK ((resolved_at IS NULL) = (resolution IS NULL)),
  FOREIGN KEY (company_id, obligation_id) REFERENCES payable_obligation (company_id, id),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX payable_hold_open_uq ON payable_hold (obligation_id, reason) WHERE resolved_at IS NULL;
CREATE TRIGGER payable_hold_protect_delete BEFORE DELETE ON payable_hold
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- Bills (B02–B03). Lifecycle: draft → approved → settled, or draft → closed (emptied), or
-- approved → cancelled (after losing customer payment, with a reason).
-- ---------------------------------------------------------------------------
CREATE TABLE bill (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  payee_type text NOT NULL CHECK (payee_type IN ('driver', 'broker')),
  driver_id uuid,
  broker_id uuid,
  payee_key uuid GENERATED ALWAYS AS (coalesce(driver_id, broker_id)) STORED,
  currency char(3) NOT NULL DEFAULT 'CAD',
  period_start date NOT NULL,
  period_end date NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'closed', 'approved', 'settled', 'cancelled')),
  revision integer NOT NULL DEFAULT 1,
  number text,
  on_hold boolean NOT NULL DEFAULT false,
  hold_reason text,
  held_at timestamptz,
  approved_at timestamptz,
  approved_by text REFERENCES auth_user (id),
  approved_net_cents bigint,
  approved_tax_cents bigint,
  approved_gross_cents bigint,
  terms_days integer,
  due_date date,
  pdf_file_id uuid,
  closed_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by text REFERENCES auth_user (id),
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bill_one_payee CHECK (
    (payee_type = 'driver' AND driver_id IS NOT NULL AND broker_id IS NULL)
    OR (payee_type = 'broker' AND broker_id IS NOT NULL AND driver_id IS NULL)),
  CHECK (period_end >= period_start),
  CHECK (status IN ('draft', 'closed') OR (number IS NOT NULL AND approved_at IS NOT NULL
    AND approved_gross_cents = approved_net_cents + approved_tax_cents)),
  CHECK (on_hold = (hold_reason IS NOT NULL)),
  CHECK (NOT on_hold OR status = 'approved'),
  CHECK ((status = 'cancelled') = (cancel_reason IS NOT NULL)),
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  FOREIGN KEY (company_id, pdf_file_id) REFERENCES stored_file (company_id, id),
  UNIQUE (company_id, id)
);
-- One open draft per payee and pay period: later paid tickets join it.
CREATE UNIQUE INDEX bill_open_draft_uq ON bill (company_id, payee_key, period_start) WHERE status = 'draft';
CREATE UNIQUE INDEX bill_number_uq ON bill (company_id, number) WHERE number IS NOT NULL;
CREATE INDEX bill_status_idx ON bill (company_id, payee_type, status);

CREATE FUNCTION bill_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('closed', 'cancelled') THEN
    RAISE EXCEPTION 'A closed or cancelled bill cannot change' USING ERRCODE = 'restrict_violation';
  END IF;
  -- Generated columns (payee_key) are not computed yet in a BEFORE trigger: compare the sources.
  IF NEW.driver_id IS DISTINCT FROM OLD.driver_id OR NEW.broker_id IS DISTINCT FROM OLD.broker_id
     OR NEW.payee_type <> OLD.payee_type OR NEW.period_start <> OLD.period_start
     OR NEW.period_end <> OLD.period_end THEN
    RAISE EXCEPTION 'A bill keeps its payee and pay period' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'draft' THEN
    IF NEW.number IS DISTINCT FROM OLD.number OR NEW.approved_net_cents IS DISTINCT FROM OLD.approved_net_cents
       OR NEW.approved_tax_cents IS DISTINCT FROM OLD.approved_tax_cents
       OR NEW.approved_gross_cents IS DISTINCT FROM OLD.approved_gross_cents
       OR NEW.pdf_file_id IS DISTINCT FROM OLD.pdf_file_id OR NEW.revision <> OLD.revision THEN
      RAISE EXCEPTION 'An approved bill is frozen' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NOT ((OLD.status = 'approved' AND NEW.status IN ('approved', 'settled', 'cancelled'))
         OR (OLD.status = 'settled' AND NEW.status IN ('settled', 'approved'))) THEN
      RAISE EXCEPTION 'This bill cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF NEW.status NOT IN ('draft', 'closed', 'approved') THEN
    RAISE EXCEPTION 'A draft bill must be approved first' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bill_protect BEFORE UPDATE ON bill FOR EACH ROW EXECUTE FUNCTION bill_protect();
CREATE TRIGGER bill_protect_delete BEFORE DELETE ON bill FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- One line per ticket, priced at the payee's own agreed terms; never the customer's figures.
CREATE TABLE bill_line (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  bill_id uuid NOT NULL,
  obligation_id uuid NOT NULL,
  workslip_id uuid NOT NULL,
  approval_id uuid NOT NULL,
  workslip_number text NOT NULL,
  ticket_reference text NOT NULL,
  service_date date NOT NULL,
  truck_id uuid NOT NULL,
  unit_number text NOT NULL,
  job_name text,
  quantity numeric(14, 4) NOT NULL,
  unit_code text NOT NULL,
  basis text NOT NULL CHECK (basis IN ('per_unit', 'flat_ticket', 'override')),
  rate numeric(14, 4),
  net_cents bigint NOT NULL CHECK (net_cents >= 0),
  tax_code text NOT NULL,
  tax_rate numeric(7, 5) NOT NULL CHECK (tax_rate >= 0),
  tax_cents bigint NOT NULL CHECK (tax_cents >= 0),
  gross_cents bigint NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'withdrawn')),
  added_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  withdrawn_by text REFERENCES auth_user (id),
  withdrawn_reason text,
  CHECK (gross_cents = net_cents + tax_cents),
  CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL AND withdrawn_reason IS NOT NULL)),
  FOREIGN KEY (company_id, bill_id) REFERENCES bill (company_id, id),
  FOREIGN KEY (company_id, obligation_id) REFERENCES payable_obligation (company_id, id),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id),
  FOREIGN KEY (company_id, approval_id) REFERENCES workslip_approval (company_id, id),
  FOREIGN KEY (company_id, truck_id) REFERENCES truck (company_id, id),
  UNIQUE (company_id, id)
);
-- Only one active or settled claim per obligation (B04): a second process cannot reserve it.
CREATE UNIQUE INDEX bill_line_one_active_uq ON bill_line (obligation_id) WHERE status = 'active';
CREATE INDEX bill_line_bill_idx ON bill_line (bill_id);
CREATE INDEX bill_line_workslip_idx ON bill_line (company_id, workslip_id);

CREATE FUNCTION bill_line_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b_status text;
  b_payee uuid;
  o_payee uuid;
BEGIN
  SELECT status, payee_key INTO b_status, b_payee FROM bill
    WHERE id = NEW.bill_id AND company_id = NEW.company_id FOR UPDATE;
  IF TG_OP = 'INSERT' THEN
    IF b_status <> 'draft' THEN
      RAISE EXCEPTION 'Tickets can only be added to a draft bill' USING ERRCODE = 'restrict_violation';
    END IF;
    SELECT payee_key INTO o_payee FROM payable_obligation WHERE id = NEW.obligation_id AND company_id = NEW.company_id;
    IF o_payee IS DISTINCT FROM b_payee THEN
      RAISE EXCEPTION 'A ticket can only go on its own payee''s bill' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'withdrawn_at', 'withdrawn_by', 'withdrawn_reason'])
     <> (to_jsonb(OLD) - ARRAY['status', 'withdrawn_at', 'withdrawn_by', 'withdrawn_reason'])
     OR OLD.status <> 'active' OR NEW.status <> 'withdrawn' THEN
    RAISE EXCEPTION 'A bill line can only be withdrawn, once' USING ERRCODE = 'restrict_violation';
  END IF;
  IF b_status NOT IN ('draft', 'approved') THEN
    RAISE EXCEPTION 'Lines of a % bill cannot be withdrawn', b_status USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bill_line_check BEFORE INSERT OR UPDATE ON bill_line FOR EACH ROW EXECUTE FUNCTION bill_line_check();
CREATE TRIGGER bill_line_protect_delete BEFORE DELETE ON bill_line FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

CREATE TABLE bill_document (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  bill_id uuid NOT NULL,
  file_id uuid NOT NULL,
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, bill_id) REFERENCES bill (company_id, id),
  FOREIGN KEY (company_id, file_id) REFERENCES stored_file (company_id, id)
);

-- ---------------------------------------------------------------------------
-- Payments made outside the app (B03, B05). A correction is linked to the payment it corrects.
-- ---------------------------------------------------------------------------
CREATE FUNCTION settlement_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.corrected_at IS NOT NULL
     OR (to_jsonb(NEW) - ARRAY['corrected_at', 'corrected_by', 'correction_reason'])
        <> (to_jsonb(OLD) - ARRAY['corrected_at', 'corrected_by', 'correction_reason']) THEN
    RAISE EXCEPTION 'A recorded payment cannot be changed; record a correction instead' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE bill_settlement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  bill_id uuid NOT NULL,
  settled_on date NOT NULL,
  payment_method_id uuid,
  method_name text NOT NULL,
  reference text,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  note text,
  recorded_by text NOT NULL REFERENCES auth_user (id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  corrected_at timestamptz,
  corrected_by text REFERENCES auth_user (id),
  correction_reason text,
  CHECK ((corrected_at IS NULL) = (correction_reason IS NULL)),
  FOREIGN KEY (company_id, bill_id) REFERENCES bill (company_id, id),
  FOREIGN KEY (company_id, payment_method_id) REFERENCES payment_method (company_id, id),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX bill_settlement_active_uq ON bill_settlement (bill_id) WHERE corrected_at IS NULL;
CREATE TRIGGER bill_settlement_protect BEFORE UPDATE ON bill_settlement FOR EACH ROW EXECUTE FUNCTION settlement_protect();
CREATE TRIGGER bill_settlement_protect_delete BEFORE DELETE ON bill_settlement
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

CREATE TABLE obligation_settlement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  obligation_id uuid NOT NULL,
  settled_on date NOT NULL,
  payment_method_id uuid,
  method_name text NOT NULL,
  reference text,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  reason text NOT NULL,
  evidence_file_id uuid,
  recorded_by text NOT NULL REFERENCES auth_user (id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  corrected_at timestamptz,
  corrected_by text REFERENCES auth_user (id),
  correction_reason text,
  CHECK ((corrected_at IS NULL) = (correction_reason IS NULL)),
  FOREIGN KEY (company_id, obligation_id) REFERENCES payable_obligation (company_id, id),
  FOREIGN KEY (company_id, payment_method_id) REFERENCES payment_method (company_id, id),
  FOREIGN KEY (company_id, evidence_file_id) REFERENCES stored_file (company_id, id),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX obligation_settlement_active_uq ON obligation_settlement (obligation_id) WHERE corrected_at IS NULL;
CREATE TRIGGER obligation_settlement_protect BEFORE UPDATE ON obligation_settlement
  FOR EACH ROW EXECUTE FUNCTION settlement_protect();
CREATE TRIGGER obligation_settlement_protect_delete BEFORE DELETE ON obligation_settlement
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- Something finance must look at, kept open until someone resolves it (B04).
CREATE TABLE payable_exception (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  obligation_id uuid NOT NULL,
  bill_id uuid,
  kind text NOT NULL CHECK (kind IN ('coverage_lost_after_settlement', 'payee_changed')),
  detail text NOT NULL,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text REFERENCES auth_user (id),
  resolution text,
  CHECK ((resolved_at IS NULL) = (resolution IS NULL)),
  FOREIGN KEY (company_id, obligation_id) REFERENCES payable_obligation (company_id, id),
  FOREIGN KEY (company_id, bill_id) REFERENCES bill (company_id, id),
  UNIQUE (company_id, id)
);
-- A replayed event with the same balance adds no second exception.
CREATE UNIQUE INDEX payable_exception_open_uq ON payable_exception (obligation_id, kind) WHERE resolved_at IS NULL;
CREATE TRIGGER payable_exception_protect_delete BEFORE DELETE ON payable_exception
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- Supplier invoices, credit notes and debit notes from drivers and brokers (T04, T05, B05).
-- Captured whenever they arrive, independent of customer payment and of the proposed bill.
-- ---------------------------------------------------------------------------
CREATE TABLE supplier_document (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  payee_type text NOT NULL CHECK (payee_type IN ('driver', 'broker')),
  driver_id uuid,
  broker_id uuid,
  payee_key uuid GENERATED ALWAYS AS (coalesce(driver_id, broker_id)) STORED,
  kind text NOT NULL CHECK (kind IN ('invoice', 'credit_note', 'debit_note')),
  original_id uuid,
  number text NOT NULL CHECK (length(btrim(number)) > 0),
  document_date date NOT NULL,
  received_on date NOT NULL,
  net_cents bigint NOT NULL CHECK (net_cents >= 0),
  tax_cents bigint NOT NULL CHECK (tax_cents >= 0),
  total_cents bigint NOT NULL,
  -- What the document shows (T04 evidence thresholds).
  shown_supplier_name text,
  shown_registration text,
  shows_tax boolean NOT NULL DEFAULT false,
  shows_buyer boolean NOT NULL DEFAULT false,
  shows_description boolean NOT NULL DEFAULT false,
  shows_terms boolean NOT NULL DEFAULT false,
  business_use_pct numeric(5, 2) NOT NULL DEFAULT 100 CHECK (business_use_pct > 0 AND business_use_pct <= 100),
  file_id uuid,
  note text,
  status text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'withdrawn')),
  withdrawn_at timestamptz,
  withdrawn_by text REFERENCES auth_user (id),
  withdrawn_reason text,
  -- Input tax credit: none (no tax charged), deferred (evidence missing or not matching),
  -- ready (a tax reviewer can claim it), claimed, or rejected.
  itc_status text NOT NULL CHECK (itc_status IN ('none', 'deferred', 'ready', 'claimed', 'rejected')),
  itc_eligible_cents bigint NOT NULL DEFAULT 0 CHECK (itc_eligible_cents >= 0),
  itc_missing text[] NOT NULL DEFAULT '{}',
  itc_deadline date,
  itc_period_id uuid,
  itc_decided_by text REFERENCES auth_user (id),
  itc_decided_at timestamptz,
  itc_note text,
  revision integer NOT NULL DEFAULT 1,
  recorded_by text NOT NULL REFERENCES auth_user (id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_document_one_payee CHECK (
    (payee_type = 'driver' AND driver_id IS NOT NULL AND broker_id IS NULL)
    OR (payee_type = 'broker' AND broker_id IS NOT NULL AND driver_id IS NULL)),
  CHECK (total_cents = net_cents + tax_cents),
  CHECK ((kind = 'invoice') = (original_id IS NULL)),
  CHECK ((status = 'withdrawn') = (withdrawn_reason IS NOT NULL)),
  CHECK (NOT (status = 'withdrawn' AND itc_status = 'claimed')),
  CHECK ((itc_status = 'claimed') = (itc_period_id IS NOT NULL)),
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  FOREIGN KEY (company_id, original_id) REFERENCES supplier_document (company_id, id),
  FOREIGN KEY (company_id, file_id) REFERENCES stored_file (company_id, id),
  FOREIGN KEY (company_id, itc_period_id) REFERENCES tax_reporting_period (company_id, id),
  UNIQUE (company_id, id)
);
-- Supplier document numbers are unique per company, supplier and kind (a replay is refused).
CREATE UNIQUE INDEX supplier_document_number_uq ON supplier_document (company_id, payee_key, kind, lower(btrim(number)))
  WHERE status = 'recorded';
CREATE INDEX supplier_document_payee_idx ON supplier_document (company_id, payee_key, document_date);

CREATE FUNCTION supplier_document_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'withdrawn' THEN
    RAISE EXCEPTION 'A withdrawn supplier document cannot change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.driver_id IS DISTINCT FROM OLD.driver_id OR NEW.broker_id IS DISTINCT FROM OLD.broker_id
     OR NEW.kind <> OLD.kind OR NEW.number <> OLD.number
     OR NEW.net_cents <> OLD.net_cents OR NEW.tax_cents <> OLD.tax_cents OR NEW.total_cents <> OLD.total_cents
     OR NEW.document_date <> OLD.document_date OR NEW.original_id IS DISTINCT FROM OLD.original_id THEN
    RAISE EXCEPTION 'The amounts, number and date of a supplier document cannot change; withdraw it and record it again'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.itc_status = 'claimed' AND (NEW.itc_status <> 'claimed' OR NEW.itc_eligible_cents <> OLD.itc_eligible_cents
     OR NEW.itc_period_id <> OLD.itc_period_id OR NEW.business_use_pct <> OLD.business_use_pct) THEN
    RAISE EXCEPTION 'A claimed input tax credit is final; record a supplier credit note to reduce it'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER supplier_document_protect BEFORE UPDATE ON supplier_document
  FOR EACH ROW EXECUTE FUNCTION supplier_document_protect();
CREATE TRIGGER supplier_document_protect_delete BEFORE DELETE ON supplier_document
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- Which tickets a supplier document covers, each amount allocated once.
CREATE TABLE supplier_document_line (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  document_id uuid NOT NULL,
  workslip_id uuid NOT NULL,
  net_cents bigint NOT NULL CHECK (net_cents >= 0),
  tax_cents bigint NOT NULL CHECK (tax_cents >= 0),
  UNIQUE (document_id, workslip_id),
  FOREIGN KEY (company_id, document_id) REFERENCES supplier_document (company_id, id),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id),
  UNIQUE (company_id, id)
);
CREATE INDEX supplier_document_line_workslip_idx ON supplier_document_line (company_id, workslip_id);
CREATE TRIGGER supplier_document_line_immutable BEFORE UPDATE ON supplier_document_line
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER supplier_document_line_protect_delete BEFORE DELETE ON supplier_document_line
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- Purchase tax events (T04): input tax credits claimed, and reductions from supplier credit
-- notes. Read by the v0.5 worksheet. One event per source; never edited.
-- ---------------------------------------------------------------------------
CREATE TABLE purchase_tax_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  source_key text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('itc_claimed', 'itc_reduced')),
  tax_date date NOT NULL,
  reporting_period_id uuid NOT NULL,
  supplier_document_id uuid NOT NULL,
  payee_type text NOT NULL CHECK (payee_type IN ('driver', 'broker')),
  driver_id uuid,
  broker_id uuid,
  base_cents bigint NOT NULL,
  tax_cents bigint NOT NULL,
  itc_cents bigint NOT NULL,
  note text NOT NULL,
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((event_type = 'itc_claimed') = (itc_cents >= 0)),
  CONSTRAINT purchase_tax_event_source_uq UNIQUE (company_id, source_key),
  FOREIGN KEY (company_id, reporting_period_id) REFERENCES tax_reporting_period (company_id, id),
  FOREIGN KEY (company_id, supplier_document_id) REFERENCES supplier_document (company_id, id),
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  UNIQUE (company_id, id)
);
CREATE INDEX purchase_tax_event_period_idx ON purchase_tax_event (company_id, reporting_period_id, tax_date);

CREATE FUNCTION purchase_tax_event_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p_start date;
  p_end date;
  p_status text;
BEGIN
  SELECT start_date, end_date, status INTO p_start, p_end, p_status FROM tax_reporting_period
    WHERE id = NEW.reporting_period_id AND company_id = NEW.company_id;
  IF p_status IS DISTINCT FROM 'open' OR NEW.tax_date < p_start OR NEW.tax_date > p_end THEN
    RAISE EXCEPTION 'The tax date must fall in an open GST/HST reporting period' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchase_tax_event_check BEFORE INSERT ON purchase_tax_event
  FOR EACH ROW EXECUTE FUNCTION purchase_tax_event_check();
CREATE TRIGGER purchase_tax_event_immutable BEFORE UPDATE ON purchase_tax_event
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER purchase_tax_event_protect_delete BEFORE DELETE ON purchase_tax_event
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();
