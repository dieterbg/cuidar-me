'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { requestWhatsAppWelcome, welcomeStatusText } from '@/lib/onboarding-status';

export function WhatsAppWelcomeStatus({ patientId, canStart }: { patientId: string; canStart: boolean }) {
    const [state, setState] = useState('');
    const [requesting, setRequesting] = useState(false);
    const [error, setError] = useState('');
    const [refresh, setRefresh] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        let checks = 0;
        async function load() {
            try {
                const response = await fetch(`/api/onboarding/initiate?patientId=${encodeURIComponent(patientId)}`, { signal: controller.signal });
                if (!response.ok) return;
                const result = await response.json();
                if (controller.signal.aborted) return;
                setState(result.onboardingCompleted && result.state === 'delivered' ? 'completed' : result.state);
                if (['pending', 'processing', 'accepted'].includes(result.state) && ++checks < 12) timer = setTimeout(load, 5000);
            } catch {
                // Keep the last confirmed state when a refresh is interrupted.
            }
        }
        void load();
        return () => { controller.abort(); clearTimeout(timer); };
    }, [patientId, refresh]);

    async function retry() {
        setRequesting(true);
        setError('');
        try {
            await requestWhatsAppWelcome(patientId);
            setRefresh(current => current + 1);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Não foi possível agendar as boas-vindas.');
        } finally {
            setRequesting(false);
        }
    }

    const startAvailable = state === 'not_started' && canStart;
    const text = startAvailable ? 'Você já pode solicitar suas boas-vindas pelo WhatsApp.' : welcomeStatusText[state];
    if (!text) return null;
    return (
        <div className="mx-auto mt-4 max-w-5xl px-4 text-sm text-muted-foreground">
            <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-4 py-3">
                <span role="status">{text}</span>
                {(startAvailable || ['failed', 'cancelled'].includes(state)) && (
                    <Button size="sm" variant="outline" disabled={requesting} onClick={() => void retry()}>
                        {startAvailable ? 'Solicitar boas-vindas' : 'Tentar novamente'}
                    </Button>
                )}
                {error && <span role="alert" className="text-destructive">{error}</span>}
            </div>
        </div>
    );
}
