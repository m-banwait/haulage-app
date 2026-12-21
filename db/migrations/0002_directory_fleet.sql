-- 0002 · Directory, operational settings, rates and fleet.
-- Workplan: F02 (settings, contractors, effective-dated rates), FL01–FL03 (fleet, history, lookup).

-- ---------------------------------------------------------------------------
-- Customers, drivers (independent contractors) and brokers
-- ---------------------------------------------------------------------------
CREATE TABLE customer (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  legal_name text,
  contact_name text,
  email text,
  phone text,
  address_line1 text,
  address_line2 text,
  city text,
  province char(2),
  postal_code text,
  notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text REFERENCES auth_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX customer_name_uq ON customer (company_id, lower(btrim(name)));

-- Drivers are independent contractors who operate company trucks. They have payee records,
-- never sign-in accounts.
CREATE TABLE driver (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  legal_name text NOT NULL CHECK (length(btrim(legal_name)) > 0),
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  business_name text,
  email text,
  phone text,
  address_line1 text,
  address_line2 text,
  city text,
  province char(2),
  postal_code text,
  payment_terms text,
  notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text REFERENCES auth_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);

CREATE TABLE broker (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  legal_name text NOT NULL CHECK (length(btrim(legal_name)) > 0),
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  contact_name text,
  email text,
  phone text,
  address_line1 text,
  address_line2 text,
  city text,
  province char(2),
  postal_code text,
  payment_terms text,
  notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text REFERENCES auth_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX broker_name_uq ON broker (company_id, lower(btrim(display_name)));

-- GST/HST registration history for a driver or broker (T01). A company registration never
-- establishes a contractor's status; each payee has its own dated record and evidence.
CREATE TABLE payee_tax_registration (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  payee_type text NOT NULL CHECK (payee_type IN ('driver', 'broker')),
  driver_id uuid,
  broker_id uuid,
  payee_key uuid GENERATED ALWAYS AS (coalesce(driver_id, broker_id)) STORED,
  status text NOT NULL CHECK (status IN ('registered', 'not_registered', 'unknown')),
  gst_hst_number text,
  effective_from date NOT NULL,
  effective_to date,
  verified_on date,
  transaction_date_checked date,
  verification_method text,
  evidence_note text,
  evidence_file_id uuid,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payee_tax_registration_one_payee CHECK (
    (payee_type = 'driver' AND driver_id IS NOT NULL AND broker_id IS NULL)
    OR (payee_type = 'broker' AND broker_id IS NOT NULL AND driver_id IS NULL)),
  CONSTRAINT payee_tax_registration_number_format CHECK (
    status <> 'registered' OR gst_hst_number ~ '^[0-9]{9}RT[0-9]{4}$'),
  CONSTRAINT payee_tax_registration_dates CHECK (effective_to IS NULL OR effective_to > effective_from),
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  FOREIGN KEY (company_id, evidence_file_id) REFERENCES stored_file (company_id, id),
  CONSTRAINT payee_tax_registration_no_overlap EXCLUDE USING gist (
    company_id WITH =, payee_key WITH =, daterange(effective_from, effective_to) WITH &&)
);

-- ---------------------------------------------------------------------------
-- Sites, jobs, materials and units
-- ---------------------------------------------------------------------------
CREATE TABLE site (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  address text,
  notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text REFERENCES auth_user (id),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX site_name_uq ON site (company_id, lower(btrim(name)));

CREATE TABLE job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  code text,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  description text,
  pickup_site_id uuid,
  dropoff_site_id uuid,
  start_date date,
  end_date date,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text REFERENCES auth_user (id),
  FOREIGN KEY (company_id, customer_id) REFERENCES customer (company_id, id),
  FOREIGN KEY (company_id, pickup_site_id) REFERENCES site (company_id, id),
  FOREIGN KEY (company_id, dropoff_site_id) REFERENCES site (company_id, id),
  CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX job_code_uq ON job (company_id, lower(btrim(code))) WHERE code IS NOT NULL;

CREATE TABLE material (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  code text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text REFERENCES auth_user (id),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX material_name_uq ON material (company_id, lower(btrim(name)));

-- Units: time is normalised to hours, weight to metric tonnes, counts to loads.
-- A weight is never guessed: tonnes, short tons, kilograms and pounds are separate units.
CREATE TABLE unit_of_measure (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  code text NOT NULL,
  label text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('time', 'weight', 'count')),
  to_base numeric(20, 10) NOT NULL CHECK (to_base > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT unit_code_uq UNIQUE (company_id, code),
  UNIQUE (company_id, id)
);

-- ---------------------------------------------------------------------------
-- Effective-dated rates (restricted: visible only with pricing permission).
-- Rates are never edited in place; a new version ends the previous one.
-- ---------------------------------------------------------------------------
CREATE TABLE customer_rate (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  job_id uuid,
  material_id uuid,
  unit_id uuid NOT NULL,
  rate numeric(14, 4) NOT NULL CHECK (rate >= 0),
  currency char(3) NOT NULL DEFAULT 'CAD',
  tax_inclusive boolean NOT NULL DEFAULT false,
  effective_from date NOT NULL,
  effective_to date,
  reason text,
  scope_key text GENERATED ALWAYS AS (
    customer_id::text || ':' || coalesce(job_id::text, '*') || ':' || coalesce(material_id::text, '*') || ':' || unit_id::text
  ) STORED,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, customer_id) REFERENCES customer (company_id, id),
  FOREIGN KEY (company_id, job_id) REFERENCES job (company_id, id),
  FOREIGN KEY (company_id, material_id) REFERENCES material (company_id, id),
  FOREIGN KEY (company_id, unit_id) REFERENCES unit_of_measure (company_id, id),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  CONSTRAINT customer_rate_no_overlap EXCLUDE USING gist (
    company_id WITH =, scope_key WITH =, daterange(effective_from, effective_to) WITH &&),
  UNIQUE (company_id, id)
);

CREATE TABLE payee_rate (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  payee_type text NOT NULL CHECK (payee_type IN ('driver', 'broker')),
  driver_id uuid,
  broker_id uuid,
  basis text NOT NULL CHECK (basis IN ('per_unit', 'flat_ticket')),
  unit_id uuid,
  rate numeric(14, 4) NOT NULL CHECK (rate >= 0),
  currency char(3) NOT NULL DEFAULT 'CAD',
  effective_from date NOT NULL,
  effective_to date,
  reason text,
  scope_key text GENERATED ALWAYS AS (
    coalesce(driver_id, broker_id)::text || ':' || coalesce(unit_id::text, 'flat')
  ) STORED,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payee_rate_one_payee CHECK (
    (payee_type = 'driver' AND driver_id IS NOT NULL AND broker_id IS NULL)
    OR (payee_type = 'broker' AND broker_id IS NOT NULL AND driver_id IS NULL)),
  CHECK ((basis = 'per_unit' AND unit_id IS NOT NULL) OR (basis = 'flat_ticket' AND unit_id IS NULL)),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  FOREIGN KEY (company_id, unit_id) REFERENCES unit_of_measure (company_id, id),
  CONSTRAINT payee_rate_no_overlap EXCLUDE USING gist (
    company_id WITH =, scope_key WITH =, daterange(effective_from, effective_to) WITH &&),
  UNIQUE (company_id, id)
);

-- ---------------------------------------------------------------------------
-- Fleet (FL01–FL02). A truck keeps one permanent internal ID for life.
-- ---------------------------------------------------------------------------
CREATE TABLE truck (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  ownership text NOT NULL CHECK (ownership IN ('own', 'brokered')),
  broker_id uuid,
  -- 'own' for the company's fleet, otherwise the owning broker. Unit numbers are unique per scope.
  fleet_scope text GENERATED ALWAYS AS (CASE WHEN ownership = 'own' THEN 'own' ELSE broker_id::text END) STORED,
  plate text,
  vin text,
  make text,
  model text,
  year integer CHECK (year IS NULL OR year BETWEEN 1950 AND 2100),
  notes text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  archived_at timestamptz,
  archived_reason text,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text REFERENCES auth_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT truck_ownership_broker CHECK (
    (ownership = 'own' AND broker_id IS NULL) OR (ownership = 'brokered' AND broker_id IS NOT NULL)),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, fleet_scope)
);

-- Ownership and broker are permanent: a different owner means a different truck record.
CREATE FUNCTION truck_identity_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ownership IS DISTINCT FROM OLD.ownership OR NEW.broker_id IS DISTINCT FROM OLD.broker_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'A truck''s ownership and broker cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER truck_identity_immutable BEFORE UPDATE ON truck
  FOR EACH ROW EXECUTE FUNCTION truck_identity_immutable();

-- Unit numbers with date ranges [valid_from, valid_to). No two trucks in the same fleet scope can
-- hold the same number on the same day; different brokers may both use "07".
CREATE TABLE truck_unit_number (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  truck_id uuid NOT NULL,
  fleet_scope text NOT NULL,
  unit_number text NOT NULL CHECK (length(btrim(unit_number)) BETWEEN 1 AND 20),
  unit_key text GENERATED ALWAYS AS (normalize_unit_key(unit_number)) STORED,
  valid_from date NOT NULL,
  valid_to date,
  reason text,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  FOREIGN KEY (company_id, truck_id, fleet_scope) REFERENCES truck (company_id, id, fleet_scope) ON DELETE CASCADE,
  CONSTRAINT truck_unit_number_unique_in_fleet EXCLUDE USING gist (
    company_id WITH =, fleet_scope WITH =, unit_key WITH =, daterange(valid_from, valid_to) WITH &&),
  CONSTRAINT truck_unit_number_one_at_a_time EXCLUDE USING gist (
    truck_id WITH =, daterange(valid_from, valid_to) WITH &&)
);
CREATE INDEX truck_unit_number_key_idx ON truck_unit_number (company_id, unit_key);

-- Who the truck's work belongs to, over time, with inclusive start and exclusive end.
-- Drivered: exactly one company driver and no broker. Brokered: exactly one broker and no driver.
CREATE TABLE truck_assignment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  truck_id uuid NOT NULL,
  assignment_type text NOT NULL CHECK (assignment_type IN ('drivered', 'brokered')),
  driver_id uuid,
  broker_id uuid,
  valid_during tstzrange NOT NULL,
  notes text,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_by text REFERENCES auth_user (id),
  ended_at timestamptz,
  end_reason text,
  CONSTRAINT truck_assignment_one_payee CHECK (
    (assignment_type = 'drivered' AND driver_id IS NOT NULL AND broker_id IS NULL)
    OR (assignment_type = 'brokered' AND broker_id IS NOT NULL AND driver_id IS NULL)),
  CONSTRAINT truck_assignment_range_shape CHECK (
    NOT isempty(valid_during) AND lower_inc(valid_during) AND NOT upper_inc(valid_during)
    AND NOT lower_inf(valid_during)),
  FOREIGN KEY (company_id, truck_id) REFERENCES truck (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  FOREIGN KEY (company_id, broker_id) REFERENCES broker (company_id, id),
  CONSTRAINT truck_assignment_no_overlap EXCLUDE USING gist (truck_id WITH =, valid_during WITH &&),
  UNIQUE (company_id, id)
);
CREATE INDEX truck_assignment_driver_idx ON truck_assignment (company_id, driver_id);
CREATE INDEX truck_assignment_broker_idx ON truck_assignment (company_id, broker_id);

-- The assignment must match the truck: company trucks take drivers, brokered trucks take only
-- their own broker.
CREATE FUNCTION check_truck_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t record;
BEGIN
  SELECT ownership, broker_id INTO t FROM truck WHERE id = NEW.truck_id AND company_id = NEW.company_id;
  IF t.ownership = 'own' AND NEW.assignment_type <> 'drivered' THEN
    RAISE EXCEPTION 'Company trucks can only be assigned to a company driver'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'truck_assignment_matches_truck';
  END IF;
  IF t.ownership = 'brokered' AND (NEW.assignment_type <> 'brokered' OR NEW.broker_id <> t.broker_id) THEN
    RAISE EXCEPTION 'A brokered truck can only be assigned to its own broker'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'truck_assignment_matches_truck';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER truck_assignment_matches_truck BEFORE INSERT OR UPDATE ON truck_assignment
  FOR EACH ROW EXECUTE FUNCTION check_truck_assignment();

-- ---------------------------------------------------------------------------
-- CSV imports: one key per file and row, so replaying a file creates nothing new.
-- ---------------------------------------------------------------------------
CREATE TABLE import_batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  kind text NOT NULL,
  file_name text NOT NULL,
  file_sha256 text NOT NULL,
  row_count integer NOT NULL,
  created_rows integer NOT NULL DEFAULT 0,
  skipped_rows integer NOT NULL DEFAULT 0,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);

CREATE TABLE import_row (
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  import_key text NOT NULL,
  batch_id uuid NOT NULL,
  row_number integer NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, import_key),
  FOREIGN KEY (company_id, batch_id) REFERENCES import_batch (company_id, id)
);
