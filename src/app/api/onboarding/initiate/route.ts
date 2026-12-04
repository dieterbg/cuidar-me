import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createServiceRoleClient, getCurrentUser } from '@/lib/supabase-server-utils';
import { createClient } from '@/lib/supabase-server';
import { getStepMessage, getWelcomeTemplateSid } from '@/ai/onboarding';
import { STAFF_ROLES } from '@/lib/profile-role';

const patientIdSchema = z.string().uuid();

function reply(body: object, status = 200) {
    return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

async function authorize(request: NextRequest) {
    const secret = process.env.CRON_SECRET;
    if (secret && request.headers.get('x-cron-secret') === secret) return { isStaff: true };
    const user = await getCurrentUser();
    if (!user || user.is_anonymous) return null;
    const { data: profile } = await createClient().from('profiles').select('role').eq('id', user.id).maybeSingle();
    return { isStaff: STAFF_ROLES.some(role => role === profile?.role), userId: user.id };
}

async function loadPatient(request: NextRequest, value: unknown) {
    const actor = await authorize(request);
    if (!actor) return { response: reply({ success: false, error: 'Acesso restrito.' }, 401) };
    const id = patientIdSchema.safeParse(value);
    if (!id.success) return { response: reply({ success: false, error: 'Paciente inválido.' }, 400) };

    const supabase = createServiceRoleClient();
    let query = supabase.from('patients').select('id,full_name,plan').eq('id', id.data);
    if (!actor.isStaff) query = query.eq('user_id', actor.userId);
    const { data: patient, error } = await query.maybeSingle();
    if (error) return { response: reply({ success: false, error: 'Não foi possível consultar o cadastro.' }, 503) };
    if (!patient) return { response: reply({ success: false, error: 'Paciente não encontrado.' }, 404) };
    return { supabase, patient };
}

export async function POST(request: NextRequest) {
    const body = await request.json().catch(() => null);
    try {
        const scope = await loadPatient(request, body?.patientId);
        if (scope.response) return scope.response;
        const { supabase, patient } = scope;
        if (!getWelcomeTemplateSid()) {
            return reply({ success: false, error: 'O WhatsApp da clínica ainda está indisponível para novas boas-vindas.' }, 503);
        }

        const { data, error } = await supabase.rpc('enqueue_patient_welcome', {
            p_patient_id: patient.id,
            p_content: getStepMessage('welcome', patient.plan, {}, patient.full_name),
        });
        if (error || !data?.state) return reply({ success: false, error: 'Não foi possível agendar as boas-vindas.' }, 503);
        if (data.state === 'ineligible') return reply({ success: false, state: data.state, error: 'O cadastro precisa estar ativo e autorizado a receber WhatsApp.' }, 409);
        if (data.state === 'review') return reply({ success: false, state: data.state, error: 'A clínica precisa conferir o envio anterior.' }, 409);
        return reply({ success: true, state: data.state }, data.state === 'pending' ? 202 : 200);
    } catch {
        return reply({ success: false, error: 'Não foi possível agendar as boas-vindas.' }, 503);
    }
}

export async function GET(request: NextRequest) {
    try {
        const scope = await loadPatient(request, request.nextUrl.searchParams.get('patientId'));
        if (scope.response) return scope.response;
        const { supabase, patient } = scope;
        const { data, error } = await supabase.from('onboarding_states').select('welcome_message_id,completed_at')
            .eq('patient_id', patient.id).maybeSingle();
        if (error) throw error;
        if (!data) return reply({ state: 'not_started' });
        if (!data.welcome_message_id) return reply({ state: data.completed_at ? 'completed' : 'review' });

        const { data: message, error: messageError } = await supabase.from('scheduled_messages').select('delivery_state')
            .eq('id', data.welcome_message_id).eq('patient_id', patient.id).maybeSingle();
        if (messageError) throw messageError;
        return reply({ state: message?.delivery_state ?? 'review', onboardingCompleted: !!data.completed_at });
    } catch {
        return reply({ error: 'Não foi possível consultar as boas-vindas.' }, 503);
    }
}
