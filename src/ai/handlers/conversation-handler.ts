import { SupabaseClient } from '@supabase/supabase-js';
import { formatInTimeZone } from 'date-fns-tz';
import { generateChatbotReply } from '@/ai/flows/generate-chatbot-reply';
import { sendRecordedReply } from '@/lib/whatsapp-reply';
import { addHealthMetricRecord } from '@/lib/health-metrics-store';
import { GenerateChatbotReplyOutputSchema, type GenerateChatbotReplyOutput, type Patient } from '@/lib/types';
import {
    hasOperationalClaim, isReminderOrSchedulingRequest, isTeamContactRequest, parseDirectWeightReport,
    METRIC_NOT_RECORDED, NO_OPERATION_CONFIRMED, REMINDER_NOT_SCHEDULED, TEAM_REQUEST_RECORDED,
} from '@/lib/conversation-safety';
import { loggers } from '@/lib/logger';

/**
 * Processa conversa com IA
 */
export async function handleAIConversation(
    patient: Patient,
    messageText: string,
    whatsappNumber: string,
    supabase: SupabaseClient,
    suffixMessage?: string
): Promise<{ success: boolean }> {
    try {
        if (!patient?.id) throw new Error('Patient context is missing');
        let reply: string;
        const weight = parseDirectWeightReport(messageText);
        if (weight !== null) {
            // No model-derived values, targets or points. Weekly check-ins are handled upstream.
            const result = await addHealthMetricRecord(patient.id, {
                weight,
                date: formatInTimeZone(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd'),
            }, supabase);
            if (!result.success) throw new Error('Weight was not saved');
            reply = `Peso de ${weight.toLocaleString('pt-BR', { maximumFractionDigits: 2 })} kg registrado no seu historico de saude. Este registro avulso nao altera pontos nem substitui o check-in semanal do protocolo.`;
        } else {
            // The caller already supplies a transformed Patient. Do not transform it again,
            // and do not send the full clinical record into model traces.
            const aiResponse: GenerateChatbotReplyOutput = isTeamContactRequest(messageText) ? {
                decision: 'escalate',
                attentionRequest: {
                    reason: 'Pedido de contato com a equipe',
                    aiSummary: 'Paciente solicitou revisao humana da mensagem.',
                    aiSuggestedReply: 'Revisar a mensagem original e responder apos avaliacao humana.',
                },
            } : GenerateChatbotReplyOutputSchema.parse(await generateChatbotReply({
                patient: {
                    id: patient.id, name: patient.name, subscription: patient.subscription,
                    gamification: { level: patient.gamification?.level }, protocol: patient.protocol,
                },
                patientMessage: messageText,
                protocolContext: '',
            }));

            const reminderRequested = isReminderOrSchedulingRequest(messageText);
            if (aiResponse.decision === 'escalate') {
                if (!aiResponse.attentionRequest) throw new Error('Escalation details are missing');
                const { data: alert, error: alertError } = await supabase.from('attention_requests').insert({
                    patient_id: patient.id,
                    reason: aiResponse.attentionRequest.reason,
                    trigger_message: messageText,
                    ai_summary: aiResponse.attentionRequest.aiSummary,
                    // The AI draft is not a clinical recommendation for staff to send unchecked.
                    ai_suggested_reply: 'Revisar a mensagem original e responder apos avaliacao humana.',
                    priority: 2,
                }).select('id').single();
                if (alertError || !alert?.id) throw new Error('Unable to persist clinical escalation');
                const { data: updatedPatient, error: patientError } = await supabase.from('patients')
                    .update({ needs_attention: true }).eq('id', patient.id).select('id').maybeSingle();
                if (patientError || updatedPatient?.id !== patient.id) throw new Error('Unable to mark clinical escalation');
                // A database task is not proof that a clinician was notified or read it.
                reply = TEAM_REQUEST_RECORDED;
                if (reminderRequested) reply += `\n\n${REMINDER_NOT_SCHEDULED}`;
                if (aiResponse.extractedData && Object.values(aiResponse.extractedData).some(value => value != null)) {
                    reply += '\n\nOs dados citados ficaram no relato para revisao, sem registro automatico de metricas ou pontos.';
                }
            } else if (reminderRequested) {
                reply = REMINDER_NOT_SCHEDULED;
            } else if (aiResponse.extractedData && Object.values(aiResponse.extractedData).some(value => value != null)) {
                reply = METRIC_NOT_RECORDED;
            } else {
                if (!aiResponse.chatbotReply?.trim()) throw new Error('Chatbot response is empty');
                reply = hasOperationalClaim(aiResponse.chatbotReply) ? NO_OPERATION_CONFIRMED : aiResponse.chatbotReply;
            }
        }

        const replyWithPrefix = `Deia: ${reply}${suffixMessage || ''}`;
        loggers.ai.debug('Conversation reply prepared', {
            patientId: patient.id,
            replyLength: replyWithPrefix.length,
        });
        // A failure after a commit is reviewed by the incoming worker, never replayed here.
        await sendRecordedReply(supabase, patient.id, whatsappNumber, replyWithPrefix, 'me');

        return { success: true };
    } catch {
        loggers.ai.error('[handleAIConversation] Processing failed', { patientId: patient?.id });
        return { success: false };
    }
}
