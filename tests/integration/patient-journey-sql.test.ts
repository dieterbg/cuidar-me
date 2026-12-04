// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

const patient = '40000000-0000-4000-8000-000000000001';
const assignee = '40000000-0000-4000-8000-000000000002';
const phone = 'whatsapp:+15550000000';
let db: PGlite;

beforeAll(async () => {
    db = new PGlite();
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
    await db.exec(readFileSync('tests/fixtures/security-postgres-baseline.sql', 'utf8'));
    await db.exec(readFileSync('supabase/migrations/20260307_create_message_queue.sql', 'utf8'));
    await db.exec(`ALTER TABLE patients ADD COLUMN whatsapp_consent_at timestamptz;
        ALTER TABLE scheduled_messages ADD COLUMN sent_at timestamptz;
        ALTER TABLE attention_requests ADD COLUMN trigger_message text, ALTER COLUMN id SET DEFAULT gen_random_uuid();
        CREATE TABLE onboarding_states (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), patient_id uuid UNIQUE REFERENCES patients(id),
          step text, plan text, data jsonb, completed_at timestamptz, updated_at timestamptz);
        GRANT SELECT, INSERT, UPDATE ON onboarding_states TO service_role;`);
    for (const migration of [
        '20261110090200_whatsapp_delivery_safety', '20261110100000_protocol_rewards_and_tip_outbox',
        '20261110110000_incoming_queue_lifecycle',
        '20261202183803_semente_whatsapp_cadence', '20261204185521_patient_journey_delivery_and_concierge',
        '20261204190734_prioritize_patient_alerts_and_bind_delivery',
    ]) await db.exec(readFileSync(`supabase/migrations/${migration}.sql`, 'utf8'));
}, 30000);

beforeEach(async () => {
    await db.exec('RESET ROLE; TRUNCATE patients, profiles, whatsapp_suppressions, message_queue CASCADE;');
    await db.query('INSERT INTO patients(id,whatsapp_number,whatsapp_consent_at) VALUES ($1,$2,now())', [patient, phone]);
    await db.query("INSERT INTO profiles(id,role) VALUES ($1,'equipe_saude')", [assignee]);
    await db.exec('SET ROLE service_role');
});

afterAll(async () => { await db?.close(); });

async function enqueue() {
    return (await db.query<{ data: { state: string; messageId?: string } }>('SELECT enqueue_patient_welcome($1,$2) AS data', [patient, 'Boas-vindas de teste'])).rows[0].data;
}

it('keeps a single welcome in the queue and preserves the acceptance or delivery status', async () => {
    const first = await enqueue();
    expect(first.state).toBe('pending');
    expect(await enqueue()).toEqual(first);
    await db.exec("UPDATE scheduled_messages SET delivery_state='accepted'");
    expect(await enqueue()).toEqual({ ...first, state: 'accepted' });
    await db.exec("UPDATE scheduled_messages SET delivery_state='delivered'");
    expect(await enqueue()).toEqual({ ...first, state: 'delivered' });
    const state = (await db.query<{ id: string }>('SELECT id FROM onboarding_states')).rows[0];
    expect((await db.query('SELECT finish_patient_welcome($1,$2,false) AS finished', [patient, state.id])).rows[0]).toEqual({ finished: true });
    expect(await enqueue()).toEqual({ state: 'completed' });
});

it('allows retry after confirmed failure and requires review after unknown acceptance', async () => {
    const first = await enqueue();
    await db.exec("UPDATE scheduled_messages SET delivery_state='failed'");
    const retry = await enqueue();
    expect(retry.state).toBe('pending');
    expect(retry.messageId).not.toBe(first.messageId);
    await db.exec("UPDATE scheduled_messages SET delivery_state='unknown'");
    expect(await enqueue()).toEqual({ state: 'review' });
});

it('does not resend legacy onboarding without a traceable attempt', async () => {
    await db.query("INSERT INTO onboarding_states(patient_id,step,plan) VALUES ($1,'welcome','freemium')", [patient]);
    expect(await enqueue()).toEqual({ state: 'review' });
    expect((await db.query('SELECT id FROM scheduled_messages')).rows).toHaveLength(0);
});

it('requires consent and an active patient at the outbound dispatch boundary', async () => {
    const reserve = async (purpose = 'proactive') => (await db.query('SELECT reserve_whatsapp_dispatch($1,$2,$3,NULL) AS result',
        [patient, phone, purpose])).rows[0];
    await db.exec('UPDATE patients SET whatsapp_consent_at=NULL');
    expect(await enqueue()).toEqual({ state: 'ineligible' });
    expect(await reserve()).toEqual({ result: { allowed: false, reason: 'consent_required' } });
    expect(await reserve('safety')).toMatchObject({ result: { allowed: true } });
    await db.exec("UPDATE patients SET whatsapp_consent_at=now(),status='inactive'");
    expect(await reserve()).toEqual({ result: { allowed: false, reason: 'inactive_patient' } });
    await db.exec("UPDATE patients SET status='active'");
    expect(await reserve()).toMatchObject({ result: { allowed: true } });
});

