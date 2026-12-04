import { beforeEach, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../../helpers/supabase-mock-helper';

const m = vi.hoisted(() => ({ db: null as any, send: vi.fn() }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: () => m.db }));
vi.mock('@/lib/twilio', () => ({ sendWhatsappMessage: m.send }));

import { getWhatsAppOnboardingStage, handleOnboardingReply } from '@/ai/actions/onboarding';

let fixture: ReturnType<typeof createMockSupabase>;
const run = (text: string) => handleOnboardingReply('patient', 'whatsapp:+15550000000', text);

beforeEach(() => {
    fixture = createMockSupabase();
    m.db = fixture.mock;
    m.send.mockReset().mockResolvedValue('SM-test');
    fixture.mockFrom('onboarding_states', { data: { id: 'onboarding', plan: 'premium', welcome_message_id: 'welcome' }, error: null });
    fixture.mock.rpc.mockResolvedValue({ data: true, error: null });
});

it('waits for the WhatsApp provider before treating a queued welcome as active', async () => {
    fixture.mockFrom('scheduled_messages', { data: { delivery_state: 'pending' }, error: null });
    expect(await getWhatsAppOnboardingStage('patient')).toBe('waiting');
    fixture.mockFrom('scheduled_messages', { data: { delivery_state: 'accepted' }, error: null });
    expect(await getWhatsAppOnboardingStage('patient')).toBe('active');
});

it('prompts for clarification rather than completing after a message asking for help', async () => {
    expect(await run('Preciso de ajuda')).toEqual({ success: true, completed: false });
    expect(fixture.mock.rpc).not.toHaveBeenCalled();
    expect(m.send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('responda "Sim"'));
});

it('reports failure and leaves confirmation pending if the provider rejects the reply', async () => {
    m.send.mockResolvedValue(null);
    expect(await run('Sim')).toEqual({ success: false });
    expect(fixture.mock.rpc).not.toHaveBeenCalled();
    expect(fixture.mock.from('messages').insert).not.toHaveBeenCalled();
});

it('records confirmation before closing the state and describes weekly contact', async () => {
    expect(await run('Sim!')).toEqual({ success: true, completed: true });
    expect(m.send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('cada semana'));
    expect(fixture.mock.rpc).toHaveBeenCalledWith('finish_patient_welcome', expect.objectContaining({ p_declined: false }));
    expect(fixture.mock.from('messages').insert.mock.invocationCallOrder[0]).toBeLessThan(fixture.mock.rpc.mock.invocationCallOrder[0]);
});
