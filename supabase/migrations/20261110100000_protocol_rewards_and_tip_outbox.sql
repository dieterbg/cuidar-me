BEGIN;

ALTER TABLE public.scheduled_messages ADD COLUMN IF NOT EXISTS deduplication_key text;
ALTER TABLE public.scheduled_messages ADD COLUMN IF NOT EXISTS expires_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_messages_patient_event
    ON public.scheduled_messages(patient_id, deduplication_key) WHERE deduplication_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.protocol_completion_rewards (
    patient_protocol_id uuid PRIMARY KEY REFERENCES public.patient_protocols(id) ON DELETE CASCADE,
    patient_id uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
    points integer NOT NULL CHECK (points = 300),
    created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.protocol_completion_rewards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.protocol_completion_rewards FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.protocol_completion_rewards TO service_role;

-- Lock the patient before the enrollment, so purchases and rewards serialize.
-- Do not backfill already-completed legacy enrollments: their award is unknown.
CREATE OR REPLACE FUNCTION public.complete_patient_protocol(p_enrollment_id uuid, p_next_day integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    patient public.patients%ROWTYPE;
    enrollment public.patient_protocols%ROWTYPE;
    protocol public.protocols%ROWTYPE;
    patient_id_value uuid;
    state jsonb;
    badges_value jsonb;
    balance integer;
    next_level integer;
    sent_next_day integer;
    queued boolean := false;
BEGIN
    SELECT patient_id INTO patient_id_value FROM public.patient_protocols WHERE id = p_enrollment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Protocol enrollment not found'; END IF;
    SELECT * INTO STRICT patient FROM public.patients WHERE id = patient_id_value FOR UPDATE;
    SELECT * INTO STRICT enrollment FROM public.patient_protocols WHERE id = p_enrollment_id FOR UPDATE;
    IF enrollment.patient_id IS DISTINCT FROM patient.id THEN RAISE EXCEPTION 'Enrollment ownership changed'; END IF;
    IF enrollment.completed_at IS NOT NULL OR NOT coalesce(enrollment.is_active, false)
       OR EXISTS (SELECT 1 FROM public.protocol_completion_rewards WHERE patient_protocol_id = enrollment.id) THEN
        RETURN jsonb_build_object('completed', false, 'queued', false, 'reason', 'already_closed');
    END IF;
    SELECT * INTO STRICT protocol FROM public.protocols WHERE id = enrollment.protocol_id;
    IF protocol.duration_days IS NULL OR protocol.duration_days < 1 THEN RAISE EXCEPTION 'Invalid protocol duration'; END IF;
    -- Recover a crash after provider acceptance but before completion. A later
    -- scheduler run can finish without resending the final protocol message.
    SELECT max(CASE WHEN metadata->>'protocolDay' ~ '^[0-9]{1,6}$'
        THEN (metadata->>'protocolDay')::integer + 1 END) INTO sent_next_day
    FROM public.scheduled_messages m WHERE m.patient_id = patient.id AND m.source = 'protocol'
        AND m.status = 'sent' AND m.delivery_state IN ('accepted', 'delivered')
        AND coalesce(m.metadata->>'protocolCompletion', 'false') <> 'true'
        AND (m.metadata->>'patientProtocolId' = enrollment.id::text OR
            (m.metadata->>'patientProtocolId' IS NULL AND m.send_at >= enrollment.start_date::timestamp AT TIME ZONE 'America/Sao_Paulo'
             AND (m.metadata->>'protocolId' IS NULL OR m.metadata->>'protocolId' = protocol.id::text)));
    IF greatest(enrollment.current_day, coalesce(p_next_day, 0), coalesce(sent_next_day, 0)) <= protocol.duration_days THEN
        RETURN jsonb_build_object('completed', false, 'queued', false, 'reason', 'not_due');
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.scheduled_messages m WHERE m.patient_id = patient.id
          AND m.source = 'protocol' AND m.status = 'pending'
          AND (m.metadata->>'patientProtocolId' = enrollment.id::text OR
            (m.metadata->>'patientProtocolId' IS NULL AND
             (m.metadata->>'protocolId' IS NULL OR m.metadata->>'protocolId' = protocol.id::text)))
    ) THEN
        RETURN jsonb_build_object('completed', false, 'queued', false, 'reason', 'pending_messages');
    END IF;

    state := coalesce(patient.gamification, '{}'::jsonb);
    balance := coalesce((state->>'totalPoints')::integer, patient.total_points, 0) + 300;
    badges_value := coalesce(state->'badges', to_jsonb(patient.badges), '[]'::jsonb);
    IF NOT (badges_value ? 'protocol_complete') THEN badges_value := badges_value || '["protocol_complete"]'::jsonb; END IF;
    -- Contract-tested against calculateLevel; no extra level-up bonus here.
    SELECT count(*) INTO next_level FROM unnest(ARRAY[
        0,300,700,1500,2500,4000,4800,5600,6400,7200,8000,9000,10000,11500,13000,15000,17000,19500,22000,25000
    ]) threshold WHERE threshold <= balance;
    state := state || jsonb_build_object('totalPoints', balance, 'badges', badges_value, 'level', next_level);
    UPDATE public.patients SET gamification = state, total_points = balance,
        badges = (jsonb_populate_record(NULL::public.patients, state)).badges,
        level = (jsonb_populate_record(NULL::public.patients, state)).level WHERE id = patient.id;
    INSERT INTO public.protocol_completion_rewards(patient_protocol_id, patient_id, points)
        VALUES (enrollment.id, patient.id, 300);
    UPDATE public.patient_protocols SET is_active = false, completed_at = now(),
        current_day = greatest(enrollment.current_day, protocol.duration_days + 1)
        WHERE id = enrollment.id;

    -- The outbox is in the same transaction. Failure rolls back the award too.
    IF patient.whatsapp_opted_out_at IS NULL AND nullif(patient.whatsapp_number, '') IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.whatsapp_suppressions WHERE recipient = patient.whatsapp_number) THEN
        INSERT INTO public.scheduled_messages(patient_id, patient_whatsapp_number, message_content, send_at, source, status, metadata, deduplication_key)
        VALUES (patient.id, patient.whatsapp_number,
            format('Voce concluiu o ciclo de acompanhamento %s! +300 Health Coins foram registrados. Obrigado por participar; os proximos passos devem ser combinados com sua equipe.', protocol.name),
            now(), 'protocol', 'pending', jsonb_build_object(
                'patientProtocolId', enrollment.id, 'protocolId', protocol.id,
                'protocolCompletion', true, 'protocolDay', protocol.duration_days,
                'messageTitle', 'Conclusao de Protocolo'), 'protocol-completion:' || enrollment.id::text);
        queued := true;
    END IF;
    RETURN jsonb_build_object('completed', true, 'queued', queued, 'pointsAwarded', 300);
