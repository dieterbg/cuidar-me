import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Patient } from '@/lib/types';
import type { ManualSendResult } from '@/lib/manual-whatsapp';

const mocks = vi.hoisted(() => ({ send: vi.fn(), resolve: vi.fn(), details: vi.fn(), toast: vi.fn(), lookup: vi.fn(), cancel: vi.fn() }));
vi.mock('@/ai/actions/messages', () => ({ addMessageAndSendWhatsapp: mocks.send, getManualWhatsappState: mocks.lookup,
    cancelManualWhatsappAttempt: mocks.cancel, resolvePatientAttention: mocks.resolve }));
vi.mock('@/ai/actions/patients', () => ({ getPatientDetails: mocks.details }));
vi.mock('@/ai/actions/clinical-summary', () => ({ getClinicalSummaryAction: vi.fn() }));
vi.mock('@/ai/flows/suggest-whatsapp-replies', () => ({ suggestWhatsappReplies: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ profile: { role: 'admin' } }) }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
import { ChatPanel } from '@/components/chat-panel';

const p = '10000000-0000-4000-8000-000000000001';
const attempt = '20000000-0000-4000-8000-000000000001';
const patient = (id = p): Patient => ({ id, name: id, fullName: id, avatar: '', status: 'active', needsAttention: false,
    subscription: { plan: 'vip', priority: 3 }, protocol: null, activeCheckin: null, attentionRequest: null,
    lastMessage: '', lastMessageTimestamp: '2026-11-19T10:00:00Z', whatsappNumber: '11999990000', gamification: {} as Patient['gamification'] });
const accepted: ManualSendResult = { success: true, dispatchStatus: 'accepted', historyStatus: 'saved',
    patientSummaryStatus: 'saved', auditStatus: 'saved', requiresReconciliation: false };
const uncertain: ManualSendResult = { success: false, dispatchStatus: 'unconfirmed', historyStatus: 'not_attempted',
    patientSummaryStatus: 'not_attempted', auditStatus: 'not_attempted', requiresReconciliation: true };
const cancellable = { ...uncertain, canCancel: true, attemptId: attempt };
const cancelled = { ...uncertain, dispatchStatus: 'cancelled', requiresReconciliation: false, attemptId: attempt };
async function view() {
    const props = { patient: patient(), conversation: [], onNewMessage: vi.fn(), onPatientUpdate: vi.fn(), showAnalysis: false };
    const rendered = render(<ChatPanel {...props} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Consultar registros de envio' })).toBeEnabled());
    return { ...rendered, props };
}
const send = () => fireEvent.click(screen.getByRole('button', { name: 'Enviar mensagem' }));
const draft = (text = 'Rascunho sintetico') => fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });

