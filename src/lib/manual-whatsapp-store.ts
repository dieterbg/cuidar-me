import { requireStaff, authErrorMessage } from '@/lib/authz';
import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { sendWhatsappMessage } from '@/lib/twilio';
import { isManualTextValid, normalizeManualRecipient, type ManualAttemptLookup, type ManualSendResult, type ManualAttemptCancellation } from '@/lib/manual-whatsapp';

const uuid = (value: unknown): value is string => typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const initial = (): ManualSendResult => ({ success: false, dispatchStatus: 'not_attempted', historyStatus: 'not_attempted',
    patientSummaryStatus: 'not_attempted', auditStatus: 'not_attempted', requiresReconciliation: false });
const uncertain = (attemptId?: string): ManualSendResult => ({ ...initial(), attemptId, dispatchStatus: 'unconfirmed',
    requiresReconciliation: true, error: 'Consulte a tentativa registrada antes de qualquer novo envio.' });

function receipt(data: any, attemptId: string): ManualSendResult {
    if (!data || data.attempt_id !== attemptId || !['reserved','unknown','accepted','completed','blocked','rejected','cancelled'].includes(data.state)) {
        return uncertain(attemptId);
    }
    if (data.state === 'cancelled') return data.provider_sid == null
        ? { ...initial(), attemptId, dispatchStatus: 'cancelled', error: 'Tentativa cancelada antes da reserva de envio.' }
        : uncertain(attemptId);
    if (data.state === 'blocked' || data.state === 'rejected') return { ...initial(), attemptId,
        dispatchStatus: data.state, error: 'Envio nao realizado. Confira contato, consentimento e disponibilidade do canal.' };
    if (data.state === 'reserved' || data.state === 'unknown') return uncertain(attemptId);
    if (typeof data.provider_sid !== 'string' || !data.provider_sid.trim() || data.provider_sid.length > 128) return uncertain(attemptId);
    const complete = data.state === 'completed' && uuid(data.history_id) && ['saved','newer_preserved'].includes(data.summary_state);
    return { ...initial(), attemptId, success: complete, dispatchStatus: 'accepted', providerSid: data.provider_sid,
        historyStatus: complete ? 'saved' : 'unconfirmed', auditStatus: complete ? 'saved' : 'unconfirmed',
        patientSummaryStatus: complete ? data.summary_state : 'unconfirmed',
        messageId: complete ? data.history_id : undefined, requiresReconciliation: !complete,
        deliveryStatus: ['delivered','failed'].includes(data.delivery_state) ? data.delivery_state : 'unconfirmed',
        ...(!complete ? { error: 'Envio aceito; consulte novamente para reparar os registros sem reenviar.' } : {}) };
}

async function reconcile(client: ReturnType<typeof createServiceRoleClient>, patientId: string, attemptId: string,
    actorId: string, preflightFailed = false): Promise<ManualSendResult> {
    try {
        const { data, error } = await client.rpc('reconcile_manual_whatsapp_attempt', {
            p_attempt_id: attemptId, p_patient_id: patientId, p_actor_id: actorId, p_preflight_failed: preflightFailed,
        });
        return error ? uncertain(attemptId) : receipt(data, attemptId);
    } catch { return uncertain(attemptId); }
}

// Internal module, not a Server Action. Each entry point authorizes independently.
export async function sendManualWhatsAppInternal(patientId: string, text: string, requestId?: string): Promise<ManualSendResult> {
    let auth;
    try { auth = await requireStaff(); } catch (error) { return { ...initial(), error: authErrorMessage(error) }; }
    if (!uuid(patientId) || !uuid(requestId) || !isManualTextValid(text)) {
        return { ...initial(), error: 'Paciente, mensagem ou chave da tentativa invalidos. Atualize a tela.' };
    }
    patientId = patientId.toLowerCase(); requestId = requestId.toLowerCase();
    let client;
    try { client = createServiceRoleClient(); } catch { return { ...initial(), error: 'Nao foi possivel preparar o envio.' }; }
    let claim;
    try {
        const { data, error } = await client.rpc('claim_manual_whatsapp_attempt', {
            p_attempt_id: requestId, p_patient_id: patientId, p_actor_id: auth.userId, p_body: text.trim(),
        });
        if (error || !data) return uncertain(requestId);
        claim = data;
    } catch { return uncertain(requestId); }
    if (['conflict','not_found','invalid_contact'].includes(claim.status)) {
        return { ...initial(), error: 'Nao foi possivel reservar o envio. Confira o cadastro e atualize a tela.' };
    }
    if (!uuid(claim.attempt_id)) return uncertain(requestId);
    if (claim.status === 'busy') return { ...initial(), attemptId: claim.attempt_id, requiresReconciliation: true,
        error: 'Existe outra tentativa pendente para este paciente. Consulte os registros antes de enviar.' };
    if (claim.status === 'replay') return { ...await reconcile(client, patientId, claim.attempt_id, auth.userId), reused: true };
    if (claim.status !== 'claimed' || claim.attempt_id !== requestId || normalizeManualRecipient(claim.recipient) !== claim.recipient) {
        return uncertain(requestId);
    }
    let localSid: string | undefined;
    let preflightFailed = false;
    try {
        const sid = await sendWhatsappMessage(claim.recipient, text.trim(), { purpose: 'reply', manualAttemptId: requestId });
        // null is the sender's known preflight failure. SQL fences it only while
        // no dispatch reservation exists; a later worker cannot send this ID.
        preflightFailed = sid === null;
        if (typeof sid === 'string' && sid.trim() && sid.length <= 128) localSid = sid;
    } catch { /* The durable dispatch/callback, not an exception string, determines the outcome. */ }
    const result = await reconcile(client, patientId, requestId, auth.userId, preflightFailed);
    if (localSid && result.dispatchStatus === 'unconfirmed') return { ...result, dispatchStatus: 'accepted', providerSid: localSid,
        historyStatus: 'unconfirmed', patientSummaryStatus: 'unconfirmed', auditStatus: 'unconfirmed' };
    return result;
}

