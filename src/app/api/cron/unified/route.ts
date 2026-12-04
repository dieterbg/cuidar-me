import { NextRequest, NextResponse } from 'next/server';
import { processMessageQueue } from '@/ai/handle-patient-reply';
import { scheduleProtocolMessages } from '@/cron/send-protocol-messages';
import { sendFreemiumTips } from '@/cron/send-freemium-tips';
import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { getHours } from 'date-fns';
import { formatInTimeZone, toZonedTime } from 'date-fns-tz';

// Prevent Next.js from caching Supabase query results in the Data Cache
export const dynamic = 'force-dynamic';

/**
 * Unified Cron Orchestrator
 * Consolidates all periodic tasks into a single endpoint to bypass Vercel Hobby limits.
 *
 * Frequency: Hourly (0 * * * *)
 */
export async function GET(request: NextRequest) {
    return handleCronRequest(request);
}

export async function POST(request: NextRequest) {
    return handleCronRequest(request);
}

async function handleCronRequest(request: NextRequest) {
    const startTime = Date.now();
    const results: any = {
        messageQueue: null,
        protocolScheduling: null,
        dailyCheckins: null,
        freemiumTips: null,
        conciergeCheckins: { scheduled: 0 },
    };

    try {
        // 1. Authentication (supports both Bearer header and ?token= query param)
        const authHeader = request.headers.get('authorization');
        const tokenParam = request.nextUrl.searchParams.get('token');
        const cronSecret = process.env.CRON_SECRET;

        // HIGH-1 fix: fail-closed — se CRON_SECRET não estiver configurado,
        // recusa em vez de abrir o endpoint para qualquer chamada.
        if (!cronSecret) {
            console.error('[UNIFIED CRON] CRON_SECRET não configurado — recusando request');
            return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 });
        }

        const isAuthorized =
            authHeader === `Bearer ${cronSecret}` ||
            tokenParam === cronSecret;

        if (!isAuthorized) {
            console.error('[UNIFIED CRON] Unauthorized');
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        const brazilTime = toZonedTime(new Date(), 'America/Sao_Paulo');
        const currentHour = getHours(brazilTime);

        console.log(`[UNIFIED CRON] Starting execution at ${brazilTime.toISOString()} (${currentHour}h BRT)`);

        // TASK 1: Protocol Scheduling — agenda mensagens de TODOS os protocolos ativos
        // (normais + fast-track). A idempotência por paciente (updated_at === hoje) garante
        // que cada paciente normal seja processado no máximo 1x por dia, mesmo que
        // cron-job.org bata a cada 5 min. Fast-track bypassa a idempotência.
        try {
            results.protocolScheduling = await scheduleProtocolMessages();
            console.log(`[UNIFIED CRON] Protocol scheduling results:`, results.protocolScheduling);
        } catch (e: any) {
            console.error('[UNIFIED CRON] Protocol scheduling error:', e);
            results.protocolScheduling = { success: false, error: e.message };
        }

        // Enqueue before draining, so eligible Semente messages can leave in the
        // same run while still using the central claim and weekly budget.
        try {
            results.freemiumTips = await sendFreemiumTips();
        } catch (e: any) {
            results.freemiumTips = { success: false, error: e.message };
        }

        const conciergeAssignee = process.env.CONCIERGE_STAFF_USER_ID?.trim();
        if (currentHour === 8 && conciergeAssignee) {
            try {
                const { data, error } = await createServiceRoleClient().rpc('schedule_concierge_checkins', {
                    p_assignee: conciergeAssignee,
                    p_day: formatInTimeZone(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd'),
                });
                if (error || typeof data !== 'number') throw new Error('Unable to schedule Concierge check-ins');
                results.conciergeCheckins = { scheduled: data };
            } catch {
                results.conciergeCheckins = { success: false, error: 'Não foi possível agendar os check-ins do Concierge.' };
            }
        }

        // TASK 2: Process Message Queue — envia mensagens pendentes com send_at no passado
        try {
            const queueSupabase = createServiceRoleClient();
            results.messageQueue = await processMessageQueue(queueSupabase);
            console.log(`[UNIFIED CRON] Queue results:`, results.messageQueue);
        } catch (e: any) {
            console.error('[UNIFIED CRON] Queue error:', e);
            results.messageQueue = { success: false, error: e.message };
        }

        // TASK 3: Daily Check-ins — DESATIVADO
        // Premium/VIP sem protocolo não recebe mensagens automáticas.
        // Check-ins só existem via gamificação (dentro de protocolos).
        results.dailyCheckins = { processed: 0, skipped: 0, error: null };

        const duration = Date.now() - startTime;
        const success = Object.values(results).every((result: any) => result && result.success !== false && !result.error);
        return NextResponse.json({
            success,
            durationMs: duration,
            results,
            timestamp: brazilTime.toISOString()
        }, { status: success ? 200 : 503 });

    } catch (error: any) {
        console.error('[UNIFIED CRON] Fatal error:', error);
        return NextResponse.json({
            success: false,
            error: error.message
        }, { status: 500 });
    }
}
