import { NextRequest, NextResponse } from 'next/server';
import { sendFreemiumTips } from '@/cron/send-freemium-tips';
import { validateCronAuth } from '@/lib/cron-auth';

/**
 * Enqueues Semente messages due at 08:00 BRT.
 * The unified cron or process-message-queue endpoint performs delivery.
 * 
 * Configurar no Vercel Cron Jobs (vercel.json)
 * Executar diarimente às 08:00 BRT
 * 
 * Endpoint: /api/cron/send-freemium-tips
 */
export async function GET(request: NextRequest) {
    return handleCronRequest(request);
}

export async function POST(request: NextRequest) {
    return handleCronRequest(request);
}

async function handleCronRequest(request: NextRequest) {
    try {
        const authError = validateCronAuth(request);
        if (authError) return authError;

        const result = await sendFreemiumTips();

        const success = result.success !== false && !result.error;
        return NextResponse.json({
            success,
            processed: result.processed,
            scheduled: result.scheduled ?? 0,
            tips: result.tips,
            invites: result.invites,
            error: result.error,
            timestamp: new Date().toISOString()
        }, { status: success ? 200 : 503 });

    } catch (error: any) {
        console.error('[FreemiumTips API] Error:', error);
        return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }
}
