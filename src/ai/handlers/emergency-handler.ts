import { SupabaseClient } from '@supabase/supabase-js';
import { sendWhatsappMessage } from '@/lib/twilio';

/**
 * Processa emergências - Escala imediatamente
 */
export async function handleEmergency(
    patient: any,
    messageText: string,
    whatsappNumber: string,
    supabase: SupabaseClient,
    messageSid?: string,
): Promise<{ success: boolean }> {
    console.log('[EMERGENCY] Escalating immediately');

    // Do not wait for an LLM to create a safety-critical task.
    const { data: requestId, error: alertError } = await supabase.rpc('register_whatsapp_emergency', {
        p_patient_id: patient.id,
        p_message_sid: messageSid ?? null,
        p_text: messageText,
    });
    const registered = !alertError && typeof requestId === 'string' && !!requestId;
    const reply = 'Esta conversa nao e um servico de emergencia. Se houver risco imediato, procure atendimento de urgencia agora. ' +
        (registered
            ? 'Seu relato foi registrado como prioritario para revisao da equipe, sem garantia de resposta imediata.'
            : 'Nao consegui confirmar o registro para a equipe. Entre em contato diretamente com a clinica.');
    const sent = await sendWhatsappMessage(whatsappNumber, reply, { purpose: 'safety' });
    if (sent) {
        const { error: messageError } = await supabase.from('messages').insert({
            patient_id: patient.id,
            sender: 'me',
            text: reply,
        });
        if (messageError) return { success: false };
    }

    return { success: registered && !!sent };
}
