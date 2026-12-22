-- 0011 · Any company driver on any company truck on any day. Additive only.
--
-- A company truck's dated assignment is now its *default* driver, and it is optional. The office
-- can put a different driver on the truck for a day (truck_day_driver), and each ticket records
-- the driver who actually did the work. Brokered trucks are unchanged: their work belongs only to
-- their broker, through the dated assignment, and never to a company driver.
--
-- The one-payee rule stays: drivered = one company driver and no broker; brokered = one broker
-- and no driver (workslip_approval_exactly_one_payee).

-- Where the ticket's driver came from: the truck's default, the driver set for that day, or a
-- choice made on the ticket itself. NULL on brokered tickets and on revisions saved before 0011.
ALTER TABLE workslip_revision
  ADD COLUMN driver_source text
    CONSTRAINT workslip_revision_driver_source CHECK (driver_source IN ('default', 'day', 'ticket'));
ALTER TABLE workslip_approval
  ADD COLUMN driver_source text
    CONSTRAINT workslip_approval_driver_source CHECK (driver_source IN ('default', 'day', 'ticket'));

-- A drivered approval no longer needs a truck assignment (the truck may have no default driver,
-- or another driver drove that day). A brokered approval still needs its broker's assignment.
ALTER TABLE workslip_approval ALTER COLUMN assignment_id DROP NOT NULL;
ALTER TABLE workslip_approval ADD CONSTRAINT workslip_approval_brokered_has_assignment
  CHECK (assignment_type = 'drivered' OR assignment_id IS NOT NULL);
ALTER TABLE workslip_approval ADD CONSTRAINT workslip_approval_driver_source_drivered
  CHECK (driver_source IS NULL OR assignment_type = 'drivered');

-- The driver on a company truck for one day. Removing one is recorded, never deleted.
CREATE TABLE truck_day_driver (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE CASCADE,
  truck_id uuid NOT NULL,
  work_date date NOT NULL,
  driver_id uuid NOT NULL,
  note text,
  created_by text NOT NULL REFERENCES auth_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_by text REFERENCES auth_user (id),
  removed_at timestamptz,
  remove_reason text,
  CONSTRAINT truck_day_driver_removed CHECK ((removed_at IS NULL) = (removed_by IS NULL)),
  FOREIGN KEY (company_id, truck_id) REFERENCES truck (company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, driver_id) REFERENCES driver (company_id, id),
  UNIQUE (company_id, id)
);
-- One driver per truck per day at a time. A driver may be on two trucks the same day (a mid-day
-- change of truck): each ticket names its own driver.
CREATE UNIQUE INDEX truck_day_driver_one_uq ON truck_day_driver (truck_id, work_date) WHERE removed_at IS NULL;
CREATE INDEX truck_day_driver_driver_idx ON truck_day_driver (company_id, driver_id, work_date);

CREATE FUNCTION truck_day_driver_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  own text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Only the removal may be recorded afterwards.
    IF OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL
       OR (NEW.company_id, NEW.truck_id, NEW.work_date, NEW.driver_id, NEW.note, NEW.created_by, NEW.created_at)
          IS DISTINCT FROM
          (OLD.company_id, OLD.truck_id, OLD.work_date, OLD.driver_id, OLD.note, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'A driver for the day can only be removed, not changed'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT ownership INTO own FROM truck WHERE id = NEW.truck_id AND company_id = NEW.company_id;
  IF own IS DISTINCT FROM 'own' THEN
    RAISE EXCEPTION 'Only company trucks take a driver for the day. A brokered truck''s work belongs to its broker'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'truck_day_driver_own_truck';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER truck_day_driver_check BEFORE INSERT OR UPDATE ON truck_day_driver
  FOR EACH ROW EXECUTE FUNCTION truck_day_driver_check();
