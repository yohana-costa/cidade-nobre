// WhatsApp da barbearia pela Datafy: recebe o webhook, grava cada mensagem (uma vez por wamid),
// junta mensagens seguidas do cliente, chama o atendente e manda as respostas em baloes.
// Licoes do SMG Agendamentos: espera curta para juntar, "digitando..." e pausa entre baloes.
// Mensagem enviada pelo celular da barbearia (eco) = equipe assumiu: a IA fica em silencio.
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { config } from '../config/env';
import { fmtPhone } from '../lib/base';
import * as datafy from './datafy';
import { linhaAgente, numeroLiberado, receberMensagem, telefoneLocal } from './atendente';
import { ehDono, responderDono } from './assistente';

const ESPERA_MS = Number(process.env.WHATSAPP_ESPERA_MS || 6000);
// dono: responde na hora (pedido do Joao/SMG, 17/12/2026); so junta mensagens mandadas no mesmo segundo
const ESPERA_DONO_MS = Number(process.env.WHATSAPP_ESPERA_DONO_MS || 800);
const PAUSA_BALOES_MS = Number(process.env.WHATSAPP_PAUSA_BALOES_MS || 1200);

export const urlWebhook = () => `${config.siteUrl}/api/whatsapp/datafy`;

export async function linhaDatafy(): Promise<datafy.Linha | null> {
  const a = await linhaAgente();
  return a.datafyToken && a.datafyPhoneNumberId ? { token: a.datafyToken, phoneNumberId: a.datafyPhoneNumberId } : null;
}

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ============ entrada do webhook ============ */
export async function receberWebhook(corpo: Buffer, h: { timestamp?: string; assinatura?: string }) {
  const a = await linhaAgente();
  if (!a.datafySegredo) { console.warn('[whatsapp] evento ignorado: falta o segredo do webhook (whsec_) na gestão'); return; }
  if (!datafy.assinaturaValida(corpo, h.timestamp, h.assinatura, a.datafySegredo)) { console.warn('[whatsapp] evento com assinatura inválida descartado'); return; }
  let payload: Obj;
  try { payload = JSON.parse(corpo.toString('utf8')); } catch { return; }
  for (const entry of Array.isArray(payload.entry) ? payload.entry : []) {
    for (const ch of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v: Obj = ch?.value || {};
      const pnid = v.metadata?.phone_number_id;
      if (a.datafyPhoneNumberId && pnid && String(pnid) !== a.datafyPhoneNumberId) continue;
      if (ch.field === 'messages') {
        const nomes = new Map<string, string>((Array.isArray(v.contacts) ? v.contacts : []).map((c: Obj) => [String(c.wa_id), c.profile?.name]));
        for (const m of Array.isArray(v.messages) ? v.messages : []) {
          await entrada(m, nomes.get(String(m.from)) || null).catch((e) => console.error('[whatsapp] falha na mensagem recebida', e));
        }
      } else if (ch.field === 'smb_message_echoes') {
        for (const e of Array.isArray(v.message_echoes) ? v.message_echoes : []) {
          await eco(e).catch((err) => console.error('[whatsapp] falha no eco', err));
        }
      }
    }
  }
}

/* ============ texto de cada tipo de mensagem ============ */
async function textoDa(m: Obj): Promise<string | null> {
  switch (m.type) {
    case 'text': return m.text?.body || null;
    case 'button': return m.button?.text || null;
    case 'interactive': return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || null;
    case 'audio': return transcrever(m.audio?.id);
    case 'image': return m.image?.caption ? `[foto] ${m.image.caption}` : '[O cliente mandou uma foto]';
    case 'video': return m.video?.caption ? `[vídeo] ${m.video.caption}` : '[O cliente mandou um vídeo]';
    case 'document': return `[O cliente mandou um arquivo${m.document?.filename ? `: ${m.document.filename}` : ''}]`;
    case 'sticker': return '[O cliente mandou uma figurinha]';
    case 'location': return '[O cliente mandou uma localização]';
    case 'contacts': return '[O cliente mandou um contato]';
    case 'reaction': return null; // reacao nao pede resposta
    default: return m.type ? `[Mensagem do tipo ${m.type}]` : null;
  }
}

