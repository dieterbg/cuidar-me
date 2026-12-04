import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../../helpers/supabase-mock-helper';

const mocks = vi.hoisted(() => ({ admin: vi.fn(), generate: vi.fn(), authorize: vi.fn() }));
vi.mock('@/lib/supabase-admin', () => ({ createAdminClient: mocks.admin }));
vi.mock('@/ai/flows/generate-clinical-summary', () => ({ generateClinicalSummary: mocks.generate }));
vi.mock('@/lib/authz', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/authz')>(),
    requirePatientOwnerOrStaff: mocks.authorize,
}));
vi.mock('@/lib/supabase-transforms', () => ({ transformPatientFromSupabase: () => ({
    name: 'Teste', subscription: { plan: 'premium' }, gamification: { level: 1, totalPoints: 0 },
}) }));

import { AuthorizationError } from '@/lib/authz';
import { getClinicalSummaryAction } from '@/ai/actions/clinical-summary';

describe('Authorized clinical summary action', () => {
    let db: ReturnType<typeof createMockSupabase>;
    beforeEach(() => {
        vi.clearAllMocks();
        db = createMockSupabase();
        mocks.admin.mockReturnValue(db.mock);
        mocks.authorize.mockResolvedValue({ userId: 'synthetic-owner', isStaff: false });
        mocks.generate.mockResolvedValue({ summary: 'Resumo de teste' });
        db.mockFrom('patients', { data: { id: 'p1', patient_protocols: [] }, error: null });
        for (const table of ['health_metrics', 'messages', 'attention_requests']) {
            db.mockFrom(table, { data: [], error: null });
        }
    });

    it('denies access before creating the privileged client or calling AI', async () => {
        mocks.authorize.mockRejectedValueOnce(new AuthorizationError('Acesso negado'));
        expect(await getClinicalSummaryAction('p1')).toEqual({ success: false, error: 'Acesso negado' });
        expect(mocks.admin).not.toHaveBeenCalled();
        expect(mocks.generate).not.toHaveBeenCalled();
    });

    it('keeps patient-scoped queries and the existing 10 / 30 / 5 windows', async () => {
        expect(await getClinicalSummaryAction('p1')).toEqual({ success: true, summary: 'Resumo de teste' });
        expect(mocks.authorize).toHaveBeenCalledWith('p1');
        expect(db.mock.from('patients').eq).toHaveBeenCalledWith('id', 'p1');
        for (const [table, limit] of [['health_metrics', 10], ['messages', 30], ['attention_requests', 5]] as const) {
            expect(db.mock.from(table).eq).toHaveBeenCalledWith('patient_id', 'p1');
            expect(db.mock.from(table).limit).toHaveBeenCalledWith(limit);
        }
    });

    it('does not reveal provider errors or clinical input through the response or logs', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.generate.mockRejectedValueOnce(new Error('SENSITIVE_CLINICAL_INPUT'));
        try {
            expect(await getClinicalSummaryAction('p1')).toEqual({ success: false, error: 'Erro inesperado' });
            expect(JSON.stringify(log.mock.calls)).not.toContain('SENSITIVE');
        } finally { log.mockRestore(); }
    });
});
