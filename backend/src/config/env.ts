import dotenv from 'dotenv';
dotenv.config();

const nodeEnv = process.env.NODE_ENV || 'development';
const jwtSecret = process.env.JWT_SECRET || '';

// Em producao o segredo do JWT e obrigatorio: sem ele qualquer um conseguiria forjar um token.
if (nodeEnv === 'production' && (!jwtSecret || jwtSecret.length < 24)) {
  throw new Error('JWT_SECRET ausente ou curto demais (minimo 24 caracteres) em producao.');
}

function lerCredenciaisWallet(v: string): { client_email: string; private_key: string } | null {
  if (!v.trim()) return null;
  try {
    const txt = v.trim().startsWith('{') ? v : Buffer.from(v, 'base64').toString('utf8');
    const j = JSON.parse(txt);
    return j.client_email && j.private_key ? { client_email: j.client_email, private_key: j.private_key } : null;
  } catch {
    console.warn('[google-wallet] GOOGLE_WALLET_CREDENTIALS invalido: o cartao fica desligado');
    return null;
  }
}

export const config = {
  // so usado no desenvolvimento local (na Vercel a API roda como funcao, sem listen)
  port: Number(process.env.PORT) || 3341,
  nodeEnv,
  jwtSecret: jwtSecret || 'cidade-nobre-dev-secret-troque-em-producao',
  // equipe fica logada por 7 dias; cliente por 30 (so le os proprios pontos e agendamentos)
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  jwtClienteExpiresIn: process.env.JWT_CLIENTE_EXPIRES_IN || '30d',
  // fuso do negocio: "hoje", "agora" e os horarios da agenda seguem este fuso
  timezone: process.env.TZ_NEGOCIO || 'America/Sao_Paulo',
  // Em producao o site e a API ficam no mesmo dominio (/api), entao CORS nao e necessario.
  // Preencha CORS_ORIGINS so se o front rodar em outro endereco.
  corsOrigins: (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  // Endereco publico do site (volta do pagamento, aviso do Mercado Pago e volta do OAuth).
  siteUrl: (process.env.SITE_URL || 'https://cidadenobre.147-93-145-137.sslip.io').replace(/\/+$/, ''),
  // Atendente de IA: chave e modelo da plataforma (a gestao pode trocar pelos da barbearia).
  openai: {
    apiKey: process.env.OPENAI_API_KEY || '',
    model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
    baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  },
  // WhatsApp pela Datafy (espelho da Cloud API da Meta). Os tokens ficam na gestao (banco);
  // DATAFY_ACCOUNT_TOKEN e so um reserva do servidor. A base muda so nos testes locais.
  datafy: {
    apiBase: (process.env.DATAFY_API_BASE || 'https://cloud.datafyapi.com.br').replace(/\/+$/, ''),
    accountToken: process.env.DATAFY_ACCOUNT_TOKEN || '',
  },
  // Cartao do Clube no Google Wallet. GOOGLE_WALLET_CREDENTIALS = JSON da conta de servico
  // (inteiro ou em base64). Sem as duas variaveis o botao nao aparece no site.
  googleWallet: {
    issuerId: (process.env.GOOGLE_WALLET_ISSUER_ID || '').trim(),
    credenciais: lerCredenciaisWallet(process.env.GOOGLE_WALLET_CREDENTIALS || ''),
  },
  // Mercado Pago: o app e da SMG (client_id/secret no .env); a barbearia conecta a conta
  // dela por OAuth e o dinheiro cai la. A SMG fica com a comissao (marketplace_fee).
  mercadoPago: {
    apiBaseUrl: (process.env.MERCADO_PAGO_API_BASE_URL || 'https://api.mercadopago.com').replace(/\/+$/, ''),
    clientId: process.env.MERCADO_PAGO_CLIENT_ID || '',
    clientSecret: process.env.MERCADO_PAGO_CLIENT_SECRET || '',
    redirectUri: process.env.MERCADO_PAGO_OAUTH_REDIRECT_URI || '',
    taxaPlataformaPct: Number(process.env.MERCADO_PAGO_TAXA_PLATAFORMA_PCT ?? 2),
    // tempo para pagar; depois disso o horario volta a ficar livre
    prazoPagamentoMin: Number(process.env.MERCADO_PAGO_PRAZO_MINUTOS || 30),
  },
};
