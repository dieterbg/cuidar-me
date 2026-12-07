# Fila de Entrada: Operacao e Recuperacao

Atualizado em 2026-11-13. Implementacao e testes locais; nenhuma configuracao externa ou migration de producao foi aplicada nesta entrega.

Em 04/12/2026, a migração `20261110110000_incoming_queue_lifecycle` foi aplicada ao Supabase de produção do Cuidar-me e registrada em `supabase_migrations.schema_migrations`. A transação conferiu novamente a fila sob bloqueio breve antes de alterar o esquema. A checagem posterior encontrou zero entradas pendentes, zero em processamento e quatro registros legados em revisão, sendo duas interrupções e dois erros anteriores. Os registros foram preservados sem reprocessamento. A leitura da fila continua sob RLS, e as três novas funções estão disponíveis para a conta de serviço.

A versão em produção na Vercel ainda usa o processamento anterior. Os modos `status` e `kick` dependem da publicação do novo processador e da configuração dos agendamentos descritos abaixo. Enquanto o código antigo estiver publicado, chamar `GET /api/process-queue?mode=status` pode processar uma entrada.

## Preparação da próxima publicação

- A branch `codex/implantacao-jornada-whatsapp` reúne a versão candidata sobre o commit `2f0fcd2`, verificado na Vercel como a versão atual de produção. O deploy automático dessa branch fica desativado enquanto o Preview compartilha credenciais do Supabase e do Twilio com produção.
- Para a validação hospedada, configurar a branch com um Supabase separado, dados sintéticos, URL própria e credenciais de teste do Twilio. Começar com a fila pausada e os agendamentos de produção fora da homologação.
- Em produção, a versão `20261110110000` já foi aplicada. O lote seguinte deve usar a lista explícita dos arquivos da release e manter a ordem crescente entre os pendentes. A troca precisa ser coordenada com o código novo, pois os gatilhos de pontuação mudam as permissões usadas pelo código antigo.

### Homologação local em 07/12/2026

- Cadastro com consentimento, acesso ao portal Semente, bloqueio da área administrativa, boas-vindas únicas, confirmação de entrega simulada, alerta prioritário e pedido de saída passaram com dados sintéticos.
- Convites Premium e Concierge passaram no primeiro acesso com o plano gravado no banco. A pesagem semanal foi registrada pelo webhook, e o check-in humano Concierge manteve uma única tarefa por semana com responsável, prazo e conclusão.
- A migração `20261207124200_patient_checkin_context` provisiona os campos de contexto de check-in em bancos novos e preserva os campos existentes. Ela foi validada no banco local e está pendente em produção.
- O teste usou Supabase local com uma configuração de Auth exclusiva deste ambiente e um simulador do Twilio. A validação hospedada e o retorno do provedor real continuam pendentes.

## O Que Cada Resposta Significa

| Endpoint | Uso | Resultado |
| --- | --- | --- |
| `POST /api/whatsapp` | Receber webhook assinado | 200 confirma persistencia/deduplicacao, nao resposta ao paciente. |
| `GET /api/process-queue?mode=kick` | Disparar um worker em background | 202 aceita o disparo, sem afirmar conclusao. Exige `CRON_SECRET`. |
| `GET /api/process-queue?mode=status` | Monitor somente leitura | 200 saudavel; 503 se pausado, com revisoes abertas, pendencias de 5 min ou execucoes de 10 min. Nao envia mensagens. |
| `POST /api/process-queue` ou `GET` sem `mode` | Processar uma mensagem e aguardar | 200 sem falha observada nesta execucao; 503 para falha de handler, finalizacao, banco ou nova quarentena. Pode enviar mensagem real. |

Todos os modos do worker exigem autenticacao e usam respostas `Cache-Control: no-store`. `GET` com `mode` desconhecido retorna 400; um erro de digitacao do monitor nao inicia o handler.

Usar o header `Authorization: Bearer <CRON_SECRET>`; nunca colar o segredo em prints, documentos ou URLs. O segredo do cron nao e a chave do Supabase ou o Auth Token Twilio.

## Implantacao Coordenada