// audio -> texto (gpt-4o-mini-transcribe, como no MinhaGrana). Falhou: a IA pede para escrever.
async function transcrever(mediaId?: string): Promise<string> {
  const falhou = '[O cliente mandou um áudio que não deu para ouvir. Peça com gentileza para escrever.]';
  const l = await linhaDatafy();
  const a = await linhaAgente();
  const chave = a.openaiApiKey || config.openai.apiKey;
  if (!mediaId || !l || !chave) return falhou;
  try {
    const { dados, tipo } = await datafy.baixarMidia(l, mediaId);
    const form = new FormData();
    form.append('file', new Blob([dados], { type: tipo }), tipo.includes('mpeg') ? 'audio.mp3' : 'audio.ogg');
    form.append('model', 'gpt-4o-mini-transcribe');
    form.append('language', 'pt');
    const res = await fetch(`${config.openai.baseUrl}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${chave}` }, body: form });
    if (!res.ok) throw new Error(`transcricao HTTP ${res.status}`);
    const j = (await res.json()) as { text?: string };
    return j.text?.trim() ? `[áudio] ${j.text.trim()}` : falhou;
  } catch (e) {
    console.error('[whatsapp] audio sem transcricao', e);
    return falhou;
  }
}

/* ============ mensagem do cliente ============ */
async function conversaDe(telefone: string, nomeContato: string | null) {
  return prisma.conversa.upsert({
    where: { telefone_canal: { telefone, canal: 'whatsapp' } },
    create: { telefone, canal: 'whatsapp', nomeContato },
    update: { ultimaMensagemEm: new Date(), ...(nomeContato ? { nomeContato } : {}) },
  });
}

// grava uma vez por wamid (a Datafy reentrega); false = ja tinha
async function gravar(conversaId: string, autor: 'CLIENTE' | 'HUMANO', texto: string, wamid: string | null) {
  try {
    await prisma.mensagemConversa.create({ data: { conversaId, autor, texto, externalId: wamid } });
    return true;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return false;
    throw e;
  }
}

const pendentes = new Map<string, { timer: NodeJS.Timeout; wamid: string; para: string; nome: string | null }>();

async function entrada(m: Obj, nome: string | null) {
  const para = String(m.from || '').replace(/\D/g, '');
  const telefone = telefoneLocal(para);
  if (!/^\d{10,11}$/.test(telefone)) return; // so numeros do Brasil
  const wamid = m.id ? String(m.id) : null;
  if (wamid && (await prisma.mensagemConversa.count({ where: { externalId: wamid } }))) return;
  const texto = await textoDa(m);
  if (!texto) return;
  if (await entradaDono(telefone, para, texto, wamid)) return;
  const conversa = await conversaDe(telefone, nome);
  if (!(await gravar(conversa.id, 'CLIENTE', texto.slice(0, 2000), wamid))) return;
  // resposta do pos-venda (nota de 1 a 5 ou comentario): grava e agradece, sem passar pela IA
  const { capturarResposta } = await import('./pos-venda');
  if (await capturarResposta(telefone, para, conversa.id, texto).catch((e) => { console.error('[pos-venda] resposta', e); return false; })) return;

  const a = await linhaAgente();
  if (!a.ativo || !numeroLiberado(a, telefone)) return; // fica gravada para a equipe ver em Conversas
  // junta mensagens seguidas: responde ESPERA_MS depois da ultima
  const antes = pendentes.get(telefone);
  if (antes) clearTimeout(antes.timer);
  const timer = setTimeout(() => {
    pendentes.delete(telefone);
    responder(telefone, para, wamid, nome).catch((e) => console.error('[whatsapp] falha ao responder', e));
  }, ESPERA_MS);
  pendentes.set(telefone, { timer, wamid: wamid || '', para, nome });
}

