-- 0005 · Company logo: a main logo and an optional version for the Dark theme.
-- Shown in the menu for everyone in the company. Additive only: existing companies keep no logo.
-- Replaced or removed logos stay in stored_file for the change history.

ALTER TABLE company
  ADD COLUMN logo_file_id uuid,
  ADD COLUMN logo_dark_file_id uuid,
  -- The logo must be a file of the same company.
  ADD CONSTRAINT company_logo_file_fk
    FOREIGN KEY (id, logo_file_id) REFERENCES stored_file (company_id, id),
  ADD CONSTRAINT company_logo_dark_file_fk
    FOREIGN KEY (id, logo_dark_file_id) REFERENCES stored_file (company_id, id);
