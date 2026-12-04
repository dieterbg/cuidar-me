import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChainMock } from '../helpers/supabase-mock-helper';
const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: mocks.send }));
vi.mock('@/ai/flows/generate-chatbot-reply', () => ({ generateChatbotReply: vi.fn() }));
vi.mock('@/lib/logger', () => ({ loggers: { ai: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
import { processMessageQueue } from '@/ai/handle-patient-reply';
import { WhatsAppDeliveryError, WhatsAppPolicyError } from '@/lib/whatsapp-policy';

function queueDb(options: { claim?: boolean; optedOut?: boolean; expired?: boolean; weeklySummary?: boolean;
    protocol?: 'active' | 'completed' | 'wrong'; finalDay?: boolean; tip?: boolean; invite?: boolean; legacy?: boolean; expiresAt?: string; plan?: string } = {}) {
    const writes: { table: string; payload: any; chain: any }[] = [];
    const pending = { id: 'q1', patient_id: 'p1', patient_whatsapp_number: 'outdated-phone',
        send_at: new Date().toISOString(), message_content: 'Test reminder', source: 'reminder', attempt_count: 0,
        expires_at: options.expiresAt,
        metadata: options.protocol ? { patientProtocolId: 'enrollment-1', protocolCompletion: options.protocol !== 'active', protocolDay: options.finalDay ? 90 : 1 } :
            options.tip ? { type: 'semente_tip' } :
            options.invite ? { type: 'semente_invite' } :
            options.legacy ? { type: 'freemium_tip' } :
            options.weeklySummary ? { weeklyMessageRole: 'weekly_summary', protocolId: 'fundamentos', protocolWeek: 1 } : {} };
    if (options.protocol) pending.source = 'protocol';
    const db: any = {
        rpc: vi.fn(async () => ({ data: { completed: true, queued: true }, error: null })),
        from: vi.fn((table: string) => {
            const chain = createChainMock({ data: table === 'patients' ? [{ id: 'p1', user_id: 'u1',
                whatsapp_number: 'whatsapp:+5511999999999', whatsapp_opted_out_at: options.optedOut ? '2026-01-01' : null,
                plan: options.plan ?? 'freemium', status: 'active', full_name: 'Patient Example',
                patient_protocols: options.protocol ? [{ id: options.protocol === 'wrong' ? 'other-enrollment' : 'enrollment-1',
                    is_active: options.protocol === 'active', completed_at: options.protocol === 'active' ? null : '2026-11-01',
                    current_day: 90, protocols: { id: 'fundamentos', name: 'Fundamentos', duration_days: 90 } }] : [] }]
                    : table === 'scheduled_messages' ? [pending] : null, error: null });
            chain.update.mockImplementation((payload: any) => {
                writes.push({ table, payload, chain });
                const claiming = payload.delivery_state === 'processing';
                const recovery = payload.error_info?.startsWith('Worker lease');
                chain._setResult({ data: claiming ? (options.claim === false ? [] : [{ id: 'q1' }]) :
                    recovery && options.expired ? [{ id: 'expired' }] : [], error: null });
                return chain;
            });
            chain.insert.mockImplementation((payload: any) => { writes.push({ table, payload, chain }); return chain; });
            return chain;
        }),
        auth: { admin: {
            getUserById: vi.fn(async () => ({ data: { user: { email: 'test@example.test' } } })),
            generateLink: vi.fn(async () => ({ data: { properties: { action_link: 'https://auth.example.test/verify?token=TEST_LOGIN_SECRET' } }, error: null })),
        } },
    };
    return { db, writes };
}

describe('Outgoing queue failure handling', () => {
    beforeEach(() => {
        vi.clearAllMocks(); mocks.send.mockResolvedValue('SMtest');
        vi.stubEnv('TWILIO_PROTOCOL_DICA_SID', 'HX' + '1'.repeat(32));
        vi.stubEnv('TWILIO_SEMENTE_PREMIUM_INVITE_SID', 'HX' + '2'.repeat(32));
    });
    afterEach(() => vi.unstubAllEnvs());
    it('delivers a completion message for its completed enrollment without requiring an active protocol', async () => {
        const { db } = queueDb({ protocol: 'completed' });
        expect(await processMessageQueue(db)).toMatchObject({ processed: 1, success: true });
        expect(db.rpc).not.toHaveBeenCalled();
    });
    it('does not accept a completion flag for a different enrollment', async () => {
        const { db } = queueDb({ protocol: 'wrong' });
        expect(await processMessageQueue(db)).toMatchObject({ processed: 0 });
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it('completes a final protocol message through the same RPC as the scheduler', async () => {
        const { db } = queueDb({ protocol: 'active', finalDay: true });
        expect(await processMessageQueue(db)).toMatchObject({ processed: 1, success: true });
        expect(db.rpc).toHaveBeenCalledWith('complete_patient_protocol', { p_enrollment_id: 'enrollment-1', p_next_day: 91 });
    });
    it('does not send an expired tip or send it after an upgrade', async () => {
        for (const options of [{ tip: true, expiresAt: '2020-01-01' }, { tip: true, plan: 'premium' }]) {
            const { db } = queueDb(options);
            expect((await processMessageQueue(db)).processed).toBe(0);
        }
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it('uses the correct approved template variables for the tip and invitation', async () => {
        await processMessageQueue(queueDb({ tip: true }).db);
        await processMessageQueue(queueDb({ invite: true }).db);
        expect(mocks.send).toHaveBeenNthCalledWith(1, expect.any(String), expect.any(String), expect.objectContaining({
            contentSid: 'HX' + '1'.repeat(32), contentVariables: { '1': 'Patient', '2': 'Test reminder' },
        }));
        expect(mocks.send).toHaveBeenNthCalledWith(2, expect.any(String), expect.any(String), expect.objectContaining({
            contentSid: 'HX' + '2'.repeat(32), contentVariables: { '1': 'Patient' },
        }));
    });
    it('blocks legacy messages and never falls back to free-form for a missing template', async () => {
        vi.stubEnv('TWILIO_SEMENTE_PREMIUM_INVITE_SID', '');
        await processMessageQueue(queueDb({ legacy: true }).db);
        await processMessageQueue(queueDb({ invite: true }).db);
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it('cancels a tip rather than postponing it beyond its own BRT day', async () => {
        const expiry = new Date(Date.now() + 3600000).toISOString();
        mocks.send.mockRejectedValue(new WhatsAppPolicyError('weekly_limit', new Date(Date.now() + 86400000).toISOString()));
        const { db, writes } = queueDb({ tip: true, expiresAt: expiry });
        await processMessageQueue(db);
        expect(writes.some(w => w.payload.status === 'error' && w.payload.delivery_state === 'cancelled')).toBe(true);
        expect(writes.some(w => w.payload.send_at)).toBe(false);
    });
    it('claims without declaring sent and uses the current patient phone', async () => {
        const { db, writes } = queueDb();
        expect(await processMessageQueue(db)).toMatchObject({ success: true, processed: 1 });
        const claim = writes.find(w => w.payload.delivery_state === 'processing')!;
        expect(claim.payload.status).toBeUndefined();
        expect(claim.chain.is).toHaveBeenCalledWith('processing_started_at', null);
        expect(mocks.send).toHaveBeenCalledWith('whatsapp:+5511999999999', 'Test reminder', expect.objectContaining({ purpose: 'proactive', scheduledMessageId: 'q1' }));
        expect(writes.some(w => w.payload.delivery_state === 'accepted' && w.payload.twilio_sid === 'SMtest')).toBe(true);
    });
    it('does not send when another worker owns the claim', async () => {
        const { db } = queueDb({ claim: false });
        expect(await processMessageQueue(db)).toMatchObject({ success: true, processed: 0 });
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it('cancels opted-out recipients before contacting the provider', async () => {
        const { db, writes } = queueDb({ optedOut: true });
        await processMessageQueue(db);
        expect(mocks.send).not.toHaveBeenCalled();
        expect(writes.some(w => w.payload.delivery_state === 'cancelled')).toBe(true);
    });
    it('keeps uncertain acceptance visible as error instead of blindly resending', async () => {
        mocks.send.mockRejectedValue(new WhatsAppDeliveryError(true, false));
        const { db, writes } = queueDb();
        expect(await processMessageQueue(db)).toMatchObject({ success: false, processed: 0, failed: 1 });
        expect(writes.some(w => w.payload.status === 'error' && w.payload.delivery_state === 'unknown')).toBe(true);
        expect(writes.some(w => w.payload.status === 'sent')).toBe(false);
    });
    it('backs off after confirmed 429 rejection', async () => {
        mocks.send.mockRejectedValue(new WhatsAppDeliveryError(false, true));
        const { db, writes } = queueDb();
        expect(await processMessageQueue(db)).toMatchObject({ success: false, failed: 1 });
        const deferred = writes.find(w => w.payload.send_at)!;
        expect(deferred.payload.status).toBe('pending');
        expect(new Date(deferred.payload.send_at).getTime()).toBeGreaterThan(Date.now());
    });
    it('defers the weekly budget without treating opt-out as a delivery success', async () => {
        mocks.send.mockRejectedValue(new WhatsAppPolicyError('weekly_limit', '2026-12-01T12:00:00Z'));
        const { db, writes } = queueDb();
        expect(await processMessageQueue(db)).toMatchObject({ success: true, processed: 0 });
        expect(writes.some(w => w.payload.send_at === '2026-12-01T12:00:00Z' && w.payload.status === 'pending')).toBe(true);
    });
    it('reports abandoned worker leases as failures for reconciliation', async () => {
        const { db } = queueDb({ expired: true, claim: false });
        expect(await processMessageQueue(db)).toMatchObject({ success: false, failed: 1 });
    });
    it('sends the portal link without retaining its login credential in message history', async () => {
        const { db, writes } = queueDb({ weeklySummary: true });
        await processMessageQueue(db);
        expect(mocks.send.mock.calls[0][1]).toContain('TEST_LOGIN_SECRET');
        const history = writes.find(w => w.table === 'messages')!;
        expect(history.payload.text).not.toContain('TEST_LOGIN_SECRET');
    });
});
