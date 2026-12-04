'use server';

import { createServiceRoleClient, getCurrentUser } from '@/lib/supabase-server-utils';

export async function updateSementeWhatsAppPreference(enabled: boolean | null = null) {
    const unavailable = { available: false, enabled: false };
    if (enabled !== null && typeof enabled !== 'boolean') return unavailable;

    const user = await getCurrentUser();
    if (!user) return unavailable;

    const { data, error } = await createServiceRoleClient().rpc('update_semente_whatsapp_preference', {
        p_user_id: user.id,
        p_enabled: enabled,
    });
    if (error || !data) throw new Error('Não foi possível atualizar a preferência de WhatsApp.');
    return { available: data.available === true, enabled: data.enabled === true };
}
