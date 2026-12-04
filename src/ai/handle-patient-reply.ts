// Internal processor, not a Server Action. Call only from authenticated workers.

import { createServiceRoleClient } from '@/lib/supabase-server-utils';
import { sendWhatsappMessage } from '@/lib/twilio';
import { getSementeTemplateSid } from '@/lib/semente-whatsapp';
import { getWelcomeTemplateSid } from '@/ai/onboarding';
import { transformPatientFromSupabase } from '@/lib/supabase-transforms';
import { loggers } from '@/lib/logger';
import { buildWeeklySummaryMessage } from '@/lib/data';
import { isOptOutMessage, isUrgentMessage } from '@/lib/message-safety';
import { checkinResponseWindowMs } from '@/lib/checkin-context';
import { WhatsAppPolicyError, WhatsAppDeliveryError } from '@/lib/whatsapp-policy';
import { completePatientProtocol } from '@/lib/protocol-completion';

const logger = loggers.ai;

/**
 * Sistema Completo Integrado de Processamento de Mensagens
 * - AI Classification (detecta intenção: emergency, social, question, checkin)
 * - Protocolos + Gamificação (pontos automáticos)
 * - IA Conversacional (respostas inteligentes)
 */
export async function handlePatientReply(
    whatsappNumber: string,
    messageText: string,
    profileName: string,
    messageSid?: string
): Promise<{ success: boolean; error?: string }> {
    const supabase = createServiceRoleClient();
    let patient: any = null;

    try {
        logger.info('Processing patient message', { 
            messageLength: messageText.length, 
            messageSid 
        });

        // The incoming queue owns deduplication and execution. Do not replay a
        // failed handler: its earlier messages/rewards may already be committed.

        // 1. Buscar paciente (agora APENAS busca, não cria)
        const { findPatientByPhone } = await import('@/services/patient-service');
        const patientRaw = await findPatientByPhone(supabase, whatsappNumber);
        patient = patientRaw ? transformPatientFromSupabase(patientRaw) : null;

        logger.debug('Patient lookup details', { 
            found: !!patientRaw, 
            patientId: patientRaw?.id, 
            plan: patientRaw?.plan
        });

        // Consent and safety also apply to numbers without a patient record.
        if (!patient) {
            if (isOptOutMessage(messageText)) {
                const { handleOptOut } = await import('@/ai/handlers/opt-out-handler');
                return await handleOptOut(null, whatsappNumber, supabase);
            }
            if (isUrgentMessage(messageText)) {
                const sent = await sendWhatsappMessage(whatsappNumber,
                    'Esta conversa nao e um servico de emergencia. Se houver risco imediato, procure atendimento de urgencia agora. Nao foi possivel vincular seu relato a um cadastro; entre em contato diretamente com a clinica.',
                    { purpose: 'safety' });
                return { success: !!sent };
            }
            logger.info('Unknown number, sending registration link', { messageSid });
            const registrationLink = 'https://www.clinicadornelles.com.br/paciente?modo=cadastro';
            const registrationMessage = `Olá! 👋 Ainda não encontramos um cadastro para este número. Você pode criar sua conta no portal da Clínica Dornelles: ${registrationLink}`;
            
            const sent = await sendWhatsappMessage(whatsappNumber, registrationMessage);
            return { success: !!sent };
        }

        // Persist the incoming request even when a commercial quota is exhausted.
        const { error: insertError } = await supabase.from('messages').insert({
            patient_id: patient.id,
            sender: 'patient',
            text: messageText,
        });
        const priorityMessage = isOptOutMessage(messageText) || isUrgentMessage(messageText);
        if (insertError && !priorityMessage) throw insertError;
        if (insertError) logger.error('Failed to persist safety request history', { patientId: patient.id });

        const { error: contextError } = await supabase.from('patients').update({
            last_message: messageText,
            last_message_timestamp: new Date().toISOString(),
        }).eq('id', patient.id);
        if (contextError && !priorityMessage) throw contextError;

        // Safety and channel consent must not depend on plan, onboarding or AI.
        if (isOptOutMessage(messageText)) {
            const { handleOptOut } = await import('@/ai/handlers/opt-out-handler');
            return await handleOptOut(patient, whatsappNumber, supabase);
        }
        if (isUrgentMessage(messageText)) {
            const { handleEmergency } = await import('@/ai/handlers/emergency-handler');
            return await handleEmergency(patient, messageText, whatsappNumber, supabase, messageSid);
        }
        if (patientRaw?.whatsapp_opted_out_at) return { success: true };

        const { getWhatsAppOnboardingStage, handleOnboardingReply } = await import('@/ai/actions/onboarding');
        const onboardingStage = await getWhatsAppOnboardingStage(patient.id);
        if (onboardingStage === 'active') {
            const result = await handleOnboardingReply(patient.id, whatsappNumber, messageText);
            return { success: result.success };
        }

        // =====================================================
        // 🛑 RATE LIMITING POR PLANO (C4)
        // Protege contra abuso e controla custos Gemini/Twilio
        // =====================================================
        const LIMITS: Record<string, { count: number; windowDays: number }> = {
            freemium: { count: 3, windowDays: 7 }, // 3 messages per 7 days
            premium: { count: 100, windowDays: 1 },
            vip: { count: Infinity, windowDays: 1 },
        };

        const patientPlan = patient.subscription?.plan || 'freemium';
        logger.info('Patient plan identified', { patientId: patient.id, plan: patientPlan });
        const planLimit = LIMITS[patientPlan] ?? LIMITS.freemium;

        let freemiumWarnings = "";

        if (planLimit.count !== Infinity) {
            const windowStart = new Date();
            windowStart.setHours(0, 0, 0, 0);
            if (planLimit.windowDays > 1) {
                windowStart.setDate(windowStart.getDate() - (planLimit.windowDays - 1));
            }

            const { count: msgCount } = await supabase
                .from('messages')
                .select('*', { count: 'exact', head: true })
                .eq('patient_id', patient.id)
                .eq('sender', 'patient')
                .gte('created_at', windowStart.toISOString());

            const currentCount = msgCount ?? 0;

            if (currentCount > planLimit.count) {
                logger.warn('Rate limit hit', { 
                    patientId: patient.id, 
                    plan: patientPlan, 
                    limit: planLimit.count 
                });
                
                const limitMsg = patientPlan === 'freemium'
                    ? 'Você utilizou suas três interações gratuitas da semana. Conheça o acompanhamento semanal do Premium: https://www.clinicadornelles.com.br/portal/plans'
                    : "Você atingiu o limite diário de mensagens. Tente novamente amanhã! 😊";
                
                const sent = await sendWhatsappMessage(whatsappNumber, limitMsg);
                if (!sent) return { success: false, error: 'Reply was not accepted' };

                // Salvar no histórico para o admin ver o bloqueio
                const { error: historyError } = await supabase.from('messages').insert({
                    patient_id: patient.id,
                    sender: 'system',
                    text: limitMsg,
                });
                if (historyError) throw historyError;

                return { success: true };
            }
            
            // Soft warning check for freemium
            if (patientPlan === 'freemium' && currentCount === planLimit.count) {
                freemiumWarnings = '\n\nEsta e sua ultima interacao gratuita da semana. O Premium oferece mais interacoes e acompanhamento semanal por protocolo.';
            }
        }

        // =====================================================
        // 🚀 FLUXO DE BOAS-VINDAS (PRIMEIRO CONTATO)
        // Se não houver mensagens anteriores do sistema, enviar boas-vindas
        // =====================================================
        const { count: systemMessageCount } = await supabase
            .from('messages')
            .select('*', { count: 'exact', head: true })
            .eq('patient_id', patient.id)
            .eq('sender', 'system');

        if (systemMessageCount === 0 && onboardingStage === 'none') {
            const { sendWelcomeMessage } = await import('@/ai/handlers/welcome-handler');

            logger.info('First contact detected, sending welcome message', { patientId: patient.id });
            return await sendWelcomeMessage(patient, supabase);
        }

        // =====================================================
        // 🛑 GATE FREEMIUM ANTIGO: REMOVIDO
        // Freemium agora possui um limite de 3 mensagens via Rate Limiting.
        // O tráfego cai normalmente nas validações de IA abaixo.
        // ==============================================================
        // A PARTIR DAQUI: APENAS PREMIUM E VIP
        // =====================================================

        // =====================================================
        // 🎮 GATE DE CHECK-IN PENDENTE (leitura direta do DB)
        // Se last_checkin_type está preenchido e dentro de 2h,
        // tenta processar como resposta simples (A/B/C, Sim/Não, número).
        // Respostas complexas passam direto para a IA.
        // =====================================================
        const pendingType = (patientRaw as any).last_checkin_type as string | null;
        const pendingAt = (patientRaw as any).last_checkin_at ? new Date((patientRaw as any).last_checkin_at) : null;
        const ageMs = pendingAt ? Date.now() - pendingAt.getTime() : null;
        const checkinWindowMs = checkinResponseWindowMs(pendingType || '');
        const isPendingCheckin = pendingType && pendingAt &&
            (ageMs! < checkinWindowMs);

        logger.debug('Check-in gate details', { 
            patientId: patient.id, 
            pendingType,
            ageMin: ageMs !== null ? (ageMs / 60000).toFixed(1) : null,
            isPendingCheckin
        });

        if (isPendingCheckin) {
            logger.debug('Entering checkin handler', { patientId: patient.id, pendingType });
            const { processCheckinResponse } = await import('@/ai/handlers/checkin-response-handler');
            const result = await processCheckinResponse(
                patient, messageText, pendingType!, whatsappNumber, supabase
            );

            if (result.processed) {
                logger.info('Check-in response consumed', { 
                    patientId: patient.id, 
                    type: pendingType 
                });
                return { success: true };
            }
            logger.info('Check-in pending but reply not simple, passing to AI', { patientId: patient.id });
        } else {
            logger.debug('Skipping checkin handler', { 
                patientId: patient.id, 
                reason: !pendingType ? 'no last_checkin_type' : !pendingAt ? 'no last_checkin_at' : 'expired' 
            });
        }

        // =====================================================
        // 🚀 PRIORIDADE 2: CLASSICAÇÃO DE INTENÇÃO POR IA
        // Se a gamificação não consumiu a mensagem, deixa a IA classificar.
        // =====================================================
        const { classifyMessageIntent, MessageIntent } = await import('@/ai/message-intent-classifier');

        const classification = await classifyMessageIntent(messageText, {
            hasActiveCheckin: !!isPendingCheckin,
            checkinTitle: pendingType || undefined,
        });

        logger.info('Message intent classified', { 
            patientId: patient.id, 
            intent: classification.intent, 
            confidence: classification.confidence 
        });

        // =====================================================
        // 🚀 PRIORIDADE 3: ROTEAMENTO BASEADO NA INTENÇÃO (IA)
        // =====================================================
        if (classification.intent === MessageIntent.EMERGENCY) {
            // Log emergency decision
            await supabase.from('ai_decision_logs').insert({
                message_sid: messageSid,
                patient_id: patient.id,
                intent: classification.intent,
                confidence: classification.confidence,
                decision: 'ESCALATE',
                reason: classification.reason,
                metadata: { source: 'keyword_or_classifier' }
            });

            const { handleEmergency } = await import('./handlers/emergency-handler');
            return await handleEmergency(patient, messageText, whatsappNumber, supabase, messageSid);
        }

        // ... (resto do código)

        // Log general decision before proceeding to conversation
        await supabase.from('ai_decision_logs').insert({
            message_sid: messageSid,
            patient_id: patient.id,
            intent: classification.intent,
            confidence: classification.confidence,
            decision: 'REPLY',
            reason: classification.reason,
            metadata: { hasActiveCheckin: !!isPendingCheckin }
        });

        // Se a IA classificar como resposta de check-in mas o handler acima falou que NÃO era válido, 
        // deixamos a IA responder algo genérico se necessário, ou encaminhamos para a conversa normal.

        // 5.3 DAILY CHECK-IN — REMOVIDO
        // 5.4 SOCIAL - Resposta rápida
        if (classification.intent === MessageIntent.SOCIAL || classification.intent === MessageIntent.QUESTION) {
            const { handleAIConversation } = await import('@/ai/handlers/conversation-handler');
            return await handleAIConversation(patient, messageText, whatsappNumber, supabase, freemiumWarnings);
        }

        // 5.5 IA CONVERSACIONAL (padrão)
        const { handleAIConversation: defaultConv } = await import('@/ai/handlers/conversation-handler');
        return await defaultConv(patient, messageText, whatsappNumber, supabase, freemiumWarnings);

    } catch {
        // Do not copy raw provider/DB errors into the clinical conversation.
        logger.error('Patient message processing failed', { patientId: patient?.id, messageSid });
        return { success: false, error: 'Patient message processing failed' };
    }
}

