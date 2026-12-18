ALTER TABLE "agendamentos" ADD COLUMN "posVendaStatus" TEXT, ADD COLUMN "posVendaEm" TIMESTAMP(3), ADD COLUMN "posVendaNota" INTEGER, ADD COLUMN "posVendaComentario" TEXT, ADD COLUMN "posVendaRespostaEm" TIMESTAMP(3);
ALTER TABLE "agente_ia" ADD COLUMN "posVendaAtivo" BOOLEAN NOT NULL DEFAULT true, ADD COLUMN "posVendaMinutos" INTEGER NOT NULL DEFAULT 30, ADD COLUMN "posVendaMensagem" TEXT;
CREATE INDEX "agendamentos_posVendaEm_idx" ON "agendamentos"("posVendaEm");
