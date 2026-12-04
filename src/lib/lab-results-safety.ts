import { z } from 'zod';

export const MAX_LAB_ALERTS = 32;
export const LAB_EXTRACTION_UNAVAILABLE = 'Nao foi possivel validar a leitura automatica do exame.';

const reading = z.number().finite().nonnegative().nullable().optional();
export const LabReadingsSchema = z.object({
    glucoseFasting: reading, hba1c: reading,
    totalCholesterol: reading, ldl: reading, hdl: reading, triglycerides: reading,
    creatinine: reading, urea: reading, alt: reading, ast: reading,
    tsh: reading, t4: reading, vitaminD: reading, vitaminB12: reading,
    examDate: z.string().max(32).optional(),
    laboratory: z.string().max(200).optional(),
});

export const ExtractLabResultsOutputSchema = z.object({
    success: z.boolean(),
    extractedData: LabReadingsSchema.optional(),
    alerts: z.array(z.object({
        type: z.enum(['critical', 'warning', 'info']),
        parameter: z.string().trim().min(1).max(64),
        value: z.number().finite().nonnegative(),
        referenceRange: z.string().max(200),
        message: z.string().max(1000),
    })).max(MAX_LAB_ALERTS).optional(),
    error: z.string().max(400).optional(),
});

export type ExtractLabResultsOutput = z.infer<typeof ExtractLabResultsOutputSchema>;

export function parseLabExtractionOutput(value: unknown): ExtractLabResultsOutput | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const candidate = value as Record<string, unknown>;
    // Bound collections before Zod 3 walks them, including outputs from a provider.
    if (candidate.alerts !== undefined && (!Array.isArray(candidate.alerts) || candidate.alerts.length > MAX_LAB_ALERTS)) return null;
    const result = ExtractLabResultsOutputSchema.safeParse(value);
    if (!result.success) return null;
    if (!result.data.success) return { success: false, error: LAB_EXTRACTION_UNAVAILABLE };
    // Metadata or an empty object is not evidence that any measurement was extracted.
    const values = result.data.extractedData;
    if (!values || !Object.values(values).some(entry => typeof entry === 'number')) return null;
    return result.data;
}

export function buildLabReceipt(hasAlerts: boolean, reviewRegistered: boolean): string {
    // Neither absence of model alerts nor a saved task proves clinical normality or staff review.
    const receipt = 'Os dados extraidos automaticamente do exame foram registrados. '
        + 'Essa leitura precisa de revisao profissional e nao confirma se o exame esta normal.';
    if (!hasAlerts) return receipt;
    return receipt + '\n\n' + (reviewRegistered
        ? 'Uma solicitacao de revisao foi registrada para a equipe. Isso nao confirma leitura pela equipe nem prazo de resposta.'
        : 'Nao foi possivel confirmar o registro da solicitacao de revisao. Entre em contato diretamente com a clinica.')
        + '\n\nEste canal nao e um servico de emergencia. Em caso de risco imediato, procure atendimento de urgencia sem aguardar resposta pelo app.';
}

export const LAB_REVIEW_DRAFT = 'Conferir o exame original, os valores e as unidades extraidos antes de avaliar ou responder ao paciente.';