/**
 * Processa fila de mensagens agendadas
 */
export async function processMessageQueue(externalSupabase?: any): Promise<{ success: boolean; processed: number; skipped?: number; failed?: number; error?: string }> {
    const supabase = externalSupabase || createServiceRoleClient();
    const now = new Date();
    const MAX_AGE_HOURS = 24;
    const BATCH_LIMIT = 30;
    const CONCURRENT = 10; // mensagens Twilio em paralelo por chunk

    // A dead worker may have reached Twilio. Surface uncertain sends for
    // reconciliation instead of retrying them blindly and duplicating care.
    const { data: abandoned, error: recoveryError } = await supabase.from('scheduled_messages')
        .update({ status: 'error', delivery_state: 'unknown', error_info: 'Worker lease expired; reconcile delivery before retry' })
        .eq('status', 'pending')
        .lt('processing_started_at', new Date(now.getTime() - 10 * 60 * 1000).toISOString())
        .select('id');
    if (recoveryError) return { success: false, processed: 0, error: 'Unable to reconcile expired queue claims' };
    let failed = abandoned?.length || 0;

    // ── Env vars computados uma vez (não por mensagem) ──
    const env = (key: string) => process.env[key]?.trim();
    const templateConfig = {
        usingNewTemplates: !!(env('TWILIO_PROTOCOLO_REGISTRO_SID') && env('TWILIO_CHECKIN_DIARIO_SID') && env('TWILIO_PESAGEM_SEMANAL_SID')),
        sidPesagem: env('TWILIO_PESAGEM_SEMANAL_SID') || env('TWILIO_CHECKIN_WEIGHT_SID'),
        sidCheckin: env('TWILIO_CHECKIN_DIARIO_SID')  || env('TWILIO_PROTOCOL_INCENTIVO_SID'),
        sidRegistro: env('TWILIO_PROTOCOLO_REGISTRO_SID') || env('TWILIO_PROTOCOL_INCENTIVO_SID'),
    };

    // ── 1. Buscar mensagens due ──
    const { data: pendingMessages, error: queueError } = await supabase
        .from('scheduled_messages')
        .select('*')
        .eq('status', 'pending')
        .is('processing_started_at', null)
        .lte('send_at', now.toISOString())
        .order('send_at', { ascending: true })
        .limit(BATCH_LIMIT * 5);

    if (queueError) {
        logger.error('Erro ao buscar pendentes na fila', queueError);
        return { success: false, processed: 0, error: queueError.message };
    }
    if (!pendingMessages || pendingMessages.length === 0) {
        return { success: failed === 0, processed: 0, failed };
    }

    // ── 2. Filtrar: limite por paciente + stale ──
    const patientCountMap = new Map<string, number>();
    const toProcess: typeof pendingMessages = [];
    const staleMessages: typeof pendingMessages = [];

    for (const msg of pendingMessages) {
        const ageHours = (now.getTime() - new Date(msg.send_at).getTime()) / 3600000;
        if (ageHours > MAX_AGE_HOURS || (msg.expires_at && new Date(msg.expires_at) <= now)) { staleMessages.push(msg); continue; }
        const count = patientCountMap.get(msg.patient_id) || 0;
        if (count >= 10) continue;
        patientCountMap.set(msg.patient_id, count + 1);
        toProcess.push(msg);
        if (toProcess.length >= BATCH_LIMIT) break;
    }

    // Marcar stale em paralelo (sem bloquear)
    if (staleMessages.length > 0) {
        const expiredWrites = await Promise.all(staleMessages.map((msg: any) => {
            const h = ((now.getTime() - new Date(msg.send_at).getTime()) / 3600000).toFixed(0);
            logger.debug('Skipping stale message', { messageId: msg.id, ageHours: h });
            return supabase.from('scheduled_messages')
                .update({ status: 'error', delivery_state: 'cancelled', error_info: `Expired: ${h}h late` })
                .eq('id', msg.id).eq('status', 'pending').is('processing_started_at', null);
        }));
        failed += expiredWrites.filter(write => write.error).length;
    }

    if (toProcess.length === 0) return { success: failed === 0, processed: 0, failed, skipped: staleMessages.length };

    // ── 3. PRE-FETCH paciente + protocolo em UMA query (elimina N+1) ──
    const uniquePatientIds = [...new Set(toProcess.map((m: any) => m.patient_id))];
    const { data: patientRows, error: patientsError } = await supabase
        .from('patients')
        .select(`
            id, user_id, full_name, whatsapp_number, whatsapp_opted_out_at, plan, status, gamification, total_points, level,
            patient_protocols (
                id, current_day, is_active, completed_at,
                protocols:protocol_id ( id, name, duration_days )
            )
        `)
        .in('id', uniquePatientIds);
    if (patientsError) return { success: false, processed: 0, error: 'Unable to load queue recipients' };

    const patientMap = new Map<string, any>(
        (patientRows || []).map((p: any) => [p.id, p])
    );

    // ── 4. Processar em chunks paralelos de CONCURRENT ──
    let processed = 0;
    let skipped = staleMessages.length;

    for (let i = 0; i < toProcess.length; i += CONCURRENT) {
        const chunk = toProcess.slice(i, i + CONCURRENT);
        const results = await Promise.allSettled(
            chunk.map((msg: any) => _processSingleMessage(msg, supabase, patientMap, now, templateConfig))
        );
        for (const result of results) {
            if (result.status === 'rejected' || result.value === 'failed') failed++;
            else if (result.value === 'sent') processed++;
            else skipped++;
        }
    }

    logger.info('Queue processing finished', { 
        processed, 
        skipped, 
        patientsCount: uniquePatientIds.length 
    });
    return { success: failed === 0, processed, skipped, failed };
}

