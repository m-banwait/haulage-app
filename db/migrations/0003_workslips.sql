-- 0003 · Workslips (tickets): revisions, review, approval snapshot, duplicates, evidence.
-- Workplan: F03 (manual form, review queue, approval, history), F04 (register), FL02 (historical
-- payee and unit number preserved), FL03 (lookup), manual duplicate check.

CREATE TABLE workslip (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  number text NOT NULL,
  -- Submission review status only. Invoice, collection and payable statuses are separate facts
  -- added in later versions; they never overwrite this field.
  status text NOT NULL CHECK (status IN ('draft', 'in_review', 'needs_correction', 'rejected', 'approved')),
  current_revision_no integer NOT NULL DEFAULT 1,
  -- Tickets created from the same paper sheet share a source group.
  source_group_id uuid,
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  submitted_by text REFERENCES auth_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text REFERENCES auth_user (id),
  -- Optimistic concurrency token for human edits.
  revision integer NOT NULL DEFAULT 1,
  CONSTRAINT workslip_number_uq UNIQUE (company_id, number),
  UNIQUE (company_id, id)
);
CREATE INDEX workslip_status_idx ON workslip (company_id, status);

-- Every save creates an immutable revision. Incomplete drafts are allowed; approval reads the
-- revision and writes a complete, constrained snapshot (workslip_approval).
CREATE TABLE workslip_revision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  workslip_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  source text NOT NULL DEFAULT 'paper_ticket'
    CHECK (source IN ('paper_ticket', 'timesheet', 'phone_or_email', 'other')),
  ticket_issuer text,
  ticket_number text,
  ticket_key text GENERATED ALWAYS AS (normalize_ticket_key(ticket_number)) STORED,
  issuer_key text GENERATED ALWAYS AS (normalize_ticket_key(ticket_issuer)) STORED,
  internal_reference boolean NOT NULL DEFAULT false,
  internal_reference_reason text,
  service_date date,
  start_time time,
  end_date date,
  end_time time,
  break_minutes integer CHECK (break_minutes IS NULL OR break_minutes >= 0),
  customer_id uuid,
  job_id uuid,
  pickup_site_id uuid,
  pickup_location text,
  dropoff_site_id uuid,
  dropoff_location text,
  material_id uuid,
  truck_id uuid,
  unit_number text,
  assignment_id uuid,
  assignment_type text CHECK (assignment_type IN ('drivered', 'brokered')),
  driver_id uuid,
  broker_id uuid,
  payee_name text,
  -- Brokered tickets only: a name written on the paper. Reference only; never creates a payee.
  paper_driver_name text,
  billing_basis text CHECK (billing_basis IN ('hour', 'weight', 'load')),
  quantity numeric(14, 4),
  quantity_written text,
  unit_id uuid,
  normalized_quantity numeric(18, 6),
  normalized_unit text CHECK (normalized_unit IN ('h', 't', 'load')),
  elapsed_hours numeric(8, 2),
  hours_mismatch boolean NOT NULL DEFAULT false,
  notes text,
  change_note text,
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workslip_revision_no_uq UNIQUE (workslip_id, revision_no),
  -- Never both payees, on any revision.
  CONSTRAINT workslip_revision_never_two_payees CHECK (NOT (driver_id IS NOT NULL AND broker_id IS NOT NULL)),
  CONSTRAINT workslip_revision_payee_matches_type CHECK (
    assignment_type IS NULL
    OR (assignment_type = 'drivered' AND broker_id IS NULL)
    OR (assignment_type = 'brokered' AND driver_id IS NULL)),
  CONSTRAINT workslip_revision_paper_name_brokered_only CHECK (
    paper_driver_name IS NULL OR assignment_type = 'brokered'),
  CONSTRAINT workslip_revision_positive_quantity CHECK (quantity IS NULL OR quantity > 0),
  CONSTRAINT workslip_revision_internal_reason CHECK (
    NOT internal_reference OR length(btrim(coalesce(internal_reference_reason, ''))) > 0),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, customer_id) REFERENCES customer (company_id, id),
  FOREIGN KEY (company_id, job_id) REFERENCES job (company_id, id),
  FOREIGN KEY (company_id, pickup_site_id) REFERENCES site (company_id, id),
  FOREIGN KEY (company_id, dropoff_site_id) REFERENCES site (company_id, id),
  FOREIGN KEY (company_id, material_id) REFERENCES material (company_id, id),
  FOREIGN KEY (company_id, truck_id) REFERENCES truck (company_id, id),
  FOREIGN KEY (company_id, assignment_id) REFERENCES truck_assignment (company_id, id),
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  FOREIGN KEY (company_id, unit_id) REFERENCES unit_of_measure (company_id, id),
  UNIQUE (company_id, id)
);
CREATE INDEX workslip_revision_dup_ref_idx ON workslip_revision (company_id, ticket_key);
CREATE INDEX workslip_revision_dup_work_idx ON workslip_revision (company_id, service_date, truck_id);

