import { cookies } from 'next/headers';
import Link from 'next/link';
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card';
import { createClient } from '@/lib/supabase-server';
import { PasswordResetForm } from './password-reset-form';

export default async function PasswordResetPage({ searchParams }: { searchParams: Promise<{ erro?: string; feito?: string }> }) {
    const [params, cookieStore] = await Promise.all([searchParams, cookies()]);
    if (params.feito === '1') return <main className="min-h-screen grid place-items-center bg-background p-4">
        <Card className="w-full max-w-md">
            <CardHeader><h1 className="text-2xl font-semibold">Senha atualizada</h1></CardHeader>
            <CardContent className="space-y-4">
                <p role="status">Entre com a nova senha.</p>
                <div className="flex flex-wrap gap-4 text-sm text-brand-action underline underline-offset-4">
                    <Link href="/paciente">Login do paciente</Link>
                    <Link href="/profissional">Login da equipe</Link>
                </div>
            </CardContent>
        </Card>
    </main>;

    const recoveryUser = cookieStore.get('cuidarme_recuperacao')?.value;
    const { data: { user } } = !params.erro && recoveryUser
        ? await createClient().auth.getUser() : { data: { user: null } };
    const valid = !!user && !user.is_anonymous && user.id === recoveryUser;

    return <main className="min-h-screen grid place-items-center bg-background p-4">
        <Card className="w-full max-w-md">
            <CardHeader>
                <h1 className="text-2xl font-semibold">Redefinir senha</h1>
                <CardDescription>{valid ? 'Crie uma senha de pelo menos 8 caracteres.' : 'Este link é inválido ou expirou.'}</CardDescription>
            </CardHeader>
            <CardContent>
                {valid ? <PasswordResetForm /> : <Link href="/recuperar-senha" className="text-brand-action underline">Solicitar novo link</Link>}
            </CardContent>
        </Card>
    </main>;
}
