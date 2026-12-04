import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// --- Mocks das Actions ---
vi.mock('@/ai/handle-patient-reply', () => ({
    processMessageQueue: vi.fn(),
    processMissedCheckins: vi.fn(),
}));

vi.mock('@/cron/send-protocol-messages', () => ({
    scheduleProtocolMessages: vi.fn(),
}));

vi.mock('@/cron/send-daily-checkins', () => ({
    sendDailyCheckins: vi.fn(),
}));

vi.mock('@/cron/send-freemium-tips', () => ({
    sendFreemiumTips: vi.fn(),
}));

vi.mock('@/lib/error-handler', () => ({
    withRetry: vi.fn((fn) => fn()),
}));

// --- Imports das Rotas e Mocks ---
import { processMessageQueue, processMissedCheckins } from '@/ai/handle-patient-reply';
import { scheduleProtocolMessages } from '@/cron/send-protocol-messages';
import { sendDailyCheckins } from '@/cron/send-daily-checkins';
import { withRetry } from '@/lib/error-handler';

// --- Imports das Rotas ---
import { GET as queueGET } from '@/app/api/cron/process-message-queue/route';
import { GET as protocolGET } from '@/app/api/cron/schedule-protocol-messages/route';
import { GET as dailyGET } from '@/app/api/cron/send-daily-checkins/route';
import { GET as freemiumGET } from '@/app/api/cron/send-freemium-tips/route';
import { GET as unifiedGET } from '@/app/api/cron/unified/route';
import { sendFreemiumTips } from '@/cron/send-freemium-tips';
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: () => ({}) }));

// --- Mock do Environment ---
const CRON_SECRET = 'test-secret';
process.env.CRON_SECRET = CRON_SECRET;

describe('API Routes: Cron Jobs', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.CRON_SECRET = CRON_SECRET;
    });

    function createReq(auth?: string) {
        const headers: Record<string, string> = {};
        if (auth) headers['authorization'] = auth;
        return new NextRequest('http://localhost/api/cron', { headers });
    }

    describe('process-message-queue', () => {
        it('CRN-05: falha fechado se CRON_SECRET não estiver configurado', async () => {
            delete process.env.CRON_SECRET;
            const req = createReq();
            const res = await queueGET(req);
            expect(res.status).toBe(500);
        });

        it('CRN-04: rejeita se sem secret correto', async () => {
            const req = createReq('Bearer wrong');
            const res = await queueGET(req);
            expect(res.status).toBe(401);
        });

        it('CRN-01: processa fila com sucesso', async () => {
            (processMessageQueue as any).mockResolvedValue({ success: true, processed: 5 });
            (processMissedCheckins as any).mockResolvedValue({ success: true, processed: 2 });

            const req = createReq(`Bearer ${CRON_SECRET}`);
            const res = await queueGET(req);
            const data = await res.json();

            expect(res.status).toBe(200);
            expect(data.processed).toBe(5);
            expect(data.missedCheckinsProcessed).toBe(2);
            expect(processMessageQueue).toHaveBeenCalled();
        });

        it('retorna 500 se falhar', async () => {
            (processMessageQueue as any).mockResolvedValue({ success: false, error: 'DB Error' });

            const req = createReq(`Bearer ${CRON_SECRET}`);
            const res = await queueGET(req);
            expect(res.status).toBe(500);
        });
    });

    describe('unified', () => {
        it.each([true, false])('reflects the actual queue outcome: %s', async success => {
            vi.mocked(processMessageQueue).mockResolvedValue({ success, processed: 0, failed: success ? 0 : 1 });
            vi.mocked(scheduleProtocolMessages).mockResolvedValue({ success: true, messagesScheduled: 0, protocolsCompleted: 0 });
        vi.mocked(sendFreemiumTips).mockResolvedValue({ success: true, processed: 0, scheduled: 0, tips: 0, invites: 0, error: null });
            const res = await unifiedGET(createReq(`Bearer ${CRON_SECRET}`));
            expect(res.status).toBe(success ? 200 : 503);
            expect((await res.json()).success).toBe(success);
            expect(vi.mocked(sendFreemiumTips).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(processMessageQueue).mock.invocationCallOrder[0]);
        });
    });

    describe('schedule-protocol-messages', () => {
        it('rejeita execução se CRON_SECRET estiver ausente', async () => {
            delete process.env.CRON_SECRET;
            const req = createReq();
            const res = await protocolGET(req);
            expect(res.status).toBe(500);
        });

        it('CRN-02: agenda mensagens de protocolo', async () => {
            (scheduleProtocolMessages as any).mockResolvedValue({ success: true, messagesScheduled: 10, protocolsCompleted: 1 });

            const req = createReq(`Bearer ${CRON_SECRET}`);
            const res = await protocolGET(req);
            const data = await res.json();

            expect(res.status).toBe(200);
            expect(data.messagesScheduled).toBe(10);
            expect(withRetry).toHaveBeenCalled();
        });
    });

    describe('send-daily-checkins', () => {
        it('rejeita execução se CRON_SECRET estiver ausente', async () => {
            delete process.env.CRON_SECRET;
            const req = createReq();
            const res = await dailyGET(req);
            expect(res.status).toBe(500);
        });

        it('CRN-03: envia check-ins diários', async () => {
            (sendDailyCheckins as any).mockResolvedValue({ processed: 3, skipped: 0 });

            const req = createReq(`Bearer ${CRON_SECRET}`);
            const res = await dailyGET(req);
            const data = await res.json();

            expect(res.status).toBe(200);
            expect(data.processed).toBe(3);
            expect(sendDailyCheckins).toHaveBeenCalled();
        });
    });

    describe('send-freemium-tips', () => {
        it('reports enqueue failure instead of returning a misleading HTTP 200', async () => {
            vi.mocked(sendFreemiumTips).mockResolvedValue({ success: false, processed: 0, scheduled: 0, tips: 0, invites: 0, failed: 1, error: 'queue unavailable' });
            const res = await freemiumGET(createReq(`Bearer ${CRON_SECRET}`));
            expect(res.status).toBe(503);
            expect((await res.json()).success).toBe(false);
        });
        it('rejeita execução se CRON_SECRET estiver ausente', async () => {
            delete process.env.CRON_SECRET;
            const req = createReq();
            const res = await freemiumGET(req);
            expect(res.status).toBe(500);
        });
    });
});
