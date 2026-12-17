// Cartao do Clube Cidade Nobre no Google Wallet (cartao fidelidade, "loyalty").
// O cliente toca em "Salvar no Google Wallet" no Clube: o servidor cria/atualiza o cartao dele
// pela API e devolve o link de salvar (JWT assinado com a conta de servico).
// Depois, toda vez que os pontos mudam (atendimento concluido, indicacao, resgate) o cartao
// e atualizado sozinho no celular. Ganhou pontos = notificacao (o Google limita a 3 por dia).
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { config } from '../config/env';
import { falha } from '../lib/erros';
import { club } from '../lib/base';
import { obterConfiguracao } from './configuracao.service';

// as bases so mudam nos testes locais (Google simulado)
const API = (process.env.GOOGLE_WALLET_API_BASE || 'https://walletobjects.googleapis.com/walletobjects/v1').replace(/\/+$/, '');
const TOKEN_URL = process.env.GOOGLE_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const ESCOPO = 'https://www.googleapis.com/auth/wallet_object.issuer';
const CLASSE = 'clube-cidade-nobre';

export const walletLigado = () => !!(config.googleWallet.issuerId && config.googleWallet.credenciais);
const idClasse = () => `${config.googleWallet.issuerId}.${CLASSE}`;
const idCartao = (clienteId: string) => `${config.googleWallet.issuerId}.cliente-${clienteId}`;
const img = (arq: string, texto: string) => ({ sourceUri: { uri: `${config.siteUrl}/assets/wallet/${arq}` }, contentDescription: { defaultValue: { language: 'pt-BR', value: texto } } });

/* ============ token de acesso da conta de servico (vale 1 h, guardado em memoria) ============ */
let acesso: { token: string; expira: number } | null = null;
async function tokenAcesso() {
  if (acesso && acesso.expira > Date.now() + 60_000) return acesso.token;
  const cr = config.googleWallet.credenciais!;
  const agora = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign({ iss: cr.client_email, scope: ESCOPO, aud: 'https://oauth2.googleapis.com/token', iat: agora, exp: agora + 3600 }, cr.private_key, { algorithm: 'RS256' });
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(15000),
  });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!r.ok || !j.access_token) throw new Error(`token do Google recusado (${r.status}): ${j.error_description || ''}`);
  acesso = { token: j.access_token, expira: Date.now() + (j.expires_in || 3600) * 1000 };
  return acesso.token;
}

