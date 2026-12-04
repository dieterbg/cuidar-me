BEGIN;

ALTER TABLE public.manual_whatsapp_attempts
    ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
    ADD COLUMN IF NOT EXISTS cancelled_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS cancellation_audit_id uuid;
ALTER TABLE public.manual_whatsapp_attempts DROP CONSTRAINT IF EXISTS manual_whatsapp_attempts_state_check;
ALTER TABLE public.manual_whatsapp_attempts ADD CONSTRAINT manual_whatsapp_attempts_state_check
    CHECK (state IN ('reserved','unknown','accepted','completed','blocked','rejected','cancelled'));
ALTER TABLE public.manual_whatsapp_attempts DROP CONSTRAINT IF EXISTS manual_whatsapp_cancelled_check;
ALTER TABLE public.manual_whatsapp_attempts ADD CONSTRAINT manual_whatsapp_cancelled_check
    CHECK (state <> 'cancelled' OR (dispatch_id IS NULL AND provider_sid IS NULL
        AND cancelled_at IS NOT NULL AND cancellation_audit_id IS NOT NULL));

CREATE OR REPLACE FUNCTION public.cancel_unstarted_manual_whatsapp_attempt(
    p_attempt_id uuid, p_patient_id uuid, p_actor_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE role_name text; attempt public.manual_whatsapp_attempts%ROWTYPE;
    new_audit_id uuid; cancellation_time timestamptz; changed integer;
BEGIN
    SELECT role::text INTO role_name FROM public.profiles WHERE id = p_actor_id FOR SHARE;
    IF role_name IS NULL OR role_name NOT IN ('admin','equipe_saude','assistente') THEN
        RAISE EXCEPTION 'Authorized staff required' USING ERRCODE = '42501';
    END IF;
    -- Same patient/attempt order as claim and reconciliation. Reservation also
    -- takes these locks before granting any worker permission to call Twilio.
    PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR UPDATE;
    SELECT * INTO attempt FROM public.manual_whatsapp_attempts
        WHERE id = p_attempt_id AND patient_id = p_patient_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('status','not_found'); END IF;
    IF attempt.state = 'cancelled' THEN
        RETURN jsonb_build_object('status','already_cancelled','attempt_id',attempt.id,
            'cancelled_at',attempt.cancelled_at,'audit_id',attempt.cancellation_audit_id);
    END IF;
    -- No timeout can prove non-delivery. Once reserved, even a missing SID is
    -- insufficient evidence to cancel; a slow worker may still reach Twilio.
    IF attempt.state <> 'reserved' OR attempt.dispatch_id IS NOT NULL OR attempt.provider_sid IS NOT NULL THEN
        RETURN jsonb_build_object('status','not_cancellable','attempt_id',attempt.id);
    END IF;
    new_audit_id := gen_random_uuid(); cancellation_time := clock_timestamp();
    INSERT INTO public.audit_logs(id,actor_id,actor_role,action,resource_type,resource_id,patient_id,metadata)
        VALUES (new_audit_id,p_actor_id,role_name,'cancel_manual_whatsapp_attempt','patient',p_patient_id,p_patient_id,
            jsonb_build_object('attemptId',attempt.id,'initiatedBy',attempt.actor_id,'reason','cancelled_before_dispatch'));
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed <> 1 THEN RAISE EXCEPTION 'Cancellation audit unconfirmed'; END IF;
    UPDATE public.manual_whatsapp_attempts SET state = 'cancelled', cancelled_at = cancellation_time,
        cancelled_by = p_actor_id, cancellation_audit_id = new_audit_id WHERE id = p_attempt_id;
    GET DIAGNOSTICS changed = ROW_COUNT;
    IF changed <> 1 THEN RAISE EXCEPTION 'Cancellation unconfirmed'; END IF;
    -- Both writes commit together. Old keys replay the terminal state and late
    -- workers fail the reservation gate; no send or automatic new key is made.
    RETURN jsonb_build_object('status','cancelled','attempt_id',attempt.id,
        'cancelled_at',cancellation_time,'audit_id',new_audit_id);
END;
$$;
REVOKE ALL ON FUNCTION public.cancel_unstarted_manual_whatsapp_attempt(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_unstarted_manual_whatsapp_attempt(uuid,uuid,uuid) TO service_role;
COMMIT;
