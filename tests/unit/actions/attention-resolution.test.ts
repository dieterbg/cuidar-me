import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), client: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/supabase-server', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: mocks.client }));
vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: vi.fn() }));
vi.mock('@/lib/logger', () => ({ loggers: { admin: { audit: vi.fn() } } }));
vi.mock('@/lib/authz', () => ({ requireStaff: mocks.auth, requirePatientOwnerOrStaff: vi.fn(),
    authErrorMessage: () => 'Acesso negado' }));
import { resolvePatientAttention } from '@/ai/actions/messages';

const patientId = '10000000-0000-4000-8000-000000000001';
const requestId = '20000000-0000-4000-8000-000000000001';
const actorId = '30000000-0000-4000-8000-000000000001';
const success = { status: 'resolved', request_id: requestId, remaining_open: 1 };

describe('Selective attention resolution action', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.auth.mockResolvedValue({ userId: actorId, role: 'admin' });
        mocks.client.mockReturnValue({ rpc: mocks.rpc });
        mocks.rpc.mockResolvedValue({ data: success, error: null });
    });

    it('authorizes first and sends only the selected IDs and authenticated actor to one RPC', async () => {
        expect(await resolvePatientAttention(patientId, requestId)).toEqual({ success: true,
            requestId, status: 'resolved', remainingOpen: 1 });
        expect(mocks.auth.mock.invocationCallOrder[0]).toBeLessThan(mocks.client.mock.invocationCallOrder[0]);
        expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('resolve_attention_request', {
            p_patient_id: patientId, p_request_id: requestId, p_actor_id: actorId,
        });
    });

    it('denies non-staff before creating a privileged client', async () => {
        mocks.auth.mockRejectedValue(new Error('Denied'));
        expect((await resolvePatientAttention(patientId, requestId)).success).toBe(false);
        expect(mocks.client).not.toHaveBeenCalled();
    });

    it.each([undefined, null, '', 'patient-wide', {}, 'x'.repeat(1000)])('rejects missing or invalid request ID %s', async id => {
        expect((await resolvePatientAttention(patientId, id as string)).success).toBe(false);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });

    it('rejects a malformed patient ID', async () => {
        expect((await resolvePatientAttention('invalid', requestId)).success).toBe(false);
        expect(mocks.client).not.toHaveBeenCalled();
    });

    it('returns a distinct already-resolved state without inventing a new write', async () => {
        mocks.rpc.mockResolvedValue({ data: { ...success, status: 'already_resolved' }, error: null });
        expect(await resolvePatientAttention(patientId, requestId)).toMatchObject({ success: true, status: 'already_resolved' });
    });

    it('rejects a request not belonging to the patient', async () => {
        mocks.rpc.mockResolvedValue({ data: { status: 'not_found' }, error: null });
        expect(await resolvePatientAttention(patientId, requestId)).toMatchObject({ success: false, error: expect.stringContaining('nao encontrado') });
    });

    it.each([null, {}, { ...success, request_id: patientId }, { ...success, remaining_open: -1 },
        { ...success, remaining_open: '0' }, { ...success, remaining_open: 0.5 }, { ...success, status: 'ok' }])(
        'does not confirm an invalid RPC receipt', async data => {
            mocks.rpc.mockResolvedValue({ data, error: null });
            expect((await resolvePatientAttention(patientId, requestId)).success).toBe(false);
        });

    it('does not fall back to bulk writes or reveal errors when the migration is missing', async () => {
        mocks.rpc.mockResolvedValue({ data: success, error: { message: 'PRIVATE_DATABASE_INFO', code: 'PGRST202' } });
        const result = await resolvePatientAttention(patientId, requestId);
        expect(result.success).toBe(false);
        expect(JSON.stringify(result)).not.toContain('PRIVATE_DATABASE_INFO');
        expect(mocks.rpc).toHaveBeenCalledTimes(1);
    });

    it('handles a transport rejection without claiming resolution', async () => {
        mocks.rpc.mockRejectedValue(new Error('PRIVATE_NETWORK_INFO'));
        const result = await resolvePatientAttention(patientId, requestId);
        expect(result.success).toBe(false);
        expect(JSON.stringify(result)).not.toContain('PRIVATE_NETWORK_INFO');
    });
});
