import express from 'express';
import cors from 'cors';
import { config } from './config/env';
import { logger } from './middleware/logger';
import { errorHandler } from './middleware/errorHandler';
import { uploadsDir } from './lib/storage';
import { authRoutes, usuariosRoutes } from './routes/auth.routes';
import publicoRoutes from './routes/publico.routes';
import contaRoutes from './routes/conta.routes';
import gestaoRoutes from './routes/gestao.routes';
import mercadoPagoRoutes from './routes/mercado-pago.routes';
import { receberWebhook } from './ia/whatsapp';

// App Express sem listen: usado pela funcao da Vercel (api/index.ts) e pelo server.ts local.
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Em producao site e API ficam no mesmo dominio; CORS so quando CORS_ORIGINS estiver definido.
if (config.corsOrigins.length) {
  app.use(cors({ origin: config.corsOrigins }));
}
// Webhook do WhatsApp (Datafy): precisa do corpo cru para conferir a assinatura, entao vem antes
// do express.json. Responde 200 na hora (a Datafy espera no maximo 20 s) e processa depois.
app.post('/api/whatsapp/datafy', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
  res.sendStatus(200);
  const corpo = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  receberWebhook(corpo, { timestamp: req.get('x-datafy-timestamp'), assinatura: req.get('x-datafy-signature-256') }).catch((e) => console.error('[whatsapp] webhook falhou', e));
});
app.get('/api/whatsapp/datafy', (_req, res) => res.sendStatus(200));
app.use(express.json({ limit: '100kb' }));
app.use(logger);

// Fotos enviadas pela gestao (servicos e profissionais). O nome do arquivo muda a cada envio.
app.use('/uploads', express.static(uploadsDir, { maxAge: '30d', immutable: true }));

app.use('/api/auth', authRoutes);
app.use('/api/usuarios', usuariosRoutes);
app.use('/api/publico', publicoRoutes);
app.use('/api/conta', contaRoutes);
app.use('/api/gestao', gestaoRoutes);
app.use('/api', mercadoPagoRoutes);

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Rota não encontrada.' });
});

app.use(errorHandler);

export default app;
