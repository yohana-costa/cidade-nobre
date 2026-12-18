// Gestao do atendente de IA: configuracao, chat de teste e conversas.
import { MENSAGEM_PADRAO, metricas } from '../ia/pos-venda';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { config } from '../config/env';
import { falha } from '../lib/erros';
import { carimbo } from '../lib/datas';
import { configEfetiva, ENDERECO_PADRAO, linhaAgente, receberMensagem, telefoneLocal } from '../ia/atendente';
import { responderDono } from '../ia/assistente';
import { PADROES, PROMPT_MASTER } from '../ia/padroes';
import * as datafy from '../ia/datafy';
import { urlWebhook } from '../ia/whatsapp';

const MODELOS = ['gpt-4.1-mini', 'gpt-4.1', 'gpt-4o-mini', 'gpt-4o', 'gpt-5-mini', 'gpt-5'];

export async function obter() {
  const a = await linhaAgente();
  return {
    ativo: a.ativo,
    nome: a.nome || '',
    tom: a.tom || '',
    promptPrincipal: a.promptPrincipal || '',
    informacoesNegocio: a.informacoesNegocio || '',
    mensagemEscalonamento: a.mensagemEscalonamento || '',
    numeroEscalonamento: a.numeroEscalonamento || '',
    tempoRetornoMin: a.tempoRetornoMin,
    modelo: a.modelo || '',
    numerosTeste: a.numerosTeste,
    numerosDono: a.numerosDono,
    posVenda: { ativo: a.posVendaAtivo, minutos: a.posVendaMinutos, mensagem: a.posVendaMensagem || '', padrao: MENSAGEM_PADRAO, metricas: await metricas(30) },
    responderTodos: a.responderTodos,
    // a chave nunca volta para o front
    chaveConfigurada: !!a.openaiApiKey,
    chavePlataforma: !!config.openai.apiKey,
    modelos: MODELOS,
    padroes: { ...PADROES, informacoesNegocio: ENDERECO_PADRAO, promptPrincipal: PROMPT_MASTER, modelo: config.openai.model },
    whatsappConectado: !!(a.datafyToken && a.datafyPhoneNumberId && a.datafySegredo),
    // WhatsApp pela Datafy: tokens nunca voltam, so se estao cadastrados
    whatsapp: {
      canalId: a.datafyCanalId || '',
      phoneNumberId: a.datafyPhoneNumberId || '',
      telefone: a.datafyTelefone || '',
      nome: a.datafyNome || '',
      tokenConfigurado: !!a.datafyToken,
      segredoConfigurado: !!a.datafySegredo,
      contaTokenConfigurado: !!a.datafyContaToken,
      contaTokenPlataforma: !!config.datafy.accountToken,
      webhookUrl: urlWebhook(),
      webhookEm: a.datafyWebhookEm ? carimbo(a.datafyWebhookEm) : null,
      conectadoEm: a.datafyConectadoEm ? carimbo(a.datafyConectadoEm) : null,
    },
  };
}

const txt = (max: number) => z.string().trim().max(max).optional();
const salvarSchema = z.object({
  ativo: z.boolean().optional(),
  nome: txt(40),
  tom: txt(300),
  promptPrincipal: txt(20000),
  informacoesNegocio: txt(6000),
  mensagemEscalonamento: txt(500),
  numeroEscalonamento: z.string().optional().transform((v) => (v === undefined ? undefined : v.replace(/\D/g, ''))).refine((v) => !v || (v.length >= 10 && v.length <= 13), 'Número da equipe: DDD + número.'),
  tempoRetornoMin: z.number().int().min(1).max(1440).optional(),
  modelo: txt(60),
  openaiApiKey: z.string().trim().max(300).optional(),
  removerChave: z.boolean().optional(),
  numerosTeste: z.array(z.string()).max(30).optional(),
  numerosDono: z.array(z.string()).max(10).optional(),
  posVendaAtivo: z.boolean().optional(),
  posVendaMinutos: z.number().int().min(5, 'Pós-venda: de 5 a 240 minutos.').max(240, 'Pós-venda: de 5 a 240 minutos.').optional(),
  posVendaMensagem: txt(700),
  responderTodos: z.boolean().optional(),
  datafyCanalId: z.string().trim().max(80).optional(),
  datafyPhoneNumberId: z.string().trim().max(40).optional().refine((v) => !v || /^\d{5,30}$/.test(v), 'Phone Number ID: só números.'),
  datafyToken: z.string().trim().max(300).optional(),
  datafySegredo: z.string().trim().max(300).optional(),
  datafyContaToken: z.string().trim().max(300).optional(),
  removerDatafy: z.boolean().optional(),
});