CREATE FUNCTION workslip_revision_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Workslip revisions are permanent; save a new revision instead'
    USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER workslip_revision_no_update BEFORE UPDATE ON workslip_revision
  FOR EACH ROW EXECUTE FUNCTION workslip_revision_immutable();

-- The approved snapshot. Every operational fact required for billing is NOT NULL here, and the
-- one-payee rule is enforced strictly: drivered = one driver and no broker; brokered = one
-- broker and no driver. The invoice picker (v0.2) reads only live approvals.
CREATE TABLE workslip_approval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  workslip_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  revision_no integer NOT NULL,
  approved_by text NOT NULL REFERENCES auth_user (id),
  approved_at timestamptz NOT NULL DEFAULT now(),
  ticket_reference text NOT NULL,
  service_date date NOT NULL,
  customer_id uuid NOT NULL,
  job_id uuid,
  truck_id uuid NOT NULL,
  unit_number text NOT NULL,
  assignment_id uuid NOT NULL,
  assignment_type text NOT NULL CHECK (assignment_type IN ('drivered', 'brokered')),
  driver_id uuid,
  broker_id uuid,
  payee_name text NOT NULL,
  billing_basis text NOT NULL CHECK (billing_basis IN ('hour', 'weight', 'load')),
  quantity numeric(14, 4) NOT NULL CHECK (quantity > 0),
  unit_id uuid NOT NULL,
  normalized_quantity numeric(18, 6) NOT NULL CHECK (normalized_quantity > 0),
  normalized_unit text NOT NULL CHECK (normalized_unit IN ('h', 't', 'load')),
  customer_rate_id uuid,
  payee_rate_id uuid,
  superseded_at timestamptz,
  superseded_by text REFERENCES auth_user (id),
  superseded_reason text,
  CONSTRAINT workslip_approval_exactly_one_payee CHECK (
    (assignment_type = 'drivered' AND driver_id IS NOT NULL AND broker_id IS NULL)
    OR (assignment_type = 'brokered' AND broker_id IS NOT NULL AND driver_id IS NULL)),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, revision_id) REFERENCES workslip_revision (company_id, id),
  FOREIGN KEY (company_id, customer_id) REFERENCES customer (company_id, id),
  FOREIGN KEY (company_id, job_id) REFERENCES job (company_id, id),
  FOREIGN KEY (company_id, truck_id) REFERENCES truck (company_id, id),
  FOREIGN KEY (company_id, assignment_id) REFERENCES truck_assignment (company_id, id),
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  FOREIGN KEY (company_id, unit_id) REFERENCES unit_of_measure (company_id, id),
  FOREIGN KEY (company_id, customer_rate_id) REFERENCES customer_rate (company_id, id),
  FOREIGN KEY (company_id, payee_rate_id) REFERENCES payee_rate (company_id, id),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX workslip_approval_one_live_uq ON workslip_approval (workslip_id) WHERE superseded_at IS NULL;
CREATE INDEX workslip_approval_truck_idx ON workslip_approval (company_id, truck_id, service_date);

-- Workslip activity: created, saved, submitted, correction requested, rejected, approved,
-- reopened, duplicate decisions, attachments.
CREATE TABLE workslip_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id uuid NOT NULL,
  workslip_id uuid NOT NULL,
  revision_no integer,
  action text NOT NULL,
  actor_user_id text NOT NULL REFERENCES auth_user (id),
  reason text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id) ON DELETE CASCADE
);
CREATE INDEX workslip_event_ws_idx ON workslip_event (workslip_id, id);

-- Reviewer decisions about possible duplicates. "distinct" keeps both tickets with a reason;
-- "duplicate" records that this ticket was rejected as a copy of the other one.
CREATE TABLE duplicate_decision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  workslip_id uuid NOT NULL,
  other_workslip_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('distinct', 'duplicate')),
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  decided_by text NOT NULL REFERENCES auth_user (id),
  decided_at timestamptz NOT NULL DEFAULT now(),
  CHECK (workslip_id <> other_workslip_id),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, other_workslip_id) REFERENCES workslip (company_id, id) ON DELETE CASCADE
);
CREATE INDEX duplicate_decision_ws_idx ON duplicate_decision (company_id, workslip_id);

-- Evidence attached to a workslip (optional). Removal is recorded, never deleted.
CREATE TABLE workslip_attachment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  workslip_id uuid NOT NULL,
  file_id uuid NOT NULL,
  attached_by text NOT NULL REFERENCES auth_user (id),
  attached_at timestamptz NOT NULL DEFAULT now(),
  removed_by text REFERENCES auth_user (id),
  removed_at timestamptz,
  remove_reason text,
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, file_id) REFERENCES stored_file (company_id, id)
);
CREATE INDEX workslip_attachment_ws_idx ON workslip_attachment (company_id, workslip_id);
