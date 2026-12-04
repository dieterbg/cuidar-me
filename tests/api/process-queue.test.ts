// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({ rpc: vi.fn(), create: vi.fn(), handler: vi.fn(), warn: vi.fn(), error: vi.fn(), wait: vi.fn() }));
vi.mock('@vercel/functions', () => ({ waitUntil: mocks.wait }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: mocks.create }));
vi.mock('@/ai/handle-patient-reply', () => ({ handlePatientReply: mocks.handler }));
vi.mock('@/lib/logger', () => ({ loggers: { api: { warn: mocks.warn, error: mocks.error } } }));
import { POST, GET } from '@/app/api/process-queue/route';

const msg = { id: '11111111-1111-4111-8111-111111111111', processing_token: '22222222-2222-4222-8222-222222222222',
    whatsapp_number: 'whatsapp:+5511999999999', message_text: 'Synthetic test', profile_name: 'Test', message_sid: 'SMtest' };
const claim = { message: msg, recovered: 0, review_required: 0 };
const healthy = { pending: 0, processing: 0, review_required: 0, overdue_pending: 0, stale_processing: 0 };
function request(mode = '', token = 'test-secret') {
    return new NextRequest(`https://app.example.test/api/process-queue${mode ? '?mode=' + mode : ''}`, {
        headers: { authorization: `Bearer ${token}` },
    });
}

beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('CRON_SECRET', 'test-secret');
    vi.stubEnv('INCOMING_QUEUE_PAUSED', undefined);
    mocks.create.mockReturnValue({ rpc: mocks.rpc });
    mocks.handler.mockResolvedValue({ success: true });
    mocks.rpc.mockImplementation(async (name: string) => ({ data: name === 'claim_incoming_message' ? claim
        : name === 'get_incoming_queue_health' ? healthy : true, error: null }));
});
afterEach(() => vi.unstubAllEnvs());

describe('Incoming queue worker', () => {
    it.each([POST, GET])('rejects unauthorized processing before creating a service client', async route => {
        expect((await route(request('', 'wrong'))).status).toBe(401);
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('fails closed without CRON_SECRET', async () => {
        vi.stubEnv('CRON_SECRET', undefined);
        expect((await POST(request())).status).toBe(500);
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('supports maintenance without claiming work or creating a service client', async () => {
        vi.stubEnv('INCOMING_QUEUE_PAUSED', '1');
        const res = await POST(request());
        expect(res.status).toBe(503);
        expect((await res.json()).paused).toBe(true);
        expect(mocks.create).not.toHaveBeenCalled();
        expect(mocks.handler).not.toHaveBeenCalled();
    });
    it('finishes only the claimed message with its execution token', async () => {
        const res = await POST(request());
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ success: true, processed: 1, processed_id: msg.id });
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(mocks.handler).toHaveBeenCalledExactlyOnceWith(msg.whatsapp_number, msg.message_text, msg.profile_name, msg.message_sid);
        expect(mocks.rpc).toHaveBeenLastCalledWith('finish_incoming_message', {
            p_message_id: msg.id, p_processing_token: msg.processing_token, p_success: true, p_failure_code: null,
        });
    });
    it('does not execute any handler for an empty or busy queue', async () => {
        mocks.rpc.mockResolvedValue({ data: { ...claim, message: null }, error: null });
        expect((await POST(request())).status).toBe(200);
        expect(mocks.handler).not.toHaveBeenCalled();
        expect(mocks.rpc).toHaveBeenCalledOnce();
    });
    it('preserves compatibility with GET cron triggers', async () => {
        expect((await GET(request())).status).toBe(200);
        expect(mocks.handler).toHaveBeenCalledOnce();
    });
    it.each(['failure', 'throw', 'invalid'])('records a sanitized review outcome for handler %s', async mode => {
        const sensitive = 'synthetic health data and provider token';
        if (mode === 'throw') mocks.handler.mockRejectedValue(new Error(sensitive));
        else mocks.handler.mockResolvedValue(mode === 'invalid' ? undefined : { success: false, error: sensitive });
        const res = await POST(request());
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ success: false, processed: 0, reviewRequired: 1 });
        expect(mocks.rpc).toHaveBeenLastCalledWith('finish_incoming_message', expect.objectContaining({
            p_success: false, p_failure_code: mode === 'throw' ? 'handler_exception' : 'handler_failed',
        }));
        expect(JSON.stringify([mocks.rpc.mock.calls, mocks.warn.mock.calls, mocks.error.mock.calls])).not.toContain(sensitive);
    });
    it.each([false, null, 'true'])('does not report success on an unconfirmed final write: %s', async data => {
        mocks.rpc.mockResolvedValueOnce({ data: claim, error: null }).mockResolvedValueOnce({ data, error: null });
        const res = await POST(request());
        expect(res.status).toBe(503);
        expect((await res.json()).success).toBe(false);
        expect(mocks.handler).toHaveBeenCalledOnce();
        expect(mocks.rpc).toHaveBeenCalledTimes(2);
    });
    it.each(['claim', 'finish'])('hides database errors and does not retry the handler when %s fails', async phase => {
        if (phase === 'finish') mocks.rpc.mockResolvedValueOnce({ data: claim, error: null });
        mocks.rpc.mockResolvedValueOnce({ data: null, error: { message: 'secret internal error' } });
        const res = await POST(request());
        expect(res.status).toBe(503);
        expect(await res.text()).not.toContain('secret internal error');
        expect(mocks.handler).toHaveBeenCalledTimes(phase === 'claim' ? 0 : 1);
    });
    it('contains initialization failures without returning an exception body', async () => {
        mocks.create.mockImplementation(() => { throw new Error('internal secret'); });
        const res = await POST(request());
        expect(res.status).toBe(503);
        expect(await res.text()).not.toContain('internal secret');
    });
    it.each([undefined, { recovered: 0, review_required: 0, message: {} }, { ...claim, recovered: -1 }])('fails closed for malformed RPC data', async data => {
        mocks.rpc.mockResolvedValue({ data, error: null });
        expect((await POST(request())).status).toBe(503);
        expect(mocks.handler).not.toHaveBeenCalled();
    });
    it('reports newly interrupted work but still processes another eligible message', async () => {
        mocks.rpc.mockResolvedValueOnce({ data: { ...claim, recovered: 1, review_required: 1 }, error: null });
        const res = await POST(request());
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ processed: 1, recovered: 1, reviewRequired: 1 });
    });
    it('does not replay quarantined rows when there is no pending work', async () => {
        mocks.rpc.mockResolvedValue({ data: { message: null, recovered: 1, review_required: 1 }, error: null });
        expect((await POST(request())).status).toBe(503);
        expect(mocks.handler).not.toHaveBeenCalled();
    });
    it('does not keep failing the drain just because an older review remains open', async () => {
        mocks.rpc.mockResolvedValueOnce({ data: { ...claim, review_required: 2 }, error: null });
        expect((await POST(request())).status).toBe(200);
        expect(mocks.handler).toHaveBeenCalledOnce();
    });
});

