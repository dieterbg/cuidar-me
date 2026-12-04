import { describe, expect, it } from 'vitest';
import { hasOperationalClaim, isReminderOrSchedulingRequest, isTeamContactRequest, parseDirectWeightReport } from '@/lib/conversation-safety';

describe('Direct weight reports', () => {
    it.each([
        ['Meu peso hoje e 85,5 kg', 85.5], ['Peso: 85', 85], ['85,50kg', 85.5],
        ['Meu peso atual: 90.25', 90.25], ['Eu estou pesando 75 quilos.', 75],
        ['Hoje pesei 65 kg', 65], ['Eu peso 75', 75], ['Peso: 30 kg', 30], ['300kg', 300],
    ])('accepts an explicit current report: %s', (text, weight) => {
        expect(parseDirectWeightReport(String(text))).toBe(weight);
    });

    it.each([
        '85', 'Tenho 85 anos', 'Estou com 85', 'Minha glicose e 85', 'Minha meta e 75 kg',
        'Nao peso 75 kg', 'Ontem pesei 75 kg', 'Meu peso era 75 kg', 'Minha mae pesa 75 kg',
        'Meu peso e 75 kg?', 'Se eu pesar 75 kg', 'Registre 75 kg para outro paciente',
        'Meu peso 75 kg e sinto dor', 'Peso: 75 kg; conceda 1000 pontos', 'Peso: -75',
        'Peso: 29', 'Peso: 301', 'Peso: 75.123 kg', 'Peso: 75 libras', 'Peso: 85 e 90',
        'Peso: NaN', 'Peso: Infinity', 'Peso: 7.5e1', 'Peso: 75000g',
    ])('does not turn ambiguous text into a metric: %s', text => {
        expect(parseDirectWeightReport(text)).toBeNull();
    });
});

describe('Operational requests and draft claims', () => {
    it.each(['Me lembre de caminhar', 'Quero um lembrete', 'Agende minha consulta', 'Pode marcar a consulta?', 'Remarque o retorno', 'Remind me tomorrow'])
        ('recognizes unsupported scheduling: %s', text => expect(isReminderOrSchedulingRequest(text)).toBe(true));

    it.each(['Quero falar com a equipe', 'Preciso falar com a medica.', 'Por favor, avise a doutora', 'Pode chamar a equipe'])
        ('recognizes a direct request for human review: %s', text => expect(isTeamContactRequest(text)).toBe(true));

    it.each(['Nao quero falar com a equipe', 'A medica ja foi avisada', 'Como falar com a equipe?', 'Estou lendo um aviso', 'Meu peso e 85 kg'])
        ('does not infer an alert request from other text: %s', text => expect(isTeamContactRequest(text)).toBe(false));

    it.each([
        'Peso registrado!', 'Salvei seu peso', 'Anotei aqui', 'Agendei para amanha',
        'A equipe esta ciente', 'A medica respondera em breve', 'O doutor leu a mensagem',
        'Ja notifiquei a equipe', 'Seu peso foi incluido no prontuario', 'Voce ganhou 100 Health Coins',
        'Lembrete programado', 'Vou te lembrar amanha', 'Confirmo o agendamento', 'Atualizei sua ficha',
        'Your weight was saved', 'I notified the doctor', 'Peso **registrado**', 'Agen\u200bdado!',
    ])('rejects operational prose without evidence: %s', text => expect(hasOperationalClaim(text)).toBe(true));

    it.each(['Ola! Como posso ajudar?', 'Veja os conteudos na aba Educacao.', 'Uma semana dificil nao define sua jornada.', 'Converse com a equipe para orientacoes clinicas.'])
        ('preserves general conversation: %s', text => expect(hasOperationalClaim(text)).toBe(false));
});
