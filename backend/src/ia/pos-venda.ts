// Pos-venda automatico (pedido do Joao/SMG, 18/12/2026): X minutos (padrao 30) depois de o atendimento
// ser concluido, o cliente recebe no WhatsApp um "o que achou?" com nota de 1 a 5. A nota (e o
// comentario, quando ela e baixa) fica no agendamento e vira metrica na gestao e no assistente do dono.
// Dentro da janela de 24h vai o texto editavel da gestao; fora dela a Meta so entrega template
// (cn_pos_venda, com botoes de nota). So para numeros que a IA responde (liberados ou "todos").
import { prisma } from '../lib/prisma';
import { agoraMin, hoje } from '../lib/datas';
import * as datafy from './datafy';
import { linhaAgente, numeroLiberado } from './atendente';
import { variantesTelefone } from './ferramentas';
import { linhaDatafy } from './whatsapp';

export const TEMPLATE_POS_VENDA = 'cn_pos_venda';
export const MENSAGEM_PADRAO = 'Oi, {nome}! Aqui é da Barbearia Cidade Nobre. Obrigado pela visita hoje. O que você achou do seu atendimento com {barbeiro}? Responda com uma nota de 1 a 5 (5 = excelente).';
const BOTOES = ['5 - Excelente', '4 - Muito bom', '3 - Bom', '2 - Regular', '1 - Ruim'];
const RESPONDE_ATE_H = 48; // nota aceita ate 48h depois do envio
const COMENTARIO_ATE_H = 6; // nota baixa: o comentario vem ate 6h depois
const HORA_INI = 8 * 60;
const HORA_FIM = 23 * 60;

const paraWhats = (n: string) => {
  const d = n.replace(/\D/g, '');
  return d.length <= 11 ? `55${d}` : d;
};
const primeiroNome = (n: string) => (n.trim().split(/\s+/)[0] || 'tudo bem').replace(/^./, (c) => c.toUpperCase());

/** Cria o template na Meta se ainda nao existir (aprovacao leva de minutos a horas). */
export async function garantirTemplatePosVenda() {
  const [a, l] = await Promise.all([linhaAgente(), linhaDatafy()]);
  if (!l || !a.datafyWabaId) return 'sem WhatsApp conectado';
  const t = (await datafy.listarTemplates(l, a.datafyWabaId)).find((x) => x.name === TEMPLATE_POS_VENDA);
  if (t) return t.status;
  await datafy.criarTemplate(l, a.datafyWabaId, {
    name: TEMPLATE_POS_VENDA,
    language: 'pt_BR',
    category: 'UTILITY',
    components: [
      { type: 'BODY', text: 'Olá, {{1}}! Obrigado pela visita à Barbearia Cidade Nobre. De 1 a 5, que nota você dá para o seu atendimento com {{2}}? Sua opinião ajuda a gente a melhorar.', example: { body_text: [['Rafael', 'Matheus']] } },
      { type: 'BUTTONS', buttons: BOTOES.map((text) => ({ type: 'QUICK_REPLY', text })) },
    ],
  });
  return 'CRIADO';
}

async function janelaAberta(conversaId: string) {
  const desde = new Date(Date.now() - 23.5 * 3600 * 1000);
  return (await prisma.mensagemConversa.count({ where: { conversaId, autor: 'CLIENTE', criadoEm: { gt: desde } } })) > 0;
}

