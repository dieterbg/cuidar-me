import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedPostgres } from './lib/isolated-postgres.mjs';

assert.equal(process.argv.length,2,'This test accepts no remote database target');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const sql = await readFile(path.join(root,'supabase/checks/security-preflight.sql'),'utf8');
const migrations = JSON.parse(await readFile(path.join(root,'tests/fixtures/security-migrations.json'),'utf8'));
const signature = 'public.cancel_unstarted_manual_whatsapp_attempt(uuid,uuid,uuid)';
const p = '10000000-0000-4000-8000-000000000001';
const privateMarker = 'SYNTHETIC_PRIVATE_SENTINEL_9147';
const report = { tests: [], sqlSha256: createHash('sha256').update(sql).digest('hex'), migrations: [] };
let cluster, db, reference, failure;
const item = (snapshot,section,key,value) => snapshot[section].find(row => row[key]===value);
const rpc = snapshot => item(snapshot,'functions','signature',signature);
const manual = snapshot => item(snapshot,'tables','name','manual_whatsapp_attempts');
async function collect(session=db) {
    const rows = await session.query(sql);
    assert.equal(rows.length,1,'Expected one inventory, never an empty success');
    const snapshot = JSON.parse(rows[0]);
    assert.equal(snapshot.status,'inventory_only_not_release_approval');
    assert.equal(snapshot.read_only,true);
    assert.equal(snapshot.isolation,'repeatable read');
    assert(!JSON.stringify(snapshot).includes(privateMarker),'Private data or source literals leaked');
    return snapshot;
}
async function test(name, fn) {
    try { await fn(); report.tests.push({name,passed:true}); console.log(`PASS ${name}`); }
    catch(error) { report.tests.push({name,passed:false,error:error.message}); throw error; }
}
async function apply(file) { await db.query(await readFile(path.join(root,'supabase/migrations',file),'utf8')); }