export async function salvar(body: unknown) {
  const d = salvarSchema.parse(body);
  await linhaAgente();
  const vazio = (v: string | undefined) => (v === undefined ? undefined : v || null);
  if (d.openaiApiKey && !/^sk-/.test(d.openaiApiKey)) throw falha(400, 'A chave da OpenAI começa com "sk-". Confira e cole de novo.');
  if (d.datafyToken && !/^sk_live_/.test(d.datafyToken)) throw falha(400, 'O token do canal da Datafy começa com "sk_live_". Confira e cole de novo.');
  if (d.datafySegredo && !/^whsec_/.test(d.datafySegredo)) throw falha(400, 'O segredo do webhook começa com "whsec_". Ele fica na aba Webhooks do número na Datafy.');
  if (d.datafyContaToken && !/^sk_acct_/.test(d.datafyContaToken)) throw falha(400, 'O token da conta da Datafy começa com "sk_acct_" (Minha conta > Parceiros).');
  await prisma.agenteIA.update({
    where: { id: 1 },
    data: {
      ativo: d.ativo,
      nome: vazio(d.nome),
      tom: vazio(d.tom),
      // igual ao padrao = vazio (assim melhorias no padrao chegam sozinhas)
      promptPrincipal: d.promptPrincipal === undefined ? undefined : d.promptPrincipal && d.promptPrincipal !== PROMPT_MASTER ? d.promptPrincipal : null,
      informacoesNegocio: vazio(d.informacoesNegocio),
      mensagemEscalonamento: vazio(d.mensagemEscalonamento),
      numeroEscalonamento: vazio(d.numeroEscalonamento),
      tempoRetornoMin: d.tempoRetornoMin,
      modelo: vazio(d.modelo),
      numerosTeste: d.numerosTeste?.map((n) => telefoneLocal(n)).filter((n) => n.length >= 10),
      numerosDono: d.numerosDono?.map((n) => telefoneLocal(n)).filter((n) => n.length >= 10),
      posVendaAtivo: d.posVendaAtivo,
      posVendaMinutos: d.posVendaMinutos,
      posVendaMensagem: d.posVendaMensagem === undefined ? undefined : d.posVendaMensagem && d.posVendaMensagem !== MENSAGEM_PADRAO ? d.posVendaMensagem : null,
      ...(d.removerChave ? { openaiApiKey: null } : d.openaiApiKey ? { openaiApiKey: d.openaiApiKey } : {}),
      responderTodos: d.responderTodos,
      datafyCanalId: vazio(d.datafyCanalId),
      datafyPhoneNumberId: vazio(d.datafyPhoneNumberId),
      ...(d.removerDatafy
        ? { datafyToken: null, datafySegredo: null, datafyContaToken: null, datafyConectadoEm: null, datafyWebhookEm: null }
        : {
            ...(d.datafyToken ? { datafyToken: d.datafyToken, datafyConectadoEm: null } : {}),
            ...(d.datafySegredo ? { datafySegredo: d.datafySegredo } : {}),
            ...(d.datafyContaToken ? { datafyContaToken: d.datafyContaToken } : {}),
          }),
    },
  });
  return obter();
}

/*
 * Conectar o WhatsApp (Datafy). Com o token da CONTA (sk_acct_) faz tudo sozinho: busca o token
 * do canal, o segredo do webhook e o numero, e cadastra o webhook desta barbearia. So com o token
 * do canal (sk_live_) confere o numero; o webhook e o segredo vem da aba Webhooks da Datafy.
 */
export async function conectarWhatsapp() {
  let a = await linhaAgente();
  const conta = a.datafyContaToken || config.datafy.accountToken;
  const passos: string[] = [];
  try {
    if (conta && a.datafyCanalId) {
      const c = await datafy.consultarCanal(conta, a.datafyCanalId);
      if (!c.phoneNumberId) throw falha(400, 'Esse canal da Datafy ainda não tem número conectado. Conecte o número no painel da Datafy primeiro.');
      a = await prisma.agenteIA.update({
        where: { id: 1 },
        data: {
          datafyToken: c.token || a.datafyToken, datafySegredo: c.segredo || a.datafySegredo, datafyPhoneNumberId: c.phoneNumberId,
          datafyWabaId: c.wabaId, datafyTelefone: c.telefone, datafyNome: c.nomeExibicao || c.nome || null,
        },
      });
      passos.push('Canal encontrado na Datafy.');
      if (c.pausado) passos.push('Atenção: o canal está pausado na Datafy.');
      const url = urlWebhook();
      if (!c.webhooks.some((w) => w.url === url && w.enabled)) {
        await datafy.criarWebhook(conta, c.id, url);
        passos.push('Webhook cadastrado na Datafy.');
      } else passos.push('Webhook já estava cadastrado.');
      a = await prisma.agenteIA.update({ where: { id: 1 }, data: { datafyWebhookEm: new Date() } });
    }
    if (!a.datafyToken || !a.datafyPhoneNumberId) throw falha(400, 'Falta o token do canal (sk_live_) e o Phone Number ID. Ou cadastre o token da conta (sk_acct_) com o ID do canal.');
    const n = await datafy.dadosDoNumero({ token: a.datafyToken, phoneNumberId: a.datafyPhoneNumberId });
    await prisma.agenteIA.update({
      where: { id: 1 },
      data: { datafyConectadoEm: new Date(), ...(n.display_phone_number ? { datafyTelefone: n.display_phone_number } : {}), ...(n.verified_name ? { datafyNome: n.verified_name } : {}) },
    });
    passos.push('Token do canal conferido: a IA consegue enviar por este número.');
    if (!a.datafySegredo) passos.push('Falta o segredo do webhook (whsec_): sem ele as mensagens que chegam são ignoradas.');
  } catch (e) {
    if (e instanceof datafy.DatafyErro) throw falha(400, e.message);
    throw e;
  }
  return { ...(await obter()), passos };
}

