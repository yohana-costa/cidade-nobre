-- Atendente de IA: configuracao, conversas e mensagens
CREATE TABLE "agente_ia" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "ativo" BOOLEAN NOT NULL DEFAULT false,
    "nome" TEXT,
    "tom" TEXT,
    "promptPrincipal" TEXT,
    "informacoesNegocio" TEXT,
    "mensagemEscalonamento" TEXT,
    "numeroEscalonamento" TEXT,
    "tempoRetornoMin" INTEGER NOT NULL DEFAULT 15,
    "modelo" TEXT,
    "openaiApiKey" TEXT,
    "numerosTeste" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "atualizadoEm" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "agente_ia_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "conversas" (
    "id" TEXT NOT NULL,
    "telefone" TEXT NOT NULL,
    "canal" TEXT NOT NULL DEFAULT 'whatsapp',
    "clienteId" TEXT,
    "nomeContato" TEXT,
    "pausadaAte" TIMESTAMP(3),
    "escalonada" BOOLEAN NOT NULL DEFAULT false,
    "motivoEscalonamento" TEXT,
    "ultimaMensagemEm" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "criadoEm" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "conversas_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "mensagens_conversa" (
    "id" TEXT NOT NULL,
    "conversaId" TEXT NOT NULL,
    "autor" TEXT NOT NULL,
    "texto" TEXT NOT NULL,
    "ferramentas" JSONB,
    "criadoEm" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "mensagens_conversa_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "conversas_telefone_canal_key" ON "conversas"("telefone", "canal");
CREATE INDEX "conversas_ultimaMensagemEm_idx" ON "conversas"("ultimaMensagemEm");
CREATE INDEX "mensagens_conversa_conversaId_criadoEm_idx" ON "mensagens_conversa"("conversaId", "criadoEm");

ALTER TABLE "conversas" ADD CONSTRAINT "conversas_clienteId_fkey" FOREIGN KEY ("clienteId") REFERENCES "clientes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "mensagens_conversa" ADD CONSTRAINT "mensagens_conversa_conversaId_fkey" FOREIGN KEY ("conversaId") REFERENCES "conversas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
