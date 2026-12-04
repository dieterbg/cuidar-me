// Internal handler; do not expose a separate Server Action for channel consent.

import { SupabaseClient } from '@supabase/supabase-js';
import { sendWhatsappMessage } from '@/lib/twilio';
import { loggers } from '@/lib/logger';
import { normalizeBrazilianNumber } from '@/lib/utils';

const log = loggers.ai;

/**
 * Processa a solicitação de opt-out (SAIR) do paciente
 */
export async function handleOptOut(
    patient: any,
    whatsappNumber: string,
    supabase: SupabaseClient
): Promise<{ success: boolean }> {
    try {
        console.log('[OptOutHandler] Processing channel opt-out');

        // 1. Atualizar status do paciente
        const { error: updateError } = await supabase.rpc('opt_out_whatsapp', {
            p_patient_id: patient?.id ?? null,
            p_recipient: normalizeBrazilianNumber(whatsappNumber),
        });

        if (updateError) throw updateError;

        // 2. Registrar o motivo no histórico
        const { error: attentionError } = patient ? await supabase.from('attention_requests').insert({
            patient_id: patient.id,
            reason: 'O paciente solicitou a interrupção das mensagens (SAIR).',
            trigger_message: 'Solicitação de saída pelo WhatsApp.',
            ai_summary: 'A autorização de envio pelo WhatsApp foi revogada.',
            ai_suggested_reply: 'Verificar as preferências de contato caso o paciente solicite reativação.',
            priority: 1, // Revisao administrativa; 3 e a maior prioridade da fila clinica.
        }) : { error: null };

        // 3. Enviar confirmação de despedida
        const goodbyeMsg = 'Entendido. Os envios automaticos por WhatsApp foram interrompidos. Para voltar a receber mensagens, entre em contato com nossa equipe pela plataforma web.';
        const sent = await sendWhatsappMessage(whatsappNumber, goodbyeMsg, { purpose: 'opt_out_confirmation' });
        if (!patient) return { success: !!sent };

        // 4. Salvar no histórico de mensagens
        const { error: historyError } = sent ? await supabase.from('messages').insert({
            patient_id: patient.id,
            sender: 'me',
            text: goodbyeMsg,
        }) : { error: null };

        // 5. Business event + audit (LGPD: opt-out é evento importante)
        await log.business({ eventType: 'opt_out', patientId: patient.id });
        await log.audit({
            actorId: patient.userId ?? null,
            actorRole: 'patient',
            action: 'opt_out',
            resourceType: 'patient',
            resourceId: patient.id,
            patientId: patient.id,
            metadata: { method: 'whatsapp_keyword' },
        });

        return { success: !!sent && !attentionError && !historyError };

    } catch {
        log.error('[OptOutHandler] Error processing opt-out', { patientId: patient?.id });
        return { success: false };
    }
}
