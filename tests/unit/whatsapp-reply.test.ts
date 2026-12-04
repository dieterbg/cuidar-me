import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../helpers/supabase-mock-helper';
import { sendRecordedReply } from '@/lib/whatsapp-reply';
import { sendWhatsappMessage } from '@/lib/twilio';

vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: vi.fn() }));

describe('Recorded WhatsApp replies', () => {
    const db = createMockSupabase();
    const send = vi.mocked(sendWhatsappMessage);

    beforeEach(() => {
        vi.clearAllMocks();
        db.resetAll();
        send.mockResolvedValue('SM-synthetic');
    });

    it('records an accepted reply using the requested sender', async () => {
        await sendRecordedReply(db.mock, 'patient-test', 'whatsapp:+15550000000', 'Reply', 'me');
        expect(send).toHaveBeenCalledOnce();
        expect(db.mock.from('messages').insert).toHaveBeenCalledWith({ patient_id: 'patient-test', sender: 'me', text: 'Reply' });
    });

    it('defaults to a system message', async () => {
        await sendRecordedReply(db.mock, 'patient-test', 'whatsapp:+15550000000', 'Reply');
        expect(db.mock.from('messages').insert).toHaveBeenCalledWith(expect.objectContaining({ sender: 'system' }));
    });

    it('does not record a reply as sent without provider acceptance', async () => {
        send.mockResolvedValue(null);
        await expect(sendRecordedReply(db.mock, 'patient-test', 'whatsapp:+15550000000', 'Reply')).rejects.toThrow('not accepted');
        expect(db.mock.from).not.toHaveBeenCalled();
    });

    it('propagates provider uncertainty without retry or history insertion', async () => {
        send.mockRejectedValueOnce(new Error('synthetic provider timeout'));
        await expect(sendRecordedReply(db.mock, 'patient-test', 'whatsapp:+15550000000', 'Reply')).rejects.toThrow();
        expect(send).toHaveBeenCalledOnce();
        expect(db.mock.from).not.toHaveBeenCalled();
    });

    it('reports a history failure after acceptance without sending again or leaking database details', async () => {
        db.mockFrom('messages', { data: null, error: { message: 'synthetic confidential detail' } });
        await expect(sendRecordedReply(db.mock, 'patient-test', 'whatsapp:+15550000000', 'Reply')).rejects.toThrow('Reply history was not saved');
        expect(send).toHaveBeenCalledOnce();
        expect(db.mock.from('messages').insert).toHaveBeenCalledOnce();
    });

    it('rejects an empty reply before any side effect', async () => {
        await expect(sendRecordedReply(db.mock, 'patient-test', 'whatsapp:+15550000000', '  ')).rejects.toThrow('empty');
        expect(send).not.toHaveBeenCalled();
        expect(db.mock.from).not.toHaveBeenCalled();
    });
});
