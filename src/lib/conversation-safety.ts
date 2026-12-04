function normalize(text: string): string {
    return text.normalize('NFKD').replace(/[\u0300-\u036f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
        .toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Accept a complete self-report, not a number inferred by the model from prose. */
export function parseDirectWeightReport(text: string): number | null {
    const normalized = normalize(text);
    if (normalized.length > 100) return null;
    const amount = '(\\d{2,3}(?:[.,]\\d{1,2})?)';
    const unit = '(?:kg|quilos?|quilogramas?)';
    const patterns = [
        new RegExp(`^(?:meu )?peso(?: (?:de )?hoje| atual)?\\s*(?::|e|eh)?\\s*${amount}\\s*${unit}?[.!]?$`),
        new RegExp(`^(?:eu )?(?:estou pesando|peso|pesei hoje|hoje pesei)\\s+${amount}\\s*${unit}?[.!]?$`),
        new RegExp(`^${amount}\\s*${unit}[.!]?$`),
    ];
    for (const pattern of patterns) {
        const match = normalized.match(pattern);
        if (match) {
            const weight = Number(match[1].replace(',', '.'));
            return Number.isFinite(weight) && weight >= 30 && weight <= 300 ? weight : null;
        }
    }
    return null;
}

export function isReminderOrSchedulingRequest(text: string): boolean {
    const normalized = normalize(text);
    return /\b(lembret\w*|lembre\w*|lembrar\w*|agend\w*|remind\w*|schedul\w*)\b/.test(normalized)
        || /\b(?:des|re)?mar[qc]\w*\b.{0,60}\b(consulta|horario|exame|retorno)\b/.test(normalized);
}

export function isTeamContactRequest(text: string): boolean {
    return /^(?:por favor[, ]+)?(?:(?:quero|preciso|gostaria de) falar com|(?:pode |poderia )?(?:avise|avisar|chame|chamar|notifique|notificar)) (?:a |o )?(?:equipe|medica|medico|doutora|doutor|dra\.? bruna|clinica)[.!]?$/.test(normalize(text));
}

/** Defense in depth for free prose, not a semantic proof or a prompt-injection firewall. */
export function hasOperationalClaim(text: string): boolean {
    const normalized = normalize(text).replace(/[*_`~]/g, '');
    return /\b(registr\w*|salv\w*|anot\w*|agend\w*|program\w*|marcad\w*|marquei|notifi\w*|avis\w*|encaminh\w*|comuniqu\w*|acion\w*|atualiz\w*|adicion\w*|inclu\w*|lancei|contabiliz\w*|confirm\w*|credit\w*|resgat\w*|conced\w*|debit\w*|cancel\w*|remov\w*|exclu\w*)\b/.test(normalized)
        || /\b(lembret\w*|prontuario|coins|pontos|saldo|badges|premios|recompensas|alerta|solicitacao)\b/.test(normalized)
        || /\b(saved|recorded|logged|scheduled|booked|notified|informed|forwarded|updated|reminder|credited|redeemed)\b/.test(normalized)
        || /\b(equipe|doutor\w*|dra|medic\w*|team|doctor)\b.{0,100}\b(ciente|recebeu|leu|viu|respond\w*|retorn\w*|contat\w*|aware|received|read|reply|respond)\b/.test(normalized)
        || /\b(vou|vamos|irei|iremos)\b.{0,40}\b(lembr\w*|enviar|mandar|avisar|chamar)\b/.test(normalized);
}

export const REMINDER_NOT_SCHEDULED = 'Nenhum lembrete ou consulta foi agendado por esta conversa. O agendamento automatico ainda nao esta disponivel aqui. Para consultas, confirme diretamente com a clinica; para um lembrete pessoal, use a agenda do seu celular.';
export const METRIC_NOT_RECORDED = 'Nao registrei uma nova metrica de saude nesta resposta. Para informar seu peso atual, envie uma mensagem como "Meu peso hoje e 85,5 kg". Para adesao, responda ao check-in semanal do seu protocolo. Outros dados precisam ser revisados pela equipe.';
export const NO_OPERATION_CONFIRMED = 'Nao fiz alteracoes nos seus dados de saude, pontos ou agendamentos, nem abri uma solicitacao para a equipe nesta resposta. Posso ajudar com informacoes gerais do app; para pedir revisao humana, escreva "quero falar com a equipe".';
export const TEAM_REQUEST_RECORDED = 'Seu relato foi registrado para revisao da equipe. Isso nao confirma leitura nem garante prazo de resposta. Esta conversa nao e um servico de emergencia.';
