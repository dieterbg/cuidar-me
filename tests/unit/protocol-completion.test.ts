import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../helpers/supabase-mock-helper';
const mocks = vi.hoisted(() => ({ db: null as any }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: () => mocks.db }));
vi.mock('@/lib/logger', () => ({ loggers: { cron: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } } }));
import { scheduleProtocolMessages } from '@/cron/send-protocol-messages';

describe('Protocol scheduler completion', () => {
    let mockFrom: ReturnType<typeof createMockSupabase>['mockFrom'];
    const record = { id: 'enrollment-1', current_day: 91, start_date: '2026-08-01',
        patient: { id: 'p1', whatsapp_number: 'whatsapp:+5511999999999' },
        protocol: { id: 'protocol-1', name: 'Fundamentos', duration_days: 90 } };
    beforeEach(() => {
        vi.clearAllMocks(); const db = createMockSupabase(); mocks.db = db.mock; mockFrom = db.mockFrom;
        mockFrom('patient_protocols', { data: [record], error: null });
        mocks.db.rpc.mockResolvedValue({ data: { completed: true, queued: true }, error: null });
    });
    it('uses one transactional RPC without separate economic writes', async () => {
        expect(await scheduleProtocolMessages()).toMatchObject({ success: true, protocolsCompleted: 1, messagesScheduled: 1 });
        expect(mocks.db.rpc).toHaveBeenCalledWith('complete_patient_protocol', { p_enrollment_id: record.id, p_next_day: null });
        expect(mocks.db.from).not.toHaveBeenCalledWith('patients');
        expect(mocks.db.from('patient_protocols').update).not.toHaveBeenCalled();
        expect(mocks.db.from('scheduled_messages').insert).not.toHaveBeenCalled();
    });
    it('reconciles an accepted final message even if current_day was not advanced', async () => {
        mockFrom('patient_protocols', { data: [{ ...record, current_day: 88 }], error: null });
        expect((await scheduleProtocolMessages()).protocolsCompleted).toBe(1);
    });
    it('does not announce success when the transaction fails', async () => {
        mocks.db.rpc.mockResolvedValue({ data: null, error: { message: 'offline' } });
        expect(await scheduleProtocolMessages()).toMatchObject({ success: false, protocolsCompleted: 0 });
    });
    it('can finish an eligible cycle without messaging an opted-out patient', async () => {
        mockFrom('patient_protocols', { data: [{ ...record, patient: { ...record.patient, whatsapp_opted_out_at: '2026-11-01' } }], error: null });
        mocks.db.rpc.mockResolvedValue({ data: { completed: true, queued: false }, error: null });
        expect(await scheduleProtocolMessages()).toMatchObject({ success: true, protocolsCompleted: 1, messagesScheduled: 0 });
    });
});
