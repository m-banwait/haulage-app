-- v1.1 · Office scanning and AI-assisted review (S01–S04, C03). Additive only.
-- With AI reading turned off (the default) a scan is stored and split by hand, and the v1.0 manual
-- workflow is unchanged. Nothing in these tables approves work or creates a financial entry: a
-- reading can only suggest values for a draft workslip, which people check, submit and approve.

-- ---------------------------------------------------------------------------
-- Capture settings per company. AI reading needs an administrator's data-handling approval first.
-- ---------------------------------------------------------------------------
CREATE TABLE scan_settings (
  company_id uuid PRIMARY KEY REFERENCES company (id) ON DELETE CASCADE,
  ai_enabled boolean NOT NULL DEFAULT false,
  data_approved_at timestamptz,
  data_approved_by text REFERENCES auth_user (id),
  data_approval_note text,
  -- Estimated reading cost allowed per calendar month, in US cents. NULL means no limit.
  monthly_budget_cents integer CHECK (monthly_budget_cents IS NULL OR monthly_budget_cents >= 0),
  max_pages integer NOT NULL DEFAULT 60 CHECK (max_pages BETWEEN 1 AND 300),
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text REFERENCES auth_user (id),
  CONSTRAINT scan_settings_ai_needs_approval CHECK (NOT ai_enabled OR data_approved_at IS NOT NULL)
);

-- Numbering for scans (SC-1001 onward), for existing companies. New companies get it on creation.
INSERT INTO document_sequence (company_id, kind, prefix, next_value, pad)
SELECT id, 'scan', 'SC-', 1001, 4 FROM company
ON CONFLICT (company_id, kind) DO NOTHING;

-- ---------------------------------------------------------------------------
-- S01 · One uploaded or photographed file. The original is kept exactly as received; the working
-- copy (rotated, converted from HEIC, reduced in size) is what people see and what is read.
-- ---------------------------------------------------------------------------
CREATE TABLE scan_submission (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  number text NOT NULL,
  capture text NOT NULL CHECK (capture IN ('upload', 'camera')),
  -- queued: waiting for the reader · reading: being read · ready: drafts made, to check ·
  -- failed: reading gave up (enter by hand) · manual: no AI reading (split by hand) ·
  -- duplicate_file: identical to an earlier file, not read · closed: nothing more to do
  status text NOT NULL CHECK (status IN ('queued', 'reading', 'ready', 'failed', 'manual', 'duplicate_file', 'closed')),
  file_id uuid NOT NULL,
  work_file_id uuid NOT NULL,
  work_kind text NOT NULL CHECK (work_kind IN ('pdf', 'image')),
  page_count integer NOT NULL DEFAULT 1 CHECK (page_count > 0),
  rotation integer NOT NULL DEFAULT 0 CHECK (rotation IN (0, 90, 180, 270)),
  same_file_as uuid,
  same_file_workslips text[] NOT NULL DEFAULT '{}',
  ai_requested boolean NOT NULL DEFAULT false,
  note text,
  -- Why reading stopped or failed, in words the office can act on.
  error text,
  -- What the readers said about pages without tickets, or pages only one of them saw a ticket on.
  reading_note text,
  tickets_found integer,
  uploaded_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  closed_by text REFERENCES auth_user (id),
  close_reason text,
  revision integer NOT NULL DEFAULT 1,
  CONSTRAINT scan_submission_number_uq UNIQUE (company_id, number),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, file_id) REFERENCES stored_file (company_id, id),
  FOREIGN KEY (company_id, work_file_id) REFERENCES stored_file (company_id, id),
  FOREIGN KEY (company_id, same_file_as) REFERENCES scan_submission (company_id, id)
);
CREATE INDEX scan_submission_status_idx ON scan_submission (company_id, status, created_at DESC);

