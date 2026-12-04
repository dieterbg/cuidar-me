BEGIN;

ALTER TABLE public.message_queue ADD COLUMN priority_hint smallint NOT NULL DEFAULT 0 CHECK (priority_hint BETWEEN 0 AND 2);
CREATE INDEX idx_incoming_queue_priority ON public.message_queue(priority_hint DESC, created_at ASC NULLS FIRST, id)
    WHERE status = 'pending' AND NOT review_required;

CREATE OR REPLACE FUNCTION public.claim_incoming_message()
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    claimed public.message_queue%ROWTYPE;
    recovered integer;
    reviews bigint;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('cuidarme:incoming-queue:claim', 0));

    UPDATE public.message_queue
    SET status = 'error', failure_code = 'processing_interrupted', review_required = true,
        error_log = 'Processing interrupted; reconcile effects before any replay.',
        processing_token = NULL, updated_at = clock_timestamp()
    WHERE status = 'processing'
      AND coalesce(processing_started_at, updated_at, created_at, '-infinity'::timestamptz)
          <= clock_timestamp() - interval '10 minutes';
    GET DIAGNOSTICS recovered = ROW_COUNT;

    SELECT q.* INTO claimed FROM public.message_queue q
    WHERE q.status = 'pending' AND NOT q.review_required
      AND NOT EXISTS (
          SELECT 1 FROM public.message_queue active
          WHERE active.whatsapp_number = q.whatsapp_number AND active.status = 'processing'
      )
      AND NOT EXISTS (
          SELECT 1 FROM public.message_queue ahead
          WHERE ahead.whatsapp_number = q.whatsapp_number AND ahead.status = 'pending' AND NOT ahead.review_required
            AND (ahead.priority_hint > q.priority_hint OR (ahead.priority_hint = q.priority_hint
              AND (coalesce(ahead.created_at, '-infinity'::timestamptz), ahead.id)
                  < (coalesce(q.created_at, '-infinity'::timestamptz), q.id)))
      )
    ORDER BY q.priority_hint DESC, q.created_at ASC NULLS FIRST, q.id
    LIMIT 1 FOR UPDATE OF q SKIP LOCKED;

    IF FOUND THEN
        UPDATE public.message_queue SET status = 'processing',
            processing_token = gen_random_uuid(), processing_started_at = clock_timestamp(),
            processed_at = NULL, attempt_count = attempt_count + 1,
            failure_code = NULL, error_log = NULL, updated_at = clock_timestamp()
        WHERE id = claimed.id RETURNING * INTO claimed;
    END IF;

    SELECT count(*) INTO reviews FROM public.message_queue WHERE review_required;
    RETURN jsonb_build_object('recovered', recovered, 'review_required', reviews,
        'message', CASE WHEN claimed.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', claimed.id, 'processing_token', claimed.processing_token,
            'whatsapp_number', claimed.whatsapp_number, 'message_text', claimed.message_text,
            'profile_name', claimed.profile_name, 'message_sid', claimed.message_sid
        ) END);
END;
$$;

ALTER TABLE public.attention_requests ADD COLUMN whatsapp_inbound_sid text;
CREATE UNIQUE INDEX idx_attention_whatsapp_inbound ON public.attention_requests(patient_id, whatsapp_inbound_sid)
    WHERE whatsapp_inbound_sid IS NOT NULL;

