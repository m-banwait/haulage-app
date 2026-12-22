-- 0006 · Invoicing (v0.2). Workplan I01–I04, T02, T03, T05.
-- One invoice line per approved ticket. A ticket has at most one live line (reserved on a draft
-- or issued). Issuing freezes the lines, assigns the company number, stores the PDF and records
-- immutable sales tax events. Corrections are a linked full credit note plus a replacement.
-- Amounts are integer cents. Collection (v0.3) and payables (v0.4) are separate facts.

-- ---------------------------------------------------------------------------
-- Place of supply (T02): the province of each site, so a move's destination can be checked.
-- 'XX' means outside Canada.
-- ---------------------------------------------------------------------------
ALTER TABLE site
  ADD COLUMN province char(2) NOT NULL DEFAULT 'ON' CONSTRAINT site_province_known CHECK (
    province IN ('AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT', 'XX'));

-- ---------------------------------------------------------------------------
-- Customer billing terms and sales tax rule (T02). 'standard' is ordinary taxable Ontario
-- work. Zero-rated freight and exemptions need a documented, reviewed reason. 'review' blocks
-- issuing until a tax reviewer decides.
-- ---------------------------------------------------------------------------
ALTER TABLE customer
  ADD COLUMN payment_terms_days integer CONSTRAINT customer_terms_range CHECK (payment_terms_days BETWEEN 0 AND 365),
  ADD COLUMN tax_treatment text NOT NULL DEFAULT 'standard' CONSTRAINT customer_tax_treatment_known CHECK (
    tax_treatment IN ('standard', 'zero_rated_freight', 'exempt', 'review')),
  ADD COLUMN tax_treatment_reason text,
  ADD COLUMN tax_treatment_evidence text,
  ADD COLUMN tax_carrier_roles text,
  ADD COLUMN tax_reviewed_by text REFERENCES auth_user (id),
  ADD COLUMN tax_reviewed_on date,
  ADD CONSTRAINT customer_tax_treatment_documented CHECK (
    tax_treatment IN ('standard', 'review')
    OR (length(btrim(coalesce(tax_treatment_reason, ''))) > 0
        AND length(btrim(coalesce(tax_treatment_evidence, ''))) > 0
        AND tax_reviewed_by IS NOT NULL AND tax_reviewed_on IS NOT NULL)),
  ADD CONSTRAINT customer_zero_rated_roles CHECK (
    tax_treatment <> 'zero_rated_freight' OR length(btrim(coalesce(tax_carrier_roles, ''))) > 0);

-- ---------------------------------------------------------------------------
-- Settings → Invoicing: default terms and a note printed on every invoice.
-- ---------------------------------------------------------------------------
CREATE TABLE billing_settings (
  company_id uuid PRIMARY KEY REFERENCES company (id) ON DELETE CASCADE,
  default_terms_days integer NOT NULL DEFAULT 30 CHECK (default_terms_days BETWEEN 0 AND 365),
  invoice_note text,
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text REFERENCES auth_user (id)
);
INSERT INTO billing_settings (company_id) SELECT id FROM company;
INSERT INTO document_sequence (company_id, kind, prefix, next_value, pad)
  SELECT id, 'invoice', 'INV-', 1001, 4 FROM company ON CONFLICT DO NOTHING;
INSERT INTO document_sequence (company_id, kind, prefix, next_value, pad)
  SELECT id, 'credit_note', 'CN-', 1001, 4 FROM company ON CONFLICT DO NOTHING;

-- Lets an invoice line prove, in the database, that its ticket belongs to the invoice's customer.
ALTER TABLE workslip_approval ADD CONSTRAINT workslip_approval_customer_uq UNIQUE (company_id, id, customer_id);

-- Financial records are permanent. Only the demo company's records can be removed (demo reset).
CREATE FUNCTION protect_financial_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM company WHERE id = OLD.company_id AND is_demo) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Financial records are permanent and cannot be deleted' USING ERRCODE = 'restrict_violation';
END $$;

