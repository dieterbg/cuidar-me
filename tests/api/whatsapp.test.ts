// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { POST } from '@/app/api/whatsapp/route';
import { NextRequest } from 'next/server';

// Mocks
vi.mock('@/lib/twilio', () => ({
    validateTwilioWebhook: vi.fn(),
}));

vi.mock('@/ai/handle-patient-reply', () => ({
    handlePatientReply: vi.fn(),
}));

vi.mock('@/lib/supabase-server-utils', () => ({
    createServiceRoleClient: vi.fn(),
}));

vi.mock('@vercel/functions', () => ({
    waitUntil: vi.fn(),
}));

// Mock global fetch
global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ success: true })
} as any);

// Import mocks
import { validateTwilioWebhook } from '@/lib/twilio';
import { handlePatientReply } from '@/ai/handle-patient-reply';
import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { waitUntil } from '@vercel/functions';
import { MAX_TWILIO_BODY_BYTES } from '@/lib/twilio-webhook-input';

function validRequest(headers: HeadersInit = {}, text = 'Hello') {
    return new NextRequest('https://app.example.test/api/whatsapp', {
        method: 'POST', headers,
        body: new URLSearchParams({ From: 'whatsapp:+1234567890', Body: text, MessageSid: 'SMtest' }),
    });
}

describe('WhatsApp Webhook API', () => {
    let mockSupabase: any;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv('CRON_SECRET', 'test-secret');
        vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.example.test');
        vi.mocked(validateTwilioWebhook).mockResolvedValue(true);

        // Setup default Supabase mock chain
        const insertMock = vi.fn().mockResolvedValue({ error: null });
        const fromMock = vi.fn().mockReturnValue({ insert: insertMock });
        mockSupabase = { from: fromMock };
        (createServiceRoleClient as any).mockReturnValue(mockSupabase);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('should return 401 if Twilio validation fails', async () => {
        (validateTwilioWebhook as any).mockResolvedValue(false);

        const formData = new FormData();
        formData.append('From', 'whatsapp:+1234567890');
        formData.append('Body', 'Hello');

        const req = new NextRequest('http://localhost/api/whatsapp', {
            method: 'POST',
            body: formData,
        });

        const res = await POST(req);

        expect(res.status).toBe(401);
        expect(handlePatientReply).not.toHaveBeenCalled();
    });

    it('should process valid request and enqueue message', async () => {
        (validateTwilioWebhook as any).mockResolvedValue(true);

        const formData = new FormData();
        formData.append('From', 'whatsapp:+1234567890');
        formData.append('Body', 'Hello World');
        formData.append('ProfileName', 'John Doe');
        formData.append('MessageSid', 'SM123');

        const req = new NextRequest('http://localhost/api/whatsapp', {
            method: 'POST',
            body: formData,
        });

        const res = await POST(req);

        expect(res.status).toBe(200);
        
        // Verify it inserted into queue instead of calling handler directly
        const fromMock = mockSupabase.from;
        expect(fromMock).toHaveBeenCalledWith('message_queue');
        
        const insertMock = fromMock().insert;
        expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({
            whatsapp_number: 'whatsapp:+1234567890',
            message_text: 'Hello World',
            profile_name: 'John Doe',
            message_sid: 'SM123'
        }));

        // Verify it triggered the background process
        expect(global.fetch).toHaveBeenCalled();
        expect(handlePatientReply).not.toHaveBeenCalled(); // AI processing is now deferred
    });

    it('should use default profile name if missing in queue', async () => {
        (validateTwilioWebhook as any).mockResolvedValue(true);

        const formData = new FormData();
        formData.append('From', 'whatsapp:+1234567890');
        formData.append('Body', 'Hello');
        formData.append('MessageSid', 'SMdefault');

        const req = new NextRequest('http://localhost/api/whatsapp', {
            method: 'POST',
            body: formData,
        });

        await POST(req);

        const fromMock = mockSupabase.from;
        const insertMock = fromMock().insert;
        expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({
            profile_name: 'Novo Contato'
        }));
    });

    it('should handle duplicate webhooks gracefully (Idempotency)', async () => {
        (validateTwilioWebhook as any).mockResolvedValue(true);

        // Mock Supabase returning a "Unique Constraint Violation" code 23505
        const insertMock = vi.fn().mockResolvedValue({ error: { code: '23505' } });
        mockSupabase.from = vi.fn().mockReturnValue({ insert: insertMock });

        const formData = new FormData();
        formData.append('From', 'whatsapp:+1234567890');
        formData.append('Body', 'Hello Again');
        formData.append('MessageSid', 'SM_RETRY_123');

        const req = new NextRequest('http://localhost/api/whatsapp', {
            method: 'POST',
            body: formData,
        });

        const res = await POST(req);

        // Should still return 200 to Twilio to acknowledge receipt, even if it's a duplicate
        expect(res.status).toBe(200);
        
        // Should NOT trigger the background processor for a duplicate
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('never forwards CRON_SECRET to a destination supplied in proxy headers', async () => {
        const res = await POST(validRequest({ host: 'attacker.example.test', 'x-forwarded-host': 'attacker.example.test', 'x-forwarded-proto': 'http' }));
        expect(res.status).toBe(200);
        expect(global.fetch).toHaveBeenCalledWith('https://app.example.test/api/process-queue', expect.objectContaining({
            method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer test-secret' },
        }));
        expect(waitUntil).toHaveBeenCalledOnce();
    });

    it('does not acknowledge a message that could not be persisted', async () => {
        mockSupabase.from().insert.mockResolvedValue({ error: { code: '08006', message: 'offline' } });
        expect((await POST(validRequest())).status).toBe(503);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it('requires the provider message ID before inserting', async () => {
        const req = new NextRequest('https://app.example.test/api/whatsapp', {
            method: 'POST', body: new URLSearchParams({ From: 'whatsapp:+1234567890', Body: 'Hello' }),
        });
        expect((await POST(req)).status).toBe(400);
        expect(mockSupabase.from).not.toHaveBeenCalled();
    });

    it.each(['url', 'secret'])('acknowledges durable receipt if the worker trigger is misconfigured: %s', async missing => {
        if (missing === 'secret') vi.stubEnv('CRON_SECRET', undefined);
        else for (const key of ['NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_SITE_URL', 'VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_URL']) vi.stubEnv(key, undefined);
        expect((await POST(validRequest())).status).toBe(200);
        expect(mockSupabase.from('message_queue').insert).toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
    });

    it.each([['nao consigo respirar', 2], ['SAIR!', 1], ['Meu celular apagou', 0]])('prioritizes the authenticated inbound text %s', async (text, priority) => {
        expect((await POST(validRequest({}, text))).status).toBe(200);
        expect(mockSupabase.from('message_queue').insert).toHaveBeenCalledWith(expect.objectContaining({ priority_hint: priority }));
    });

    it.each([
        ['Body=' + 'a'.repeat(MAX_TWILIO_BODY_BYTES), 413],
        ['Body=one&Body=two', 400],
    ])('rejects unsafe input before signature work or database access', async (body, status) => {
        const req = new NextRequest('https://app.example.test/api/whatsapp', {
            method: 'POST', body: String(body), headers: { 'content-type': 'application/x-www-form-urlencoded' },
        });
        expect((await POST(req)).status).toBe(status);
        expect(validateTwilioWebhook).not.toHaveBeenCalled();
        expect(mockSupabase.from).not.toHaveBeenCalled();
    });
});
