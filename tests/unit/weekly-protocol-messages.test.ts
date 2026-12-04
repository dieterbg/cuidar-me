import { describe, expect, it } from 'vitest';
import {
    buildWeeklyStarProgress,
    buildWeeklySummaryMessage,
    calculateWeeklyScore,
    getWeeklyProtocolMessages,
} from '@/lib/data/weekly-protocol-messages';
import { checkinResponseWindowMs } from '@/lib/checkin-context';

const FUNDAMENTOS_ID = '613a4a63-ed4b-4cbf-9c64-49fe98074032';
const PERFORMANCE_ID = '63e69258-ca73-4a6f-bd64-13031fa140f2';

describe('weekly protocol messages', () => {
    it('does not claim a missing weight was recorded', () => {
        const message = buildWeeklySummaryMessage({ protocolId: FUNDAMENTOS_ID, week: 1, score: 100, adherence: 'A', weightKg: null });
        expect(message).toContain('Peso ainda nao informado');
        expect(message).not.toContain('Peso registrado: sim');
        expect(message).toContain('autopercepcao');
    });

    it('gives all generated weekly check-in types 72 hours', () => {
        for (const message of getWeeklyProtocolMessages(FUNDAMENTOS_ID, 7).filter(item => ['weekly_weight', 'weekly_adherence'].includes(item.role))) {
            expect(checkinResponseWindowMs(message.title)).toBe(72 * 60 * 60 * 1000);
        }
        expect(checkinResponseWindowMs('Hidratacao')).toBe(2 * 60 * 60 * 1000);
    });
    it('creates at most four messages per week', () => {
        const messages = getWeeklyProtocolMessages(FUNDAMENTOS_ID, 90);

        // 13 weeks * 4 messages/week = 52 messages total
        expect(messages).toHaveLength(52);
        expect(messages.filter(message => message.role === 'weekly_weight')).toHaveLength(13);
        expect(messages.filter(message => message.role === 'weekly_adherence')).toHaveLength(13);
        expect(messages.filter(message => message.role === 'education')).toHaveLength(13);
        expect(messages.filter(message => message.role === 'weekly_summary')).toHaveLength(13);
    });

    it('keeps weekly scoring predictable and achievable', () => {
        expect(calculateWeeklyScore({ weightKg: 84.7, adherence: 'A' }).score).toBe(100);
        expect(calculateWeeklyScore({ weightKg: 84.7, adherence: 'B' }).score).toBe(90);
        expect(calculateWeeklyScore({ weightKg: 84.7, adherence: 'C' }).score).toBe(80);
    });

    it('uses protocol-specific star focus', () => {
        const fundamentos = buildWeeklyStarProgress(FUNDAMENTOS_ID, 1, 'A');
        const performance = buildWeeklyStarProgress(PERFORMANCE_ID, 1, 'A');

        expect(fundamentos.hidratacao.current).toBe(5);
        expect(fundamentos.movimento.current).toBe(3);
        expect(performance.movimento.current).toBe(5);
        expect(performance.hidratacao.current).toBe(3);
    });
});
