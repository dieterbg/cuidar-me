import { describe, expect, it, vi } from 'vitest';
import {
    CLINICAL_SUMMARY_LIMITS, MAX_LAB_IMAGE_BASE64_CHARS, MAX_PATIENT_COMORBIDITIES,
    ClinicalSummaryInputSchema, LabExtractionInputSchema,
    parseClinicalSummaryInput, parseLabExtractionInput,
} from '@/lib/clinical-ai-input';

const summaryInput = () => ({
    patientName: 'Paciente de teste', plan: 'premium',
    metrics: [{ date: '2026-11-16', weight: null, mealCheckin: null }],
    recentMessages: [{ sender: 'patient', text: 'Mensagem de teste' }],
    attentionRequests: [{ reason: 'Teste', aiSummary: 'Revisar' }],
});

describe('Clinical AI input budgets before schema traversal', () => {
    it('preserves nullable, optional and historical clinical fields', () => {
        const input = summaryInput();
        expect(parseClinicalSummaryInput(input)).toEqual(input);
        expect(parseClinicalSummaryInput({ ...input, metrics: [{ date: '2026-11-16' }] }).metrics)
            .toEqual([{ date: '2026-11-16' }]);
    });

    it.each(Object.entries(CLINICAL_SUMMARY_LIMITS))('accepts the full %s query window', (key, limit) => {
        const input = summaryInput();
        const field = key as keyof typeof CLINICAL_SUMMARY_LIMITS;
        const entries = Array.from({ length: limit }, () => input[field][0]);
        const result = parseClinicalSummaryInput({ ...input, [field]: entries });
        expect(result[field]).toHaveLength(limit);
    });

    it.each(Object.entries(CLINICAL_SUMMARY_LIMITS))('rejects oversized %s without reading any entry or invoking Zod', (key, limit) => {
        const entries = new Array(limit + 1);
        const read = vi.fn(() => { throw new Error('Entry must not be read'); });
        Object.defineProperty(entries, 0, { get: read });
        const parse = vi.spyOn(ClinicalSummaryInputSchema, 'parse');
        try {
            expect(() => parseClinicalSummaryInput({ ...summaryInput(), [key]: entries })).toThrow('collection limits');
            expect(read).not.toHaveBeenCalled();
            expect(parse).not.toHaveBeenCalled();
        } finally { parse.mockRestore(); }
    });

    it.each([null, undefined, 'text', [], 12])('rejects a non-object input: %s', value => {
        expect(() => parseClinicalSummaryInput(value)).toThrow();
        expect(() => parseLabExtractionInput(value)).toThrow();
    });

    it.each(['metrics', 'recentMessages', 'attentionRequests'])('requires %s to be an array', key => {
        expect(() => parseClinicalSummaryInput({ ...summaryInput(), [key]: { length: 1 } })).toThrow('collection limits');
    });

    it('rejects oversized text instead of silently summarizing a truncated record', () => {
        expect(() => parseClinicalSummaryInput({ ...summaryInput(),
            recentMessages: [{ sender: 'patient', text: 'a'.repeat(16001) }],
        })).toThrow();
    });

    it('accepts existing image limit and optional comorbidities', () => {
        const input = { imageBase64: 'a'.repeat(MAX_LAB_IMAGE_BASE64_CHARS), patientId: 'synthetic-patient' };
        expect(parseLabExtractionInput(input)).toEqual(input);
    });

    it('rejects an image above the existing upload limit', () => {
        expect(() => parseLabExtractionInput({ imageBase64: 'a'.repeat(MAX_LAB_IMAGE_BASE64_CHARS + 1), patientId: 'p1' })).toThrow();
    });

    it('accepts the comorbidity limit', () => {
        const input = { imageBase64: 'YWJj', patientId: 'p1', patientComorbidities: Array(MAX_PATIENT_COMORBIDITIES).fill('Teste') };
        expect(parseLabExtractionInput(input)).toEqual(input);
    });

    it('rejects oversized comorbidities before schema parsing or entry access', () => {
        const entries = new Array(MAX_PATIENT_COMORBIDITIES + 1);
        const read = vi.fn(() => { throw new Error('Entry must not be read'); });
        Object.defineProperty(entries, 0, { get: read });
        const parse = vi.spyOn(LabExtractionInputSchema, 'parse');
        try {
            expect(() => parseLabExtractionInput({ imageBase64: 'YWJj', patientId: 'p1', patientComorbidities: entries }))
                .toThrow('collection limits');
            expect(read).not.toHaveBeenCalled();
            expect(parse).not.toHaveBeenCalled();
        } finally { parse.mockRestore(); }
    });

    it.each([null, 'diabetes', { length: 1 }])('rejects non-array comorbidities: %s', patientComorbidities => {
        expect(() => parseLabExtractionInput({ imageBase64: 'YWJj', patientId: 'p1', patientComorbidities })).toThrow();
    });

    it('rejects oversized comorbidity descriptions', () => {
        expect(() => parseLabExtractionInput({ imageBase64: 'YWJj', patientId: 'p1', patientComorbidities: ['a'.repeat(257)] })).toThrow();
    });
});
