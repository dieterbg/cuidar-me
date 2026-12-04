export type OnboardingStep = 'welcome' | 'complete';
const PLAN_NAMES = { freemium: 'Semente', premium: 'Premium', vip: 'Concierge' };
const CONFIRMATIONS = new Set(['sim', 'vamos', 'vamos la', 'ok', 'pode', 'bora', 'comecar']);
export type OnboardingState = {
    patient_id: string;
    step: OnboardingStep;
    plan: 'freemium' | 'premium' | 'vip';
    data: {
        preferredTime?: 'morning' | 'afternoon' | 'night';
    };
    completed_at?: string;
};

/**
 * Retorna a mensagem para o passo atual do onboarding
 * Alinhado com tests/unit/onboarding.test.ts (ONB-01 a ONB-05)
 */
export function getStepMessage(
    step: OnboardingStep,
    plan: 'freemium' | 'premium' | 'vip' = 'freemium',
    data: OnboardingState['data'] = {},
    firstName: string = 'Paciente',
    fullMessage: boolean = true
): string {
    switch (step) {
        case 'welcome':
            const planEmoji = plan === 'premium' ? '💎' : plan === 'vip' ? '⭐' : '🌱';
            const planName = PLAN_NAMES[plan];
            return `Olá, ${firstName}! 👋

Bem-vindo ao Cuidar.me! Você está no plano ${planName} ${planEmoji}.

Vamos começar? Responda "Sim" para iniciar ou "Não" para cancelar seu cadastro.`;


        case 'complete':
            if (plan === 'freemium') {
                return 'Confirmação recebida! No portal, você pode ativar as dicas do Semente e receber até duas mensagens da campanha a cada 30 dias.';
            }

            return `Confirmação recebida! Quando seu protocolo ${PLAN_NAMES[plan]} estiver ativo, você receberá os contatos de acompanhamento ao longo de cada semana.`;

        default:
            return 'Próximo passo...';
    }
}

/**
 * Processa a resposta do usuário e atualiza o estado
 */
export function processStepResponse(
    step: OnboardingStep,
    response: string,
    currentData: OnboardingState['data']
): { data: OnboardingState['data']; error?: string } {
    const data = { ...currentData };
    const normalizedResponse = response.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[.!?]+$/u, '').trim();

    try {
        switch (step) {
            case 'welcome':
                if (normalizedResponse === 'nao') {
                    return { data, error: 'CANCEL_ONBOARDING' };
                }
                if (!CONFIRMATIONS.has(normalizedResponse)) {
                    return { data, error: 'Por favor, responda "Sim" para começar ou "Não" para cancelar.' };
                }
                break;

        }

        return { data };
    } catch (e) {
        return { data, error: 'Erro ao processar. Pode repetir?' };
    }
}

export function getWelcomeTemplateSid() {
    const sid = process.env.TWILIO_WELCOME_TEMPLATE_SID?.trim();
    return sid && /^HX[0-9a-f]{32}$/i.test(sid) ? sid : undefined;
}

/**
 * Define qual é o próximo passo do fluxo
 */
export function getNextStep(
    currentStep: OnboardingStep,
    plan: 'freemium' | 'premium' | 'vip' = 'freemium',
    data: OnboardingState['data'] = {}
): OnboardingStep {
    return 'complete';
}
