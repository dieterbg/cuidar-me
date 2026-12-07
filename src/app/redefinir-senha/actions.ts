'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase-server';

export async function updateRecoveryPassword(
    _previous: { error: string }, form: FormData
): Promise<{ error: string }> {
    const password = String(form.get('password') || '');
    if (password.length < 8 || password.length > 72) {
        return { error: 'Informe uma senha de 8 a 72 caracteres.' };
    }
    if (password !== form.get('confirmation')) return { error: 'As senhas precisam ser iguais.' };
    const cookieStore = await cookies();
    const supabase = createClient();
    const { data: { user }, error } = await supabase.auth.getUser();
    if (error || !user || user.is_anonymous || cookieStore.get('cuidarme_recuperacao')?.value !== user.id) {
        return { error: 'O link expirou. Solicite um novo link de recuperação.' };
    }

    const result = await supabase.auth.updateUser({ password });
    if (result.error) {
        return { error: 'Não foi possível salvar a senha. Tente uma senha diferente da anterior.' };
    }

    await supabase.auth.signOut({ scope: 'local' });
    cookieStore.delete('cuidarme_recuperacao');
    redirect('/redefinir-senha?feito=1');
}
