-- 0001 · Foundation: sign-in, companies, memberships, roles, preferences, audit, request keys, files.
-- Workplan: F01 (companies, sign-in, membership, roles, company selection, change history).

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Normalises a truck unit number for matching: case-insensitive, ignores spaces, dashes,
-- slashes and dots, and treats "07" and "7" as the same number.
CREATE FUNCTION normalize_unit_key(t text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN upper(regexp_replace(regexp_replace(btrim(t), '[[:space:]_/.-]+', '', 'g'), '^0+(?=[0-9])', ''));

-- Normalises a paper ticket reference for duplicate checks.
CREATE FUNCTION normalize_ticket_key(t text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN nullif(upper(regexp_replace(btrim(coalesce(t, '')), '[^[:alnum:]]+', '', 'g')), '');

-- ---------------------------------------------------------------------------
-- Sign-in (Better Auth). Users are people who sign in to the office app.
-- Drivers and brokers are NOT users and never receive accounts here.
-- ---------------------------------------------------------------------------
CREATE TABLE auth_user (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  email_verified boolean NOT NULL DEFAULT false,
  image text,
  -- Identity-provider subject (Amazon Cognito "sub") for the AWS deployment; null for local sign-in.
  external_subject text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX auth_user_email_uq ON auth_user (lower(email));

CREATE TABLE auth_session (
  id text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  token text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ip_address text,
  user_agent text,
  user_id text NOT NULL REFERENCES auth_user (id) ON DELETE CASCADE
);
CREATE INDEX auth_session_user_idx ON auth_session (user_id);

CREATE TABLE auth_account (
  id text PRIMARY KEY,
  account_id text NOT NULL,
  provider_id text NOT NULL,
  user_id text NOT NULL REFERENCES auth_user (id) ON DELETE CASCADE,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_account_user_idx ON auth_account (user_id);

CREATE TABLE auth_verification (
  id text PRIMARY KEY,
  identifier text NOT NULL,
  value text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_verification_identifier_idx ON auth_verification (identifier);

-- Users allowed to create new companies (platform-level, not company-level).
CREATE TABLE platform_role (
  user_id text PRIMARY KEY REFERENCES auth_user (id) ON DELETE CASCADE,
  can_create_companies boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Companies and access
-- ---------------------------------------------------------------------------
CREATE TABLE company (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name text NOT NULL CHECK (length(btrim(legal_name)) > 0),
  trade_name text,
  is_demo boolean NOT NULL DEFAULT false,
  address_line1 text,
  address_line2 text,
  city text,
  province char(2) NOT NULL DEFAULT 'ON',
  postal_code text,
  country char(2) NOT NULL DEFAULT 'CA',
  phone text,
  email text,
  currency char(3) NOT NULL DEFAULT 'CAD' CONSTRAINT company_currency_cad CHECK (currency = 'CAD'),
  timezone text NOT NULL DEFAULT 'America/Toronto',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text REFERENCES auth_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text REFERENCES auth_user (id)
);
-- At most one demo company.
CREATE UNIQUE INDEX company_single_demo_uq ON company (is_demo) WHERE is_demo;

-- Only the demo company may ever be deleted (demo reset). Real company records are permanent.
CREATE FUNCTION protect_company_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT OLD.is_demo THEN
    RAISE EXCEPTION 'Company % is not a demo company and cannot be deleted', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER company_protect_delete BEFORE DELETE ON company
  FOR EACH ROW EXECUTE FUNCTION protect_company_delete();

CREATE TABLE membership (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES auth_user (id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text REFERENCES auth_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT membership_company_user_uq UNIQUE (company_id, user_id),
  UNIQUE (company_id, id)
);
CREATE INDEX membership_user_idx ON membership (user_id);

CREATE TABLE membership_role (
  membership_id uuid NOT NULL REFERENCES membership (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('administrator', 'office_clerk', 'reviewer', 'finance')),
  PRIMARY KEY (membership_id, role)
);

CREATE TABLE user_preference (
  user_id text PRIMARY KEY REFERENCES auth_user (id) ON DELETE CASCADE,
  theme text NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark', 'system')),
  last_company_id uuid REFERENCES company (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Change history (audit) and request keys (safe retries)
-- ---------------------------------------------------------------------------
CREATE TABLE audit_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id uuid REFERENCES company (id) ON DELETE CASCADE,
  actor_user_id text REFERENCES auth_user (id),
  operation text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  revision integer,
  reason text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_event_company_idx ON audit_event (company_id, created_at DESC);
CREATE INDEX audit_event_entity_idx ON audit_event (company_id, entity_type, entity_id);

-- Audit rows are append-only (only removed together with the demo company).
CREATE FUNCTION audit_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Change history cannot be edited' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER audit_event_no_update BEFORE UPDATE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION audit_event_append_only();

-- One row per (scope, operation, request key). An identical retry returns the stored result;
-- reusing a key with different data is rejected.
CREATE TABLE request_log (
  scope text NOT NULL,
  operation text NOT NULL,
  request_key uuid NOT NULL,
  body_hash text NOT NULL,
  result jsonb,
  actor_user_id text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, operation, request_key)
);

-- Company document numbering (workslips now; invoices and receipts later).
CREATE TABLE document_sequence (
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  kind text NOT NULL,
  prefix text NOT NULL,
  next_value bigint NOT NULL DEFAULT 1 CHECK (next_value > 0),
  pad integer NOT NULL DEFAULT 4,
  PRIMARY KEY (company_id, kind)
);

-- ---------------------------------------------------------------------------
-- Private files (evidence). Bytes live in private storage; only metadata here.
-- ---------------------------------------------------------------------------
CREATE TABLE stored_file (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  storage_key text NOT NULL UNIQUE,
  original_name text NOT NULL,
  content_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL,
  uploaded_by text NOT NULL REFERENCES auth_user (id),
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE INDEX stored_file_hash_idx ON stored_file (company_id, sha256);
