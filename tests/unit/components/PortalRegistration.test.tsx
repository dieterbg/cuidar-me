import React from 'react';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    findPatient: vi.fn(),
    createPatient: vi.fn(),
    router: { push: vi.fn(), replace: vi.fn() },
    auth: {
        user: { id: 'patient-user', email: 'patient@example.test', user_metadata: {} },
        profile: {
            role: 'paciente',
            display_name: 'Paciente Teste',
            phone: '11900000000',
            privacy_consent_at: '2026-12-07T12:00:00Z',
            whatsapp_consent_at: '2026-12-07T12:00:00Z',
            ai_consent_at: '2026-12-07T12:00:00Z',
        },
        loading: false,
        signOut: vi.fn(),
    },
}));

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('next/navigation', () => ({
    usePathname: () => '/portal/welcome',
    useRouter: () => mocks.router,
}));
vi.mock('@/ai/actions/patients', () => ({ createPatientRecord: mocks.createPatient }));
vi.mock('@/lib/supabase-client', () => ({
    createClient: () => ({
        from: () => ({ select: () => ({ eq: () => ({ maybeSingle: mocks.findPatient }) }) }),
        channel: () => ({ on: () => ({ subscribe: () => ({}) }) }),
        removeChannel: vi.fn(),
    }),
}));
vi.mock('@/components/whatsapp-welcome-status', () => ({ WhatsAppWelcomeStatus: () => null }));
vi.mock('@/components/semente-whatsapp-preference', () => ({ SementeWhatsAppPreference: () => null }));

import PortalLayout from '@/app/portal/layout';

it.each([
    ['premium', '💎 Premium'],
    ['vip', '👑 Concierge'],
])('shows the saved %s plan on first access after registration', async (plan, label) => {
    mocks.findPatient.mockReset();
    mocks.createPatient.mockReset();
    mocks.findPatient.mockResolvedValueOnce({ data: null, error: null }).mockResolvedValueOnce({
        data: { id: 'patient-row', full_name: 'Paciente Teste', plan, status: 'active' },
        error: null,
    });
    mocks.createPatient.mockResolvedValue({ success: true, patientId: 'patient-row' });

    render(<PortalLayout><p>Portal do paciente</p></PortalLayout>);

    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.queryByText('🌱 Semente')).not.toBeInTheDocument();
    expect(mocks.createPatient).toHaveBeenCalledTimes(1);
    expect(mocks.createPatient).toHaveBeenCalledWith(expect.objectContaining({
        fullName: 'Paciente Teste',
        whatsappNumber: '11900000000',
    }));
});
