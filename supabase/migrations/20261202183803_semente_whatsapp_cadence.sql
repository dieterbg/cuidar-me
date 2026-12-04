BEGIN;

CREATE TABLE public.semente_whatsapp_preferences (
    patient_id uuid PRIMARY KEY REFERENCES public.patients(id) ON DELETE CASCADE,
    opted_in_at timestamptz NOT NULL,
    opted_out_at timestamptz,
    last_portal_visit_at timestamptz
);
ALTER TABLE public.semente_whatsapp_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.semente_whatsapp_preferences FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.semente_whatsapp_preferences TO service_role;

CREATE FUNCTION public.update_semente_whatsapp_preference(p_user_id uuid, p_enabled boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    patient public.patients%ROWTYPE;
    enabled boolean;
BEGIN
    SELECT * INTO patient FROM public.patients WHERE user_id = p_user_id AND plan = 'freemium' AND status = 'active';
    IF NOT FOUND THEN RETURN jsonb_build_object('available', false, 'enabled', false); END IF;

    IF p_enabled IS FALSE THEN
        UPDATE public.semente_whatsapp_preferences SET opted_out_at = now()
        WHERE patient_id = patient.id AND opted_out_at IS NULL;
    END IF;

    IF patient.whatsapp_consent_at IS NULL OR patient.whatsapp_opted_out_at IS NOT NULL
       OR nullif(patient.whatsapp_number, '') IS NULL
       OR EXISTS (SELECT 1 FROM public.whatsapp_suppressions WHERE recipient = patient.whatsapp_number) THEN
        RETURN jsonb_build_object('available', false, 'enabled', false);
    END IF;

    IF p_enabled IS TRUE THEN
        INSERT INTO public.semente_whatsapp_preferences (patient_id, opted_in_at, last_portal_visit_at)
        VALUES (patient.id, now(), now())
        ON CONFLICT (patient_id) DO UPDATE SET opted_in_at = now(), opted_out_at = NULL, last_portal_visit_at = now()
        WHERE semente_whatsapp_preferences.opted_out_at IS NOT NULL;
    ELSIF p_enabled IS NULL THEN
        UPDATE public.semente_whatsapp_preferences SET last_portal_visit_at = now()
        WHERE patient_id = patient.id AND opted_out_at IS NULL
          AND (last_portal_visit_at IS NULL OR last_portal_visit_at < now() - interval '15 minutes');
    END IF;

    SELECT EXISTS (SELECT 1 FROM public.semente_whatsapp_preferences
                   WHERE patient_id = patient.id AND opted_out_at IS NULL) INTO enabled;
    RETURN jsonb_build_object('available', true, 'enabled', enabled);
END;
$$;
REVOKE ALL ON FUNCTION public.update_semente_whatsapp_preference(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_semente_whatsapp_preference(uuid, boolean) TO service_role;

CREATE FUNCTION public.enqueue_semente_whatsapp(p_day date, p_tip text, p_invite text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    scheduled_at timestamptz := (p_day + time '08:00') AT TIME ZONE 'America/Sao_Paulo';
    expires_at timestamptz := (p_day + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo';
    tips integer;
    invites integer;
BEGIN
    IF p_day IS NULL OR length(p_tip) > 500 OR length(p_invite) > 500 THEN
        RAISE EXCEPTION 'Invalid Semente campaign payload';
    END IF;

    WITH candidates AS (
        SELECT p.id, p.whatsapp_number, pref.opted_in_at, pref.last_portal_visit_at,
               p_day - (pref.opted_in_at AT TIME ZONE 'America/Sao_Paulo')::date AS days_since_opt_in
        FROM public.semente_whatsapp_preferences pref
        JOIN public.patients p ON p.id = pref.patient_id
        WHERE pref.opted_out_at IS NULL AND p.plan = 'freemium' AND p.status = 'active'
          AND p.whatsapp_consent_at IS NOT NULL AND p.whatsapp_opted_out_at IS NULL
          AND nullif(p.whatsapp_number, '') IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM public.whatsapp_suppressions s WHERE s.recipient = p.whatsapp_number)
    ), due AS (
        SELECT c.*, 'semente_tip' AS kind, p_tip AS content,
               'semente:tip:' || p_day::text AS event_key
        FROM candidates c WHERE c.days_since_opt_in >= 3 AND c.days_since_opt_in % 30 = 3
          AND nullif(btrim(p_tip), '') IS NOT NULL
        UNION ALL
        SELECT c.*, 'semente_invite', p_invite, 'semente:invite:' || p_day::text
        FROM candidates c
        JOIN public.scheduled_messages tip ON tip.patient_id = c.id
         AND tip.deduplication_key = 'semente:tip:' || (p_day - 8)::text
        WHERE c.days_since_opt_in >= 11 AND c.days_since_opt_in % 30 = 11
          AND nullif(btrim(p_invite), '') IS NOT NULL AND tip.send_at >= c.opted_in_at
          AND tip.delivery_state IN ('accepted', 'delivered')
          AND (c.last_portal_visit_at > coalesce(tip.sent_at, tip.send_at) OR EXISTS (
              SELECT 1 FROM public.messages m WHERE m.patient_id = c.id AND m.sender = 'patient'
                AND m.created_at > coalesce(tip.sent_at, tip.send_at)
          ))
    ), queued AS (
        INSERT INTO public.scheduled_messages
            (patient_id, patient_whatsapp_number, message_content, send_at, source, status, metadata, deduplication_key, expires_at)
        SELECT d.id, d.whatsapp_number, d.content, scheduled_at, 'dynamic_reminder', 'pending',
               jsonb_build_object('type', d.kind, 'localDate', p_day), d.event_key, expires_at
        FROM due d
        WHERE 2 > (SELECT count(*) FROM public.scheduled_messages s WHERE s.patient_id = d.id
                   AND s.send_at > scheduled_at - interval '30 days'
                   AND s.metadata->>'type' IN ('semente_tip', 'semente_invite'))
        ON CONFLICT (patient_id, deduplication_key) WHERE deduplication_key IS NOT NULL DO NOTHING
        RETURNING metadata
    )
    SELECT count(*) FILTER (WHERE metadata->>'type' = 'semente_tip'),
           count(*) FILTER (WHERE metadata->>'type' = 'semente_invite') INTO tips, invites
    FROM queued;

    RETURN jsonb_build_object('tips', tips, 'invites', invites);
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_semente_whatsapp(date, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_semente_whatsapp(date, text, text) TO service_role;

-- Recheck the current plan and permission at the existing provider reservation boundary.
CREATE FUNCTION public.check_semente_whatsapp_dispatch()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    message_kind text;
    message_time timestamptz;
BEGIN
    SELECT metadata->>'type', send_at INTO message_kind, message_time
    FROM public.scheduled_messages WHERE id = NEW.scheduled_message_id;
    IF message_kind = 'freemium_tip' THEN
        RAISE EXCEPTION 'Legacy Semente messages are disabled' USING ERRCODE = '42501';
    END IF;
    IF message_kind IN ('semente_tip', 'semente_invite') THEN
        PERFORM 1 FROM public.semente_whatsapp_preferences pref
        JOIN public.patients p ON p.id = pref.patient_id
        WHERE p.id = NEW.patient_id AND p.plan = 'freemium' AND p.status = 'active'
          AND p.whatsapp_consent_at IS NOT NULL AND p.whatsapp_opted_out_at IS NULL
          AND pref.opted_out_at IS NULL AND pref.opted_in_at <= message_time FOR SHARE OF pref;
        IF NOT FOUND THEN RAISE EXCEPTION 'Semente dispatch permission missing' USING ERRCODE = '42501'; END IF;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.check_semente_whatsapp_dispatch() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_semente_whatsapp_dispatch() TO service_role;
CREATE TRIGGER check_semente_whatsapp_dispatch BEFORE INSERT ON public.whatsapp_dispatches
FOR EACH ROW WHEN (NEW.scheduled_message_id IS NOT NULL) EXECUTE FUNCTION public.check_semente_whatsapp_dispatch();

-- Disable obsolete jobs and pending tips from the previous cadence during rollout.
CREATE OR REPLACE FUNCTION public.enqueue_freemium_tip(p_patient_id uuid, p_day date, p_content text, p_tip_index integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = public, pg_temp AS $$
    SELECT jsonb_build_object('queued', false, 'reason', 'legacy_disabled');
$$;
UPDATE public.scheduled_messages SET status = 'error', delivery_state = 'cancelled', error_info = 'Legacy Semente cadence replaced'
WHERE status = 'pending' AND processing_started_at IS NULL AND metadata->>'type' = 'freemium_tip';

COMMIT;
