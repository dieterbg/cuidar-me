import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../helpers/supabase-mock-helper';

const mocks = vi.hoisted(() => ({ generate: vi.fn(), send: vi.fn(), warn: vi.fn() }));
vi.mock('@/ai/genkit', () => ({ ai: {
    defineFlow: (config: any, handler: any) => (input: any) => handler(config.inputSchema.parse(input)),
    generate: mocks.generate,
} }));
vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: mocks.send }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: () => { throw new Error('Unexpected database client'); } }));
vi.mock('@/lib/logger', () => ({ loggers: { ai: { debug: vi.fn(), error: vi.fn(), warn: mocks.warn } } }));

import { handleAIConversation } from '@/ai/handlers/conversation-handler';
import { transformPatientFromSupabase } from '@/lib/supabase-transforms';
import { METRIC_NOT_RECORDED, NO_OPERATION_CONFIRMED, TEAM_REQUEST_RECORDED } from '@/lib/conversation-safety';

describe('Conversation flow to persistence and confirmation (synthetic adapters)', () => {
    const db = createMockSupabase();
    const patient = transformPatientFromSupabase({ id: 'patient-test', full_name: 'Synthetic Patient', plan: 'vip', priority: 3,
        gamification: { totalPoints: 123, level: 'Explorador' }, health_conditions: 'private clinical history' });
    const run = (text = 'Ola') => handleAIConversation(patient, text, 'whatsapp:+15550000000', db.mock);

    beforeEach(() => {
        vi.clearAllMocks();
        db.resetAll();
        db.mockFrom('attention_requests', { data: { id: 'alert-test' }, error: null });
        db.mockFrom('patients', { data: { id: patient.id }, error: null });
        mocks.generate.mockReset().mockResolvedValue({ output: { decision: 'reply', chatbotReply: 'Ola!' } });
        mocks.send.mockReset().mockResolvedValue('SM-synthetic');
    });

    it('preserves plan context through the actual transformation and generation flow', async () => {
        expect(await run()).toEqual({ success: true });
        const config = mocks.generate.mock.calls[0][0];
        expect(JSON.parse(config.prompt).patient).toMatchObject({ name: 'Synthetic Patient', plan: 'vip', level: 'Explorador' });
        expect(config.prompt).not.toContain('private clinical history');
        expect(mocks.send).toHaveBeenCalledWith(expect.any(String), 'Deia: Ola!');
    });

    it('does not turn extracted goals or model claims into a saved weight', async () => {
        mocks.generate.mockResolvedValue({ output: { decision: 'reply', chatbotReply: 'Peso registrado!', extractedData: { weight: 70 } } });
        expect(await run('Quero chegar aos 70 kg')).toEqual({ success: true });
        expect(db.mock.from('health_metrics').insert).not.toHaveBeenCalled();
        expect(mocks.send).toHaveBeenCalledWith(expect.any(String), `Deia: ${METRIC_NOT_RECORDED}`);
    });

    it('records an unambiguous weight even when model adapters are unavailable', async () => {
        mocks.generate.mockRejectedValue(new Error('synthetic outage'));
        expect(await run('Meu peso hoje e 85 kg')).toEqual({ success: true });
        expect(db.mock.from('health_metrics').insert).toHaveBeenCalledWith(expect.objectContaining({ patient_id: patient.id, weight_kg: 85 }));
        expect(mocks.generate).not.toHaveBeenCalled();
        expect(db.mock.rpc).not.toHaveBeenCalled();
    });

    it('persists the deterministic review request before acknowledging a two-model outage', async () => {
        mocks.generate.mockRejectedValue(new Error('private-provider-detail'));
        expect(await run()).toEqual({ success: true });
        expect(mocks.generate).toHaveBeenCalledTimes(2);
        const insert = db.mock.from('attention_requests').insert;
        expect(insert).toHaveBeenCalledWith(expect.objectContaining({ patient_id: patient.id, priority: 2,
            reason: 'Assistente temporariamente indisponivel' }));
        expect(insert.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder[0]);
        expect(mocks.send).toHaveBeenCalledWith(expect.any(String), `Deia: ${TEAM_REQUEST_RECORDED}`);
        expect(JSON.stringify(insert.mock.calls)).not.toContain('private-provider-detail');
        expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain('private-provider-detail');
    });

    it('blocks a fallback draft notification claim that has no corresponding task', async () => {
        mocks.generate.mockResolvedValueOnce({ output: null }).mockResolvedValueOnce({ output: {
            decision: 'reply', chatbotReply: 'Ja notifiquei a medica, resposta em breve.',
        } });
        expect(await run()).toEqual({ success: true });
        expect(db.mock.from('attention_requests').insert).not.toHaveBeenCalled();
        expect(mocks.send).toHaveBeenCalledWith(expect.any(String), `Deia: ${NO_OPERATION_CONFIRMED}`);
    });

    it('does not follow a model-provided patient target or clinical prescription', async () => {
        mocks.generate.mockResolvedValue({ output: { decision: 'escalate', chatbotReply: 'A equipe foi avisada.',
            attentionRequest: { patientId: 'other-patient', priority: 999, reason: 'Review', aiSummary: 'Review message', aiSuggestedReply: 'unsafe prescription' },
        } });
        expect(await run()).toEqual({ success: true });
        expect(db.mock.from('attention_requests').insert).toHaveBeenCalledWith(expect.objectContaining({ patient_id: patient.id, priority: 2 }));
        expect(JSON.stringify(db.mock.from('attention_requests').insert.mock.calls)).not.toContain('unsafe prescription');
        expect(JSON.stringify(db.mock.from('attention_requests').insert.mock.calls)).not.toContain('other-patient');
        expect(mocks.send).toHaveBeenCalledWith(expect.any(String), `Deia: ${TEAM_REQUEST_RECORDED}`);
    });

    it('does not acknowledge an unpersisted outage task', async () => {
        mocks.generate.mockRejectedValue(new Error('synthetic outage'));
        db.mockFrom('attention_requests', { data: null, error: { message: 'synthetic database failure' } });
        expect(await run()).toEqual({ success: false });
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('does not repeat generation or persistence after a post-commit send failure', async () => {
        mocks.generate.mockRejectedValue(new Error('synthetic outage'));
        mocks.send.mockResolvedValue(null);
        expect(await run()).toEqual({ success: false });
        expect(mocks.generate).toHaveBeenCalledTimes(2);
        expect(db.mock.from('attention_requests').insert).toHaveBeenCalledOnce();
        expect(db.mock.from('patients').update).toHaveBeenCalledOnce();
        expect(mocks.send).toHaveBeenCalledOnce();
        expect(db.mock.from('messages').insert).not.toHaveBeenCalled();
    });
});
