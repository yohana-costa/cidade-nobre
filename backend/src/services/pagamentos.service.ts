import { prisma } from '../lib/prisma';
import { config } from '../config/env';
import { falha } from '../lib/erros';
import { apptInclude, apptView } from '../lib/base';
import * as agenda from './agenda.service';
import * as mp from './mercado-pago.service';
import * as bar from './pedidos-bar.service';
import crypto from 'crypto';

/*
 * Agendamento pago pelo site.
 * - Com a conta do Mercado Pago conectada e a cobranca ligada, o horario e reservado como
 *   "aguardando pagamento" por alguns minutos e o cliente vai para o Checkout Pro.
 * - O pagamento aprovado chega por dois caminhos: o aviso do Mercado Pago (notification_url
 *   da preferencia) e a conciliacao a cada 2 minutos. Os dois consultam a API com o token
 *   da barbearia antes de marcar como pago, entao um aviso forjado nao paga nada.
 * - Sem pagamento dentro do prazo, o horario e cancelado e volta a ficar livre.
 */

export async function agendarComPagamento(body: unknown, clienteLogadoId: string | null, origem: 'site' | 'ia' = 'site') {
  const token = await mp.tokenSeCobrarOnline();
  const expiraEm = new Date(Date.now() + config.mercadoPago.prazoPagamentoMin * 60 * 1000);
  const r = await agenda.agendarPublico(body, clienteLogadoId, token ? { expiraEm } : null, origem);
  if (!token || !r.cobrar) return r;
  try {
    const nomes = r.appt.items.map((i) => i.name).join(' + ');
    const p = await mp.criarPreferencia(token, {
      titulo: `Cidade Nobre: ${nomes} em ${r.appt.date.split('-').reverse().join('/')} às ${r.appt.time}`,
      centavos: Math.round(r.appt.price * 100),
      agendamentoId: r.appt.id,
      expiraEm,
      nome: r.cliente.nome,
      email: r.cliente.email,
    });
    const a = await prisma.agendamento.update({
      where: { id: r.appt.id },
      data: { pagamentoPreferenciaId: p.preferenciaId, pagamentoLink: p.link },
      include: apptInclude,
    });
    return { ...r, appt: apptView(a) };
  } catch (e) {
    // sem link de pagamento o horario nao pode ficar preso
    await prisma.agendamento.update({ where: { id: r.appt.id }, data: { status: 'cancelado', pagamentoStatus: 'cancelado' } });
    console.error('[pagamento] falha ao criar a cobranca do agendamento', r.appt.id, e);
    throw falha(502, 'Não foi possível gerar o pagamento agora. Tente de novo em instantes.');
  }
}

/* ============ Pix do agendamento (atendente de IA no WhatsApp) ============ */
// A imagem do QR Code fica em memoria por 2h com um endereco impossivel de adivinhar:
// o WhatsApp baixa a imagem pelo link na hora do envio.
const qrImagens = new Map<string, { png: Buffer; ate: number }>();
export function imagemQr(chave: string) {
  const q = qrImagens.get(chave);
  if (!q || q.ate < Date.now()) { qrImagens.delete(chave); return null; }
  return q.png;
}
function guardarQr(base64: string) {
  for (const [k, v] of qrImagens) if (v.ate < Date.now()) qrImagens.delete(k);
  const chave = crypto.randomBytes(18).toString('base64url');
  qrImagens.set(chave, { png: Buffer.from(base64, 'base64'), ate: Date.now() + 2 * 3600 * 1000 });
  return `${config.siteUrl}/api/pix-qr/${chave}.png`;
}

export async function pixDoAgendamento(id: string) {
  const a = await prisma.agendamento.findUnique({ where: { id }, include: { cliente: true, itens: { orderBy: { ordem: 'asc' } } } });
  if (!a) throw falha(404, 'Agendamento não encontrado.');
  if (a.pagamentoStatus === 'pago') throw falha(409, 'Esse agendamento já está pago.');
  if (a.pagamentoStatus !== 'pendente' || a.status === 'cancelado') throw falha(409, 'O prazo para pagar esse horário acabou. É preciso agendar de novo.');
  const token = await mp.tokenDaLoja();
  if (!token) throw falha(409, 'O pagamento online está desligado.');
  // o Mercado Pago pede pelo menos 30 min de validade no Pix; pago depois do prazo, o horario volta se ainda estiver livre
  const expira = new Date(Math.max(a.pagamentoExpiraEm?.getTime() || 0, Date.now() + 31 * 60000));
  const fee = mp.taxaPlataforma(a.precoCentavos);
  const [nome, ...resto] = a.cliente.nome.trim().split(/\s+/);
  const r = await mp.criarPagamento(token, {
    transaction_amount: a.precoCentavos / 100,
    description: `Cidade Nobre: ${a.itens.map((i) => i.nome).join(' + ')} em ${a.data.split('-').reverse().join('/')} às ${a.hora}`.slice(0, 250),
    payment_method_id: 'pix',
    payer: { email: a.cliente.email || `cliente.agendamento@cidadenobre.com.br`, first_name: nome, last_name: resto.join(' ') || undefined },
    external_reference: mp.referenciaDe(a.id),
    notification_url: `${config.siteUrl}/api/webhook/mercado-pago`,
    date_of_expiration: mp.dataMp(expira),
    statement_descriptor: 'CIDADE NOBRE',
    ...(fee > 0 ? { application_fee: fee } : {}),
  }, `pix-ag-${a.id}-${Date.now()}`);
  const qr = r.point_of_interaction?.transaction_data;
  if (!qr?.qr_code) { console.error('[pagamento] Pix do agendamento sem QR Code', a.id, r.status, r.status_detail); throw falha(502, 'Não foi possível gerar o Pix agora.'); }
  return { copiaECola: qr.qr_code, imagem: qr.qr_code_base64 ? guardarQr(qr.qr_code_base64) : null, valor: a.precoCentavos / 100 };
}