-- ---------------------------------------------------------------------------
-- Invoices. Lifecycle: draft → issued → credited (full credit note), or draft → discarded.
-- ---------------------------------------------------------------------------
CREATE TABLE invoice (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued', 'credited', 'discarded')),
  number text,
  -- Draft: the planned invoice date (NULL = the day it is issued). Issued: the invoice date.
  invoice_date date,
  -- Draft: NULL = the customer's terms, else the company default. Issued: the terms used.
  terms_days integer CHECK (terms_days BETWEEN 0 AND 365),
  due_date date,
  customer_reference text,
  notes text,
  -- The credited invoice this one replaces (T05).
  replaces_invoice_id uuid,
  -- Frozen when issued: who issued it to whom, and the totals of its lines.
  issuer_legal_name text,
  issuer_trade_name text,
  issuer_address text,
  issuer_gst_number text,
  customer_name text,
  customer_address text,
  net_cents bigint,
  tax_cents bigint,
  gross_cents bigint,
  pdf_file_id uuid,
  issued_at timestamptz,
  issued_by text REFERENCES auth_user (id),
  discarded_at timestamptz,
  discarded_by text REFERENCES auth_user (id),
  discard_reason text,
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text REFERENCES auth_user (id),
  revision integer NOT NULL DEFAULT 1,
  CONSTRAINT invoice_number_uq UNIQUE (company_id, number),
  CONSTRAINT invoice_draft_unnumbered CHECK (status NOT IN ('draft', 'discarded') OR number IS NULL),
  CONSTRAINT invoice_issued_complete CHECK (
    status IN ('draft', 'discarded')
    OR (number IS NOT NULL AND invoice_date IS NOT NULL AND terms_days IS NOT NULL AND due_date IS NOT NULL
        AND due_date >= invoice_date AND net_cents IS NOT NULL AND tax_cents IS NOT NULL
        AND gross_cents = net_cents + tax_cents AND gross_cents > 0 AND pdf_file_id IS NOT NULL
        AND issued_at IS NOT NULL AND issued_by IS NOT NULL AND issuer_legal_name IS NOT NULL
        AND issuer_gst_number IS NOT NULL AND customer_name IS NOT NULL)),
  CONSTRAINT invoice_discard_reason CHECK (
    status <> 'discarded' OR length(btrim(coalesce(discard_reason, ''))) > 0),
  CHECK (replaces_invoice_id IS NULL OR replaces_invoice_id <> id),
  FOREIGN KEY (company_id, customer_id) REFERENCES customer (company_id, id),
  FOREIGN KEY (company_id, replaces_invoice_id) REFERENCES invoice (company_id, id),
  FOREIGN KEY (company_id, pdf_file_id) REFERENCES stored_file (company_id, id),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, customer_id)
);
CREATE INDEX invoice_company_status_idx ON invoice (company_id, status, invoice_date);
CREATE INDEX invoice_customer_idx ON invoice (company_id, customer_id);
-- A credited invoice has at most one live replacement.
CREATE UNIQUE INDEX invoice_one_live_replacement_uq ON invoice (replaces_invoice_id)
  WHERE replaces_invoice_id IS NOT NULL AND status IN ('draft', 'issued');

-- An issued invoice never changes, except to become credited.
CREATE FUNCTION invoice_protect_issued() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'draft' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'issued' AND NEW.status IN ('issued', 'credited')
     AND (NEW.company_id, NEW.customer_id, NEW.number, NEW.invoice_date, NEW.terms_days, NEW.due_date,
          NEW.customer_reference, NEW.notes, NEW.replaces_invoice_id, NEW.issuer_legal_name,
          NEW.issuer_trade_name, NEW.issuer_address, NEW.issuer_gst_number, NEW.customer_name,
          NEW.customer_address, NEW.net_cents, NEW.tax_cents, NEW.gross_cents, NEW.pdf_file_id,
          NEW.issued_at, NEW.issued_by)
       IS NOT DISTINCT FROM
         (OLD.company_id, OLD.customer_id, OLD.number, OLD.invoice_date, OLD.terms_days, OLD.due_date,
          OLD.customer_reference, OLD.notes, OLD.replaces_invoice_id, OLD.issuer_legal_name,
          OLD.issuer_trade_name, OLD.issuer_address, OLD.issuer_gst_number, OLD.customer_name,
          OLD.customer_address, OLD.net_cents, OLD.tax_cents, OLD.gross_cents, OLD.pdf_file_id,
          OLD.issued_at, OLD.issued_by) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'An issued invoice cannot be changed. Credit it and issue a replacement.'
    USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER invoice_protect_issued BEFORE UPDATE ON invoice
  FOR EACH ROW EXECUTE FUNCTION invoice_protect_issued();