/* ============ chat de teste ============ */
// dono=true: fala com o assistente de gestao (o mesmo do WhatsApp do dono), sem WhatsApp e sem
// mandar nada para ninguem; conversa separada no canal 'assistente-teste'
const CANAL_DONO_TESTE = 'assistente-teste';
const testeSchema = z.object({ telefone: z.string().min(10), texto: z.string().trim().min(1).max(2000), dono: z.boolean().optional() });
export async function testar(body: unknown) {
  const d = testeSchema.parse(body);
  if (d.dono) {
    const telefone = telefoneLocal(d.telefone);
    const c = await prisma.conversa.upsert({ where: { telefone_canal: { telefone, canal: CANAL_DONO_TESTE } }, create: { telefone, canal: CANAL_DONO_TESTE }, update: {} });
    await prisma.mensagemConversa.create({ data: { conversaId: c.id, autor: 'CLIENTE', texto: d.texto } });
    const r = await responderDono(c.id);
    return { respostas: r.respostas, escalonada: false, pausada: false, ferramentas: r.usos.map((u) => ({ nome: u.name, ok: u.ok })), conversa: await verConversa(c.id) };
  }
  const r = await receberMensagem({ telefone: d.telefone, texto: d.texto, canal: 'teste' });
  return { respostas: r.respostas, escalonada: r.escalonada, pausada: r.pausada, ferramentas: r.usos.map((u) => ({ nome: u.name, ok: u.ok })), conversa: await verConversa(r.conversaId) };
}
export async function conversaTeste(telefone: string, dono = false) {
  const c = await prisma.conversa.findUnique({ where: { telefone_canal: { telefone: telefoneLocal(telefone), canal: dono ? CANAL_DONO_TESTE : 'teste' } }, select: { id: true } });
  return c ? verConversa(c.id) : null;
}
export async function recomecarTeste(telefone: string, dono = false) {
  const t = telefoneLocal(telefone);
  await prisma.conversa.deleteMany({ where: { telefone: t, canal: dono ? CANAL_DONO_TESTE : 'teste' } });
  return { ok: true };
}

/* ============ conversas ============ */
export async function listarConversas(canal: string) {
  const cs = await prisma.conversa.findMany({
    where: { canal: canal === 'teste' ? 'teste' : 'whatsapp' },
    orderBy: { ultimaMensagemEm: 'desc' },
    take: 60,
    include: { cliente: { select: { nome: true } }, mensagens: { orderBy: { criadoEm: 'desc' }, take: 1 } },
  });
  const agora = new Date();
  return cs.map((c) => ({
    id: c.id,
    telefone: c.telefone,
    nome: c.cliente?.nome || c.nomeContato || null,
    canal: c.canal,
    escalonada: c.escalonada,
    motivo: c.motivoEscalonamento,
    pausadaAte: c.pausadaAte && c.pausadaAte > agora ? carimbo(c.pausadaAte) : null,
    ultima: c.mensagens[0] ? { autor: c.mensagens[0].autor, texto: c.mensagens[0].texto.slice(0, 140), em: carimbo(c.mensagens[0].criadoEm) } : null,
    em: carimbo(c.ultimaMensagemEm),
  }));
}

export async function verConversa(id: string) {
  const c = await prisma.conversa.findUnique({ where: { id }, include: { cliente: { select: { id: true, nome: true } }, mensagens: { orderBy: { criadoEm: 'asc' }, take: 300 } } });
  if (!c) throw falha(404, 'Conversa não encontrada.');
  const agora = new Date();
  return {
    id: c.id,
    telefone: c.telefone,
    canal: c.canal,
    nome: c.cliente?.nome || c.nomeContato || null,
    clienteId: c.cliente?.id || null,
    escalonada: c.escalonada,
    motivo: c.motivoEscalonamento,
    pausadaAte: c.pausadaAte && c.pausadaAte > agora ? carimbo(c.pausadaAte) : null,
    mensagens: c.mensagens.map((m) => ({ id: m.id, autor: m.autor, texto: m.texto, em: carimbo(m.criadoEm), ferramentas: Array.isArray(m.ferramentas) ? (m.ferramentas as { name: string; ok: boolean }[]).map((f) => ({ nome: f.name, ok: f.ok })) : [] })),
  };
}

// equipe assume: a IA pausa pelo tempo configurado (ou ate devolver)
export async function assumir(id: string) {
  const a = await configEfetiva();
  await prisma.conversa.update({ where: { id }, data: { pausadaAte: new Date(Date.now() + a.linha.tempoRetornoMin * 60000) } });
  return verConversa(id);
}
export async function devolver(id: string) {
  await prisma.conversa.update({ where: { id }, data: { pausadaAte: null, escalonada: false } });
  return verConversa(id);
}
