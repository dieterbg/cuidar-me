import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../../helpers/supabase-mock-helper';
const mocks = vi.hoisted(() => ({ send: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: mocks.send }));
vi.mock('@/lib/logger', () => ({ loggers: { ai: { info: vi.fn(), error: mocks.error } } }));
import { sendWelcomeMessage } from '@/ai/handlers/welcome-handler';
const patient = { id: 'p1', fullName: 'Synthetic Patient', plan: 'freemium', whatsappNumber: 'whatsapp:+5511999999999' } as any;
beforeEach(() => { vi.resetAllMocks(); mocks.send.mockResolvedValue('SMtest'); });

describe('Welcome outcome propagation', () => {
    it('requires provider acceptance before saving sent history', async () => {
        const { mock } = createMockSupabase();
        mocks.send.mockResolvedValue(null);
        expect((await sendWelcomeMessage(patient, mock)).success).toBe(false);
        expect(mock.from).not.toHaveBeenCalled();
    });
    it('requires history persistence before claiming completion', async () => {
        const { mock, mockFrom } = createMockSupabase();
        mockFrom('messages', { data: null, error: { message: 'sensitive synthetic error' } });
        expect(await sendWelcomeMessage(patient, mock)).toEqual({ success: false, error: 'Welcome message processing failed' });
        expect(mocks.send).toHaveBeenCalledOnce();
        expect(JSON.stringify(mocks.error.mock.calls)).not.toContain('sensitive synthetic error');
    });
    it('does not retry an uncertain delivery exception', async () => {
        const { mock } = createMockSupabase();
        mocks.send.mockRejectedValue(new Error('sensitive synthetic timeout'));
        expect((await sendWelcomeMessage(patient, mock)).success).toBe(false);
        expect(mocks.send).toHaveBeenCalledOnce();
        expect(mock.from).not.toHaveBeenCalled();
    });
    it('preserves the successful welcome flow', async () => {
        const { mock } = createMockSupabase();
        expect(await sendWelcomeMessage(patient, mock)).toEqual({ success: true });
        expect(mock.from('messages').insert).toHaveBeenCalledWith(expect.objectContaining({ patient_id: patient.id, sender: 'system' }));
    });
});
