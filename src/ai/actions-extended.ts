'use server';

import { createClient } from '@/lib/supabase-server';
import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import type { CommunityTopic, CommunityComment, ScheduledMessage, UserProfile, PatientPlan } from '@/lib/types';
import {
    AuthorizationError,
    authErrorMessage,
    getAuthenticatedUserAndRole,
    requireAdmin,
    requireStaff
} from '@/lib/authz';

// =====================================================
// COMMUNITY ACTIONS
// =====================================================

type TopicRow = {
    id: string;
    author_id: string;
    author_username: string;
    title: string;
    text: string;
    is_pinned: boolean;
    comment_count: number;
    created_at: string;
    last_activity_at: string;
};

type CommentRow = {
    id: string;
    topic_id: string;
    author_id: string | null;
    author_profile_id: string | null;
    author_username: string;
    text: string;
    created_at: string;
};

function mapTopic(row: TopicRow): CommunityTopic {
    return {
        id: row.id,
        topicId: row.id,
        authorId: row.author_id,
        authorUsername: row.author_username,
        title: row.title,
        text: row.text,
        isPinned: row.is_pinned,
        commentCount: row.comment_count,
        timestamp: row.created_at,
        lastActivityTimestamp: row.last_activity_at || row.created_at,
        reactions: [],
        comments: [],
    };
}

function mapComment(row: CommentRow): CommunityComment {
    return {
        id: row.id,
        commentId: row.id,
        topicId: row.topic_id,
        authorId: row.author_id ?? row.author_profile_id ?? '',
        authorUsername: row.author_username,
        text: row.text,
        timestamp: row.created_at,
        reactions: [],
    };
}

async function requireCommunityModerator() {
    const staff = await requireStaff();
    if (staff.role !== 'admin' && staff.role !== 'equipe_saude') {
        throw new AuthorizationError();
    }
    return staff;
}

async function getCommunityAuthor() {
    const auth = await getAuthenticatedUserAndRole();
    if (auth.role === 'admin' || auth.role === 'equipe_saude') {
        return { author_id: null, author_profile_id: auth.userId, author_username: 'Equipe Cuidar.me' };
    }
    if (auth.role !== 'paciente') throw new AuthorizationError();

    const { data: patient, error } = await createClient().from('patients')
        .select('id,community_username')
        .eq('user_id', auth.userId)
        .eq('status', 'active')
        .not('height_cm', 'is', null)
        .maybeSingle();
    if (error || !patient) throw new AuthorizationError('Complete seu perfil ativo para participar da comunidade.');
    const alias = patient.community_username?.trim() || 'Paciente ' + patient.id.slice(0, 8);
    return { author_id: patient.id, author_profile_id: null, author_username: alias };
}

export async function getCommunityTopics(): Promise<CommunityTopic[]> {
    const { data, error } = await createClient().from('community_topics')
        .select('*')
        .order('is_pinned', { ascending: false })
        .order('last_activity_at', { ascending: false });
    if (error) throw new Error('Não foi possível carregar os tópicos.');
    return (data || []).map(mapTopic);
}

export async function getTopicDetails(topicId: string): Promise<{ topic: CommunityTopic; comments: CommunityComment[] } | null> {
    const supabase = createClient();
    const { data: topic, error } = await supabase.from('community_topics')
        .select('*').eq('id', topicId).maybeSingle();
    if (error) throw new Error('Não foi possível consultar o tópico.');
    if (!topic) return null;

    const { data: comments, error: commentsError } = await supabase.from('community_comments')
        .select('*').eq('topic_id', topicId).order('created_at', { ascending: true }).order('id', { ascending: true });
    if (commentsError) throw new Error('Não foi possível carregar os comentários.');
    return { topic: mapTopic(topic), comments: (comments || []).map(mapComment) };
}

export async function createCommunityTopic(title: string, text: string): Promise<{ success: boolean; topicId?: string; error?: string }> {
    if (typeof title !== 'string' || typeof text !== 'string' || !title.trim() || !text.trim()) {
        return { success: false, error: 'Título e texto são obrigatórios.' };
    }
    if (title.trim().length > 180 || text.trim().length > 4000) {
        return { success: false, error: 'Conteúdo muito longo.' };
    }
    try {
        const author = await getCommunityAuthor();
        if (!author.author_id) return { success: false, error: 'Acesso negado' };
        const { data, error } = await createServiceRoleClient().from('community_topics').insert({
            author_id: author.author_id, author_username: author.author_username, title: title.trim(), text: text.trim(),
        }).select('id').single();
        if (error || !data) return { success: false, error: 'Não foi possível publicar o tópico.' };
        return { success: true, topicId: data.id };
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }
}

export async function addCommentToTopic(topicId: string, text: string): Promise<{ success: boolean; error?: string }> {
    if (typeof text !== 'string' || !text.trim() || text.trim().length > 4000) {
        return { success: false, error: 'Escreva um comentário de até 4.000 caracteres.' };
    }
    try {
        const author = await getCommunityAuthor();
        const { error } = await createServiceRoleClient().from('community_comments')
            .insert({ ...author, topic_id: topicId, text: text.trim() });
        if (error) return { success: false, error: 'Não foi possível publicar o comentário.' };
        return { success: true };
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }
}

