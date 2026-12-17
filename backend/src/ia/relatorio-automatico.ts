// Relatorio automatico do assistente pessoal (prompt do Joao/SMG, 17/12/2026): todo dia as 10h
// (Brasilia) o dono recebe o relatorio de ontem e a previsao de hoje; segunda junta a semana passada
// e dia 1 junta o mes passado. Fora da janela de 24h a Meta so entrega template: sai o
// cn_relatorio_pronto com o botao "Ver relatório" e o texto vai quando ele tocar.
import { prisma } from '../lib/prisma';
import { agoraMin, dow, hoje } from '../lib/datas';
import * as datafy from './datafy';
import { linhaAgente } from './atendente';
import { textoRelatorioAutomatico } from './assistente';
import { linhaDatafy } from './whatsapp';
import type { TipoRelatorio } from './relatorio';

export const TEMPLATE_RELATORIO = 'cn_relatorio_pronto';
const MARCA = '[relatorio-automatico:';
const HORA_MIN = 10 * 60;
const HORA_MAX = 20 * 60; // depois disso (servidor caiu de manha) nao manda o de hoje
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
const paraWhats = (n: string) => {
  const d = n.replace(/\D/g, '');
  return d.length <= 11 ? `55${d}` : d;
};

function tiposDeHoje(T = hoje()): TipoRelatorio[] {
  const tipos: TipoRelatorio[] = ['diario'];
  if (dow(T) === 1) tipos.push('semanal');
  if (T.endsWith('-01')) tipos.push('mensal');
  return tipos;
}

// o dono falou com o WhatsApp da barbearia nas ultimas 24h? (so assim texto livre chega)
async function janelaAberta(telefone: string) {
  const desde = new Date(Date.now() - 23.5 * 3600 * 1000);
  return (await prisma.mensagemConversa.count({ where: { autor: 'CLIENTE', criadoEm: { gt: desde }, conversa: { telefone } } })) > 0;
}

/** Cria o template na Meta se ainda nao existir (aprovacao leva de minutos a horas). */
export async function garantirTemplate() {
  const [a, l] = await Promise.all([linhaAgente(), linhaDatafy()]);
  if (!l || !a.datafyWabaId) return 'sem WhatsApp conectado';
  const existentes = await datafy.listarTemplates(l, a.datafyWabaId);
  const t = existentes.find((x) => x.name === TEMPLATE_RELATORIO);
  if (t) return t.status;
  await datafy.criarTemplate(l, a.datafyWabaId, {
    name: TEMPLATE_RELATORIO,
    language: 'pt_BR',
    category: 'UTILITY',
    components: [
      { type: 'BODY', text: 'Bom dia! O relatório {{1}} da Barbearia Cidade Nobre está pronto. Toque em Ver relatório para receber aqui.', example: { body_text: [['de ontem']] } },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Ver relatório' }] },
    ],
  });
  return 'CRIADO';
}

async function enviarBaloes(l: datafy.Linha, para: string, baloes: string[]) {
  for (const [i, t] of baloes.entries()) {
    if (i > 0) await dormir(1500);
    await datafy.enviarTexto(l, para, t);
  }
}

/** Gera e entrega o relatorio de hoje para cada numero do dono (uma vez por dia; `forcar` ignora o horario). */
export async function relatorioDoDia({ forcar = false, so = '' } = {}) {
  const T = hoje();
  if (!forcar && (agoraMin() < HORA_MIN || agoraMin() >= HORA_MAX)) return;
  const [a, l] = await Promise.all([linhaAgente(), linhaDatafy()]);
  if (!l || !(a.numerosDono || []).length) return;
  for (const numero of a.numerosDono) {
    const telefone = numero.replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    if (so && telefone !== so) continue;
    const c = await prisma.conversa.upsert({ where: { telefone_canal: { telefone, canal: 'assistente' } }, create: { telefone, canal: 'assistente' }, update: {} });
    if (!forcar && (await prisma.mensagemConversa.count({ where: { conversaId: c.id, autor: 'SISTEMA', texto: { startsWith: `${MARCA}${T}` } } }))) continue;
    // marca antes de gerar: se cair no meio, nao manda duas vezes
    await prisma.mensagemConversa.create({ data: { conversaId: c.id, autor: 'SISTEMA', texto: `${MARCA}${T}] Relatório automático das 10h enviado abaixo.` } });
    try {
      const tipos = tiposDeHoje(T);
      const baloes = await textoRelatorioAutomatico(tipos);
      for (const t of baloes) await prisma.mensagemConversa.create({ data: { conversaId: c.id, autor: 'IA', texto: t } });
      await prisma.conversa.update({ where: { id: c.id }, data: { ultimaMensagemEm: new Date() } });
      if (await janelaAberta(telefone)) await enviarBaloes(l, paraWhats(telefone), baloes);
      else await datafy.enviarTemplate(l, paraWhats(telefone), TEMPLATE_RELATORIO, [tipos.length > 1 ? 'de ontem e do período' : 'de ontem']);
      console.log(`[relatorio] ${T} entregue para ${telefone}`);
    } catch (e) {
      console.error('[relatorio] falhou', telefone, e instanceof Error ? e.message : e);
    }
  }
}

/** Dono tocou em "Ver relatório": reenvia o ultimo relatorio automatico (o template so avisa). */
export async function verRelatorio(conversaId: string, para: string) {
  const l = await linhaDatafy();
  if (!l) return false;
  const marca = await prisma.mensagemConversa.findFirst({ where: { conversaId, autor: 'SISTEMA', texto: { startsWith: MARCA } }, orderBy: { criadoEm: 'desc' } });
  if (!marca) return false;
  const baloes = await prisma.mensagemConversa.findMany({ where: { conversaId, autor: 'IA', criadoEm: { gt: marca.criadoEm } }, orderBy: { criadoEm: 'asc' }, take: 4 });
  if (!baloes.length) return false;
  await enviarBaloes(l, para, baloes.map((b) => b.texto));
  return true;
}

export function iniciarRelatorioAutomatico() {
  setTimeout(() => {
    garantirTemplate()
      .then((s) => console.log(`[relatorio] template ${TEMPLATE_RELATORIO}: ${s}`))
      .catch((e) => console.error('[relatorio] template', e instanceof Error ? e.message : e));
  }, 20 * 1000);
  setInterval(() => relatorioDoDia().catch((e) => console.error('[relatorio]', e)), 60 * 1000);
}