CREATE TRIGGER invoice_protect_delete BEFORE DELETE ON invoice
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- Invoice lines: one per ticket. 'reserved' holds the ticket for a draft; 'released' gives it
-- back (kept for history); 'issued' is frozen; 'credited' was cancelled by a credit note.
-- ---------------------------------------------------------------------------
CREATE TABLE invoice_line (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  workslip_id uuid NOT NULL,
  -- The approved revision this line bills.
  approval_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'released', 'issued', 'credited')),
  reserved_by text NOT NULL REFERENCES auth_user (id),
  reserved_at timestamptz NOT NULL DEFAULT now(),
  released_by text REFERENCES auth_user (id),
  released_at timestamptz,
  release_reason text,
  -- Price: the agreement recorded on the approval (or found for the service date), or an override.
  customer_rate_id uuid,
  unit_price numeric(14, 4) CHECK (unit_price IS NULL OR unit_price >= 0),
  price_tax_inclusive boolean NOT NULL DEFAULT false,
  price_override boolean NOT NULL DEFAULT false,
  override_reason text,
  override_by text REFERENCES auth_user (id),
  override_at timestamptz,
  quantity numeric(14, 4) NOT NULL CHECK (quantity > 0),
  unit_code text NOT NULL,
  description text NOT NULL,
  -- Tax decision for this sale (T02), frozen at issue (T03).
  tax_code text,
  tax_label text,
  tax_rate numeric(7, 5) CHECK (tax_rate IS NULL OR (tax_rate >= 0 AND tax_rate < 1)),
  tax_rule_version text,
  place_of_supply char(2),
  tax_basis text,
  net_cents bigint,
  tax_cents bigint,
  gross_cents bigint,
  issued_at timestamptz,
  CONSTRAINT invoice_line_override_reason CHECK (
    NOT price_override OR (length(btrim(coalesce(override_reason, ''))) > 0 AND override_by IS NOT NULL)),
  CONSTRAINT invoice_line_release_reason CHECK (
    status <> 'released' OR (released_at IS NOT NULL AND length(btrim(coalesce(release_reason, ''))) > 0)),
  CONSTRAINT invoice_line_issued_complete CHECK (
    status IN ('reserved', 'released')
    OR (unit_price IS NOT NULL AND tax_code IS NOT NULL AND tax_rate IS NOT NULL AND tax_rule_version IS NOT NULL
        AND place_of_supply IS NOT NULL AND net_cents IS NOT NULL AND tax_cents IS NOT NULL
        AND gross_cents = net_cents + tax_cents AND net_cents >= 0 AND tax_cents >= 0 AND gross_cents > 0
        AND issued_at IS NOT NULL)),
  FOREIGN KEY (company_id, invoice_id, customer_id) REFERENCES invoice (company_id, id, customer_id),
  FOREIGN KEY (company_id, approval_id, customer_id) REFERENCES workslip_approval (company_id, id, customer_id),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id),
  FOREIGN KEY (company_id, customer_rate_id) REFERENCES customer_rate (company_id, id),
  UNIQUE (company_id, id)
);
-- One live reservation or issued line per ticket (I01, I02): the second clerk is refused.
CREATE UNIQUE INDEX invoice_line_one_live_uq ON invoice_line (workslip_id) WHERE status IN ('reserved', 'issued');
CREATE INDEX invoice_line_invoice_idx ON invoice_line (invoice_id);
CREATE INDEX invoice_line_workslip_idx ON invoice_line (company_id, workslip_id);

