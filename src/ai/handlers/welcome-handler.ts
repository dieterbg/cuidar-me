// Internal handler; the authenticated incoming worker is the entry point.

import { SupabaseClient } from '@supabase/supabase-js';
import { sendWhatsappMessage } from '@/lib/twilio';
import type { Patient } from '@/lib/types';
import { loggers } from '@/lib/logger';

/**
 * Envia mensagem de boas-vindas proativa baseada no plano do paciente
 */
export async function sendWelcomeMessage(
    patient: Patient,
    supabase: SupabaseClient
): Promise<{ success: boolean; error?: string }> {
    try {
        loggers.ai.info('[WelcomeHandler] Sending welcome message', {
            patientId: patient.id,
            plan: patient.plan,
        });

        let message = '';

        // 1. Lógica para FREEMIUM
        if (patient.plan === 'freemium') {
            message = `Olá ${patient.fullName.split(' ')[0]}! 👋 Bem-vindo(a) ao Cuidar.me.

Sou sua assistente de saúde pessoal. 🤖

Estou aqui para te ajudar a ter uma vida mais saudável. Como você está no plano **Gratuito**, você tem acesso a:
✅ Dicas de saúde básicas
✅ Acompanhamento de peso

⚠️ **Dica Importante:** Para eu conseguir te ajudar melhor, preciso que você complete seu perfil no nosso site:
https://clinicadornelles.com.br/portal/profile

Se quiser conhecer os planos de acompanhamento, acesse https://www.clinicadornelles.com.br/portal/plans.`;
        }

        // 2. Lógica para PREMIUM / VIP
        else {
            // Verificar se já tem protocolo ativo
            const { data: activeProtocol } = await supabase
                .from('patient_protocols')
                .select('*, protocol:protocols(name)')
                .eq('patient_id', patient.id)
                .eq('is_active', true)
                .single();

            if (activeProtocol) {
                message = `Olá ${patient.fullName.split(' ')[0]}! 👋 Que bom ter você aqui no Cuidar.me.

Sou sua assistente de saúde pessoal e vou te acompanhar no seu protocolo **${activeProtocol.protocol.name}**. 🚀

Você receberá mensagens de acompanhamento ao longo de cada semana.

Para começarmos bem, certifique-se de que seu perfil está completo no site:
https://clinicadornelles.com.br/portal/profile

Vamos juntos nessa jornada! 💪`;
            } else {
                message = `Olá ${patient.fullName.split(' ')[0]}! 👋 Bem-vindo(a) ao Cuidar.me Premium! 🌟

Sou sua assistente de saúde pessoal. A clínica ainda precisa ativar seu protocolo.

Você pode acompanhar a situação do seu protocolo no portal:
https://www.clinicadornelles.com.br/portal/journey`;
            }
        }

        // Enviar mensagem
        const sent = await sendWhatsappMessage(patient.whatsappNumber, message);
        if (!sent) return { success: false, error: 'Welcome message was not accepted' };

        // Registrar mensagem no histórico
        const { error: historyError } = await supabase.from('messages').insert({
            patient_id: patient.id,
            sender: 'system',
            text: message,
        });
        if (historyError) throw historyError;

        return { success: true };

    } catch {
        loggers.ai.error('[WelcomeHandler] Error sending welcome message', {
            patientId: patient.id,
        });
        return { success: false, error: 'Welcome message processing failed' };
    }
}