/* ============ assistente pessoal do dono ============ */
// Numero do dono fala com o assistente (conversa canal 'assistente'). "modo cliente" deixa o dono
// testar o atendente como se fosse cliente; "modo dono" volta.
async function entradaDono(telefone: string, para: string, texto: string, wamid: string | null) {
  const a = await linhaAgente();
  if (!ehDono(a.numerosDono || [], telefone)) return false;
  const c = await prisma.conversa.upsert({ where: { telefone_canal: { telefone, canal: 'assistente' } }, create: { telefone, canal: 'assistente' }, update: {} });
  const comando = texto.trim().toLowerCase().replace(/[.!]+$/, '');
  const l = await linhaDatafy();
  if (comando === 'modo cliente' || comando === 'modo dono') {
    const cliente = comando === 'modo cliente';
    await prisma.conversa.update({ where: { id: c.id }, data: { modoCliente: cliente } });
    if (l) await datafy.enviarTexto(l, para, cliente ? 'Modo cliente ligado: agora quem te responde é o atendente, como se você fosse um cliente. Mande "modo dono" para voltar a falar comigo.' : 'Pronto, voltei. Pode perguntar da agenda, do faturamento, dos clientes...').catch((e) => console.error('[assistente] envio falhou', e));
    return true;
  }
  if (c.modoCliente) return false;
  if (!(await gravar(c.id, 'CLIENTE', texto.slice(0, 2000), wamid))) return true;
  // botao do template do relatorio das 10h: manda o relatorio guardado, sem passar pela IA
  if (/^ver relat[oó]rio$/.test(comando)) {
    const { verRelatorio } = await import('./relatorio-automatico');
    if (await verRelatorio(c.id, para).catch((e) => { console.error('[relatorio] reenvio falhou', e); return false; })) return true;
  }
  await prisma.conversa.update({ where: { id: c.id }, data: { ultimaMensagemEm: new Date() } });
  const chave = `dono:${telefone}`;
  const antes = pendentes.get(chave);
  if (antes) clearTimeout(antes.timer);
  const timer = setTimeout(() => {
    pendentes.delete(chave);
    (async () => {
      if (!l) return;
      if (wamid) await datafy.marcarLida(l, wamid, true).catch(() => undefined);
      const r = await responderDono(c.id).catch(async (e) => {
        console.error('[assistente] falhou', e);
        return { respostas: ['Não consegui consultar agora. Tenta de novo em instantes.'] };
      });
      for (const [i, t] of r.respostas.entries()) {
        if (i > 0) await dormir(PAUSA_BALOES_MS);
        await datafy.enviarTexto(l, para, t);
      }
    })().catch((e) => console.error('[assistente] envio falhou', e));
  }, ESPERA_DONO_MS);
  pendentes.set(chave, { timer, wamid: wamid || '', para, nome: null });
  return true;
}

/** Depois de reiniciar (deploy no meio da espera de juntar mensagens), responde quem ficou sem resposta
 *  nos ultimos 10 minutos: a fila `pendentes` fica so na memoria (Joao/SMG ficou sem resposta em 17/12). */
export async function retomarPendentes() {
  const a = await linhaAgente();
  if (!a.ativo) return;
  const desde = new Date(Date.now() - 10 * 60 * 1000);
  const convs = await prisma.conversa.findMany({ where: { canal: 'whatsapp', ultimaMensagemEm: { gt: desde } }, select: { id: true, telefone: true, nomeContato: true, pausadaAte: true } });
  for (const c of convs) {
    const ultima = await prisma.mensagemConversa.findFirst({ where: { conversaId: c.id }, orderBy: { criadoEm: 'desc' }, select: { autor: true, externalId: true, criadoEm: true } });
    if (!ultima || ultima.autor !== 'CLIENTE' || ultima.criadoEm < desde) continue;
    if (!numeroLiberado(a, c.telefone) || (c.pausadaAte && c.pausadaAte > new Date())) continue;
    console.log('[whatsapp] retomando conversa sem resposta', c.telefone);
    await responder(c.telefone, `55${c.telefone}`, ultima.externalId, c.nomeContato).catch((e) => console.error('[whatsapp] retomada falhou', e));
  }
}

