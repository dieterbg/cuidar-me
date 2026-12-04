import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../helpers/supabase-mock-helper';

const mocks = vi.hoisted(() => ({ client: vi.fn(), admin: vi.fn(), auth: vi.fn(), access: vi.fn() }));
vi.mock('@/lib/supabase-server', () => ({ createClient: mocks.client }));
vi.mock('@/lib/supabase-admin', () => ({ createAdminClient: mocks.admin }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: mocks.admin }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/authz', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/authz')>(),
    getAuthenticatedUserAndRole: mocks.auth, requirePatientOwnerOrStaff: mocks.access }));

import { getPatients, getPatientDetails } from '@/ai/actions/patients';
import { compareAttentionPatients } from '@/lib/attention-priority';
const row = (id: string, extra = {}) => ({ id, full_name: id, status: 'active', needs_attention: false,
    plan: 'freemium', priority: 1, ...extra });
const alert = (id: string, patientId: string, priority = 2, extra = {}) => ({
    id, patient_id: patientId, priority, reason: 'Revisar', trigger_message: 'Teste',
    ai_summary: 'Resumo interno', ai_suggested_reply: 'Revisar antes de responder', is_resolved: false,
    created_at: '2026-11-17T10:00:00Z', ...extra,
});

describe('Authorized patient list with real clinical request loading', () => {
    let db: ReturnType<typeof createMockSupabase>, sessionDb: ReturnType<typeof createMockSupabase>;
    beforeEach(() => {
        vi.clearAllMocks();
        db = createMockSupabase(); sessionDb = createMockSupabase();
        mocks.client.mockReturnValue(sessionDb.mock); mocks.admin.mockReturnValue(db.mock);
        mocks.auth.mockResolvedValue({ userId: 'u1', role: 'admin' });
        mocks.access.mockResolvedValue({ userId: 'u1', isStaff: true });
        db.mockFrom('patients', { data: [row('p1')], error: null, count: 1 });
        db.mockFrom('attention_requests', { data: [], error: null, count: 0 });
    });

    it('loads real open requests, including a patient whose cached flag is false', async () => {
        db.mockFrom('patients', { data: [row('vip', { plan: 'vip', priority: 3 }), row('p1')], error: null, count: 2 });
        db.mockFrom('attention_requests', { data: [alert('a1', 'vip', 1), alert('a2', 'p1', 3)], error: null, count: 2 });
        const patients = (await getPatients()).sort(compareAttentionPatients);
        expect(patients.map(p => p.id)).toEqual(['p1', 'vip']);
        expect(patients[0]).toMatchObject({ needsAttention: true, attentionRequest: { id: 'a2', priority: 3, aiSummary: 'Resumo interno' } });
        expect(patients[1].subscription.priority).toBe(3);
        expect(db.mock.from('attention_requests').eq).toHaveBeenCalledWith('is_resolved', false);
        expect(db.mock.from('attention_requests').in).toHaveBeenCalledWith('patient_id', ['vip', 'p1']);
    });

    it('selects highest priority and then oldest open request for each patient', async () => {
        db.mockFrom('attention_requests', { data: [alert('new-high', 'p1', 3),
            alert('old-low', 'p1', 1, { created_at: '2026-01-01T10:00:00Z' }),
            alert('old-high', 'p1', 3, { created_at: '2026-11-16T10:00:00Z' })], error: null, count: 3 });
        expect((await getPatients())[0].attentionRequest?.id).toBe('old-high');
    });

    it('normalizes exact legacy emergencies on read without mutating their stored row', async () => {
        const legacy = alert('legacy', 'p1', 1, { reason: 'Emerg\u00eancia Detectada',
            ai_summary: 'Sistema detectou emerg\u00eancia: teste', ai_suggested_reply: 'Entre em contato URGENTEMENTE.' });
        db.mockFrom('attention_requests', { data: [alert('medium', 'p1', 2), legacy], error: null, count: 2 });
        expect((await getPatients())[0].attentionRequest).toMatchObject({ id: 'legacy', priority: 3 });
        expect(legacy.priority).toBe(1);
        expect(db.mock.from('attention_requests').update).not.toHaveBeenCalled();
    });

    it('does not promote ordinary records based on symptom words', async () => {
        db.mockFrom('attention_requests', { data: [alert('a1', 'p1', 1, { reason: 'Dor ou emergencia mencionada' })], error: null, count: 1 });
        expect((await getPatients())[0].attentionRequest?.priority).toBe(1);
    });

    it('does not override a priority-2 legacy-shaped record outside the narrow repair rule', async () => {
        db.mockFrom('attention_requests', { data: [alert('reviewed', 'p1', 2, { reason: 'Emerg\u00eancia Detectada',
            ai_summary: 'Sistema detectou emerg\u00eancia: teste', ai_suggested_reply: 'Entre em contato URGENTEMENTE.' })], error: null, count: 1 });
        expect((await getPatients())[0].attentionRequest?.priority).toBe(2);
    });

    it('does not show resolved requests even if a backend returns one unexpectedly', async () => {
        db.mockFrom('attention_requests', { data: [alert('a1', 'p1', 3, { is_resolved: true })], error: null, count: 1 });
        expect((await getPatients())[0]).toMatchObject({ needsAttention: false, attentionRequest: null });
    });

    it('keeps a flagged patient without details visible for manual classification', async () => {
        db.mockFrom('patients', { data: [row('p1', { needs_attention: true, status: 'pending' })], error: null, count: 1 });
        expect((await getPatients())[0]).toMatchObject({ needsAttention: true, attentionRequest: null, status: 'pending' });
    });

    it.each(['paciente', 'pendente', null])('scopes non-staff role %s to its user and does not return internal summaries', async role => {
        mocks.auth.mockResolvedValueOnce({ userId: 'u1', role });
        sessionDb.mockFrom('patients', { data: [row('own')], error: null, count: 1 });
        expect((await getPatients())[0].attentionRequest).toBeNull();
        expect(sessionDb.mock.from('patients').eq).toHaveBeenCalledWith('user_id', 'u1');
        expect(mocks.admin).not.toHaveBeenCalled();
        expect(sessionDb.mock.from).not.toHaveBeenCalledWith('attention_requests');
    });

    it('rejects missing authentication before any data client', async () => {
        mocks.auth.mockRejectedValueOnce(new Error('Unauthorized'));
        await expect(getPatients()).rejects.toThrow('Unauthorized');
        expect(mocks.admin).not.toHaveBeenCalled(); expect(mocks.client).not.toHaveBeenCalled();
    });

    it('never returns requests for IDs outside the authorized patient list', async () => {
        db.mockFrom('attention_requests', { data: [alert('private', 'foreign', 3)], error: null, count: 1 });
        await expect(getPatients()).rejects.toThrow('fila completa');
    });

    it('fails explicitly and sanitizes a request query error instead of showing an empty queue', async () => {
        db.mockFrom('attention_requests', { data: null, error: { message: 'PRIVATE_DB_DATA' } });
        await expect(getPatients()).rejects.toThrow('Nao foi possivel carregar a fila completa. Tente novamente.');
    });

    it.each([null, 0, 4, '3'])('rejects unclassifiable database priorities: %s', async priority => {
        db.mockFrom('attention_requests', { data: [alert('a1', 'p1', 2, { priority })], error: null, count: 1 });
        await expect(getPatients()).rejects.toThrow('fila completa');
    });

    it('continues after a lower API row cap instead of silently truncating the list', async () => {
        const range = db.mock.from('patients').range;
        range.mockResolvedValueOnce({ data: [row('p1'), row('p2')], count: 3, error: null })
            .mockResolvedValueOnce({ data: [row('p3')], count: 3, error: null });
        expect(await getPatients()).toHaveLength(3);
        expect(range.mock.calls).toEqual([[0, 499], [2, 501]]);
    });

    it('reads all alert pages before choosing the most important request', async () => {
        db.mock.from('attention_requests').range.mockResolvedValueOnce({ data: [alert('low', 'p1', 1)], count: 2, error: null })
            .mockResolvedValueOnce({ data: [alert('high', 'p1', 3)], count: 2, error: null });
        expect((await getPatients())[0].attentionRequest?.id).toBe('high');
    });

    it.each([
        { data: [], error: null, count: 1 },
        { data: [row('p1')], error: null },
        { data: [row('p1')], error: null, count: 5001 },
        { data: [row('p1'), row('p1')], error: null, count: 2 },
    ])('fails closed for incomplete, excessive or duplicate patient reads: %j', async response => {
        db.mockFrom('patients', response);
        await expect(getPatients()).rejects.toThrow('fila completa');
    });

    it('fails if total count changes between pages rather than treating a mixed read as complete', async () => {
        db.mock.from('patients').range.mockResolvedValueOnce({ data: [row('p1')], count: 2, error: null })
            .mockResolvedValueOnce({ data: [row('p2')], count: 3, error: null });
        await expect(getPatients()).rejects.toThrow('fila completa');
    });

    it('bounds the complete open-request load', async () => {
        db.mockFrom('attention_requests', { data: [], error: null, count: 10001 });
        await expect(getPatients()).rejects.toThrow('fila completa');
    });

    it('batches authorized patient IDs instead of loading other clinic records', async () => {
        db.mockFrom('patients', { data: Array.from({ length: 101 }, (_, i) => row('p' + i)), error: null, count: 101 });
        expect(await getPatients()).toHaveLength(101);
        const calls = db.mock.from('attention_requests').in.mock.calls;
        expect(calls.map((call: any[]) => call[1].length)).toEqual([100, 1]);
    });

    it.each([true, false])('loads the same selected request in patient details only for staff=%s', async isStaff => {
        mocks.access.mockResolvedValueOnce({ userId: 'u1', isStaff });
        db.mockFrom('patients', { data: row('p1'), error: null });
        db.mockFrom('attention_requests', { data: [alert('a1', 'p1', 3)], count: 1, error: null });
        const result = await getPatientDetails('p1');
        expect(mocks.access).toHaveBeenCalledWith('p1');
        expect(result.patient?.attentionRequest?.id ?? null).toBe(isStaff ? 'a1' : null);
        if (!isStaff) expect(db.mock.from).not.toHaveBeenCalledWith('attention_requests');
    });
});
