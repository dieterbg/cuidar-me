'use server';

import { createClient } from '@/lib/supabase-server';
import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { revalidatePath } from 'next/cache';
import { getStoreItem } from '@/lib/points-store';
import { getAuthenticatedUserAndRole } from '@/lib/authz';
import { randomUUID } from 'crypto';
import { z } from 'zod';

async function isSessionUser(userId: string): Promise<boolean> {
    try {
        return (await getAuthenticatedUserAndRole()).userId === userId;
    } catch {
        return false;
    }
}

export interface Transaction {
    id: string;
    item_id: string;
    item_name: string;
    cost: number;
    transaction_type: string;
    created_at: string;
    metadata?: any;
}

const redemptionResult = z.object({
    success: z.boolean(),
    message: z.string(),
    newBalance: z.number().int().nonnegative(),
    redeemCode: z.string().regex(/^[A-Z0-9]{8}$/).nullish(),
});

export async function purchaseStoreItem(
    userId: string,
    itemId: string,
    requestId: string = randomUUID()
): Promise<{ success: boolean; message: string; newBalance: number; redeemCode?: string }> {
    if (!(await isSessionUser(userId))) {
        return { success: false, message: 'Acesso negado.', newBalance: 0 };
    }
    if (!getStoreItem(itemId)) {
        return { success: false, message: 'Item não encontrado.', newBalance: 0 };
    }
    if (!z.string().uuid().safeParse(requestId).success) {
        return { success: false, message: 'Identificador de compra invalido.', newBalance: 0 };
    }

    try {
        // The RPC locks the balance and commits debit, benefit and ledger together.
        // Missing migration is a failure, never a fallback to sequential writes.
        const { data, error } = await createServiceRoleClient().rpc('redeem_store_item', {
            p_user_id: userId,
            p_item_id: itemId,
            p_request_id: requestId,
        });
        if (error) throw error;
        const result = redemptionResult.parse(data);
        if (result.success) {
            revalidatePath('/portal/store');
            revalidatePath('/portal/journey');
            revalidatePath('/portal/achievements');
        }
        return { ...result, redeemCode: result.redeemCode ?? undefined };
    } catch {
        return { success: false, message: 'Nao foi possivel confirmar o resgate. Tente novamente com a mesma solicitacao.', newBalance: 0 };
    }
}

export async function getUserTransactions(userId: string): Promise<{ transactions: Transaction[]; balance: number }> {
    if (!(await isSessionUser(userId))) return { transactions: [], balance: 0 };
    const supabase = createClient();
    const { data: patient } = await supabase
        .from('patients').select('id, gamification').eq('user_id', userId).single();
    if (!patient) return { transactions: [], balance: 0 };

    const { data: transactions } = await supabase
        .from('transactions').select('*').eq('patient_id', patient.id)
        .order('created_at', { ascending: false }).limit(20);
    return {
        transactions: (transactions as Transaction[]) || [],
        balance: (patient as any).gamification?.totalPoints || 0,
    };
}