try {
    cluster = await isolatedPostgres(root); db = cluster.admin; report.postgresVersion=cluster.version;
    await test('empty schema reports missing objects without claiming migrations are applied', async () => {
        const snapshot=await collect();
        assert(snapshot.functions.every(f=>!f.present)); assert(snapshot.tables.every(t=>!t.present));
        assert(snapshot.added_columns.every(c=>!c.present)); assert(snapshot.triggers.every(t=>!t.present));
        assert(snapshot.indexes.every(i=>!i.present));
    });
    await db.query(await readFile(path.join(root,'tests/fixtures/security-postgres-baseline.sql'),'utf8'));
    await apply('20260307_create_message_queue.sql');
    for(const file of migrations) {
        const text=await readFile(path.join(root,'supabase/migrations',file),'utf8');
        await db.query(text); report.migrations.push({file,sha256:createHash('sha256').update(text).digest('hex')});
    }
    await db.query(`INSERT INTO patients(id,whatsapp_number,last_message) VALUES ('${p}','${privateMarker}','${privateMarker}');
        INSERT INTO messages(patient_id,sender,text) VALUES ('${p}','patient','${privateMarker}');`);
    await test('migrated reference contains all scoped objects and service-only RPC permissions', async () => {
        reference=await collect();
        assert.equal(reference.functions.length,18); assert.equal(reference.tables.length,6);
        assert.equal(reference.added_columns.length,18); assert.equal(reference.indexes.length,10);
        assert.equal(reference.triggers.length,3);
        for(const f of reference.functions) {
            assert(f.present && !f.security_definer && f.fixed_search_path);
            assert.match(f.definition_sha256,/^[0-9a-f]{64}$/); assert.equal(f.execute.service_role,true);
            if(f.browser_execute_must_be_denied) {
                assert.equal(f.public_execute,false); assert.equal(f.execute.anon,false); assert.equal(f.execute.authenticated,false);
            }
        }
        assert(reference.tables.every(t=>t.present && t.rls));
        assert(reference.added_columns.every(c=>c.present));
        assert(reference.indexes.every(i=>i.present && i.valid && i.ready));
        assert(reference.triggers.every(t=>t.present && t.enabled==='O'));
        assert.deepEqual(reference.other_overloads,[]);
        await writeFile(path.join(cluster.directory,'preflight-reference.json'),JSON.stringify(reference,null,2)+'\n');
    });
    await test('inventory does not change data or leak session settings', async () => {
        const before=await db.value(`jsonb_build_object('patient',(SELECT to_jsonb(patients) FROM patients WHERE id='${p}'),
            'messages',(SELECT jsonb_agg(to_jsonb(messages)) FROM messages),'path',current_setting('search_path'))`);
        await collect();
        assert.deepEqual(await db.value(`jsonb_build_object('patient',(SELECT to_jsonb(patients) FROM patients WHERE id='${p}'),
            'messages',(SELECT jsonb_agg(to_jsonb(messages)) FROM messages),'path',current_setting('search_path'))`),before);
        assert.equal(await db.value("current_setting('transaction_read_only')"),'off');
    });
    await test('unprivileged observer can inspect metadata without reading application tables', async () => {
        const anon=await cluster.connect('anon','preflight-anon');
        try { assert.equal(rpc(await collect(anon)).execute.anon,false); } finally { await anon.close(); }
    });
    await test('PostgreSQL read-only transaction refuses attempted application writes', async () => {
        const worker=await cluster.connect('service_role','read-only-write-probe');
        try { await assert.rejects(worker.query(`BEGIN READ ONLY; UPDATE patients SET last_message='changed' WHERE id='${p}';`),/read.only/i); }
        finally { await worker.close(); }
        assert.equal(await db.value(`(SELECT last_message FROM patients WHERE id='${p}')`),privateMarker);
    });
    await test('direct anonymous execute grant is visible', async () => {
        await db.query(`GRANT EXECUTE ON FUNCTION ${signature} TO anon;`);
        assert.equal(rpc(await collect()).execute.anon,true);
        await db.query(`REVOKE EXECUTE ON FUNCTION ${signature} FROM anon;`);
    });
    await test('PUBLIC execute grant is visible through effective role privileges', async () => {
        await db.query(`GRANT EXECUTE ON FUNCTION ${signature} TO PUBLIC;`);
        const f=rpc(await collect()); assert.equal(f.public_execute,true); assert.equal(f.execute.authenticated,true);
        await db.query(`REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC;`);
    });
    await test('inherited permissions and reachable roles are not hidden by a direct ACL check', async () => {
        await db.query(`CREATE ROLE preflight_leak; GRANT EXECUTE ON FUNCTION ${signature} TO preflight_leak; GRANT preflight_leak TO anon;`);
        const snapshot=await collect(); assert.equal(rpc(snapshot).execute.anon,true);
        assert(item(snapshot,'roles','name','anon').reachable_roles.some(r=>r.name==='preflight_leak'));
        await db.query(`REVOKE preflight_leak FROM anon; REVOKE EXECUTE ON FUNCTION ${signature} FROM preflight_leak; DROP ROLE preflight_leak;`);
    });
    await test('column-level read grant is reported even without table SELECT', async () => {
        await db.query('GRANT SELECT(body) ON manual_whatsapp_attempts TO authenticated;');
        const access=manual(await collect()).privileges.authenticated;
        assert.equal(access.select,false); assert.equal(access.any_column_select,true);
        await db.query('REVOKE SELECT(body) ON manual_whatsapp_attempts FROM authenticated;');
    });
    await test('disabled RLS is reported', async () => {
        await db.query('ALTER TABLE manual_whatsapp_attempts DISABLE ROW LEVEL SECURITY;');
        assert.equal(manual(await collect()).rls,false);
        await db.query('ALTER TABLE manual_whatsapp_attempts ENABLE ROW LEVEL SECURITY;');
    });
    await test('policy metadata is captured without exporting predicate literals', async () => {
        await db.query(`CREATE POLICY preflight_policy ON manual_whatsapp_attempts FOR SELECT TO authenticated USING (body <> '${privateMarker}');`);
        const policy=manual(await collect()).policies[0];
        assert.equal(policy.name,'preflight_policy'); assert.deepEqual(policy.roles,['authenticated']);
        assert.match(policy.expression_sha256,/^[0-9a-f]{64}$/);
        await db.query('DROP POLICY preflight_policy ON manual_whatsapp_attempts;');
    });
    await test('disabled economic-state trigger is visible', async () => {
        await db.query('ALTER TABLE patients DISABLE TRIGGER app_protect_patient_economy;');
        assert.equal(item(await collect(),'triggers','name','app_protect_patient_economy').enabled,'D');
        await db.query('ALTER TABLE patients ENABLE TRIGGER app_protect_patient_economy;');
    });
    await test('missing uniqueness index and weakened replacement are both visible', async () => {
        await db.query('DROP INDEX transactions_purchase_request;');
        assert.equal(item(await collect(),'indexes','name','transactions_purchase_request').present,false);
        await db.query('CREATE INDEX transactions_purchase_request ON transactions(patient_id,request_id) WHERE request_id IS NOT NULL;');
        const index=item(await collect(),'indexes','name','transactions_purchase_request');
        assert.equal(index.unique,false);
        assert.notEqual(index.definition_sha256,item(reference,'indexes','name','transactions_purchase_request').definition_sha256);
        await db.query('DROP INDEX transactions_purchase_request;'); await apply(migrations[1]);
    });
    await test('removed cancellation column is missing rather than silently omitted', async () => {
        await db.query('ALTER TABLE manual_whatsapp_attempts DROP COLUMN cancellation_audit_id CASCADE;');
        assert.equal(item(await collect(),'added_columns','column','cancellation_audit_id').present,false);
        await apply(migrations.at(-1));
    });
    await test('changed and unvalidated constraints are visible without exporting source text', async () => {
        await db.query(`ALTER TABLE manual_whatsapp_attempts DROP CONSTRAINT manual_whatsapp_cancelled_check;
            ALTER TABLE manual_whatsapp_attempts ADD CONSTRAINT manual_whatsapp_cancelled_check CHECK (true) NOT VALID;`);
        const changed=manual(await collect()).constraints.find(c=>c.name==='manual_whatsapp_cancelled_check');
        const original=manual(reference).constraints.find(c=>c.name===changed.name);
        assert.equal(changed.validated,false); assert.notEqual(changed.definition_sha256,original.definition_sha256);
        await apply(migrations.at(-1));
    });
    await test('changed SECURITY DEFINER function is fingerprinted but never executed', async () => {
        await db.query(`CREATE OR REPLACE FUNCTION public.cancel_unstarted_manual_whatsapp_attempt(p_attempt_id uuid,p_patient_id uuid,p_actor_id uuid)
            RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ BEGIN RAISE EXCEPTION '${privateMarker}'; END $$;`);
        const changed=rpc(await collect()); assert.equal(changed.security_definer,true); assert.equal(changed.fixed_search_path,false);
        assert.notEqual(changed.definition_sha256,rpc(reference).definition_sha256);
        await apply(migrations.at(-1));
    });
    await test('unexpected overload is reported even if the expected signature is intact', async () => {
        await db.query(`CREATE FUNCTION public.cancel_unstarted_manual_whatsapp_attempt(text) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;`);
        const snapshot=await collect(); assert.equal(rpc(snapshot).present,true);
        assert.deepEqual(snapshot.other_overloads,['public.cancel_unstarted_manual_whatsapp_attempt(text)']);
        await db.query('DROP FUNCTION public.cancel_unstarted_manual_whatsapp_attempt(text);');
    });
    await test('missing expected function is reported explicitly', async () => {
        await db.query(`DROP FUNCTION ${signature};`);
        assert.equal(rpc(await collect()).present,false); await apply(migrations.at(-1));
    });
    await test('data repair and catalog seed contents stay explicitly unverified', async () => {
        const snapshot=await collect(); assert.equal(snapshot.data_rows_read,false); assert.equal(snapshot.migration_history_read,false);
        assert.deepEqual(snapshot.data_changes_unverified,['20261117090000_legacy_emergency_priority.sql','store_catalog_seed_values']);
    });
    await test('missing role is unknown rather than a false safe permission result', async () => {
        await db.query('DROP OWNED BY anon; DROP ROLE anon;');
        const snapshot=await collect(); assert.equal(item(snapshot,'roles','name','anon').present,false);
        assert.equal(rpc(snapshot).execute.anon,null); assert.equal(manual(snapshot).privileges.anon,null);
    });
} catch(error) { failure=error; report.error=error.message; }
finally {
    try { await cluster?.stop(); } catch(error) { failure ||= error; report.shutdownError=error.message; }
    report.clusterStopped=cluster?.stopped===true; report.success=!failure && report.clusterStopped;
    if(cluster) {
        const output=path.join(cluster.directory,'preflight-tests.json');
        await writeFile(output,JSON.stringify(report,null,2)+'\n'); console.log(`Report: ${output}`);
    }
}
if(failure) { console.error(failure); process.exitCode=1; }
else console.log(`${report.tests.length} preflight scenarios passed; temporary PostgreSQL stopped.`);