1. Validar em staging com dados sinteticos e destinatario autorizado. Revisar o schema base `20260307_create_message_queue.sql`, a policy de leitura staff de `20260408_enable_rls_missing_tables.sql` e as cinco migrations de 10/11 listadas no relatorio principal. Nao aplicar cegamente o historico completo.
2. Para manutencao, configurar `INCOMING_QUEUE_PAUSED=1` apenas no servidor e publicar a versao que reconhece esse controle. Confirmar que o worker recusa novos claims. O webhook continua podendo persistir entradas enquanto o banco estiver disponivel; a pausa nao cancela handlers ja iniciados.
3. Aguardar execucoes ativas e verificar seus resultados antes de aplicar `20261110110000_incoming_queue_lifecycle.sql`. A migration marca antigos `processing` sem token e erros legados para revisao, sem reenvia-los. Coordenar tambem as outras quatro migrations com compras, pontos e fila de saida, conforme o relatorio principal.
4. Confirmar grants/RLS via API com usuarios sinteticos. `anon` e `authenticated` nao podem chamar as tres RPCs nem escrever em `message_queue`; leitura staff continua dependente da policy existente. Confirmar que service role consegue inserir, reservar, finalizar e ler contadores.
5. Verificar a duracao real do worker no deploy. O codigo declara `maxDuration=60`; a reserva expira apos 10 minutos. Nao executar o mesmo handler em um ambiente que o deixe ativo alem dessa reserva sem rever o desenho. A Vercel encerra funcoes que ultrapassam sua duracao configurada. [Documentacao oficial](https://vercel.com/docs/functions/configuring-functions/duration).
6. Remover a pausa (ou definir `0`) e publicar a configuracao atualizada. Validar os modos `status` e `kick`, erros de persistencia e queda do worker em staging. So entao reativar os agendamentos de producao.

## Agendamento Independente

O cron unificado continua cuidando da fila de saida. Para recuperar entradas que ficaram pendentes apos falha do disparo do webhook, manter outro agendamento para a fila de entrada:

- Disparo: `GET https://SEU-DOMINIO/api/process-queue?mode=kick`, com o header de autenticacao. Comecar com um intervalo de um minuto em staging e medir capacidade/custo antes de adotar em producao.
- Monitor: `GET https://SEU-DOMINIO/api/process-queue?mode=status`, com o mesmo header, intervalo de 1-5 minutos e alertas de falha/recuperacao para uma pessoa responsavel. Ele permanece em 503 enquanto a pendencia exigir atencao.
- O disparo processa no maximo uma entrada. Um tick por minuto oferece no maximo 60 processamentos por hora desse agendamento, alem dos disparos dos webhooks; nao garante vazao suficiente para qualquer volume. Nao faz recursao ou fan-out ilimitado.
- O 202 do disparo nao substitui o monitor: a execucao em background pode falhar, nao iniciar ou exceder a duracao. O estado duravel e os contadores sao a evidencia operacional.
- O cron-job.org informa timeout padrao de 30 segundos; usar `mode=kick` evita esperar pela IA no pedido do agendador. Nao usar apenas o HTTP 200/202 do agendamento como prova de entrega. [FAQ oficial](https://cron-job.org/en/faq/).
- Planejar falhas durante manutencao e verificar configuracoes de desativacao automatica por falhas. Nao remover autenticacao ou alertas para ocultar erro. Estes jobs/alertas nao foram criados nesta entrega.

## Estados e Conciliacao

### Boas-vindas e check-in humano do Concierge

1. Publicar a aplicação com as migrations da fila de entrada e saída, do Semente e da jornada do paciente. As novas boas-vindas entram em `scheduled_messages` e saem pelo cron unificado. O status do portal diferencia fila, aceite, entrega e falha.
2. Configurar o URL público canônico e apontar o número de WhatsApp da clínica para o webhook assinado. Conferir o modelo `TWILIO_WELCOME_TEMPLATE_SID` e a aprovação de `TWILIO_SEMENTE_PREMIUM_INVITE_SID`. Confirmar um retorno real de entrega em homologação antes de ativar a campanha.
3. Configurar `CONCIERGE_STAFF_USER_ID` com o perfil da pessoa responsável. O cron cria um check-in por semana para cada Concierge elegível. A fila de atenção mostra responsável e prazo de sexta-feira às 17h no horário de São Paulo. A equipe registra a conclusão depois do contato.
4. Ativar o monitor somente leitura da fila de entrada com `mode=status`. Acompanhar também as entregas e falhas no Twilio. Para entradas antigas em processamento, confira SID, histórico e efeitos no cadastro no ambiente restrito. Registre a decisão de conciliação antes de liberar qualquer nova tentativa.

`pending` -> `processing` com token unico -> `completed` ou `error` com `review_required=true`.

- Apenas uma reserva pode finalizar sua propria mensagem. Um token errado, expirado, repetido ou removido pela recuperacao nao sobrescreve o estado.
- A fila prioriza textos sinalizados como urgentes e pedidos de saída entre os itens pendentes. Um processamento já iniciado para o mesmo número precisa encerrar ou expirar. A lista de pacientes aberta em primeiro plano atualiza a fila a cada 30 segundos.
- O recebimento continua registrado quando o disparo do worker falha por configuração. O monitor e o agendamento independente da fila de entrada são necessários para detectar e recuperar essas pendências.
- O retorno do Twilio atualiza somente a tentativa associada ao envio atual. Retornos atrasados de outro envio permanecem consultáveis no histórico do provedor.
- O claim usa uma transacao curta com lock global de selecao, lock da linha e verificacao de outro `processing` para o mesmo `whatsapp_number`. A IA roda fora da transacao. Essa serializacao usa o valor armazenado do remetente, nao resolve numeros legados equivalentes em formatos diferentes.
- Uma execucao de 10 minutos passa para erro/revisao na proxima chamada de processamento. A consulta `status` apenas detecta a expiracao; ela nao altera o banco. Novas mensagens podem seguir depois da quarentena, inclusive pedidos futuros de SAIR; uma revisao antiga nao bloqueia indefinidamente o remetente.
- `handler_failed` e `handler_exception` sao erros com possiveis efeitos parciais. Ate uma rejeicao de envio pode ocorrer depois de uma pontuacao gravada. Nenhum deles volta automaticamente a `pending`; retries de 429 da fila de saida nao se aplicam ao replay de todo este handler.
- `completed` significa que o handler informou sucesso e o worker persistiu esse resultado. Nao comprova entrega WhatsApp: essa evidencia continua dependendo de SID/callback. Na quinta leva, conversa, check-ins e gamificacao legada passaram a exigir aceite e historico confirmado, alem das escritas de contexto/pontos/peso correspondentes. Isso nao prova a exatidao clinica do texto de IA nem encerra a revisao dos demais caminhos.
- Erro de historico depois do aceite pode deixar o paciente com uma resposta recebida e a entrada em revisao. Erro de envio depois do commit pode deixar peso/pontos gravados sem confirmacao no WhatsApp. Conferir os efeitos duraveis antes de agir; nao repetir o check-in ou conceder pontos novamente como tentativa de corrigir o envio.
- Na sexta leva, o peso avulso da conversa e os alertas humanos tambem geram confirmacoes pelo servidor apos gravacao. Peso avulso nao concede pontos nem substitui check-in semanal. Um alerta registrado nao comprova leitura ou notificacao externa; a equipe precisa acompanhar `attention_requests`. Pedidos de lembrete nao geram agendamento automatico neste fluxo. Consultar o relatorio de 13/11 para formatos e limites.
- O resultado de uma execucao pode ter `processed=1` e HTTP 503 se ela tambem detectou outra mensagem interrompida. Revisoes antigas aparecem em `reviewRequired`, mas nao fazem todos os disparos seguintes falharem; o monitor separado mantem o alerta persistente.

Para revisar: identificar a linha e o SID em ambiente restrito, conferir historico de mensagens, reservas/callbacks, peso, pontos e alertas associados. Registrar responsavel, evidencia e decisao. Nao redefinir `status='pending'` em massa e nao considerar erro como prova de que nada aconteceu. Nenhum botao/API de replay ou resolucao de revisao foi liberado nesta etapa; qualquer conciliacao manual no banco precisa de procedimento auditado pela equipe. A UI de operacao e a ligacao de todos os efeitos ao ID da entrada continuam pendentes.

## Limites da Evidencia

Testes usam PGlite e mocks de Twilio/Supabase, sem pacientes reais. Validam transacoes e contratos, mas nao demonstram contencao entre conexoes reais, disponibilidade do provedor ou o comportamento do `waitUntil` no deploy. A fila nao e canal de urgencia com tempo de resposta garantido. A rotina operacional precisa acompanhar pendencias e disponibilidade humana.
