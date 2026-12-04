import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { findPatientByPhone } from '@/services/patient-service';
import { normalizeBrazilianNumber } from '@/lib/utils';

export type WhatsAppPurpose = 'proactive' | 'reply' | 'safety' | 'opt_out_confirmation';

export class WhatsAppPolicyError extends Error {
    constructor(public reason: string, public retryAt?: string) {
        super(`WhatsApp blocked: ${reason}`);
    }
}

export class WhatsAppDeliveryError extends Error {
    constructor(public ambiguous: boolean, public retryable: boolean) {
        super(ambiguous ? 'WhatsApp acceptance unknown; reconciliation required' : 'WhatsApp rejected the send');
    }
}

export async function reserveWhatsAppSend(to: string, purpose: WhatsAppPurpose, messageId?: string, manualAttemptId?: string) {
    const supabase = createServiceRoleClient();
    if (manualAttemptId) {
        if (purpose !== 'reply' || messageId) throw new Error('Invalid manual dispatch mode');
        const { data, error } = await supabase.rpc('reserve_manual_whatsapp_dispatch', {
            p_attempt_id: manualAttemptId, p_recipient: normalizeBrazilianNumber(to),
        });
        if (error || !data) throw new Error('Unable to reserve manual dispatch');
        // No SID shortcut here: a second worker must never reach messages.create.
        if (!data.allowed) throw new WhatsAppPolicyError(data.reason || 'manual_blocked');
        if (typeof data.reservationId !== 'string' || !data.reservationId) throw new Error('Missing manual reservation');
        return { reservationId: data.reservationId };
    }
    const patient = await findPatientByPhone(supabase, to);
    const { data, error } = await supabase.rpc('reserve_whatsapp_dispatch', {
        p_patient_id: patient?.id ?? null,
        p_recipient: normalizeBrazilianNumber(to),
        p_purpose: purpose,
        p_message_id: messageId ?? null,
    });
    if (error || !data) throw new Error('Unable to verify WhatsApp communication policy');
    if (!data.allowed) {
        if (data.reason === 'already_reserved' && data.sid) return { sid: data.sid as string };
        throw new WhatsAppPolicyError(data.reason, data.retryAt);
    }
    if (!data.reservationId) throw new Error('Missing WhatsApp reservation');
    return { reservationId: data.reservationId as string };
}

export async function recordWhatsAppDispatch(id: string, status: 'accepted' | 'failed' | 'unknown', sid?: string) {
    const { error } = await createServiceRoleClient().from('whatsapp_dispatches')
        .update({ status, ...(sid ? { twilio_sid: sid } : {}) }).eq('id', id)
        // A fast delivery callback must not be downgraded to accepted.
        .in('status', ['reserved', 'unknown']);
    if (error) throw new Error('Unable to persist WhatsApp send outcome');
}
