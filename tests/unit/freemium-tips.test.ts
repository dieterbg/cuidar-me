import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ rpc: vi.fn(), send: vi.fn() }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: () => ({ rpc: mocks.rpc }) }));
vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: mocks.send }));
vi.mock('@/lib/logger', () => ({
    loggers: { cron: { info: vi.fn(), error: vi.fn() } },
    createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));
import { sendFreemiumTips } from '@/cron/send-freemium-tips';

describe('Freemium tip scheduling', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-11-09T11:05:00Z'));
        vi.stubEnv('TWILIO_PROTOCOL_DICA_SID', 'HX' + '1'.repeat(32));
        vi.stubEnv('TWILIO_SEMENTE_PREMIUM_INVITE_SID', 'HX' + '2'.repeat(32));
        mocks.rpc.mockResolvedValue({ data: { tips: 1, invites: 1 }, error: null });
    });
    afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

    it('enqueues through the durable RPC rather than contacting Twilio directly', async () => {
        expect(await sendFreemiumTips()).toMatchObject({ success: true, scheduled: 2, tips: 1, invites: 1, processed: 0 });
        expect(mocks.rpc).toHaveBeenCalledWith('enqueue_semente_whatsapp', expect.objectContaining({ p_day: '2026-11-09', p_tip: expect.any(String), p_invite: expect.stringContaining('Premium') }));
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it.each(['2026-11-09T10:59:00Z', '2026-11-10T12:05:00Z'])('does not schedule outside the defined BRT window: %s', async time => {
        vi.setSystemTime(new Date(time));
        expect((await sendFreemiumTips()).processed).toBe(0);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });
    it('uses the patient schedule even on weekends', async () => {
        vi.setSystemTime(new Date('2026-11-14T11:05:00Z'));
        expect((await sendFreemiumTips()).scheduled).toBe(2);
    });
    it('only enqueues messages with a configured template', async () => {
        vi.stubEnv('TWILIO_SEMENTE_PREMIUM_INVITE_SID', '');
        await sendFreemiumTips();
        expect(mocks.rpc).toHaveBeenCalledWith('enqueue_semente_whatsapp', expect.objectContaining({ p_invite: null }));
        mocks.rpc.mockClear();
        vi.stubEnv('TWILIO_PROTOCOL_DICA_SID', 'invalid');
        expect((await sendFreemiumTips()).scheduled).toBe(0);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });
    it('does not report an existing reservation as a new scheduled or delivered tip', async () => {
        mocks.rpc.mockResolvedValue({ data: { tips: 0, invites: 0 }, error: null });
        expect(await sendFreemiumTips()).toMatchObject({ success: true, scheduled: 0, processed: 0 });
    });
    it('surfaces enqueue failures without falling back to direct sending', async () => {
        mocks.rpc.mockResolvedValue({ data: null, error: { message: 'offline' } });
        expect(await sendFreemiumTips()).toMatchObject({ success: false, failed: 1 });
        expect(mocks.send).not.toHaveBeenCalled();
    });
});
