-- Rollback for 069: back to the 062 assign_queue_number(), which keeps the
-- number of a row that moves while it isn't 'confirmed'.

CREATE OR REPLACE FUNCTION assign_queue_number()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  b businesses%ROWTYPE;
  v_is_owner boolean;
  v_taken integer;
  v_start time;
BEGIN
  -- queue_realign() is placing these rows itself, in this transaction only.
  IF current_setting('beshola.queue_realign', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF NEW.status <> 'confirmed' THEN
    RETURN NEW;
  END IF;
  SELECT * INTO b FROM businesses WHERE id = NEW.business_id;
  IF b.booking_mode IS DISTINCT FROM 'queue' THEN
    NEW.queue_number := NULL;
    RETURN NEW;
  END IF;

  v_start := queue_period_start(NEW.business_id, NEW.branch_id, NEW.appointment_date, NEW.appointment_time);
  IF v_start IS NOT NULL THEN
    NEW.appointment_time := v_start;
  END IF;

  -- An update keeps its number unless the visit moved to another period.
  IF TG_OP = 'UPDATE' AND OLD.queue_number IS NOT NULL
     AND NEW.appointment_date = OLD.appointment_date
     AND NEW.branch_id IS NOT DISTINCT FROM OLD.branch_id
     AND queue_period_of(NEW.business_id, NEW.branch_id, NEW.appointment_date, NEW.appointment_time)
       = queue_period_of(OLD.business_id, OLD.branch_id, OLD.appointment_date, OLD.appointment_time) THEN
    NEW.appointment_time := OLD.appointment_time;
    NEW.queue_number := OLD.queue_number;
    RETURN NEW;
  END IF;

  -- One booking at a time per period (the key is the period's start).
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'queue|' || NEW.business_id::text || '|' || coalesce(NEW.branch_id::text, '') || '|'
      || NEW.appointment_date::text || '|' || NEW.appointment_time::text, 0));

  v_is_owner := auth.uid() IS NOT NULL AND b.owner_id = auth.uid();
  IF NOT v_is_owner AND coalesce(auth.role(), '') <> 'service_role' AND b.queue_limit IS NOT NULL THEN
    SELECT count(*) INTO v_taken FROM appointments a
      WHERE a.business_id = NEW.business_id AND a.branch_id IS NOT DISTINCT FROM NEW.branch_id
        AND a.appointment_date = NEW.appointment_date
        AND queue_period_of(a.business_id, a.branch_id, a.appointment_date, a.appointment_time) = NEW.appointment_time
        AND a.status IN ('confirmed', 'completed', 'no_show')
        AND a.id <> coalesce(NEW.id, gen_random_uuid());
    IF v_taken >= b.queue_limit THEN
      RAISE EXCEPTION 'QUEUE_FULL: this period is fully booked';
    END IF;
  END IF;

  -- The highest number anywhere in the period, old start times included.
  SELECT coalesce(max(a.queue_number), 0) + 1 INTO NEW.queue_number FROM appointments a
    WHERE a.business_id = NEW.business_id AND a.branch_id IS NOT DISTINCT FROM NEW.branch_id
      AND a.appointment_date = NEW.appointment_date
      AND a.id <> coalesce(NEW.id, gen_random_uuid())
      AND queue_period_of(a.business_id, a.branch_id, a.appointment_date, a.appointment_time) = NEW.appointment_time;
  RETURN NEW;
END;
$$;
