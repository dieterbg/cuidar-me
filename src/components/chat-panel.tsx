
"use client";

import { useState, useTransition, useEffect, useRef } from 'react';
import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { ArrowUp, Bot, Loader2, CheckCircle, MicOff, Sparkles } from 'lucide-react';

import { resolvePatientAttention, addMessageAndSendWhatsapp, getManualWhatsappState, cancelManualWhatsappAttempt } from '@/ai/actions/messages';
import { suggestWhatsappReplies } from '@/ai/flows/suggest-whatsapp-replies';
import { getPatientDetails } from '@/ai/actions/patients';
import { getClinicalSummaryAction } from '@/ai/actions/clinical-summary';
import type { Message, Patient } from '@/lib/types';
import { MAX_MANUAL_WHATSAPP_CHARS } from '@/lib/manual-whatsapp';
import { FileText } from 'lucide-react';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";

import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useToast } from '@/hooks/use-toast';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { Textarea } from '@/components/ui/textarea';
import { useAuth } from '@/hooks/use-auth';
import { AlertTriangle } from 'lucide-react';
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription,
    AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from '@/components/ui/alert-dialog';

interface AttentionBoxProps {
    patient: Patient;
    onResolve: () => void;
    onUseReply: (reply: string) => void;
    isResolving: boolean;
    canResolve: boolean;
    canUseReply: boolean;
}

function AttentionBox({ patient, onResolve, onUseReply, isResolving, canResolve, canUseReply }: AttentionBoxProps) {
    if (!patient.attentionRequest) return null;

    const { aiSummary, aiSuggestedReply, reason, conciergeDueAt, conciergeAssignee } = patient.attentionRequest;
    const conciergeDeadline = conciergeDueAt && new Date(conciergeDueAt).toLocaleString('pt-BR', {
        timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short',
    });

    return (
        <Card className="mb-4 border-amber-400 bg-amber-50 dark:bg-amber-900/20">
            <CardHeader className="pb-4">
                <CardTitle className="flex items-center gap-2 text-lg text-amber-800 dark:text-amber-300">
                    <AlertTriangle /> Ação Necessária: {reason}
                </CardTitle>
                <CardDescription className="text-amber-700 dark:text-amber-400">
                    {conciergeDeadline ? `Contato até ${conciergeDeadline} · ${conciergeAssignee || 'Equipe da clínica'}`
                        : 'Solicitação registrada para revisão da equipe.'}
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                <div>
                    <h4 className="font-semibold text-sm">{conciergeDeadline ? 'O que fazer' : 'Resumo da IA'}</h4>
                    <p className="text-sm text-muted-foreground">{aiSummary}</p>
                </div>
                {!conciergeDeadline && <div>
                    <h4 className="font-semibold text-sm">Sugestão de Resposta</h4>
                    <p className="text-sm text-muted-foreground italic p-2 border-l-2 border-muted-foreground/50">"{aiSuggestedReply}"</p>
                </div>}
            </CardContent>
            <CardFooter className="flex flex-wrap gap-2">
                {!conciergeDeadline && <Button size="sm" onClick={() => onUseReply(aiSuggestedReply)} disabled={!canUseReply}>
                    Usar como rascunho
                </Button>}
                <Button type="button" size="sm" variant="ghost" onClick={onResolve} disabled={isResolving || !canResolve || !patient.attentionRequest.id}>
                    {isResolving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle className="h-4 w-4" />}
                    {conciergeDeadline ? 'Registrar check-in realizado' : 'Resolver este alerta'}
                </Button>
            </CardFooter>
        </Card>
    );
}


interface ChatPanelProps {
    patient: Patient | null;
    conversation: Message[];
    onNewMessage: (messages: Message[]) => void;
    onPatientUpdate: (updatedPatient: Patient) => void;
    showAnalysis: boolean;
}

