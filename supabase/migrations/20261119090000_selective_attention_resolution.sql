BEGIN;

-- Serialize new alerts and resolution on the patient row. Inserting the alert
-- and raising its flag must commit together, even if the caller later fails.
CREATE OR REPLACE FUNCTION public.app_flag_new_attention_request()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
    IF NOT NEW.is_resolved THEN
        UPDATE public.patients SET needs_attention = true WHERE id = NEW.patient_id;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.app_flag_new_attention_request() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_flag_new_attention_request() TO service_role;
DROP TRIGGER IF EXISTS app_flag_new_attention_request ON public.attention_requests;
CREATE TRIGGER app_flag_new_attention_request BEFORE INSERT ON public.attention_requests
    FOR EACH ROW EXECUTE FUNCTION public.app_flag_new_attention_request();

CREATE OR REPLACE FUNCTION public.resolve_attention_request(
    p_patient_id uuid, p_request_id uuid, p_actor_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    actor_role text;
    request_row public.attention_requests%ROWTYPE;
    remaining bigint;
BEGIN
    -- Only the authenticated server may supply the actor. Recheck the role in
    -- the transaction and hold it stable until the audit record commits.
    SELECT role::text INTO actor_role FROM public.profiles WHERE id = p_actor_id FOR SHARE;
    IF actor_role IS NULL OR actor_role NOT IN ('admin', 'equipe_saude', 'assistente') THEN
        RAISE EXCEPTION 'Authorized staff required' USING ERRCODE = '42501';
    END IF;

    PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;
    SELECT * INTO request_row FROM public.attention_requests
        WHERE id = p_request_id AND patient_id = p_patient_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;

    IF request_row.is_resolved THEN
        SELECT count(*) INTO remaining FROM public.attention_requests
            WHERE patient_id = p_patient_id AND NOT is_resolved;
        -- A retry must not change the original actor/time or clear a newer flag.
        RETURN jsonb_build_object('status', 'already_resolved', 'request_id', p_request_id,
            'remaining_open', remaining);
    END IF;

    UPDATE public.attention_requests SET is_resolved = true,
        resolved_by = p_actor_id, resolved_at = now()
        WHERE id = p_request_id AND patient_id = p_patient_id AND NOT is_resolved;
    SELECT count(*) INTO remaining FROM public.attention_requests
        WHERE patient_id = p_patient_id AND NOT is_resolved;
    UPDATE public.patients SET needs_attention = (remaining > 0) WHERE id = p_patient_id;

    -- No best-effort audit: if this insert fails, the entire resolution rolls back.
    INSERT INTO public.audit_logs(actor_id, actor_role, action, resource_type, resource_id, patient_id, metadata)
        VALUES (p_actor_id, actor_role, 'resolve_attention', 'attention_request', p_request_id,
            p_patient_id, jsonb_build_object('remainingOpen', remaining));
    RETURN jsonb_build_object('status', 'resolved', 'request_id', p_request_id, 'remaining_open', remaining);
END;
$$;
REVOKE ALL ON FUNCTION public.resolve_attention_request(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_attention_request(uuid, uuid, uuid) TO service_role;
COMMIT;
