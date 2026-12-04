import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../../helpers/supabase-mock-helper';
const mocks = vi.hoisted(() => ({ send: vi.fn(), ai: vi.fn() }));
vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: mocks.send }));
vi.mock('@/ai/flows/generate-chatbot-reply', () => ({ generateChatbotReply: mocks.ai }));
vi.mock('@/lib/logger', () => ({ loggers: { ai: { business: vi.fn(), audit: vi.fn(), error: vi.fn() } } }));
import { handleEmergency } from '@/ai/handlers/emergency-handler';
import { handleOptOut } from '@/ai/handlers/opt-out-handler';

describe('Deterministic safety handlers', () => {
    const patient = { id: 'p1', userId: 'u1' };
    const phone = 'whatsapp:+5511999999999';
    beforeEach(() => { vi.clearAllMocks(); mocks.send.mockResolvedValue('SMtest'); });
    it('registers urgency without calling the AI or promising immediate care', async () => {
        const { mock } = createMockSupabase();
        mock.rpc.mockResolvedValue({ data: 'alert-id', error: null });
        expect(await handleEmergency(patient, 'dor no peito', phone, mock, 'SMtest')).toEqual({ success: true });
        expect(mocks.ai).not.toHaveBeenCalled();
        expect(mock.rpc).toHaveBeenCalledWith('register_whatsapp_emergency', {
            p_patient_id: 'p1', p_message_sid: 'SMtest', p_text: 'dor no peito',
        });
        expect(mocks.send).toHaveBeenCalledWith(phone, expect.stringContaining('sem garantia de resposta imediata'), { purpose: 'safety' });
    });
    it('does not claim an alert was registered when persistence fails', async () => {
        const { mock } = createMockSupabase();
        mock.rpc.mockResolvedValue({ data: null, error: { message: 'offline' } });
        expect(await handleEmergency(patient, 'dor no peito', phone, mock)).toEqual({ success: false });
        expect(mocks.send).toHaveBeenCalledWith(phone, expect.stringContaining('Nao consegui confirmar'), { purpose: 'safety' });
    });
    it('persists suppression before confirming an opt-out, even for an unknown number', async () => {
        const { mock } = createMockSupabase();
        expect(await handleOptOut(null, phone, mock)).toEqual({ success: true });
        expect(mock.rpc).toHaveBeenCalledWith('opt_out_whatsapp', { p_patient_id: null, p_recipient: phone });
        expect(mock.rpc.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder[0]);
    });
    it('does not send a false opt-out confirmation after a database failure', async () => {
        const { mock } = createMockSupabase();
        mock.rpc.mockResolvedValue({ data: null, error: { message: 'offline' } });
        expect(await handleOptOut(patient, phone, mock)).toEqual({ success: false });
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('keeps the opt-out task but skips chat history when the provider refuses confirmation', async () => {
        const { mock } = createMockSupabase();
        mocks.send.mockResolvedValue(null);
        expect(await handleOptOut(patient, phone, mock)).toEqual({ success: false });
        expect(mock.from('attention_requests').insert).toHaveBeenCalledWith(expect.objectContaining({
            priority: 1, trigger_message: expect.any(String), ai_summary: expect.any(String), ai_suggested_reply: expect.any(String),
        }));
        expect(mock.from('messages').insert).not.toHaveBeenCalled();
    });
});