async function chamar(metodo: 'GET' | 'POST' | 'PATCH', caminho: string, corpo?: unknown) {
  const r = await fetch(`${API}${caminho}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${await tokenAcesso()}`, ...(corpo ? { 'content-type': 'application/json' } : {}) },
    ...(corpo ? { body: JSON.stringify(corpo) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: r.status, ok: r.ok, j };
}

/* ============ classe (o "modelo" do cartao, uma so para a barbearia) ============ */
function classe() {
  return {
    id: idClasse(),
    issuerName: 'Barbearia Cidade Nobre',
    programName: 'Clube Cidade Nobre',
    programLogo: img('logo.png', 'Cidade Nobre'),
    heroImage: img('hero.png', 'Barbearia Cidade Nobre'),
    hexBackgroundColor: '#0b0b0c',
    reviewStatus: 'UNDER_REVIEW',
    localizedRewardsTier: { defaultValue: { language: 'pt-BR', value: 'Membro Nobre' } },
    rewardsTier: 'Membro Nobre',
    homepageUri: { uri: config.siteUrl, description: 'Barbearia Cidade Nobre' },
  };
}

let classeOk = false;
async function garantirClasse() {
  if (classeOk) return;
  const g = await chamar('GET', `/loyaltyClass/${encodeURIComponent(idClasse())}`);
  if (g.status === 404) {
    const c = await chamar('POST', '/loyaltyClass', classe());
    if (!c.ok && c.status !== 409) throw new Error(`criar a classe falhou (${c.status}): ${JSON.stringify(c.j).slice(0, 300)}`);
  } else if (!g.ok) throw new Error(`ler a classe falhou (${g.status}): ${JSON.stringify(g.j).slice(0, 300)}`);
  classeOk = true;
}

/* ============ cartao do cliente ============ */
async function dadosCartao(clienteId: string) {
  const [c, soma, cfg] = await Promise.all([
    prisma.cliente.findUnique({ where: { id: clienteId }, select: { id: true, nome: true, codigo: true } }),
    prisma.movimentoPontos.aggregate({ where: { clienteId }, _sum: { pontos: true } }),
    obterConfiguracao(),
  ]);
  if (!c) return null;
  const cb = club(cfg, soma._sum.pontos || 0);
  const proximo = cb.eligible
    ? `Recompensa liberada: ${cfg.benefitTitle}. Resgate no Clube do site.`
    : `Faltam ${cb.left} pontos para ${cfg.benefitTitle}.`;
  return {
    saldo: cb.balance,
    objeto: {
      id: idCartao(c.id),
      classId: idClasse(),
      state: 'ACTIVE',
      accountId: c.codigo,
      accountName: c.nome,
      loyaltyPoints: { label: 'Pontos', balance: { int: cb.balance } },
      secondaryLoyaltyPoints: { label: 'Meta', balance: { int: cb.goal } },
      barcode: { type: 'QR_CODE', value: c.codigo, alternateText: c.codigo },
      textModulesData: [
        { id: 'proximo', header: cb.eligible ? 'Benefício liberado' : 'Próximo benefício', body: proximo },
        { id: 'como', header: 'Como ganhar', body: `A cada R$ 1 em serviços você ganha ${cfg.pointsPerReal} ponto${cfg.pointsPerReal === 1 ? '' : 's'}. Indicando um amigo, ganha ${cfg.referralBonus} pontos quando ele for atendido.` },
      ],
      linksModuleData: {
        uris: [
          { id: 'agendar', uri: `${config.siteUrl}/#agendar`, description: 'Agendar horário' },
          { id: 'clube', uri: `${config.siteUrl}/#clube`, description: 'Ver meu Clube' },
        ],
      },
    },
  };
}

// Gera o link de salvar. Cria a classe e o cartao (ou atualiza o cartao, se ja existir).
export async function linkSalvar(clienteId: string) {
  if (!walletLigado()) throw falha(503, 'O cartão no Google Wallet ainda não está disponível.');
  const d = await dadosCartao(clienteId);
  if (!d) throw falha(404, 'Cliente não encontrado.');
  try {
    await garantirClasse();
    const p = await chamar('PATCH', `/loyaltyObject/${encodeURIComponent(d.objeto.id)}`, d.objeto);
    if (p.status === 404) {
      const c = await chamar('POST', '/loyaltyObject', d.objeto);
      if (!c.ok && c.status !== 409) throw new Error(`criar o cartão falhou (${c.status}): ${JSON.stringify(c.j).slice(0, 300)}`);
    } else if (!p.ok) throw new Error(`atualizar o cartão falhou (${p.status}): ${JSON.stringify(p.j).slice(0, 300)}`);
  } catch (e) {
    console.error('[google-wallet]', e instanceof Error ? e.message : e);
    throw falha(502, 'Não deu para gerar seu cartão agora. Tente de novo em alguns minutos.');
  }
  await prisma.cliente.update({ where: { id: clienteId }, data: { walletGoogleEm: new Date() } });
  const cr = config.googleWallet.credenciais!;
  const token = jwt.sign(
    { iss: cr.client_email, aud: 'google', typ: 'savetowallet', origins: [new URL(config.siteUrl).host], payload: { loyaltyObjects: [{ id: d.objeto.id, classId: idClasse() }] } },
    cr.private_key,
    { algorithm: 'RS256' },
  );
  return { url: `https://pay.google.com/gp/v/save/${token}` };
}

// Pontos mudaram: atualiza o cartao de quem ja pediu o link. Ganhou pontos = notificacao.
// Nunca derruba quem chamou (atendimento concluido, resgate): erro so vai para o log.
export function atualizarCartoes(clienteIds: (string | null | undefined)[], notificar = true) {
  if (!walletLigado()) return;
  const ids = [...new Set(clienteIds.filter((x): x is string => !!x))];
  void (async () => {
    for (const id of ids) {
      try {
        const c = await prisma.cliente.findUnique({ where: { id }, select: { walletGoogleEm: true } });
        if (!c?.walletGoogleEm) continue;
        const d = await dadosCartao(id);
        if (!d) continue;
        const r = await chamar('PATCH', `/loyaltyObject/${encodeURIComponent(d.objeto.id)}`, { ...d.objeto, ...(notificar ? { notifyPreference: 'notifyOnUpdate' } : {}) });
        if (!r.ok && r.status !== 404) console.error(`[google-wallet] atualizar cartão ${id} falhou (${r.status}): ${JSON.stringify(r.j).slice(0, 300)}`);
      } catch (e) {
        console.error('[google-wallet] atualizar cartão falhou', e instanceof Error ? e.message : e);
      }
    }
  })();
}
