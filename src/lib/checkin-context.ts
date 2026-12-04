export function isWeeklyProtocolCheckin(type: string): boolean {
    return /^(Check-in Semanal|Pesagem Semanal|Ades\u00e3o Semanal)(?:\s|$)/.test(type);
}

export function checkinResponseWindowMs(type: string): number {
    return (isWeeklyProtocolCheckin(type) ? 72 : 2) * 60 * 60 * 1000;
}
