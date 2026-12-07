'use client';

import { useActionState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { requestPasswordRecovery } from './actions';

export default function PasswordRecoveryPage() {
    const [{ sent, error }, requestRecovery, sending] = useActionState(requestPasswordRecovery, { sent: false });

    return <main className="min-h-screen grid place-items-center bg-background p-4">
        <Card className="w-full max-w-md">
            <CardHeader>
                <h1 className="text-2xl font-semibold">Recuperar senha</h1>
                <CardDescription>Informe o e-mail associado à sua conta.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                {sent ? <p role="status">
                    Se houver uma conta associada, você receberá um link. Abra-o no mesmo navegador em que solicitou a recuperação.
                </p> : <form action={requestRecovery} className="space-y-4">
                    <div className="space-y-2">
                        <Label htmlFor="recovery-email">E-mail</Label>
                        <Input id="recovery-email" name="email" type="email" autoComplete="email" maxLength={254} required disabled={sending} />
                    </div>
                    {error && <p role="alert" className="text-destructive">{error}</p>}
                    <Button type="submit" className="w-full bg-brand-action text-white hover:bg-brand-action-hover" disabled={sending}>
                        {sending ? 'Solicitando…' : 'Solicitar link'}
                    </Button>
                </form>}
                <div className="flex flex-wrap gap-4 text-sm text-brand-action underline underline-offset-4">
                    <Link href="/paciente">Login do paciente</Link>
                    <Link href="/profissional">Login da equipe</Link>
                </div>
            </CardContent>
        </Card>
    </main>;
}
