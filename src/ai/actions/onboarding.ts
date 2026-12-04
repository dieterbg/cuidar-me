import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { getStepMessage, processStepResponse, type OnboardingState } from '@/ai/onboarding';
import { sendRecordedReply } from '@/lib/whatsapp-reply';

export async function getWhatsAppOnboardingStage(patientId: string): Promise<'none' | 'waiting' | 'active'> {
    const supabase = createServiceRoleClient();
    const { data, error } = await supabase.from('onboarding_states').select('id,welcome_message_id')
        .eq('patient_id', patientId).eq('step', 'welcome').is('completed_at', null).maybeSingle();
    if (error) throw new Error('Unable to read the patient welcome state');
    if (!data) return 'none';
    if (!data.welcome_message_id) return 'active';

    const { data: message, error: messageError } = await supabase.from('scheduled_messages').select('delivery_state')
        .eq('id', data.welcome_message_id).eq('patient_id', patientId).maybeSingle();
    if (messageError) throw new Error('Unable to read welcome delivery state');
    return message?.delivery_state === 'accepted' || message?.delivery_state === 'delivered' ? 'active' : 'waiting';
}

/** Internal handler, serialized per recipient by the incoming worker. */
export async function handleOnboardingReply(patientId: string, whatsappNumber: string, messageText: string) {
    const supabase = createServiceRoleClient();
    try {
        const { data: state, error } = await supabase.from('onboarding_states').select('id,plan,data')
            .eq('patient_id', patientId).eq('step', 'welcome').is('completed_at', null).maybeSingle();
        if (error || !state) return { success: false };

        const { error: validationError } = processStepResponse('welcome', messageText, state.data ?? {});
        const declined = validationError === 'CANCEL_ONBOARDING';
        if (validationError && !declined) {
            await sendRecordedReply(supabase, patientId, whatsappNumber, validationError);
            return { success: true, completed: false };
        }

        if (!declined) {
            const text = getStepMessage('complete', state.plan as OnboardingState['plan']);
            await sendRecordedReply(supabase, patientId, whatsappNumber, text);
        }

        const { data: completed, error: finishError } = await supabase.rpc('finish_patient_welcome', {
            p_patient_id: patientId, p_onboarding_id: state.id, p_declined: declined,
        });
        if (finishError || completed !== true) return { success: false };

        if (declined) {
            await sendRecordedReply(supabase, patientId, whatsappNumber,
                'Seu cadastro foi marcado como inativo. Caso queira retomar o acompanhamento, fale com a clínica.');
        }
        return { success: true, completed: true };
    } catch {
        return { success: false };
    }
}
