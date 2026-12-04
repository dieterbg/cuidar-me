import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockSupabase } from '../../helpers/supabase-mock-helper';

const state = vi.hoisted(() => ({ db: null as any }));
vi.mock('@/lib/supabase-server', () => ({ createClient: () => state.db }));
vi.mock('@/lib/supabase-server-utils', () => ({ createServiceRoleClient: () => state.db }));
vi.mock('@/lib/authz', () => ({ getAuthenticatedUserAndRole: vi.fn(async () => ({ userId: 'user-1', role: 'paciente' })) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { purchaseStoreItem, getUserTransactions } from '@/ai/actions/store';
import { getAuthenticatedUserAndRole } from '@/lib/authz';

const key = '33333333-3333-4333-8333-333333333333';
describe('Store authorization and atomic RPC contract', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.db = createMockSupabase().mock;
        state.db.rpc.mockResolvedValue({ data: { success: true, message: 'Resgatado!', newBalance: 0, redeemCode: 'ABC12345' }, error: null });
    });

    it('uses only server catalog identity, session owner and idempotency key', async () => {
        expect((await purchaseStoreItem('user-1', 'ebook_receitas', key)).success).toBe(true);
        expect(state.db.rpc).toHaveBeenCalledWith('redeem_store_item', { p_user_id: 'user-1', p_item_id: 'ebook_receitas', p_request_id: key });
        expect(state.db.from).not.toHaveBeenCalled();
    });

    it('denies buying on behalf of another user', async () => {
        expect((await purchaseStoreItem('user-2', 'ebook_receitas', key)).success).toBe(false);
        expect(state.db.rpc).not.toHaveBeenCalled();
    });

    it('denies anonymous requests', async () => {
        vi.mocked(getAuthenticatedUserAndRole).mockRejectedValueOnce(new Error('no session'));
        expect((await purchaseStoreItem('user-1', 'ebook_receitas', key)).success).toBe(false);
        expect(state.db.rpc).not.toHaveBeenCalled();
    });

    it('rejects invalid items and request IDs', async () => {
        expect((await purchaseStoreItem('user-1', 'unknown', key)).success).toBe(false);
        expect((await purchaseStoreItem('user-1', 'ebook_receitas', 'bad-key')).success).toBe(false);
        expect(state.db.rpc).not.toHaveBeenCalled();
    });

    it('never falls back to sequential writes on missing migration or RPC failure', async () => {
        state.db.rpc.mockResolvedValue({ data: null, error: { message: 'function missing' } });
        expect((await purchaseStoreItem('user-1', 'ebook_receitas', key)).success).toBe(false);
        expect(state.db.from).not.toHaveBeenCalled();
    });

    it('returns insufficient balance or benefit limit from the transaction', async () => {
        state.db.rpc.mockResolvedValue({ data: { success: false, message: 'Saldo insuficiente.', newBalance: 50 }, error: null });
        expect(await purchaseStoreItem('user-1', 'ebook_receitas', key)).toMatchObject({ success: false, newBalance: 50 });
    });

    it('reuses the supplied purchase key for a retry', async () => {
        await purchaseStoreItem('user-1', 'ebook_receitas', key);
        await purchaseStoreItem('user-1', 'ebook_receitas', key);
        expect(state.db.rpc.mock.calls.map((call: any[]) => call[1].p_request_id)).toEqual([key, key]);
    });

    it('does not confirm malformed RPC results', async () => {
        state.db.rpc.mockResolvedValue({ data: { success: true }, error: null });
        expect((await purchaseStoreItem('user-1', 'ebook_receitas', key)).success).toBe(false);
    });

    it('keeps transaction history scoped to the session', async () => {
        expect(await getUserTransactions('user-2')).toEqual({ transactions: [], balance: 0 });
        expect(state.db.from).not.toHaveBeenCalled();
    });
});
