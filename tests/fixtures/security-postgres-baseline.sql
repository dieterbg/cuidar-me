-- Minimal synthetic predecessor schema, not a copy or certification of Supabase.
CREATE TABLE test_scope (id text PRIMARY KEY);
CREATE TABLE profiles(id uuid PRIMARY KEY, role text);
CREATE TABLE patients(id uuid PRIMARY KEY, user_id uuid UNIQUE, gamification jsonb,
    total_points integer DEFAULT 0, needs_attention boolean NOT NULL DEFAULT false,
    status text DEFAULT 'active', level text, badges text[], last_checkin_type text,
    last_checkin_at timestamptz, whatsapp_number text, plan text DEFAULT 'freemium',
    last_message text, last_message_timestamp timestamptz);
CREATE TABLE protocols(id uuid PRIMARY KEY, name text, duration_days integer);
CREATE TABLE patient_protocols(id uuid PRIMARY KEY, patient_id uuid REFERENCES patients(id),
    protocol_id uuid REFERENCES protocols(id), current_day integer DEFAULT 1,
    is_active boolean DEFAULT true, completed_at timestamptz, start_date date DEFAULT '2026-11-01');
CREATE TABLE transactions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), patient_id uuid REFERENCES patients(id),
    item_id text, item_name text, cost integer, transaction_type text, created_at timestamptz DEFAULT now(), metadata jsonb);
CREATE TABLE health_metrics(patient_id uuid REFERENCES patients(id), date date, weight_kg numeric CHECK (weight_kg > 0));
CREATE TYPE message_status AS ENUM ('pending','sent','error');
CREATE TYPE message_source AS ENUM ('protocol','dynamic_reminder','manual');
CREATE TABLE scheduled_messages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), patient_id uuid REFERENCES patients(id),
    status message_status DEFAULT 'pending', error_info text, metadata jsonb DEFAULT '{}',
    source message_source DEFAULT 'dynamic_reminder', send_at timestamptz DEFAULT now(),
    patient_whatsapp_number text, message_content text);
CREATE TABLE messages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), patient_id uuid REFERENCES patients(id),
    sender text, text text, metadata jsonb, created_at timestamptz DEFAULT now());
CREATE TABLE audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid, actor_role text,
    action text NOT NULL, resource_type text NOT NULL, resource_id uuid, patient_id uuid, metadata jsonb);
CREATE TABLE attention_requests(id uuid PRIMARY KEY, patient_id uuid NOT NULL REFERENCES patients(id),
    is_resolved boolean NOT NULL DEFAULT false, resolved_by uuid REFERENCES profiles(id), resolved_at timestamptz,
    priority integer, reason text, ai_summary text, ai_suggested_reply text);
CREATE FUNCTION app_request_is_privileged() RETURNS boolean LANGUAGE sql AS
    $$ SELECT current_user::text IN ('postgres','service_role') $$;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT SELECT,INSERT,UPDATE,DELETE ON profiles,patients,protocols,patient_protocols,transactions,
    health_metrics,scheduled_messages,messages,audit_logs,attention_requests TO service_role;
