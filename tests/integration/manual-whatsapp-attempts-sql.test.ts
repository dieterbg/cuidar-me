// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeManualRecipient } from '@/lib/manual-whatsapp';

let db: PGlite;
const p = '10000000-0000-4000-8000-000000000001', other = '10000000-0000-4000-8000-000000000002';
const a = '20000000-0000-4000-8000-000000000001', b = '20000000-0000-4000-8000-000000000002';
const staff = '30000000-0000-4000-8000-000000000001', secondStaff = '30000000-0000-4000-8000-000000000002';
const phone = 'whatsapp:+5511999990000', sid = 'SM' + 'a'.repeat(32);
const migration = readFileSync(resolve('supabase/migrations/20261122090000_manual_whatsapp_attempts.sql'), 'utf8');
const cancellation = readFileSync(resolve('supabase/migrations/20261122090100_manual_whatsapp_cancellation.sql'), 'utf8');
const shared = readFileSync(resolve('supabase/migrations/20261110090200_whatsapp_delivery_safety.sql'), 'utf8');
async function rpc(sql: string, params: unknown[] = []): Promise<any> { return (await db.query<{ result: any }>(sql, params)).rows[0].result; }
const claim = (id = a, body = 'Mensagem sintetica', patient = p, actor = staff) => rpc('SELECT claim_manual_whatsapp_attempt($1,$2,$3,$4) result', [id,patient,actor,body]);
const reserve = (id = a, destination = phone) => rpc('SELECT reserve_manual_whatsapp_dispatch($1,$2) result', [id,destination]);
const reconcile = (id = a, patient = p, actor = staff, failed = false) => rpc('SELECT reconcile_manual_whatsapp_attempt($1,$2,$3,$4) result', [id,patient,actor,failed]);
const cancel = (id = a, patient = p, actor = staff) => rpc('SELECT cancel_unstarted_manual_whatsapp_attempt($1,$2,$3) result', [id,patient,actor]);
const rows = async (table: string) => (await db.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
async function accept(status = 'accepted') {
    const reservation = await reserve();
    await db.query('UPDATE whatsapp_dispatches SET twilio_sid=$1,status=$2 WHERE id=$3', [sid,status,reservation.reservationId]);
    return reservation;
}
beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
        CREATE TABLE profiles(id uuid PRIMARY KEY, role text);
        CREATE TABLE patients(id uuid PRIMARY KEY, whatsapp_number text, needs_attention boolean DEFAULT false,
            last_message text, last_message_timestamp timestamptz);
        CREATE TABLE scheduled_messages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), patient_id uuid REFERENCES patients(id),
            status text DEFAULT 'pending', error_info text);
        CREATE TABLE messages(id uuid PRIMARY KEY, patient_id uuid REFERENCES patients(id), sender text, text text, created_at timestamptz);
        CREATE TABLE audit_logs(id uuid PRIMARY KEY, actor_id uuid, actor_role text, action text, resource_type text,
            resource_id uuid, patient_id uuid, metadata jsonb);
        CREATE FUNCTION app_request_is_privileged() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;`);
    await db.exec(shared); await db.exec(migration); await db.exec(cancellation);
    await db.exec('GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;');
}, 30000);
beforeEach(async () => {
    await db.exec(`RESET ROLE; DROP TRIGGER IF EXISTS test_failure ON audit_logs; DROP TRIGGER IF EXISTS test_failure ON messages;
        DROP TRIGGER IF EXISTS test_failure ON patients;
        DROP TRIGGER IF EXISTS test_failure ON manual_whatsapp_attempts;
        TRUNCATE patients, profiles CASCADE; TRUNCATE audit_logs, whatsapp_suppressions;`);
    await db.query('INSERT INTO profiles VALUES ($1,$2),($3,$4)', [staff,'admin',secondStaff,'assistente']);
    await db.query('INSERT INTO patients(id,whatsapp_number) VALUES ($1,$2),($3,$4)', [p,phone,other,'whatsapp:+5521999990000']);
    await db.exec('SET ROLE service_role');
});
afterAll(async () => { await db?.close(); });

describe('Durable manual WhatsApp attempts SQL', () => {
    it('claims one key once, binds the contact and makes a duplicate an inert replay', async () => {
        expect(await claim()).toEqual({ status: 'claimed', attempt_id: a, recipient: phone });
        expect(await claim()).toEqual({ status: 'replay', attempt_id: a });
        expect(await rows('manual_whatsapp_attempts')).toHaveLength(1);
        expect(await rows('whatsapp_dispatches')).toHaveLength(0);
    });
    it('rejects reuse of the key for another body, patient or actor', async () => {
        await claim();
        expect((await claim(a,'Changed')).status).toBe('conflict');
        expect((await claim(a,'Mensagem sintetica',other)).status).toBe('conflict');
        expect((await claim(a,'Mensagem sintetica',p,secondStaff)).status).toBe('conflict');
    });
    it('serializes competing keys and blocks another body while a send is unresolved', async () => {
        const results = await Promise.all([claim(), claim(b,'Another body')]);
        expect(results.map(r => r.status).sort()).toEqual(['busy','claimed']);
        expect(await rows('manual_whatsapp_attempts')).toHaveLength(1);
    });
    it('gives a single dispatch reservation even if two workers reach the sender', async () => {
        await claim(); const result = await Promise.all([reserve(), reserve()]);
        expect(result.filter(r => r.allowed)).toHaveLength(1);
        expect(await rows('whatsapp_dispatches')).toHaveLength(1);
    });
    it('rejects a changed or caller-substituted contact before dispatch', async () => {
        await claim(); expect((await reserve(a,'whatsapp:+5521999990000')).allowed).toBe(false);
        await db.query('UPDATE patients SET whatsapp_number=$1 WHERE id=$2', ['11988880000',p]);
        expect((await reserve()).allowed).toBe(false);
        expect((await reconcile()).state).toBe('blocked');
        expect(await rows('whatsapp_dispatches')).toHaveLength(0);
    });
    it('rechecks actor role and shared opt-out policy before reservation', async () => {
        await claim();
        await db.query('INSERT INTO whatsapp_suppressions(recipient) VALUES ($1)', [phone]);
        expect((await reserve()).reason).toBe('opt_out');
        expect((await reconcile()).state).toBe('blocked');
        expect(await rows('whatsapp_dispatches')).toHaveLength(0);
    });
    it('does not dispatch after the initiating actor loses its role', async () => {
        await claim(); await db.query("UPDATE profiles SET role='paciente' WHERE id=$1", [staff]);
        expect((await reserve()).allowed).toBe(false);
        await expect(claim(b)).rejects.toThrow('Authorized staff required');
        await expect(reconcile()).rejects.toThrow('Authorized staff required');
    });
    it('requires the reservation to be bound to this patient, not a phone lookup result', async () => {
        await claim(); await reserve();
        expect((await rows('whatsapp_dispatches'))[0]).toMatchObject({ patient_id: p, recipient: phone, purpose: 'reply' });
    });
    it('reconciles acceptance into one history, preview and audit without another reservation', async () => {
        await claim(); await accept();
        expect(await reconcile()).toMatchObject({ state: 'completed', provider_sid: sid, summary_state: 'saved' });
        expect(await rows('messages')).toHaveLength(1); expect(await rows('audit_logs')).toHaveLength(1);
        expect((await rows('patients'))[0]).toMatchObject({ last_message: 'Mensagem sintetica' });
        const before = await rows('audit_logs');
        await reconcile(); await reconcile(a,p,secondStaff);
        expect(await rows('audit_logs')).toEqual(before);
        expect(await rows('messages')).toHaveLength(1); expect(await rows('whatsapp_dispatches')).toHaveLength(1);
    });
    it.each(['audit_logs','messages','patients'])('rolls back record repair on %s failure and repairs later without resending', async table => {
        await claim(); await accept();
        await db.exec(`RESET ROLE; CREATE OR REPLACE FUNCTION test_fail_manual() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'Synthetic failure'; END; $$;
            CREATE TRIGGER test_failure BEFORE ${table === 'patients' ? 'UPDATE' : 'INSERT'} ON ${table}
            FOR EACH ROW EXECUTE FUNCTION test_fail_manual(); SET ROLE service_role;`);
        expect(await reconcile()).toMatchObject({ state: 'accepted', provider_sid: sid, history_id: null });
        expect(await rows('messages')).toHaveLength(0); expect(await rows('audit_logs')).toHaveLength(0);
        expect((await rows('patients'))[0]).toMatchObject({ last_message: null });
        expect((await rows('manual_whatsapp_attempts'))[0]).toMatchObject({ repair_error_code: 'P0001' });
        await db.exec(`RESET ROLE; DROP TRIGGER test_failure ON ${table}; SET ROLE service_role;`);
        expect((await reconcile()).state).toBe('completed');
        expect((await rows('manual_whatsapp_attempts'))[0]).toMatchObject({ repair_error_code: null });
        expect(await rows('whatsapp_dispatches')).toHaveLength(1);
    });
    it('preserves a newer patient preview during delayed repair', async () => {
        await claim(); await accept();
        await db.query("UPDATE patients SET last_message='Newer',last_message_timestamp=now()+interval '1 minute' WHERE id=$1", [p]);
        expect((await reconcile()).summary_state).toBe('newer_preserved');
        expect((await rows('patients'))[0]).toMatchObject({ last_message: 'Newer' });
    });
    it('recovers a lost sender result from a later delivery callback persisted in the dispatch', async () => {
        await claim(); const reservation = await reserve();
        expect((await reconcile()).state).toBe('reserved');
        expect((await claim(b)).status).toBe('busy');
        await db.query("UPDATE whatsapp_dispatches SET twilio_sid=$1,status='delivered' WHERE id=$2", [sid,reservation.reservationId]);
        expect(await reconcile()).toMatchObject({ state: 'completed', delivery_state: 'delivered' });
    });
    it('never releases an ambiguous dispatch by elapsed time or preflight flag', async () => {
        await claim(); const reservation = await reserve();
        await db.query("UPDATE whatsapp_dispatches SET status='unknown' WHERE id=$1", [reservation.reservationId]);
        await db.query("UPDATE manual_whatsapp_attempts SET created_at=now()-interval '2 days' WHERE id=$1", [a]);
        expect((await reconcile(a,p,staff,true)).state).toBe('reserved');
        expect((await claim(b)).status).toBe('busy'); expect((await reserve()).allowed).toBe(false);
    });
    it('fences a known preflight failure only before reservation', async () => {
        await claim(); expect((await reconcile(a,p,staff,true)).state).toBe('blocked');
        expect((await reserve()).allowed).toBe(false);
        expect((await claim(b)).status).toBe('claimed');
    });
    it('does not let another actor declare a preflight failure', async () => {
        await claim(); expect((await reconcile(a,p,secondStaff,true)).state).toBe('reserved');
    });
    it('distinguishes provider rejection without SID from a failed delivery with SID', async () => {
        await claim(); const reservation = await reserve();
        await db.query("UPDATE whatsapp_dispatches SET status='failed' WHERE id=$1", [reservation.reservationId]);
        expect((await reconcile()).state).toBe('rejected');
        expect(await rows('messages')).toHaveLength(0);
        await db.query('UPDATE whatsapp_dispatches SET twilio_sid=$1 WHERE id=$2', [sid,reservation.reservationId]);
        expect(await reconcile()).toMatchObject({ state: 'completed', delivery_state: 'failed' });
        expect((await reserve()).allowed).toBe(false);
    });
    it('deduplicates an accepted identical text under a new key for ten minutes, across staff', async () => {
        await claim(); await accept(); await reconcile();
        expect(await claim(b,'Mensagem sintetica',p,secondStaff)).toEqual({ status: 'replay', attempt_id: a });
        await db.query("UPDATE manual_whatsapp_attempts SET created_at=now()-interval '11 minutes',completed_at=now()-interval '11 minutes' WHERE id=$1", [a]);
        expect((await claim(b)).status).toBe('claimed');
        expect((await claim()).status).toBe('replay');
    });
    it('does not reconcile another patient request or revive intentionally deleted history', async () => {
        await claim(); await accept(); await reconcile();
        expect((await reconcile(a,other)).state).toBe('not_found');
        await db.exec('DELETE FROM messages');
        expect((await reconcile()).state).toBe('completed');
        expect(await rows('messages')).toHaveLength(0);
    });
    it.each(['11999990000','(11) 99999-0000',phone,'+55 11 99999-0000','+14155552671','bad phone','1199','',null])(
        'matches the existing Brazilian recipient validator: %s', async value => {
            const result = await rpc('SELECT app_manual_whatsapp_recipient($1) result', [value]);
            expect(result).toBe(normalizeManualRecipient(value));
        });
    it('denies browser roles table access and RPC execution', async () => {
        await db.exec('RESET ROLE');
        for (const role of ['anon','authenticated']) {
            expect(await rpc("SELECT has_function_privilege($1,'claim_manual_whatsapp_attempt(uuid,uuid,uuid,text)','EXECUTE') result",[role])).toBe(false);
            expect(await rpc("SELECT has_table_privilege($1,'manual_whatsapp_attempts','SELECT') result",[role])).toBe(false);
        }
    });
    it('reapplies without resetting durable attempts', async () => {
        await claim(); await accept(); await reconcile();
        const before = await rows('manual_whatsapp_attempts');
        await db.exec('RESET ROLE'); await db.exec(migration); await db.exec('SET ROLE service_role');
        expect(await rows('manual_whatsapp_attempts')).toEqual(before);
    });

    it('cancels an unstarted attempt with an atomic audit attributed to the cancelling staff', async () => {
        await claim();
        expect(await cancel(a,p,secondStaff)).toMatchObject({ status: 'cancelled', attempt_id: a });
        expect((await rows('manual_whatsapp_attempts'))[0]).toMatchObject({ state: 'cancelled', cancelled_by: secondStaff, dispatch_id: null });
        const audit = (await rows('audit_logs'))[0];
        expect(audit).toMatchObject({ actor_id: secondStaff, actor_role: 'assistente', action: 'cancel_manual_whatsapp_attempt',
            patient_id: p, metadata: { attemptId: a, initiatedBy: staff, reason: 'cancelled_before_dispatch' } });
        expect(JSON.stringify(audit)).not.toContain('Mensagem sintetica'); expect(JSON.stringify(audit)).not.toContain(phone);
        expect(await rows('messages')).toHaveLength(0); expect(await rows('whatsapp_dispatches')).toHaveLength(0);
        expect((await rows('patients'))[0]).toMatchObject({ last_message: null, needs_attention: false });
    });
    it('makes repeated cancellation idempotent, including another staff member', async () => {
        await claim(); const first = await cancel();
        const before = await rows('manual_whatsapp_attempts');
        expect(await cancel(a,p,secondStaff)).toEqual({ ...first, status: 'already_cancelled' });
        expect(await rows('manual_whatsapp_attempts')).toEqual(before);
        expect(await rows('audit_logs')).toHaveLength(1);
    });
    it('fences a late sender and old key after cancellation without creating a new attempt', async () => {
        await claim(); await cancel();
        expect((await reserve()).allowed).toBe(false);
        expect((await claim()).status).toBe('replay');
        expect((await reconcile(a,p,staff,true)).state).toBe('cancelled');
        expect(await rows('manual_whatsapp_attempts')).toHaveLength(1);
        expect((await claim(b)).status).toBe('claimed');
        expect((await reserve(b)).allowed).toBe(true);
        expect(await rows('whatsapp_dispatches')).toHaveLength(1);
    });
    it.each(['reserved','unknown','accepted','failed','delivered'])('refuses cancellation after a reservation, including dispatch state %s', async status => {
        await claim(); const reservation = await reserve();
        await db.query('UPDATE whatsapp_dispatches SET status=$1 WHERE id=$2', [status,reservation.reservationId]);
        await db.query("UPDATE manual_whatsapp_attempts SET created_at=now()-interval '30 days' WHERE id=$1", [a]);
        expect((await cancel()).status).toBe('not_cancellable');
        expect((await claim(b)).status).toBe('busy');
        expect(await rows('audit_logs')).toHaveLength(0);
    });
    it.each(['unknown','accepted','completed','blocked','rejected'])('does not cancel a non-reserved state even without a dispatch: %s', async state => {
        await claim(); await db.query('UPDATE manual_whatsapp_attempts SET state=$1 WHERE id=$2', [state,a]);
        expect((await cancel()).status).toBe('not_cancellable');
    });
    it('refuses cancellation if a SID exists, even without a linked reservation', async () => {
        await claim(); await db.query('UPDATE manual_whatsapp_attempts SET provider_sid=$1 WHERE id=$2', [sid,a]);
        expect((await cancel()).status).toBe('not_cancellable');
    });
    it('does not cancel a different patient or bypass revoked staff authorization', async () => {
        await claim(); expect((await cancel(a,other)).status).toBe('not_found');
        expect((await cancel(b)).status).toBe('not_found');
        await db.query("UPDATE profiles SET role='paciente' WHERE id=$1", [staff]);
        await expect(cancel()).rejects.toThrow('Authorized staff required');
        expect((await rows('manual_whatsapp_attempts'))[0]).toMatchObject({ state: 'reserved' });
        expect(await rows('audit_logs')).toHaveLength(0);
    });
    it.each(['raise','suppress_audit','suppress_update'])('rolls back the entire cancellation on %s failure', async mode => {
        await claim();
        const table = mode === 'suppress_update' ? 'manual_whatsapp_attempts' : 'audit_logs';
        await db.exec(`RESET ROLE; CREATE OR REPLACE FUNCTION test_fail_cancel() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN ${mode === 'raise' ? "RAISE EXCEPTION 'Synthetic audit failure';" : 'RETURN NULL;'} END; $$;
            CREATE TRIGGER test_failure BEFORE ${mode === 'suppress_update' ? 'UPDATE' : 'INSERT'} ON ${table}
            FOR EACH ROW EXECUTE FUNCTION test_fail_cancel(); SET ROLE service_role;`);
        await expect(cancel()).rejects.toThrow();
        expect((await rows('manual_whatsapp_attempts'))[0]).toMatchObject({ state: 'reserved', cancelled_at: null, cancellation_audit_id: null });
        expect(await rows('audit_logs')).toHaveLength(0);
        await db.exec(`RESET ROLE; DROP TRIGGER test_failure ON ${table}; SET ROLE service_role;`);
        expect((await cancel()).status).toBe('cancelled');
    });
    it('denies browser execution and preserves cancellation across migration reapplication', async () => {
        await claim(); await cancel(); const before = await rows('manual_whatsapp_attempts');
        await db.exec('RESET ROLE');
        for (const role of ['anon','authenticated']) {
            expect(await rpc("SELECT has_function_privilege($1,'cancel_unstarted_manual_whatsapp_attempt(uuid,uuid,uuid)','EXECUTE') result",[role])).toBe(false);
        }
        await db.exec(cancellation); await db.exec('SET ROLE service_role');
        expect(await rows('manual_whatsapp_attempts')).toEqual(before);
        expect((await reserve()).allowed).toBe(false);
    });
    it('rejects a cancelled state carrying provider dispatch evidence at the database boundary', async () => {
        await claim(); const reservation = await reserve();
        await expect(db.query("UPDATE manual_whatsapp_attempts SET state='cancelled',cancelled_at=now(),cancellation_audit_id=$1 WHERE id=$2", [b,a]))
            .rejects.toThrow('manual_whatsapp_cancelled_check');
        expect((await rows('manual_whatsapp_attempts'))[0]).toMatchObject({ state: 'reserved', dispatch_id: reservation.reservationId });
    });
});
