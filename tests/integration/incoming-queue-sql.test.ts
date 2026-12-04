// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let db: PGlite;
const migration = readFileSync(resolve('supabase/migrations/20261110110000_incoming_queue_lifecycle.sql'), 'utf8');
const id1 = '11111111-1111-4111-8111-111111111111';
const id2 = '22222222-2222-4222-8222-222222222222';
const id3 = '33333333-3333-4333-8333-333333333333';
const phone = 'whatsapp:+5511999999999';

beforeAll(async () => {
    db = new PGlite();
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
    await db.exec(readFileSync(resolve('supabase/migrations/20260307_create_message_queue.sql'), 'utf8'));
    // Deliberately permissive legacy grants/policy: the new migration must still deny mutations.
    await db.exec(`GRANT ALL ON message_queue TO anon, authenticated;
        CREATE POLICY legacy_staff_policy ON message_queue FOR ALL TO authenticated USING (true);`);
    await db.exec(migration);
    await db.exec('GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role');
}, 30000);
beforeEach(async () => {
    await db.exec('RESET ROLE; DROP TRIGGER IF EXISTS reject_finish ON message_queue; TRUNCATE message_queue; SET ROLE service_role;');
});
afterAll(async () => { await db?.close(); });

async function enqueue(id = id1, sender = phone, ageMinutes = 0) {
    await db.query(`INSERT INTO message_queue(id,whatsapp_number,message_text,message_sid,created_at)
        VALUES ($1::uuid,$2,'Synthetic test',($1::uuid)::text,clock_timestamp() - $3::integer * interval '1 minute')`, [id, sender, ageMinutes]);
}
async function claim() {
    return (await db.query<{ value: any }>('SELECT claim_incoming_message() AS value')).rows[0].value;
}
async function finish(message: any, success = true, failureCode: string | null = null) {
    return (await db.query<{ value: boolean }>('SELECT finish_incoming_message($1,$2,$3,$4) AS value',
        [message.id, message.processing_token, success, failureCode])).rows[0].value;
}
async function health() {
    return (await db.query<{ value: any }>('SELECT get_incoming_queue_health() AS value')).rows[0].value;
}

