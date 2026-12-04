import { SupabaseClient } from '@supabase/supabase-js';
import { sendRecordedReply } from '@/lib/whatsapp-reply';

/**
 * Processa check-ins de protocolo + Gamificação
 */
export async function handleProtocolGamification(
    patient: any,
    patientProtocol: any,
    messageText: string,
    whatsappNumber: string,
    supabase: SupabaseClient,
    lastCheckinType?: string | null // Novo parâmetro injetado
): Promise<boolean> {
    console.log(`[PROTOCOL-GAMIFICATION] Processing protocol check-in. Persistent Context: ${lastCheckinType || 'None'}`);

    const { protocols, mandatoryGamificationSteps } = await import('@/lib/data');
    const {
        isGamificationCheckin,
        extractPerspective,
        calculatePoints,
        getActionType,
        generateConfirmationMessage
    } = await import('@/ai/protocol-response-processor');
    const { getStreakMultiplier } = await import('@/lib/level-system');

    const currentDay = patientProtocol.current_day;
    const protocolData = protocols.find(p => p.id === patientProtocol.protocol.id);
    
    const gamificationMessages = mandatoryGamificationSteps;
    const allMessages = [...gamificationMessages, ...(protocolData?.messages || [])];

    // 1. Buscar a ÚLTIMA mensagem enviada pelo sistema para este paciente
    const { data: lastSystemMessages, error: historyError } = await supabase
        .from('messages')
        .select('text, metadata')
        .eq('patient_id', patient.id)
        .eq('sender', 'system')
        .order('created_at', { ascending: false })
        .limit(1);
    if (historyError) throw new Error('Gamification context is unavailable');

    const lastMsg = lastSystemMessages?.[0];
    const lastSystemMessageText = lastMsg?.text || '';
    const lastMsgMetadata = lastMsg?.metadata || null;

    // 2. Filtrar o passo do protocolo que corresponde ao contexto atual
    // Prioridade 1: Contexto persistente (Sticky Context) - MAIS PRECISO
    // Prioridade 2: Metadados estruturados da última mensagem
    // Prioridade 3: Match de texto (fallback fuzzy)
    const activeProtocolStep = allMessages.find(step => {
        // Se temos o tipo injetado via banco de dados (Sticky Context)
        if (lastCheckinType && step.title === lastCheckinType) {
            return true;
        }

        // Se temos metadados e o título/perspective batem
        if (lastMsgMetadata?.isGamification && lastMsgMetadata.checkinTitle === step.title) {
            return true;
        }

        // Fallback: fuzzy text match
        return (step.message && lastSystemMessageText.includes(step.message)) ||
               (step.title && lastSystemMessageText.includes(step.title));
    });

    if (!activeProtocolStep) {
        console.log('[PROTOCOL-GAMIFICATION] No active protocol step found matching context.');
        return false;
    }

    console.log(`[PROTOCOL-GAMIFICATION] Active Context: ${activeProtocolStep.title}`);

    let totalPointsAwarded = 0;
    let confirmationMessages: string[] = [];

    // 3. Processar APENAS o passo ativo
    if (isGamificationCheckin(activeProtocolStep)) {
        const perspective = extractPerspective(activeProtocolStep);
        if (perspective) {
            const { processNumericResponse } = await import('@/ai/protocol-response-processor');
            let points = calculatePoints(activeProtocolStep.title, messageText, perspective);

            // Aplicar multiplicador de streak
            const currentStreak = patient.gamification?.streak?.currentStreak || 0;
            const multiplier = getStreakMultiplier(currentStreak);
            if (multiplier > 1) {
                points = Math.round(points * multiplier);
            }

            if (points > 0 && patient.user_id) {
                const { applyGamificationPoints } = await import('@/lib/gamification-core');

                // 4. Registrar a ação e dar XP (passando direto, bypass de Rate-Limit da Web)
                const result = await applyGamificationPoints(
                    supabase,
                    patient.user_id,
                    perspective,
                    points
                );

                if (result.success) {
                    totalPointsAwarded += points;
                    confirmationMessages.push(
                        generateConfirmationMessage(activeProtocolStep.title, points, perspective)
                    );
                    console.log(`[PROTOCOL-GAMIFICATION] +${points} pts (${perspective})`);
                } else {
                    throw new Error('Gamification points were not confirmed');
                }

                // ✨ NOVO: Armazenar Dado Estruturado se for Peso ✨
                if (result.success && activeProtocolStep.title.includes('Peso')) {
                    const { isValid, value } = processNumericResponse(messageText);
                    if (isValid && value) {
                        const { addHealthMetricRecord } = await import('@/lib/health-metrics-store');
                        const metric = await addHealthMetricRecord(patient.id, { weight: value }, supabase);
                        if (!metric.success) throw new Error('Gamification weight was not saved');
                    }
                }
            }
        }
    }

    if (totalPointsAwarded > 0) {
        const message = confirmationMessages.join('\n');
        await sendRecordedReply(supabase, patient.id, whatsappNumber, message);
        return true; // Processado
    }

    return false; // Não processado
}