/**
 * Processa uma única mensagem: claim atômico → Twilio → DB updates.
 * Extraído do loop para permitir execução paralela via Promise.all.
 */
async function _processSingleMessage(
    msg: any,
    supabase: any,
    patientMap: Map<string, any>,
    now: Date,
    templateConfig: { usingNewTemplates: boolean; sidPesagem?: string; sidCheckin?: string; sidRegistro?: string }
): Promise<'sent' | 'skipped' | 'failed' | 'orphaned'> {
    const { usingNewTemplates, sidPesagem, sidCheckin, sidRegistro } = templateConfig;

    const patientRow = patientMap.get(msg.patient_id);
    const isCompletion = msg.metadata?.protocolCompletion === true;
    const candidates = (patientRow?.patient_protocols || []).filter((p: any) => {
        if (msg.metadata?.patientProtocolId) return p.id === msg.metadata.patientProtocolId;
        return p.is_active && (!msg.metadata?.protocolId || p.protocols?.id === msg.metadata.protocolId);
    });
    const patientProtocol = candidates.length === 1 ? candidates[0] : null;
    const validProtocol = isCompletion
        ? !!msg.metadata?.patientProtocolId && !!patientProtocol?.completed_at && !patientProtocol.is_active
        : !!patientProtocol?.is_active;

    const messageType = msg.metadata?.type;
    const welcome = messageType === 'onboarding_welcome';
    const welcomeSid = welcome ? getWelcomeTemplateSid() : undefined;
    const sementeKind = messageType === 'semente_tip' || messageType === 'semente_invite' ? messageType : null;
    const sementeSid = sementeKind ? getSementeTemplateSid(sementeKind) : undefined;

    // Do not let a retired or unconfigured campaign message fall back to free-form WhatsApp.
    if (!patientRow || patientRow.whatsapp_opted_out_at || (msg.source === 'protocol' && (!validProtocol || patientRow.status !== 'active'))
        || messageType === 'freemium_tip'
        || (welcome && (!welcomeSid || patientRow.plan !== msg.metadata.plan || patientRow.status !== 'active'))
        || (sementeKind && (!sementeSid || patientRow.plan !== 'freemium' || patientRow.status !== 'active'))) {
        logger.warn('Identidade órfã detectada na fila. Cancelando mensagem.', { 
            messageId: msg.id, 
            patientId: msg.patient_id 
        });
        const { error: cancelError } = await supabase.from('scheduled_messages')
            .update({ 
                status: 'error',
                delivery_state: 'cancelled',
                error_info: 'Cancelled: ineligible recipient, campaign or protocol'
            })
            .eq('id', msg.id).eq('status', 'pending').is('processing_started_at', null);
        if (cancelError) throw cancelError;
        return 'orphaned';
    }

    // Resolver template e variáveis
    let contentSid: string | undefined;
    let contentVariables: Record<string, string> | undefined;
    let messageContent = msg.message_content;
    let historyContent = messageContent;

    if (welcomeSid) {
        contentSid = welcomeSid;
        const plan = patientRow.plan === 'vip' ? ['⭐', 'Concierge'] : patientRow.plan === 'premium' ? ['💎', 'Premium'] : ['🌱', 'Semente'];
        contentVariables = { '1': patientRow.full_name?.trim() || 'Paciente', '2': plan[0], '3': plan[1] };
    }

    if (sementeKind && sementeSid) {
        const firstName = patientRow.full_name?.trim().split(/\s+/)[0] || 'tudo bem';
        contentSid = sementeSid;
        contentVariables = sementeKind === 'semente_tip' ? { '1': firstName, '2': messageContent } : { '1': firstName };
    }

    if (msg.metadata?.weeklyMessageRole === 'weekly_summary') {
        const activeProto = patientProtocol;
        const protocolId = msg.metadata?.protocolId || activeProto?.protocols?.id || '';
        const week = Number(msg.metadata?.protocolWeek || 1);
        const weeklyKey = `${protocolId}:week:${week}`;
        const weeklyScore = patientRow?.gamification?.weeklyProtocolScores?.[weeklyKey];

        messageContent = buildWeeklySummaryMessage({
            protocolId,
            week,
            score: weeklyScore?.score ?? null,
            adherence: weeklyScore?.adherence ?? null,
            weightKg: weeklyScore?.weightKg ?? null,
            totalPoints: patientRow?.gamification?.totalPoints ?? patientRow?.total_points ?? null,
        });
        // Login links are bearer credentials: send them, but never copy them
        // to the chat history consumed by staff views or conversational AI.
        historyContent = messageContent;

        // Tentar gerar Magic Link nativo para o portal
        try {
            if (patientRow?.user_id) {
                const { data: userRecord } = await supabase.auth.admin.getUserById(patientRow.user_id);
                if (userRecord?.user?.email) {
                    const { data: linkData, error: linkError } = await supabase.auth.admin.generateLink({
                        type: 'magiclink',
                        email: userRecord.user.email,
                        options: {
                            redirectTo: 'https://clinicadornelles.com.br/portal/journey' // URL do portal
                        }
                    });
                    
                    if (!linkError && linkData?.properties?.action_link) {
                        let fixedLink = linkData.properties.action_link.replace('http://localhost:3000', 'https://clinicadornelles.com.br');
                        if (fixedLink.includes('redirect_to=')) {
                            fixedLink = fixedLink.replace(/redirect_to=[^&]*/, 'redirect_to=https://clinicadornelles.com.br/portal/journey');
                        }
                        messageContent += `\n\n🌟 *Toque no link mágico abaixo* para entrar no portal sem precisar de senha e ver sua Estrela do Cuidado brilhar!\n${fixedLink}`;
                    }
                }
            }
        } catch (e) {
            logger.error('Failed to generate magic link for weekly summary', e);
        }
    }

    if (msg.source === 'protocol' || msg.metadata?.isGamification) {
        const metadata = msg.metadata || {};
        const title = metadata.checkinTitle || metadata.messageTitle || metadata.title || '';
        const isGamification = !!metadata.isGamification;
        const protocolDay = metadata.protocolDay || 1;
        // patientRow já foi obtido pelo Identity Guard acima
        const patientName = patientRow?.full_name?.split(' ')[0] || 'lá';
        const activeProto = patientProtocol;
        const protocolName = activeProto?.protocols?.name || 'Cuidar.me';
        const durationDays = activeProto?.protocols?.duration_days || protocolDay;

        if (isGamification) {
            if (title.includes('Peso') || title.toLowerCase().includes('pesagem')) {
                contentSid = sidPesagem;
                contentVariables = usingNewTemplates
                    ? { "1": String(protocolDay), "2": protocolName, "3": patientName }
                    : { "1": patientName, "2": messageContent };
            } else {
                contentSid = sidCheckin;
                contentVariables = usingNewTemplates
                    ? { "1": String(protocolDay), "2": protocolName, "3": patientName, "4": messageContent }
                    : { "1": patientName, "2": messageContent };
            }
        } else {
            contentSid = sidRegistro;
            contentVariables = usingNewTemplates
                ? { "1": String(protocolDay), "2": String(durationDays), "3": protocolName, "4": patientName, "5": messageContent }
                : { "1": patientName, "2": messageContent };
        }
    }

    // ── Atomic claim: só prossegue se ganhou o lock ──
    const { data: claimed, error: claimError } = await supabase
        .from('scheduled_messages')
        .update({ processing_started_at: now.toISOString(), delivery_state: 'processing', attempt_count: (msg.attempt_count || 0) + 1 })
        .eq('id', msg.id)
        .eq('status', 'pending')
        .is('processing_started_at', null)
        .select('id');
    if (claimError) throw claimError;

    if (!claimed || claimed.length === 0) {
        console.log(`[QUEUE] ⏭ Msg ${msg.id} já reivindicada — skip`);
        return 'skipped';
    }

    // ── Enviar via Twilio ──
    let twilioSid: string | null;
    try {
        twilioSid = await sendWhatsappMessage(patientRow.whatsapp_number, messageContent, {
            contentSid, contentVariables, purpose: 'proactive', scheduledMessageId: msg.id,
        });
    } catch (error) {
        const limited = error instanceof WhatsAppPolicyError && error.reason === 'weekly_limit';
        const blocked = error instanceof WhatsAppPolicyError && ['opt_out', 'consent_required', 'inactive_patient'].includes(error.reason);
        const retryable = error instanceof WhatsAppDeliveryError && error.retryable && (msg.attempt_count || 0) < 2;
        const retryAt = limited ? (error as WhatsAppPolicyError).retryAt :
            new Date(now.getTime() + 5 * 60 * 1000 * ((msg.attempt_count || 0) + 1)).toISOString();
        const expired = !!msg.expires_at && new Date(retryAt || now).getTime() >= new Date(msg.expires_at).getTime();
        const retry = !expired && ((limited && !!retryAt) || retryable);
        const { error: persistError } = await supabase.from('scheduled_messages').update({
            status: retry ? 'pending' : 'error',
            delivery_state: retry ? 'pending' : blocked || expired ? 'cancelled' :
                error instanceof WhatsAppDeliveryError && !error.ambiguous ? 'failed' : 'unknown',
            processing_started_at: null,
            ...(retry ? { send_at: retryAt } : {}),
            error_info: expired ? 'Cancelled: retry would exceed message expiry' : limited ? 'Deferred: weekly communication limit' : blocked ? 'Cancelled: WhatsApp consent or patient status' : 'Send failed; inspect dispatch outcome',
        }).eq('id', msg.id).eq('delivery_state', 'processing');
        if (persistError) throw persistError;
        return limited || blocked ? 'skipped' : 'failed';
    }

    if (twilioSid) {
        const checkinTitle = msg.metadata?.checkinTitle || msg.metadata?.title || msg.metadata?.messageTitle || 'Mensagem do Sistema';
        const shouldSetCheckinContext = msg.metadata?.weeklyMessageRole === 'weekly_weight'
            || msg.metadata?.weeklyMessageRole === 'weekly_adherence'
            || msg.metadata?.weeklyMessageRole === 'weekly_checkin'
            || (!!msg.metadata?.isGamification && !msg.metadata?.weeklyMessageRole);

        // Três writes em paralelo (context + mark sent + log)
        const writes = await Promise.all([
            shouldSetCheckinContext ? supabase.from('patients').update({
                last_checkin_type: checkinTitle,
                last_checkin_at: new Date().toISOString()
            }).eq('id', msg.patient_id) : Promise.resolve(null),

            supabase.from('scheduled_messages').update({
                status: 'sent',
                delivery_state: 'accepted',
                twilio_sid: twilioSid,
                processing_started_at: null,
                sent_at: new Date().toISOString(),
                error_info: `Sent via Twilio SID: ${twilioSid}${contentSid ? ' (Template)' : ''}`
            }).eq('id', msg.id).eq('delivery_state', 'processing'),

            supabase.from('messages').insert({
                patient_id: msg.patient_id,
                sender: 'system',
                text: historyContent,
                metadata: msg.metadata || null,
            }),
        ]);
        if (writes.some(write => write?.error)) throw new Error('Unable to persist queue outcome');

        // Avançar current_day se todas as msgs due foram enviadas
        if (msg.source === 'protocol' && !isCompletion) {
            const protocolDay = Number(msg.metadata?.protocolDay);
            const { count: remainingDueCount, error: remainingError } = await supabase
                .from('scheduled_messages')
                .select('*', { count: 'exact', head: true })
                .eq('patient_id', msg.patient_id)
                .eq('status', 'pending')
                .eq('source', 'protocol')
                .lte('send_at', now.toISOString());
            if (remainingError) throw remainingError;

            if (!remainingDueCount || remainingDueCount === 0) {
                const pp = patientProtocol;

                if (pp && protocolDay) {
                    const nextDay = protocolDay + 1;
                    const durationDays = pp.protocols?.duration_days || 90;

                    if (nextDay > durationDays) {
                        await completePatientProtocol(supabase, pp.id, nextDay);
                    } else if (nextDay > pp.current_day) {
                        const { error: progressError } = await supabase.from('patient_protocols')
                            .update({ current_day: nextDay }).eq('id', pp.id).eq('is_active', true).lt('current_day', nextDay);
                        if (progressError) throw progressError;
                        console.log(`[QUEUE] ↗️ ${msg.patient_id}: dia ${pp.current_day} → ${nextDay}`);
                    }
                }
            }
        }

        return 'sent';
    } else {
        await supabase.from('scheduled_messages').update({
            status: 'error',
            delivery_state: 'failed',
            processing_started_at: null,
            error_info: `FAILED to send via Twilio API${contentSid ? ` (ContentSID: ${contentSid})` : ''}`
        }).eq('id', msg.id);
        return 'failed';
    }
}

