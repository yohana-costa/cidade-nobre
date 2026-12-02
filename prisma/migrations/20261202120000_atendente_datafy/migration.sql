-- WhatsApp do atendente pela Datafy
ALTER TABLE "agente_ia" ADD COLUMN "datafyContaToken" TEXT,
ADD COLUMN "datafyCanalId" TEXT,
ADD COLUMN "datafyToken" TEXT,
ADD COLUMN "datafySegredo" TEXT,
ADD COLUMN "datafyPhoneNumberId" TEXT,
ADD COLUMN "datafyWabaId" TEXT,
ADD COLUMN "datafyTelefone" TEXT,
ADD COLUMN "datafyNome" TEXT,
ADD COLUMN "datafyAssinadoEm" TIMESTAMP(3),
ADD COLUMN "datafyWebhookEm" TIMESTAMP(3),
ADD COLUMN "datafyConectadoEm" TIMESTAMP(3),
ADD COLUMN "responderTodos" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "mensagens_conversa" ADD COLUMN "externalId" TEXT;
CREATE UNIQUE INDEX "mensagens_conversa_externalId_key" ON "mensagens_conversa"("externalId");
