'use server';

import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { extractLabResults, getAlertPriority } from '@/ai/flows/extract-lab-results';
import { sendWhatsappMessage } from '@/lib/twilio';
import { authErrorMessage, requirePatientOwnerOrStaff } from '@/lib/authz';
import { MAX_LAB_IMAGE_BASE64_CHARS } from '@/lib/clinical-ai-input';
import { buildLabReceipt, LAB_EXTRACTION_UNAVAILABLE, LAB_REVIEW_DRAFT, parseLabExtractionOutput } from '@/lib/lab-results-safety';

export type LabUploadResult = {
    success: boolean;
    error?: string;
    hasAlerts?: boolean;
    labResultId?: string;
    recordStatus: 'not_attempted' | 'unconfirmed' | 'saved';
    reviewStatus: 'not_requested' | 'unconfirmed' | 'registered';
    notificationStatus: 'not_attempted' | 'unconfirmed' | 'accepted';
    historyRecorded: boolean;
    requiresReconciliation: boolean;
};

/** Success requires confirmed persistence, requested review, provider acceptance and chat history. */
export async function processLabResultUpload(
    patientId: string,
    imageBase64: string,
    _whatsappNumber: string
): Promise<LabUploadResult> {
    const progress: LabUploadResult = {
        success: false,
        recordStatus: 'not_attempted',
        reviewStatus: 'not_requested',
        notificationStatus: 'not_attempted',
        historyRecorded: false,
        requiresReconciliation: false,
    };
    const imageValidationError = validateLabImageBase64(imageBase64);
    if (imageValidationError) return { ...progress, error: imageValidationError };

    // The service role is a capability, not permission. Authorize before creating it.
    try {
        await requirePatientOwnerOrStaff(patientId);
    } catch (error) {
        return { ...progress, error: authErrorMessage(error) };
    }

    try {
        const supabase = createServiceRoleClient();
        const { data: patient, error: patientError } = await supabase.from('patients')
            .select('comorbidities, whatsapp_number').eq('id', patientId).single();
        if (patientError || !patient) return { ...progress, error: 'Paciente nao encontrado.' };

        // Keep the legacy argument for compatibility, but never send health-related receipts
        // to a caller-supplied number, even for staff. Consent applies to the stored recipient.
        const destination = patient.whatsapp_number;
        if (typeof destination !== 'string' || !destination.trim()) {
            return { ...progress, error: 'WhatsApp do paciente nao cadastrado.' };
        }

        const extraction = parseLabExtractionOutput(await extractLabResults({
            imageBase64: imageBase64.trim(),
            patientId,
            patientComorbidities: patient.comorbidities || [],
        }));
        if (!extraction?.success || !extraction.extractedData) {
            return { ...progress, error: LAB_EXTRACTION_UNAVAILABLE };
        }

        const data = extraction.extractedData;
        const alerts = extraction.alerts || [];
        progress.hasAlerts = alerts.length > 0;
        // A timeout after starting a write may hide a successful commit. Never invite an
        // automatic re-upload/replay; return explicit progress for reconciliation.
        progress.recordStatus = 'unconfirmed';
        progress.requiresReconciliation = true;
        const { data: labResult, error: insertError } = await supabase.from('lab_results').insert({
            patient_id: patientId,
            exam_date: data.examDate || new Date().toISOString().split('T')[0],
            laboratory: data.laboratory,
            glucose_fasting: data.glucoseFasting, hba1c: data.hba1c,
            total_cholesterol: data.totalCholesterol, ldl: data.ldl, hdl: data.hdl,
            triglycerides: data.triglycerides, creatinine: data.creatinine, urea: data.urea,
            alt: data.alt, ast: data.ast, tsh: data.tsh, t4: data.t4,
            vitamin_d: data.vitaminD, vitamin_b12: data.vitaminB12,
            image_url: null, extracted_by_ai: true,
        }).select('id').single();
        if (insertError || typeof labResult?.id !== 'string' || !labResult.id) {
            return { ...progress, error: 'Nao foi possivel confirmar a gravacao. Verifique o historico antes de tentar novamente.' };
        }
        progress.recordStatus = 'saved';
        progress.labResultId = labResult.id;

        if (progress.hasAlerts) {
            progress.reviewStatus = 'unconfirmed';
            try {
                const rows = [];
                for (const alert of alerts) {
                    rows.push({
                        patient_id: patientId,
                        reason: 'Exame: sinalizacao automatica para revisao - ' + alert.parameter,
                        trigger_message: 'Valor extraido: ' + alert.value + ' (Referencia informada pela IA: ' + alert.referenceRange + ')',
                        ai_summary: 'Sinalizacao automatica, ainda nao validada por profissional: ' + alert.message,
                        ai_suggested_reply: LAB_REVIEW_DRAFT,
                        priority: await getAlertPriority(alert.type, alert.parameter, patient.comorbidities),
                        related_lab_result_id: labResult.id,
                    });
                }
                // One bulk insert is atomic for these alert rows, not for the entire upload.
                const { data: savedAlerts, error: alertError } = await supabase.from('attention_requests')
                    .insert(rows).select('id');
                if (alertError || !Array.isArray(savedAlerts) || savedAlerts.length !== rows.length
                    || savedAlerts.some(row => typeof row.id !== 'string' || !row.id)
                    || new Set(savedAlerts.map(row => row.id)).size !== rows.length) {
                    throw new Error('Review rows unconfirmed');
                }
                const { data: updatedPatient, error: flagError } = await supabase.from('patients')
                    .update({ needs_attention: true }).eq('id', patientId).select('id').maybeSingle();
                if (flagError || updatedPatient?.id !== patientId) throw new Error('Review visibility unconfirmed');
                progress.reviewStatus = 'registered';
            } catch {
                // The receipt below acknowledges the saved data but explicitly disclaims review registration.
                console.error('[processLabResultUpload] Review registration unconfirmed');
            }
        }

        const message = buildLabReceipt(progress.hasAlerts, progress.reviewStatus === 'registered');
        progress.notificationStatus = 'unconfirmed';
        const sid = await sendWhatsappMessage(destination, message);
        if (typeof sid !== 'string' || !sid.trim()) {
            return { ...progress, error: 'Dados registrados, mas o envio da mensagem nao foi confirmado. Nao reenviar automaticamente.' };
        }
        // A SID is provider acceptance, never proof of delivery, reading or medical review.
        progress.notificationStatus = 'accepted';
        const { data: history, error: historyError } = await supabase.from('messages')
            .insert({ patient_id: patientId, sender: 'system', text: message }).select('id').single();
        if (historyError || typeof history?.id !== 'string' || !history.id) {
            return { ...progress, error: 'Mensagem aceita pelo provedor, mas o historico nao foi confirmado. Nao reenviar automaticamente.' };
        }
        progress.historyRecorded = true;
        if (progress.hasAlerts && progress.reviewStatus !== 'registered') {
            return { ...progress, error: 'Dados registrados, mas o encaminhamento precisa de conciliacao pela equipe.' };
        }
        return { ...progress, success: true, requiresReconciliation: false };
    } catch {
        // No provider/database exception or patient data in this response or log.
        console.error('[processLabResultUpload] Processing incomplete');
        return { ...progress, error: progress.requiresReconciliation
            ? 'Processamento incompleto. Verifique o registro e o envio antes de tentar novamente.'
            : 'Nao foi possivel processar o exame.' };
    }
}

function validateLabImageBase64(imageBase64: string): string | null {
    if (!imageBase64 || typeof imageBase64 !== 'string') return 'Imagem do exame obrigatoria';
    const normalized = imageBase64.trim();
    if (!normalized) return 'Imagem do exame obrigatoria';
    if (normalized.length > MAX_LAB_IMAGE_BASE64_CHARS) return 'Imagem do exame muito grande';
    if (!normalized.startsWith('data:image/') && !/^[A-Za-z0-9+/=\s]+$/.test(normalized)) {
        return 'Formato de imagem invalido';
    }
    return null;
}
