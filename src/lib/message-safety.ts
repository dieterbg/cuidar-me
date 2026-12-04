const OPT_OUT_WORDS = new Set(['sair', 'stop', 'cancelar', 'parar', 'unsubscribe']);

export function isOptOutMessage(text: string): boolean {
    return OPT_OUT_WORDS.has(text.trim().toLowerCase().replace(/[.!?]+$/u, '').trim());
}

export function isUrgentMessage(text: string): boolean {
    const normalized = text.normalize('NFD').replace(/\p{M}/gu, '');
    const patterns = [
        /dor.{0,15}(peito|braco|cabeca\s+forte|torax)/i,
        /desmai|desfale|\bapaguei\b|\b(?:ele|ela|pessoa)\s+apagou\b|perd.{0,10}(consciencia|sentidos)/i,
        /suicid|me\s+mat|nao\s+aguento\s+mais|nao\s+vejo\s+saida|quero\s+sumir/i,
        /nao\s+consigo\s+respir|falta\s+de\s+ar|sufoc/i,
        /reacao.{0,15}(medicamento|alergi|remedio)/i,
        /visao\s+(escurec|embara)|quase\s+desmaiei/i,
        /tremed?eira|suando\s+frio|convuls/i,
        /inchaco.{0,15}(lingua|garganta|rosto)/i,
    ];
    return patterns.some(pattern => pattern.test(normalized));
}
