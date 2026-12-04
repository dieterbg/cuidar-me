import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';

export const literal = value => "'" + String(value).replaceAll("'", "''") + "'";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// This harness never accepts a connection URL or reads application .env files.
// Explicit local addresses and a fresh cluster prevent production test writes.
export async function isolatedPostgres(workspace) {
    const root = await realpath(workspace);
    const scratch = path.join(root, '.tmp');
    await mkdir(scratch, { recursive: true });
    const actualScratch = await realpath(scratch);
    const relative = path.relative(root, actualScratch);
    assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Scratch must be inside this workspace');
    const directory = await mkdtemp(path.join(actualScratch, 'security-postgres-'));
    const dataDirectory = path.join(directory, 'data');
    const passwordFile = path.join(directory, 'init-password');
    const password = randomBytes(32).toString('hex');
    const executable = name => path.join(process.env.CUIDARME_PG_BIN || '', name + (process.platform === 'win32' ? '.exe' : ''));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG)$/i.test(name)));
    Object.assign(env, { PGPASSWORD: password, PGCONNECT_TIMEOUT: '10', PGCLIENTENCODING: 'UTF8' });
    const redact = text => text.replaceAll(password, '[local password]');
    async function run(name, args, allowed = [0]) {
        return new Promise((resolve, reject) => {
            const child = spawn(executable(name), args, { env, windowsHide: true, stdio: ['ignore','pipe','pipe'] });
            let output = '';
            const timer = setTimeout(() => child.kill(), 90000);
            child.stdout.on('data', chunk => { output += chunk; });
            child.stderr.on('data', chunk => { output += chunk; });
            child.on('error', error => { clearTimeout(timer); reject(error); });
            // pg_ctl may leave inherited pipe handles in the Windows server.
            // Wait for the utility's exit, not for those unrelated handles.
            child.on('exit', code => {
                clearTimeout(timer);
                child.stdout.destroy(); child.stderr.destroy();
                if (allowed.includes(code)) resolve({ code, output: redact(output) });
                else reject(new Error(`${name} failed (${code}): ${redact(output)}`));
            });
        });
    }
    const port = await new Promise((resolve, reject) => {
        const probe = createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const selected = probe.address().port;
            probe.close(error => error ? reject(error) : resolve(selected));
        });
    });
    const sessions = new Set();
    let initializationAttempted = false;
    let stopping;
    let stopped = false;
    let interrupted = false;
    let startup;

    async function connect(user = 'service_role', name = 'worker') {
        assert(['postgres','service_role','anon','authenticated'].includes(user));
        const child = spawn(executable('psql'), ['-X','-q','-A','-t','-w','-v','ON_ERROR_STOP=1',
            '-h','127.0.0.1','-p',String(port),'-U',user,'-d','postgres'], {
            env: { ...env, PGAPPNAME: `cuidarme-test-${name}` }, windowsHide: true, stdio: ['pipe','pipe','pipe'],
        });
        let pending, buffered = '', errors = '', sequence = 0, closed = false;
        const exit = new Promise(resolve => child.once('close', code => { closed = true; resolve(code); }));
        child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-12000); });
        const failed = error => { if (pending) { pending.reject(error); pending = undefined; } };
        child.on('error', failed);
        child.stdin.on('error', failed);
        child.on('close', code => failed(new Error(`psql ${name} closed (${code}): ${redact(errors)}`)));
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
            buffered += chunk.toString('utf8');
            let index;
            while ((index = buffered.indexOf('\n')) !== -1) {
                const line = buffered.slice(0, index).replace(/\r$/, '');
                buffered = buffered.slice(index + 1);
                if (!pending) continue;
                if (line === pending.marker) {
                    const completed = pending; pending = undefined; completed.resolve(completed.lines);
                } else if (line) pending.lines.push(line);
            }
        });
        const session = {
            async query(sql) {
                assert(!closed && !pending, 'Session is closed or already executing');
                const marker = `__cuidarme_done_${++sequence}__`;
                return new Promise((resolve, reject) => {
                    pending = { resolve, reject, marker, lines: [] };
                    child.stdin.write(`${sql}\n\\echo ${marker}\n`);
                });
            },
            async value(expression) {
                const rows = await session.query(`SELECT to_jsonb((${expression}));`);
                assert.equal(rows.length, 1, 'Expected one JSON value');
                return JSON.parse(rows[0]);
            },
            async close() {
                if (closed) return;
                child.stdin.end();
                const timer = setTimeout(() => child.kill(), 3000);
                await exit; clearTimeout(timer); sessions.delete(session);
            },
            pid: null,
        };
        sessions.add(session);
        await session.query("SET statement_timeout='25s'; SET lock_timeout='15s'; SET idle_in_transaction_session_timeout='45s';");
        session.pid = await session.value('pg_backend_pid()');
        return session;
    }
    async function stop() {
        if (stopping) return stopping;
        stopping = (async () => {
            for (const session of sessions) await session.close();
            if (initializationAttempted) {
                const status = await run('pg_ctl', ['status','-D',dataDirectory], [0,3,4]);
                if (status.code === 0) await run('pg_ctl', ['stop','-D',dataDirectory,'-m','fast','-w','-t','30']);
                assert.notEqual((await run('pg_ctl', ['status','-D',dataDirectory], [0,3,4])).code, 0, 'Test cluster is still running');
            }
            stopped = true;
            process.removeListener('SIGINT', onInterrupt);
            process.removeListener('SIGTERM', onInterrupt);
        })();
        return stopping;
    }
    async function onInterrupt() {
        interrupted = true;
        try {
            // If pg_ctl is starting, wait for it before deciding whether the
            // owned cluster needs stopping. Do not race shutdown with startup.
            await startup?.catch(() => {});
            await stop();
            process.exit(130);
        } catch { process.exit(1); }
    }
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onInterrupt);
    try {
        await run('initdb', ['--version']);
        await writeFile(passwordFile, password + '\n', { mode: 0o600, flag: 'wx' });
        initializationAttempted = true;
        await run('initdb', ['-D',dataDirectory,'-U','postgres','--auth=scram-sha-256',`--pwfile=${passwordFile}`,
            '--encoding=UTF8','--no-locale']);
        await unlink(passwordFile);
        assert(!interrupted, 'Test interrupted before server startup');
        startup = run('pg_ctl', ['start','-D',dataDirectory,'-l',path.join(directory, 'postgres.log'),'-w','-t','30',
            '-o',`-h 127.0.0.1 -p ${port} -c shared_buffers=16MB -c max_connections=16`]);
        await startup;
        assert(!interrupted, 'Test interrupted during server startup');
        const admin = await connect('postgres', 'observer');
        const identity = await admin.value("jsonb_build_object('directory',current_setting('data_directory'),'host',current_setting('listen_addresses'), 'version',current_setting('server_version'))");
        assert.equal(await realpath(identity.directory), await realpath(dataDirectory));
        assert.equal(identity.host, '127.0.0.1');
        for (const role of ['anon','authenticated','service_role']) {
            await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER ${role === 'service_role' ? 'BYPASSRLS' : 'NOBYPASSRLS'} PASSWORD ${literal(password)};`);
        }
        return { admin, connect, stop, directory, version: identity.version, get stopped() { return stopped; } };
    } catch (error) {
        await unlink(passwordFile).catch(() => {});
        await stop();
        throw error;
    }
}

// Observe an actual PostgreSQL lock wait before releasing the first transaction.
// Sleep alone cannot establish that both transactions overlapped.
export async function waitForBlock(observer, holder, contender) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        const state = await observer.value(`(SELECT jsonb_build_object('wait',wait_event_type,'blockers',pg_blocking_pids(pid))
            FROM pg_stat_activity WHERE pid=${Number(contender.pid)})`);
        if (state?.wait === 'Lock' && state.blockers.includes(holder.pid)) return state;
        await delay(25);
    }
    throw new Error('No real concurrent lock wait was observed');
}
