-- Papel so de leitura para a ferramenta consultar_dados do assistente do dono (pedido do Joao/SMG,
-- 17/12/2026). A API entra nele com SET LOCAL ROLE dentro de uma transacao READ ONLY. Sem acesso a
-- usuarios, agente_ia (chaves) e configuracoes (tokens do Mercado Pago); em clientes, sem senha e
-- codigo de acesso. Tabela nova nao entra sozinha.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'assistente_leitura') THEN
    CREATE ROLE assistente_leitura NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO assistente_leitura;
GRANT SELECT ON agendamentos, agendamento_servicos, servicos, profissionais, categorias, produtos,
  movimentos_estoque, pedidos_bar, cardapio_itens, movimentos_pontos, indicacoes, vouchers
  TO assistente_leitura;
GRANT SELECT ("id", "nome", "telefone", "email", "codigo", "walletGoogleEm", "criadoEm", "atualizadoEm") ON clientes TO assistente_leitura;
GRANT SELECT ("id", "telefone", "canal", "clienteId", "nomeContato", "escalonada", "motivoEscalonamento", "ultimaMensagemEm", "criadoEm") ON conversas TO assistente_leitura;
GRANT SELECT ("horaAbertura", "horaFechamento", "diasFechados", "horarios", "diasSemRetorno", "pontosPorReal", "bonusIndicacao", "resgatePontos", "resgateValorCentavos", "cobrarOnline") ON configuracoes TO assistente_leitura;

-- o usuario da API precisa poder assumir o papel
DO $$
BEGIN
  EXECUTE format('GRANT assistente_leitura TO %I', current_user);
END $$;
