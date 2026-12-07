BEGIN;

-- The worker persists and clears the current check-in on the patient row.
-- Provision these columns on fresh databases and preserve existing contexts.
ALTER TABLE public.patients
    ADD COLUMN IF NOT EXISTS last_checkin_type text,
    ADD COLUMN IF NOT EXISTS last_checkin_at timestamptz;

COMMIT;
