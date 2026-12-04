// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { genkit, z } from 'genkit';
import { disableGenkitOTelInitialization } from 'genkit/tracing';
import { toJsonSchema } from '@genkit-ai/core';
import { zodResolver } from '@hookform/resolvers/zod';
import { ClinicalSummaryInputSchema, LabExtractionInputSchema } from '@/lib/clinical-ai-input';
import { GenerateChatbotReplyInputSchema, GenerateChatbotReplyOutputSchema } from '@/lib/types';
import { ExtractLabResultsOutputSchema } from '@/lib/lab-results-safety';

// Real SDK and resolver, but no provider plugin, API credentials, telemetry or model calls.
const globals = globalThis as typeof globalThis & { __GENKIT_DISABLE_GENKIT_OTEL_INITIALIZATION?: boolean };
const previousTelemetryFlag = globals.__GENKIT_DISABLE_GENKIT_OTEL_INITIALIZATION;
beforeAll(() => {
    vi.stubEnv('GENKIT_ENV', 'prod');
    vi.stubEnv('ENABLE_FIREBASE_MONITORING', 'false');
    disableGenkitOTelInitialization();
});
afterAll(() => {
    if (previousTelemetryFlag === undefined) delete globals.__GENKIT_DISABLE_GENKIT_OTEL_INITIALIZATION;
    else globals.__GENKIT_DISABLE_GENKIT_OTEL_INITIALIZATION = previousTelemetryFlag;
    vi.unstubAllEnvs();
});

const validSummary = {
    patientName: 'Teste', plan: 'premium', metrics: [{ date: '2026-11-16', weight: null }],
    recentMessages: [], attentionRequests: [],
};

describe('Installed Genkit / Zod contract', () => {
    it('preserves lab output bounds through the actual JSON Schema converter', () => {
        expect(toJsonSchema({ schema: ExtractLabResultsOutputSchema })).toMatchObject({
            properties: { alerts: { type: 'array', maxItems: 32 }, error: { maxLength: 400 } },
        });
    });

    it('supports nullable lab readings while rejecting negative numeric outputs in the real SDK', async () => {
        const local = genkit({ plugins: [], promptDir: null });
        const flow = local.defineFlow({ name: 'contractLabOutput', inputSchema: z.boolean(),
            outputSchema: ExtractLabResultsOutputSchema }, valid => ({ success: true,
                extractedData: { glucoseFasting: valid ? 90 : -1, tsh: null } }));
        expect(await flow(true)).toEqual({ success: true, extractedData: { glucoseFasting: 90, tsh: null } });
        await expect(flow(false)).rejects.toThrow();
    });

    it('preserves clinical collection bounds in the actual JSON Schema converter', () => {
        expect(toJsonSchema({ schema: ClinicalSummaryInputSchema })).toMatchObject({
            type: 'object', properties: {
                metrics: { type: 'array', maxItems: 10 },
                recentMessages: { type: 'array', maxItems: 30 },
                attentionRequests: { type: 'array', maxItems: 5 },
            },
        });
        expect(toJsonSchema({ schema: LabExtractionInputSchema })).toMatchObject({
            properties: { imageBase64: { maxLength: 10_000_000 }, patientComorbidities: { maxItems: 50 } },
        });
    });

    it('preserves chatbot input bounds in the actual converter', () => {
        expect(toJsonSchema({ schema: GenerateChatbotReplyInputSchema })).toMatchObject({
            properties: { patientMessage: { maxLength: 16000 }, history: { maxItems: 20 } },
        });
    });

    it('runs a local SDK flow with the real clinical schema, keeping nullable and optional fields', async () => {
        const local = genkit({ plugins: [], promptDir: null });
        const flow = local.defineFlow({ name: 'contractValidSummary', inputSchema: ClinicalSummaryInputSchema,
            outputSchema: z.object({ summary: z.string() }) }, input => ({ summary: `${input.patientName}:${input.metrics[0].weight}` }));
        expect(await flow(validSummary)).toEqual({ summary: 'Teste:null' });
    });

    it('rejects invalid clinical input before the local flow callback', async () => {
        const local = genkit({ plugins: [], promptDir: null });
        const handler = vi.fn(() => ({ summary: 'Teste' }));
        const flow = local.defineFlow({ name: 'contractInvalidSummary', inputSchema: ClinicalSummaryInputSchema,
            outputSchema: z.object({ summary: z.string() }) }, handler);
        await expect(flow({ ...validSummary, metrics: Array(11).fill(validSummary.metrics[0]) })).rejects.toThrow();
        expect(handler).not.toHaveBeenCalled();
    });

    it('validates real chatbot output contracts through the SDK', async () => {
        const local = genkit({ plugins: [], promptDir: null });
        const flow = local.defineFlow({ name: 'contractChatOutput', inputSchema: z.boolean(),
            outputSchema: GenerateChatbotReplyOutputSchema }, valid => ({ decision: 'reply' as const,
                chatbotReply: valid ? 'Resposta de teste' : 'a'.repeat(4001) }));
        expect(await flow(true)).toEqual({ decision: 'reply', chatbotReply: 'Resposta de teste' });
        await expect(flow(false)).rejects.toThrow();
    });

    it('keeps the installed form resolver compatible with Zod optional and nullable fields', async () => {
        const resolver = zodResolver(ClinicalSummaryInputSchema);
        const result = await resolver(validSummary, undefined, { fields: {}, shouldUseNativeValidation: false });
        expect(result.errors).toEqual({});
        expect(result.values).toEqual(validSummary);
    });

    it('maps schema errors to resolver fields without accepting invalid data', async () => {
        const resolver = zodResolver(ClinicalSummaryInputSchema);
        const result = await resolver({ ...validSummary, patientName: 'a'.repeat(201) }, undefined,
            { fields: {}, shouldUseNativeValidation: false });
        expect(result.values).toEqual({});
        expect(result.errors.patientName?.type).toBe('too_big');
    });
});
