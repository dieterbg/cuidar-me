export type SementeWhatsAppKind = 'semente_tip' | 'semente_invite';

export const SEMENTE_PREMIUM_INVITE = 'Quer transformar esse primeiro passo em uma rotina? No Premium do Cuidar.me, você recebe check-ins e um resumo do seu progresso toda semana. Veja como funciona o Premium. Para parar de receber mensagens no WhatsApp, responda SAIR.';

export function getSementeTemplateSid(kind: SementeWhatsAppKind) {
    const sid = (kind === 'semente_tip'
        ? process.env.TWILIO_PROTOCOL_DICA_SID
        : process.env.TWILIO_SEMENTE_PREMIUM_INVITE_SID)?.trim();
    return sid && /^HX[0-9a-f]{32}$/i.test(sid) ? sid : undefined;
}
