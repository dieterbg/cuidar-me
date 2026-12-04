// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let db: PGlite;
const migration = readFileSync(resolve('supabase/migrations/20261117090000_legacy_emergency_priority.sql'), 'utf8');
beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE TABLE attention_requests(id text PRIMARY KEY, priority integer CHECK(priority BETWEEN 1 AND 3),
        is_resolved boolean, reason text, ai_summary text, ai_suggested_reply text);`);
    for (const [id, priority, resolved, reason, summary, reply] of [
        ['legacy', 1, false, 'Emerg\u00eancia Detectada', 'Sistema detectou emerg\u00eancia: teste', 'Entre em contato URGENTEMENTE.'],
        ['resolved', 1, true, 'Emerg\u00eancia Detectada', 'Sistema detectou emerg\u00eancia: teste', 'Entre em contato URGENTEMENTE.'],
        ['other', 1, false, 'Relato urgente', 'Revisar', 'Revisar'],
        ['partial', 1, false, 'Emerg\u00eancia Detectada', 'Outro resumo', 'Entre em contato URGENTEMENTE.'],
        ['already-high', 3, false, 'Emerg\u00eancia Detectada', 'Sistema detectou emerg\u00eancia: teste', 'Entre em contato URGENTEMENTE.'],
        ['reviewed-medium', 2, false, 'Emerg\u00eancia Detectada', 'Sistema detectou emerg\u00eancia: teste', 'Entre em contato URGENTEMENTE.'],
    ]) await db.query('INSERT INTO attention_requests VALUES ($1,$2,$3,$4,$5,$6)', [id, priority, resolved, reason, summary, reply]);
}, 30000);
afterAll(async () => { await db?.close(); });

describe('Narrow migration of legacy emergency priority', () => {
    it('repairs only unresolved priority-1 rows matching all legacy markers and is idempotent', async () => {
        const before = (await db.query<{ id: string; priority: number }>('SELECT * FROM attention_requests ORDER BY id')).rows;
        await db.exec(migration);
        const after = (await db.query('SELECT * FROM attention_requests ORDER BY id')).rows;
        expect(after).toEqual(before.map(row => row.id === 'legacy' ? { ...row, priority: 3 } : row));
        await db.exec(migration);
        expect((await db.query('SELECT * FROM attention_requests ORDER BY id')).rows).toEqual(after);
    });
});