export function ChatPanel({ patient, conversation, onNewMessage, onPatientUpdate, showAnalysis }: ChatPanelProps) {
    const { toast } = useToast();
    const { profile } = useAuth();
    const [isReplyPending, startReplyTransition] = useTransition();
    const [isResolving, setIsResolving] = useState(false);
    const resolutionInFlight = useRef(false);
    const activePatientId = useRef(patient?.id);
    activePatientId.current = patient?.id;
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const message = patient ? drafts[patient.id] || '' : '';
    const setMessage = (text: string) => {
        if (patient && mounted.current && activePatientId.current === patient.id) {
            setDrafts(previous => ({ ...previous, [patient.id]: text }));
        }
    };
    const [isSending, setIsSending] = useState(false);
    const sendInFlight = useRef(false);
    const [sendNotices, setSendNotices] = useState<Record<string, {
        title: string; description: string; warning: boolean; blocked: boolean; cancellableId?: string;
    }>>({});
    const sendNotice = patient ? sendNotices[patient.id] : undefined;
    const [manualStateReady, setManualStateReady] = useState<string | null>(null);
    const [manualRefresh, setManualRefresh] = useState(0);
    const [isCheckingSend, setIsCheckingSend] = useState(false);
    const [cancelTarget, setCancelTarget] = useState<{ patientId: string; attemptId: string } | null>(null);
    const [isCancelling, setIsCancelling] = useState(false);
    const cancellationInFlight = useRef(false);
    const confirmedCancellations = useRef(new Set<string>());

    const [clinicalSummary, setClinicalSummary] = useState<string | null>(null);
    const [isSummaryLoading, setIsSummaryLoading] = useState(false);
    const [isSummaryOpen, setIsSummaryOpen] = useState(false);

    const handleGetClinicalSummary = async () => {
        if (!patientId) return;
        setIsSummaryLoading(true);
        setIsSummaryOpen(true);
        try {
            const res = await getClinicalSummaryAction(patientId);
            if (res.success && res.summary) {
                setClinicalSummary(res.summary);
            } else {
                toast({
                    variant: 'destructive',
                    title: 'Erro ao gerar resumo.',
                    description: res.error || 'Falha na resposta da IA.'
                });
                setIsSummaryOpen(false);
            }
        } catch (error) {
            console.error("Erro ao obter resumo clínico:", error);
            toast({
                variant: 'destructive',
                title: 'Erro ao gerar resumo.',
                description: error instanceof Error ? error.message : String(error)
            });
            setIsSummaryOpen(false);
        } finally {
            setIsSummaryLoading(false);
        }
    };

    const renderMarkdown = (text: string) => {
        return text.split('\n').map((line, i) => {
            if (line.startsWith('### ')) {
                return <h4 key={i} className="text-sm font-semibold mt-3 mb-1 text-slate-800">{line.replace('### ', '')}</h4>;
            }
            if (line.startsWith('## ')) {
                return <h3 key={i} className="text-base font-bold mt-4 mb-2 text-slate-900 border-b pb-1">{line.replace('## ', '')}</h3>;
            }
            if (line.startsWith('# ')) {
                return <h2 key={i} className="text-lg font-black mt-5 mb-3 text-slate-950">{line.replace('# ', '')}</h2>;
            }
            if (line.startsWith('- ')) {
                return <li key={i} className="ml-4 list-disc text-sm text-slate-700">{line.replace('- ', '')}</li>;
            }
            if (line.trim() === '') {
                return <div key={i} className="h-2" />;
            }
            const parts = line.split('**');
            if (parts.length > 1) {
                return (
                    <p key={i} className="text-sm text-slate-700 leading-relaxed">
                        {parts.map((part, index) => 
                            index % 2 === 1 ? <strong key={index} className="font-semibold text-slate-950">{part}</strong> : part
                        )}
                    </p>
                );
            }
            return <p key={i} className="text-sm text-slate-700 leading-relaxed">{line}</p>;
        });
    };

    const scrollAreaRef = useRef<HTMLDivElement>(null);

    const patientId = patient?.id;

    useEffect(() => {
        let active = true;
        setManualStateReady(null);
        setCancelTarget(null);
        if (!patientId) return;
        setIsCheckingSend(true);
        void (async () => {
            try {
                const lookup = await getManualWhatsappState(patientId);
                if (!active) return;
                if (!lookup.success) throw new Error('Lookup unavailable');
                const result = lookup.result;
                confirmedCancellations.current.delete(patientId);
                setSendNotices(previous => {
                    const next = { ...previous };
                    if (!result) delete next[patientId];
                    else next[patientId] = {
                        title: result.requiresReconciliation ? 'Tentativa pendente de conciliação'
                            : result.dispatchStatus === 'cancelled' ? 'Tentativa cancelada antes do envio'
                            : result.dispatchStatus === 'accepted' ? 'Registros do último envio confirmados' : 'Última tentativa não enviada',
                        description: result.requiresReconciliation ? 'Consulte novamente para verificar e reparar os registros. Esta consulta não reenvia mensagens.'
                            : result.dispatchStatus === 'cancelled' ? 'A tentativa foi encerrada sem reserva de envio. Nenhuma mensagem foi reenviada.'
                            : result.deliveryStatus === 'delivered' ? 'Entrega confirmada pelo provedor.'
                            : result.deliveryStatus === 'failed' ? 'O provedor informou falha na entrega. Não houve reenvio.'
                            : result.dispatchStatus === 'accepted' ? 'Aceitação registrada; entrega e leitura não confirmadas.' : 'Revise a situação antes de iniciar uma nova tentativa.',
                        warning: result.requiresReconciliation || result.dispatchStatus !== 'accepted' || result.deliveryStatus === 'failed',
                        blocked: result.requiresReconciliation,
                        cancellableId: result.canCancel && result.requiresReconciliation ? result.attemptId : undefined,
                    };
                    return next;
                });
                setManualStateReady(patientId);
                if (result?.historyStatus === 'saved') {
                    try {
                        const details = await getPatientDetails(patientId);
                        if (active && details.patient?.id === patientId) onPatientUpdate(details.patient);
                    } catch {
                        if (active) setSendNotices(previous => ({ ...previous, [patientId]: {
                            ...previous[patientId], warning: true,
                            description: 'Registros confirmados, mas a conversa não foi atualizada. Consulte novamente sem reenviar.',
                        } }));
                    }
                }
            } catch {
                if (active) setSendNotices(previous => ({ ...previous, [patientId]: {
                    title: confirmedCancellations.current.has(patientId) ? 'Tentativa cancelada; atualização pendente' : 'Consulta de envios indisponível',
                    description: 'Consulte novamente antes de enviar. Nenhuma mensagem foi disparada por esta consulta.', warning: true, blocked: true } }));
            } finally { if (active) setIsCheckingSend(false); }
        })();
        return () => { active = false; };
        // Refresh intentionally follows the patient ID, not parent callbacks/objects.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [patientId, manualRefresh]);

    const handleCancelAttempt = async () => {
        const target = cancelTarget;
        if (!target || target.patientId !== patientId || target.attemptId !== sendNotice?.cancellableId
            || cancellationInFlight.current || sendInFlight.current || isCheckingSend || manualStateReady !== patientId) return;
        cancellationInFlight.current = true;
        setIsCancelling(true);
        setManualStateReady(null);
        const isCurrent = () => mounted.current && activePatientId.current === target.patientId;
        let confirmed = false;
        try {
            const result = await cancelManualWhatsappAttempt(target.patientId, target.attemptId);
            confirmed = result.success && result.attemptId === target.attemptId;
        } catch { /* Keep the composer blocked until a fresh persisted-state lookup succeeds. */ }
        if (mounted.current) {
            if (confirmed) confirmedCancellations.current.add(target.patientId);
            const notice = { title: confirmed ? 'Tentativa cancelada; atualização pendente' : 'Cancelamento não confirmado',
                description: confirmed ? 'O rascunho foi preservado. Consultando os registros antes de liberar novos envios.'
                    : 'Consulte os registros antes de enviar. Uma tentativa com reserva de envio não pode ser cancelada aqui.',
                warning: true, blocked: true };
            setSendNotices(previous => ({ ...previous, [target.patientId]: notice }));
            setCancelTarget(previous => previous === target ? null : previous);
            if (isCurrent()) {
                toast({ title: notice.title, description: notice.description });
                // Refresh can discover a newer pending attempt from another tab.
                // A successful cancellation alone never releases the composer.
                if (confirmed) setManualRefresh(value => value + 1);
            }
            setIsCancelling(false);
        }
        cancellationInFlight.current = false;
    };

    const scrollToBottom = () => {
        setTimeout(() => {
            const viewport = scrollAreaRef.current?.querySelector('div');
            if (viewport) {
                viewport.scrollTop = viewport.scrollHeight;
            }
        }, 100);
    };

    useEffect(() => {
        scrollToBottom();
    }, [conversation]);

    const handleSuggestReply = () => {
        // Find the last message FROM THE PATIENT, regardless of subsequent system/staff messages
        const lastPatientMessage = [...conversation].reverse().find(m => m.sender === 'patient');
        if (!lastPatientMessage) {
            toast({ variant: 'destructive', title: 'Nenhuma mensagem do paciente para responder.' });
            return;
        }
        startReplyTransition(async () => {
            try {
                const result = await suggestWhatsappReplies({ patientMessage: lastPatientMessage.text });
                setMessage(result.suggestedReply);
                toast({ title: 'Resposta sugerida pela IA.' });
            } catch (error) {
                console.error("Erro ao sugerir resposta:", error);
                toast({
                    variant: 'destructive',
                    title: 'Erro ao sugerir resposta.',
                    description: error instanceof Error ? error.message : String(error)
                });
            }
        });
    };

    const handleSendMessage = async () => {
        if (!message.trim() || message.length > MAX_MANUAL_WHATSAPP_CHARS
            || sendInFlight.current || cancellationInFlight.current || sendNotice?.blocked || !patientId || manualStateReady !== patientId || isCheckingSend) return;
        confirmedCancellations.current.delete(patientId);
        sendInFlight.current = true;
        setIsSending(true);
        const outgoingText = message;
        const isCurrentPatient = () => mounted.current && activePatientId.current === patientId;
        const showNotice = (notice: NonNullable<typeof sendNotice>) => {
            if (mounted.current) setSendNotices(previous => ({ ...previous, [patientId]: notice }));
            if (isCurrentPatient()) toast({ title: notice.title, description: notice.description,
                ...(notice.warning ? { variant: 'destructive' as const } : {}) });
        };
        try {
            // The destination is resolved on the server; sending never resolves alerts.
            const result = await addMessageAndSendWhatsapp(patientId, '', outgoingText, crypto.randomUUID());
            if (result?.dispatchStatus === 'accepted') {
                if (mounted.current) setDrafts(previous => previous[patientId] === outgoingText
                    ? { ...previous, [patientId]: '' } : previous);
                let refreshFailed = false;
                if (result.historyStatus === 'saved' && isCurrentPatient()) {
                    try {
                        const details = await getPatientDetails(patientId);
                        if (!details.patient || details.patient.id !== patientId) throw new Error('Invalid refresh');
                        if (isCurrentPatient()) onPatientUpdate(details.patient);
                    } catch { refreshFailed = true; }
                }
                showNotice({
                    title: result.success ? (refreshFailed ? 'Envio aceito; atualização pendente' : result.reused ? 'Envio já registrado' : 'Mensagem aceita pelo provedor')
                        : 'Envio aceito; registro incompleto',
                    description: result.success
                        ? (refreshFailed ? 'A tela não pôde ser atualizada. Recarregue sem reenviar a mensagem.'
                            : result.deliveryStatus === 'delivered' ? 'Entrega confirmada pelo provedor.'
                            : result.deliveryStatus === 'failed' ? 'O provedor informou falha na entrega. Não houve reenvio.' : 'Entrega e leitura ainda não confirmadas.')
                        : `Histórico ${result.historyStatus === 'saved' ? 'confirmado' : 'não confirmado'}; resumo do paciente ${['saved', 'newer_preserved'].includes(result.patientSummaryStatus) ? 'confirmado' : 'não confirmado'}; auditoria ${result.auditStatus === 'saved' ? 'confirmada' : 'não confirmada'}. Confira os registros sem reenviar.`,
                    warning: !result.success || refreshFailed || result.deliveryStatus === 'failed', blocked: result.requiresReconciliation,
                });
            } else if (result && ['not_attempted', 'blocked', 'rejected', 'cancelled'].includes(result.dispatchStatus)) {
                showNotice({ title: 'Envio não realizado', description: result.error || 'Confira o cadastro e a disponibilidade do canal.', warning: true, blocked: result.requiresReconciliation });
            } else {
                showNotice({ title: 'Envio sem confirmação', warning: true, blocked: true,
                    description: 'Confira o provedor e o histórico antes de iniciar outro envio. O rascunho foi preservado; não reenvie automaticamente.' });
            }
        } catch {
            // A lost action response can conceal provider acceptance. Never invite a blind retry.
            showNotice({ title: 'Envio sem confirmação', warning: true, blocked: true,
                description: 'Confira o provedor e o histórico antes de iniciar outro envio. O rascunho foi preservado; não reenvie automaticamente.' });
        } finally {
            sendInFlight.current = false;
            if (mounted.current) setIsSending(false);
        }
    }

    const handleResolveAttention = async () => {
        const requestId = patient?.attentionRequest?.id;
        if (!patientId || !requestId || resolutionInFlight.current) return;
        resolutionInFlight.current = true;
        setIsResolving(true);
        const isCurrentPatient = () => mounted.current && activePatientId.current === patientId;
        try {
            const result = await resolvePatientAttention(patientId, requestId);
            if (!isCurrentPatient()) return;
            if (!result.success) {
                toast({ variant: 'destructive', title: 'Resolução não confirmada', description: result.error });
                return;
            }
            // Keep the current alert visible until a fresh read succeeds. A failed
            // refresh must not be reported as a failed write or as an empty queue.
            try {
                const details = await getPatientDetails(patientId);
                if (!details.patient || details.patient.id !== patientId) throw new Error('Invalid refresh');
                if (!isCurrentPatient()) return;
                onPatientUpdate(details.patient);
            } catch {
                if (isCurrentPatient()) toast({ variant: 'destructive', title: 'Alerta resolvido; atualização pendente',
                    description: 'A gravação foi confirmada, mas a tela não foi atualizada. Recarregue a fila.' });
                return;
            }
            toast({ title: result.status === 'already_resolved' ? 'Alerta já estava resolvido' : 'Alerta resolvido',
                description: 'A resolução se refere somente ao alerta selecionado.' });
        } catch {
            if (isCurrentPatient()) toast({ variant: 'destructive', title: 'Resolução não confirmada',
                description: 'Atualize a fila antes de tentar novamente.' });
        } finally {
            resolutionInFlight.current = false;
            if (mounted.current) setIsResolving(false);
        }
    };

    const handleUseReply = async (reply: string) => {
        setMessage(reply);
    }


    const canSendMessage = (patient?.subscription.plan === 'premium' || patient?.subscription.plan === 'vip') && patient?.status === 'active';
    const isStaff = profile?.role === 'admin' || profile?.role === 'equipe_saude' || profile?.role === 'assistente';
    const canSuggestReply = isStaff && canSendMessage;

    if (!patient) {
        return (
            <Card>
                <CardHeader>
                    <CardTitle>Carregando conversa...</CardTitle>
                </CardHeader>
                <CardContent>
                    <div className="flex items-center justify-center h-[50vh]">
                        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
                    </div>
                </CardContent>
            </Card>
        )
    }

    return (
        <div className="flex flex-col">
            {patient.attentionRequest && (
                <AttentionBox patient={patient} onResolve={handleResolveAttention} onUseReply={handleUseReply}
                    isResolving={isResolving} canResolve={isStaff} canUseReply={canSuggestReply && !isSending && !sendNotice?.blocked} />
            )}
            <Card>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-4">
                        <Avatar className="h-10 w-10 border">
                            <AvatarImage src={patient?.avatar} alt={patient?.name} data-ai-hint="person portrait" />
                            <AvatarFallback>{patient?.name.split(' ').map(n => n[0]).join('')}</AvatarFallback>
                        </Avatar>
                        <div>
                            <CardTitle className="text-xl">{patient?.name}</CardTitle>
                            <CardDescription>Histórico de mensagens</CardDescription>
                        </div>
                    </div>
                    {patient?.needsAttention && !patient.attentionRequest && (
                        <Badge variant="outline" className="max-w-full whitespace-normal">Sinalização sem alerta identificado: revisão necessária</Badge>
                    )}
                </CardHeader>
                <ScrollArea className="h-[50vh] p-4 border-y" ref={scrollAreaRef}>
                    <div className="space-y-4">
                        {conversation.map((msg) => {
                            const isFromStaff = msg.sender === 'me' || msg.sender === 'system';
                            return (
                                <div key={msg.id} className={cn("flex items-end gap-2", isFromStaff ? 'justify-end' : 'justify-start')}>
                                    {msg.sender === 'patient' && <Avatar className="h-8 w-8"><AvatarImage src={patient?.avatar} /><AvatarFallback>{patient?.name[0]}</AvatarFallback></Avatar>}
                                    {msg.sender === 'system' && <Badge variant="outline" className="text-[9px] mb-2 bg-muted/50">Sistema</Badge>}
                                    <div className={cn("max-w-xs md:max-w-md rounded-2xl p-3 text-sm shadow-sm",
                                        msg.sender === 'me' ? 'bg-primary/90 text-primary-foreground rounded-tr-none' :
                                            msg.sender === 'system' ? 'bg-blue-50 border border-blue-100 text-blue-900 rounded-tr-none' :
                                                'bg-muted rounded-tl-none')}>
                                        <p>{msg.text}</p>
                                        <p className={cn("text-[10px] opacity-60 mt-1 text-right whitespace-nowrap", msg.sender === 'me' ? 'text-primary-foreground' : '')}>
                                            {msg.timestamp && !isNaN(new Date(msg.timestamp as string).getTime())
                                                ? (() => {
                                                    const date = new Date(msg.timestamp as string);
                                                    const isToday = new Date().toDateString() === date.toDateString();
                                                    return isToday
                                                        ? format(date, 'HH:mm')
                                                        : format(date, "dd/MM 'às' HH:mm", { locale: ptBR });
                                                })()
                                                : '--:--'
                                            }
                                        </p>
                                    </div>
                                    {msg.sender === 'me' && <Avatar className="h-8 w-8"><AvatarFallback className="bg-primary text-primary-foreground text-xs">E</AvatarFallback></Avatar>}
                                </div>
                            );
                        })}
                        {conversation.length === 0 && (
                            <div className="text-center text-muted-foreground py-10">
                                Nenhuma mensagem nesta conversa ainda.
                            </div>
                        )}
                    </div>
                </ScrollArea>
                <div className="p-4 space-y-2 border-t bg-background">
                    <Button size="sm" variant="outline" onClick={() => setManualRefresh(value => value + 1)} disabled={isCheckingSend || isSending || isCancelling}>
                        {isCheckingSend ? 'Consultando envios...' : 'Consultar registros de envio'}
                    </Button>
                    {isStaff && sendNotice?.cancellableId && (
                        <Button size="sm" variant="outline" disabled={isCheckingSend || isSending || isCancelling || manualStateReady !== patientId}
                            onClick={() => setCancelTarget({ patientId: patient.id, attemptId: sendNotice.cancellableId! })}>
                            Cancelar tentativa não iniciada
                        </Button>
                    )}
                    {sendNotice && (
                        <div role={sendNotice.warning ? 'alert' : 'status'} className="text-sm break-words">
                            <p className="font-semibold">{sendNotice.title}</p>
                            <p className="text-muted-foreground">{sendNotice.description}</p>
                        </div>
                    )}
                    {canSendMessage ? (
                        <div className="relative">
                            <Textarea
                                placeholder="Digite sua mensagem..."
                                value={message}
                                onChange={(e) => setMessage(e.target.value)}
                                className="pr-24"
                                rows={2}
                                maxLength={MAX_MANUAL_WHATSAPP_CHARS}
                                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSendMessage(); } }}
                                disabled={isSending || isCancelling || sendNotice?.blocked || manualStateReady !== patientId || isCheckingSend}
                            />
                            <div className="absolute right-2 top-1/2 -translate-y-1/2 flex gap-1">
                                {canSuggestReply && (
                                    <>
                                        <Button onClick={handleGetClinicalSummary} disabled={isSummaryLoading || isSending} variant="outline" size="sm">
                                            <FileText className="mr-2 h-4 w-4" />
                                            {isSummaryLoading ? '...' : 'Resumo'}
                                        </Button>
                                        <Button onClick={handleSuggestReply} disabled={isReplyPending || isSending || sendNotice?.blocked} variant="outline" size="sm">
                                            <Sparkles className="mr-2 h-4 w-4" />
                                            {isReplyPending ? '...' : 'Sugerir'}
                                        </Button>
                                    </>
                                )}
                                <Button size="icon" aria-label="Enviar mensagem" title="Enviar mensagem" className="h-9 w-9" onClick={handleSendMessage} disabled={isSending || isCancelling || sendNotice?.blocked || !message.trim() || message.length > MAX_MANUAL_WHATSAPP_CHARS || manualStateReady !== patientId || isCheckingSend}>
                                    {isSending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
                                </Button>
                            </div>
                        </div>
                    ) : (
                        <div className="text-center text-sm text-muted-foreground p-3 bg-muted rounded-md border flex items-center justify-center gap-2">
                            <MicOff className="h-4 w-4" />
                            O envio de mensagens só está disponível para pacientes ativos nos planos Premium ou VIP.
                        </div>
                    )}
                </div>
            </Card>

            <AlertDialog open={!!cancelTarget && cancelTarget.patientId === patientId}
                onOpenChange={open => { if (!open && !cancellationInFlight.current) setCancelTarget(null); }}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Cancelar esta tentativa?</AlertDialogTitle>
                        <AlertDialogDescription>
                            O cancelamento só será permitido se ainda não existir reserva de envio.
                            O rascunho será preservado e nenhuma nova mensagem será enviada automaticamente.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isCancelling}>Voltar</AlertDialogCancel>
                        <AlertDialogAction disabled={isCancelling} onClick={event => { event.preventDefault(); void handleCancelAttempt(); }}>
                            {isCancelling ? 'Cancelando...' : 'Confirmar cancelamento'}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            <Dialog open={isSummaryOpen} onOpenChange={setIsSummaryOpen}>
                <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <FileText className="h-5 w-5 text-primary" />
                            Resumo Clínico da IA
                        </DialogTitle>
                        <DialogDescription>
                            Briefing comportamental e metabólico de {patient?.name} para suporte à decisão clínica.
                        </DialogDescription>
                    </DialogHeader>
                    <div className="mt-4 space-y-3 bg-slate-50 p-4 rounded-lg border border-slate-100">
                        {isSummaryLoading || !clinicalSummary ? (
                            <div className="flex flex-col items-center justify-center py-12 gap-3 text-slate-500">
                                <Loader2 className="h-8 w-8 animate-spin text-primary" />
                                <p className="text-sm">Analisando métricas e histórico de conversas...</p>
                            </div>
                        ) : (
                            <div className="prose prose-sm max-w-none">
                                {renderMarkdown(clinicalSummary)}
                            </div>
                        )}
                    </div>
                </DialogContent>
            </Dialog>
        </div>
    );
}
