'use server';

import { createClient } from '@/lib/supabase-server';

export async function requestPasswordRecovery(
    _previous: { sent: boolean; error?: string },
    form: FormData
): Promise<{ sent: boolean; error?: string }> {
    const email = String(form.get('email') || '').trim();
    if (!email || email.length > 254 || !email.includes('@')) {
        return { sent: false, error: 'Informe um e-mail válido.' };
    }
    const failure = { sent: false, error: 'Não foi possível concluir a solicitação. Tente novamente.' };
    try {
        const site = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_SITE_URL
            || (process.env.VERCEL_URL && 'https://' + process.env.VERCEL_URL);
        if (!site) return failure;
        const redirectTo = new URL('/auth/recuperacao', site).href;
        const result = await createClient().auth.resetPasswordForEmail(email, { redirectTo });
        if (result.error && result.error.status !== 429 && result.error.status !== 404) return failure;
        return { sent: true };
    } catch {
        return failure;
    }
}
