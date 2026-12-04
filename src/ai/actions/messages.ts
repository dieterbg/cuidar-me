'use server';

import { createClient } from '@/lib/supabase-server';
import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { loggers } from '@/lib/logger';
import { addMessageRecord } from '@/lib/message-store';
import { authErrorMessage, requirePatientOwnerOrStaff, requireStaff } from '@/lib/authz';
import type { ManualSendResult, ManualAttemptLookup, ManualAttemptCancellation } from '@/lib/manual-whatsapp';
import { sendManualWhatsAppInternal, reconcileManualWhatsAppInternal, cancelManualWhatsAppInternal } from '@/lib/manual-whatsapp-store';

const log = loggers.admin;

/** Resolve actor (logged-in user) once per action — for audit logs. */
async function getActor(): Promise<{ actorId: string | null; actorRole: string }> {
    try {
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) return { actorId: null, actorRole: 'system' };
        const { data: profile } = await supabase
            .from('profiles')
            .select('role')
            .eq('id', user.id)
            .maybeSingle();
        return { actorId: user.id, actorRole: (profile?.role as string) || 'system' };
    } catch {
        return { actorId: null, actorRole: 'system' };
    }
}

export async function addMessage(
    patientId: string,
    message: { sender: 'patient' | 'me' | 'system'; text: string; timestamp?: Date | string }
): Promise<{ success: boolean; error?: string }> {
    try {
        await requireStaff();
        return addMessageRecord(patientId, message);
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }
}

export async function addMessageAndSendWhatsapp(
    patientId: string,
    _to: string,
    text: string,
    attemptId?: string
): Promise<ManualSendResult> {
    return sendManualWhatsAppInternal(patientId, text, attemptId);
}

/** Consult/repair persisted records only. This action never sends to the provider. */
export async function getManualWhatsappState(patientId: string, attemptId?: string): Promise<ManualAttemptLookup> {
    return reconcileManualWhatsAppInternal(patientId, attemptId);
}

export async function cancelManualWhatsappAttempt(patientId: string, attemptId: string): Promise<ManualAttemptCancellation> {
    return cancelManualWhatsAppInternal(patientId, attemptId);
}

import type { ScheduledMessage } from '@/lib/types';

// ... (código anterior)

export async function getScheduledMessagesForPatient(patientId: string): Promise<ScheduledMessage[]> {
    try {
        await requirePatientOwnerOrStaff(patientId);
    } catch (error) {
        console.error('Unauthorized scheduled messages access:', authErrorMessage(error));
        return [];
    }

    const supabase = createServiceRoleClient();

    const { data, error } = await supabase
        .from('scheduled_messages')
        .select('*')
        .eq('patient_id', patientId)
        .order('send_at', { ascending: true });

    if (error) {
        console.error('Error fetching patient scheduled messages:', error);
        return [];
    }

    // Mapear snake_case do Supabase para camelCase do tipo ScheduledMessage
    return (data || []).map((row: any) => ({
        id: row.id,
        patientId: row.patient_id,
        patientWhatsappNumber: row.patient_whatsapp_number,
        messageContent: row.message_content,
        sendAt: row.send_at,
        status: row.status,
        source: row.source,
        createdAt: row.created_at,
        errorInfo: row.error_info,
        metadata: row.metadata,
    }));
}

export async function getScheduledMessagesToday(): Promise<ScheduledMessage[]> {
    try {
        await requireStaff();
    } catch (error) {
        console.error('Unauthorized scheduled messages today access:', authErrorMessage(error));
        return [];
    }

    const supabase = createServiceRoleClient();
    const now = new Date();
    const endOfDay = new Date(now);
    endOfDay.setHours(23, 59, 59, 999);

    const { data, error } = await supabase
        .from('scheduled_messages')
        .select('id, patient_id, patient_whatsapp_number, message_content, send_at, status, source, created_at')
        .gte('send_at', now.toISOString())
        .lte('send_at', endOfDay.toISOString())
        .eq('status', 'pending')
        .order('send_at', { ascending: true });

    if (error) {
        console.error('Error fetching today scheduled messages:', error);
        return [];
    }

    return (data || []).map((msg: Record<string, any>) => ({
        id: msg.id,
        patientId: msg.patient_id,
        patientWhatsappNumber: msg.patient_whatsapp_number,
        messageContent: msg.message_content,
        sendAt: msg.send_at,
        status: msg.status,
        source: msg.source,
        createdAt: msg.created_at,
        errorInfo: null,
    }));
}

export async function updateScheduledMessage(
    messageId: string,
    updates: Partial<ScheduledMessage>
): Promise<{ success: boolean; error?: string }> {
    try {
        await requireStaff();
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }

    const supabase = createServiceRoleClient();

    const { error } = await supabase
        .from('scheduled_messages')
        .update(updates)
        .eq('id', messageId);

    if (error) {
        console.error('Error updating scheduled message:', error);
        return { success: false, error: error.message };
    }

    return { success: true };
}

