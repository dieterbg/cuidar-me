import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedPostgres, literal as q, waitForBlock } from './lib/isolated-postgres.mjs';

assert.equal(process.argv.length, 2, 'This command accepts no database URLs or target arguments');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scope = randomUUID();
const migrations = JSON.parse(await readFile(path.join(root,'tests/fixtures/security-migrations.json'),'utf8'));
const p = '10000000-0000-4000-8000-000000000001', other = '10000000-0000-4000-8000-000000000002';
const a = '20000000-0000-4000-8000-000000000001', b = '20000000-0000-4000-8000-000000000002';
const staff = '30000000-0000-4000-8000-000000000001', secondStaff = '30000000-0000-4000-8000-000000000002';
const user = '40000000-0000-4000-8000-000000000001', protocol = '50000000-0000-4000-8000-000000000001';
const phone = 'whatsapp:+5511999990000';
const state = { totalPoints: 900, badges: [], level: 3, streak: { streakFreezes: 0 } };
const claim = (id = a) => `claim_manual_whatsapp_attempt(${q(id)},${q(p)},${q(staff)},'Synthetic manual message')`;
const reserve = (id = a) => `reserve_manual_whatsapp_dispatch(${q(id)},${q(phone)})`;
const cancel = (id = a, actor = staff, patient = p) => `cancel_unstarted_manual_whatsapp_attempt(${q(id)},${q(patient)},${q(actor)})`;
const reconcile = () => `reconcile_manual_whatsapp_attempt(${q(a)},${q(p)},${q(staff)},false)`;
const buy = (id = a) => `redeem_store_item(${q(user)},'ebook_receitas',${q(id)})`;
const resolveAlert = () => `resolve_attention_request(${q(p)},${q(a)},${q(staff)})`;
const report = { startedAt: new Date().toISOString(), scope: 'isolated-local-synthetic-schema', migrations: [], tests: [], waits: [] };
let cluster, observer, failure;

async function reset() {
    assert.equal(await observer.value('(SELECT id FROM test_scope)'), scope, 'Refusing fixture cleanup outside this test scope');
    await observer.query(`DROP TRIGGER IF EXISTS test_failure ON audit_logs;
        TRUNCATE patients,profiles,protocols,message_queue CASCADE; TRUNCATE audit_logs,whatsapp_suppressions;
        INSERT INTO profiles VALUES (${q(staff)},'admin'),(${q(secondStaff)},'assistente');
        INSERT INTO patients(id,user_id,whatsapp_number,gamification,total_points) VALUES
            (${q(p)},${q(user)},${q(phone)},${q(JSON.stringify(state))},900),
            (${q(other)},NULL,'whatsapp:+5521999990000','{"totalPoints":0}',0);`);
}
async function check(name, execute) {
    const start = Date.now();
    let first, second;
    try {
        await reset();
        first = await cluster.connect('service_role', 'first');
        second = await cluster.connect('service_role', 'second');
        assert.notEqual(first.pid, second.pid);
        const actor = await first.value("(SELECT jsonb_build_object('role',current_user,'superuser',rolsuper) FROM pg_roles WHERE rolname=current_user)");
        assert.deepEqual(actor, { role: 'service_role', superuser: false });
        await execute(first, second);
        report.tests.push({ name, passed: true, durationMs: Date.now() - start });
        console.log(`PASS ${name}`);
    } catch (error) {
        report.tests.push({ name, passed: false, error: error.message, durationMs: Date.now() - start });
        throw error;
    } finally {
        await first?.close(); await second?.close();
    }
}
async function race(first, second, firstExpression, secondExpression, commit = true) {
    await first.query('BEGIN;');
    const winner = await first.value(firstExpression);
    let settled = false;
    const pending = second.value(secondExpression);
    pending.then(() => { settled = true; }, () => { settled = true; });
    const wait = await waitForBlock(observer, first, second);
    assert.equal(settled, false, 'Contender must still be waiting for the first transaction');
    report.waits.push({ test: report.tests.length + 1, holder: first.pid, contender: second.pid, ...wait });
    await first.query(commit ? 'COMMIT;' : 'ROLLBACK;');
    return [winner, await pending];
}
const count = table => observer.value(`(SELECT count(*) FROM ${table})`);
const balance = () => observer.value(`(SELECT total_points FROM patients WHERE id=${q(p)})`);
async function enroll() {
    await observer.query(`INSERT INTO protocols VALUES (${q(protocol)},'Synthetic protocol',90);
        INSERT INTO patient_protocols(id,patient_id,protocol_id,current_day) VALUES (${q(a)},${q(p)},${q(protocol)},91);`);
}
async function alert(id = a) {
    await observer.query(`INSERT INTO attention_requests(id,patient_id) VALUES (${q(id)},${q(p)});`);
}
async function enqueue(id, recipient = phone) {
    await observer.query(`INSERT INTO message_queue(id,whatsapp_number,message_text,message_sid)
        VALUES (${q(id)},${q(recipient)},'Synthetic inbound',${q(id)});`);
}

