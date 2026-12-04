BEGIN;

ALTER TABLE public.onboarding_states ADD COLUMN welcome_message_id uuid REFERENCES public.scheduled_messages(id) ON DELETE SET NULL;

CREATE FUNCTION public.enqueue_patient_welcome(p_patient_id uuid, p_content text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    patient public.patients%ROWTYPE;
    onboarding public.onboarding_states%ROWTYPE;
    delivery text;
    queued_id uuid;
BEGIN
    IF nullif(btrim(p_content), '') IS NULL OR length(p_content) > 4000 THEN RAISE EXCEPTION 'Invalid welcome content'; END IF;

    SELECT * INTO patient FROM public.patients WHERE id = p_patient_id FOR UPDATE;
    IF NOT FOUND OR patient.status IS DISTINCT FROM 'active' OR patient.whatsapp_consent_at IS NULL
       OR patient.whatsapp_opted_out_at IS NOT NULL OR nullif(patient.whatsapp_number, '') IS NULL
       OR EXISTS (SELECT 1 FROM public.whatsapp_suppressions WHERE recipient = patient.whatsapp_number) THEN
        RETURN jsonb_build_object('state', 'ineligible');
    END IF;

    SELECT * INTO onboarding FROM public.onboarding_states WHERE patient_id = p_patient_id;
    IF FOUND THEN
        IF onboarding.completed_at IS NOT NULL THEN RETURN jsonb_build_object('state', 'completed'); END IF;
        IF onboarding.welcome_message_id IS NULL THEN RETURN jsonb_build_object('state', 'review'); END IF;
        SELECT delivery_state INTO delivery FROM public.scheduled_messages WHERE id = onboarding.welcome_message_id;
        IF delivery IN ('delivered', 'accepted', 'pending', 'processing') THEN
            RETURN jsonb_build_object('state', delivery, 'messageId', onboarding.welcome_message_id);
        END IF;
        IF delivery IS NULL OR delivery NOT IN ('failed', 'cancelled') THEN RETURN jsonb_build_object('state', 'review'); END IF;
    END IF;

    INSERT INTO public.scheduled_messages
        (patient_id, patient_whatsapp_number, message_content, send_at, source, status, metadata, deduplication_key, expires_at)
    VALUES (patient.id, patient.whatsapp_number, p_content, now(), 'dynamic_reminder', 'pending',
        jsonb_build_object('type', 'onboarding_welcome', 'plan', patient.plan),
        'onboarding-welcome:' || coalesce(onboarding.welcome_message_id::text, 'initial'), now() + interval '24 hours')
    RETURNING id INTO queued_id;

    INSERT INTO public.onboarding_states (patient_id, step, plan, data, welcome_message_id)
    VALUES (patient.id, 'welcome', patient.plan::text, '{}'::jsonb, queued_id)
    ON CONFLICT (patient_id) DO UPDATE SET step = EXCLUDED.step, plan = EXCLUDED.plan,
        data = EXCLUDED.data, welcome_message_id = EXCLUDED.welcome_message_id, updated_at = now();

    RETURN jsonb_build_object('state', 'pending', 'messageId', queued_id);
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_patient_welcome(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_patient_welcome(uuid, text) TO service_role;

CREATE FUNCTION public.finish_patient_welcome(p_patient_id uuid, p_onboarding_id uuid, p_declined boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
    PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE public.onboarding_states SET step = 'complete', completed_at = now(), updated_at = now()
    WHERE id = p_onboarding_id AND patient_id = p_patient_id AND completed_at IS NULL AND step = 'welcome';
    IF NOT FOUND THEN RETURN false; END IF;
    IF p_declined THEN
        UPDATE public.patients SET status = 'inactive' WHERE id = p_patient_id AND status = 'active';
    END IF;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.finish_patient_welcome(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_patient_welcome(uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.reserve_whatsapp_dispatch(
    p_patient_id uuid, p_recipient text, p_purpose text, p_message_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    patient public.patients%ROWTYPE;
    used integer;
    retry_at timestamptz;
    reservation_id uuid;
    previous public.whatsapp_dispatches%ROWTYPE;
BEGIN
    IF p_purpose IS NULL OR p_purpose NOT IN ('proactive', 'reply', 'safety', 'opt_out_confirmation') THEN
        RAISE EXCEPTION 'Invalid communication purpose';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_recipient, 0));
    IF p_patient_id IS NOT NULL THEN
        SELECT * INTO patient FROM public.patients WHERE id = p_patient_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Patient not found'; END IF;
    END IF;
    IF p_purpose NOT IN ('safety', 'opt_out_confirmation') AND (patient.whatsapp_opted_out_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM public.whatsapp_suppressions WHERE recipient = p_recipient)) THEN
        RETURN jsonb_build_object('allowed', false, 'reason', 'opt_out');
    END IF;

    IF p_purpose = 'proactive' THEN
        IF patient.whatsapp_consent_at IS NULL THEN RETURN jsonb_build_object('allowed', false, 'reason', 'consent_required'); END IF;
        IF patient.status IS DISTINCT FROM 'active' THEN RETURN jsonb_build_object('allowed', false, 'reason', 'inactive_patient'); END IF;
    END IF;

    IF p_message_id IS NOT NULL THEN
        SELECT * INTO previous FROM public.whatsapp_dispatches WHERE scheduled_message_id = p_message_id AND status <> 'failed'
        ORDER BY created_at DESC LIMIT 1;
        IF FOUND THEN RETURN jsonb_build_object('allowed', false, 'reason', 'already_reserved', 'sid', previous.twilio_sid); END IF;
    END IF;

    IF p_purpose = 'proactive' THEN
        SELECT count(*), min(created_at) + interval '7 days' INTO used, retry_at
        FROM public.whatsapp_dispatches WHERE (recipient = p_recipient OR patient_id = p_patient_id)
          AND purpose = 'proactive' AND status <> 'failed' AND created_at > now() - interval '7 days';
        IF used >= 4 THEN RETURN jsonb_build_object('allowed', false, 'reason', 'weekly_limit', 'retryAt', retry_at); END IF;
    END IF;

    INSERT INTO public.whatsapp_dispatches (patient_id, recipient, purpose, scheduled_message_id)
    VALUES (p_patient_id, p_recipient, p_purpose, p_message_id) RETURNING id INTO reservation_id;
    RETURN jsonb_build_object('allowed', true, 'reservationId', reservation_id);
END;
$$;

ALTER TABLE public.attention_requests
    ADD COLUMN concierge_week date,
    ADD COLUMN concierge_due_at timestamptz,
    ADD COLUMN concierge_assignee uuid CONSTRAINT attention_requests_concierge_assignee_fkey REFERENCES public.profiles(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX idx_attention_requests_concierge_week ON public.attention_requests(patient_id, concierge_week)
    WHERE concierge_week IS NOT NULL;

CREATE FUNCTION public.schedule_concierge_checkins(p_assignee uuid, p_day date)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    week_start date := p_day - (extract(isodow FROM p_day)::integer - 1);
    assigned_staff uuid;
    created integer;
BEGIN
    IF p_day IS NULL THEN RAISE EXCEPTION 'Missing check-in date'; END IF;
    IF p_assignee IS NOT NULL THEN
        SELECT id INTO assigned_staff FROM public.profiles WHERE id = p_assignee AND role IN ('admin', 'equipe_saude');
        IF NOT FOUND THEN RAISE EXCEPTION 'Invalid Concierge assignee'; END IF;
    END IF;
    INSERT INTO public.attention_requests
        (patient_id, reason, trigger_message, ai_summary, ai_suggested_reply, priority, concierge_week, concierge_due_at, concierge_assignee)
    SELECT p.id, 'Check-in humano Concierge', 'Contato semanal programado',
           'A equipe deve fazer o check-in e registrar a conclusão após o contato.', '', 1,
           week_start, ((week_start + 4) + time '17:00') AT TIME ZONE 'America/Sao_Paulo', assigned_staff
    FROM public.patients p WHERE p.plan = 'vip' AND p.status = 'active' AND p.whatsapp_opted_out_at IS NULL
      AND p.whatsapp_consent_at IS NOT NULL AND nullif(p.whatsapp_number, '') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.whatsapp_suppressions s WHERE s.recipient = p.whatsapp_number)
    ON CONFLICT (patient_id, concierge_week) WHERE concierge_week IS NOT NULL DO NOTHING;
    GET DIAGNOSTICS created = ROW_COUNT;
    IF assigned_staff IS NOT NULL THEN
        UPDATE public.attention_requests SET concierge_assignee = assigned_staff
        WHERE concierge_week = week_start AND concierge_assignee IS NULL AND is_resolved = false;
    END IF;
    RETURN created;
END;
$$;
REVOKE ALL ON FUNCTION public.schedule_concierge_checkins(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.schedule_concierge_checkins(uuid, date) TO service_role;

COMMIT;
