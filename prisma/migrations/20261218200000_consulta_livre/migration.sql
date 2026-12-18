-- Consulta livre do assistente do dono (pedido do Iury, 18/12/2026): leitura de TODAS as tabelas
-- de hoje (tabela nova precisa rodar este bloco de novo); so ficam de fora senha, token e chave. Escrita continua
-- impossivel (papel sem INSERT/UPDATE/DELETE e transacao READ ONLY).
DO $$
DECLARE
  t record;
  cols text;
BEGIN
  FOR t IN SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations' LOOP
    SELECT string_agg(format('%I', column_name), ', ') INTO cols
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = t.table_name
       AND column_name !~* '(senha|token|apikey|api_key|secret|segredo|publickey|codigoacesso)';
    EXECUTE format('REVOKE SELECT ON %I FROM assistente_leitura', t.table_name);
    EXECUTE format('GRANT SELECT (%s) ON %I TO assistente_leitura', cols, t.table_name);
  END LOOP;
END $$;

-- mensagens so do WhatsApp de cliente (sem o assistente do dono e sem os testes do painel), para a IA nao
-- confundir teste com conversa real
CREATE OR REPLACE VIEW mensagens_whatsapp AS
  SELECT m.id, m."conversaId", c.telefone, c."nomeContato", c."clienteId", m.autor, m.texto, m."criadoEm"
    FROM mensagens_conversa m JOIN conversas c ON c.id = m."conversaId"
   WHERE c.canal = 'whatsapp';
GRANT SELECT ON mensagens_whatsapp TO assistente_leitura;
