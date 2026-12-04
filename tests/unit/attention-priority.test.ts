import { describe, expect, it } from 'vitest';
import { compareAttentionPatients, compareAttentionRequests, isInAttentionQueue, isLegacyEmergency } from '@/lib/attention-priority';
import type { AttentionRequest, Patient } from '@/lib/types';

const request = (priority: 1 | 2 | 3, createdAt = '2026-11-17T10:00:00Z', id = 'a'): AttentionRequest => ({
    id, priority, createdAt, reason: 'Teste', triggerMessage: '', aiSummary: '', aiSuggestedReply: '',
});
const patient = (id: string, priority?: 1 | 2 | 3, plan: 'vip' | 'freemium' = 'freemium') => ({
    id, needsAttention: true, subscription: { plan, priority: plan === 'vip' ? 3 : 1 },
    attentionRequest: priority ? request(priority) : null,
}) as Patient;

describe('Clinical attention ordering, independent of subscription', () => {
    it('places a high priority freemium patient before a standard VIP request', () => {
        expect([patient('vip', 1, 'vip'), patient('free', 3)].sort(compareAttentionPatients).map(p => p.id)).toEqual(['free', 'vip']);
    });
    it('sorts 3 before 2 before 1', () => {
        expect([request(1), request(3), request(2)].sort(compareAttentionRequests).map(r => r.priority)).toEqual([3, 2, 1]);
    });
    it('uses oldest request first for the same priority', () => {
        expect(compareAttentionRequests(request(2, '2026-11-16T10:00:00Z'), request(2))).toBeLessThan(0);
    });
    it('uses IDs as a stable final tie-break, never the commercial plan', () => {
        expect([patient('b', 2, 'vip'), patient('a', 2)].sort(compareAttentionPatients).map(p => p.id)).toEqual(['a', 'b']);
    });
    it('places unclassified flagged patients after high and before medium/standard', () => {
        expect([patient('low', 1), patient('unknown'), patient('medium', 2), patient('high', 3)]
            .sort(compareAttentionPatients).map(p => p.id)).toEqual(['high', 'unknown', 'medium', 'low']);
    });
    it('does not invent an old timestamp for missing/invalid dates', () => {
        expect(compareAttentionRequests(request(2, 'invalid', 'a'), request(2))).toBeGreaterThan(0);
        expect(compareAttentionRequests(request(2, 'invalid', 'b'), request(2, 'invalid', 'a'))).toBeGreaterThan(0);
    });
    it.each(['pending', 'inactive', 'inactive_cancellation', 'active'] as const)('keeps status %s in the queue when attention is needed', status => {
        const candidate = { ...patient('p'), status };
        expect(isInAttentionQueue(candidate)).toBe(true);
    });
    it('keeps an open request even when the cached flag is false', () => {
        expect(isInAttentionQueue({ needsAttention: false, attentionRequest: request(3) })).toBe(true);
        expect(isInAttentionQueue({ needsAttention: false, attentionRequest: null })).toBe(false);
    });
});

describe('Legacy emergency fingerprint', () => {
    const legacy = { reason: 'Emerg\u00eancia Detectada', ai_summary: 'Sistema detectou emerg\u00eancia: teste',
        ai_suggested_reply: 'Entre em contato URGENTEMENTE.' };
    it('recognizes only the deterministic handler format', () => { expect(isLegacyEmergency(legacy)).toBe(true); });
    it.each(['reason', 'ai_summary', 'ai_suggested_reply'])('does not reinterpret other text in %s', field => {
        expect(isLegacyEmergency({ ...legacy, [field]: 'Relato de emergencia para revisar' })).toBe(false);
    });
});
