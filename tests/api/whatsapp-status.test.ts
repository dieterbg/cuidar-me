// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMockSupabase } from '../helpers/supabase-mock-helper';
const mocks = vi.hoisted(() => ({ db: null as any, validate: vi.fn() }));
vi.mock('@/lib/twilio', () => ({ validateTwilioWebhook: mocks.validate }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: () => mocks.db }));
vi.mock('@/lib/logger', () => ({ loggers: { whatsapp: { security: vi.fn(), error: vi.fn(), warn: vi.fn() } } }));
import { POST } from '@/app/api/whatsapp/status/route';
import { whatsappDeliveryTransition } from '@/lib/whatsapp-delivery-state';
import { MAX_TWILIO_BODY_BYTES } from '@/lib/twilio-webhook-input';

const dispatchId = '11111111-1111-4111-8111-111111111111';
function request(status = 'sent', sid = 'SMtest') {
    return new NextRequest(`https://app.example.test/api/whatsapp/status?dispatch=${dispatchId}`, {
        method: 'POST', body: new URLSearchParams({ MessageSid: sid, MessageStatus: status }),
    });
}
describe('Delivery status callback', () => {
    let mockFrom: ReturnType<typeof createMockSupabase>['mockFrom'];
    beforeEach(() => {
        vi.clearAllMocks();
        const db = createMockSupabase(); mocks.db = db.mock; mockFrom = db.mockFrom;
        mocks.validate.mockResolvedValue(true);
        mocks.db.rpc.mockResolvedValue({ data: { outcome: 'matched', patient_id: 'p1', scheduled_message_id: 'q1' }, error: null });
    });
    it('rejects unsigned callbacks before touching the database', async () => {
        mocks.validate.mockResolvedValue(false);
        expect((await POST(request())).status).toBe(401);
        expect(mocks.db.from).not.toHaveBeenCalled();
    });
    it('applies the callback to a specific reservation in one database call', async () => {
        expect((await POST(request())).status).toBe(200);
        expect(mocks.db.rpc).toHaveBeenCalledWith('apply_whatsapp_delivery', {
            p_dispatch_id: dispatchId, p_sid: 'SMtest', p_state: 'accepted', p_error_code: null,
        });
        expect(mocks.db.from).not.toHaveBeenCalledWith('scheduled_messages');
    });
    it('maps undelivered provider callbacks to the failed state', async () => {
        expect((await POST(request('undelivered'))).status).toBe(200);
        expect(mocks.db.rpc).toHaveBeenCalledWith('apply_whatsapp_delivery', expect.objectContaining({ p_state: 'failed' }));
    });
    it('does not invent success from an unrecognized provider state', async () => {
        expect((await POST(request('something_new'))).status).toBe(200);
        expect(mocks.db.rpc).not.toHaveBeenCalled();
        expect(whatsappDeliveryTransition('something_new')).toBeNull();
    });
    it('rejects a callback for a different already-bound SID', async () => {
        mocks.db.rpc.mockResolvedValue({ data: { outcome: 'mismatch' }, error: null });
        expect((await POST(request())).status).toBe(409);
        expect(mocks.db.from).not.toHaveBeenCalledWith('twilio_webhooks');
    });
    it('returns a retryable failure when delivery history cannot be saved', async () => {
        mockFrom('twilio_webhooks', { data: null, error: { message: 'offline' } });
        expect((await POST(request())).status).toBe(503);
    });
    it.each([
        ['MessageSid=' + 'a'.repeat(MAX_TWILIO_BODY_BYTES), 413],
        ['MessageSid=one&MessageSid=two', 400],
    ])('bounds callback input before authentication work or database access', async (body, status) => {
        const req = new NextRequest(`https://app.example.test/api/whatsapp/status?dispatch=${dispatchId}`, {
            method: 'POST', body: String(body), headers: { 'content-type': 'application/x-www-form-urlencoded' },
        });
        expect((await POST(req)).status).toBe(status);
        expect(mocks.validate).not.toHaveBeenCalled();
        expect(mocks.db.from).not.toHaveBeenCalled();
    });
});