describe('Incoming queue lifecycle in PostgreSQL engine', () => {
    it('returns an empty, healthy queue without inventing a message', async () => {
        expect(await claim()).toEqual({ message: null, recovered: 0, review_required: 0 });
        expect(await health()).toEqual({ pending: 0, processing: 0, review_required: 0, overdue_pending: 0, stale_processing: 0 });
    });
    it('reserves once, records the attempt and allows only one successful finish', async () => {
        await enqueue();
        const first = await claim();
        expect(first.message).toMatchObject({ id: id1, message_text: 'Synthetic test' });
        expect(first.message.processing_token).toMatch(/^[0-9a-f-]{36}$/);
        expect((await claim()).message).toBeNull();
        expect(await finish(first.message)).toBe(true);
        expect(await finish(first.message)).toBe(false);
        expect((await db.query('SELECT status,attempt_count,processing_token,review_required,processed_at IS NOT NULL AS finished FROM message_queue')).rows)
            .toEqual([{ status: 'completed', attempt_count: 1, processing_token: null, review_required: false, finished: true }]);
        expect((await claim()).message).toBeNull();
    });
    it('rejects the wrong execution token without changing the current claim', async () => {
        await enqueue();
        const first = await claim();
        expect(await finish({ ...first.message, processing_token: id3 })).toBe(false);
        expect((await health()).processing).toBe(1);
        expect(await finish(first.message)).toBe(true);
    });
    it('serializes a sender while allowing another sender to progress', async () => {
        await enqueue(id1, phone, 3);
        await enqueue(id2, phone, 2);
        await enqueue(id3, 'whatsapp:+5521999999999', 1);
        const first = await claim();
        expect(first.message.id).toBe(id1);
        expect((await claim()).message.id).toBe(id3);
        expect((await claim()).message).toBeNull();
        await finish(first.message);
        expect((await claim()).message.id).toBe(id2);
    });
    it('does not claim the same row in repeated concurrent promises (single PGlite connection)', async () => {
        await enqueue();
        const results = await Promise.all([claim(), claim()]);
        expect(results.filter(result => result.message !== null)).toHaveLength(1);
    });
    it.each(['handler_failed', 'handler_exception'])('quarantines %s without replay', async code => {
        await enqueue();
        const first = await claim();
        expect(await finish(first.message, false, code)).toBe(true);
        expect((await claim()).message).toBeNull();
        expect((await health()).review_required).toBe(1);
        expect((await db.query('SELECT status,failure_code,review_required FROM message_queue')).rows)
            .toEqual([{ status: 'error', failure_code: code, review_required: true }]);
    });
    it('recovers an expired lease to review, never back to pending', async () => {
        await enqueue();
        const first = await claim();
        await db.exec("UPDATE message_queue SET processing_started_at=clock_timestamp()-interval '11 minutes'");
        expect(await claim()).toEqual({ message: null, recovered: 1, review_required: 1 });
        expect(await finish(first.message)).toBe(false);
        expect(await claim()).toEqual({ message: null, recovered: 0, review_required: 1 });
    });
    it('rejects a late finish even before a sweeper observes expiration', async () => {
        await enqueue();
        const first = await claim();
        await db.exec("UPDATE message_queue SET processing_started_at=clock_timestamp()-interval '11 minutes'");
        expect(await finish(first.message)).toBe(false);
        expect((await health()).stale_processing).toBe(1);
    });
    it('preserves fresh processing work', async () => {
        await enqueue();
        const first = await claim();
        await db.exec("UPDATE message_queue SET processing_started_at=clock_timestamp()-interval '9 minutes'");
        expect((await claim()).recovered).toBe(0);
        expect(await finish(first.message)).toBe(true);
    });
    it('does not block future messages after quarantining an interrupted one', async () => {
        await enqueue(id1, phone, 12);
        await claim();
        await db.exec("UPDATE message_queue SET processing_started_at=clock_timestamp()-interval '11 minutes'");
        await enqueue(id2);
        const next = await claim();
        expect(next).toMatchObject({ recovered: 1, review_required: 1, message: { id: id2 } });
    });
    it('does not claim a pending row explicitly marked for review', async () => {
        await enqueue();
        await db.exec('UPDATE message_queue SET review_required=true');
        expect((await claim()).message).toBeNull();
    });
    it('leaves processing state intact if the final update fails', async () => {
        await enqueue();
        const first = await claim();
        await db.exec(`RESET ROLE;
            CREATE OR REPLACE FUNCTION reject_incoming_finish() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN IF NEW.status='completed' THEN RAISE EXCEPTION 'synthetic write failure'; END IF; RETURN NEW; END $$;
            CREATE TRIGGER reject_finish BEFORE UPDATE ON message_queue FOR EACH ROW EXECUTE FUNCTION reject_incoming_finish();
            SET ROLE service_role;`);
        await expect(finish(first.message)).rejects.toThrow('synthetic write failure');
        expect((await health()).processing).toBe(1);
        expect((await claim()).message).toBeNull();
    });
    it('reports overdue work without claiming it or leaking contents', async () => {
        await enqueue(id1, phone, 6);
        await enqueue(id2, 'whatsapp:+5521999999999');
        expect(await health()).toEqual({ pending: 2, processing: 0, review_required: 0, overdue_pending: 1, stale_processing: 0 });
        expect((await db.query('SELECT DISTINCT status FROM message_queue')).rows).toEqual([{ status: 'pending' }]);
    });
    it('preserves provider SID uniqueness', async () => {
        await enqueue();
        await expect(db.query("INSERT INTO message_queue(whatsapp_number,message_text,message_sid) VALUES ($1,'test',$2)", [phone, id1])).rejects.toThrow('unique');
    });
    it('rejects free-form errors at the completion boundary', async () => {
        await enqueue();
        const first = await claim();
        await expect(finish(first.message, false, 'sensitive arbitrary error')).rejects.toThrow('Invalid incoming queue outcome');
        expect((await health()).processing).toBe(1);
    });
    it('migrates interrupted legacy rows to review and keeps pending/completed rows', async () => {
        await enqueue(id1); await enqueue(id2); await enqueue(id3);
        await db.query("UPDATE message_queue SET status='processing' WHERE id=$1", [id1]);
        await db.query("UPDATE message_queue SET status='completed' WHERE id=$1", [id2]);
        await db.exec('RESET ROLE'); await db.exec(migration); await db.exec('SET ROLE service_role');
        expect((await db.query('SELECT id,status,failure_code,review_required FROM message_queue ORDER BY id')).rows).toEqual([
            { id: id1, status: 'error', failure_code: 'legacy_interrupted', review_required: true },
            { id: id2, status: 'completed', failure_code: null, review_required: false },
            { id: id3, status: 'pending', failure_code: null, review_required: false },
        ]);
    });
    it.each(['anon', 'authenticated'])('denies %s internal RPCs and direct queue writes despite legacy policies', async role => {
        await enqueue();
        await db.exec(`RESET ROLE; SET ROLE ${role}`);
        await expect(claim()).rejects.toThrow('permission denied');
        await expect(health()).rejects.toThrow('permission denied');
        await expect(finish({ id: id1, processing_token: id2 })).rejects.toThrow('permission denied');
        await expect(db.exec("UPDATE message_queue SET status='pending'")).rejects.toThrow('permission denied');
        await expect(db.exec('DELETE FROM message_queue')).rejects.toThrow('permission denied');
        await expect(db.exec("INSERT INTO message_queue(whatsapp_number,message_text) VALUES ('synthetic','test')")).rejects.toThrow('permission denied');
    });
});
