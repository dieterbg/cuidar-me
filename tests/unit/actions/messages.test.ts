import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockSupabase } from '../../helpers/supabase-mock-helper';

// --- Mock container ---
const mockContainer = { supabase: null as any };

vi.mock('@/lib/supabase-server', () => ({
    createClient: vi.fn(() => mockContainer.supabase),
}));

vi.mock('@/lib/supabase-server-utils', () => ({
    createServiceRoleClient: vi.fn(() => mockContainer.supabase),
}));

vi.mock('@/lib/twilio', () => ({
    sendWhatsappMessage: vi.fn().mockResolvedValue('SM-test-accepted'),
}));

vi.mock('@/lib/authz', () => ({
    requireStaff: vi.fn().mockResolvedValue({ userId: 'staff-1', role: 'admin' }),
    requirePatientOwnerOrStaff: vi.fn().mockResolvedValue({ userId: 'staff-1', role: 'admin', isStaff: true }),
    authErrorMessage: vi.fn((error: unknown) => error instanceof Error ? error.message : 'Erro inesperado'),
}));

import { getMessages, addMessage, addMessageAndSendWhatsapp } from '@/ai/actions/messages';
import { sendWhatsappMessage } from '@/lib/twilio';
import { requireStaff } from '@/lib/authz';

describe('Server Action: Messages', () => {
    let mockFrom: ReturnType<typeof createMockSupabase>['mockFrom'];

    beforeEach(() => {
        vi.clearAllMocks();
        const sb = createMockSupabase();
        mockContainer.supabase = sb.mock;
        mockFrom = sb.mockFrom;
    });

    // =================================================================
    // MSG-01: getMessages busca mensagens ordenadas
    // =================================================================
    describe('getMessages', () => {
        it('MSG-01: busca mensagens de paciente ordenadas por timestamp', async () => {
            mockFrom('messages', {
                data: [
                    { id: 'm1', sender: 'patient', text: 'Olá', created_at: '2026-01-01T08:00:00Z' },
                    { id: 'm2', sender: 'me', text: 'Bom dia!', created_at: '2026-01-01T08:01:00Z' },
                ],
                error: null,
            });

            const result = await getMessages('p1');

            expect(result).toHaveLength(2);
            expect(result[0].id).toBe('m1');
        });

        it('retorna array vazio se erro', async () => {
            mockFrom('messages', { data: null, error: { message: 'error' } });

            const result = await getMessages('p1');
            expect(result).toEqual([]);
        });
    });

    // =================================================================
    // MSG-03: addMessage salva mensagem do sistema
    // =================================================================
    describe('addMessage', () => {
        it('MSG-03: salva mensagem com sender e atualiza last_message', async () => {
            mockFrom('messages', { data: null, error: null });
            mockFrom('patients', { data: null, error: null });

            const result = await addMessage('p1', { sender: 'me', text: 'Lembrete' });

            expect(result.success).toBe(true);
            expect(mockContainer.supabase.from).toHaveBeenCalledWith('messages');
        });

        it('retorna erro se inserção falha', async () => {
            mockFrom('messages', { data: null, error: { message: 'insert error' } });

            const result = await addMessage('p1', { sender: 'patient', text: 'Olá' });

            expect(result.success).toBe(false);
            expect(result.error).toBe('insert error');
        });
    });

    // =================================================================
    // MSG-02: addMessageAndSendWhatsapp envia + salva
    // =================================================================
    describe('addMessageAndSendWhatsapp', () => {
        const patientId = '10000000-0000-4000-8000-000000000001';
        const attemptId = '20000000-0000-4000-8000-000000000001';
        beforeEach(() => {
            mockContainer.supabase.rpc.mockImplementation(async (name: string) => ({ data: name === 'claim_manual_whatsapp_attempt'
                ? { status: 'claimed', attempt_id: attemptId, recipient: 'whatsapp:+5511999990000' }
                : { state: 'completed', attempt_id: attemptId, provider_sid: 'SM-test-accepted',
                    history_id: '40000000-0000-4000-8000-000000000001', summary_state: 'saved' }, error: null }));
            mockFrom('patients', { data: { id: patientId, whatsapp_number: '11999990000' }, error: null });
            mockFrom('messages', { data: { id: 'message-1', created_at: '2026-11-19T10:00:00Z' }, error: null });
            mockFrom('audit_logs', { data: { id: 'audit-1' }, error: null });
        });
        it('MSG-02: envia via Twilio e salva no banco', async () => {
            const result = await addMessageAndSendWhatsapp(patientId, 'whatsapp:+5511999', 'Olá!', attemptId);

            expect(result.success).toBe(true);
            expect(sendWhatsappMessage).toHaveBeenCalledWith('whatsapp:+5511999990000', 'Olá!', { purpose: 'reply', manualAttemptId: attemptId });
        });

        it('falha se Twilio retorna false', async () => {
            (sendWhatsappMessage as any).mockResolvedValueOnce(false);
            mockContainer.supabase.rpc.mockResolvedValueOnce({ data: { status: 'claimed', attempt_id: attemptId, recipient: 'whatsapp:+5511999990000' }, error: null })
                .mockResolvedValueOnce({ data: { state: 'reserved', attempt_id: attemptId }, error: null });

            const result = await addMessageAndSendWhatsapp(patientId, 'whatsapp:+5511999', 'Olá', attemptId);

            expect(result.success).toBe(false);
            expect(result.dispatchStatus).toBe('unconfirmed');
            expect(result.requiresReconciliation).toBe(true);
        });

        it('bloqueia envio se usuário não for staff', async () => {
            (requireStaff as any).mockRejectedValueOnce(new Error('Acesso negado'));

            const result = await addMessageAndSendWhatsapp('p1', 'whatsapp:+5511999', 'Olá');

            expect(result.success).toBe(false);
            expect(result.error).toBe('Acesso negado');
            expect(sendWhatsappMessage).not.toHaveBeenCalled();
        });
    });
});
