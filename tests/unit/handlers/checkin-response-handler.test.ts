import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../../helpers/supabase-mock-helper';
import { processCheckinResponse } from '@/ai/handlers/checkin-response-handler';
import { sendWhatsappMessage } from '@/lib/twilio';
import { applyGamificationPoints } from '@/lib/gamification-core';
import { addHealthMetricRecord } from '@/lib/health-metrics-store';

vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: vi.fn() }));
vi.mock('@/lib/gamification-core', () => ({ applyGamificationPoints: vi.fn() }));
vi.mock('@/lib/health-metrics-store', () => ({ addHealthMetricRecord: vi.fn() }));
vi.mock('@/lib/logger', () => ({ loggers: { ai: { debug: vi.fn() } } }));

const protocolId = '613a4a63-ed4b-4cbf-9c64-49fe98074032';
const weeklyCases = [
    { type: 'Pesagem Semanal - Fundamentos (Semana 1)', text: '85,5', weight: 85.5 },
    { type: 'Ades\u00e3o Semanal - Fundamentos (Semana 1)', text: 'A', weight: undefined },
    { type: 'Check-in Semanal - Fundamentos (Semana 1)', text: 'Peso: 85,5\nSemana: A', weight: 85.5 },
];

describe('Check-in outcome and weekly state', () => {
    const db = createMockSupabase();
    const patient = { id: 'patient-test', user_id: 'user-test' };
    const send = vi.mocked(sendWhatsappMessage);
    const points = vi.mocked(applyGamificationPoints);
    const metric = vi.mocked(addHealthMetricRecord);
    const run = (type: string, text: string) => processCheckinResponse(patient, text, type, 'whatsapp:+15550000000', db.mock);

    beforeEach(() => {
        vi.clearAllMocks();
        db.resetAll();
        db.mock.rpc.mockResolvedValue({ data: true, error: null });
        db.mockFrom('patient_protocols', { data: { protocol_id: protocolId, current_day: 1 }, error: null });
        db.mockFrom('patients', { data: { gamification: { totalPoints: 10 }, badges: [], total_points: 10 }, error: null });
        send.mockResolvedValue('SM-synthetic');
        points.mockResolvedValue({ success: true, message: 'Points recorded', pointsEarned: 15 });
        metric.mockResolvedValue({ success: true });
    });

    it.each(weeklyCases)('commits weekly state before confirming $type', async ({ type, text, weight }) => {
        expect(await run(type, text)).toEqual({ processed: true });
        expect(db.mock.rpc).toHaveBeenCalledOnce();
        const [name, args] = db.mock.rpc.mock.calls[0];
        expect(name).toBe('commit_patient_gamification');
        expect(args).toMatchObject({ p_patient_id: patient.id, p_expected: { totalPoints: 10 }, p_clear_checkin: true });
        if (weight === undefined) expect(args).not.toHaveProperty('p_weight_kg');
        else expect(args.p_weight_kg).toBe(weight);
        expect(db.mock.rpc.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
        expect(send).toHaveBeenCalledOnce();
        expect(db.mock.from('messages').insert).toHaveBeenCalledOnce();
        expect(points).not.toHaveBeenCalled();
        expect(metric).not.toHaveBeenCalled();
    });

    describe.each(weeklyCases)('$type', ({ type, text }) => {
        it.each(['patient_protocols', 'patients'])('stops on %s read failure', async table => {
            db.mockFrom(table, { data: null, error: { message: 'synthetic database failure' } });
            await expect(run(type, text)).rejects.toThrow();
            expect(db.mock.rpc).not.toHaveBeenCalled();
            expect(send).not.toHaveBeenCalled();
        });

        it.each(['patient_protocols', 'patients'])('stops when %s is missing', async table => {
            db.mockFrom(table, { data: null, error: null });
            await expect(run(type, text)).rejects.toThrow();
            expect(db.mock.rpc).not.toHaveBeenCalled();
            expect(send).not.toHaveBeenCalled();
        });

        it.each([
            { data: false, error: null },
            { data: null, error: { message: 'synthetic database failure' } },
        ])('does not confirm a failed transaction: %j', async result => {
            db.mock.rpc.mockResolvedValue(result);
            await expect(run(type, text)).rejects.toThrow('Weekly state');
            expect(send).not.toHaveBeenCalled();
            expect(db.mock.from('messages').insert).not.toHaveBeenCalled();
        });

        it('reports provider failure after the commit without replaying points or weight', async () => {
            send.mockResolvedValue(null);
            await expect(run(type, text)).rejects.toThrow('not accepted');
            expect(db.mock.rpc).toHaveBeenCalledOnce();
            expect(send).toHaveBeenCalledOnce();
            expect(db.mock.from('messages').insert).not.toHaveBeenCalled();
        });

        it('reports history failure after acceptance without repeating the send', async () => {
            db.mockFrom('messages', { data: null, error: { message: 'synthetic database failure' } });
            await expect(run(type, text)).rejects.toThrow('history');
            expect(db.mock.rpc).toHaveBeenCalledOnce();
            expect(send).toHaveBeenCalledOnce();
        });
    });

    it('does not award points again after a lower score followed by A', async () => {
        db.mockFrom('patients', { data: { gamification: {
            totalPoints: 110,
            weeklyProtocolScores: { [`${protocolId}:week:1`]: { protocolId, week: 1, score: 80, awardedPoints: 100 } },
        } }, error: null });
        await run(weeklyCases[1].type, 'A');
        expect(db.mock.rpc.mock.calls[0][1].p_updated.totalPoints).toBe(110);
        expect(db.mock.rpc.mock.calls[0][1].p_updated.weeklyProtocolScores[`${protocolId}:week:1`].awardedPoints).toBe(100);
        expect(send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('sem duplicar pontos'));
    });

    it('does not turn a legacy points failure into a consumed success', async () => {
        points.mockResolvedValue({ success: false, message: 'Storage failed', pointsEarned: 0 });
        await expect(run('Hidrata\u00e7\u00e3o', 'A')).rejects.toThrow('points were not confirmed');
        expect(send).not.toHaveBeenCalled();
    });

    it('does not claim to save a legacy weight when its write fails', async () => {
        metric.mockResolvedValue({ success: false, error: 'synthetic failure' });
        await expect(run('Peso', '85')).rejects.toThrow('weight was not saved');
        expect(points).toHaveBeenCalledOnce();
        expect(metric).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
    });

    it('does not confirm a zero-point reply until its context is saved', async () => {
        db.mockFrom('patients', { data: null, error: { message: 'synthetic database failure' } });
        await expect(run('Planejamento', 'B')).rejects.toThrow('context');
        expect(send).not.toHaveBeenCalled();
        expect(points).not.toHaveBeenCalled();
    });

    it('clears a zero-point check-in before its acknowledgement', async () => {
        expect(await run('Planejamento', 'B')).toEqual({ processed: true });
        const update = db.mock.from('patients').update;
        expect(update).toHaveBeenCalledWith({ last_checkin_type: null, last_checkin_at: null });
        expect(update.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
        expect(points).not.toHaveBeenCalled();
    });

    it('propagates failure of a format reminder instead of consuming the message', async () => {
        send.mockResolvedValue(null);
        await expect(run(weeklyCases[0].type, 'invalid')).rejects.toThrow('not accepted');
        expect(db.mock.rpc).not.toHaveBeenCalled();
    });

    it('still delegates ordinary conversation without a matched response', async () => {
        expect(await run('Hidrata\u00e7\u00e3o', 'Como funciona o programa?')).toEqual({ processed: false });
        expect(send).not.toHaveBeenCalled();
        expect(db.mock.rpc).not.toHaveBeenCalled();
        expect(points).not.toHaveBeenCalled();
    });
});
