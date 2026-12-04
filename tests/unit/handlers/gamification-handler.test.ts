import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleProtocolGamification } from '@/ai/handlers/gamification-handler';

// Mocks
vi.mock('@/lib/twilio', () => ({
    sendWhatsappMessage: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/lib/data', () => ({
    protocols: [{
        id: 'p1',
        messages: [{
            day: 1,
            title: 'Beber Água',
            message: 'Você bebeu água hoje?',
            gamification: {
                points: 10,
                perspectives: {
                    'positive': { keywords: ['sim', 'bebi'], response: 'Boa!' }
                }
            }
        }]
    }],
    mandatoryGamificationSteps: []
}));

vi.mock('@/ai/protocol-response-processor', () => ({
    isGamificationCheckin: vi.fn().mockReturnValue(true),
    extractPerspective: vi.fn().mockReturnValue('positive'),
    calculatePoints: vi.fn().mockReturnValue(10),
    getActionType: vi.fn().mockReturnValue('hydration'),
    generateConfirmationMessage: vi.fn().mockReturnValue('Ganhou 10 pontos!'),
    processNumericResponse: vi.fn().mockReturnValue({ isValid: false }),
}));

vi.mock('@/lib/gamification-core', () => ({
    applyQuickAction: vi.fn().mockResolvedValue({ success: true }),
    applyGamificationPoints: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/lib/level-system', () => ({
    getStreakMultiplier: vi.fn().mockReturnValue(1),
}));

describe('GamificationHandler', () => {
    // Create a fully chainable Supabase mock
    const createMockSupabase = () => {
        const chain: any = {};
        const methods = ['from', 'select', 'insert', 'update', 'eq', 'order', 'limit'];
        for (const method of methods) {
            chain[method] = vi.fn(() => chain);
        }
        // Default terminal operations
        chain.single = vi.fn(async () => ({ data: null }));
        chain.maybeSingle = vi.fn(async () => ({ data: null }));

        // Make the chain itself thenable
        chain.then = (resolve: any) => resolve({
            data: [{
                text: 'Você bebeu água hoje?',
                metadata: { isGamification: true, checkinTitle: 'Beber Água' }
            }]
        });

        return chain;
    };

    const mockPatient = { id: '123', user_id: 'u1', whatsapp_number: '5511999999999', gamification: { streak: { currentStreak: 5 } } };
    const mockProtocol = { protocol: { id: 'p1' }, current_day: 1 };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should process valid gamification response', async () => {
        const mockSupabase = createMockSupabase();

        const result = await handleProtocolGamification(
            mockPatient,
            mockProtocol,
            'Sim, bebi água',
            '5511999999999',
            mockSupabase
        );

        expect(result).toBe(true);
        const { sendWhatsappMessage } = await import('@/lib/twilio');
        expect(sendWhatsappMessage).toHaveBeenCalledWith('5511999999999', expect.stringContaining('10 pontos'));
        expect(mockSupabase.from).toHaveBeenCalledWith('messages');
    });

    it('should ignore non-gamification response', async () => {
        const { isGamificationCheckin } = await import('@/ai/protocol-response-processor');
        (isGamificationCheckin as any).mockReturnValueOnce(false);

        const mockSupabase = createMockSupabase();

        const result = await handleProtocolGamification(
            mockPatient,
            mockProtocol,
            'algum texto',
            '5511999999999',
            mockSupabase
        );

        expect(result).toBe(false);
    });

    it('should return false if no protocol step matches context', async () => {
        const mockSupabase = createMockSupabase();
        mockSupabase.then = (resolve: any) => resolve({
            data: [{ text: 'Outra coisa', metadata: {} }]
        });

        const result = await handleProtocolGamification(
            mockPatient,
            mockProtocol,
            'Sim',
            '5511999999999',
            mockSupabase
        );

        expect(result).toBe(false);
    });

    it('propagates points failure instead of consuming the check-in', async () => {
        const { applyGamificationPoints } = await import('@/lib/gamification-core');
        const { sendWhatsappMessage } = await import('@/lib/twilio');
        vi.mocked(applyGamificationPoints).mockResolvedValueOnce({ success: false, message: 'Storage failed', pointsEarned: 0 });
        await expect(handleProtocolGamification(mockPatient, mockProtocol, 'Sim', '5511999999999', createMockSupabase()))
            .rejects.toThrow('points were not confirmed');
        expect(sendWhatsappMessage).not.toHaveBeenCalled();
    });

    it('does not save a reply when the provider has not accepted it', async () => {
        const { sendWhatsappMessage } = await import('@/lib/twilio');
        vi.mocked(sendWhatsappMessage).mockResolvedValueOnce(null);
        const db = createMockSupabase();
        await expect(handleProtocolGamification(mockPatient, mockProtocol, 'Sim', '5511999999999', db))
            .rejects.toThrow('not accepted');
        expect(db.insert).not.toHaveBeenCalled();
    });

    it('stops when the stored message context cannot be read', async () => {
        const { applyGamificationPoints } = await import('@/lib/gamification-core');
        const db = createMockSupabase();
        db.then = (resolve: any) => resolve({ data: null, error: { message: 'synthetic failure' } });
        await expect(handleProtocolGamification(mockPatient, mockProtocol, 'Sim', '5511999999999', db))
            .rejects.toThrow('context is unavailable');
        expect(applyGamificationPoints).not.toHaveBeenCalled();
    });

    it('reports a failed history write without repeating an accepted message', async () => {
        const { sendWhatsappMessage } = await import('@/lib/twilio');
        const db = createMockSupabase();
        db.insert.mockResolvedValueOnce({ data: null, error: { message: 'synthetic failure' } });
        await expect(handleProtocolGamification(mockPatient, mockProtocol, 'Sim', '5511999999999', db))
            .rejects.toThrow('history was not saved');
        expect(sendWhatsappMessage).toHaveBeenCalledOnce();
    });
});
