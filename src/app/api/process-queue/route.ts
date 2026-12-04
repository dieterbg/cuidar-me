import { NextRequest, NextResponse } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { handlePatientReply } from '@/ai/handle-patient-reply';
import { loggers } from '@/lib/logger';
import { validateCronAuth } from '@/lib/cron-auth';
import { waitUntil } from '@vercel/functions';

export const dynamic = 'force-dynamic';
// One handler per invocation. The DB lease (10 min) exceeds this execution limit.
export const maxDuration = 60;

function response(body: Record<string, unknown>, status = 200) {
    return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export async function POST(req: NextRequest) {
    const authError = validateCronAuth(req);
    if (authError) return authError;
    if (process.env.INCOMING_QUEUE_PAUSED === '1') {
        return response({ success: false, paused: true, error: 'Incoming queue processing paused' }, 503);
    }

    try {
        const supabase = createServiceRoleClient();
        const { data, error } = await supabase.rpc('claim_incoming_message');
        if (error || !data || !isCount(data.recovered) || !isCount(data.review_required)) {
            throw new Error('Unable to claim incoming message');
        }
        if (data.review_required > 0) {
            loggers.api.warn('Incoming queue requires reconciliation', {
                recovered: data.recovered, reviewCount: data.review_required,
            });
        }

        const msg = data.message;
        if (msg === null) {
            return response({ success: data.recovered === 0, processed: 0,
                recovered: data.recovered, reviewRequired: data.review_required,
            }, data.recovered > 0 ? 503 : 200);
        }
        if (!msg || typeof msg.id !== 'string' || !msg.id || typeof msg.processing_token !== 'string'
            || !msg.processing_token || typeof msg.whatsapp_number !== 'string' || !msg.whatsapp_number
            || typeof msg.message_text !== 'string'
            || (msg.message_sid !== null && typeof msg.message_sid !== 'string')
            || (msg.profile_name !== null && typeof msg.profile_name !== 'string')) {
            throw new Error('Invalid incoming claim');
        }

        let succeeded = false;
        let failureCode: 'handler_failed' | 'handler_exception' | null = null;
        try {
            const result = await handlePatientReply(msg.whatsapp_number, msg.message_text,
                msg.profile_name || 'Novo Contato', msg.message_sid || undefined);
            succeeded = result?.success === true;
            if (!succeeded) failureCode = 'handler_failed';
        } catch {
            // Handler errors may embed health data or provider credentials.
            failureCode = 'handler_exception';
        }

        const { data: finished, error: finishError } = await supabase.rpc('finish_incoming_message', {
            p_message_id: msg.id, p_processing_token: msg.processing_token,
            p_success: succeeded, p_failure_code: failureCode,
        });
        if (finishError || finished !== true) {
            loggers.api.error('Incoming queue outcome not persisted', { msgId: msg.id });
            // No automatic replay: side effects may have happened before this failure.
            return response({ success: false, error: 'Queue outcome could not be saved', processed: 0 }, 503);
        }
        if (!succeeded) loggers.api.warn('Incoming handler requires review', { msgId: msg.id, failureCode });
        const success = succeeded && data.recovered === 0;
        return response({ success, processed: succeeded ? 1 : 0, processed_id: msg.id,
            recovered: data.recovered, reviewRequired: data.review_required + (succeeded ? 0 : 1),
            ...(failureCode ? { error: failureCode } : {}),
        }, success ? 200 : 503);
    } catch {
        loggers.api.error('Incoming queue unavailable');
        return response({ success: false, error: 'Incoming queue unavailable' }, 503);
    }
}

export async function GET(req: NextRequest) {
    const mode = req.nextUrl.searchParams.get('mode');
    if (mode === null) return POST(req);
    const authError = validateCronAuth(req);
    if (authError) return authError;
    if (mode !== 'status' && mode !== 'kick') return response({ error: 'Invalid queue mode' }, 400);
    if (mode === 'kick') {
        if (process.env.INCOMING_QUEUE_PAUSED === '1') {
            return response({ accepted: false, paused: true }, 503);
        }
        // Fast scheduler acknowledgement only. The read-only monitor, not this
        // 202, reports durable progress; no self-HTTP request or secret forwarding.
        waitUntil(POST(req).then(result => {
            if (!result.ok) loggers.api.warn('Background incoming worker reported failure', { status: result.status });
        }).catch(() => { loggers.api.error('Background incoming worker failed'); }));
        return response({ accepted: true }, 202);
    }

    try {
        const { data, error } = await createServiceRoleClient().rpc('get_incoming_queue_health');
        const keys = ['pending', 'processing', 'review_required', 'overdue_pending', 'stale_processing'] as const;
        if (error || !data || !keys.every(key => isCount(data[key]))) throw new Error('Invalid queue health');
        // Whitelist counts only: this endpoint must never return patient/message data.
        const counts = Object.fromEntries(keys.map(key => [key, data[key]]));
        const paused = process.env.INCOMING_QUEUE_PAUSED === '1';
        const success = !paused && data.review_required === 0 && data.overdue_pending === 0 && data.stale_processing === 0;
        return response({ success, counts, ...(paused ? { paused: true } : {}) }, success ? 200 : 503);
    } catch {
        loggers.api.error('Incoming queue health unavailable');
        return response({ success: false, error: 'Queue health unavailable' }, 503);
    }
}