-- ---------------------------------------------------------------------------
-- C03 · Reading queue. A job is retried with a growing delay; after its last attempt it is "dead"
-- (the dead-letter state) and the scan shows as failed, ready to be entered by hand.
-- ---------------------------------------------------------------------------
CREATE TABLE scan_job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  submission_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'retry', 'done', 'dead', 'cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  run_after timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  last_error text,
  requested_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  FOREIGN KEY (company_id, submission_id) REFERENCES scan_submission (company_id, id) ON DELETE CASCADE
);
-- One open job per scan.
CREATE UNIQUE INDEX scan_job_one_open_uq ON scan_job (submission_id) WHERE status IN ('queued', 'running', 'retry');
CREATE INDEX scan_job_due_idx ON scan_job (run_after) WHERE status IN ('queued', 'retry');

-- ---------------------------------------------------------------------------
-- S02 · Every call to a reader, kept as returned (the raw reading), with its cost. Two readers
-- ("a" and "b") read each set of pages without seeing each other's answer.
-- ---------------------------------------------------------------------------
CREATE TABLE scan_reading (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  submission_id uuid NOT NULL,
  job_id uuid REFERENCES scan_job (id) ON DELETE SET NULL,
  attempt integer NOT NULL,
  reader text NOT NULL CHECK (reader IN ('a', 'b')),
  first_page integer NOT NULL,
  last_page integer NOT NULL,
  provider text NOT NULL,
  model text,
  status text NOT NULL CHECK (status IN ('ok', 'failed', 'timeout', 'refused', 'invalid')),
  output jsonb,
  error text,
  input_tokens integer,
  output_tokens integer,
  cost_microusd bigint,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  FOREIGN KEY (company_id, submission_id) REFERENCES scan_submission (company_id, id) ON DELETE CASCADE
);
CREATE INDEX scan_reading_submission_idx ON scan_reading (company_id, submission_id);
CREATE INDEX scan_reading_month_idx ON scan_reading (company_id, started_at);

-- ---------------------------------------------------------------------------
-- S02–S03 · One ticket found in a scan (by the readers, or split by hand). The suggestion holds
-- both readings and the compared value for each field and is never changed afterwards: people's
-- corrections are revisions of the draft workslip, so suggestions and human edits stay separate.
-- ---------------------------------------------------------------------------
CREATE TABLE scan_ticket (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  submission_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  pages integer[] NOT NULL CHECK (cardinality(pages) > 0),
  region text,
  origin text NOT NULL CHECK (origin IN ('reading', 'manual')),
  -- both: both readers found it · one_reader: only one did · manual: split by hand
  agreement text NOT NULL CHECK (agreement IN ('both', 'one_reader', 'manual')),
  suggestion jsonb NOT NULL DEFAULT '{}',
  flags jsonb NOT NULL DEFAULT '[]',
  file_id uuid,
  workslip_id uuid,
  status text NOT NULL DEFAULT 'draft_created' CHECK (status IN ('draft_created', 'skipped', 'superseded')),
  skip_reason text,
  reading_attempt integer,
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, submission_id) REFERENCES scan_submission (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, file_id) REFERENCES stored_file (company_id, id),
  FOREIGN KEY (company_id, workslip_id) REFERENCES workslip (company_id, id),
  CONSTRAINT scan_ticket_draft_has_workslip CHECK (status <> 'draft_created' OR workslip_id IS NOT NULL)
);
CREATE UNIQUE INDEX scan_ticket_seq_uq ON scan_ticket (submission_id, seq);
CREATE UNIQUE INDEX scan_ticket_workslip_uq ON scan_ticket (workslip_id) WHERE workslip_id IS NOT NULL;

-- The draft remembers where it came from (the scan, its pages and the reading).
ALTER TABLE workslip ADD COLUMN scan_ticket_id uuid;
ALTER TABLE workslip ADD CONSTRAINT workslip_scan_ticket_fk
  FOREIGN KEY (company_id, scan_ticket_id) REFERENCES scan_ticket (company_id, id);
CREATE INDEX workslip_scan_ticket_idx ON workslip (scan_ticket_id) WHERE scan_ticket_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- The scan worker reports in here, so the app can say whether reading is running and which reader
-- and model it uses. The API key itself is only ever given to the worker.
-- ---------------------------------------------------------------------------
CREATE TABLE scan_worker (
  id text PRIMARY KEY,
  reader text NOT NULL CHECK (reader IN ('anthropic', 'fake', 'none')),
  model text,
  note text,
  started_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
