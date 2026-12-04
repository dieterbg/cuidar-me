// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let db: PGlite;
const migration = readFileSync(resolve('supabase/migrations/20261119090000_selective_attention_resolution.sql'), 'utf8');
const p = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const a = '20000000-0000-4000-8000-000000000001';
const b = '20000000-0000-4000-8000-000000000002';
const staff = '30000000-0000-4000-8000-000000000001';
const nonStaff = '30000000-0000-4000-8000-000000000002';
const add = (id = a, patient = p, resolved = false) => db.query(
    'INSERT INTO attention_requests(id,patient_id,is_resolved) VALUES ($1,$2,$3)', [id, patient, resolved]);
async function resolveOne(id = a, patient = p, actor = staff) {
    return (await db.query<{ result: { status: string; remaining_open?: number } }>(
        'SELECT resolve_attention_request($1,$2,$3) AS result', [patient, id, actor])).rows[0].result;
}
const rows = async (table: string) => (await db.query(`SELECT * FROM ${table} ORDER BY id`)).rows;

beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE TABLE profiles(id uuid PRIMARY KEY, role text);
        CREATE TABLE patients(id uuid PRIMARY KEY, needs_attention boolean NOT NULL DEFAULT false);
        CREATE TABLE attention_requests(id uuid PRIMARY KEY, patient_id uuid NOT NULL REFERENCES patients(id),
            is_resolved boolean NOT NULL DEFAULT false, resolved_by uuid REFERENCES profiles(id), resolved_at timestamptz);
        CREATE TABLE audit_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid, actor_role text,
            action text NOT NULL, resource_type text NOT NULL, resource_id uuid, patient_id uuid, metadata jsonb);
        GRANT SELECT, INSERT, UPDATE ON profiles, patients, attention_requests, audit_logs TO service_role;`);
    await db.exec(migration);
}, 30000);
beforeEach(async () => {
    await db.exec(`DROP TRIGGER IF EXISTS fail_audit ON audit_logs;
        DROP TRIGGER IF EXISTS fail_flag ON patients;
        TRUNCATE audit_logs, attention_requests, patients, profiles;`);
    await db.query('INSERT INTO profiles VALUES ($1,$2),($3,$4)', [staff, 'admin', nonStaff, 'paciente']);
    await db.query('INSERT INTO patients(id) VALUES ($1),($2)', [p, other]);
});
afterAll(async () => { await db?.close(); });

describe('Atomic single-alert resolution SQL', () => {
    it('resolves only the selected alert and atomically records the actor, flag and audit', async () => {
        await add(); await add(b);
        expect(await resolveOne()).toMatchObject({ status: 'resolved', remaining_open: 1 });
        expect(await rows('attention_requests')).toMatchObject([{ id: a, is_resolved: true, resolved_by: staff }, { id: b, is_resolved: false }]);
        expect(await rows('patients')).toMatchObject([{ id: p, needs_attention: true }, { id: other, needs_attention: false }]);
        expect(await rows('audit_logs')).toMatchObject([{ resource_id: a, patient_id: p, actor_id: staff, metadata: { remainingOpen: 1 } }]);
        expect(await resolveOne(b)).toMatchObject({ status: 'resolved', remaining_open: 0 });
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: false });
    });

    it('rejects an ID belonging to another patient without changing either flag', async () => {
        await add(a, other);
        const before = await rows('patients');
        expect(await resolveOne()).toEqual({ status: 'not_found' });
        expect(await rows('patients')).toEqual(before);
        expect((await rows('attention_requests'))[0]).toMatchObject({ is_resolved: false });
        expect(await rows('audit_logs')).toHaveLength(0);
    });

    it('does not clear a legacy flag when there is no selected request', async () => {
        await db.query('UPDATE patients SET needs_attention=true WHERE id=$1', [p]);
        expect(await resolveOne()).toEqual({ status: 'not_found' });
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: true });
    });

    it('is idempotent and preserves the original resolution actor, time and audit', async () => {
        await add(); await resolveOne();
        const alerts = await rows('attention_requests'), audit = await rows('audit_logs');
        await add(b);
        expect(await resolveOne()).toMatchObject({ status: 'already_resolved', remaining_open: 1 });
        expect((await rows('attention_requests'))[0]).toEqual(alerts[0]);
        expect(await rows('audit_logs')).toEqual(audit);
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: true });
    });

    it('handles competing calls for the same ID exactly once in the serialized SQL engine', async () => {
        await add();
        const results = await Promise.all([resolveOne(), resolveOne()]);
        expect(results.map(r => r.status).sort()).toEqual(['already_resolved', 'resolved']);
        expect(await rows('audit_logs')).toHaveLength(1);
    });

    it('keeps a new alert arriving before resolution open', async () => {
        await add(); await add(b); await resolveOne();
        expect((await rows('attention_requests'))[1]).toMatchObject({ is_resolved: false });
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: true });
    });

    it('raises the flag for an alert arriving after the previous resolution', async () => {
        await add(); await resolveOne(); await add(b);
        expect((await rows('attention_requests'))[1]).toMatchObject({ is_resolved: false });
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: true });
    });

    it('rolls back resolution and the patient flag if the audit insert fails', async () => {
        await add();
        await db.exec(`CREATE OR REPLACE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'Synthetic failure'; END; $$;
            CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_fail();`);
        await expect(resolveOne()).rejects.toThrow('Synthetic failure');
        expect((await rows('attention_requests'))[0]).toMatchObject({ is_resolved: false, resolved_at: null, resolved_by: null });
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: true });
        expect(await rows('audit_logs')).toHaveLength(0);
    });

    it('rolls back insertion if raising the flag fails', async () => {
        await db.exec(`CREATE OR REPLACE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'Synthetic failure'; END; $$;
            CREATE TRIGGER fail_flag BEFORE UPDATE ON patients FOR EACH ROW EXECUTE FUNCTION test_fail();`);
        await expect(add()).rejects.toThrow('Synthetic failure');
        expect(await rows('attention_requests')).toHaveLength(0);
    });

    it('rolls back resolution when updating the patient flag fails', async () => {
        await add();
        await db.exec(`CREATE OR REPLACE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'Synthetic failure'; END; $$;
            CREATE TRIGGER fail_flag BEFORE UPDATE ON patients FOR EACH ROW EXECUTE FUNCTION test_fail();`);
        await expect(resolveOne()).rejects.toThrow('Synthetic failure');
        expect((await rows('attention_requests'))[0]).toMatchObject({ is_resolved: false, resolved_by: null, resolved_at: null });
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: true });
        expect(await rows('audit_logs')).toHaveLength(0);
    });

    it('does not raise a flag when the alert insert itself rolls back', async () => {
        await add(a, p, true);
        await expect(add()).rejects.toThrow();
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: false });
        expect(await rows('attention_requests')).toHaveLength(1);
    });

    it('does not raise the flag for an imported resolved alert', async () => {
        await add(a, p, true);
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: false });
    });

    it.each(['paciente', 'pendente', 'unknown'])('rechecks the actor role %s in the database', async role => {
        await add();
        await db.query('UPDATE profiles SET role=$1 WHERE id=$2', [role, staff]);
        await expect(resolveOne()).rejects.toThrow('Authorized staff required');
        expect((await rows('attention_requests'))[0]).toMatchObject({ is_resolved: false });
    });

    it('denies a nonexistent actor', async () => {
        await add();
        await expect(resolveOne(a, p, a)).rejects.toThrow('Authorized staff required');
    });

    it('grants execution only to service_role, not browser roles', async () => {
        for (const role of ['anon', 'authenticated', 'service_role']) {
            const result = await db.query<{ allowed: boolean }>(
                "SELECT has_function_privilege($1, 'public.resolve_attention_request(uuid,uuid,uuid)', 'EXECUTE') AS allowed", [role]);
            expect(result.rows[0].allowed).toBe(role === 'service_role');
        }
        await add();
        await db.exec('SET ROLE service_role');
        try { expect(await resolveOne()).toMatchObject({ status: 'resolved' }); }
        finally { await db.exec('RESET ROLE'); }
    });

    it('can reapply the migration without duplicating triggers or losing history', async () => {
        await add(); await resolveOne();
        const before = await rows('audit_logs');
        await db.exec(migration);
        expect(await rows('audit_logs')).toEqual(before);
        await add(b);
        expect((await rows('patients'))[0]).toMatchObject({ needs_attention: true });
    });
});