CREATE FUNCTION public.register_whatsapp_emergency(p_patient_id uuid, p_message_sid text, p_text text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE request_id uuid;
BEGIN
    PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO public.attention_requests
        (patient_id, reason, trigger_message, ai_summary, ai_suggested_reply, priority, whatsapp_inbound_sid)
    VALUES (p_patient_id, 'Emergência Detectada', p_text, 'Mensagem de urgência sinalizada para revisão da equipe.',
        'Revisar o relato imediatamente.', 3, nullif(p_message_sid, ''))
    ON CONFLICT (patient_id, whatsapp_inbound_sid) WHERE whatsapp_inbound_sid IS NOT NULL DO NOTHING
    RETURNING id INTO request_id;
    IF request_id IS NOT NULL THEN
        UPDATE public.patients SET needs_attention = true WHERE id = p_patient_id;
    ELSE
        SELECT id INTO request_id FROM public.attention_requests
        WHERE patient_id = p_patient_id AND whatsapp_inbound_sid = p_message_sid;
    END IF;
    RETURN request_id;
END;
$$;
REVOKE ALL ON FUNCTION public.register_whatsapp_emergency(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_whatsapp_emergency(uuid, text, text) TO service_role;

ALTER TABLE public.scheduled_messages ADD COLUMN active_dispatch_id uuid REFERENCES public.whatsapp_dispatches(id) ON DELETE SET NULL;
CREATE INDEX idx_scheduled_messages_active_dispatch ON public.scheduled_messages(active_dispatch_id) WHERE active_dispatch_id IS NOT NULL;

UPDATE public.scheduled_messages s SET active_dispatch_id = latest.id
FROM (
    SELECT DISTINCT ON (scheduled_message_id) id, scheduled_message_id, patient_id
    FROM public.whatsapp_dispatches WHERE scheduled_message_id IS NOT NULL
    ORDER BY scheduled_message_id, created_at DESC, id DESC
) latest
WHERE s.id = latest.scheduled_message_id AND s.patient_id = latest.patient_id;

CREATE FUNCTION public.bind_scheduled_whatsapp_dispatch()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
    UPDATE public.scheduled_messages SET active_dispatch_id = NEW.id
    WHERE id = NEW.scheduled_message_id AND patient_id = NEW.patient_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Dispatch does not belong to the scheduled recipient' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.bind_scheduled_whatsapp_dispatch() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bind_scheduled_whatsapp_dispatch() TO service_role;
CREATE TRIGGER bind_scheduled_whatsapp_dispatch AFTER INSERT ON public.whatsapp_dispatches
FOR EACH ROW WHEN (NEW.scheduled_message_id IS NOT NULL) EXECUTE FUNCTION public.bind_scheduled_whatsapp_dispatch();

CREATE FUNCTION public.apply_whatsapp_delivery(p_dispatch_id uuid, p_sid text, p_state text, p_error_code integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE dispatch public.whatsapp_dispatches%ROWTYPE;
BEGIN
    IF p_state IS NULL OR p_state NOT IN ('accepted', 'delivered', 'failed') OR nullif(p_sid, '') IS NULL THEN
        RAISE EXCEPTION 'Invalid WhatsApp delivery state';
    END IF;
    SELECT * INTO dispatch FROM public.whatsapp_dispatches WHERE id = p_dispatch_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
    IF dispatch.twilio_sid IS NOT NULL AND dispatch.twilio_sid <> p_sid THEN
        RETURN jsonb_build_object('outcome', 'mismatch');
    END IF;

    IF (p_state = 'accepted' AND dispatch.status IN ('reserved', 'unknown', 'accepted'))
       OR (p_state = 'failed' AND dispatch.status <> 'delivered') OR p_state = 'delivered' THEN
        UPDATE public.whatsapp_dispatches SET status = p_state, twilio_sid = p_sid WHERE id = dispatch.id;

        IF dispatch.scheduled_message_id IS NOT NULL THEN
            UPDATE public.scheduled_messages AS s SET
                status = CASE WHEN p_state = 'failed' THEN 'error'::public.message_status ELSE 'sent'::public.message_status END,
                delivery_state = p_state, twilio_sid = p_sid, processing_started_at = NULL,
                sent_at = CASE WHEN p_state = 'failed' THEN s.sent_at ELSE coalesce(s.sent_at, now()) END,
                error_info = CASE WHEN p_state = 'failed' THEN 'Twilio delivery failed (' || coalesce(p_error_code::text, 'unknown') || ')' END
            WHERE s.id = dispatch.scheduled_message_id AND s.active_dispatch_id = dispatch.id
              AND ((p_state = 'accepted' AND s.delivery_state IN ('pending', 'processing', 'unknown', 'accepted'))
                OR (p_state = 'failed' AND s.delivery_state IN ('pending', 'processing', 'unknown', 'accepted', 'failed'))
                OR (p_state = 'delivered' AND s.delivery_state IN ('pending', 'processing', 'unknown', 'accepted', 'failed', 'delivered')));
        END IF;
    END IF;
    RETURN jsonb_build_object('outcome', 'matched', 'patient_id', dispatch.patient_id,
        'scheduled_message_id', dispatch.scheduled_message_id);
END;
$$;
REVOKE ALL ON FUNCTION public.apply_whatsapp_delivery(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_whatsapp_delivery(uuid, text, text, integer) TO service_role;

COMMIT;
