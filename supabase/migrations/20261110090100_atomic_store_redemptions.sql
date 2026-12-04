-- Apply before deploying the store action. No existing patient data is rewritten.
BEGIN;

CREATE TABLE IF NOT EXISTS public.store_catalog (
    id text PRIMARY KEY,
    name text NOT NULL,
    cost integer NOT NULL CHECK (cost > 0),
    kind text NOT NULL CHECK (kind IN ('instant', 'redeemable')),
    enabled boolean NOT NULL DEFAULT true
);
ALTER TABLE public.store_catalog ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.store_catalog FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.store_catalog TO service_role;

INSERT INTO public.store_catalog(id, name, cost, kind) VALUES
    ('streak_freeze', 'Protecao de Streak', 200, 'instant'),
    ('ebook_receitas', 'E-book: 30 Receitas Rapidas', 900, 'redeemable'),
    ('badge_bronze', 'Badge Desbravador', 1200, 'instant'),
    ('masterclass_fds', 'Masterclass: Fim de Semana', 2500, 'redeemable'),
    ('discount_cupom_15', 'Cupom de Parceiros (15%)', 3500, 'redeemable'),
    ('physical_shirt', 'Camiseta Exclusiva Atleta', 6000, 'redeemable'),
    ('consultation_15min_vip', 'Consultoria VIP (15min)', 6500, 'redeemable'),
    ('physical_book_habits', 'Livro: Habitos Atomicos', 10000, 'redeemable'),
    ('annual_discount_50', '50% de Desconto (Anual)', 12000, 'redeemable')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.transactions ADD COLUMN IF NOT EXISTS request_id uuid;
ALTER TABLE public.transactions ADD COLUMN IF NOT EXISTS redeem_code text;
CREATE UNIQUE INDEX IF NOT EXISTS transactions_purchase_request
    ON public.transactions(patient_id, request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS transactions_redeem_code
    ON public.transactions(redeem_code) WHERE redeem_code IS NOT NULL;

-- Only the authenticated server wrapper can invoke this RPC. Prices and
-- benefits are resolved here, never from browser-supplied cost/JSON.
CREATE OR REPLACE FUNCTION public.redeem_store_item(
    p_user_id uuid, p_item_id text, p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
    patient public.patients%ROWTYPE;
    item public.store_catalog%ROWTYPE;
    previous public.transactions%ROWTYPE;
    state jsonb;
    balance integer;
    code text;
    result jsonb;
BEGIN
    IF p_user_id IS NULL OR p_request_id IS NULL THEN
        RAISE EXCEPTION 'Missing user or idempotency key';
    END IF;

    -- Serialize all purchases for this patient, including different items.
    SELECT * INTO STRICT patient FROM public.patients
        WHERE user_id = p_user_id FOR UPDATE;
    SELECT * INTO previous FROM public.transactions
        WHERE patient_id = patient.id AND request_id = p_request_id;
    IF FOUND THEN
        IF previous.item_id <> p_item_id THEN
            RAISE EXCEPTION 'Idempotency key reused for a different item';
        END IF;
        RETURN previous.metadata->'result';
    END IF;

    SELECT * INTO item FROM public.store_catalog WHERE id = p_item_id AND enabled;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'message', 'Item indisponivel.', 'newBalance', 0);
    END IF;

    state := coalesce(patient.gamification, '{}'::jsonb);
    balance := coalesce((state->>'totalPoints')::integer, 0);
    IF balance < item.cost THEN
        RETURN jsonb_build_object('success', false, 'message', 'Saldo insuficiente.', 'newBalance', balance);
    END IF;
    IF item.id = 'streak_freeze' THEN
        IF coalesce((state#>>'{streak,streakFreezes}')::integer, 0) >= 2 THEN
            RETURN jsonb_build_object('success', false, 'message', 'Voce ja possui o maximo de protecoes (2).', 'newBalance', balance);
        END IF;
        state := state || jsonb_build_object('streak', coalesce(state->'streak', '{}'::jsonb) ||
            jsonb_build_object('streakFreezes', coalesce((state#>>'{streak,streakFreezes}')::integer, 0) + 1));
    ELSIF item.id = 'badge_bronze' THEN
        IF coalesce(state->'badges', '[]'::jsonb) ? 'badge_bronze' THEN
            RETURN jsonb_build_object('success', false, 'message', 'Voce ja possui esta conquista.', 'newBalance', balance);
        END IF;
        state := state || jsonb_build_object('badges', coalesce(state->'badges', '[]'::jsonb) || '["badge_bronze"]'::jsonb);
    ELSIF item.kind = 'instant' THEN
        RAISE EXCEPTION 'Benefit not implemented';
    END IF;

    IF item.kind = 'redeemable' THEN
        SELECT string_agg(substr('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
            get_byte(decode(replace(gen_random_uuid()::text, '-', ''), 'hex'), 0) % 36 + 1, 1), '')
        INTO code FROM generate_series(1, 8);
    END IF;
    balance := balance - item.cost;
    state := state || jsonb_build_object('totalPoints', balance);
    UPDATE public.patients SET gamification = state, total_points = balance,
        badges = (jsonb_populate_record(NULL::public.patients, state)).badges
        WHERE id = patient.id;

    result := jsonb_build_object('success', true, 'newBalance', balance,
        'message', CASE WHEN item.kind = 'instant' THEN 'Beneficio aplicado com sucesso!' ELSE 'Premio resgatado com sucesso!' END,
        'redeemCode', code);
    -- Any failure here rolls back the balance AND the benefit.
    INSERT INTO public.transactions(patient_id, item_id, item_name, cost, transaction_type, request_id, redeem_code, metadata)
        VALUES (patient.id, item.id, item.name, item.cost, 'purchase', p_request_id, code,
            jsonb_build_object('type', item.kind, 'redeem_code', code, 'result', result));
    RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.redeem_store_item(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_store_item(uuid, text, uuid) TO service_role;
COMMIT;
