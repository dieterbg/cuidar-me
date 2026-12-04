import { normalizeBrazilianNumber } from '@/lib/utils';

// Application limit, shared by the composer and its authenticated server action.
export const MAX_MANUAL_WHATSAPP_CHARS = 2000;
export type ManualSendResult = {
    success: boolean;
    dispatchStatus: 'not_attempted' | 'blocked' | 'rejected' | 'unconfirmed' | 'accepted' | 'cancelled';
    historyStatus: 'not_attempted' | 'unconfirmed' | 'saved';
    patientSummaryStatus: 'not_attempted' | 'unconfirmed' | 'saved' | 'newer_preserved';
    auditStatus: 'not_attempted' | 'unconfirmed' | 'saved';
    requiresReconciliation: boolean;
    providerSid?: string;
    messageId?: string;
    error?: string;
    attemptId?: string;
    reused?: boolean;
    deliveryStatus?: 'unconfirmed' | 'delivered' | 'failed';
    canCancel?: boolean;
};

export type ManualAttemptLookup = { success: true; result: ManualSendResult | null } | { success: false; error: string };
export type ManualAttemptCancellation = { success: true; status: 'cancelled' | 'already_cancelled'; attemptId: string }
    | { success: false; error: string };

export function normalizeManualRecipient(value: unknown): string | null {
    if (typeof value !== 'string' || value.length > 64) return null;
    const raw = value.trim().replace(/^whatsapp:/, '');
    if (!/^\+?[\d\s().-]+$/.test(raw)) return null;
    // The existing sender normalizes Brazilian contacts. Do not silently turn
    // an explicit foreign country code into +55 through its length fallback.
    if (raw.startsWith('+') && !raw.replace(/\D/g, '').startsWith('55')) return null;
    const normalized = normalizeBrazilianNumber(raw);
    return /^whatsapp:\+55[1-9]\d{9,10}$/.test(normalized) ? normalized : null;
}

export function isManualTextValid(text: unknown): text is string {
    return typeof text === 'string' && text.length <= MAX_MANUAL_WHATSAPP_CHARS && !!text.trim()
        && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text);
}