describe('Manual send receipts in the chat', async () => {
    beforeEach(() => {
        vi.clearAllMocks(); mocks.lookup.mockResolvedValue({ success: true, result: null }); mocks.send.mockResolvedValue(accepted);
        mocks.details.mockResolvedValue({ patient: patient() });
        mocks.cancel.mockResolvedValue({ success: true, status: 'cancelled', attemptId: attempt });
    });

    it('says accepted, not delivered, clears the submitted draft and sends no browser recipient', async () => {
        const { props } = await view(); draft(); send();
        await screen.findByRole('status');
        expect(screen.getByRole('status')).toHaveTextContent('Mensagem aceita pelo provedor');
        expect(screen.getByRole('status')).toHaveTextContent('Entrega e leitura ainda não confirmadas');
        expect(screen.getByRole('textbox')).toHaveValue('');
        expect(mocks.send).toHaveBeenCalledExactlyOnceWith(p, '', 'Rascunho sintetico', expect.any(String));
        expect(props.onPatientUpdate).toHaveBeenCalled(); expect(mocks.resolve).not.toHaveBeenCalled();
    });

    it('does not describe a failed refresh as a failed send or preserve a retryable submitted draft', async () => {
        mocks.details.mockRejectedValue(new Error('PRIVATE_REFRESH_INFO'));
        await view(); draft(); send();
        expect(await screen.findByRole('alert')).toHaveTextContent('Envio aceito; atualização pendente');
        expect(screen.getByRole('textbox')).toHaveValue('');
        expect(screen.queryByText(/PRIVATE_REFRESH_INFO/)).toBeNull();
        send(); expect(mocks.send).toHaveBeenCalledTimes(1);
    });

    it('keeps acceptance distinct when history was not confirmed and does not fetch a false history', async () => {
        mocks.send.mockResolvedValue({ ...accepted, success: false, historyStatus: 'unconfirmed',
            patientSummaryStatus: 'not_attempted', requiresReconciliation: true });
        await view(); draft(); send();
        expect(await screen.findByRole('alert')).toHaveTextContent('Envio aceito; registro incompleto');
        expect(screen.getByRole('alert')).toHaveTextContent('Histórico não confirmado');
        expect(screen.getByRole('textbox')).toHaveValue('');
        expect(mocks.details).not.toHaveBeenCalled();
    });

    it('shows a pending audit without inviting another provider send', async () => {
        mocks.send.mockResolvedValue({ ...accepted, success: false, auditStatus: 'unconfirmed', requiresReconciliation: true });
        await view(); draft(); send();
        expect(await screen.findByRole('alert')).toHaveTextContent('auditoria não confirmada');
        expect(screen.getByRole('alert')).toHaveTextContent('sem reenviar');
        expect(mocks.send).toHaveBeenCalledTimes(1);
    });

    it('preserves the draft and blocks another send when acceptance is uncertain', async () => {
        mocks.send.mockResolvedValue(uncertain);
        await view(); draft(); send();
        expect(await screen.findByRole('alert')).toHaveTextContent('Envio sem confirmação');
        expect(screen.getByRole('textbox')).toHaveValue('Rascunho sintetico');
        expect(screen.getByRole('button', { name: 'Enviar mensagem' })).toBeDisabled();
        send(); expect(mocks.send).toHaveBeenCalledTimes(1);
    });

    it('treats a lost server-action response as uncertain without revealing raw exceptions', async () => {
        mocks.send.mockRejectedValue(new Error('PRIVATE_NETWORK_ERROR'));
        await view(); draft(); send();
        expect(await screen.findByRole('alert')).toHaveTextContent('Envio sem confirmação');
        expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain('PRIVATE_NETWORK_ERROR');
        expect(mocks.details).not.toHaveBeenCalled();
    });

    it('does not trust an old success-only response without an acceptance receipt', async () => {
        mocks.send.mockResolvedValue({ success: true });
        await view(); draft(); send();
        expect(await screen.findByRole('alert')).toHaveTextContent('Envio sem confirmação');
        expect(screen.getByRole('button', { name: 'Enviar mensagem' })).toBeDisabled();
    });

    it.each(['not_attempted', 'blocked', 'rejected'])('preserves a draft for a known unsent state: %s', async dispatchStatus => {
        mocks.send.mockResolvedValue({ ...uncertain, dispatchStatus, requiresReconciliation: false, error: 'Verifique o canal.' });
        await view(); draft(); send();
        expect(await screen.findByRole('alert')).toHaveTextContent('Envio não realizado');
        await waitFor(() => expect(screen.getByRole('button', { name: 'Enviar mensagem' })).toBeEnabled());
        expect(screen.getByRole('textbox')).toHaveValue('Rascunho sintetico');
    });

    it('prevents double clicks before the action finishes', async () => {
        let complete!: (value: ManualSendResult) => void;
        mocks.send.mockReturnValue(new Promise(done => { complete = done; }));
        await view(); draft(); send(); send();
        expect(mocks.send).toHaveBeenCalledTimes(1);
        await act(async () => { complete(accepted); });
    });

    it('isolates drafts by patient and does not apply an old refresh to the new patient', async () => {
        let complete!: (value: ManualSendResult) => void;
        mocks.send.mockReturnValue(new Promise(done => { complete = done; }));
        const { rerender, props } = await view(); draft('Mensagem do primeiro'); send();
        rerender(<ChatPanel {...props} patient={patient('other-patient')} />);
        expect(screen.getByRole('textbox')).toHaveValue('');
        await act(async () => { complete(accepted); });
        expect(props.onPatientUpdate).not.toHaveBeenCalled(); expect(mocks.toast).not.toHaveBeenCalled();
        draft('Mensagem do segundo');
        rerender(<ChatPanel {...props} />);
        expect(screen.getByRole('textbox')).toHaveValue('');
        rerender(<ChatPanel {...props} patient={patient('other-patient')} />);
        expect(screen.getByRole('textbox')).toHaveValue('Mensagem do segundo');
    });

    it('retains an uncertainty warning when switching away and back within the component', async () => {
        mocks.send.mockResolvedValue(uncertain);
        const { rerender, props } = await view(); draft(); send();
        await screen.findByRole('alert');
        mocks.lookup.mockResolvedValue({ success: true, result: uncertain });
        rerender(<ChatPanel {...props} patient={patient('other-patient')} />);
        expect(screen.queryByRole('alert')).toBeNull();
        rerender(<ChatPanel {...props} />);
        expect(screen.getByRole('button', { name: 'Enviar mensagem' })).toBeDisabled();
    });

    it('does not toast or update a patient after unmounting', async () => {
        let complete!: (value: ManualSendResult) => void;
        mocks.send.mockReturnValue(new Promise(done => { complete = done; }));
        const { unmount, props } = await view(); draft(); send(); unmount();
        await act(async () => { complete(accepted); });
        expect(props.onPatientUpdate).not.toHaveBeenCalled(); expect(mocks.toast).not.toHaveBeenCalled();
    });

    it('enforces the shared composer bound and prevents programmatic oversized input from dispatching', async () => {
        await view();
        expect(screen.getByRole('textbox')).toHaveAttribute('maxlength', '2000');
        draft('x'.repeat(2001)); send();
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('checks durable state before enabling any send after mount', async () => {
        let complete!: (value: any) => void;
        mocks.lookup.mockReturnValue(new Promise(done => { complete = done; }));
        render(<ChatPanel patient={patient()} conversation={[]} onNewMessage={vi.fn()} onPatientUpdate={vi.fn()} showAnalysis={false} />);
        expect(screen.getByRole('textbox')).toBeDisabled();
        send(); expect(mocks.send).not.toHaveBeenCalled();
        await act(async () => { complete({ success: true, result: null }); });
        await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
    });

    it('restores a pending send from the server after a completely new mount', async () => {
        mocks.lookup.mockResolvedValue({ success: true, result: uncertain });
        const first = await view();
        expect(screen.getByRole('textbox')).toBeDisabled(); first.unmount();
        await view();
        expect(screen.getByRole('alert')).toHaveTextContent('Tentativa pendente de conciliação');
        expect(screen.getByRole('textbox')).toBeDisabled(); expect(mocks.send).not.toHaveBeenCalled();
    });

    it('repairs via lookup and releases the composer without calling the send action', async () => {
        mocks.lookup.mockResolvedValueOnce({ success: true, result: { ...accepted, success: false, requiresReconciliation: true } })
            .mockResolvedValueOnce({ success: true, result: accepted });
        await view();
        fireEvent.click(screen.getByRole('button', { name: 'Consultar registros de envio' }));
        await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
        expect(mocks.lookup).toHaveBeenCalledTimes(2); expect(mocks.send).not.toHaveBeenCalled();
        expect(screen.getByRole('status')).toHaveTextContent('Registros do último envio confirmados');
    });

    it('keeps sending disabled if the status query or migration is unavailable and retries only the lookup', async () => {
        mocks.lookup.mockRejectedValueOnce(new Error('PRIVATE_DB_ERROR')).mockResolvedValueOnce({ success: true, result: null });
        await view();
        expect(screen.getByRole('textbox')).toBeDisabled(); expect(screen.getByRole('alert')).not.toHaveTextContent('PRIVATE_DB_ERROR');
        fireEvent.click(screen.getByRole('button', { name: 'Consultar registros de envio' }));
        await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('preserves a new draft when a different pending attempt blocked its claim', async () => {
        mocks.send.mockResolvedValue({ ...uncertain, dispatchStatus: 'not_attempted', error: 'Outra tentativa pendente.' });
        await view(); draft(); send();
        await screen.findByRole('alert');
        expect(screen.getByRole('textbox')).toHaveValue('Rascunho sintetico');
        expect(screen.getByRole('button', { name: 'Enviar mensagem' })).toBeDisabled();
    });

    it('shows a replay receipt rather than claiming a fresh send', async () => {
        mocks.send.mockResolvedValue({ ...accepted, reused: true });
        await view(); draft(); send();
        expect(await screen.findByRole('status')).toHaveTextContent('Envio já registrado');
    });

    it('shows a delivery failure separately from persisted acceptance and never retries it', async () => {
        mocks.lookup.mockResolvedValue({ success: true, result: { ...accepted, deliveryStatus: 'failed' } });
        await view();
        expect(screen.getByRole('alert')).toHaveTextContent('falha na entrega');
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it('requires explicit confirmation and allows backing out without mutation', async () => {
        mocks.lookup.mockResolvedValue({ success: true, result: cancellable });
        await view();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar tentativa não iniciada' }));
        expect(screen.getByRole('alertdialog')).toHaveTextContent('nenhuma nova mensagem');
        expect(mocks.cancel).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Voltar' }));
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        expect(mocks.cancel).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
    });
    it('preserves a draft and only releases the composer after cancellation plus a fresh state check', async () => {
        await view(); draft();
        mocks.lookup.mockResolvedValueOnce({ success: true, result: cancellable });
        fireEvent.click(screen.getByRole('button', { name: 'Consultar registros de envio' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Cancelar tentativa não iniciada' }));
        let finishLookup!: (value: any) => void;
        mocks.lookup.mockReturnValue(new Promise(done => { finishLookup = done; }));
        fireEvent.click(screen.getByRole('button', { name: 'Confirmar cancelamento' }));
        await waitFor(() => expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(p,attempt));
        expect(screen.getByRole('textbox')).toBeDisabled();
        await act(async () => { finishLookup({ success: true, result: cancelled }); });
        await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
        expect(screen.getByRole('textbox')).toHaveValue('Rascunho sintetico');
        expect(screen.getByRole('alert')).toHaveTextContent('Tentativa cancelada antes do envio');
        expect(mocks.send).not.toHaveBeenCalled(); expect(mocks.resolve).not.toHaveBeenCalled();
    });
    it('keeps a confirmed cancellation distinct from a failed refresh', async () => {
        mocks.lookup.mockResolvedValueOnce({ success: true, result: cancellable }).mockRejectedValue(new Error('PRIVATE_REFRESH'));
        await view();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar tentativa não iniciada' }));
        fireEvent.click(screen.getByRole('button', { name: 'Confirmar cancelamento' }));
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Tentativa cancelada; atualização pendente'));
        expect(screen.getByRole('textbox')).toBeDisabled();
        expect(screen.getByRole('alert')).not.toHaveTextContent('PRIVATE_REFRESH'); expect(mocks.send).not.toHaveBeenCalled();
    });
    it.each(['rejected','lost_response','mismatched_receipt'])('keeps cancellation %s blocked until an explicit lookup', async failure => {
        mocks.lookup.mockResolvedValue({ success: true, result: cancellable });
        if (failure === 'lost_response') mocks.cancel.mockRejectedValue(new Error('PRIVATE_FAILURE'));
        else mocks.cancel.mockResolvedValue(failure === 'rejected' ? { success: false, error: 'PRIVATE_DETAIL' }
            : { success: true, attemptId: 'other' });
        await view();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar tentativa não iniciada' }));
        fireEvent.click(screen.getByRole('button', { name: 'Confirmar cancelamento' }));
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Cancelamento não confirmado'));
        expect(screen.getByRole('textbox')).toBeDisabled(); expect(screen.getByRole('alert')).not.toHaveTextContent('PRIVATE_');
        expect(mocks.lookup).toHaveBeenCalledTimes(1); expect(mocks.send).not.toHaveBeenCalled();
        mocks.lookup.mockResolvedValue({ success: true, result: cancelled });
        fireEvent.click(screen.getByRole('button', { name: 'Consultar registros de envio' }));
        await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
    });
    it('keeps the composer blocked if another tab created a pending attempt after cancellation', async () => {
        mocks.lookup.mockResolvedValueOnce({ success: true, result: cancellable }).mockResolvedValue({ success: true, result: uncertain });
        await view();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar tentativa não iniciada' }));
        fireEvent.click(screen.getByRole('button', { name: 'Confirmar cancelamento' }));
        await waitFor(() => expect(mocks.lookup).toHaveBeenCalledTimes(2));
        expect(screen.getByRole('textbox')).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Cancelar tentativa não iniciada' })).toBeNull();
        expect(mocks.send).not.toHaveBeenCalled();
    });
    it('does not expose cancellation for a reserved dispatch without a safe eligibility hint', async () => {
        mocks.lookup.mockResolvedValue({ success: true, result: { ...uncertain, attemptId: attempt, canCancel: false } });
        await view(); expect(screen.queryByRole('button', { name: 'Cancelar tentativa não iniciada' })).toBeNull();
    });
    it('prevents double cancellation and discards a stale response after switching patients', async () => {
        mocks.lookup.mockResolvedValueOnce({ success: true, result: cancellable }).mockResolvedValue({ success: true, result: null });
        let complete!: (value: any) => void;
        mocks.cancel.mockReturnValue(new Promise(done => { complete = done; }));
        const { props, rerender } = await view();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar tentativa não iniciada' }));
        const button = screen.getByRole('button', { name: 'Confirmar cancelamento' });
        fireEvent.click(button); fireEvent.click(button); expect(mocks.cancel).toHaveBeenCalledTimes(1);
        rerender(<ChatPanel {...props} patient={patient('other-patient')} />);
        await act(async () => { complete({ success: true, status: 'cancelled', attemptId: attempt }); });
        expect(mocks.toast).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
        expect(screen.queryByRole('alertdialog')).toBeNull(); expect(screen.queryByRole('alert')).toBeNull();
        expect(props.onPatientUpdate).not.toHaveBeenCalled();
    });
    it('does not update the view after cancellation finishes on an unmounted chat', async () => {
        mocks.lookup.mockResolvedValue({ success: true, result: cancellable });
        let complete!: (value: any) => void;
        mocks.cancel.mockReturnValue(new Promise(done => { complete = done; }));
        const { unmount } = await view();
        fireEvent.click(screen.getByRole('button', { name: 'Cancelar tentativa não iniciada' }));
        fireEvent.click(screen.getByRole('button', { name: 'Confirmar cancelamento' })); unmount();
        await act(async () => { complete({ success: true, status: 'cancelled', attemptId: attempt }); });
        expect(mocks.toast).not.toHaveBeenCalled(); expect(mocks.lookup).toHaveBeenCalledTimes(1);
    });
});
