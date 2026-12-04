import { z } from 'zod';

// Match the authorized action's query windows; never silently truncate clinical context.
export const CLINICAL_SUMMARY_LIMITS = { metrics: 10, recentMessages: 30, attentionRequests: 5 } as const;
export const MAX_LAB_IMAGE_BASE64_CHARS = 10_000_000;
export const MAX_PATIENT_COMORBIDITIES = 50;

export const ClinicalSummaryInputSchema = z.object({
    patientName: z.string().max(200),
    plan: z.string().max(32),
    protocolName: z.string().max(200).optional(),
    protocolDay: z.number().optional(),
    level: z.string().max(32).optional(),
    totalPoints: z.number().optional(),
    metrics: z.array(z.object({
        date: z.string().max(64),
        weight: z.number().nullable().optional(),
        mealCheckin: z.string().max(4000).nullable().optional(),
    })).max(CLINICAL_SUMMARY_LIMITS.metrics),
    recentMessages: z.array(z.object({
        sender: z.string().max(32),
        text: z.string().max(16000),
        timestamp: z.string().max(64).optional(),
    })).max(CLINICAL_SUMMARY_LIMITS.recentMessages),
    attentionRequests: z.array(z.object({
        reason: z.string().max(2000),
        aiSummary: z.string().max(16000),
        createdAt: z.string().max(64).optional(),
    })).max(CLINICAL_SUMMARY_LIMITS.attentionRequests),
});

export const LabExtractionInputSchema = z.object({
    imageBase64: z.string().min(1).max(MAX_LAB_IMAGE_BASE64_CHARS).describe('Imagem do exame em base64'),
    patientId: z.string().min(1).max(128).describe('ID do paciente'),
    patientComorbidities: z.array(z.string().max(256)).max(MAX_PATIENT_COMORBIDITIES)
        .optional().describe('Comorbidades do paciente'),
});

function requireObject(input: unknown): Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('Invalid clinical AI input');
    }
    return input as Record<string, unknown>;
}

function requireBoundedArray(value: unknown, max: number): void {
    // Zod 3's .max() alone can still traverse an oversized array. Check length first,
    // before parsing, Genkit tracing or model calls. This does not patch the dependency.
    if (!Array.isArray(value) || value.length > max) {
        throw new Error('Clinical AI input exceeds supported collection limits');
    }
}

export function parseClinicalSummaryInput(input: unknown): z.infer<typeof ClinicalSummaryInputSchema> {
    const value = requireObject(input);
    for (const key of ['metrics', 'recentMessages', 'attentionRequests'] as const) {
        requireBoundedArray(value[key], CLINICAL_SUMMARY_LIMITS[key]);
    }
    return ClinicalSummaryInputSchema.parse(value);
}

export function parseLabExtractionInput(input: unknown): z.infer<typeof LabExtractionInputSchema> {
    const value = requireObject(input);
    if (value.patientComorbidities !== undefined) {
        requireBoundedArray(value.patientComorbidities, MAX_PATIENT_COMORBIDITIES);
    }
    return LabExtractionInputSchema.parse(value);
}
