-- Catalog-only inventory. Execute this entire file, not a selected fragment.
-- Never replace this check with the destructive local fixture runner remotely.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '3s';
SET LOCAL search_path = pg_catalog;

WITH RECURSIVE
function_scope(signature, browser_rpc_allowed) AS (VALUES
    ('public.app_protect_patient_economy()', true),
    ('public.commit_patient_gamification(uuid,jsonb,jsonb,boolean,numeric)', false),
    ('public.redeem_store_item(uuid,text,uuid)', false),
    ('public.app_protect_whatsapp_consent()', true),
    ('public.opt_out_whatsapp(uuid,text)', false),
    ('public.reserve_whatsapp_dispatch(uuid,text,text,uuid)', false),
    ('public.complete_patient_protocol(uuid,integer)', false),
    ('public.enqueue_freemium_tip(uuid,date,text,integer)', false),
    ('public.claim_incoming_message()', false),
    ('public.finish_incoming_message(uuid,uuid,boolean,text)', false),
    ('public.get_incoming_queue_health()', false),
    ('public.app_flag_new_attention_request()', false),
    ('public.resolve_attention_request(uuid,uuid,uuid)', false),
    ('public.app_manual_whatsapp_recipient(text)', false),
    ('public.claim_manual_whatsapp_attempt(uuid,uuid,uuid,text)', false),
    ('public.reserve_manual_whatsapp_dispatch(uuid,text)', false),
    ('public.reconcile_manual_whatsapp_attempt(uuid,uuid,uuid,boolean)', false),
    ('public.cancel_unstarted_manual_whatsapp_attempt(uuid,uuid,uuid)', false)
),
table_scope(name, private_table) AS (VALUES
    ('store_catalog',true), ('protocol_completion_rewards',true), ('whatsapp_suppressions',true),
    ('whatsapp_dispatches',true), ('manual_whatsapp_attempts',true), ('message_queue',false)
),
column_scope(table_name, column_name) AS (VALUES
    ('patients','whatsapp_opted_out_at'), ('transactions','request_id'), ('transactions','redeem_code'),
    ('scheduled_messages','processing_started_at'), ('scheduled_messages','attempt_count'),
    ('scheduled_messages','twilio_sid'), ('scheduled_messages','delivery_state'),
    ('scheduled_messages','deduplication_key'), ('scheduled_messages','expires_at'),
    ('message_queue','processing_token'), ('message_queue','processing_started_at'),
    ('message_queue','processed_at'), ('message_queue','attempt_count'),
    ('message_queue','failure_code'), ('message_queue','review_required'),
    ('manual_whatsapp_attempts','cancelled_at'), ('manual_whatsapp_attempts','cancelled_by'),
    ('manual_whatsapp_attempts','cancellation_audit_id')
),
index_scope(name) AS (VALUES
    ('transactions_purchase_request'), ('transactions_redeem_code'), ('scheduled_messages_twilio_sid'),
    ('whatsapp_dispatch_budget'), ('whatsapp_dispatch_patient_budget'), ('scheduled_messages_patient_event'),
    ('idx_incoming_queue_processing'), ('idx_incoming_queue_pending_sender'), ('idx_incoming_queue_review'),
    ('manual_whatsapp_patient_time')
),
trigger_scope(table_name, trigger_name) AS (VALUES
    ('patients','app_protect_patient_economy'), ('patients','app_protect_whatsapp_consent'),
    ('attention_requests','app_flag_new_attention_request')
),
role_scope(name) AS (VALUES ('anon'),('authenticated'),('service_role')),
roles AS (
    SELECT s.name, r.oid, r.rolsuper, r.rolbypassrls, r.rolinherit
    FROM role_scope s LEFT JOIN pg_roles r ON r.rolname = s.name
),
memberships(root, role_id) AS (
    SELECT name, oid FROM roles WHERE oid IS NOT NULL
    UNION
    SELECT m.root, a.roleid FROM memberships m JOIN pg_auth_members a ON a.member = m.role_id
),
functions AS (
    SELECT s.*, p.*, n.nspname FROM function_scope s
    LEFT JOIN pg_proc p ON p.oid = to_regprocedure(s.signature)
    LEFT JOIN pg_namespace n ON n.oid = p.pronamespace
),
tables AS (
    SELECT s.*, c.oid, c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relacl, c.relowner
    FROM table_scope s LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || s.name)
),
columns AS (
    SELECT s.table_name, s.column_name, a.attnum, a.atttypid, a.atttypmod, a.attnotnull, d.adbin, d.adrelid
    FROM column_scope s
    LEFT JOIN pg_attribute a ON a.attrelid = to_regclass('public.' || s.table_name)
        AND a.attname = s.column_name AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
),
indexes AS (
    SELECT s.name, c.oid, i.indisunique, i.indisvalid, i.indisready, t.relname AS table_name
    FROM index_scope s LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || s.name) AND c.relkind IN ('i','I')
    LEFT JOIN pg_index i ON i.indexrelid = c.oid LEFT JOIN pg_class t ON t.oid = i.indrelid
),
triggers AS (
    SELECT s.*, t.oid, t.tgenabled, t.tgfoid
    FROM trigger_scope s LEFT JOIN pg_trigger t ON t.tgrelid = to_regclass('public.' || s.table_name)
        AND t.tgname = s.trigger_name AND NOT t.tgisinternal
)
SELECT jsonb_build_object(
    'format','cuidarme-security-preflight-v1',
    'status','inventory_only_not_release_approval',
    'collected_at',clock_timestamp(),
    'server_version',current_setting('server_version'),
    'read_only',current_setting('transaction_read_only') = 'on',
    'isolation',current_setting('transaction_isolation'),
    'data_rows_read',false,
    'migration_history_read',false,
    'data_changes_unverified',jsonb_build_array('20261117090000_legacy_emergency_priority.sql','store_catalog_seed_values'),
    'roles',(SELECT jsonb_agg(jsonb_build_object(
        'name',r.name,'present',r.oid IS NOT NULL,'superuser',r.rolsuper,'bypass_rls',r.rolbypassrls,'inherits',r.rolinherit,
        'reachable_roles',coalesce((SELECT jsonb_agg(jsonb_build_object('name',ancestor.rolname,
            'superuser',ancestor.rolsuper,'bypass_rls',ancestor.rolbypassrls) ORDER BY ancestor.rolname)
            FROM memberships m JOIN pg_roles ancestor ON ancestor.oid = m.role_id
            WHERE m.root = r.name AND m.role_id <> r.oid),'[]'::jsonb)) ORDER BY r.name) FROM roles r),
    'functions',(SELECT jsonb_agg(jsonb_build_object(
        'signature',f.signature,'present',f.oid IS NOT NULL,'kind',f.prokind,'security_definer',f.prosecdef,
        'owner',pg_get_userbyid(f.proowner),'fixed_search_path',coalesce(f.proconfig @> ARRAY['search_path=public, pg_temp'],false),
        'browser_execute_must_be_denied',NOT f.browser_rpc_allowed,
        'definition_sha256',CASE WHEN f.prokind IN ('f','p') THEN
            encode(sha256(convert_to(replace(pg_get_functiondef(f.oid),E'\r\n',E'\n'),'UTF8')),'hex') END,
        'public_execute',CASE WHEN f.oid IS NOT NULL THEN EXISTS (
            SELECT 1 FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) acl
            WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') END,
        'execute', (SELECT jsonb_object_agg(r.name,CASE WHEN r.oid IS NOT NULL AND f.oid IS NOT NULL
            THEN has_function_privilege(r.oid,f.oid,'EXECUTE') END) FROM roles r)
        ) ORDER BY f.signature) FROM functions f),
    'other_overloads',coalesce((SELECT jsonb_agg(p.oid::regprocedure::text ORDER BY p.oid::regprocedure::text)
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
        AND p.proname IN (SELECT split_part(split_part(signature,'.',2),'(',1) FROM function_scope)
        AND NOT EXISTS (SELECT 1 FROM functions f WHERE f.oid=p.oid)),'[]'::jsonb),
    'tables',(SELECT jsonb_agg(jsonb_build_object(
        'name',t.name,'present',t.oid IS NOT NULL,'kind',t.relkind,'private',t.private_table,
        'rls',t.relrowsecurity,'force_rls',t.relforcerowsecurity,
        'owner',pg_get_userbyid(t.relowner),
        'privileges',(SELECT jsonb_object_agg(r.name,CASE WHEN r.oid IS NOT NULL AND t.oid IS NOT NULL THEN jsonb_build_object(
            'select',has_table_privilege(r.oid,t.oid,'SELECT'),'insert',has_table_privilege(r.oid,t.oid,'INSERT'),
            'update',has_table_privilege(r.oid,t.oid,'UPDATE'),'delete',has_table_privilege(r.oid,t.oid,'DELETE'),
            'truncate',has_table_privilege(r.oid,t.oid,'TRUNCATE'),'references',has_table_privilege(r.oid,t.oid,'REFERENCES'),
            'trigger',has_table_privilege(r.oid,t.oid,'TRIGGER'),
            'any_column_select',has_any_column_privilege(r.oid,t.oid,'SELECT'),
            'any_column_insert',has_any_column_privilege(r.oid,t.oid,'INSERT'),
            'any_column_update',has_any_column_privilege(r.oid,t.oid,'UPDATE'),
            'any_column_references',has_any_column_privilege(r.oid,t.oid,'REFERENCES')) END) FROM roles r),
        'policies',coalesce((SELECT jsonb_agg(jsonb_build_object('name',p.polname,'command',p.polcmd,
            'permissive',p.polpermissive,'roles',(SELECT jsonb_agg(CASE WHEN rid=0 THEN 'PUBLIC' ELSE pg_get_userbyid(rid) END ORDER BY rid) FROM unnest(p.polroles) rid),
            'expression_sha256',encode(sha256(convert_to(coalesce(pg_get_expr(p.polqual,p.polrelid),'') || E'\n' || coalesce(pg_get_expr(p.polwithcheck,p.polrelid),''),'UTF8')),'hex')) ORDER BY p.polname)
            FROM pg_policy p WHERE p.polrelid=t.oid),'[]'::jsonb),
        'columns',coalesce((SELECT jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),
            'not_null',a.attnotnull) ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped),'[]'::jsonb),
        'constraints',coalesce((SELECT jsonb_agg(jsonb_build_object('name',c.conname,'type',c.contype,'validated',c.convalidated,
            'definition_sha256',encode(sha256(convert_to(pg_get_constraintdef(c.oid),'UTF8')),'hex')) ORDER BY c.conname)
            FROM pg_constraint c WHERE c.conrelid=t.oid),'[]'::jsonb)
        ) ORDER BY t.name) FROM tables t),
    'added_columns',(SELECT jsonb_agg(jsonb_build_object('table',c.table_name,'column',c.column_name,
        'present',c.attnum IS NOT NULL,'type',format_type(c.atttypid,c.atttypmod),'not_null',c.attnotnull,
        'default_sha256',CASE WHEN c.adbin IS NOT NULL THEN encode(sha256(convert_to(pg_get_expr(c.adbin,c.adrelid),'UTF8')),'hex') END
        ) ORDER BY c.table_name,c.column_name) FROM columns c),
    'indexes',(SELECT jsonb_agg(jsonb_build_object('name',i.name,'present',i.oid IS NOT NULL,'table',i.table_name,
        'unique',i.indisunique,'valid',i.indisvalid,'ready',i.indisready,
        'definition_sha256',CASE WHEN i.oid IS NOT NULL THEN encode(sha256(convert_to(pg_get_indexdef(i.oid),'UTF8')),'hex') END
        ) ORDER BY i.name) FROM indexes i),
    'triggers',(SELECT jsonb_agg(jsonb_build_object('table',t.table_name,'name',t.trigger_name,
        'present',t.oid IS NOT NULL,'enabled',t.tgenabled,'function',t.tgfoid::regprocedure::text,
        'definition_sha256',CASE WHEN t.oid IS NOT NULL THEN encode(sha256(convert_to(pg_get_triggerdef(t.oid),'UTF8')),'hex') END
        ) ORDER BY t.table_name,t.trigger_name) FROM triggers t)
) AS security_preflight;

-- No application rows, RPC calls, schema changes or persisted session settings.
ROLLBACK;
