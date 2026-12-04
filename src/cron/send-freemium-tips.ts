import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { loggers } from '@/lib/logger';
import { getSementeTemplateSid, SEMENTE_PREMIUM_INVITE } from '@/lib/semente-whatsapp';
import { formatInTimeZone } from 'date-fns-tz';

const TIPS = [
    'Escolha um hábito simples que caiba na sua rotina. Marque no calendário os dias em que conseguiu praticá-lo. No fim da semana, veja o que ajudou e o que ficou difícil.',
    'Pense em um hábito que você quer repetir. Combine com uma atividade que já faz, como depois do café da manhã. Isso facilita lembrar na hora certa.',
    'Se um hábito ficou difícil de encaixar, experimente uma versão menor nesta semana. Escolha um momento que já faça sentido na sua rotina.',
    'Reserve um minuto para lembrar o que funcionou na semana passada. Escolha um pequeno passo que você gostaria de repetir nos próximos dias.',
];

export async function sendFreemiumTips() {
    const now = new Date();
    const [day, hour] = formatInTimeZone(now, 'America/Sao_Paulo', 'yyyy-MM-dd HH').split(' ');
    const idle = { success: true, scheduled: 0, tips: 0, invites: 0, processed: 0, error: null };
    if (hour !== '08') return idle;

    const tipSid = getSementeTemplateSid('semente_tip');
    if (!tipSid) return idle;

    const monthIndex = now.getUTCFullYear() * 12 + now.getUTCMonth();
    try {
        const { data, error } = await createServiceRoleClient().rpc('enqueue_semente_whatsapp', {
            p_day: day,
            p_tip: TIPS[monthIndex % TIPS.length],
            p_invite: getSementeTemplateSid('semente_invite') ? SEMENTE_PREMIUM_INVITE : null,
        });
        if (error || typeof data?.tips !== 'number' || typeof data?.invites !== 'number') {
            throw new Error('Unable to enqueue Semente campaign');
        }
        return { ...idle, scheduled: data.tips + data.invites, tips: data.tips, invites: data.invites };
    } catch (error) {
        loggers.cron.error('[Semente] Falha ao agendar mensagens', error);
        return { ...idle, success: false, failed: 1, error: 'Não foi possível agendar as mensagens do Semente.' };
    }
}
