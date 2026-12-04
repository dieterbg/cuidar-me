-- Apply in a coordinated maintenance window with the new server actions.
BEGIN;
-- Economic state is no longer writable through a patient's REST session.
-- The authenticated actions authorize first, then use service-only RPCs.
CREATE OR REPLACE FUNCTION public.app_protect_patient_economy()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
    IF public.app_request_is_privileged() THEN RETURN NEW; END IF;
    IF TG_OP = 'INSERT' THEN
        NEW.gamification := '{"totalPoints":0,"level":1,"badges":[]}'::jsonb;
        NEW.total_points := 0;
        NEW.level := (jsonb_populate_record(NULL::public.patients, '{"level":1}'::jsonb)).level;
        NEW.badges := (jsonb_populate_record(NULL::public.patients, '{"badges":[]}'::jsonb)).badges;
    ELSIF NEW.gamification IS DISTINCT FROM OLD.gamification
       OR NEW.total_points IS DISTINCT FROM OLD.total_points
       OR NEW.level IS DISTINCT FROM OLD.level
       OR NEW.badges IS DISTINCT FROM OLD.badges THEN
        RAISE EXCEPTION 'Economic state must be changed by the authorized server' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS app_protect_patient_economy ON public.patients;
CREATE TRIGGER app_protect_patient_economy BEFORE INSERT OR UPDATE ON public.patients
    FOR EACH ROW EXECUTE FUNCTION public.app_protect_patient_economy();

-- Compare-and-swap protects quick-action cooldowns and one-time profile awards.
-- A stale writer must retry from fresh data, never replace a newer balance.
CREATE OR REPLACE FUNCTION public.commit_patient_gamification(
    p_patient_id uuid, p_expected jsonb, p_updated jsonb, p_clear_checkin boolean DEFAULT false,
    p_weight_kg numeric DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    previous jsonb;
BEGIN
    SELECT gamification INTO previous FROM public.patients WHERE id = p_patient_id FOR UPDATE;
    IF NOT FOUND OR previous IS DISTINCT FROM p_expected THEN RETURN false; END IF;
    IF jsonb_typeof(p_updated) <> 'object' OR coalesce((p_updated->>'totalPoints')::integer, -1) < 0 THEN
        RAISE EXCEPTION 'Invalid gamification state';
    END IF;
    -- Weekly weight and its summary must commit together. A stale request
    -- returns above before inserting a second measurement.
    IF p_weight_kg IS NOT NULL THEN
        IF p_weight_kg < 30 OR p_weight_kg > 300 THEN RAISE EXCEPTION 'Invalid weekly weight'; END IF;
        INSERT INTO public.health_metrics(patient_id, date, weight_kg)
            VALUES (p_patient_id, (now() AT TIME ZONE 'America/Sao_Paulo')::date, p_weight_kg);
    END IF;
    UPDATE public.patients SET
        gamification = p_updated,
        total_points = (p_updated->>'totalPoints')::integer,
        level = CASE WHEN p_updated ? 'level' THEN (jsonb_populate_record(NULL::public.patients, p_updated)).level ELSE level END,
        badges = CASE WHEN p_updated ? 'badges' THEN (jsonb_populate_record(NULL::public.patients, p_updated)).badges ELSE badges END,
        last_checkin_type = CASE WHEN p_clear_checkin THEN NULL ELSE last_checkin_type END,
        last_checkin_at = CASE WHEN p_clear_checkin THEN NULL ELSE last_checkin_at END
    WHERE id = p_patient_id;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.commit_patient_gamification(uuid, jsonb, jsonb, boolean, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_patient_gamification(uuid, jsonb, jsonb, boolean, numeric) TO service_role;
COMMIT;
