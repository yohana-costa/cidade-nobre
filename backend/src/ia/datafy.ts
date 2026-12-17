// Cliente da Datafy: espelho da Cloud API da Meta (mesmo corpo, mesma resposta, mesmo webhook).
// Muda so o endereco (cloud.datafyapi.com.br/v1), o token sk_live_ do canal e a assinatura do
// webhook (x-datafy-signature-256 sobre "timestamp.corpo"). Mesma receita do Billion.
// A API de gestao (/channels) usa o token de CONTA sk_acct_, que nunca sai do servidor.
import crypto from 'crypto';
import { config } from '../config/env';

const TIMEOUT_MS = 15000;
export const JANELA_ASSINATURA_S = 300;

export class DatafyErro extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function msgErro(status: number, corpo: Record<string, unknown>) {
  const meta = corpo.error && typeof corpo.error === 'object' ? (corpo.error as Record<string, unknown>).message : null;
  const m = typeof corpo.message === 'string' ? corpo.message : typeof meta === 'string' ? meta : '';
  if (status === 401) return 'Token recusado pela Datafy. Confira se colou o token certo.';
  if (status === 402 || status === 403) return 'Assinatura da Datafy inativa para este canal.';
  if (status === 404) return 'Canal não encontrado na Datafy. Confira o ID do canal.';
  return m || `A Datafy respondeu com erro ${status}.`;
}

async function chamar<T = Record<string, unknown>>(token: string, metodo: 'GET' | 'POST', caminho: string, corpo?: unknown): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${config.datafy.apiBase}${caminho}`, {
      method: metodo,
      headers: { Authorization: `Bearer ${token}`, ...(corpo ? { 'content-type': 'application/json' } : {}) },
      ...(corpo ? { body: JSON.stringify(corpo) } : {}),
      signal: ctrl.signal,
    });
    let raw: unknown = null;
    try { raw = await res.json(); } catch { /* corpo nao JSON */ }
    const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    if (!res.ok) throw new DatafyErro(res.status, msgErro(res.status, rec));
    return rec as T;
  } catch (e) {
    if (e instanceof DatafyErro) throw e;
    throw new DatafyErro(0, 'Não foi possível falar com a Datafy agora.');
  } finally {
    clearTimeout(timer);
  }
}

/* ============ WhatsApp (token do canal sk_live_) ============ */
export interface Linha { token: string; phoneNumberId: string }

export async function enviarTexto(l: Linha, para: string, texto: string): Promise<string | null> {
  const r = await chamar<{ messages?: { id?: string }[] }>(l.token, 'POST', `/v1/${encodeURIComponent(l.phoneNumberId)}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: para, type: 'text',
    text: { preview_url: /https?:\/\//.test(texto), body: texto.slice(0, 4096) },
  });
  return r.messages?.[0]?.id || null;
}

export async function enviarImagem(l: Linha, para: string, link: string, legenda?: string): Promise<string | null> {
  const r = await chamar<{ messages?: { id?: string }[] }>(l.token, 'POST', `/v1/${encodeURIComponent(l.phoneNumberId)}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: para, type: 'image',
    image: { link, ...(legenda ? { caption: legenda.slice(0, 1024) } : {}) },
  });
  return r.messages?.[0]?.id || null;
}

// template aprovado (fora da janela de 24h a Meta so entrega template)
export async function enviarTemplate(l: Linha, para: string, nome: string, parametros: string[] = [], idioma = 'pt_BR'): Promise<string | null> {
  const template: Record<string, unknown> = { name: nome, language: { code: idioma } };
  if (parametros.length) template.components = [{ type: 'body', parameters: parametros.map((t) => ({ type: 'text', text: String(t).replace(/\s+/g, ' ').trim().slice(0, 900) || '-' })) }];
  const r = await chamar<{ messages?: { id?: string }[] }>(l.token, 'POST', `/v1/${encodeURIComponent(l.phoneNumberId)}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: para, type: 'template', template,
  });
  return r.messages?.[0]?.id || null;
}

// POST/GET /{waba_id}/message_templates: a Datafy espelha a Meta com o token do canal (como no SMG Agendamentos)
export async function listarTemplates(l: Linha, wabaId: string) {
  const r = await chamar<{ data?: { name: string; status: string; language: string }[] }>(l.token, 'GET', `/v1/${encodeURIComponent(wabaId)}/message_templates?limit=100`);
  return r.data || [];
}
export async function criarTemplate(l: Linha, wabaId: string, corpo: Record<string, unknown>) {
  return chamar(l.token, 'POST', `/v1/${encodeURIComponent(wabaId)}/message_templates`, corpo);
}

