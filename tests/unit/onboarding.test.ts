import { describe, it, expect } from 'vitest';
import {
    getNextStep,
    getStepMessage,
    processStepResponse,
} from '@/ai/onboarding';
import { isOptOutMessage, isUrgentMessage } from '@/lib/message-safety';

/**
 * Testes do Onboarding Conversacional via WhatsApp
 * Funções puras — sem dependências externas
 */
describe('Onboarding', () => {

    // =================================================================
    // ONB-01/02: getNextStep
    // =================================================================
    describe('getNextStep', () => {
        it('ONB-01: avança welcome → complete', () => {
            expect(getNextStep('welcome', 'freemium', {})).toBe('complete');
        });

        it('ONB-02: retorna complete para step inválido ou último', () => {
            expect(getNextStep('complete', 'freemium', {})).toBe('complete');
            // Cast inválido para testar edge case
            expect(getNextStep('invalid' as any, 'freemium', {})).toBe('complete');
        });

        it('funciona com todos os planos', () => {
            expect(getNextStep('welcome', 'premium', {})).toBe('complete');
            expect(getNextStep('welcome', 'vip', {})).toBe('complete');
        });
    });

    // =================================================================
    // ONB-03/04/05: getStepMessage
    // =================================================================
    describe('getStepMessage', () => {
        it('ONB-03: gera mensagem de welcome com nome e plano', () => {
            const msg = getStepMessage('welcome', 'freemium', {}, 'Maria');
            expect(msg).toContain('Maria');
            expect(msg).toContain('Semente');
            expect(msg).toContain('🌱');
            expect(msg).toContain('Sim');
        });

        it('welcome mostra emoji correto por plano', () => {
            expect(getStepMessage('welcome', 'premium', {}, 'A')).toContain('💎');
            expect(getStepMessage('welcome', 'vip', {}, 'A')).toContain('⭐');
        });


        it('ONB-05: gera mensagem complete', () => {
            const msg = getStepMessage('complete', 'freemium', {});
            expect(msg).toContain('Confirmação recebida');
            expect(msg).toContain('até duas mensagens');
        });

        it('complete mostra texto diferente por plano', () => {
            expect(getStepMessage('complete', 'freemium')).toContain('Semente');
            expect(getStepMessage('complete', 'premium')).toContain('Premium estiver ativo');
            expect(getStepMessage('complete', 'vip')).toContain('Concierge estiver ativo');
        });
    });

    // =================================================================
    // ONB-06 a ONB-11: processStepResponse
    // =================================================================
    describe('processStepResponse', () => {
        it('ONB-06: welcome — aceita "sim", "vamos", "ok"', () => {
            expect(processStepResponse('welcome', 'Sim', {}).error).toBeUndefined();
            expect(processStepResponse('welcome', 'vamos lá', {}).error).toBeUndefined();
            expect(processStepResponse('welcome', 'OK', {}).error).toBeUndefined();
            expect(processStepResponse('welcome', 'começar', {}).error).toBeUndefined();
        });

        it('ONB-07: welcome — aceita "não" e retorna erro especial', () => {
            const result = processStepResponse('welcome', 'não', {});
            expect(result.error).toBe('CANCEL_ONBOARDING');
        });

        it('ONB-08: welcome — rejeita resposta inválida', () => {
            const result = processStepResponse('welcome', 'xyz', {});
            expect(result.error).toContain('Sim');
        });

        it.each(['Preciso de ajuda', 'Não recebi', 'Sim, preciso de ajuda'])('pede uma resposta clara para %s', text => {
            expect(processStepResponse('welcome', text, {}).error).toContain('responda "Sim"');
        });

        it('aceita pontuação no comando de saída e frases de urgência sem acentos', () => {
            expect(isOptOutMessage(' SAIR! ')).toBe(true);
            expect(isOptOutMessage('Quero sair de casa')).toBe(false);
            expect(isUrgentMessage('nao consigo respirar')).toBe(true);
            expect(isUrgentMessage('Meu celular apagou')).toBe(false);
        });


        it('complete — aceita qualquer resposta', () => {
            const result = processStepResponse('complete', 'qualquer coisa', {});
            expect(result.error).toBeUndefined();
        });
    });
});
