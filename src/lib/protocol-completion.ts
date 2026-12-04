import type { SupabaseClient } from '@supabase/supabase-js';

// Internal worker helper. Call only with an authorized service-role client.
export async function completePatientProtocol(supabase: SupabaseClient, enrollmentId: string, nextDay?: number) {
    const { data, error } = await supabase.rpc('complete_patient_protocol', {
        p_enrollment_id: enrollmentId, p_next_day: nextDay ?? null,
    });
    if (error || typeof data?.completed !== 'boolean' || typeof data?.queued !== 'boolean') {
        throw new Error('Unable to confirm protocol completion');
    }
    return data as { completed: boolean; queued: boolean; reason?: string };
}