// marca como lida e (opcional) mostra "digitando..." ate a resposta sair (some sozinho em 25s)
export async function marcarLida(l: Linha, wamid: string, digitando = false) {
  await chamar(l.token, 'POST', `/v1/${encodeURIComponent(l.phoneNumberId)}/messages`, {
    messaging_product: 'whatsapp', status: 'read', message_id: wamid, ...(digitando ? { typing_indicator: { type: 'text' } } : {}),
  });
}

// confere o token: dados publicos do numero (igual GET /{phone-number-id} da Graph)
export async function dadosDoNumero(l: Linha) {
  return chamar<{ display_phone_number?: string; verified_name?: string }>(l.token, 'GET', `/v1/${encodeURIComponent(l.phoneNumberId)}?fields=display_phone_number,verified_name`);
}

// audio do cliente: a midia sai pela propria Datafy com o token do canal
export async function baixarMidia(l: Linha, mediaId: string): Promise<{ dados: Buffer; tipo: string }> {
  const info = await chamar<{ url?: string; mime_type?: string }>(l.token, 'GET', `/v1/${encodeURIComponent(mediaId)}`);
  if (!info.url) throw new DatafyErro(0, 'Mídia sem endereço.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(info.url, { headers: { Authorization: `Bearer ${l.token}` }, signal: ctrl.signal });
    if (!res.ok) throw new DatafyErro(res.status, 'Não deu para baixar a mídia.');
    const dados = Buffer.from(await res.arrayBuffer());
    if (dados.length > 20 * 1024 * 1024) throw new DatafyErro(0, 'Mídia grande demais.');
    return { dados, tipo: info.mime_type || res.headers.get('content-type') || 'audio/ogg' };
  } finally {
    clearTimeout(timer);
  }
}

/* ============ gestao do canal (token de conta sk_acct_) ============ */
export interface CanalDatafy {
  id: string; nome: string; token: string | null; segredo: string | null; assinado: boolean; pausado: boolean;
  wabaId: string | null; phoneNumberId: string | null; telefone: string | null; nomeExibicao: string | null;
  webhooks: { id: string; url: string; events: string[]; enabled: boolean }[];
}
const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export async function consultarCanal(contaToken: string, canalId: string): Promise<CanalDatafy> {
  const r = await chamar(contaToken, 'GET', `/channels/whatsapp/${encodeURIComponent(canalId)}`);
  const whs = Array.isArray(r.webhooks) ? (r.webhooks as Record<string, unknown>[]) : [];
  return {
    id: s(r.id) || canalId, nome: s(r.name) || '', token: s(r.token), segredo: s(r.webhook_secret),
    assinado: r.subscribed === true, pausado: r.paused === true,
    wabaId: s(r.waba_id), phoneNumberId: s(r.phone_number_id), telefone: s(r.phone), nomeExibicao: s(r.display_name),
    webhooks: whs.map((w) => ({ id: s(w.id) || '', url: s(w.url) || '', events: Array.isArray(w.events) ? (w.events as string[]) : [], enabled: w.enabled !== false })),
  };
}

export async function criarWebhook(contaToken: string, canalId: string, url: string) {
  return chamar(contaToken, 'POST', `/channels/whatsapp/${encodeURIComponent(canalId)}/webhooks`, { url, events: ['messages', 'smb_message_echoes'], enabled: true });
}

/* ============ assinatura do webhook ============ */
// HMAC-SHA256 de "{x-datafy-timestamp}.{corpo cru}" com o whsec_; fora de 5 min e recusado.
export function assinaturaValida(corpo: Buffer, timestamp: string | undefined, assinatura: string | undefined, segredo: string, agoraS = Math.floor(Date.now() / 1000)) {
  if (!segredo || !timestamp || !assinatura || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(agoraS - Number(timestamp)) > JANELA_ASSINATURA_S) return false;
  if (!assinatura.startsWith('sha256=')) return false;
  const recebida = assinatura.slice(7).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(recebida)) return false;
  const esperada = crypto.createHmac('sha256', segredo).update(`${timestamp}.`).update(corpo).digest();
  return crypto.timingSafeEqual(esperada, Buffer.from(recebida, 'hex'));
}
