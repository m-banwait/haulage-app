-- v1.1 · Bring your own key: each company's administrator enters the company's own Anthropic API
-- key in Settings → Scanning, and that company's scans are read (and billed) with it. Additive only.
--
-- The key is encrypted by the app (AES-256-GCM) before it reaches the database. The encryption key
-- is kept outside the database (APP_SECRETS_KEY, or a key file in its own Docker volume; see
-- src/server/secrets.ts), so neither the database nor its backups can show a company's API key.
-- Only the last 4 characters are stored readable, to tell keys apart.

CREATE TABLE company_secret (
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('anthropic_api_key')),
  -- New for every save, so a failure with an old key never marks a newer one as refused.
  key_version uuid NOT NULL DEFAULT gen_random_uuid(),
  ciphertext bytea NOT NULL,
  iv bytea NOT NULL CHECK (octet_length(iv) = 12),
  auth_tag bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
  -- Fingerprint of the encryption key used; a different one means "cannot be read on this computer".
  key_id text NOT NULL,
  last4 text NOT NULL CHECK (char_length(last4) = 4),
  -- accepted: Anthropic accepted it; not_checked: Anthropic could not be asked when it was saved;
  -- refused: Anthropic refused it while reading a scan.
  check_status text NOT NULL CHECK (check_status IN ('accepted', 'not_checked', 'refused')),
  check_note text,
  checked_at timestamptz,
  set_by text NOT NULL REFERENCES auth_user (id),
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, kind)
);
