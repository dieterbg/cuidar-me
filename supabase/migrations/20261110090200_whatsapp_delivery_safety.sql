-- Apply before deploying the messaging changes. Existing message_status enums
-- are preserved: delivery_state distinguishes processing, failure and delivery.
BEGIN;
ALTER TABLE public.patients ADD COLUMN IF NOT EXISTS whatsapp_opted_out_at timestamptz;
ALTER TABLE public.scheduled_messages ADD COLUMN IF NOT EXISTS processing_started_at timestamptz;
ALTER TABLE public.scheduled_messages ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;
ALTER TABLE public.scheduled_messages ADD COLUMN IF NOT EXISTS twilio_sid text;
ALTER TABLE public.scheduled_messages ADD COLUMN IF NOT EXISTS delivery_state text NOT NULL DEFAULT 'pending';
CREATE INDEX IF NOT EXISTS scheduled_messages_twilio_sid ON public.scheduled_messages(twilio_sid);

CREATE TABLE IF NOT EXISTS public.whatsapp_suppressions (
    recipient text PRIMARY KEY,
    opted_out_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.whatsapp_dispatches (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id uuid REFERENCES public.patients(id) ON DELETE CASCADE,
    recipient text NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('proactive', 'reply', 'safety', 'opt_out_confirmation')),
    scheduled_message_id uuid REFERENCES public.scheduled_messages(id) ON DELETE SET NULL,
    status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'accepted', 'delivered', 'failed', 'unknown')),
    twilio_sid text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS whatsapp_dispatch_budget ON public.whatsapp_dispatches(recipient, created_at);
CREATE INDEX IF NOT EXISTS whatsapp_dispatch_patient_budget ON public.whatsapp_dispatches(patient_id, created_at);
ALTER TABLE public.whatsapp_suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_dispatches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_suppressions, public.whatsapp_dispatches FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.whatsapp_suppressions, public.whatsapp_dispatches TO service_role;

CREATE OR REPLACE FUNCTION public.app_protect_whatsapp_consent()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
    IF NEW.whatsapp_opted_out_at IS DISTINCT FROM OLD.whatsapp_opted_out_at
       AND NOT coalesce(public.app_request_is_privileged(), false) THEN
        RAISE EXCEPTION 'Channel consent must be changed by the authorized server' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS app_protect_whatsapp_consent ON public.patients;
CREATE TRIGGER app_protect_whatsapp_consent BEFORE UPDATE ON public.patients
    FOR EACH ROW EXECUTE FUNCTION public.app_protect_whatsapp_consent();

CREATE OR REPLACE FUNCTION public.opt_out_whatsapp(p_patient_id uuid, p_recipient text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(p_recipient, 0));
    INSERT INTO public.whatsapp_suppressions(recipient) VALUES (p_recipient) ON CONFLICT DO NOTHING;
    IF p_patient_id IS NOT NULL THEN
        UPDATE public.patients SET whatsapp_opted_out_at = coalesce(whatsapp_opted_out_at, now()),
            needs_attention = true WHERE id = p_patient_id;
        UPDATE public.scheduled_messages SET status = 'error', delivery_state = 'cancelled',
            error_info = 'Cancelled: WhatsApp opt-out'
            WHERE patient_id = p_patient_id AND status = 'pending' AND processing_started_at IS NULL;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_whatsapp_dispatch(
    p_patient_id uuid, p_recipient text, p_purpose text, p_message_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    blocked boolean;
    used integer;
    retry_at timestamptz;
    reservation_id uuid;
    previous public.whatsapp_dispatches%ROWTYPE;
BEGIN
    IF p_purpose NOT IN ('proactive', 'reply', 'safety', 'opt_out_confirmation') THEN
        RAISE EXCEPTION 'Invalid communication purpose';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_recipient, 0));
    IF p_patient_id IS NOT NULL THEN
        SELECT whatsapp_opted_out_at IS NOT NULL INTO blocked FROM public.patients
            WHERE id = p_patient_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Patient not found'; END IF;
    END IF;
    blocked := coalesce(blocked, false) OR EXISTS (SELECT 1 FROM public.whatsapp_suppressions WHERE recipient = p_recipient);
    IF blocked AND p_purpose NOT IN ('safety', 'opt_out_confirmation') THEN
        RETURN jsonb_build_object('allowed', false, 'reason', 'opt_out');
    END IF;

    IF p_message_id IS NOT NULL THEN
        SELECT * INTO previous FROM public.whatsapp_dispatches
            WHERE scheduled_message_id = p_message_id AND status <> 'failed'
            ORDER BY created_at DESC LIMIT 1;
        IF FOUND THEN
            RETURN jsonb_build_object('allowed', false, 'reason', 'already_reserved', 'sid', previous.twilio_sid);
        END IF;
    END IF;

    IF p_purpose = 'proactive' THEN
        SELECT count(*), min(created_at) + interval '7 days' INTO used, retry_at
            FROM public.whatsapp_dispatches
            WHERE (recipient = p_recipient OR (p_patient_id IS NOT NULL AND patient_id = p_patient_id))
              AND purpose = 'proactive' AND status <> 'failed' AND created_at > now() - interval '7 days';
        IF used >= 4 THEN
            RETURN jsonb_build_object('allowed', false, 'reason', 'weekly_limit', 'retryAt', retry_at);
        END IF;
    END IF;

    INSERT INTO public.whatsapp_dispatches(patient_id, recipient, purpose, scheduled_message_id)
        VALUES (p_patient_id, p_recipient, p_purpose, p_message_id) RETURNING id INTO reservation_id;
    RETURN jsonb_build_object('allowed', true, 'reservationId', reservation_id);
END;
$$;
REVOKE ALL ON FUNCTION public.opt_out_whatsapp(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_whatsapp_dispatch(uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.opt_out_whatsapp(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_whatsapp_dispatch(uuid, text, text, uuid) TO service_role;
COMMIT;
