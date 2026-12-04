// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const PATIENT = '10000000-0000-4000-8000-000000000001';
const USER = '10000000-0000-4000-8000-000000000002';
const PHONE = 'whatsapp:+5511999999999';
let db: PGlite;

beforeAll(async () => {
    db = new PGlite();
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
    await db.exec(readFileSync('tests/fixtures/security-postgres-baseline.sql', 'utf8'));
    await db.exec(`ALTER TABLE patients ADD COLUMN whatsapp_consent_at timestamptz;
        ALTER TABLE scheduled_messages ADD COLUMN sent_at timestamptz;`);
    for (const file of [
        '20261110090200_whatsapp_delivery_safety.sql',
        '20261110100000_protocol_rewards_and_tip_outbox.sql',
        '20261202183803_semente_whatsapp_cadence.sql',
    ]) {
        await db.exec(readFileSync(`supabase/migrations/${file}`, 'utf8'));
    }
}, 30000);

beforeEach(async () => {
    await db.exec('RESET ROLE; TRUNCATE patients, whatsapp_suppressions CASCADE;');
    await db.query('INSERT INTO patients(id,user_id,whatsapp_number,whatsapp_consent_at) VALUES ($1,$2,$3,now())',
        [PATIENT, USER, PHONE]);
    await db.exec('SET ROLE service_role');
});

afterAll(async () => { await db?.close(); });

async function preference(value: boolean | null) {
    return (await db.query('SELECT update_semente_whatsapp_preference($1, $2) AS result', [USER, value])).rows[0];
}

async function optIn() {
    expect(await preference(true)).toEqual({ result: { available: true, enabled: true } });
    await db.exec("UPDATE semente_whatsapp_preferences SET opted_in_at='2026-11-01T12:00Z', last_portal_visit_at='2026-11-01T12:00Z'");
}

async function enqueue(day: string, invite: string | null = 'Convite de teste') {
    return (await db.query('SELECT enqueue_semente_whatsapp($1, $2, $3) AS result', [day, 'Dica de teste', invite])).rows[0];
}

async function acceptTip() {
    await enqueue('2026-11-04');
    await db.exec("UPDATE scheduled_messages SET status='sent', delivery_state='accepted', sent_at=send_at + interval '1 minute'");
}

describe('Semente WhatsApp cadence on PostgreSQL', () => {
    it('requires optional consent and enqueues one day-four tip despite repeated runs', async () => {
        expect(await enqueue('2026-11-04')).toEqual({ result: { tips: 0, invites: 0 } });
        await optIn();
        expect(await enqueue('2026-11-03')).toEqual({ result: { tips: 0, invites: 0 } });
        expect(await enqueue('2026-11-04')).toEqual({ result: { tips: 1, invites: 0 } });
        expect(await enqueue('2026-11-04')).toEqual({ result: { tips: 0, invites: 0 } });
        expect((await db.query("SELECT to_char(send_at AT TIME ZONE 'America/Sao_Paulo','HH24:MI') AS time FROM scheduled_messages")).rows)
            .toEqual([{ time: '08:00' }]);
    });

    it.each(['reply', 'portal'])('queues a day-twelve invite after engagement by %s', async engagement => {
        await optIn();
        await acceptTip();
        expect(await enqueue('2026-11-12')).toEqual({ result: { tips: 0, invites: 0 } });
        if (engagement === 'reply') {
            await db.query("INSERT INTO messages(patient_id,sender,created_at) VALUES ($1,'patient','2026-11-05T12:00Z')", [PATIENT]);
        } else {
            await db.exec("UPDATE semente_whatsapp_preferences SET last_portal_visit_at='2026-11-05T12:00Z'");
        }
        expect(await enqueue('2026-11-12', null)).toEqual({ result: { tips: 0, invites: 0 } });
        expect(await enqueue('2026-11-12')).toEqual({ result: { tips: 0, invites: 1 } });
        expect(await enqueue('2026-11-12')).toEqual({ result: { tips: 0, invites: 0 } });
        await db.exec("UPDATE semente_whatsapp_preferences SET opted_in_at='2026-11-12T12:00Z'");
        expect(await enqueue('2026-11-15')).toEqual({ result: { tips: 0, invites: 0 } });
    });

    it('continues with one fresh tip next cycle and ignores engagement from the last one', async () => {
        await optIn();
        await acceptTip();
        await db.exec("UPDATE semente_whatsapp_preferences SET last_portal_visit_at='2026-11-05T12:00Z'");
        await enqueue('2026-11-12');
        expect(await enqueue('2026-12-04')).toEqual({ result: { tips: 1, invites: 0 } });
        await db.exec("UPDATE scheduled_messages SET status='sent', delivery_state='accepted' WHERE deduplication_key='semente:tip:2026-12-04'");
        expect(await enqueue('2026-12-12')).toEqual({ result: { tips: 0, invites: 0 } });
    });

    it('rechecks consent and plan at the provider reservation boundary', async () => {
        await optIn();
        await enqueue('2026-11-04');
        const row = (await db.query<{ id: string }>('SELECT id FROM scheduled_messages')).rows[0];
        const reserve = () => db.query("SELECT reserve_whatsapp_dispatch($1, $2, 'proactive', $3) AS result", [PATIENT, PHONE, row.id]);
        await db.exec("UPDATE patients SET plan='premium'");
        await expect(reserve()).rejects.toThrow('permission missing');
        await db.exec("UPDATE patients SET plan='freemium'");
        expect(await preference(false)).toEqual({ result: { available: true, enabled: false } });
        await expect(reserve()).rejects.toThrow('permission missing');
        expect((await db.query('SELECT * FROM whatsapp_dispatches')).rows).toHaveLength(0);
    });

    it('keeps the retired scheduler off and denies direct calls from client roles', async () => {
        expect((await db.query("SELECT enqueue_freemium_tip($1,'2026-11-09','old',0) AS result", [PATIENT])).rows[0])
            .toEqual({ result: { queued: false, reason: 'legacy_disabled' } });
        await db.exec('RESET ROLE; SET ROLE authenticated');
        await expect(preference(true)).rejects.toThrow('permission denied');
        await expect(enqueue('2026-11-04')).rejects.toThrow('permission denied');
    });
});
