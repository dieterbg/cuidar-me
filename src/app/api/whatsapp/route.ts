
import { NextRequest, NextResponse } from 'next/server';
import { validateTwilioWebhook } from '@/lib/twilio';
import { waitUntil } from '@vercel/functions';
import twilio from 'twilio';
import { loggers } from '@/lib/logger';
import { getCronSecretOrThrow } from '@/lib/cron-auth';
import { readTwilioForm, getBackgroundQueueUrl, WebhookInputError } from '@/lib/twilio-webhook-input';
import { isOptOutMessage, isUrgentMessage } from '@/lib/message-safety';

// This is the endpoint that Twilio will call when a message is received.
export async function POST(request: NextRequest) {
  try {
    const body = await readTwilioForm(request);

    const from = body.From as string;
    const messageText = body.Body as string;
    const profileName = body.ProfileName as string;
    const messageSid = body.MessageSid as string;

    // Validate the request is from Twilio before proceeding
    const isTwilioRequest = await validateTwilioWebhook(request, body);

    if (!isTwilioRequest) {
      loggers.whatsapp.warn("Received a request that failed Twilio validation.", { messageSid });
      return new NextResponse('Invalid Twilio Signature', { status: 401 });
    }

    if (!from || !messageText || !messageSid) {
      return new NextResponse('Missing required fields: From, Body or MessageSid', { status: 400 });
    }

    const { createServiceRoleClient } = await import('@/lib/supabase-server-utils');
    const supabase = createServiceRoleClient();

    // 1. O(1) Decoupled Architecture: Insert into queue immediately
    loggers.whatsapp.info(`Queueing message`, { messageSid, textLength: messageText?.length });
    const { error: queueError } = await supabase
      .from('message_queue')
      .insert({
        whatsapp_number: from,
        message_text: messageText,
        profile_name: profileName || 'Novo Contato',
        message_sid: messageSid, // Ensures Twilio retries don't duplicate processing
        status: 'pending',
        priority_hint: isUrgentMessage(messageText) ? 2 : isOptOutMessage(messageText) ? 1 : 0,
      });

    if (queueError) {
      // If it's a unique constraint violation on message_sid, it means Twilio is retrying an already queued message.
      if (queueError.code === '23505') {
        loggers.whatsapp.info(`Duplicate webhook detected. Ignoring.`, { messageSid });
      } else {
        loggers.whatsapp.error("Failed to enqueue message", queueError, { messageSid });
        return new NextResponse('Unable to queue webhook', { status: 503 });
      }
    } else {
      // 2. Fire and Forget: Trigger the queue processor in the background
      // We don't await this so Vercel can return the response to Twilio instantly.
      // AI Processor — processa a resposta do paciente
      try {
        const processUrl = getBackgroundQueueUrl();
        const expectedToken = getCronSecretOrThrow();
        waitUntil(fetch(processUrl, {
          method: 'POST', redirect: 'error', headers: { 'Authorization': `Bearer ${expectedToken}` },
        }).then(response => {
          if (!response.ok) throw new Error(`Queue processor returned ${response.status}`);
        }).catch(() => { loggers.whatsapp.error('Failed to trigger background processor', { messageSid }); }));
      } catch {
        // Receipt is already durable. The independent worker can drain it after recovery.
        loggers.whatsapp.error('Webhook processor configuration is missing or invalid', { messageSid });
      }
    }

    // 3. Respond to Twilio with empty TwiML in < 200ms to confirm receipt.
    const twiml = new twilio.twiml.MessagingResponse();
    return new Response(twiml.toString(), {
      headers: { 'Content-Type': 'text/xml' },
      status: 200,
    });

  } catch (error: any) {
    if (error instanceof WebhookInputError) return new NextResponse(error.message, { status: error.status });
    loggers.whatsapp.error("Error processing Twilio webhook", error);
    return new NextResponse('Webhook Error', { status: 500 });
  }
}