/**
 * Verifica check-ins perdidos e envia lembretes
 * 
 * Detecta pacientes com protocolo ativo que não responderam
 * às mensagens de gamificação nas últimas 24h
 */
export async function processMissedCheckins(): Promise<{
    success: boolean;
    processed: number;
    error?: string
}> {
    const supabase = createServiceRoleClient();

    try {
        console.log('[MISSED CHECKINS] Starting verification...');

        // 1. Buscar todos os protocolos ativos
        const { data: activeProtocols, error: protocolError } = await supabase
            .from('patient_protocols')
            .select(`
                *,
                patient:patients(id, full_name, whatsapp_number)
            `)
            .eq('is_active', true);

        if (protocolError) {
            console.error('[MISSED CHECKINS] Error fetching protocols:', protocolError);
            return { success: false, processed: 0, error: protocolError.message };
        }

        if (!activeProtocols || activeProtocols.length === 0) {
            console.log('[MISSED CHECKINS] No active protocols found');
            return { success: true, processed: 0 };
        }

        console.log(`[MISSED CHECKINS] Found ${activeProtocols.length} active protocols`);

        let processedCount = 0;
        const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);

        for (const protocol of activeProtocols) {
            // 2. Verificar se há mensagem de gamificação enviada nas últimas 24h
            const { data: recentGamificationMessage } = await supabase
                .from('messages')
                .select('created_at, text')
                .eq('patient_id', protocol.patient_id)
                .eq('sender', 'me')
                .gte('created_at', yesterday.toISOString())
                .ilike('text', '%[GAMIFICAÇÃO]%')
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle();

            // Se não há mensagem de gamificação recente, pular
            if (!recentGamificationMessage) continue;

            // 3. Verificar se paciente respondeu DEPOIS dessa mensagem
            const { data: patientResponse } = await supabase
                .from('messages')
                .select('created_at')
                .eq('patient_id', protocol.patient_id)
                .eq('sender', 'patient')
                .gte('created_at', recentGamificationMessage.created_at)
                .limit(1)
                .maybeSingle();

            // Se paciente já respondeu, não precisa lembrete
            if (patientResponse) continue;

            // 4. Paciente não respondeu! Enviar lembrete
            // Proteção: pular números de teste/seed
            const TEST_PHONE_PATTERNS = ['999999000', '999990000', '999990001', '999990002', '999990003'];
            const isTestNumber = TEST_PHONE_PATTERNS.some(p => protocol.patient.whatsapp_number.includes(p));
            if (isTestNumber) {
                console.warn(`[MISSED CHECKINS] Skipping test number ...${protocol.patient.whatsapp_number.slice(-4)}`);
                continue;
            }

            const reminderMessage = `👋 Olá ${protocol.patient.full_name}! 

Percebi que você ainda não respondeu ao check-in de hoje. 

Não se preocupe, estou aqui para te ajudar! Sua resposta é importante para acompanharmos seu progresso. 💪

Como está indo? 😊`;

            try {
                // Enviar WhatsApp
                await sendWhatsappMessage(protocol.patient.whatsapp_number, reminderMessage, { purpose: 'proactive' });

                // Salvar na tabela de mensagens
                await supabase.from('messages').insert({
                    patient_id: protocol.patient_id,
                    sender: 'me',
                    text: reminderMessage
                });

                logger.info('Missed checkin reminder sent', { patientId: protocol.patient_id });
                processedCount++;

            } catch (sendError) {
                logger.error('Failed to send missed checkin reminder', sendError as Error, { 
                    patientId: protocol.patient_id 
                });
                // Continua para próximo paciente
            }
        }

        logger.info('Missed checkins processing finished', { processed: processedCount });
        return { success: true, processed: processedCount };

    } catch (error: unknown) {
        const err = error instanceof Error ? error : new Error(String(error));
        logger.error('Fatal error in processMissedCheckins', err);
        return { success: false, processed: 0, error: err.message };
    }
}