export async function resolvePatientAttention(
    patientId: string,
    requestId: string
): Promise<{ success: true; requestId: string; status: 'resolved' | 'already_resolved'; remainingOpen: number }
    | { success: false; error: string }> {
    let auth;
    try {
        auth = await requireStaff();
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (typeof patientId !== 'string' || typeof requestId !== 'string'
        || !uuid.test(patientId) || !uuid.test(requestId)) {
        return { success: false, error: 'Selecione um alerta identificado antes de resolver.' };
    }
    try {
        // No fallback to patient-wide writes. Missing RPC or uncertain responses
        // leave the alert visible; a retry of the same ID is idempotent in SQL.
        const { data, error } = await createServiceRoleClient().rpc('resolve_attention_request', {
            p_patient_id: patientId, p_request_id: requestId, p_actor_id: auth.userId,
        });
        if (error) throw new Error('Resolution failed');
        if (data?.status === 'not_found') {
            return { success: false, error: 'Alerta nao encontrado para este paciente. Atualize a fila.' };
        }
        if (!data || !['resolved', 'already_resolved'].includes(data.status)
            || data.request_id !== requestId.toLowerCase()
            || !Number.isSafeInteger(data.remaining_open) || data.remaining_open < 0) {
            throw new Error('Unconfirmed resolution');
        }
        return { success: true, requestId: data.request_id, status: data.status, remainingOpen: data.remaining_open };
    } catch {
        return { success: false, error: 'Nao foi possivel confirmar a resolucao. Atualize a fila antes de tentar novamente.' };
    }
}

import type { Message } from '@/lib/types';

export async function getMessages(patientId: string): Promise<Message[]> {
    try {
        await requirePatientOwnerOrStaff(patientId);
    } catch (error) {
        console.error('Unauthorized messages access:', authErrorMessage(error));
        return [];
    }

    const supabase = createClient();

    const { data, error } = await supabase
        .from('messages')
        .select('*')
        .eq('patient_id', patientId)
        .order('created_at', { ascending: true });

    if (error) {
        console.error('Error fetching messages:', error);
        return [];
    }

    return (data || []).map(msg => ({
        ...msg,
        timestamp: msg.created_at
    })) as Message[];
}
/**
 * Reagenda uma mensagem pendente para um novo send_at.
 * sendAt deve ser pelo menos 10 minutos no futuro.
 */
export async function rescheduleMessage(
    messageId: string,
    sendAt: string // ISO string
): Promise<{ success: boolean; error?: string }> {
    try {
        await requireStaff();
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }

    const supabase = createServiceRoleClient();

    const minAllowed = new Date(Date.now() + 10 * 60 * 1000);
    if (new Date(sendAt) < minAllowed) {
        return { success: false, error: 'O horário deve ser pelo menos 10 minutos no futuro.' };
    }

    // Fetch the target message first (need patient_id for audit)
    const { data: existing } = await supabase
        .from('scheduled_messages')
        .select('patient_id, send_at, status')
        .eq('id', messageId)
        .maybeSingle();

    const { error } = await supabase
        .from('scheduled_messages')
        .update({ send_at: sendAt })
        .eq('id', messageId)
        .eq('status', 'pending');

    if (error) {
        console.error('Error rescheduling message:', error);
        return { success: false, error: error.message };
    }

    const { actorId, actorRole } = await getActor();
    await log.audit({
        actorId,
        actorRole,
        action: 'reschedule_message',
        resourceType: 'scheduled_message',
        resourceId: messageId,
        patientId: existing?.patient_id ?? undefined,
        metadata: { previousSendAt: existing?.send_at, newSendAt: sendAt },
    });

    return { success: true };
}

export async function deleteMessages(patientId: string): Promise<{ success: boolean; error?: string }> {
    try {
        await requireStaff();
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }

    const supabase = createServiceRoleClient();

    // 1. Delete all messages for the patient
    const { error: deleteError } = await supabase
        .from('messages')
        .delete()
        .eq('patient_id', patientId);

    if (deleteError) {
        console.error('Error deleting messages:', deleteError);
        return { success: false, error: deleteError.message };
    }

    // 2. Clear last message info in patients table
    const { error: updateError } = await supabase
        .from('patients')
        .update({
            last_message: null,
            last_message_timestamp: null,
        })
        .eq('id', patientId);

    if (updateError) {
        console.error('Error clearing patient last message:', updateError);
        // We don't return false because the primary action (deleting messages) succeeded
    }

    // Audit — mass deletion of patient messages is a high-impact operation
    const { actorId, actorRole } = await getActor();
    await log.audit({
        actorId,
        actorRole,
        action: 'delete_all_messages',
        resourceType: 'patient',
        resourceId: patientId,
        patientId,
        metadata: { severity: 'high' },
    });

    return { success: true };
}