try {
    cluster = await isolatedPostgres(root);
    observer = cluster.admin;
    report.postgresVersion = cluster.version;
    console.log(`Isolated PostgreSQL ${cluster.version}; no application credentials loaded.`);
    await observer.query(await readFile(path.join(root, 'tests/fixtures/security-postgres-baseline.sql'), 'utf8'));
    await observer.query(`INSERT INTO test_scope VALUES (${q(scope)});`);
    await observer.query(await readFile(path.join(root, 'supabase/migrations/20260307_create_message_queue.sql'), 'utf8'));
    for (const file of migrations) {
        const sql = await readFile(path.join(root, 'supabase/migrations', file), 'utf8');
        await observer.query(sql);
        report.migrations.push({ file, sha256: createHash('sha256').update(sql).digest('hex'), applied: true });
    }
    console.log('Applied all nine migrations to the synthetic predecessor schema.');

    await check('same manual key: one claim and one replay', async (x,y) => {
        const result = await race(x,y,claim(),claim());
        assert.deepEqual(result.map(r => r.status), ['claimed','replay']);
        assert.equal(await count('manual_whatsapp_attempts'), 1);
    });
    await check('different manual keys: pending attempt blocks the other tab', async (x,y) => {
        assert.deepEqual((await race(x,y,claim(),claim(b))).map(r => r.status), ['claimed','busy']);
        assert.equal(await count('manual_whatsapp_attempts'), 1);
    });
    await check('two manual workers: exactly one dispatch reservation', async (x,y) => {
        await x.value(claim());
        assert.deepEqual((await race(x,y,reserve(),reserve())).map(r => r.allowed), [true,false]);
        assert.equal(await count('whatsapp_dispatches'), 1);
    });
    await check('cancellation wins: delayed worker cannot dispatch', async (x,y) => {
        await x.value(claim());
        const [left,right] = await race(x,y,cancel(),reserve());
        assert.equal(left.status, 'cancelled'); assert.equal(right.allowed, false);
        assert.equal(await count('whatsapp_dispatches'), 0); assert.equal(await count('audit_logs'), 1);
        assert.equal((await y.value(claim())).status, 'replay');
    });
    await check('dispatch wins: cancellation is refused', async (x,y) => {
        await x.value(claim());
        const [left,right] = await race(x,y,reserve(),cancel());
        assert.equal(left.allowed, true); assert.equal(right.status, 'not_cancellable');
        assert.equal(await count('whatsapp_dispatches'), 1); assert.equal(await count('audit_logs'), 0);
        assert.equal((await y.value(claim(b))).status, 'busy');
    });
    await check('two cancellations preserve one actor, timestamp and audit', async (x,y) => {
        await x.value(claim());
        const [left,right] = await race(x,y,cancel(),cancel(a,secondStaff));
        assert.equal(left.status, 'cancelled'); assert.deepEqual(right, { ...left, status: 'already_cancelled' });
        assert.equal(await count('audit_logs'), 1);
        assert.equal(await observer.value(`(SELECT cancelled_by FROM manual_whatsapp_attempts WHERE id=${q(a)})`), staff);
    });
    await check('rolled-back cancellation does not falsely fence the legitimate sender', async (x,y) => {
        await x.value(claim());
        const [,right] = await race(x,y,cancel(),reserve(),false);
        assert.equal(right.allowed, true); assert.equal(await count('audit_logs'), 0);
        assert.equal(await observer.value(`(SELECT state FROM manual_whatsapp_attempts WHERE id=${q(a)})`), 'reserved');
    });
    await check('parallel reconciliation produces one history and audit', async (x,y) => {
        await x.value(claim()); const dispatch = await x.value(reserve());
        await observer.query(`UPDATE whatsapp_dispatches SET status='delivered',twilio_sid='SMsynthetic' WHERE id=${q(dispatch.reservationId)};`);
        const results = await race(x,y,reconcile(),reconcile());
        assert(results.every(result => result.state === 'completed'));
        assert.equal(await count('messages'), 1); assert.equal(await count('audit_logs'), 1);
        assert.equal(await count('whatsapp_dispatches'), 1);
    });
    await check('cancellation audit failure rolls back all changes', async x => {
        await x.value(claim());
        await observer.query(`CREATE OR REPLACE FUNCTION test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN RAISE EXCEPTION 'Synthetic audit failure'; END $$;
            CREATE TRIGGER test_failure BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION test_fail_audit();`);
        await assert.rejects(x.value(cancel()), /Synthetic audit failure/);
        assert.equal(await count('audit_logs'), 0);
        assert.equal(await observer.value(`(SELECT state FROM manual_whatsapp_attempts WHERE id=${q(a)})`), 'reserved');
    });
    await check('patient identity and revoked staff role are rechecked', async x => {
        await x.value(claim());
        assert.equal((await x.value(cancel(a,staff,other))).status, 'not_found');
        await observer.query(`UPDATE profiles SET role='paciente' WHERE id=${q(staff)};`);
        await assert.rejects(x.value(cancel()), /Authorized staff required/);
        assert.equal(await count('audit_logs'), 0);
    });
    for (const role of ['anon','authenticated']) {
        await check(`${role}: private table and RPC access denied`, async () => {
            const browser = await cluster.connect(role, 'browser');
            try { await assert.rejects(browser.value(cancel()), /permission denied/); } finally { await browser.close(); }
            const reader = await cluster.connect(role, 'browser-read');
            try { await assert.rejects(reader.value('(SELECT count(*) FROM manual_whatsapp_attempts)'), /permission denied/); }
            finally { await reader.close(); }
        });
    }
    await check('different purchases cannot spend a one-item balance twice', async (x,y) => {
        assert.deepEqual((await race(x,y,buy(),buy(b))).map(r => r.success), [true,false]);
        assert.equal(await balance(), 0); assert.equal(await count('transactions'), 1);
    });
    await check('same purchase key returns one voucher and debit', async (x,y) => {
        const [left,right] = await race(x,y,buy(),buy());
        assert.deepEqual(left, right); assert.equal(left.success, true);
        assert.equal(await balance(), 0); assert.equal(await count('transactions'), 1);
    });
    await check('stale gamification writer cannot overwrite a concurrent purchase', async (x,y) => {
        const cas = `commit_patient_gamification(${q(p)},${q(JSON.stringify(state))},${q(JSON.stringify({ ...state,totalPoints:950 }))})`;
        const [left,right] = await race(x,y,buy(),cas);
        assert.equal(left.success, true); assert.equal(right, false); assert.equal(await balance(), 0);
    });
    await check('parallel protocol completion credits one bonus and one outbox item', async (x,y) => {
        await enroll(); const complete = `complete_patient_protocol(${q(a)},NULL)`;
        assert.deepEqual((await race(x,y,complete,complete)).map(r => r.completed), [true,false]);
        assert.equal(await balance(), 1200); assert.equal(await count('protocol_completion_rewards'), 1);
        assert.equal(await count('scheduled_messages'), 1);
    });
    await check('completion and purchase preserve both the bonus and debit', async (x,y) => {
        await enroll();
        const [left,right] = await race(x,y,`complete_patient_protocol(${q(a)},NULL)`,buy(b));
        assert.equal(left.completed, true); assert.equal(right.success, true); assert.equal(await balance(), 300);
    });
    await check('two cron workers enqueue only one tip for the same BRT date', async (x,y) => {
        const tip = `enqueue_freemium_tip(${q(p)},'2026-11-23','Synthetic tip',0)`;
        assert.deepEqual((await race(x,y,tip,tip)).map(r => r.queued), [true,false]);
        assert.equal(await count('scheduled_messages'), 1);
    });
    await check('parallel proactive reservations cannot exceed four in seven days', async (x,y) => {
        const proactive = `reserve_whatsapp_dispatch(${q(p)},${q(phone)},'proactive',NULL)`;
        for (let i=0; i<3; i++) assert.equal((await x.value(proactive)).allowed, true);
        const [left,right] = await race(x,y,proactive,proactive);
        assert.equal(left.allowed, true); assert.equal(right.reason, 'weekly_limit');
        assert.equal(await count('whatsapp_dispatches'), 4);
    });
    await check('a scheduled message obtains one provider reservation', async (x,y) => {
        await observer.query(`INSERT INTO scheduled_messages(id,patient_id) VALUES (${q(a)},${q(p)});`);
        const send = `reserve_whatsapp_dispatch(${q(p)},${q(phone)},'proactive',${q(a)})`;
        assert.deepEqual((await race(x,y,send,send)).map(r => r.allowed), [true,false]);
        assert.equal(await count('whatsapp_dispatches'), 1);
    });
    await check('committed opt-out blocks a waiting manual reservation', async (x,y) => {
        await x.value(claim());
        const optout = `(SELECT true FROM opt_out_whatsapp(${q(p)},${q(phone)}))`;
        const [,right] = await race(x,y,optout,reserve());
        assert.equal(right.reason, 'opt_out'); assert.equal(await count('whatsapp_dispatches'), 0);
    });
    await check('opt-out after reservation prevents later sends without erasing the first dispatch', async (x,y) => {
        await x.value(claim());
        const [left] = await race(x,y,reserve(),`(SELECT true FROM opt_out_whatsapp(${q(p)},${q(phone)}))`);
        assert.equal(left.allowed, true); assert.equal(await count('whatsapp_dispatches'), 1);
        assert.equal((await x.value(`reserve_whatsapp_dispatch(${q(p)},${q(phone)},'reply',NULL)`)).reason, 'opt_out');
    });
    await check('concurrent incoming workers cannot claim the same sender twice', async (x,y) => {
        await enqueue(a); await enqueue(b);
        const [left,right] = await race(x,y,'claim_incoming_message()','claim_incoming_message()');
        assert.equal(left.message.id, a); assert.equal(right.message, null);
        assert.equal(await observer.value("(SELECT count(*) FROM message_queue WHERE status='processing')"), 1);
    });
    await check('another incoming sender progresses while the first remains processing', async (x,y) => {
        await enqueue(a); await enqueue(b,'whatsapp:+5521999990000');
        const [left,right] = await race(x,y,'claim_incoming_message()','claim_incoming_message()');
        assert.equal(left.message.id, a); assert.equal(right.message.id, b);
        assert.notEqual(left.message.processing_token, right.message.processing_token);
    });
    await check('parallel alert resolution creates one audit and preserves its original actor', async (x,y) => {
        await alert();
        assert.deepEqual((await race(x,y,resolveAlert(),resolveAlert())).map(r => r.status), ['resolved','already_resolved']);
        assert.equal(await count('audit_logs'), 1);
        assert.equal(await observer.value(`(SELECT needs_attention FROM patients WHERE id=${q(p)})`), false);
    });
    // Data-modifying CTEs must be top-level; expose a fixture function solely for
    // synchronization tests, without modifying the application's actual RPCs.
    await observer.query(`CREATE FUNCTION test_insert_alert() RETURNS uuid LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO attention_requests(id,patient_id) VALUES (${q(b)},${q(p)}); RETURN ${q(b)}::uuid; END $$;`);
    await check('new alert arriving after resolution raises the patient flag again', async (x,y) => {
        await alert(); const [left,right] = await race(x,y,resolveAlert(),'test_insert_alert()');
        assert.equal(left.remaining_open, 0); assert.equal(right, b);
        assert.equal(await observer.value(`(SELECT needs_attention FROM patients WHERE id=${q(p)})`), true);
    });
    await check('new alert committed before resolution remains open', async (x,y) => {
        await alert(); const [,right] = await race(x,y,'test_insert_alert()',resolveAlert());
        assert.equal(right.remaining_open, 1);
        assert.equal(await observer.value(`(SELECT needs_attention FROM patients WHERE id=${q(p)})`), true);
    });
    await check('reapplying all nine migrations preserves a cancelled key and its audit', async x => {
        await x.value(claim()); const receipt = await x.value(cancel());
        for (const file of migrations) await observer.query(await readFile(path.join(root, 'supabase/migrations',file),'utf8'));
        assert.deepEqual(await x.value(cancel()), { ...receipt, status: 'already_cancelled' });
        assert.equal((await x.value(reserve())).allowed, false); assert.equal(await count('audit_logs'), 1);
    });
} catch (error) {
    failure = error;
    report.error = error.message;
} finally {
    try { await cluster?.stop(); } catch (error) { failure ||= error; report.shutdownError = error.message; }
    report.clusterStopped = cluster?.stopped === true;
    report.finishedAt = new Date().toISOString();
    report.success = !failure && report.clusterStopped;
    if (cluster) {
        const reportPath = path.join(cluster.directory,'report.json');
        await writeFile(reportPath, JSON.stringify(report,null,2) + '\n');
        console.log(`Report: ${reportPath}`);
    }
}
if (failure) { console.error(failure); process.exitCode = 1; }
else console.log(`${report.tests.length} scenarios passed; ${report.waits.length} lock waits observed; temporary PostgreSQL stopped.`);
