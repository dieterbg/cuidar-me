// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { STORE_CATALOG } from '@/lib/points-store';
import { calculateLevel } from '@/lib/level-system';

const patientId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const requestId = '33333333-3333-4333-8333-333333333333';
const secondRequest = '44444444-4444-4444-8444-444444444444';
const phone = 'whatsapp:+5511999999999';
let db: PGlite;
const migrations = ['20261110090000_atomic_gamification.sql', '20261110090100_atomic_store_redemptions.sql',
    '20261110090200_whatsapp_delivery_safety.sql', '20261110100000_protocol_rewards_and_tip_outbox.sql']
    .map(file => readFileSync(resolve('supabase/migrations', file), 'utf8'));

beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
        CREATE TABLE patients (id uuid PRIMARY KEY, user_id uuid UNIQUE, gamification jsonb,
            total_points integer DEFAULT 0, needs_attention boolean DEFAULT false, status text DEFAULT 'active',
            level text, badges text[], last_checkin_type text, last_checkin_at timestamptz,
            whatsapp_number text DEFAULT '${phone}', plan text DEFAULT 'freemium');
        CREATE TABLE protocols(id uuid PRIMARY KEY, name text, duration_days integer);
        CREATE TABLE patient_protocols(id uuid PRIMARY KEY, patient_id uuid REFERENCES patients(id),
            protocol_id uuid REFERENCES protocols(id), current_day integer DEFAULT 1, is_active boolean DEFAULT true,
            completed_at timestamptz, start_date date DEFAULT '2026-11-01');
        CREATE TABLE transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            patient_id uuid REFERENCES patients(id), item_id text, item_name text,
            cost integer, transaction_type text, created_at timestamptz DEFAULT now(), metadata jsonb);
        CREATE TABLE health_metrics (patient_id uuid REFERENCES patients(id), date date, weight_kg numeric CHECK (weight_kg > 0));
        CREATE TYPE message_status AS ENUM ('pending','sent','error');
        CREATE TYPE message_source AS ENUM ('protocol','dynamic_reminder','manual');
        CREATE TABLE scheduled_messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), patient_id uuid REFERENCES patients(id),
            status message_status DEFAULT 'pending', error_info text, metadata jsonb DEFAULT '{}',
            source message_source DEFAULT 'dynamic_reminder', send_at timestamptz DEFAULT now(),
            patient_whatsapp_number text DEFAULT '${phone}', message_content text);
        CREATE TABLE messages(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), patient_id uuid REFERENCES patients(id),
            sender text, text text, metadata jsonb, created_at timestamptz DEFAULT now());
        CREATE FUNCTION app_request_is_privileged() RETURNS boolean LANGUAGE sql AS
            $$ SELECT current_user::text IN ('postgres', 'service_role') $$;
    `);
    for (const migration of migrations) await db.exec(migration);
    await db.exec('GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role; GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;');
}, 30000);

beforeEach(async () => {
    await db.exec(`RESET ROLE; DROP TRIGGER IF EXISTS reject_ledger ON transactions;
        DROP TRIGGER IF EXISTS reject_completion ON scheduled_messages;
        DROP TRIGGER IF EXISTS reject_completion ON protocol_completion_rewards;
        TRUNCATE patients, protocols CASCADE; TRUNCATE whatsapp_suppressions;`);
    await db.query('INSERT INTO patients(id,user_id,gamification,total_points) VALUES ($1,$2,$3,900)',
        [patientId, userId, JSON.stringify({ totalPoints: 900, badges: [], level: 3, streak: { streakFreezes: 0 } })]);
    await db.exec('SET ROLE service_role');
});
afterAll(async () => { await db?.close(); });

async function enrollment(day = 91) {
    await db.query("INSERT INTO protocols(id,name,duration_days) VALUES ($1,'Fundamentos',90)", [requestId]);
    await db.query('INSERT INTO patient_protocols(id,patient_id,protocol_id,current_day) VALUES ($1,$2,$3,$4)',
        [secondRequest, patientId, requestId, day]);
}
async function complete(nextDay: number | null = null) {
    return (await db.query<{ result: any }>('SELECT complete_patient_protocol($1,$2) AS result', [secondRequest, nextDay])).rows[0].result;
}
async function enqueueTip(day = '2026-11-09') {
    return (await db.query<{ result: any }>('SELECT enqueue_freemium_tip($1,$2,$3,0) AS result',
        [patientId, day, 'Synthetic test tip'])).rows[0].result;
}

describe('Protocol completion and durable tip outbox', () => {
    it('commits one completion, one bonus, one badge and one message', async () => {
        await enrollment();
        const results = await Promise.all([complete(), complete()]);
        expect(results.filter(r => r.completed)).toHaveLength(1);
        expect((await balance()).totalPoints).toBe(1200);
        expect((await balance()).badges).toEqual(['protocol_complete']);
        expect((await db.query('SELECT * FROM protocol_completion_rewards')).rows).toHaveLength(1);
        const messages = (await db.query<{ metadata: any }>('SELECT metadata FROM scheduled_messages')).rows;
        expect(messages).toHaveLength(1);
        expect(messages[0].metadata).toMatchObject({ patientProtocolId: secondRequest, protocolCompletion: true });
    });

    it.each(['protocol_completion_rewards', 'scheduled_messages'])('rolls everything back when %s cannot be inserted', async table => {
        await enrollment();
        await db.exec(`RESET ROLE;
            CREATE OR REPLACE FUNCTION reject_test_completion() RETURNS trigger LANGUAGE plpgsql AS
                $$ BEGIN RAISE EXCEPTION 'simulated completion failure'; END; $$;
            CREATE TRIGGER reject_completion BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_test_completion();
            SET ROLE service_role;`);
        await expect(complete()).rejects.toThrow('simulated completion failure');
        expect((await balance()).totalPoints).toBe(900);
        expect((await db.query('SELECT is_active,completed_at FROM patient_protocols')).rows).toEqual([{ is_active: true, completed_at: null }]);
        expect((await db.query('SELECT * FROM protocol_completion_rewards')).rows).toHaveLength(0);
    });

    it('does not restore a balance spent before completion', async () => {
        await enrollment();
        await buy();
        await complete();
        expect((await balance()).totalPoints).toBe(300);
        expect((await db.query('SELECT total_points FROM patients')).rows).toEqual([{ total_points: 300 }]);
    });

    it('recovers completion from the accepted last message after a worker crash', async () => {
        await enrollment(88);
        expect((await complete()).reason).toBe('not_due');
        await db.query("INSERT INTO scheduled_messages(patient_id,source,status,delivery_state,metadata) VALUES ($1,'protocol','sent','accepted',$2)",
            [patientId, { patientProtocolId: secondRequest, protocolDay: 90 }]);
        expect((await complete()).completed).toBe(true);
    });

    it('does not use a previous enrollment message to complete a new cycle', async () => {
        await enrollment(1);
        await db.query("INSERT INTO scheduled_messages(patient_id,source,status,delivery_state,send_at,metadata) VALUES ($1,'protocol','sent','accepted','2026-01-01',$2)",
            [patientId, { protocolId: requestId, protocolDay: 90 }]);
        expect((await complete()).reason).toBe('not_due');
    });

    it('waits for pending protocol messages instead of cancelling their active enrollment', async () => {
        await enrollment();
        await db.query("INSERT INTO scheduled_messages(patient_id,source,metadata) VALUES ($1,'protocol',$2)",
            [patientId, { patientProtocolId: secondRequest }]);
        expect((await complete()).reason).toBe('pending_messages');
        expect((await balance()).totalPoints).toBe(900);
    });

    it('does not retrospectively credit an already-completed legacy enrollment', async () => {
        await enrollment();
        await db.exec('UPDATE patient_protocols SET is_active=false,completed_at=now()');
        expect((await complete()).completed).toBe(false);
        expect((await balance()).totalPoints).toBe(900);
    });

    it('keeps the earned completion reward without sending after opt-out', async () => {
        await enrollment();
        await db.query('SELECT opt_out_whatsapp($1,$2)', [patientId, phone]);
        expect(await complete()).toMatchObject({ completed: true, queued: false });
        expect((await balance()).totalPoints).toBe(1200);
        expect((await db.query('SELECT * FROM scheduled_messages')).rows).toHaveLength(0);
    });

    it.each([0, 399, 1200, 3700, 7700, 14700, 24700])('keeps SQL levels consistent with the existing catalog at balance %i', async points => {
        await enrollment();
        await db.query('UPDATE patients SET gamification=$1', [{ totalPoints: points, badges: [] }]);
        await complete();
        expect((await balance()).level).toBe(calculateLevel(points + 300));
    });

    it('queues only one tip per patient/BRT day despite repeated workers', async () => {
        const results = await Promise.all([enqueueTip(), enqueueTip()]);
        expect(results.filter(r => r.queued)).toHaveLength(1);
        const rows = (await db.query<{ metadata: any; send_at: Date; expires_at: Date }>('SELECT metadata,send_at,expires_at FROM scheduled_messages')).rows;
        expect(rows).toHaveLength(1);
        expect(rows[0].metadata.localDate).toBe('2026-11-09');
        expect(new Date(rows[0].send_at).toISOString()).toBe('2026-11-09T11:00:00.000Z');
        expect(new Date(rows[0].expires_at).toISOString()).toBe('2026-11-10T03:00:00.000Z');
    });

    it('does not enqueue a replacement after timeout or missing chat history', async () => {
        await enqueueTip();
        await db.exec("UPDATE scheduled_messages SET status='error',delivery_state='unknown'");
        expect(await enqueueTip()).toMatchObject({ queued: false, reason: 'already_queued' });
    });

    it('respects legacy tips sent on the same BRT date', async () => {
        await db.query("INSERT INTO messages(patient_id,sender,metadata,created_at) VALUES ($1,'system',$2,'2026-11-10T02:30:00Z')",
            [patientId, { type: 'freemium_tip' }]);
        expect(await enqueueTip()).toMatchObject({ queued: false, reason: 'already_sent' });
    });

    it('checks opt-out and current plan again inside the transaction', async () => {
        await db.exec("UPDATE patients SET plan='premium'");
        expect((await enqueueTip()).queued).toBe(false);
        await db.exec("UPDATE patients SET plan='freemium'");
        await db.query('SELECT opt_out_whatsapp($1,$2)', [patientId, phone]);
        expect((await enqueueTip()).queued).toBe(false);
    });

    it('rejects non-scheduled weekdays', async () => {
        await expect(enqueueTip('2026-11-10')).rejects.toThrow('weekday');
    });

    it.each(['anon', 'authenticated'])('denies %s access to both privileged workflows', async role => {
        await db.exec(`RESET ROLE; SET ROLE ${role}`);
        await expect(complete()).rejects.toThrow('permission denied');
        await expect(enqueueTip()).rejects.toThrow('permission denied');
    });
});

async function buy(item = 'ebook_receitas', key = requestId) {
    const { rows } = await db.query<{ result: any }>('SELECT redeem_store_item($1,$2,$3) AS result', [userId, item, key]);
    return rows[0].result;
}
async function balance() {
    const { rows } = await db.query<{ gamification: any }>('SELECT gamification FROM patients WHERE id=$1', [patientId]);
    return rows[0].gamification;
}
async function reserve(purpose = 'proactive') {
    const { rows } = await db.query<{ result: any }>('SELECT reserve_whatsapp_dispatch($1,$2,$3,NULL) AS result', [patientId, phone, purpose]);
    return rows[0].result;
}

describe('Atomic store migration (real PostgreSQL engine)', () => {
    it('keeps the server catalog consistent with the UI', async () => {
        const { rows } = await db.query<{ id: string; cost: number; kind: string }>('SELECT id,cost,kind FROM store_catalog');
        expect(rows).toHaveLength(STORE_CATALOG.length);
        for (const item of STORE_CATALOG) expect(rows).toContainEqual({ id: item.id, cost: item.cost, kind: item.type });
    });

    it('debits and persists one redeemable voucher', async () => {
        const result = await buy();
        expect(result.success).toBe(true);
        expect(result.newBalance).toBe(0);
        expect(result.redeemCode).toMatch(/^[A-Z0-9]{8}$/);
        const { rows } = await db.query<{ redeem_code: string }>('SELECT redeem_code FROM transactions');
        expect(rows).toEqual([{ redeem_code: result.redeemCode }]);
    });

    it('replays the same request without a second debit or voucher', async () => {
        const first = await buy();
        expect(await buy()).toEqual(first);
        expect((await db.query('SELECT * FROM transactions')).rows).toHaveLength(1);
    });

    it('does not buy two items with a one-item balance', async () => {
        // PGlite serializes sessions; multi-connection contention is also required in staging.
        const results = await Promise.all([buy(), buy('ebook_receitas', secondRequest)]);
        expect(results.filter(result => result.success)).toHaveLength(1);
        expect((await balance()).totalPoints).toBe(0);
    });

    it('rolls back the balance and benefit when the ledger insert fails', async () => {
        await db.exec(`RESET ROLE;
            CREATE OR REPLACE FUNCTION reject_test_ledger() RETURNS trigger LANGUAGE plpgsql AS
                $$ BEGIN RAISE EXCEPTION 'simulated ledger failure'; END; $$;
            CREATE TRIGGER reject_ledger BEFORE INSERT ON transactions FOR EACH ROW EXECUTE FUNCTION reject_test_ledger();
            SET ROLE service_role;`);
        await expect(buy('streak_freeze')).rejects.toThrow('simulated ledger failure');
        expect((await balance()).totalPoints).toBe(900);
        expect((await balance()).streak.streakFreezes).toBe(0);
    });

    it('applies the purchased badge once and does not charge for it again', async () => {
        await db.query('UPDATE patients SET gamification=jsonb_set(gamification,\'{totalPoints}\',\'2400\') WHERE id=$1', [patientId]);
        expect((await buy('badge_bronze')).success).toBe(true);
        expect((await balance()).badges).toContain('badge_bronze');
        expect((await db.query('SELECT badges FROM patients')).rows).toEqual([{ badges: ['badge_bronze'] }]);
        expect((await buy('badge_bronze', secondRequest)).success).toBe(false);
        expect((await balance()).totalPoints).toBe(1200);
    });

    it('enforces the limit of two streak protections', async () => {
        await buy('streak_freeze');
        await buy('streak_freeze', secondRequest);
        const result = await buy('streak_freeze', '55555555-5555-4555-8555-555555555555');
        expect(result.success).toBe(false);
        expect((await balance()).streak.streakFreezes).toBe(2);
    });

    it('rejects reuse of a purchase key for a different item', async () => {
        await buy('streak_freeze');
        await expect(buy('ebook_receitas')).rejects.toThrow('different item');
    });

    it('rejects a stale gamification writer after a purchase', async () => {
        const old = await balance();
        await buy();
        const result = await db.query<{ committed: boolean }>('SELECT commit_patient_gamification($1,$2,$3) AS committed',
            [patientId, old, { ...old, totalPoints: 1000 }]);
        expect(result.rows[0].committed).toBe(false);
        expect((await balance()).totalPoints).toBe(0);
    });

    it('commits a one-time flag and reward together only once', async () => {
        const old = await balance();
        const updated = { ...old, totalPoints: 950, profileCompletionAwarded: true };
        const sql = 'SELECT commit_patient_gamification($1,$2,$3) AS committed';
        const first = await db.query<{ committed: boolean }>(sql, [patientId, old, updated]);
        const second = await db.query<{ committed: boolean }>(sql, [patientId, old, updated]);
        expect(first.rows[0].committed).toBe(true);
        expect(second.rows[0].committed).toBe(false);
        expect((await balance()).totalPoints).toBe(950);
    });

    it('records a weekly weight once together with its gamification snapshot', async () => {
        const old = await balance();
        const updated = { ...old, weeklyProtocolScores: { week1: { weightKg: 85 } } };
        const sql = 'SELECT commit_patient_gamification($1,$2,$3,true,85) AS committed';
        expect((await db.query<{ committed: boolean }>(sql, [patientId, old, updated])).rows[0].committed).toBe(true);
        expect((await db.query<{ committed: boolean }>(sql, [patientId, old, updated])).rows[0].committed).toBe(false);
        expect((await db.query('SELECT * FROM health_metrics')).rows).toHaveLength(1);
    });

    it('does not credit points or change the summary when weight validation fails', async () => {
        const old = await balance();
        await expect(db.query('SELECT commit_patient_gamification($1,$2,$3,true,999)',
            [patientId, old, { ...old, totalPoints: 1000 }])).rejects.toThrow('Invalid weekly weight');
        expect(await balance()).toEqual(old);
        expect((await db.query('SELECT * FROM health_metrics')).rows).toHaveLength(0);
    });

    it('blocks economic forgery even when a session has UPDATE permission', async () => {
        await db.exec('RESET ROLE; GRANT SELECT,UPDATE ON patients TO authenticated; SET ROLE authenticated');
        await expect(db.query('UPDATE patients SET total_points=999999 WHERE id=$1', [patientId])).rejects.toThrow('Economic state');
        await expect(db.query('UPDATE patients SET gamification=$1 WHERE id=$2', [{ totalPoints: 999999 }, patientId])).rejects.toThrow('Economic state');
    });

    it('does not accept a forged starting balance, level or badge on direct insertion', async () => {
        await db.exec('RESET ROLE; GRANT SELECT,INSERT ON patients TO authenticated; SET ROLE authenticated');
        await db.query("INSERT INTO patients(id,gamification,total_points,level,badges) VALUES ($1,$2,9999,'20',ARRAY['badge_bronze'])",
            [secondRequest, { totalPoints: 9999, level: 20, badges: ['badge_bronze'] }]);
        const { rows } = await db.query('SELECT total_points,level,badges,gamification FROM patients WHERE id=$1', [secondRequest]);
        expect(rows[0]).toMatchObject({ total_points: 0, level: '1', badges: [], gamification: { totalPoints: 0, badges: [] } });
    });

    it.each(['anon', 'authenticated'])('denies direct privileged RPC execution by %s', async role => {
        await db.exec(`RESET ROLE; SET ROLE ${role}`);
        await expect(buy()).rejects.toThrow('permission denied');
        await expect(reserve()).rejects.toThrow('permission denied');
        await expect(db.query('SELECT commit_patient_gamification($1,NULL,$2)', [patientId, {}])).rejects.toThrow('permission denied');
    });
});

describe('WhatsApp policy migration', () => {
    it('limits proactive reservations to four in a rolling seven-day window', async () => {
        for (let i = 0; i < 4; i++) expect((await reserve()).allowed).toBe(true);
        expect(await reserve()).toMatchObject({ allowed: false, reason: 'weekly_limit' });
        expect((await reserve('reply')).allowed).toBe(true);
        expect((await reserve('safety')).allowed).toBe(true);
    });

    it('releases budget after seven days, but not for uncertain sends', async () => {
        for (let i = 0; i < 4; i++) await reserve();
        await db.exec("UPDATE whatsapp_dispatches SET status='unknown'");
        expect((await reserve()).allowed).toBe(false);
        await db.exec("UPDATE whatsapp_dispatches SET created_at=now()-interval '8 days'");
        expect((await reserve()).allowed).toBe(true);
    });

    it('persists opt-out and cancels pending sends without disabling the clinical record', async () => {
        await db.query('INSERT INTO scheduled_messages(id,patient_id) VALUES ($1,$2)', [requestId, patientId]);
        await db.query('SELECT opt_out_whatsapp($1,$2)', [patientId, phone]);
        expect(await reserve()).toMatchObject({ allowed: false, reason: 'opt_out' });
        expect((await reserve('reply')).allowed).toBe(false);
        expect((await reserve('safety')).allowed).toBe(true);
        expect((await reserve('opt_out_confirmation')).allowed).toBe(true);
        expect((await db.query('SELECT status FROM patients')).rows).toEqual([{ status: 'active' }]);
        expect((await db.query('SELECT status,delivery_state FROM scheduled_messages')).rows)
            .toEqual([{ status: 'error', delivery_state: 'cancelled' }]);
    });

    it('does not create two provider reservations for the same scheduled message', async () => {
        await db.query('INSERT INTO scheduled_messages(id,patient_id) VALUES ($1,$2)', [requestId, patientId]);
        const sql = 'SELECT reserve_whatsapp_dispatch($1,$2,$3,$4) AS result';
        const args = [patientId, phone, 'proactive', requestId];
        const first = await db.query<{ result: any }>(sql, args);
        const second = await db.query<{ result: any }>(sql, args);
        expect(first.rows[0].result.allowed).toBe(true);
        expect(second.rows[0].result).toMatchObject({ allowed: false, reason: 'already_reserved' });
    });

    it('is safe to apply both migrations a second time', async () => {
        await db.exec('RESET ROLE');
        for (const migration of migrations) await db.exec(migration);
        expect((await db.query('SELECT id FROM store_catalog')).rows).toHaveLength(STORE_CATALOG.length);
    });
});
