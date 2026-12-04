-- Deploy with incoming workers paused/drained. Do not replay interrupted AI work:
-- a reply, check-in or reward may already have been committed before the crash.
BEGIN;

ALTER TABLE public.message_queue
    ADD COLUMN IF NOT EXISTS processing_token uuid,
    ADD COLUMN IF NOT EXISTS processing_started_at timestamptz,
    ADD COLUMN IF NOT EXISTS processed_at timestamptz,
    ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS failure_code text,
    ADD COLUMN IF NOT EXISTS review_required boolean NOT NULL DEFAULT false;

UPDATE public.message_queue
SET status = 'error', review_required = true, failure_code = 'legacy_interrupted'
WHERE status = 'processing' AND processing_token IS NULL;
UPDATE public.message_queue
SET review_required = true, failure_code = 'legacy_error'
WHERE status = 'error' AND failure_code IS NULL;

CREATE INDEX IF NOT EXISTS idx_incoming_queue_processing
    ON public.message_queue (whatsapp_number, processing_started_at) WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS idx_incoming_queue_pending_sender
    ON public.message_queue (whatsapp_number, created_at, id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_incoming_queue_review
    ON public.message_queue (created_at) WHERE review_required;

ALTER TABLE public.message_queue ENABLE ROW LEVEL SECURITY;
-- Keep staff reads under the existing RLS policy; queue mutations are internal.
REVOKE ALL ON public.message_queue FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.message_queue TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.message_queue TO service_role;

CREATE OR REPLACE FUNCTION public.claim_incoming_message()
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
    claimed public.message_queue%ROWTYPE;
    recovered integer;
    reviews bigint;
BEGIN
    -- Serialize only short claim transactions, not AI work. This also prevents
    -- two different messages from the same sender entering a handler together.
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
          SELECT 1 FROM public.message_queue older
          WHERE older.whatsapp_number = q.whatsapp_number AND older.status = 'pending'
            AND NOT older.review_required
            AND (coalesce(older.created_at, '-infinity'::timestamptz), older.id)
              < (coalesce(q.created_at, '-infinity'::timestamptz), q.id)
      )
    ORDER BY q.created_at ASC NULLS FIRST, q.id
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

CREATE OR REPLACE FUNCTION public.finish_incoming_message(
    p_message_id uuid, p_processing_token uuid, p_success boolean, p_failure_code text DEFAULT NULL
)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE affected integer;
BEGIN
    IF p_success IS NULL OR p_processing_token IS NULL OR p_message_id IS NULL
        OR (NOT p_success AND (p_failure_code IS NULL OR p_failure_code NOT IN ('handler_failed', 'handler_exception'))) THEN
        RAISE EXCEPTION 'Invalid incoming queue outcome';
    END IF;
    -- A late/stale worker cannot overwrite a quarantined or completed row.
    UPDATE public.message_queue
    SET status = CASE WHEN p_success THEN 'completed' ELSE 'error' END,
        processed_at = clock_timestamp(), processing_token = NULL,
        failure_code = CASE WHEN p_success THEN NULL ELSE p_failure_code END,
        review_required = NOT p_success,
        error_log = CASE WHEN p_success THEN NULL ELSE 'Handler failed; reconcile effects before any replay.' END,
        updated_at = clock_timestamp()
    WHERE id = p_message_id AND status = 'processing' AND processing_token = p_processing_token
        AND processing_started_at > clock_timestamp() - interval '10 minutes';
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected = 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_incoming_queue_health()
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = public, pg_temp AS $$
    SELECT jsonb_build_object(
        'pending', count(*) FILTER (WHERE status = 'pending'),
        'processing', count(*) FILTER (WHERE status = 'processing'),
        'review_required', count(*) FILTER (WHERE review_required),
        'overdue_pending', count(*) FILTER (WHERE status = 'pending'
            AND coalesce(created_at, '-infinity'::timestamptz) <= clock_timestamp() - interval '5 minutes'),
        'stale_processing', count(*) FILTER (WHERE status = 'processing'
            AND coalesce(processing_started_at, updated_at, created_at, '-infinity'::timestamptz)
                <= clock_timestamp() - interval '10 minutes')
    ) FROM public.message_queue;
$$;

REVOKE ALL ON FUNCTION public.claim_incoming_message() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_incoming_message(uuid,uuid,boolean,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_incoming_queue_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_incoming_message() TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_incoming_message(uuid,uuid,boolean,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_incoming_queue_health() TO service_role;

COMMIT;