describe('Read-only incoming queue monitor', () => {
    it('does not start a handler when a monitor mode is mistyped', async () => {
        expect((await GET(request('stats'))).status).toBe(400);
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(mocks.handler).not.toHaveBeenCalled();
    });
    it('does not report a paused worker as healthy', async () => {
        vi.stubEnv('INCOMING_QUEUE_PAUSED', '1');
        const res = await GET(request('status'));
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ success: false, counts: healthy, paused: true });
        expect(mocks.handler).not.toHaveBeenCalled();
    });
    it('requires authentication even for counters', async () => {
        expect((await GET(request('status', 'wrong'))).status).toBe(401);
        expect(mocks.rpc).not.toHaveBeenCalled();
    });
    it('returns only whitelisted counters, without claiming or processing work', async () => {
        mocks.rpc.mockResolvedValue({ data: { ...healthy, message: msg, secret: 'never return' }, error: null });
        const res = await GET(request('status'));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, counts: healthy });
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('get_incoming_queue_health');
        expect(mocks.handler).not.toHaveBeenCalled();
    });
    it.each(['review_required', 'overdue_pending', 'stale_processing'])('keeps the monitor unhealthy while %s remains', async key => {
        mocks.rpc.mockResolvedValue({ data: { ...healthy, [key]: 1 }, error: null });
        const res = await GET(request('status'));
        expect(res.status).toBe(503);
        expect((await res.json()).success).toBe(false);
        expect(mocks.handler).not.toHaveBeenCalled();
    });
    it.each([null, {}, { ...healthy, pending: -1 }])('rejects absent or malformed health data', async data => {
        mocks.rpc.mockResolvedValue({ data, error: null });
        expect((await GET(request('status'))).status).toBe(503);
    });
});

describe('Fast scheduler acknowledgement', () => {
    it('requires authentication before scheduling background work', async () => {
        expect((await GET(request('kick', 'wrong'))).status).toBe(401);
        expect(mocks.wait).not.toHaveBeenCalled();
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('respects the maintenance pause', async () => {
        vi.stubEnv('INCOMING_QUEUE_PAUSED', '1');
        expect((await GET(request('kick'))).status).toBe(503);
        expect(mocks.wait).not.toHaveBeenCalled();
        expect(mocks.create).not.toHaveBeenCalled();
    });
    it('acknowledges scheduling without claiming the handler has completed', async () => {
        let complete!: (value: { success: boolean }) => void;
        mocks.handler.mockReturnValue(new Promise(resolve => { complete = resolve; }));
        const res = await GET(request('kick'));
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ accepted: true });
        expect(mocks.wait).toHaveBeenCalledOnce();
        expect(mocks.rpc).not.toHaveBeenCalledWith('finish_incoming_message', expect.anything());
        complete({ success: true });
        await mocks.wait.mock.calls[0][0];
        expect(mocks.rpc).toHaveBeenLastCalledWith('finish_incoming_message', expect.objectContaining({ p_success: true }));
    });
    it('records background failure without mislabelling the acknowledgement as processing success', async () => {
        mocks.handler.mockResolvedValue({ success: false });
        const res = await GET(request('kick'));
        expect(res.status).toBe(202);
        await mocks.wait.mock.calls[0][0];
        expect(mocks.warn).toHaveBeenCalledWith('Background incoming worker reported failure', { status: 503 });
    });
});
