import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../helpers/supabase-mock-helper';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), client: vi.fn(), send: vi.fn() }));
vi.mock('@/lib/supabase-server', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: mocks.client }));
vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: mocks.send }));
vi.mock('@/lib/authz', () => ({ requireStaff: mocks.auth, requirePatientOwnerOrStaff: vi.fn(), authErrorMessage: () => 'Acesso negado' }));
import { addMessageAndSendWhatsapp, getManualWhatsappState, cancelManualWhatsappAttempt } from '@/ai/actions/messages';

const p = '10000000-0000-4000-8000-000000000001', a = '20000000-0000-4000-8000-000000000001';
const b = '20000000-0000-4000-8000-000000000002', historyId = '40000000-0000-4000-8000-000000000001';
const sid = 'SM' + 'a'.repeat(32), phone = 'whatsapp:+5511999990000';
const completed = { state: 'completed', attempt_id: a, provider_sid: sid, history_id: historyId, summary_state: 'saved', delivery_state: 'unconfirmed' };
const invoke = () => addMessageAndSendWhatsapp(p, 'whatsapp:+5521888888888', 'Mensagem sintetica', a);

describe('Durable manual send orchestration', () => {
    let db: ReturnType<typeof createMockSupabase>;
    beforeEach(() => {
        vi.clearAllMocks(); db = createMockSupabase();
        mocks.auth.mockResolvedValue({ userId: 'staff-session', role: 'admin' });
        mocks.client.mockReturnValue(db.mock); mocks.send.mockResolvedValue(sid);
        db.mock.rpc.mockImplementation(async (name: string) => ({ data: name === 'claim_manual_whatsapp_attempt'
            ? { status: 'claimed', attempt_id: a, recipient: phone } : completed, error: null }));
        db.mockFrom('manual_whatsapp_attempts', { data: null, error: null });
    });

    it('authorizes, claims, sends once to the reserved contact and reconciles the durable receipt', async () => {
        expect(await invoke()).toMatchObject({ success: true, attemptId: a, dispatchStatus: 'accepted', messageId: historyId });
        expect(mocks.auth.mock.invocationCallOrder[0]).toBeLessThan(mocks.client.mock.invocationCallOrder[0]);
        expect(db.mock.rpc).toHaveBeenNthCalledWith(1, 'claim_manual_whatsapp_attempt', {
            p_attempt_id: a, p_patient_id: p, p_actor_id: 'staff-session', p_body: 'Mensagem sintetica',
        });
        expect(mocks.send).toHaveBeenCalledExactlyOnceWith(phone, 'Mensagem sintetica', { purpose: 'reply', manualAttemptId: a });
        expect(db.mock.rpc).toHaveBeenNthCalledWith(2, 'reconcile_manual_whatsapp_attempt', expect.objectContaining({
            p_attempt_id: a, p_patient_id: p, p_actor_id: 'staff-session', p_preflight_failed: false,
        }));
        expect(db.mock.from).not.toHaveBeenCalled();
    });
    it('denies non-staff before creating a privileged client', async () => {
        mocks.auth.mockRejectedValue(new Error('PRIVATE_AUTH_ERROR'));
        expect(await invoke()).toMatchObject({ success: false, dispatchStatus: 'not_attempted', error: 'Acesso negado' });
        expect(mocks.client).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
    });
    it.each([null, undefined, {}, '', ' \n ', 'x'.repeat(2001), 'a\u0000b'])('rejects invalid message input before claiming', async text => {
        expect((await addMessageAndSendWhatsapp(p, '', text as string, a)).success).toBe(false);
        expect(db.mock.rpc).not.toHaveBeenCalled();
    });
    it.each([undefined, '', 'arbitrary-key'])('rejects a missing/invalid durable key, including the legacy call', async key => {
        expect((await addMessageAndSendWhatsapp(p, '', 'Teste', key)).dispatchStatus).toBe('not_attempted');
        expect(mocks.send).not.toHaveBeenCalled(); expect(db.mock.rpc).not.toHaveBeenCalled();
    });
    it('rejects invalid patient IDs and accepts bounded trimmed text', async () => {
        expect((await addMessageAndSendWhatsapp('bad-id', '', 'Teste', a)).success).toBe(false);
        expect((await addMessageAndSendWhatsapp(p, '', ' ' + 'a'.repeat(1998) + ' ', a)).success).toBe(true);
        expect(mocks.send.mock.calls[0][1]).toBe('a'.repeat(1998));
    });
    it.each(['invalid_contact','not_found','conflict'])('does not send after claim refusal %s', async status => {
        db.mock.rpc.mockResolvedValue({ data: { status }, error: null });
        expect((await invoke()).success).toBe(false); expect(mocks.send).not.toHaveBeenCalled();
    });
    it.each([null, {}, { status: 'claimed', attempt_id: b, recipient: phone },
        { status: 'claimed', attempt_id: a, recipient: '+14155552671' }])('does not trust malformed claim receipts', async data => {
        db.mock.rpc.mockResolvedValue({ data, error: null });
        expect((await invoke()).requiresReconciliation).toBe(true); expect(mocks.send).not.toHaveBeenCalled();
    });
    it('fails closed on missing migration or lost claim response, without fallback writes or raw errors', async () => {
        db.mock.rpc.mockRejectedValue(new Error('PRIVATE_DATABASE_ERROR'));
        const result = await invoke();
        expect(result).toMatchObject({ success: false, attemptId: a, requiresReconciliation: true });
        expect(JSON.stringify(result)).not.toContain('PRIVATE_DATABASE_ERROR'); expect(mocks.send).not.toHaveBeenCalled();
    });
    it('a replay or a new key matching an existing send only reconciles, never calls Twilio', async () => {
        db.mock.rpc.mockResolvedValueOnce({ data: { status: 'replay', attempt_id: a }, error: null });
        expect(await invoke()).toMatchObject({ success: true, reused: true, attemptId: a });
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it('blocks a different submission while another attempt remains unresolved', async () => {
        db.mock.rpc.mockResolvedValue({ data: { status: 'busy', attempt_id: b }, error: null });
        expect(await invoke()).toMatchObject({ dispatchStatus: 'not_attempted', attemptId: b, requiresReconciliation: true });
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it('recovers from an exception using durable provider evidence without retrying the send', async () => {
        mocks.send.mockRejectedValue(new Error('PRIVATE_PROVIDER_ERROR'));
        expect(await invoke()).toMatchObject({ success: true, dispatchStatus: 'accepted' });
        expect(mocks.send).toHaveBeenCalledTimes(1);
    });
    it('only null from sender signals a known preflight failure, fenced in SQL', async () => {
        mocks.send.mockResolvedValue(null);
        db.mock.rpc.mockResolvedValueOnce({ data: { status: 'claimed', attempt_id: a, recipient: phone }, error: null })
            .mockResolvedValueOnce({ data: { state: 'blocked', attempt_id: a }, error: null });
        expect((await invoke()).dispatchStatus).toBe('blocked');
        expect(db.mock.rpc).toHaveBeenLastCalledWith('reconcile_manual_whatsapp_attempt', expect.objectContaining({ p_preflight_failed: true }));
    });
    it.each(['reserved','unknown','blocked','rejected','accepted'])('maps durable state %s rather than an exception string', async state => {
        mocks.send.mockRejectedValue(new Error('PRIVATE_ERROR'));
        db.mock.rpc.mockResolvedValueOnce({ data: { status: 'claimed', attempt_id: a, recipient: phone }, error: null })
            .mockResolvedValueOnce({ data: { ...completed, state, history_id: null }, error: null });
        const result = await invoke();
        expect(result.success).toBe(false); expect(JSON.stringify(result)).not.toContain('PRIVATE_ERROR');
        expect(result.dispatchStatus).toBe(state === 'reserved' || state === 'unknown' ? 'unconfirmed' : state);
    });
    it('keeps local acceptance when reconciliation fails instead of reporting the send as rejected', async () => {
        db.mock.rpc.mockResolvedValueOnce({ data: { status: 'claimed', attempt_id: a, recipient: phone }, error: null })
            .mockRejectedValueOnce(new Error('PRIVATE_REPAIR_ERROR'));
        expect(await invoke()).toMatchObject({ dispatchStatus: 'accepted', providerSid: sid, historyStatus: 'unconfirmed', requiresReconciliation: true });
        expect(mocks.send).toHaveBeenCalledTimes(1);
    });
    it.each([null, {}, { ...completed, attempt_id: b }, { ...completed, provider_sid: '' },
        { ...completed, history_id: 'invalid-id' }, { ...completed, summary_state: 'unknown' }])('does not confirm malformed reconciliation data', async data => {
        db.mock.rpc.mockResolvedValueOnce({ data: { status: 'replay', attempt_id: a }, error: null })
            .mockResolvedValueOnce({ data, error: null });
        expect((await invoke()).success).toBe(false); expect(mocks.send).not.toHaveBeenCalled();
    });
    it('queries/repairs the latest pending attempt on reload with no provider call', async () => {
        db.mockFrom('manual_whatsapp_attempts', { data: { id: a }, error: null });
        expect(await getManualWhatsappState(p)).toMatchObject({ success: true, result: { success: true, attemptId: a } });
        expect(db.mock.from('manual_whatsapp_attempts').eq).toHaveBeenCalledWith('patient_id', p);
        expect(db.mock.from('manual_whatsapp_attempts').in).toHaveBeenCalledWith('state', ['reserved','unknown','accepted']);
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it('returns an empty known state only after both pending and latest reads succeed', async () => {
        expect(await getManualWhatsappState(p)).toEqual({ success: true, result: null });
        expect(db.mock.from('manual_whatsapp_attempts').maybeSingle).toHaveBeenCalledTimes(2);
        expect(db.mock.rpc).not.toHaveBeenCalled();
    });
    it('fails closed on status-query errors and does not return raw details', async () => {
        db.mockFrom('manual_whatsapp_attempts', { data: null, error: { message: 'PRIVATE_READ_ERROR' } });
        const result = await getManualWhatsappState(p);
        expect(result.success).toBe(false); expect(JSON.stringify(result)).not.toContain('PRIVATE_READ_ERROR');
    });
    it('requires staff and valid IDs for status/repair, just like dispatch', async () => {
        mocks.auth.mockRejectedValueOnce(new Error('Denied'));
        expect((await getManualWhatsappState(p)).success).toBe(false);
        expect(mocks.client).not.toHaveBeenCalled();
        expect((await getManualWhatsappState(p, 'bad-id')).success).toBe(false);
    });
    it('repairs an explicit ID without looking up a different attempt', async () => {
        expect(await getManualWhatsappState(p, a)).toMatchObject({ success: true, result: { attemptId: a } });
        expect(db.mock.from).not.toHaveBeenCalled();
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('shows a cancellation hint only for an exact reserved row without any dispatch evidence', async () => {
        db.mock.rpc.mockResolvedValue({ data: { state: 'reserved', attempt_id: a }, error: null });
        db.mockFrom('manual_whatsapp_attempts', { data: { id: a, patient_id: p, state: 'reserved', dispatch_id: null, provider_sid: null }, error: null });
        expect(await getManualWhatsappState(p,a)).toMatchObject({ success: true, result: { canCancel: true, requiresReconciliation: true } });
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it.each([{ dispatch_id: b }, { provider_sid: sid }, { state: 'unknown' }, { id: b }, { patient_id: b }, { dispatch_id: undefined }])(
        'does not offer cancellation for incompatible or incomplete evidence %j', async override => {
            db.mock.rpc.mockResolvedValue({ data: { state: 'reserved', attempt_id: a }, error: null });
            db.mockFrom('manual_whatsapp_attempts', { data: { id: a, patient_id: p, state: 'reserved', dispatch_id: null, provider_sid: null, ...override }, error: null });
            expect(await getManualWhatsappState(p,a)).toMatchObject({ success: true, result: { canCancel: false, requiresReconciliation: true } });
        });
    it('fails closed if reading cancellation eligibility fails', async () => {
        db.mock.rpc.mockResolvedValue({ data: { state: 'reserved', attempt_id: a }, error: null });
        db.mockFrom('manual_whatsapp_attempts', { data: null, error: { message: 'PRIVATE_READ_ERROR' } });
        expect(await getManualWhatsappState(p,a)).toMatchObject({ success: false });
    });
    it('replays a cancelled key without calling the sender', async () => {
        db.mock.rpc.mockResolvedValueOnce({ data: { status: 'replay', attempt_id: a }, error: null })
            .mockResolvedValueOnce({ data: { state: 'cancelled', attempt_id: a, provider_sid: null }, error: null });
        expect(await invoke()).toMatchObject({ dispatchStatus: 'cancelled', reused: true, requiresReconciliation: false });
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it.each(['cancelled','already_cancelled'])('accepts an audited %s receipt, using session actor and no provider call', async status => {
        db.mock.rpc.mockResolvedValue({ data: { status, attempt_id: a, audit_id: historyId, cancelled_at: '2026-11-22T10:00:00Z' }, error: null });
        expect(await cancelManualWhatsappAttempt(p,a)).toEqual({ success: true, status, attemptId: a });
        expect(db.mock.rpc).toHaveBeenCalledExactlyOnceWith('cancel_unstarted_manual_whatsapp_attempt', {
            p_attempt_id: a, p_patient_id: p, p_actor_id: 'staff-session',
        });
        expect(mocks.send).not.toHaveBeenCalled(); expect(db.mock.from).not.toHaveBeenCalled();
    });
    it('authorizes cancellation before creating a privileged client and validates IDs', async () => {
        mocks.auth.mockRejectedValueOnce(new Error('PRIVATE_AUTH_ERROR'));
        expect(await cancelManualWhatsappAttempt(p,a)).toEqual({ success: false, error: 'Acesso negado' });
        expect(mocks.client).not.toHaveBeenCalled();
        expect((await cancelManualWhatsappAttempt('bad',a)).success).toBe(false);
        expect((await cancelManualWhatsappAttempt(p,'bad')).success).toBe(false);
        expect(mocks.client).not.toHaveBeenCalled();
    });
    it.each([null, {}, { status: 'not_cancellable', attempt_id: a }, { status: 'not_found' },
        { status: 'cancelled', attempt_id: b, audit_id: historyId, cancelled_at: '2026-11-22T10:00:00Z' },
        { status: 'cancelled', attempt_id: a, audit_id: 'bad', cancelled_at: '2026-11-22T10:00:00Z' },
        { status: 'cancelled', attempt_id: a, audit_id: historyId, cancelled_at: 'bad' }])('does not confirm cancellation without a matching audited receipt %j', async data => {
        db.mock.rpc.mockResolvedValue({ data, error: null });
        expect((await cancelManualWhatsappAttempt(p,a)).success).toBe(false);
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it('keeps missing migration and lost cancellation responses unconfirmed, without raw error leakage or fallback', async () => {
        db.mock.rpc.mockResolvedValueOnce({ data: null, error: { message: 'PRIVATE_MIGRATION_ERROR' } })
            .mockRejectedValueOnce(new Error('PRIVATE_CONNECTION_ERROR'));
        for (let i = 0; i < 2; i++) {
            const result = await cancelManualWhatsappAttempt(p,a);
            expect(result.success).toBe(false); expect(JSON.stringify(result)).not.toContain('PRIVATE_');
        }
        expect(db.mock.from).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
    });
});
