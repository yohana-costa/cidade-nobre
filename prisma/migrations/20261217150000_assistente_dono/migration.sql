ALTER TABLE "agente_ia" ADD COLUMN "numerosDono" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "conversas" ADD COLUMN "modoCliente" BOOLEAN NOT NULL DEFAULT false;