/** Roda a cada minuto: manda o pos-venda de quem foi atendido hoje ha pelo menos X minutos. */
export async function enviarPosVendas() {
  const a = await linhaAgente();
  if (!a.posVendaAtivo || !a.ativo) return;
  const min = agoraMin();
  if (min < HORA_INI || min >= HORA_FIM) return;
  const l = await linhaDatafy();
  if (!l) return;
  const limite = new Date(Date.now() - a.posVendaMinutos * 60 * 1000);
  const ags = await prisma.agendamento.findMany({
    // so atendimento de hoje concluido ha pouco: baixa em lote de dias passados nao dispara nada
    where: { status: 'concluido', posVendaStatus: null, data: hoje(), concluidoEm: { lte: limite, gt: new Date(limite.getTime() - 6 * 3600 * 1000) } },
    include: { cliente: { select: { id: true, nome: true, telefone: true } }, profissional: { select: { nome: true } }, itens: { select: { nome: true } } },
    orderBy: { concluidoEm: 'asc' },
    take: 20,
  });
  for (const ag of ags) {
    const tel = (ag.cliente.telefone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    // pai e filho no mesmo telefone: uma mensagem so por cliente e dia
    const jaFoi = await prisma.agendamento.count({ where: { clienteId: ag.clienteId, data: ag.data, posVendaStatus: 'enviado', id: { not: ag.id } } });
    if (jaFoi || !/^\d{10,11}$/.test(tel) || !numeroLiberado(a, tel)) {
      await prisma.agendamento.update({ where: { id: ag.id }, data: { posVendaStatus: jaFoi ? 'junto' : 'sem_whatsapp' } });
      continue;
    }
    // marca antes de enviar: se cair no meio, nao manda duas vezes
    const marcou = await prisma.agendamento.updateMany({ where: { id: ag.id, posVendaStatus: null }, data: { posVendaStatus: 'enviado', posVendaEm: new Date() } });
    if (!marcou.count) continue;
    const nome = primeiroNome(ag.cliente.nome);
    const barbeiro = ag.profissional.nome;
    const conversa = await prisma.conversa.upsert({
      where: { telefone_canal: { telefone: tel, canal: 'whatsapp' } },
      create: { telefone: tel, canal: 'whatsapp', clienteId: ag.clienteId },
      update: {},
    });
    try {
      let texto: string;
      if (await janelaAberta(conversa.id)) {
        texto = (a.posVendaMensagem || MENSAGEM_PADRAO).replace(/\{nome\}/g, nome).replace(/\{barbeiro\}/g, barbeiro).replace(/\{servico\}/g, ag.itens.map((i) => i.nome).join(' + '));
        await datafy.enviarTexto(l, paraWhats(tel), texto);
      } else {
        await datafy.enviarTemplate(l, paraWhats(tel), TEMPLATE_POS_VENDA, [nome, barbeiro]);
        texto = `Olá, ${nome}! Obrigado pela visita à Barbearia Cidade Nobre. De 1 a 5, que nota você dá para o seu atendimento com ${barbeiro}? [botões: ${BOTOES.join(' | ')}]`;
      }
      // fica na conversa: o atendente ve o contexto se o cliente responder outra coisa
      await prisma.mensagemConversa.create({ data: { conversaId: conversa.id, autor: 'IA', texto: `[pós-venda] ${texto}` } });
      console.log(`[pos-venda] enviado para ${tel} (agendamento ${ag.id})`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[pos-venda] falhou', tel, msg);
      await prisma.agendamento.update({ where: { id: ag.id }, data: { posVendaStatus: 'falhou' } });
      await prisma.mensagemConversa.create({ data: { conversaId: conversa.id, autor: 'SISTEMA', texto: `O pós-venda não foi entregue no WhatsApp: ${msg}` } });
    }
  }
}

/** "5", "5 - Excelente", "nota 4", "⭐⭐⭐", "excelente"... -> 1 a 5; null se nao for nota. */
export function notaDe(texto: string): number | null {
  const t = texto.replace(/^\[áudio\]\s*/i, '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const estrelas = (texto.match(/⭐/g) || []).length;
  if (estrelas >= 1 && estrelas <= 5 && texto.replace(/⭐|\s/g, '').length === 0) return estrelas;
  const m = t.match(/^(?:nota\s*|dou\s*(?:nota\s*)?)?([1-5])(?:\s*(?:\/\s*5|de\s*5|estrelas?|-.*|,.*|\.|!)?)?$/);
  if (m) return Number(m[1]);
  const palavras: [RegExp, number][] = [[/^(excelente|otimo|perfeito|top|nota (dez|10)|maravilhoso|show)\W*$/, 5], [/^muito bom\W*$/, 4], [/^bom\W*$/, 3], [/^regular\W*$/, 2], [/^(ruim|pessimo|horrivel)\W*$/, 1]];
  for (const [r, n] of palavras) if (r.test(t)) return n;
  return null;
}

async function avisarDono(texto: string) {
  const [a, l] = await Promise.all([linhaAgente(), linhaDatafy()]);
  if (!l) return;
  const numeros = [...new Set([...(a.numerosDono || []), ...(a.numeroEscalonamento ? [a.numeroEscalonamento] : [])].map((n) => n.replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '')))];
  for (const n of numeros) {
    // fora da janela de 24h a Meta recusa texto livre: o aviso fica nas metricas
    await datafy.enviarTexto(l, paraWhats(n), texto).catch((e) => console.error('[pos-venda] aviso ao dono nao foi', n, e instanceof Error ? e.message : e));
  }
}

/** Mensagem do cliente: e a resposta do pos-venda? Grava a nota/comentario e responde. true = tratada. */
export async function capturarResposta(telefone: string, para: string, conversaId: string, texto: string) {
  const vars = variantesTelefone(telefone);
  const cliente = await prisma.cliente.findFirst({ where: { telefone: { in: vars } }, select: { id: true, nome: true } });
  if (!cliente) return false;
  const l = await linhaDatafy();
  if (!l) return false;
  const responder = async (t: string) => {
    await datafy.enviarTexto(l, para, t);
    await prisma.mensagemConversa.create({ data: { conversaId, autor: 'IA', texto: t } });
  };
  // 1) esperando a nota
  const aguardando = await prisma.agendamento.findFirst({
    where: { clienteId: cliente.id, posVendaStatus: 'enviado', posVendaNota: null, posVendaEm: { gt: new Date(Date.now() - RESPONDE_ATE_H * 3600 * 1000) } },
    orderBy: { posVendaEm: 'desc' },
    include: { profissional: { select: { nome: true } } },
  });
  const nota = notaDe(texto);
  if (aguardando && nota) {
    await prisma.agendamento.update({ where: { id: aguardando.id }, data: { posVendaNota: nota, posVendaRespostaEm: new Date() } });
    if (nota >= 4) {
      await responder(nota === 5 ? 'Que bom saber! Obrigado pela nota, a equipe vai ficar feliz. Até a próxima!' : 'Obrigado pela nota! Se quiser contar o que faltaria para ser 5, é só escrever aqui.');
    } else {
      await responder('Poxa, obrigado por avisar. O que não foi legal? Conta pra gente aqui, vamos usar isso para melhorar.');
      await avisarDono(`Pós-venda: ${cliente.nome} deu nota ${nota} para o atendimento com ${aguardando.profissional.nome} (${aguardando.hora}). Ele pode mandar um comentário em seguida, que fica na gestão.`);
    }
    return true;
  }
  // 2) nota ja dada (abaixo de 5): a proxima mensagem que nao for pergunta vira o comentario
  const semComentario = await prisma.agendamento.findFirst({
    where: { clienteId: cliente.id, posVendaNota: { lte: 4 }, posVendaComentario: null, posVendaRespostaEm: { gt: new Date(Date.now() - COMENTARIO_ATE_H * 3600 * 1000) } },
    orderBy: { posVendaRespostaEm: 'desc' },
    include: { profissional: { select: { nome: true } } },
  });
  if (semComentario && !nota && texto.length >= 3 && !/\?\s*$/.test(texto) && !/\b(agendar|marcar|horario|horário|remarcar|cancelar)\b/i.test(texto)) {
    await prisma.agendamento.update({ where: { id: semComentario.id }, data: { posVendaComentario: texto.slice(0, 1000) } });
    await responder('Anotado, obrigado por contar. Vamos cuidar disso.');
    if ((semComentario.posVendaNota || 5) <= 3) await avisarDono(`Pós-venda: comentário de ${cliente.nome} (nota ${semComentario.posVendaNota}, atendimento com ${semComentario.profissional.nome}): "${texto.slice(0, 500)}"`);
    return true;
  }
  return false;
}

/** Numeros do pos-venda para a gestao (ultimos `dias` dias). */
export async function metricas(dias = 30) {
  const desde = new Date(Date.now() - dias * 24 * 3600 * 1000);
  const ags = await prisma.agendamento.findMany({
    where: { posVendaStatus: 'enviado', posVendaEm: { gt: desde } },
    select: { id: true, data: true, hora: true, posVendaNota: true, posVendaComentario: true, posVendaRespostaEm: true, cliente: { select: { nome: true } }, profissional: { select: { nome: true } } },
    orderBy: { posVendaEm: 'desc' },
  });
  const notas = ags.filter((x) => x.posVendaNota);
  const porBarbeiro = new Map<string, { soma: number; n: number }>();
  for (const x of notas) {
    const b = porBarbeiro.get(x.profissional.nome) || { soma: 0, n: 0 };
    b.soma += x.posVendaNota!; b.n += 1;
    porBarbeiro.set(x.profissional.nome, b);
  }
  const falhas = await prisma.agendamento.count({ where: { posVendaStatus: 'falhou', posVendaEm: { gt: desde } } });
  return {
    dias,
    enviados: ags.length,
    respondidos: notas.length,
    taxaResposta: ags.length ? Math.round((notas.length / ags.length) * 100) : 0,
    notaMedia: notas.length ? Math.round((notas.reduce((s, x) => s + x.posVendaNota!, 0) / notas.length) * 10) / 10 : null,
    distribuicao: [5, 4, 3, 2, 1].map((n) => ({ nota: n, total: notas.filter((x) => x.posVendaNota === n).length })),
    porBarbeiro: [...porBarbeiro].map(([nome, b]) => ({ nome, media: Math.round((b.soma / b.n) * 10) / 10, avaliacoes: b.n })).sort((x, y) => y.avaliacoes - x.avaliacoes),
    falhas,
    recentes: notas.slice(0, 15).map((x) => ({ cliente: x.cliente.nome, barbeiro: x.profissional.nome, data: x.data, hora: x.hora, nota: x.posVendaNota, comentario: x.posVendaComentario })),
  };
}

export function iniciarPosVenda() {
  setTimeout(() => {
    garantirTemplatePosVenda()
      .then((s) => console.log(`[pos-venda] template ${TEMPLATE_POS_VENDA}: ${s}`))
      .catch((e) => console.error('[pos-venda] template', e instanceof Error ? e.message : e));
  }, 25 * 1000);
  setInterval(() => enviarPosVendas().catch((e) => console.error('[pos-venda]', e)), 60 * 1000);
}
