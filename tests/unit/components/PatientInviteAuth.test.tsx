import { act, renderHook, waitFor } from '@testing-library/react';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from '@/hooks/use-auth';

const auth = vi.hoisted(() => ({ signUp: vi.fn(), subscribe: vi.fn() }));

vi.mock('@/lib/supabase-client', () => ({
  supabase: {
    auth: { signUp: auth.signUp, onAuthStateChange: auth.subscribe },
    from: () => ({
      select: () => ({
        eq: () => ({ single: async () => ({ data: { role: 'paciente' }, error: null }) }),
      }),
    }),
  },
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

const email = 'paciente@example.test';
const inviteToken = '11111111-1111-4111-8111-111111111111';
const request = vi.fn<typeof fetch>();
let authChanged: (event: AuthChangeEvent, session: Session | null) => void;

function signIn(address: string) {
  const session = {
    access_token: `session-${address}`,
    user: { id: address, email: address },
  } as Session;
  act(() => authChanged('SIGNED_IN', session));
}

describe('patient invite after confirming email', () => {
  beforeEach(() => {
    auth.signUp.mockReset();
    auth.subscribe.mockImplementation((callback) => {
      authChanged = callback;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
    request.mockReset();
    vi.stubGlobal('fetch', request);
    localStorage.clear();
    sessionStorage.clear();
    sessionStorage.setItem('pendingInvite', inviteToken);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('redeems the invite after verification in a new tab before exposing the profile', async () => {
    auth.signUp.mockResolvedValue({ data: { user: { email }, session: null }, error: null });
    let finishRequest!: (response: Response) => void;
    request.mockReturnValue(new Promise(resolve => { finishRequest = resolve; }));
    const registration = renderHook(useAuth, { wrapper: AuthProvider });

    await act(async () => registration.result.current.signUp(email, 'fixture-password', { role: 'paciente' }));
    expect(auth.signUp).toHaveBeenCalledWith(expect.objectContaining({
      options: expect.objectContaining({ emailRedirectTo: `${window.location.origin}/dashboard` }),
    }));
    expect(request).not.toHaveBeenCalled();

    registration.unmount();
    sessionStorage.clear();
    const portal = renderHook(useAuth, { wrapper: AuthProvider });
    signIn(email);
    await waitFor(() => expect(request).toHaveBeenCalledWith('/api/onboarding/consume-invite', expect.objectContaining({
      body: JSON.stringify({ token: inviteToken }),
    })));
    expect(portal.result.current.loading).toBe(true);
    expect(portal.result.current.profile).toBeNull();

    await act(async () => finishRequest(new Response(null, { status: 200 })));
    expect(portal.result.current.profile?.role).toBe('paciente');
    expect(localStorage.length).toBe(0);
  });

  it('never sends another account’s stored invite', async () => {
    auth.signUp.mockResolvedValue({ data: { user: { email }, session: null }, error: null });
    const portal = renderHook(useAuth, { wrapper: AuthProvider });
    await act(async () => portal.result.current.signUp(email, 'fixture-password', { role: 'paciente' }));

    signIn('outro@example.test');
    await waitFor(() => expect(portal.result.current.loading).toBe(false));
    expect(request).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(1);
  });

  it('allows retrying a failed registration from the original invite link', async () => {
    const error = new Error('registration failed');
    auth.signUp.mockResolvedValue({ data: { user: null, session: null }, error });
    const registration = renderHook(useAuth, { wrapper: AuthProvider });

    await expect(registration.result.current.signUp(email, 'fixture-password', { role: 'paciente' })).rejects.toBe(error);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.getItem('pendingInvite')).toBe(inviteToken);
    expect(request).not.toHaveBeenCalled();
  });
});