async function responder(telefone: string, para: string, wamid: string | null, nome: string | null) {
  const l = await linhaDatafy();
  if (!l) return;
  // "digitando..." so quando a IA vai mesmo responder (equipe atendendo = so marca como lida)
  const c = await prisma.conversa.findUnique({ where: { telefone_canal: { telefone, canal: 'whatsapp' } }, select: { pausadaAte: true } });
  const pausada = !!(c?.pausadaAte && c.pausadaAte > new Date());
  if (wamid) await datafy.marcarLida(l, wamid, !pausada).catch(() => undefined);
  if (pausada) return;
  const r = await receberMensagem({ telefone, texto: '(mensagens do WhatsApp)', canal: 'whatsapp', nomeContato: nome, jaSalva: true });
  const envios = [
    ...r.respostas.map((t) => () => datafy.enviarTexto(l, para, t)),
    ...(r.anexos || []).map((x) => () => (x.tipo === 'imagem'
      // sem a imagem o copia e cola ainda resolve: falha aqui nao interrompe o resto
      ? datafy.enviarImagem(l, para, x.url, x.legenda).catch((e) => { console.error('[whatsapp] QR Code do Pix nao foi', e instanceof Error ? e.message : e); return null; })
      : datafy.enviarTexto(l, para, x.texto))),
  ];
  for (const [i, enviar] of envios.entries()) {
    if (i > 0) await dormir(PAUSA_BALOES_MS);
    try {
      await enviar();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[whatsapp] envio falhou', msg);
      await prisma.mensagemConversa.create({ data: { conversaId: r.conversaId, autor: 'SISTEMA', texto: `A resposta não foi entregue no WhatsApp: ${msg}` } });
      break;
    }
  }
  if (r.escalonada && !r.pausada && r.respostas.length) await avisarEquipe(r.conversaId).catch((e) => console.error('[whatsapp] aviso para a equipe falhou', e));
}

// IA chamou a equipe: avisa o WhatsApp da equipe. A Meta so entrega texto livre se esse numero
// falou com o WhatsApp da barbearia nas ultimas 24h (janela de atendimento).
async function avisarEquipe(conversaId: string) {
  const a = await linhaAgente();
  const l = await linhaDatafy();
  if (!l || !a.numeroEscalonamento) return;
  const c = await prisma.conversa.findUnique({ where: { id: conversaId }, include: { cliente: { select: { nome: true } } } });
  if (!c) return;
  const nome = c.cliente?.nome || c.nomeContato || 'Cliente';
  const texto = [
    '*Atendente IA chamou a equipe*',
    `Cliente: ${nome} (${fmtPhone(c.telefone)})`,
    c.motivoEscalonamento ? `Motivo: ${c.motivoEscalonamento}` : '',
    `Responda pelo WhatsApp da barbearia. A IA fica em silêncio nessa conversa por ${a.tempoRetornoMin} min.`,
  ].filter(Boolean).join('\n');
  const num = a.numeroEscalonamento.replace(/\D/g, '');
  await datafy.enviarTexto(l, num.length <= 11 ? `55${num}` : num, texto);
}

/* ============ eco: alguem da barbearia respondeu pelo celular ============ */
async function eco(e: Obj) {
  const telefone = telefoneLocal(String(e.to || ''));
  if (!/^\d{10,11}$/.test(telefone)) return;
  const texto = e.type === 'text' ? e.text?.body : `[${e.type || 'mensagem'} enviada pelo celular]`;
  if (!texto) return;
  const conversa = await conversaDe(telefone, null);
  if (!(await gravar(conversa.id, 'HUMANO', String(texto).slice(0, 2000), e.id ? String(e.id) : null))) return;
  const a = await linhaAgente();
  // a equipe esta falando com o cliente: a IA para pelo tempo configurado (e nao responde o que ja estava na fila)
  const p = pendentes.get(telefone);
  if (p) { clearTimeout(p.timer); pendentes.delete(telefone); }
  await prisma.conversa.update({ where: { id: conversa.id }, data: { pausadaAte: new Date(Date.now() + Math.max(1, a.tempoRetornoMin) * 60000) } });
}
