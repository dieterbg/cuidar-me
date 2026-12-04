import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    flowEntry: vi.fn(), generate: vi.fn(), prompt: vi.fn(),
}));
vi.mock('@/ai/genkit', () => ({ ai: {
    defineFlow: (_config: unknown, handler: (input: unknown) => unknown) => async (input: unknown) => {
        mocks.flowEntry(input);
        return handler(input);
    },
    generate: mocks.generate,
    definePrompt: () => mocks.prompt,
} }));

import { generateClinicalSummary } from '@/ai/flows/generate-clinical-summary';
import { extractLabResults } from '@/ai/flows/extract-lab-results';

describe('Internal clinical flow entrypoints', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.generate.mockResolvedValue({ text: 'Resumo de teste' });
        mocks.prompt.mockResolvedValue({ output: { success: true, extractedData: { glucoseFasting: 90 } } });
    });

    it('keeps the summary result contract for valid data', async () => {
        expect(await generateClinicalSummary({ patientName: 'Teste', plan: 'premium', metrics: [], recentMessages: [], attentionRequests: [] }))
            .toEqual({ summary: 'Resumo de teste' });
        expect(mocks.generate).toHaveBeenCalledOnce();
    });

    it('blocks oversized summary inputs before entering Genkit', async () => {
        await expect(generateClinicalSummary({ patientName: 'Teste', plan: 'premium', metrics: new Array(11), recentMessages: [], attentionRequests: [] }))
            .rejects.toThrow('collection limits');
        expect(mocks.flowEntry).not.toHaveBeenCalled();
        expect(mocks.generate).not.toHaveBeenCalled();
    });

    it('keeps the lab result contract for valid data', async () => {
        expect(await extractLabResults({ imageBase64: 'YWJj', patientId: 'p1' }))
            .toEqual({ success: true, extractedData: { glucoseFasting: 90 } });
    });

    it('blocks oversized comorbidities before Genkit or the model', async () => {
        await expect(extractLabResults({ imageBase64: 'YWJj', patientId: 'p1', patientComorbidities: new Array(51) }))
            .rejects.toThrow('collection limits');
        expect(mocks.flowEntry).not.toHaveBeenCalled();
        expect(mocks.prompt).not.toHaveBeenCalled();
    });

    it('does not send an oversized image to Genkit', async () => {
        await expect(extractLabResults({ imageBase64: 'a'.repeat(10_000_001), patientId: 'p1' })).rejects.toThrow();
        expect(mocks.flowEntry).not.toHaveBeenCalled();
        expect(mocks.prompt).not.toHaveBeenCalled();
    });

    it('does not expose provider exceptions in lab results or console logs', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.prompt.mockRejectedValueOnce(new Error('SENSITIVE_IMAGE_OR_PROVIDER_SECRET'));
        try {
            const result = await extractLabResults({ imageBase64: 'YWJj', patientId: 'p1' });
            expect(result.success).toBe(false);
            expect(result.error).toBe('Erro ao processar imagem. Tente novamente mais tarde.');
            expect(JSON.stringify(log.mock.calls)).not.toContain('SENSITIVE');
        } finally { log.mockRestore(); }
    });
});
