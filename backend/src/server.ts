import app from './app';
import { config } from './config/env';
import { conciliar } from './services/pagamentos.service';
import { iniciarRelatorioAutomatico } from './ia/relatorio-automatico';
import { retomarPendentes } from './ia/whatsapp';
import { iniciarPosVenda } from './ia/pos-venda';

// Servidor da API (desenvolvimento local e VPS/Docker). Na Vercel quem atende e api/index.ts (sem listen).
app.listen(config.port, () => {
  console.log(`Cidade Nobre: API rodando na porta ${config.port} (${config.nodeEnv})`);
  console.log(`   Health: http://localhost:${config.port}/api/health`);
});

// Pagamentos do site: confere os pendentes e libera os horarios vencidos a cada 2 minutos.
setTimeout(conciliar, 15 * 1000);
setInterval(conciliar, 2 * 60 * 1000);

// Assistente pessoal do dono: relatorio automatico das 10h (Brasilia) no WhatsApp.
iniciarRelatorioAutomatico();

// Pos-venda: "o que achou?" com nota de 1 a 5 alguns minutos depois de o atendimento ser concluido.
iniciarPosVenda();

// WhatsApp: quem mandou mensagem enquanto a API reiniciava recebe a resposta agora.
setTimeout(() => retomarPendentes().catch((e) => console.error('[whatsapp] retomada', e)), 8 * 1000);
