import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Patient } from '@/lib/types';

const mocks = vi.hoisted(() => ({ list: vi.fn(), toast: vi.fn(),
    auth: { user: { id: 'staff' }, session: null, loading: false, triggerPatientsUpdate: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/ai/actions/patients', () => ({ getPatients: mocks.list }));
vi.mock('@/ai/seed-database', () => ({ seedDatabase: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({ default: ({ children, href, ...props }: any) => <a href={href} {...props}>{children}</a> }));
import PatientsListPage from '@/app/(dashboard)/patients/page';

function patient(id: string, priority?: 1 | 2 | 3, plan: 'freemium' | 'vip' = 'freemium'): Patient {
    return { id, name: id, fullName: id, status: 'active', needsAttention: true, avatar: '',
        subscription: { plan, priority: plan === 'vip' ? 3 : 1 }, protocol: null, activeCheckin: null,
        lastMessage: 'Teste', lastMessageTimestamp: '2026-11-17T12:00:00Z',
        attentionRequest: priority ? { id: id + '-request', priority, createdAt: '2026-11-17T10:00:00Z',
            reason: 'Resultado normal mencionado no relato', triggerMessage: 'Revisar', aiSummary: '', aiSuggestedReply: '' } : null,
        gamification: {} as Patient['gamification'], whatsappNumber: '',
    };
}
const links = () => screen.getAllByRole('link').map(link => link.getAttribute('href'));

describe('Patient attention view', () => {
    beforeEach(() => { vi.clearAllMocks(); mocks.list.mockResolvedValue([]); });

    it('renders high-priority freemium first and includes pending patients', async () => {
        mocks.list.mockResolvedValue([patient('vip', 1, 'vip'), { ...patient('free', 3), status: 'pending' }]);
        render(<PatientsListPage />);
        await screen.findByText('Prioridade alta');
        expect(links()).toEqual(['/patient/free', '/patient/vip']);
        expect(screen.getByRole('tab', { name: /Atenção/ }).textContent).toContain('2');
    });

    it('uses persisted priority instead of classifying symptoms or substrings as emergencies', async () => {
        mocks.list.mockResolvedValue([patient('p1', 1)]);
        render(<PatientsListPage />);
        await screen.findByText('Prioridade padrão');
        expect(screen.queryByText(/Emergência/)).toBeNull();
    });

    it('highlights a flagged patient without a request instead of inventing a classification', async () => {
        mocks.list.mockResolvedValue([patient('unknown', undefined, 'vip'), patient('high', 3), patient('medium', 2)]);
        render(<PatientsListPage />);
        await screen.findByText('Prioridade a revisar');
        expect(links()).toEqual(['/patient/high', '/patient/unknown', '/patient/medium']);
    });

    it('shows a query failure and retry, never a false empty queue or the raw database error', async () => {
        mocks.list.mockRejectedValueOnce(new Error('PRIVATE_DATABASE_ERROR')).mockResolvedValueOnce([patient('retry', 3)]);
        render(<PatientsListPage />);
        expect(await screen.findByRole('alert')).toHaveTextContent('Não foi possível carregar a fila completa');
        expect(screen.queryByText(/Nenhuma solicitação/)).toBeNull();
        expect(screen.queryByText(/PRIVATE_DATABASE_ERROR/)).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Tentar novamente' }));
        await screen.findByText('Prioridade alta');
        expect(mocks.list).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('does not show an empty queue while the request is still pending', async () => {
        let resolve!: (value: Patient[]) => void;
        mocks.list.mockReturnValueOnce(new Promise<Patient[]>(done => { resolve = done; }));
        render(<PatientsListPage />);
        expect(screen.getByText('Sincronizando dados...')).toBeInTheDocument();
        expect(screen.queryByText(/Nenhuma solicitação/)).toBeNull();
        resolve([]);
        await waitFor(() => expect(screen.getByText(/Nenhuma solicitação de atenção encontrada/)).toBeInTheDocument());
        expect(screen.queryByText(/Tudo em ordem/)).toBeNull();
    });
});