it('creates one assigned task per eligible Concierge patient per week with a Friday deadline', async () => {
    const schedule = (day: string) => db.query('SELECT schedule_concierge_checkins($1,$2) AS count', [assignee, day]);
    expect((await schedule('2026-12-01')).rows).toEqual([{ count: 0 }]);
    await db.exec("UPDATE patients SET plan='vip'");
    expect((await schedule('2026-12-01')).rows).toEqual([{ count: 1 }]);
    expect((await schedule('2026-12-03')).rows).toEqual([{ count: 0 }]);
    expect((await db.query('SELECT concierge_assignee, concierge_due_at::text, priority FROM attention_requests')).rows)
        .toEqual([{ concierge_assignee: assignee, concierge_due_at: '2026-12-04 20:00:00+00', priority: 1 }]);
    await db.query('SELECT opt_out_whatsapp($1,$2)', [patient, phone]);
    expect((await schedule('2026-12-08')).rows).toEqual([{ count: 0 }]);
});

it('claims pending urgent messages ahead of older routine work without overlapping a sender', async () => {
    await db.query(`INSERT INTO message_queue (whatsapp_number, message_text, message_sid, priority_hint, created_at)
        VALUES ($1, 'normal', 'normal', 0, now() - interval '3 minutes'),
               ($1, 'urgent', 'urgent', 2, now()),
               ($1, 'stop', 'stop', 1, now() - interval '1 minute'),
               ('whatsapp:+15550000001', 'other', 'other', 0, now() - interval '2 minutes')`, [phone]);
    const claim = async () => (await db.query<{ data: { message: { id: string; message_sid: string; processing_token: string } | null } }>(
        'SELECT claim_incoming_message() AS data')).rows[0].data.message;
    const urgent = await claim();
    expect(urgent?.message_sid).toBe('urgent');
    expect((await claim())?.message_sid).toBe('other');
    expect(await claim()).toBeNull();
    await db.query('SELECT finish_incoming_message($1, $2, true, NULL)', [urgent!.id, urgent!.processing_token]);
    expect((await claim())?.message_sid).toBe('stop');
});

it('registers an urgent alert and the patient flag once per inbound provider message', async () => {
    const register = () => db.query<{ id: string }>('SELECT register_whatsapp_emergency($1,$2,$3) AS id',
        [patient, 'SM-urgent-synthetic', 'Urgência simulada']);
    const first = await register();
    expect(first.rows[0].id).toBeTruthy();
    expect((await register()).rows).toEqual(first.rows);
    expect((await db.query('SELECT priority, is_resolved FROM attention_requests')).rows).toEqual([{ priority: 3, is_resolved: false }]);
    expect((await db.query('SELECT needs_attention FROM patients')).rows).toEqual([{ needs_attention: true }]);
});

it('keeps delayed callbacks bound to their own attempt and retains delivery through later failures', async () => {
    const queued = await enqueue();
    const reserve = async () => (await db.query<{ data: { reservationId: string } }>(
        "SELECT reserve_whatsapp_dispatch($1,$2,'proactive',$3) AS data", [patient, phone, queued.messageId])).rows[0].data.reservationId;
    const callback = async (attempt: string, sid: string, state: string) => (await db.query<{ data: { outcome: string } }>(
        'SELECT apply_whatsapp_delivery($1,$2,$3,63016) AS data', [attempt, sid, state])).rows[0].data.outcome;
    const status = async () => (await db.query('SELECT delivery_state, active_dispatch_id, twilio_sid FROM scheduled_messages')).rows[0];

    const oldAttempt = await reserve();
    expect(await callback(oldAttempt, 'SM-old', 'failed')).toBe('matched');
    const currentAttempt = await reserve();
    expect(currentAttempt).toBeTruthy();
    expect(currentAttempt).not.toBe(oldAttempt);
    await db.exec("UPDATE scheduled_messages SET status='pending',delivery_state='processing'");
    expect(await callback(oldAttempt, 'SM-old', 'delivered')).toBe('matched');
    expect(await status()).toMatchObject({ delivery_state: 'processing', active_dispatch_id: currentAttempt });

    expect(await callback(currentAttempt, 'SM-current', 'delivered')).toBe('matched');
    expect(await callback(currentAttempt, 'SM-current', 'failed')).toBe('matched');
    expect(await callback(currentAttempt, 'SM-current', 'accepted')).toBe('matched');
    expect(await callback(currentAttempt, 'SM-wrong', 'accepted')).toBe('mismatch');
    expect(await status()).toEqual({ delivery_state: 'delivered', active_dispatch_id: currentAttempt, twilio_sid: 'SM-current' });
});
