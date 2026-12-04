BEGIN;

CREATE TABLE IF NOT EXISTS public.manual_whatsapp_attempts (
    id uuid PRIMARY KEY,
    patient_id uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
    actor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    actor_role text NOT NULL,
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
    contact_snapshot text NOT NULL,
    recipient text NOT NULL,
    state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','unknown','accepted','completed','blocked','rejected')),
    dispatch_id uuid UNIQUE REFERENCES public.whatsapp_dispatches(id),
    provider_sid text,
    history_id uuid NOT NULL DEFAULT gen_random_uuid(),
    audit_id uuid NOT NULL DEFAULT gen_random_uuid(),
    summary_state text,
    completed_at timestamptz,
    repair_error_code text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS manual_whatsapp_patient_time ON public.manual_whatsapp_attempts(patient_id, created_at DESC);
ALTER TABLE public.manual_whatsapp_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.manual_whatsapp_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.manual_whatsapp_attempts TO service_role;

CREATE OR REPLACE FUNCTION public.app_manual_whatsapp_recipient(contact text)
RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = public, pg_temp AS $$
DECLARE raw text; digits text;
BEGIN
    IF char_length(contact) > 64 THEN RETURN NULL; END IF;
    raw := regexp_replace(btrim(contact), '^whatsapp:', '');
    IF raw !~ '^\+?[0-9[:space:]().-]+$' THEN RETURN NULL; END IF;
    digits := regexp_replace(raw, '[^0-9]', '', 'g');
    IF left(raw, 1) = '+' AND left(digits, 2) <> '55' THEN RETURN NULL; END IF;
    IF left(digits, 2) = '55' AND length(digits) IN (12,13) THEN digits := substr(digits, 3); END IF;
    IF digits !~ '^[1-9][0-9]{9,10}$' THEN RETURN NULL; END IF;
    RETURN 'whatsapp:+55' || digits;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_manual_whatsapp_attempt(
    p_attempt_id uuid, p_patient_id uuid, p_actor_id uuid, p_body text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE role_name text; contact text; destination text; previous public.manual_whatsapp_attempts%ROWTYPE;
BEGIN
    SELECT role::text INTO role_name FROM public.profiles WHERE id = p_actor_id FOR SHARE;
    IF role_name IS NULL OR role_name NOT IN ('admin','equipe_saude','assistente') THEN
        RAISE EXCEPTION 'Authorized staff required' USING ERRCODE = '42501';
    END IF;
    IF p_attempt_id IS NULL OR p_body IS NULL OR char_length(p_body) NOT BETWEEN 1 AND 2000
        OR btrim(p_body) = '' THEN RAISE EXCEPTION 'Invalid manual attempt'; END IF;
    SELECT whatsapp_number INTO contact FROM public.patients WHERE id = p_patient_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('status','not_found'); END IF;

    SELECT * INTO previous FROM public.manual_whatsapp_attempts WHERE id = p_attempt_id FOR UPDATE;
    IF FOUND THEN
        IF previous.patient_id <> p_patient_id OR previous.actor_id IS DISTINCT FROM p_actor_id OR previous.body <> p_body THEN
            RETURN jsonb_build_object('status','conflict');
        END IF;
        RETURN jsonb_build_object('status','replay','attempt_id',previous.id);
    END IF;

    -- The patient lock serializes different keys/tabs as well as identical IDs.
    SELECT * INTO previous FROM public.manual_whatsapp_attempts
        WHERE patient_id = p_patient_id AND state IN ('reserved','unknown','accepted')
        ORDER BY created_at DESC, id LIMIT 1;
    IF FOUND THEN RETURN jsonb_build_object('status','busy','attempt_id',previous.id); END IF;
    SELECT * INTO previous FROM public.manual_whatsapp_attempts
        WHERE patient_id = p_patient_id AND state = 'completed' AND body = p_body
            AND coalesce(completed_at, created_at) > now() - interval '10 minutes'
        ORDER BY created_at DESC, id LIMIT 1;
    IF FOUND THEN RETURN jsonb_build_object('status','replay','attempt_id',previous.id); END IF;

    destination := public.app_manual_whatsapp_recipient(contact);
    IF destination IS NULL THEN RETURN jsonb_build_object('status','invalid_contact'); END IF;
    INSERT INTO public.manual_whatsapp_attempts(id,patient_id,actor_id,actor_role,body,contact_snapshot,recipient)
        VALUES (p_attempt_id,p_patient_id,p_actor_id,role_name,p_body,contact,destination)
        ON CONFLICT (id) DO NOTHING;
    IF NOT FOUND THEN RETURN jsonb_build_object('status','conflict'); END IF;
    RETURN jsonb_build_object('status','claimed','attempt_id',p_attempt_id,'recipient',destination);
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_manual_whatsapp_dispatch(p_attempt_id uuid, p_recipient text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE attempt public.manual_whatsapp_attempts%ROWTYPE; contact text; reservation jsonb;
BEGIN
    SELECT * INTO attempt FROM public.manual_whatsapp_attempts WHERE id = p_attempt_id;
    IF NOT FOUND OR attempt.recipient <> p_recipient THEN
        RETURN jsonb_build_object('allowed',false,'reason','invalid_manual_attempt');
    END IF;
    -- Match the shared consent/opt-out lock order: recipient, patient, attempt.
    PERFORM pg_advisory_xact_lock(hashtextextended(p_recipient, 0));
    SELECT whatsapp_number INTO contact FROM public.patients WHERE id = attempt.patient_id FOR UPDATE;
    SELECT * INTO attempt FROM public.manual_whatsapp_attempts WHERE id = p_attempt_id FOR UPDATE;
    IF NOT FOUND OR attempt.state <> 'reserved' OR attempt.dispatch_id IS NOT NULL THEN
        RETURN jsonb_build_object('allowed',false,'reason','manual_already_reserved');
    END IF;
    IF contact IS DISTINCT FROM attempt.contact_snapshot OR NOT EXISTS (
        SELECT 1 FROM public.profiles WHERE id = attempt.actor_id AND role::text IN ('admin','equipe_saude','assistente')
    ) THEN
        UPDATE public.manual_whatsapp_attempts SET state = 'blocked' WHERE id = p_attempt_id;
        RETURN jsonb_build_object('allowed',false,'reason','manual_contact_or_role_changed');
    END IF;
    reservation := public.reserve_whatsapp_dispatch(attempt.patient_id, attempt.recipient, 'reply', NULL);
    IF (reservation->>'allowed')::boolean IS DISTINCT FROM true THEN
        UPDATE public.manual_whatsapp_attempts SET state = 'blocked' WHERE id = p_attempt_id;
        RETURN reservation;
    END IF;
    IF reservation->>'reservationId' IS NULL THEN RAISE EXCEPTION 'Missing reservation'; END IF;
    UPDATE public.manual_whatsapp_attempts SET dispatch_id = (reservation->>'reservationId')::uuid WHERE id = p_attempt_id;
    RETURN reservation;
END;
$$;

CREATE OR REPLACE FUNCTION public.reconcile_manual_whatsapp_attempt(
    p_attempt_id uuid, p_patient_id uuid, p_actor_id uuid, p_preflight_failed boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE role_name text; attempt public.manual_whatsapp_attempts%ROWTYPE;
    dispatch public.whatsapp_dispatches%ROWTYPE; changed integer; preview_time timestamptz;
BEGIN
    SELECT role::text INTO role_name FROM public.profiles WHERE id = p_actor_id FOR SHARE;
    IF role_name IS NULL OR role_name NOT IN ('admin','equipe_saude','assistente') THEN
        RAISE EXCEPTION 'Authorized staff required' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR UPDATE;
    SELECT * INTO attempt FROM public.manual_whatsapp_attempts
        WHERE id = p_attempt_id AND patient_id = p_patient_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('state','not_found'); END IF;
    IF attempt.dispatch_id IS NOT NULL THEN
        SELECT * INTO dispatch FROM public.whatsapp_dispatches WHERE id = attempt.dispatch_id;
        IF NOT FOUND OR dispatch.patient_id IS DISTINCT FROM p_patient_id OR dispatch.recipient <> attempt.recipient THEN
            RAISE EXCEPTION 'Dispatch identity mismatch';
        END IF;
        IF nullif(btrim(dispatch.twilio_sid),'') IS NOT NULL AND length(dispatch.twilio_sid) <= 128 THEN
            IF attempt.provider_sid IS NOT NULL AND attempt.provider_sid <> dispatch.twilio_sid THEN
                RAISE EXCEPTION 'Dispatch SID mismatch';
            END IF;
            IF attempt.state <> 'completed' THEN
                UPDATE public.manual_whatsapp_attempts SET provider_sid = dispatch.twilio_sid, state = 'accepted'
                    WHERE id = p_attempt_id RETURNING * INTO attempt;
            END IF;
        ELSIF dispatch.status = 'failed' AND attempt.state IN ('reserved','unknown') THEN
            UPDATE public.manual_whatsapp_attempts SET state = 'rejected' WHERE id = p_attempt_id RETURNING * INTO attempt;
        END IF;
    ELSIF p_preflight_failed AND attempt.actor_id = p_actor_id AND attempt.state = 'reserved' THEN
        -- Only the dispatching server may report a known preflight failure. A
        -- status lookup never clears an uncertain in-flight worker by timeout.
        UPDATE public.manual_whatsapp_attempts SET state = 'blocked' WHERE id = p_attempt_id RETURNING * INTO attempt;
    END IF;

    IF attempt.state = 'accepted' THEN
        -- This subtransaction repairs records, not delivery. Failure rolls back
        -- history/preview/audit together while preserving provider acceptance.
        BEGIN
            INSERT INTO public.messages(id,patient_id,sender,text,created_at)
                VALUES (attempt.history_id,p_patient_id,'me',attempt.body,dispatch.created_at);
            UPDATE public.patients SET last_message = attempt.body, last_message_timestamp = dispatch.created_at
                WHERE id = p_patient_id AND (last_message_timestamp IS NULL OR last_message_timestamp <= dispatch.created_at);
            GET DIAGNOSTICS changed = ROW_COUNT;
            IF changed = 0 THEN
                SELECT last_message_timestamp INTO preview_time FROM public.patients WHERE id = p_patient_id;
                IF preview_time IS NULL OR preview_time <= dispatch.created_at THEN RAISE EXCEPTION 'Preview unconfirmed'; END IF;
            END IF;
            INSERT INTO public.audit_logs(id,actor_id,actor_role,action,resource_type,resource_id,patient_id,metadata)
                VALUES (attempt.audit_id,attempt.actor_id,attempt.actor_role,'send_whatsapp_manual','patient',p_patient_id,p_patient_id,
                    jsonb_build_object('attemptId',attempt.id,'twilioSid',attempt.provider_sid,'messageId',attempt.history_id,
                        'reconciledBy',p_actor_id,'textLength',char_length(attempt.body)));
            UPDATE public.manual_whatsapp_attempts SET state = 'completed', completed_at = now(), repair_error_code = NULL,
                summary_state = CASE WHEN changed = 1 THEN 'saved' ELSE 'newer_preserved' END
                WHERE id = p_attempt_id;
        EXCEPTION WHEN OTHERS THEN
            -- Keep an accepted attempt pending. No provider call occurs here.
            UPDATE public.manual_whatsapp_attempts SET repair_error_code = SQLSTATE WHERE id = p_attempt_id;
        END;
        SELECT * INTO attempt FROM public.manual_whatsapp_attempts WHERE id = p_attempt_id;
    END IF;
    RETURN jsonb_build_object('state',attempt.state,'attempt_id',attempt.id,'provider_sid',attempt.provider_sid,
        'history_id',CASE WHEN attempt.state = 'completed' THEN attempt.history_id ELSE NULL END,
        'summary_state',attempt.summary_state,
        'delivery_state',CASE WHEN dispatch.status IN ('delivered','failed') THEN dispatch.status ELSE 'unconfirmed' END);
END;
$$;

REVOKE ALL ON FUNCTION public.app_manual_whatsapp_recipient(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_manual_whatsapp_attempt(uuid,uuid,uuid,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_manual_whatsapp_dispatch(uuid,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reconcile_manual_whatsapp_attempt(uuid,uuid,uuid,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_manual_whatsapp_recipient(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_manual_whatsapp_attempt(uuid,uuid,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_manual_whatsapp_dispatch(uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_manual_whatsapp_attempt(uuid,uuid,uuid,boolean) TO service_role;
COMMIT;
