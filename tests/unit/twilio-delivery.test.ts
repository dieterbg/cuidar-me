import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../helpers/supabase-mock-helper';

const mocks = vi.hoisted(() => ({ send: vi.fn(), db: null as any, findPatient: vi.fn() }));
vi.mock('twilio', () => ({ default: () => ({ messages: { create: mocks.send } }) }));
vi.mock('@/services/patient-service', () => ({ findPatientByPhone: mocks.findPatient }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: () => mocks.db }));
vi.mock('@/lib/twilio-credentials', () => ({ getTwilioCredentialsInternal: async () => ({
    accountSid: 'ACtest', authToken: 'test-token', phoneNumber: 'whatsapp:+15555555555',
}) }));
import { sendWhatsappMessage } from '@/lib/twilio';
import { WhatsAppDeliveryError, WhatsAppPolicyError } from '@/lib/whatsapp-policy';

describe('WhatsApp provider boundary (no network)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.db = createMockSupabase().mock;
        mocks.db.rpc.mockResolvedValue({ data: { allowed: true, reservationId: 'reservation-1' }, error: null });
        mocks.findPatient.mockResolvedValue({ id: 'patient-1' });
        mocks.send.mockResolvedValue({ sid: 'SMtest' });
        vi.stubEnv('TWILIO_ACCOUNT_SID', 'ACtest');
        vi.stubEnv('TWILIO_AUTH_TOKEN', 'test-token');
        vi.stubEnv('TWILIO_PHONE_NUMBER', 'whatsapp:+15555555555');
        vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://app.example.test');
    });
    afterEach(() => vi.unstubAllEnvs());

    it('reserves before sending and attaches the signed callback correlation', async () => {
        expect(await sendWhatsappMessage('+5511999999999', 'hello', { purpose: 'proactive', scheduledMessageId: 'message-1' })).toBe('SMtest');
        expect(mocks.db.rpc).toHaveBeenCalledWith('reserve_whatsapp_dispatch', expect.objectContaining({
            p_patient_id: 'patient-1', p_purpose: 'proactive', p_message_id: 'message-1',
        }));
        expect(mocks.db.rpc.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder[0]);
        expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ statusCallback: 'https://app.example.test/api/whatsapp/status?dispatch=reservation-1' }));
        expect(mocks.db.from('whatsapp_dispatches').update).toHaveBeenCalledWith({ status: 'accepted', twilio_sid: 'SMtest' });
    });

    it.each(['opt_out', 'weekly_limit'])('never calls the provider when blocked by %s', async reason => {
        mocks.db.rpc.mockResolvedValue({ data: { allowed: false, reason }, error: null });
        await expect(sendWhatsappMessage('+5511999999999', 'hello')).rejects.toBeInstanceOf(WhatsAppPolicyError);
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('fails closed when the policy database is unavailable', async () => {
        mocks.db.rpc.mockResolvedValue({ data: null, error: { message: 'offline' } });
        await expect(sendWhatsappMessage('+5511999999999', 'hello')).rejects.toThrow('policy');
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('reuses a confirmed SID without sending twice', async () => {
        mocks.db.rpc.mockResolvedValue({ data: { allowed: false, reason: 'already_reserved', sid: 'SMprevious' }, error: null });
        expect(await sendWhatsappMessage('+5511999999999', 'hello')).toBe('SMprevious');
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('never falls back to free text after template rejection', async () => {
        mocks.send.mockRejectedValue({ status: 400, code: 63016 });
        await expect(sendWhatsappMessage('+5511999999999', 'hello', { contentSid: 'HXtest' }))
            .rejects.toMatchObject({ ambiguous: false, retryable: false });
        expect(mocks.send).toHaveBeenCalledTimes(1);
        expect(mocks.db.from('whatsapp_dispatches').update).toHaveBeenCalledWith({ status: 'failed' });
    });

    it('permits retry only for a confirmed rate-limit rejection', async () => {
        mocks.send.mockRejectedValue({ status: 429 });
        await expect(sendWhatsappMessage('+5511999999999', 'hello')).rejects.toMatchObject({ ambiguous: false, retryable: true });
    });

    it('records a timeout as unknown, not a safe-to-retry rejection', async () => {
        mocks.send.mockRejectedValue(new Error('timeout'));
        await expect(sendWhatsappMessage('+5511999999999', 'hello')).rejects.toBeInstanceOf(WhatsAppDeliveryError);
        expect(mocks.db.from('whatsapp_dispatches').update).toHaveBeenCalledWith({ status: 'unknown' });
    });

    it('uses the durable manual reservation without looking up a patient by phone', async () => {
        await sendWhatsappMessage('+5511999999999', 'hello', { purpose: 'reply', manualAttemptId: 'attempt-1' });
        expect(mocks.db.rpc).toHaveBeenCalledExactlyOnceWith('reserve_manual_whatsapp_dispatch', {
            p_attempt_id: 'attempt-1', p_recipient: 'whatsapp:+5511999999999',
        });
        expect(mocks.findPatient).not.toHaveBeenCalled();
        expect(mocks.send).toHaveBeenCalledTimes(1);
    });

    it('does not reuse a SID shortcut or send again when a manual reservation already exists', async () => {
        mocks.db.rpc.mockResolvedValue({ data: { allowed: false, reason: 'manual_already_reserved', sid: 'SMprevious' }, error: null });
        await expect(sendWhatsappMessage('+5511999999999', 'hello', { manualAttemptId: 'attempt-1' })).rejects.toBeInstanceOf(WhatsAppPolicyError);
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('fails closed when the manual RPC is absent', async () => {
        mocks.db.rpc.mockResolvedValue({ data: null, error: { message: 'missing migration' } });
        await expect(sendWhatsappMessage('+5511999999999', 'hello', { manualAttemptId: 'attempt-1' })).rejects.toThrow('manual dispatch');
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('does not mix a manual attempt with proactive or scheduled modes', async () => {
        await expect(sendWhatsappMessage('+5511999999999', 'hello', { manualAttemptId: 'attempt-1', purpose: 'proactive' })).rejects.toThrow('mode');
        await expect(sendWhatsappMessage('+5511999999999', 'hello', { manualAttemptId: 'attempt-1', scheduledMessageId: 'scheduled-1' })).rejects.toThrow('mode');
        expect(mocks.send).not.toHaveBeenCalled();
    });
});