-- A line is editable only while reserved. Afterwards the only change is issued → credited.
CREATE FUNCTION invoice_line_protect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.company_id, NEW.invoice_id, NEW.customer_id, NEW.workslip_id, NEW.approval_id)
     IS DISTINCT FROM (OLD.company_id, OLD.invoice_id, OLD.customer_id, OLD.workslip_id, OLD.approval_id) THEN
    RAISE EXCEPTION 'An invoice line cannot move to another ticket or invoice' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'reserved' AND NEW.status IN ('reserved', 'released', 'issued') THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'issued' AND NEW.status = 'credited'
     AND (NEW.unit_price, NEW.price_tax_inclusive, NEW.price_override, NEW.quantity, NEW.unit_code,
          NEW.description, NEW.tax_code, NEW.tax_rate, NEW.tax_rule_version, NEW.place_of_supply,
          NEW.net_cents, NEW.tax_cents, NEW.gross_cents, NEW.issued_at)
       IS NOT DISTINCT FROM
         (OLD.unit_price, OLD.price_tax_inclusive, OLD.price_override, OLD.quantity, OLD.unit_code,
          OLD.description, OLD.tax_code, OLD.tax_rate, OLD.tax_rule_version, OLD.place_of_supply,
          OLD.net_cents, OLD.tax_cents, OLD.gross_cents, OLD.issued_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Issued invoice lines cannot be changed' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER invoice_line_protect BEFORE UPDATE ON invoice_line
  FOR EACH ROW EXECUTE FUNCTION invoice_line_protect();
CREATE TRIGGER invoice_line_protect_delete BEFORE DELETE ON invoice_line
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- Credit notes (T05): a full credit of one issued invoice, once, with its own number.
-- ---------------------------------------------------------------------------
CREATE TABLE credit_note (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  number text NOT NULL,
  invoice_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  credit_date date NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  issuer_legal_name text NOT NULL,
  issuer_trade_name text,
  issuer_address text,
  issuer_gst_number text NOT NULL,
  customer_name text NOT NULL,
  customer_address text,
  net_cents bigint NOT NULL CHECK (net_cents >= 0),
  tax_cents bigint NOT NULL CHECK (tax_cents >= 0),
  gross_cents bigint NOT NULL,
  pdf_file_id uuid NOT NULL,
  issued_by text NOT NULL REFERENCES auth_user (id),
  issued_at timestamptz NOT NULL DEFAULT now(),
  CHECK (gross_cents = net_cents + tax_cents AND gross_cents > 0),
  CONSTRAINT credit_note_number_uq UNIQUE (company_id, number),
  -- Full credit only in v1, and never twice for the same invoice.
  CONSTRAINT credit_note_one_per_invoice_uq UNIQUE (invoice_id),
  FOREIGN KEY (company_id, invoice_id, customer_id) REFERENCES invoice (company_id, id, customer_id),
  FOREIGN KEY (company_id, pdf_file_id) REFERENCES stored_file (company_id, id),
  UNIQUE (company_id, id)
);

CREATE TABLE credit_note_line (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  credit_note_id uuid NOT NULL,
  invoice_line_id uuid NOT NULL,
  net_cents bigint NOT NULL CHECK (net_cents >= 0),
  tax_cents bigint NOT NULL CHECK (tax_cents >= 0),
  gross_cents bigint NOT NULL,
  CHECK (gross_cents = net_cents + tax_cents),
  CONSTRAINT credit_note_line_once_uq UNIQUE (invoice_line_id),
  FOREIGN KEY (company_id, credit_note_id) REFERENCES credit_note (company_id, id),
  FOREIGN KEY (company_id, invoice_line_id) REFERENCES invoice_line (company_id, id),
  UNIQUE (company_id, id)
);

CREATE FUNCTION financial_record_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are permanent and cannot be changed', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER credit_note_immutable BEFORE UPDATE ON credit_note
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER credit_note_protect_delete BEFORE DELETE ON credit_note
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();
CREATE TRIGGER credit_note_line_immutable BEFORE UPDATE ON credit_note_line
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER credit_note_line_protect_delete BEFORE DELETE ON credit_note_line
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();

-- ---------------------------------------------------------------------------
-- Delivery records (I04): the PDF is delivered outside the app; staff record how and to whom.
-- ---------------------------------------------------------------------------
CREATE TABLE document_delivery (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  invoice_id uuid,
  credit_note_id uuid,
  delivered_on date NOT NULL,
  method text NOT NULL CHECK (method IN ('email', 'mail', 'hand', 'portal', 'other')),
  recipient text NOT NULL CHECK (length(btrim(recipient)) > 0),
  note text,
  recorded_by text NOT NULL REFERENCES auth_user (id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((invoice_id IS NULL) <> (credit_note_id IS NULL)),
  FOREIGN KEY (company_id, invoice_id) REFERENCES invoice (company_id, id),
  FOREIGN KEY (company_id, credit_note_id) REFERENCES credit_note (company_id, id)
);
CREATE INDEX document_delivery_invoice_idx ON document_delivery (company_id, invoice_id);

-- ---------------------------------------------------------------------------
-- Sales tax events (T03): immutable, one per source event. Credits are negative. The register
-- and the v0.5 worksheet read these, never the invoice tables directly.
-- ---------------------------------------------------------------------------
CREATE TABLE sales_tax_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  -- e.g. 'invoice_line:<id>:issued' or 'credit_note_line:<id>'. A replay cannot add tax twice.
  source_key text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('invoice_issued', 'credit_note')),
  tax_date date NOT NULL,
  reporting_period_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  invoice_line_id uuid NOT NULL,
  credit_note_id uuid,
  workslip_id uuid NOT NULL,
  tax_code text NOT NULL,
  tax_rate numeric(7, 5) NOT NULL,
  tax_rule_version text NOT NULL,
  place_of_supply char(2) NOT NULL,
  base_cents bigint NOT NULL,
  tax_cents bigint NOT NULL,
  trigger_note text NOT NULL,
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((event_type = 'credit_note') = (credit_note_id IS NOT NULL)),
  CONSTRAINT sales_tax_event_source_uq UNIQUE (company_id, source_key),
  FOREIGN KEY (company_id, reporting_period_id) REFERENCES tax_reporting_period (company_id, id),
  FOREIGN KEY (company_id, customer_id) REFERENCES customer (company_id, id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES invoice (company_id, id),
  FOREIGN KEY (company_id, invoice_line_id) REFERENCES invoice_line (company_id, id),
  FOREIGN KEY (company_id, credit_note_id) REFERENCES credit_note (company_id, id),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id),
  UNIQUE (company_id, id)
);
CREATE INDEX sales_tax_event_period_idx ON sales_tax_event (company_id, reporting_period_id, tax_date);
CREATE INDEX sales_tax_event_line_idx ON sales_tax_event (invoice_line_id);

