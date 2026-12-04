import { describe, expect, it, vi } from 'vitest';
import { buildLabReceipt, ExtractLabResultsOutputSchema, parseLabExtractionOutput } from '@/lib/lab-results-safety';

describe('Lab extraction validation and receipts', () => {
    it('accepts finite readings and preserves unreadable nullable fields', () => {
        const input = { success: true, extractedData: { glucoseFasting: 90, tsh: null } };
        expect(parseLabExtractionOutput(input)).toEqual(input);
    });

    it.each([{}, { laboratory: 'Teste' }, { glucoseFasting: null }, { unrecognizedReading: 90 }])
        ('rejects successful extraction without a recognized numeric reading: %j', extractedData => {
            expect(parseLabExtractionOutput({ success: true, extractedData })).toBeNull();
        });

    it.each([NaN, Infinity, -Infinity, -1, '90'])('rejects invalid reading %s', glucoseFasting => {
        expect(parseLabExtractionOutput({ success: true, extractedData: { glucoseFasting } })).toBeNull();
    });

    it.each([null, undefined, [], 'model text'])('rejects a malformed provider result: %s', value => {
        expect(parseLabExtractionOutput(value)).toBeNull();
    });

    it('does not traverse an excessive alert array or invoke Zod', () => {
        const alerts = new Array(33);
        const getter = vi.fn(() => { throw new Error('Must not inspect entries'); });
        Object.defineProperty(alerts, 0, { get: getter });
        const parse = vi.spyOn(ExtractLabResultsOutputSchema, 'safeParse');
        try {
            expect(parseLabExtractionOutput({ success: true, extractedData: { glucoseFasting: 90 }, alerts })).toBeNull();
            expect(getter).not.toHaveBeenCalled();
            expect(parse).not.toHaveBeenCalled();
        } finally { parse.mockRestore(); }
    });

    it('does not return free-form provider errors', () => {
        expect(parseLabExtractionOutput({ success: false, error: 'PRIVATE PROVIDER DATA' }))
            .toEqual({ success: false, error: 'Nao foi possivel validar a leitura automatica do exame.' });
    });

    it('does not call absence of alerts a normal exam or a completed medical analysis', () => {
        const receipt = buildLabReceipt(false, false);
        expect(receipt).toContain('nao confirma se o exame esta normal');
        expect(receipt).toContain('revisao profissional');
        expect(receipt).not.toMatch(/dentro da normalidade|analisado|notificada|2h|24h|upgrade|VIP|Premium/i);
        expect(receipt).not.toContain('solicitacao de revisao foi registrada');
    });

    it('acknowledges a review task without staff read or time promises', () => {
        const receipt = buildLabReceipt(true, true);
        expect(receipt).toContain('solicitacao de revisao foi registrada');
        expect(receipt).toContain('nao confirma leitura pela equipe nem prazo');
        expect(receipt).not.toMatch(/notificada|em breve|2h|24h|upgrade/i);
    });

    it('explicitly disclaims an unconfirmed review registration', () => {
        const receipt = buildLabReceipt(true, false);
        expect(receipt).toContain('Nao foi possivel confirmar');
        expect(receipt).not.toContain('solicitacao de revisao foi registrada');
        expect(receipt).toContain('Entre em contato diretamente');
    });
});
