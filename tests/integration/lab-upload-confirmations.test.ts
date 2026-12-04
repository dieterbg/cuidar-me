import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../helpers/supabase-mock-helper';

const mocks = vi.hoisted(() => ({ client: vi.fn(), authorize: vi.fn(), prompt: vi.fn(), send: vi.fn() }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: mocks.client }));
vi.mock('@/lib/authz', () => ({ requirePatientOwnerOrStaff: mocks.authorize, authErrorMessage: () => 'Acesso negado' }));
vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: mocks.send }));
vi.mock('@/ai/genkit', () => ({ ai: {
    defineFlow: (_config: unknown, handler: (input: unknown) => unknown) => handler,
    definePrompt: () => mocks.prompt,
} }));

// Actual action, flow, priority calculation and output validation; only external adapters are mocked.
import { processLabResultUpload } from '@/ai/actions/lab-results';
const storedNumber = 'whatsapp:+5511888888888';
const externalNumber = 'whatsapp:+5511999999999';
const alert = (type: 'critical' | 'warning' | 'info' = 'critical') => ({
    type, parameter: 'glucoseFasting', value: 100, referenceRange: 'Synthetic reference', message: 'PRIVATE_MODEL_TEXT',
});
const run = () => processLabResultUpload('p1', 'YWJj', externalNumber);

