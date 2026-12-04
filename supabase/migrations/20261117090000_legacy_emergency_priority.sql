BEGIN;

-- The existing attention view orders DESC. Repair only unresolved rows with the
-- exact fingerprint of the legacy deterministic handler; preserve all other history.
UPDATE public.attention_requests
SET priority = 3
WHERE is_resolved = false
  AND priority = 1
  AND reason = U&'Emerg\00EAncia Detectada'
  AND ai_suggested_reply = 'Entre em contato URGENTEMENTE.'
  AND starts_with(ai_summary, U&'Sistema detectou emerg\00EAncia: ');

COMMIT;