export async function togglePinStatus(topicId: string, isPinned: boolean): Promise<{ success: boolean; error?: string }> {
    try {
        await requireCommunityModerator();
        const { data, error } = await createServiceRoleClient().from('community_topics')
            .update({ is_pinned: isPinned }).eq('id', topicId).select('id').maybeSingle();
        if (error || !data) return { success: false, error: 'Não foi possível alterar a fixação.' };
        return { success: true };
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }
}

export async function deleteTopic(topicId: string): Promise<{ success: boolean; error?: string }> {
    try {
        await requireCommunityModerator();
        const { data, error } = await createServiceRoleClient().from('community_topics')
            .delete().eq('id', topicId).select('id').maybeSingle();
        if (error || !data) return { success: false, error: 'Não foi possível remover o tópico.' };
        return { success: true };
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }
}

// =====================================================
// SCHEDULED MESSAGES ACTIONS
// =====================================================

export async function getScheduledMessages(): Promise<ScheduledMessage[]> {
    try {
        await requireStaff();
    } catch {
        return [];
    }

    const supabase = createClient();

    const { data, error } = await supabase
        .from('scheduled_messages')
        .select('*')
        .order('send_at', { ascending: true });

    if (error) {
        console.error('Error fetching scheduled messages:', error);
        return [];
    }

    return data || [];
}



// scheduleReminder moved to ai/tools/schedule-reminder.ts



export async function sendCampaignMessage(
    plans: PatientPlan[],
    message: string
): Promise<{ success: true; scheduled: number } | { success: false; error: string }> {
    try {
        const { role } = await requireStaff();
        if (role !== 'admin' && role !== 'assistente') throw new AuthorizationError();
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }

    const text = typeof message === 'string' ? message.trim() : '';
    if (!text || text.length > 1500) return { success: false, error: 'Mensagem invalida' };
    if (!Array.isArray(plans) || !plans.length || !plans.every(plan => ['freemium', 'premium', 'vip'].includes(plan))) {
        return { success: false, error: 'Selecione planos válidos.' };
    }

    const supabase = createServiceRoleClient();
    const { data: recipients, error: fetchError } = await supabase.from('patients')
        .select('id,whatsapp_number').in('plan', Array.from(new Set(plans)))
        .eq('status', 'active').not('whatsapp_consent_at', 'is', null)
        .is('whatsapp_opted_out_at', null).not('whatsapp_number', 'is', null)
        .neq('whatsapp_number', '').limit(501);

    if (fetchError || !recipients) return { success: false, error: 'Não foi possível consultar os destinatários.' };
    if (!recipients.length) return { success: false, error: 'Nenhum paciente ativo com consentimento nos planos selecionados.' };
    if (recipients.length > 500) return { success: false, error: 'O limite é de 500 destinatários por campanha.' };

    const sendAt = new Date().toISOString();
    const { data: saved, error } = await supabase.from('scheduled_messages').insert(recipients.map((patient: { id: string; whatsapp_number: string }) => ({
        patient_id: patient.id,
        patient_whatsapp_number: patient.whatsapp_number,
        message_content: text,
        send_at: sendAt,
        source: 'manual' as const,
        status: 'pending' as const,
    }))).select('id');

    if (error || !saved?.length) return { success: false, error: 'Não foi possível confirmar o agendamento.' };
    return { success: true, scheduled: saved.length };
}

// =====================================================
// GAMIFICATION ACTIONS
// =====================================================

export async function updateGamificationProgress(
    patientId: string,
    perspective: 'alimentacao' | 'movimento' | 'hidratacao' | 'disciplina' | 'bemEstar',
    points: number
): Promise<{ success: boolean; error?: string }> {
    try {
        await requireStaff();
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }

    if (!patientId || !Number.isInteger(points) || points < 0 || points > 1000) {
        return { success: false, error: 'Pontuacao invalida' };
    }

    const supabase = createServiceRoleClient();

    try {
        // Usar a função SQL que criamos
        const { error } = await supabase.rpc('update_gamification_progress', {
            p_patient_id: patientId,
            p_perspective: perspective,
            p_points: points,
        });

        if (error) throw error;

        return { success: true };
    } catch (error: any) {
        console.error('Error updating gamification progress:', error);
        return { success: false, error: error.message };
    }
}



export async function deleteAllUsers(): Promise<{ success: boolean; error?: string }> {
    // Esta função é perigosa e deve ser usada apenas em desenvolvimento
    if (process.env.NODE_ENV === 'production') {
        return { success: false, error: 'Cannot delete all users in production' };
    }

    try {
        await requireAdmin();
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }

    const supabase = createServiceRoleClient();

    const { data: users } = await supabase.auth.admin.listUsers();

    if (!users) {
        return { success: false, error: 'Failed to fetch users' };
    }

    for (const user of users.users) {
        await supabase.auth.admin.deleteUser(user.id);
    }

    return { success: true };
}

// =====================================================
// ATTENTION REQUESTS ACTIONS
// =====================================================



// =====================================================
// HEALTH METRICS ACTIONS
// =====================================================

// addHealthMetric moved to actions/patients.ts

// =====================================================
// SYSTEM CONFIG ACTIONS
// =====================================================