describe('Lab upload confirmations across real action and flow', () => {
    let db: ReturnType<typeof createMockSupabase>;
    beforeEach(() => {
        vi.clearAllMocks();
        db = createMockSupabase();
        mocks.client.mockReturnValue(db.mock);
        mocks.authorize.mockResolvedValue({ userId: 'synthetic-user', isStaff: false });
        mocks.prompt.mockResolvedValue({ output: { success: true, extractedData: { glucoseFasting: 90 }, alerts: [] } });
        mocks.send.mockResolvedValue('SM_synthetic');
        db.mockFrom('patients', { data: { id: 'p1', comorbidities: [], whatsapp_number: storedNumber }, error: null });
        db.mockFrom('lab_results', { data: { id: 'lab1' }, error: null });
        db.mockFrom('attention_requests', { data: [{ id: 'review1' }], error: null });
        db.mockFrom('messages', { data: { id: 'message1' }, error: null });
    });

    it('authorizes before privileged client creation or provider calls', async () => {
        mocks.authorize.mockRejectedValueOnce(new Error('Denied'));
        expect(await run()).toMatchObject({ success: false, recordStatus: 'not_attempted', requiresReconciliation: false });
        expect(mocks.client).not.toHaveBeenCalled();
        expect(mocks.prompt).not.toHaveBeenCalled();
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it.each([false, true])('never falls back to a supplied phone number, staff=%s', isStaff => {
        mocks.authorize.mockResolvedValueOnce({ isStaff });
        db.mockFrom('patients', { data: { id: 'p1', whatsapp_number: null }, error: null });
        return run().then(result => {
            expect(result.success).toBe(false);
            expect(mocks.prompt).not.toHaveBeenCalled();
            expect(mocks.send).not.toHaveBeenCalled();
        });
    });

    it.each(['freemium', 'premium', 'vip'])('uses the same non-diagnostic receipt for %s', plan => {
        db.mockFrom('patients', { data: { id: 'p1', plan, comorbidities: [], whatsapp_number: storedNumber }, error: null });
        return run().then(result => {
            expect(result).toMatchObject({ success: true, hasAlerts: false, labResultId: 'lab1', recordStatus: 'saved',
                reviewStatus: 'not_requested', notificationStatus: 'accepted', historyRecorded: true, requiresReconciliation: false });
            expect(mocks.send).toHaveBeenCalledExactlyOnceWith(storedNumber, expect.stringContaining('nao confirma se o exame esta normal'));
            expect(mocks.send.mock.calls[0][1]).not.toMatch(/notificada|2h|24h|upgrade|dentro da normalidade/i);
            expect(db.mock.from('attention_requests').insert).not.toHaveBeenCalled();
        });
    });

    it('only acknowledges review after alert rows and patient flag are confirmed', async () => {
        mocks.prompt.mockResolvedValueOnce({ output: { success: true, extractedData: { glucoseFasting: 100 }, alerts: [alert()] } });
        expect(await run()).toMatchObject({ success: true, reviewStatus: 'registered', hasAlerts: true });
        const rows = db.mock.from('attention_requests').insert.mock.calls[0][0];
        expect(rows).toEqual([expect.objectContaining({ patient_id: 'p1', related_lab_result_id: 'lab1', priority: 3 })]);
        expect(rows[0].ai_suggested_reply).toContain('Conferir o exame original');
        expect(rows[0].ai_suggested_reply).not.toMatch(/Analisei|PRIVATE_MODEL_TEXT/);
        expect(mocks.send.mock.calls[0][1]).toContain('solicitacao de revisao foi registrada');
        expect(mocks.send.mock.calls[0][1]).not.toContain('PRIVATE_MODEL_TEXT');
        expect(db.mock.from('patients').maybeSingle.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder[0]);
        expect(db.mock.from('lab_results').single.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder[0]);
    });

    it('inserts all alerts in one request and preserves existing DESC priority convention', async () => {
        mocks.prompt.mockResolvedValueOnce({ output: { success: true, extractedData: { glucoseFasting: 100 },
            alerts: [alert('critical'), alert('warning'), alert('info')] } });
        db.mockFrom('attention_requests', { data: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }], error: null });
        expect((await run()).success).toBe(true);
        const insert = db.mock.from('attention_requests').insert;
        expect(insert).toHaveBeenCalledOnce();
        expect(insert.mock.calls[0][0].map((row: { priority: number }) => row.priority)).toEqual([3, 2, 1]);
        expect(mocks.send).toHaveBeenCalledOnce();
    });

    it.each([
        { success: true, extractedData: {} },
        { success: true, extractedData: { laboratory: 'Only metadata' } },
        { success: true, extractedData: { glucoseFasting: '90' } },
        { success: true, extractedData: { glucoseFasting: null } },
        { success: false, error: 'PRIVATE_MODEL_ERROR' },
        { success: true, extractedData: { glucoseFasting: 90 }, alerts: new Array(33) },
    ])('does not record or acknowledge unusable model output %j', async output => {
        mocks.prompt.mockResolvedValueOnce({ output });
        const result = await run();
        expect(result).toMatchObject({ success: false, recordStatus: 'not_attempted' });
        expect(JSON.stringify(result)).not.toContain('PRIVATE_MODEL_ERROR');
        expect(db.mock.from('lab_results').insert).not.toHaveBeenCalled();
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it.each([
        { data: null, error: null },
        { data: { id: 'lab1' }, error: { message: 'PRIVATE_DB_DATA' } },
    ])('does not send a saved receipt without confirmed record %j', async response => {
        db.mockFrom('lab_results', response);
        const result = await run();
        expect(result).toMatchObject({ success: false, recordStatus: 'unconfirmed', requiresReconciliation: true, notificationStatus: 'not_attempted' });
        expect(JSON.stringify(result)).not.toContain('PRIVATE_DB_DATA');
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('reports ambiguity after a record write timeout without replay', async () => {
        db.mock.from('lab_results').single.mockRejectedValueOnce(new Error('PRIVATE_TIMEOUT'));
        const result = await run();
        expect(result).toMatchObject({ recordStatus: 'unconfirmed', requiresReconciliation: true });
        expect(JSON.stringify(result)).not.toContain('PRIVATE_TIMEOUT');
        expect(db.mock.from('lab_results').insert).toHaveBeenCalledOnce();
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it.each([
        { data: null, error: { message: 'PRIVATE_REVIEW_ERROR' } },
        { data: [], error: null },
        { data: [{}], error: null },
    ])('does not claim a registered task for unconfirmed alerts %j', async response => {
        mocks.prompt.mockResolvedValueOnce({ output: { success: true, extractedData: { glucoseFasting: 100 }, alerts: [alert()] } });
        db.mockFrom('attention_requests', response);
        const result = await run();
        expect(result).toMatchObject({ success: false, recordStatus: 'saved', labResultId: 'lab1', reviewStatus: 'unconfirmed',
            notificationStatus: 'accepted', historyRecorded: true, requiresReconciliation: true });
        expect(mocks.send.mock.calls[0][1]).toContain('Nao foi possivel confirmar');
        expect(mocks.send.mock.calls[0][1]).not.toContain('solicitacao de revisao foi registrada');
        expect(db.mock.from('patients').update).not.toHaveBeenCalled();
    });

    it.each([
        { data: null, error: null },
        { data: { id: 'other-patient' }, error: null },
        { data: { id: 'p1' }, error: { message: 'Flag failed' } },
    ])('requires patient flag confirmation as well as alert rows: %j', async response => {
        mocks.prompt.mockResolvedValueOnce({ output: { success: true, extractedData: { glucoseFasting: 100 }, alerts: [alert()] } });
        db.mock.from('patients').maybeSingle.mockResolvedValueOnce(response);
        expect(await run()).toMatchObject({ success: false, reviewStatus: 'unconfirmed', requiresReconciliation: true });
        expect(mocks.send.mock.calls[0][1]).toContain('Nao foi possivel confirmar');
        expect(db.mock.from('patients').eq).toHaveBeenCalledWith('id', 'p1');
    });

    it('rejects duplicate returned alert IDs as incomplete persistence confirmation', async () => {
        mocks.prompt.mockResolvedValueOnce({ output: { success: true, extractedData: { glucoseFasting: 100 }, alerts: [alert(), alert('info')] } });
        db.mockFrom('attention_requests', { data: [{ id: 'same-id' }, { id: 'same-id' }], error: null });
        expect(await run()).toMatchObject({ success: false, reviewStatus: 'unconfirmed', requiresReconciliation: true });
        expect(db.mock.from('patients').update).not.toHaveBeenCalled();
    });

    it('does not print malformed model success fields as clinical data', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        mocks.prompt.mockResolvedValueOnce({ output: { success: { private: 'PRIVATE_MODEL_DATA' } } });
        try {
            expect((await run()).success).toBe(false);
            expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_MODEL_DATA');
        } finally { log.mockRestore(); }
    });

    it.each([null, '', ' ', true])('does not record a sent history for invalid provider acceptance: %s', async sid => {
        mocks.send.mockResolvedValueOnce(sid);
        expect(await run()).toMatchObject({ success: false, recordStatus: 'saved', notificationStatus: 'unconfirmed',
            historyRecorded: false, requiresReconciliation: true });
        expect(db.mock.from('messages').insert).not.toHaveBeenCalled();
        expect(mocks.send).toHaveBeenCalledOnce();
    });

    it('does not replay after a provider timeout, or expose its exception', async () => {
        mocks.send.mockRejectedValueOnce(new Error('PRIVATE_PROVIDER_DATA'));
        const result = await run();
        expect(result).toMatchObject({ success: false, notificationStatus: 'unconfirmed', recordStatus: 'saved', requiresReconciliation: true });
        expect(JSON.stringify(result)).not.toContain('PRIVATE_PROVIDER_DATA');
        expect(mocks.send).toHaveBeenCalledOnce();
    });

    it.each([{ data: null, error: null }, { data: null, error: { message: 'History failed' } }])
        ('keeps provider acceptance when history is unconfirmed %j', async response => {
            db.mockFrom('messages', response);
            expect(await run()).toMatchObject({ success: false, labResultId: 'lab1', notificationStatus: 'accepted',
                historyRecorded: false, requiresReconciliation: true });
            expect(mocks.send).toHaveBeenCalledOnce();
            expect(db.mock.from('lab_results').insert).toHaveBeenCalledOnce();
        });
});