END;
$$;
REVOKE ALL ON FUNCTION public.complete_patient_protocol(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_patient_protocol(uuid, integer) TO service_role;

-- p_day is the BRT date chosen by the trusted cron, never a browser input.
-- One durable outbox row per patient/day survives worker and history failures.
CREATE OR REPLACE FUNCTION public.enqueue_freemium_tip(p_patient_id uuid, p_day date, p_content text, p_tip_index integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    patient public.patients%ROWTYPE;
    message_id uuid;
    event_key text;
BEGIN
    IF p_day IS NULL OR extract(isodow FROM p_day) NOT IN (1,3,5)
       OR nullif(p_content, '') IS NULL OR length(p_content) > 4000 THEN
        RAISE EXCEPTION 'Invalid tip payload or weekday';
    END IF;
    SELECT * INTO STRICT patient FROM public.patients WHERE id = p_patient_id FOR UPDATE;
    IF patient.status IS DISTINCT FROM 'active' OR patient.plan IS DISTINCT FROM 'freemium' OR patient.whatsapp_opted_out_at IS NOT NULL
       OR nullif(patient.whatsapp_number, '') IS NULL
       OR EXISTS (SELECT 1 FROM public.whatsapp_suppressions WHERE recipient = patient.whatsapp_number) THEN
        RETURN jsonb_build_object('queued', false, 'reason', 'ineligible');
    END IF;
    event_key := 'freemium-tip:' || p_day::text;
    IF EXISTS (SELECT 1 FROM public.scheduled_messages WHERE patient_id = patient.id AND deduplication_key = event_key) THEN
        RETURN jsonb_build_object('queued', false, 'reason', 'already_queued');
    END IF;
    -- Respect tips sent by the previous version during a coordinated rollout.
    IF EXISTS (SELECT 1 FROM public.messages WHERE patient_id = patient.id AND sender = 'system'
        AND metadata->>'type' = 'freemium_tip'
        AND created_at >= (p_day::timestamp AT TIME ZONE 'America/Sao_Paulo')
        AND created_at < ((p_day + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')) THEN
        RETURN jsonb_build_object('queued', false, 'reason', 'already_sent');
    END IF;
    INSERT INTO public.scheduled_messages(patient_id, patient_whatsapp_number, message_content, send_at, source, status, metadata, deduplication_key, expires_at)
    VALUES (patient.id, patient.whatsapp_number, p_content,
        (p_day::timestamp + interval '8 hours') AT TIME ZONE 'America/Sao_Paulo', 'dynamic_reminder', 'pending',
        jsonb_build_object('type', 'freemium_tip', 'tip_index', p_tip_index, 'localDate', p_day), event_key,
        (p_day + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo') RETURNING id INTO message_id;
    RETURN jsonb_build_object('queued', true, 'messageId', message_id);
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_freemium_tip(uuid, date, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_freemium_tip(uuid, date, text, integer) TO service_role;
COMMIT;
