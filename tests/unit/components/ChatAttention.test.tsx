import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Patient } from '@/lib/types';

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), send: vi.fn(), details: vi.fn(), toast: vi.fn(), lookup: vi.fn(),
    auth: { profile: { role: 'admin' } } }));
vi.mock('@/ai/actions/messages', () => ({ getManualWhatsappState: mocks.lookup, resolvePatientAttention: mocks.resolve, addMessageAndSendWhatsapp: mocks.send }));
vi.mock('@/ai/actions/patients', () => ({ getPatientDetails: mocks.details }));
vi.mock('@/ai/actions/clinical-summary', () => ({ getClinicalSummaryAction: vi.fn() }));
vi.mock('@/ai/flows/suggest-whatsapp-replies', () => ({ suggestWhatsappReplies: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
import { ChatPanel } from '@/components/chat-panel';

const patientId = '10000000-0000-4000-8000-000000000001';
const requestId = '20000000-0000-4000-8000-000000000001';
const patient = (): Patient => ({ id: patientId, name: 'Paciente de teste', fullName: 'Paciente de teste',
    avatar: '', status: 'active', needsAttention: true, subscription: { plan: 'vip', priority: 3 },
    protocol: null, activeCheckin: null, lastMessage: '', lastMessageTimestamp: '2026-11-19T10:00:00Z',
    whatsappNumber: 'whatsapp:+5511999990000', gamification: {} as Patient['gamification'],
    attentionRequest: { id: requestId, priority: 3, createdAt: '2026-11-19T10:00:00Z',
        reason: 'Revisar relato', triggerMessage: 'Sintetico', aiSummary: 'Resumo sintetico', aiSuggestedReply: 'Rascunho para revisar' },
});
const receipt = { success: true, status: 'resolved', requestId, remainingOpen: 0 };
async function view(p = patient(), onPatientUpdate = vi.fn()) {
    const props = { patient: p, conversation: [], onNewMessage: vi.fn(), onPatientUpdate, showAnalysis: true };
    const rendered = render(<ChatPanel {...props} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Consultar registros de envio' })).toBeEnabled());
    return { ...rendered, props, onPatientUpdate };
}
const resolveButton = () => screen.getByRole('button', { name: 'Resolver este alerta' });

describe('Chat single-alert resolution', async () => {
    beforeEach(() => {
        vi.clearAllMocks(); mocks.lookup.mockResolvedValue({ success: true, result: null }); mocks.auth.profile.role = 'admin';
        mocks.resolve.mockResolvedValue(receipt);
        mocks.send.mockResolvedValue({ success: true, dispatchStatus: 'accepted', historyStatus: 'saved',
            patientSummaryStatus: 'saved', auditStatus: 'saved', requiresReconciliation: false });
        mocks.details.mockResolvedValue({ patient: { ...patient(), needsAttention: false, attentionRequest: null } });
    });

    it('resolves exactly the displayed ID, refreshes, and never claims the patient was attended', async () => {
        const { onPatientUpdate } = await view();
        fireEvent.click(resolveButton());
        await waitFor(() => expect(onPatientUpdate).toHaveBeenCalledTimes(1));
        expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(patientId, requestId);
        expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Alerta resolvido' }));
        expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain('marcado como atendido');
    });

    it('leaves the alert visible and does not report success for a returned failure', async () => {
        mocks.resolve.mockResolvedValue({ success: false, error: 'Falha segura' });
        const { onPatientUpdate } = await view();
        fireEvent.click(resolveButton());
        await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Resolução não confirmada' })));
        expect(mocks.details).not.toHaveBeenCalled(); expect(onPatientUpdate).not.toHaveBeenCalled();
        expect(screen.getByText('Resumo sintetico')).toBeInTheDocument();
    });

    it('does not reveal a thrown exception or hide the alert', async () => {
        mocks.resolve.mockRejectedValue(new Error('PRIVATE_EXCEPTION'));
        const { onPatientUpdate } = await view();
        fireEvent.click(resolveButton());
        await waitFor(() => expect(mocks.toast).toHaveBeenCalled());
        expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain('PRIVATE_EXCEPTION');
        expect(onPatientUpdate).not.toHaveBeenCalled();
    });

    it('distinguishes confirmed resolution from a failed refresh', async () => {
        mocks.details.mockRejectedValue(new Error('PRIVATE_REFRESH_ERROR'));
        const { onPatientUpdate } = await view();
        fireEvent.click(resolveButton());
        await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Alerta resolvido; atualização pendente' })));
        expect(onPatientUpdate).not.toHaveBeenCalled();
        expect(screen.getByText('Resumo sintetico')).toBeInTheDocument();
        expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain('PRIVATE_REFRESH_ERROR');
    });

    it('displays a remaining alert returned by the refreshed patient instead of clearing all attention', async () => {
        const next = { ...patient(), attentionRequest: { ...patient().attentionRequest!, id: 'next-alert', reason: 'Novo alerta' } };
        mocks.details.mockResolvedValue({ patient: next });
        const { onPatientUpdate } = await view();
        fireEvent.click(resolveButton());
        await waitFor(() => expect(onPatientUpdate).toHaveBeenCalledWith(next));
        expect(next.needsAttention).toBe(true);
    });

    it('guards double clicks while the same request is pending', async () => {
        let complete!: (value: typeof receipt) => void;
        mocks.resolve.mockReturnValue(new Promise(done => { complete = done; }));
        await view();
        fireEvent.click(resolveButton()); fireEvent.click(resolveButton());
        expect(resolveButton()).toBeDisabled();
        expect(mocks.resolve).toHaveBeenCalledTimes(1);
        await act(async () => { complete(receipt); });
        await waitFor(() => expect(resolveButton()).not.toBeDisabled());
    });

    it('does not apply an old resolution response after switching patients', async () => {
        let complete!: (value: typeof receipt) => void;
        mocks.resolve.mockReturnValue(new Promise(done => { complete = done; }));
        const { rerender, props, onPatientUpdate } = await view();
        fireEvent.click(resolveButton());
        rerender(<ChatPanel {...props} patient={{ ...patient(), id: 'other-patient' }} />);
        await act(async () => { complete(receipt); });
        expect(onPatientUpdate).not.toHaveBeenCalled();
        expect(mocks.details).not.toHaveBeenCalled(); expect(mocks.toast).not.toHaveBeenCalled();
    });

    it('does not update or toast after the component unmounts', async () => {
        let complete!: (value: typeof receipt) => void;
        mocks.resolve.mockReturnValue(new Promise(done => { complete = done; }));
        const { unmount, onPatientUpdate } = await view();
        fireEvent.click(resolveButton()); unmount();
        await act(async () => { complete(receipt); });
        expect(onPatientUpdate).not.toHaveBeenCalled(); expect(mocks.toast).not.toHaveBeenCalled();
    });

    it('never resolves an alert automatically after sending a message', async () => {
        await view();
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Mensagem manual' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));
        await waitFor(() => expect(mocks.details).toHaveBeenCalled());
        expect(mocks.send).toHaveBeenCalledExactlyOnceWith(patientId, '', 'Mensagem manual', expect.any(String));
        expect(mocks.resolve).not.toHaveBeenCalled();
    });

    it('uses a suggestion as a draft without sending or resolving', async () => {
        await view();
        fireEvent.click(screen.getByRole('button', { name: 'Usar como rascunho' }));
        expect(screen.getByRole('textbox')).toHaveValue('Rascunho para revisar');
        expect(mocks.send).not.toHaveBeenCalled(); expect(mocks.resolve).not.toHaveBeenCalled();
    });

    it('does not offer patient-wide resolution for an unidentified flag', async () => {
        await view({ ...patient(), attentionRequest: null });
        expect(screen.getByText(/Sinalização sem alerta identificado/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Resolver|Resolvido/ })).toBeNull();
    });

    it('disables resolution for a legacy request without an ID', async () => {
        await view({ ...patient(), attentionRequest: { ...patient().attentionRequest!, id: undefined } });
        expect(resolveButton()).toBeDisabled();
    });

    it('shows a real alert despite a stale false patient flag', async () => {
        await view({ ...patient(), needsAttention: false });
        expect(resolveButton()).toBeEnabled();
    });

    it('does not allow a patient role to resolve or use internal suggestions', async () => {
        mocks.auth.profile.role = 'paciente';
        await view();
        expect(resolveButton()).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Usar como rascunho' })).toBeDisabled();
    });

    it('reports an already-resolved retry without claiming another write', async () => {
        mocks.resolve.mockResolvedValue({ ...receipt, status: 'already_resolved' });
        await view(); fireEvent.click(resolveButton());
        await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Alerta já estava resolvido' })));
    });
});
