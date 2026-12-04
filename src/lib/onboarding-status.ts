export const welcomeStatusText: Record<string, string> = {
    pending: 'A mensagem de boas-vindas está na fila do WhatsApp.',
    processing: 'O sistema está enviando a mensagem de boas-vindas.',
    accepted: 'O WhatsApp aceitou a mensagem. A confirmação de entrega está pendente.',
    delivered: 'A mensagem de boas-vindas foi entregue pelo WhatsApp.',
    completed: 'A confirmação pelo WhatsApp foi concluída.',
    failed: 'A mensagem de boas-vindas falhou no envio.',
    cancelled: 'O envio da mensagem de boas-vindas foi cancelado.',
    unknown: 'A clínica precisa conferir o resultado do envio.',
    review: 'A clínica precisa conferir o envio anterior.',
};

export async function requestWhatsAppWelcome(patientId: string) {
    const response = await fetch('/api/onboarding/initiate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patientId }),
    });
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(data.error || 'Não foi possível agendar as boas-vindas.');
    return welcomeStatusText[data.state] ?? 'Status das boas-vindas registrado.';
}
