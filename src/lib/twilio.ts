import twilio from 'twilio';
import { NextRequest } from 'next/server';
import { getTwilioCredentialsInternal } from '@/lib/twilio-credentials';
import { normalizeBrazilianNumber } from '@/lib/utils';
import { reserveWhatsAppSend, recordWhatsAppDispatch, WhatsAppDeliveryError, type WhatsAppPurpose } from '@/lib/whatsapp-policy';


// This function dynamically gets the Twilio client.
async function getTwilioClient() {
    const creds = await getTwilioCredentialsInternal();

    // Prioritize values from .env.local for easier local configuration
    const accountSid = process.env.TWILIO_ACCOUNT_SID || creds?.accountSid;
    const authToken = process.env.TWILIO_AUTH_TOKEN || creds?.authToken;

    if (!accountSid || !authToken) {
        console.error("[Twilio] ERRO: Credenciais do Twilio (Account SID ou Auth Token) não configuradas.");
        return null;
    }

    return twilio(accountSid, authToken);
}


export async function sendWhatsappMessage(
    to: string,
    body: string,
    options?: { contentSid?: string; contentVariables?: Record<string, string>; purpose?: WhatsAppPurpose; scheduledMessageId?: string; manualAttemptId?: string }
): Promise<string | null> {
    const twilioClient = await getTwilioClient();
    if (!twilioClient) {
        console.error("[Twilio] Falha ao enviar mensagem: Cliente Twilio não inicializado.");
        return null;
    }

    // Normalizar o número de destino
    const normalizedTo = normalizeBrazilianNumber(to);

    // Get the configured Twilio phone number
    const creds = await getTwilioCredentialsInternal();
    const fromNumber = process.env.TWILIO_PHONE_NUMBER || creds?.phoneNumber;

    if (!fromNumber) {
        console.error("[Twilio] ERRO: Nenhum número de telefone do Twilio configurado.");
        return null;
    }

    // Consent is checked for EVERY path, including manual messages and replies.
    // Proactive callers share an atomic four-contact / rolling-seven-day budget.
    const reservation = options?.manualAttemptId
        ? await reserveWhatsAppSend(to, options?.purpose ?? 'reply', options?.scheduledMessageId, options.manualAttemptId)
        : await reserveWhatsAppSend(to, options?.purpose ?? 'reply', options?.scheduledMessageId);
    if (reservation.sid) return reservation.sid;
    const reservationId = reservation.reservationId!;

    // Optional: register a status callback so Twilio reports delivery events
    // (delivered / read / failed / 63049 / 63016) back to our webhook.
    const publicBaseUrl = process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_APP_URL ||
        (process.env.VERCEL_ENV === 'production' ? process.env.VERCEL_PROJECT_PRODUCTION_URL : undefined) || process.env.VERCEL_URL;
    const statusCallback = publicBaseUrl
        ? (publicBaseUrl.startsWith('http') ? publicBaseUrl : `https://${publicBaseUrl}`) + `/api/whatsapp/status?dispatch=${encodeURIComponent(reservationId)}`
        : undefined;

    try {
        const messageParams: any = {
            from: fromNumber,
            to: normalizedTo,
            ...(statusCallback ? { statusCallback } : {}),
        };

        // 1. Enviar via Template se houver ContentSid
        if (options?.contentSid) {
            // Twilio Content API rejeita newlines (\n) em variáveis de template (error 21656).
            // Sanitizar: substituir quebras de linha por separadores visuais.
            const sanitizedVars = options.contentVariables
                ? Object.fromEntries(
                    Object.entries(options.contentVariables).map(([k, v]) => [
                        k,
                        v.replace(/\n\n/g, ' · ').replace(/\n/g, ' · ')
                    ])
                )
                : undefined;

                const templateParams = {
                    ...messageParams,
                    contentSid: options.contentSid,
                    contentVariables: sanitizedVars ? JSON.stringify(sanitizedVars) : undefined
                };
                const message = await twilioClient.messages.create(templateParams);
                await recordWhatsAppDispatch(reservationId, 'accepted', message.sid);
                console.log(`[Twilio] ✅ Template enviado. SID: ${message.sid} (ContentSID: ${options.contentSid})`);
                return message.sid;
        }

        // 2. Enviar via Body (apenas para mensagens SEM template — ex: freeform dentro da janela 24h)
        const message = await twilioClient.messages.create({
            ...messageParams,
            body: body
        });
        await recordWhatsAppDispatch(reservationId, 'accepted', message.sid);

        console.log(`[Twilio] ✅ Mensagem enviada via BODY. SID: ${message.sid}`);
        return message.sid;
    } catch (error: any) {
        // Network timeouts may happen AFTER provider acceptance. Retrying those
        // blindly duplicates messages; only a confirmed 429 is auto-retryable.
        const rejected = Number(error.status) >= 400 && Number(error.status) < 500;
        try {
            await recordWhatsAppDispatch(reservationId, rejected ? 'failed' : 'unknown');
        } catch {
            console.error('[Twilio] Unable to persist dispatch outcome');
        }
        throw new WhatsAppDeliveryError(!rejected, Number(error.status) === 429);
    }
}


export async function validateTwilioWebhook(request: NextRequest, body: any) {
    // LOW-1 fix: usar variável explícita em vez de NODE_ENV.
    // NODE_ENV poderia ser acidentalmente 'development' em Vercel Preview,
    // abrindo o webhook para requisições não assinadas.
    // Para pular validação em dev local, setar SKIP_TWILIO_VALIDATION=1 no .env.local
    if (process.env.SKIP_TWILIO_VALIDATION === '1') {
        const isLocalDev = process.env.NODE_ENV === 'development' && !process.env.VERCEL && !process.env.VERCEL_ENV;
        if (!isLocalDev) {
            console.error('[Twilio] SKIP_TWILIO_VALIDATION ignorado fora de dev local.');
            return false;
        }
        return true;
    }

    const signature = request.headers.get('x-twilio-signature');
    if (!signature) return false;

    // Vercel proxy headers
    const protocol = request.headers.get('x-forwarded-proto') || 'https';
    const host = request.headers.get('host') || request.nextUrl.host;

    // Check multiple possible URLs because Twilio signature validation is very sensitive to the exact string
    const urlFromHeaders = `${protocol}://${host}${request.nextUrl.pathname}${request.nextUrl.search}`;
    const urlFromEnv = process.env.NEXT_PUBLIC_APP_URL
        ? `${process.env.NEXT_PUBLIC_APP_URL}${request.nextUrl.pathname}${request.nextUrl.search}`
        : null;

    const creds = await getTwilioCredentialsInternal();
    const authToken = process.env.TWILIO_AUTH_TOKEN || creds?.authToken;

    if (!authToken) return false;

    const isValid = twilio.validateRequest(authToken, signature, urlFromHeaders, body);

    if (!isValid && urlFromEnv && urlFromEnv !== urlFromHeaders) {
        // Fallback to Env URL if headers-based one fails
        return twilio.validateRequest(authToken, signature, urlFromEnv, body);
    }

    return isValid;
}