/* ============ aplicar o resultado de um pagamento ============ */
const PREFIXO = 'agendamento-';

async function aplicarPagamento(p: mp.PagamentoMp) {
  const ref = p.external_reference || '';
  if (ref.startsWith(bar.REF)) return bar.aplicarPagamento(p);
  if (!ref.startsWith(PREFIXO)) return;
  const id = ref.slice(PREFIXO.length);
  if (p.status === 'approved') {
    await prisma.$transaction(async (tx) => {
      const trava = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM agendamentos WHERE id = ${id} FOR UPDATE`;
      if (!trava.length) return;
      const a = await tx.agendamento.findUniqueOrThrow({ where: { id } });
      if (a.pagamentoStatus === 'pago') return;
      // pago depois de expirar: volta para a agenda se o horario continuar livre
      const voltar = a.status === 'cancelado' && a.pagamentoStatus !== 'cancelado' && (await agenda.reativarSeLivre(tx, id));
      await tx.agendamento.update({
        where: { id },
        data: {
          pagamentoStatus: 'pago',
          pagamentoId: String(p.id),
          pagoEm: p.date_approved ? new Date(p.date_approved) : new Date(),
          ...(voltar ? { status: 'agendado' } : {}),
        },
      });
      console.log(`[pagamento] agendamento ${id} pago (pagamento ${p.id})${a.status === 'cancelado' && !voltar ? ' DEPOIS de cancelado: estornar ou remarcar' : ''}`);
    });
  } else if (p.status === 'refunded' || p.status === 'charged_back') {
    await prisma.agendamento.updateMany({ where: { id, pagamentoId: String(p.id) }, data: { pagamentoStatus: 'estornado' } });
  }
  // rejected / cancelled / pending: o cliente ainda pode tentar de novo na mesma pagina ate o prazo
}

async function conferirAgendamento(token: string, id: string) {
  const lista = await mp.pagamentosDaReferencia(token, mp.referenciaDe(id));
  const aprovado = lista.find((p) => p.status === 'approved');
  if (aprovado) await aplicarPagamento(aprovado);
  return !!aprovado;
}

/* ============ aviso do Mercado Pago (webhook) ============ */
// Aceita os dois formatos: ?type=payment&data.id=123 (webhook) e ?topic=payment&id=123 (IPN).
export async function processarAviso(query: Record<string, unknown>, body: any) {
  const tipo = String(body?.type || query.type || query.topic || '');
  const pagamentoId = String(body?.data?.id || query['data.id'] || (tipo === 'payment' ? query.id : '') || '');
  if (tipo !== 'payment' || !pagamentoId || !/^\d+$/.test(pagamentoId)) return;
  const token = await mp.tokenDaLoja();
  if (!token) return;
  const p = await mp.buscarPagamento(token, pagamentoId);
  await aplicarPagamento(p);
}

/* ============ situacao para a tela de volta do pagamento ============ */
export async function situacao(id: string) {
  const a = await prisma.agendamento.findUnique({ where: { id }, include: apptInclude });
  if (!a || a.origem !== 'site') throw falha(404, 'Agendamento não encontrado.');
  if (a.pagamentoStatus === 'pendente' || a.pagamentoStatus === 'expirado') {
    const token = await mp.tokenDaLoja();
    if (token) {
      try {
        if (await conferirAgendamento(token, id)) return apptView(await prisma.agendamento.findUniqueOrThrow({ where: { id }, include: apptInclude }));
      } catch (e) {
        console.error('[pagamento] falha ao consultar o agendamento', id, e);
      }
    }
  }
  return apptView(a);
}

/* ============ conciliacao periodica ============ */
let rodando = false;
export async function conciliar() {
  if (rodando) return;
  rodando = true;
  try {
    await bar.conciliarPedidos().catch((e) => console.error('[pagamento] falha na conciliação dos pedidos', e));
    const agora = Date.now();
    const lista = await prisma.agendamento.findMany({
      where: {
        OR: [
          { pagamentoStatus: 'pendente' },
          // expirado ha pouco: o Pix pode ter sido pago no ultimo minuto
          { pagamentoStatus: 'expirado', pagamentoExpiraEm: { gte: new Date(agora - 6 * 3600 * 1000) } },
        ],
      },
      select: { id: true, pagamentoStatus: true, pagamentoExpiraEm: true },
      take: 200,
    });
    if (!lista.length) return;
    const token = await mp.tokenDaLoja();
    for (const a of lista) {
      let pago = false;
      if (token) {
        try { pago = await conferirAgendamento(token, a.id); }
        catch (e) { console.error('[pagamento] conciliacao falhou para', a.id, e); continue; }
      }
      // 2 minutos de folga depois do prazo para o aviso de um pagamento de ultima hora chegar
      const venceu = a.pagamentoExpiraEm && a.pagamentoExpiraEm.getTime() + 2 * 60 * 1000 < agora;
      if (!pago && a.pagamentoStatus === 'pendente' && venceu) {
        const r = await prisma.agendamento.updateMany({ where: { id: a.id, pagamentoStatus: 'pendente' }, data: { status: 'cancelado', pagamentoStatus: 'expirado' } });
        if (r.count) console.log(`[pagamento] agendamento ${a.id} expirou sem pagamento; horário liberado`);
      }
    }
  } catch (e) {
    console.error('[pagamento] falha na conciliação', e);
  } finally {
    rodando = false;
  }
}
