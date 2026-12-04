'use client';

import { useEffect, useState } from 'react';
import { updateSementeWhatsAppPreference } from '@/app/portal/semente-whatsapp-actions';
import { Checkbox } from '@/components/ui/checkbox';

export function SementeWhatsAppPreference({ pathname, showPreference }: { pathname: string; showPreference: boolean }) {
    const [preference, setPreference] = useState<{ available: boolean; enabled: boolean }>();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        let current = true;
        updateSementeWhatsAppPreference().then(result => {
            if (current) setPreference(result);
        }).catch(() => {
            if (current) setError('Não foi possível carregar a preferência de WhatsApp.');
        });
        return () => { current = false; };
    }, [pathname]);

    async function savePreference(enabled: boolean) {
        setSaving(true);
        setError('');
        try {
            const result = await updateSementeWhatsAppPreference(enabled);
            setPreference(result);
            if (enabled && !result.available) setError('A autorização para WhatsApp está indisponível.');
        } catch {
            setError('Não foi possível salvar sua preferência. Tente novamente.');
        } finally {
            setSaving(false);
        }
    }

    if (!showPreference || (!preference?.available && !error)) return null;

    return (
        <section className="mx-auto mb-6 max-w-4xl px-4" aria-labelledby="semente-whatsapp-title">
            <div className="rounded-xl border bg-card p-4">
                <h2 id="semente-whatsapp-title" className="mb-2 font-semibold">WhatsApp do plano Semente</h2>
                {preference?.available && (
                    <label className="flex items-start gap-2 text-sm">
                        <Checkbox checked={preference.enabled} disabled={saving}
                            onCheckedChange={value => void savePreference(value === true)} />
                        <span>Quero receber dicas do Cuidar.me e convites para conhecer o Premium. Até duas mensagens por mês.</span>
                    </label>
                )}
                {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
            </div>
        </section>
    );
}
