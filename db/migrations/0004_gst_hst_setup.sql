-- 0004 · GST/HST configuration (T01): registration, method, fiscal year, filing frequency,
-- reporting periods with separate filing and payment deadlines, dated rate schedule, reviewer.

CREATE TABLE company_tax_profile (
  company_id uuid PRIMARY KEY REFERENCES company (id) ON DELETE CASCADE,
  legal_name text,
  business_name text,
  -- Business number + program identifier + reference number, e.g. 123456789RT0001.
  gst_hst_account text CONSTRAINT tax_profile_account_format CHECK (
    gst_hst_account IS NULL OR gst_hst_account ~ '^[0-9]{9}RT[0-9]{4}$'),
  registration_effective_from date,
  registration_effective_to date,
  -- 'unconfirmed' until the company's actual method is verified. Live posting (v0.2+) will be
  -- blocked while unconfirmed.
  method text NOT NULL DEFAULT 'unconfirmed' CHECK (method IN ('unconfirmed', 'regular', 'quick')),
  method_confirmed_on date,
  method_confirmed_by text REFERENCES auth_user (id),
  province char(2) NOT NULL DEFAULT 'ON',
  -- Annual filing deadlines differ for individuals (sole proprietors) with a Dec 31 year-end.
  filer_type text NOT NULL DEFAULT 'corporation' CHECK (filer_type IN ('corporation', 'individual')),
  fiscal_year_end_month integer CHECK (fiscal_year_end_month BETWEEN 1 AND 12),
  fiscal_year_end_day integer CHECK (fiscal_year_end_day BETWEEN 1 AND 31),
  reviewer_user_id text REFERENCES auth_user (id),
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text REFERENCES auth_user (id),
  CHECK (registration_effective_to IS NULL OR registration_effective_from IS NULL
         OR registration_effective_to > registration_effective_from),
  CHECK (method <> 'unconfirmed' OR method_confirmed_on IS NULL)
);

-- Filing frequency can change over time (dated, no overlaps). Never guessed: 'confirmed' records
-- whether the company has verified it with its CRA account or accountant.
CREATE TABLE tax_filing_frequency (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  frequency text NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'annual')),
  effective_from date NOT NULL,
  effective_to date,
  confirmed boolean NOT NULL DEFAULT false,
  note text,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  CONSTRAINT tax_filing_frequency_no_overlap EXCLUDE USING gist (
    company_id WITH =, daterange(effective_from, effective_to) WITH &&)
);

-- Reporting periods use Ontario calendar dates, inclusive of both start and end.
-- Overlaps are impossible; gaps are prevented by the application and reported if present.
CREATE TABLE tax_reporting_period (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  start_date date NOT NULL,
  end_date date NOT NULL,
  frequency text NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'annual')),
  filing_due_date date NOT NULL,
  payment_due_date date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'locked')),
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date),
  CHECK (filing_due_date > end_date AND payment_due_date > end_date),
  CONSTRAINT tax_reporting_period_no_overlap EXCLUDE USING gist (
    company_id WITH =, daterange(start_date, end_date, '[]') WITH &&),
  UNIQUE (company_id, id)
);

-- Dated rate schedule. Rates are versioned, never edited in place.
CREATE TABLE tax_rate (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  code text NOT NULL,
  label text NOT NULL,
  province char(2) NOT NULL,
  rate numeric(7, 5) NOT NULL CHECK (rate >= 0 AND rate < 1),
  effective_from date NOT NULL,
  effective_to date,
  rule_version text NOT NULL,
  source_url text,
  created_by text REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  CONSTRAINT tax_rate_no_overlap EXCLUDE USING gist (
    company_id WITH =, code WITH =, daterange(effective_from, effective_to) WITH &&),
  UNIQUE (company_id, id)
);
