import type { SupabaseClient } from '@supabase/supabase-js';
import { sendWhatsappMessage } from '@/lib/twilio';

/** A handled reply requires provider acceptance AND durable chat history. */
export async function sendRecordedReply(
    supabase: SupabaseClient,
    patientId: string,
    to: string,
    text: string,
    sender: 'system' | 'me' = 'system',
): Promise<void> {
    if (!text.trim()) throw new Error('Reply text is empty');
    const sid = await sendWhatsappMessage(to, text);
    if (!sid) throw new Error('WhatsApp reply was not accepted');
    const { error } = await supabase.from('messages').insert({ patient_id: patientId, sender, text });
    // Never resend here: the provider may already have delivered the message.
    if (error) throw new Error('Reply history was not saved');
}