export async function reconcileManualWhatsAppInternal(patientId: string, requestId?: string): Promise<ManualAttemptLookup> {
    let auth;
    try { auth = await requireStaff(); } catch (error) { return { success: false, error: authErrorMessage(error) }; }
    if (!uuid(patientId) || (requestId !== undefined && !uuid(requestId))) return { success: false, error: 'Tentativa invalida.' };
    patientId = patientId.toLowerCase();
    try {
        const client = createServiceRoleClient();
        if (!requestId) {
            // An unfinished attempt wins over a more recent terminal record.
            const { data: pending, error } = await client.from('manual_whatsapp_attempts').select('id')
                .eq('patient_id', patientId).in('state', ['reserved','unknown','accepted'])
                .order('created_at', { ascending: false }).order('id', { ascending: true }).limit(1).maybeSingle();
            if (error) throw new Error('Read failed');
            if (pending) requestId = pending.id;
            else {
                const { data: latest, error: latestError } = await client.from('manual_whatsapp_attempts').select('id')
                    .eq('patient_id', patientId).order('created_at', { ascending: false }).order('id', { ascending: true }).limit(1).maybeSingle();
                if (latestError) throw new Error('Read failed');
                if (!latest) return { success: true, result: null };
                requestId = latest.id;
            }
        }
        if (!uuid(requestId)) throw new Error('Invalid receipt');
        requestId = requestId.toLowerCase();
        const result = await reconcile(client, patientId, requestId, auth.userId);
        if (result.requiresReconciliation && result.dispatchStatus === 'unconfirmed') {
            const { data, error } = await client.from('manual_whatsapp_attempts')
                .select('id,patient_id,state,dispatch_id,provider_sid').eq('id', requestId).eq('patient_id', patientId).maybeSingle();
            if (error) throw new Error('Read failed');
            // A display hint, never permission. Cancellation rechecks under the
            // same database locks as dispatch, even if this read becomes stale.
            result.canCancel = data?.id === requestId && data.patient_id === patientId && data.state === 'reserved'
                && data.dispatch_id === null && data.provider_sid === null;
        }
        return { success: true, result };
    } catch { return { success: false, error: 'Nao foi possivel consultar os envios. Tente consultar novamente; nao reenvie a mensagem.' }; }
}

export async function cancelManualWhatsAppInternal(patientId: string, requestId: string): Promise<ManualAttemptCancellation> {
    let auth;
    try { auth = await requireStaff(); } catch (error) { return { success: false, error: authErrorMessage(error) }; }
    if (!uuid(patientId) || !uuid(requestId)) return { success: false, error: 'Tentativa invalida.' };
    patientId = patientId.toLowerCase(); requestId = requestId.toLowerCase();
    try {
        const { data, error } = await createServiceRoleClient().rpc('cancel_unstarted_manual_whatsapp_attempt', {
            p_attempt_id: requestId, p_patient_id: patientId, p_actor_id: auth.userId,
        });
        if (!error && data?.attempt_id === requestId && ['cancelled','already_cancelled'].includes(data.status)
            && uuid(data.audit_id) && typeof data.cancelled_at === 'string' && Number.isFinite(Date.parse(data.cancelled_at))) {
            return { success: true, status: data.status, attemptId: requestId };
        }
    } catch { /* A lost response is not evidence of cancellation; consult durable state. */ }
    return { success: false, error: 'Cancelamento nao confirmado. Consulte os registros; uma tentativa com reserva de envio nao pode ser cancelada aqui.' };
}
