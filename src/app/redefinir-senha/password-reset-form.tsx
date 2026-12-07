'use client';

import { useActionState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { updateRecoveryPassword } from './actions';

export function PasswordResetForm() {
    const [{ error }, savePassword, saving] = useActionState(updateRecoveryPassword, { error: '' });

    return <form action={savePassword} className="space-y-4">
        <div className="space-y-2">
            <Label htmlFor="new-password">Nova senha</Label>
            <Input id="new-password" type="password" name="password" autoComplete="new-password"
                disabled={saving} required minLength={8} maxLength={72} />
        </div>
        <div className="space-y-2">
            <Label htmlFor="confirm-password">Confirmar a senha</Label>
            <Input id="confirm-password" type="password" name="confirmation" autoComplete="new-password"
                disabled={saving} required minLength={8} maxLength={72} />
        </div>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <Button type="submit" className="w-full bg-brand-action text-white hover:bg-brand-action-hover" disabled={saving}>
            {saving ? 'Salvando…' : 'Salvar nova senha'}
        </Button>
    </form>;
}