-- Cumulative check: the tax and base recognized for a line can never exceed the line, nor go
-- below zero. The event must fall in an open period that contains its tax date.
CREATE FUNCTION sales_tax_event_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line_net bigint;
  line_tax bigint;
  done_base bigint;
  done_tax bigint;
  p_start date;
  p_end date;
  p_status text;
BEGIN
  SELECT net_cents, tax_cents INTO line_net, line_tax
    FROM invoice_line WHERE id = NEW.invoice_line_id AND company_id = NEW.company_id FOR UPDATE;
  SELECT coalesce(sum(base_cents), 0), coalesce(sum(tax_cents), 0) INTO done_base, done_tax
    FROM sales_tax_event WHERE invoice_line_id = NEW.invoice_line_id;
  IF line_tax IS NULL OR done_tax + NEW.tax_cents > line_tax OR done_tax + NEW.tax_cents < 0
     OR done_base + NEW.base_cents > line_net OR done_base + NEW.base_cents < 0 THEN
    RAISE EXCEPTION 'Tax for this invoice line would be recognized more than once or below zero'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT start_date, end_date, status INTO p_start, p_end, p_status
    FROM tax_reporting_period WHERE id = NEW.reporting_period_id AND company_id = NEW.company_id;
  IF p_status IS DISTINCT FROM 'open' OR NEW.tax_date < p_start OR NEW.tax_date > p_end THEN
    RAISE EXCEPTION 'The tax date must fall in an open GST/HST reporting period' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_tax_event_check BEFORE INSERT ON sales_tax_event
  FOR EACH ROW EXECUTE FUNCTION sales_tax_event_check();
CREATE TRIGGER sales_tax_event_immutable BEFORE UPDATE ON sales_tax_event
  FOR EACH ROW EXECUTE FUNCTION financial_record_immutable();
CREATE TRIGGER sales_tax_event_protect_delete BEFORE DELETE ON sales_tax_event
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();
CREATE TRIGGER document_delivery_protect_delete BEFORE DELETE ON document_delivery
  FOR EACH ROW EXECUTE FUNCTION protect_financial_delete();
