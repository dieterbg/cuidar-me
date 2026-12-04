import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../../helpers/supabase-mock-helper';
import { handleAIConversation } from '@/ai/handlers/conversation-handler';
import { generateChatbotReply } from '@/ai/flows/generate-chatbot-reply';
import { sendWhatsappMessage } from '@/lib/twilio';
import { loggers } from '@/lib/logger';
import type { Patient } from '@/lib/types';
import { METRIC_NOT_RECORDED, NO_OPERATION_CONFIRMED, REMINDER_NOT_SCHEDULED, TEAM_REQUEST_RECORDED } from '@/lib/conversation-safety';

vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: vi.fn() }));
vi.mock('@/ai/flows/generate-chatbot-reply', () => ({ generateChatbotReply: vi.fn() }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: () => { throw new Error('Use the authorized caller client'); } }));
vi.mock('@/lib/logger', () => ({ loggers: { ai: { debug: vi.fn(), error: vi.fn() } } }));

describe('AI conversation outcome', () => {
    const db = createMockSupabase();
    const patient = { id: 'patient-test', name: 'Synthetic', subscription: { plan: 'premium', priority: 2 },
        gamification: { level: 'Iniciante' }, protocol: { protocolId: 'protocol-test', currentDay: 7 },
        healthConditions: 'private clinical context', email: 'synthetic@example.test' } as Patient;
    const send = vi.mocked(sendWhatsappMessage);
    const generate = vi.mocked(generateChatbotReply);
    const run = (text = 'synthetic message') => handleAIConversation(patient, text, 'whatsapp:+15550000000', db.mock, '\nPlan notice');
    const escalation = {
        decision: 'escalate' as const,
        chatbotReply: 'Request recorded.',
        attentionRequest: { reason: 'Synthetic request', aiSummary: 'Summary', aiSuggestedReply: 'Review', priority: 2 },
    };

    beforeEach(() => {
        vi.clearAllMocks();
        db.resetAll();
        db.mockFrom('attention_requests', { data: { id: 'alert-test' }, error: null });
        db.mockFrom('patients', { data: { id: patient.id }, error: null });
        send.mockResolvedValue('SM-synthetic');
        generate.mockResolvedValue({ decision: 'reply', chatbotReply: 'Hello' });
    });

    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('preserves the assistant prefix, plan suffix and chat sender', async () => {
        expect(await run()).toEqual({ success: true });
        expect(send).toHaveBeenCalledWith('whatsapp:+15550000000', 'Deia: Hello\nPlan notice');
        expect(db.mock.from('messages').insert).toHaveBeenCalledWith({ patient_id: patient.id, sender: 'me', text: 'Deia: Hello\nPlan notice' });
    });

    it.each([undefined, '', '  '])('does not finish an empty AI reply (%s)', async chatbotReply => {
        generate.mockResolvedValue({ decision: 'reply', chatbotReply });
        expect(await run()).toEqual({ success: false });
        expect(send).not.toHaveBeenCalled();
    });

    it('requires provider acceptance before recording the reply', async () => {
        send.mockResolvedValue(null);
        expect(await run()).toEqual({ success: false });
        expect(db.mock.from).not.toHaveBeenCalled();
    });

    it('returns failure after a history error without repeating the accepted send', async () => {
        db.mockFrom('messages', { data: null, error: { message: 'synthetic confidential detail' } });
        expect(await run()).toEqual({ success: false });
        expect(send).toHaveBeenCalledOnce();
        expect(JSON.stringify(vi.mocked(loggers.ai.error).mock.calls)).not.toContain('confidential');
    });

    it('requires escalation details before any notification claim', async () => {
        generate.mockResolvedValue({ decision: 'escalate', chatbotReply: 'Request recorded.' });
        expect(await run()).toEqual({ success: false });
        expect(send).not.toHaveBeenCalled();
        expect(db.mock.from).not.toHaveBeenCalled();
    });

    it.each(['attention_requests', 'patients'])('fails closed when escalation persistence fails in %s', async table => {
        generate.mockResolvedValue(escalation);
        db.mockFrom(table, { data: null, error: { message: 'synthetic database failure' } });
        expect(await run()).toEqual({ success: false });
        expect(send).not.toHaveBeenCalled();
        expect(db.mock.from('messages').insert).not.toHaveBeenCalled();
    });

    it('persists escalation before sending its acknowledgement', async () => {
        generate.mockResolvedValue(escalation);
        expect(await run()).toEqual({ success: true });
        const alertInsert = db.mock.from('attention_requests').insert;
        const patientUpdate = db.mock.from('patients').update;
        expect(alertInsert).toHaveBeenCalledOnce();
        expect(patientUpdate).toHaveBeenCalledWith({ needs_attention: true });
        expect(alertInsert.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
        expect(patientUpdate.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    });

    it('does not leak an AI exception into history, logs or the worker result', async () => {
        generate.mockRejectedValueOnce(new Error('synthetic confidential detail'));
        expect(await run()).toEqual({ success: false });
        expect(db.mock.from).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(JSON.stringify(vi.mocked(loggers.ai.error).mock.calls)).not.toContain('confidential');
    });

    it('keeps the transformed plan and protocol without forwarding the full clinical record', async () => {
        await run();
        expect(generate).toHaveBeenCalledWith(expect.objectContaining({ patient: {
            id: patient.id, name: patient.name, subscription: patient.subscription,
            gamification: { level: patient.gamification.level }, protocol: patient.protocol,
        } }));
        expect(JSON.stringify(generate.mock.calls)).not.toContain('private clinical context');
        expect(JSON.stringify(generate.mock.calls)).not.toContain(patient.email);
    });

    it('confirms a direct weight report only after the real metric insert, without AI or points', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-11-13T01:15:00Z'));
        expect(await run('Meu peso hoje e 85,5 kg')).toEqual({ success: true });
        const insert = db.mock.from('health_metrics').insert;
        expect(insert).toHaveBeenCalledWith({ patient_id: patient.id, weight_kg: 85.5, date: '2026-11-12' });
        expect(insert.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
        expect(send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('85,5 kg registrado'));
        expect(generate).not.toHaveBeenCalled();
        expect(db.mock.rpc).not.toHaveBeenCalled();
        expect(db.mock.from('patients').update).not.toHaveBeenCalled();
    });

    it('does not confirm a failed weight insert or expose database error details', async () => {
        const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
        db.mockFrom('health_metrics', { data: null, error: { message: 'private database detail' } });
        expect(await run('Peso: 85')).toEqual({ success: false });
        expect(send).not.toHaveBeenCalled();
        expect(generate).not.toHaveBeenCalled();
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain('private database detail');
    });

    it.each(['provider', 'history'])('does not replay a recorded weight after a %s failure', async failure => {
        if (failure === 'provider') send.mockResolvedValue(null);
        else db.mockFrom('messages', { data: null, error: { message: 'synthetic failure' } });
        expect(await run('85 kg')).toEqual({ success: false });
        expect(db.mock.from('health_metrics').insert).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledOnce();
        expect(generate).not.toHaveBeenCalled();
    });

    it.each(['Minha meta e 75 kg', 'Minha mae pesa 75 kg', 'Nao peso 75 kg', 'Ontem pesei 75 kg', 'Meu peso e 75 kg?', 'Estou com 75'])
        ('does not persist model-derived weight from ambiguous text: %s', async text => {
            generate.mockResolvedValue({ decision: 'reply', chatbotReply: 'Peso registrado!', extractedData: { weight: 75 } });
            expect(await run(text)).toEqual({ success: true });
            expect(db.mock.from('health_metrics').insert).not.toHaveBeenCalled();
            expect(send).toHaveBeenCalledWith(expect.any(String), `Deia: ${METRIC_NOT_RECORDED}\nPlan notice`);
        });

    it('does not write inferred clinical metrics, grant AI-selected points or accept another patient target', async () => {
        generate.mockResolvedValue({ decision: 'reply', chatbotReply: 'Dados registrados!', extractedData: {
            glucoseLevel: 95, mealCheckin: 'A', gamificationPoints: 99999, gamificationPerspective: 'disciplina',
            patientId: 'other-patient',
        } } as any);
        expect(await run('Tenho alguns dados')).toEqual({ success: true });
        expect(db.mock.from('health_metrics').insert).not.toHaveBeenCalled();
        expect(db.mock.rpc).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(METRIC_NOT_RECORDED));
    });

    it.each(['Peso salvo!', 'A equipe ja foi avisada.', 'Lembrete agendado.', 'Voce ganhou 100 pontos.', 'A medica respondera em breve.', 'Vou te lembrar amanha.'])
        ('replaces unproven operational prose: %s', async chatbotReply => {
            generate.mockResolvedValue({ decision: 'reply', chatbotReply });
            expect(await run()).toEqual({ success: true });
            expect(send).toHaveBeenCalledWith(expect.any(String), `Deia: ${NO_OPERATION_CONFIRMED}\nPlan notice`);
            expect(db.mock.from('attention_requests').insert).not.toHaveBeenCalled();
            expect(db.mock.from('health_metrics').insert).not.toHaveBeenCalled();
        });

    it('does not treat an empty extracted object as a recorded metric', async () => {
        generate.mockResolvedValue({ decision: 'reply', chatbotReply: 'Hello', extractedData: {} });
        expect(await run()).toEqual({ success: true });
        expect(send).toHaveBeenCalledWith(expect.any(String), 'Deia: Hello\nPlan notice');
    });

    it('responds honestly to an unsupported reminder request even when the draft says it is done', async () => {
        generate.mockResolvedValue({ decision: 'reply', chatbotReply: 'Combinado, amanha envio!' });
        expect(await run('Me lembre de caminhar amanha')).toEqual({ success: true });
        expect(send).toHaveBeenCalledWith(expect.any(String), `Deia: ${REMINDER_NOT_SCHEDULED}\nPlan notice`);
        expect(db.mock.from('scheduled_messages').insert).not.toHaveBeenCalled();
    });

    it('uses only a persisted-task acknowledgement, not the AI notification claim or clinical prescription', async () => {
        generate.mockResolvedValue({ ...escalation, chatbotReply: 'Avisei a medica, resposta em 5 minutos.',
            attentionRequest: { ...escalation.attentionRequest, priority: 999, aiSuggestedReply: 'synthetic unsafe prescription' } });
        expect(await run()).toEqual({ success: true });
        expect(send).toHaveBeenCalledWith(expect.any(String), `Deia: ${TEAM_REQUEST_RECORDED}\nPlan notice`);
        expect(db.mock.from('attention_requests').insert).toHaveBeenCalledWith(expect.objectContaining({
            patient_id: patient.id, priority: 2, ai_suggested_reply: 'Revisar a mensagem original e responder apos avaliacao humana.',
        }));
    });

    it('records an explicit team request without relying on a model', async () => {
        expect(await run('Quero falar com a equipe')).toEqual({ success: true });
        expect(db.mock.from('attention_requests').insert).toHaveBeenCalledWith(expect.objectContaining({ patient_id: patient.id }));
        expect(send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(TEAM_REQUEST_RECORDED));
        expect(generate).not.toHaveBeenCalled();
    });

    it('does not interpret a negated team request as authorization for an alert', async () => {
        expect(await run('Nao quero falar com a equipe')).toEqual({ success: true });
        expect(db.mock.from('attention_requests').insert).not.toHaveBeenCalled();
    });

    it.each(['attention_requests', 'patients'])('does not confirm escalation without a returned %s row', async table => {
        generate.mockResolvedValue(escalation);
        db.mockFrom(table, { data: null, error: null });
        expect(await run()).toEqual({ success: false });
        expect(send).not.toHaveBeenCalled();
    });

    it('does not accept a patient update result bound to another record', async () => {
        generate.mockResolvedValue(escalation);
        db.mockFrom('patients', { data: { id: 'other-patient' }, error: null });
        expect(await run()).toEqual({ success: false });
        expect(send).not.toHaveBeenCalled();
    });

    it('keeps escalation priority over reminders and extracted metrics without claiming those operations', async () => {
        generate.mockResolvedValue({ ...escalation, extractedData: { weight: 85 } });
        expect(await run('Me lembre da consulta; estou com tontura e peso 85 kg')).toEqual({ success: true });
        expect(send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(TEAM_REQUEST_RECORDED));
        expect(send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(REMINDER_NOT_SCHEDULED));
        expect(send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('sem registro automatico de metricas'));
        expect(db.mock.from('health_metrics').insert).not.toHaveBeenCalled();
        expect(db.mock.from('scheduled_messages').insert).not.toHaveBeenCalled();
    });
});
