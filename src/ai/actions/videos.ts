'use server';

import { createClient } from '@/lib/supabase-server';
import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { authErrorMessage, requireAdmin, requirePatientOwnerOrStaff, requireStaff } from '@/lib/authz';
import type { Video } from '@/lib/types';

export async function getVideos(): Promise<Video[]> {
    const { data, error } = await createClient().from('videos')
        .select('*').eq('is_active', true).order('created_at', { ascending: false });

    if (error) throw new Error('Não foi possível carregar os vídeos.');
    return data || [];
}

export async function addVideo(video: Omit<Video, 'id' | 'created_at' | 'updated_at'>): Promise<{ success: boolean; error?: string }> {
    try {
        await requireAdmin();
        const title = video?.title?.trim();
        const category = video?.category?.trim();
        const plans = video?.eligible_plans;
        const url = new URL(video.video_url);
        const videoId = url.hostname === 'youtu.be' ? url.pathname.slice(1)
            : ['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)
                ? url.searchParams.get('v') || url.pathname.match(/^\/(?:embed|shorts)\/([^/]+)$/)?.[1] : null;
        if (!title || !category || !videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId) || url.protocol !== 'https:'
            || !Array.isArray(plans) || plans.length < 1 || !plans.every(plan => ['freemium', 'premium', 'vip'].includes(plan))) {
            return { success: false, error: 'Informe título, categoria, link do YouTube e planos válidos.' };
        }

        const { data, error } = await createServiceRoleClient().from('videos').insert({
            title, category, description: video.description?.trim() || '',
            video_url: 'https://www.youtube.com/watch?v=' + videoId,
            thumbnail_url: 'https://img.youtube.com/vi/' + videoId + '/hqdefault.jpg',
            eligible_plans: plans, is_active: true,
        }).select('id').single();
        if (error || !data) return { success: false, error: 'Não foi possível publicar o vídeo.' };
        return { success: true };
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }
}

export async function deleteVideo(videoId: string): Promise<{ success: boolean; error?: string }> {
    try {
        await requireAdmin();
        const { data, error } = await createServiceRoleClient().from('videos')
            .update({ is_active: false }).eq('id', videoId).select('id').maybeSingle();
        if (error || !data) return { success: false, error: 'Não foi possível retirar o vídeo do catálogo.' };
        return { success: true };
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }
}

export async function getPatientEducationVideos(patientId: string): Promise<Video[]> {
    const supabase = createClient();

    const { data: patient } = await supabase.from('patients').select('plan').eq('id', patientId).single();
    if (!patient) return [];

    const { data, error } = await supabase.from('videos').select('*')
        .eq('is_active', true).contains('eligible_plans', [patient.plan]);
    if (error) {
        console.error('Error fetching patient videos:', error);
        return [];
    }
    return data || [];
}

export async function addSentVideo(patientId: string, videoId: string): Promise<{ success: boolean; error?: string }> {
    try {
        const actor = await requireStaff();
        const { data, error } = await createServiceRoleClient().rpc('recommend_education_video', {
            p_actor_id: actor.userId, p_patient_id: patientId, p_video_id: videoId,
        });
        if (error) return { success: false, error: 'Não foi possível registrar a recomendação.' };
        if (data !== true) return { success: false, error: 'O vídeo não está disponível para este paciente ou perfil.' };
        return { success: true };
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }
}

export async function updateSentVideoFeedback(
    patientId: string,
    sentVideoId: string,
    feedback: 'liked' | 'disliked'
): Promise<{ success: boolean; error?: string }> {
    if (feedback !== 'liked' && feedback !== 'disliked') return { success: false, error: 'Feedback inválido.' };
    try {
        await requirePatientOwnerOrStaff(patientId);
        const { data, error } = await createServiceRoleClient().from('sent_videos')
            .update({ feedback }).eq('patient_id', patientId).eq('id', sentVideoId).select('id').maybeSingle();
        if (error || !data) return { success: false, error: 'Não foi possível registrar o feedback.' };
        return { success: true };
    } catch (error) {
        return { success: false, error: authErrorMessage(error) };
    }
}
