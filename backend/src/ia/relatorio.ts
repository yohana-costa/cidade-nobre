// Relatorio do assistente pessoal do dono (prompt do Joao/SMG, 17/12/2026): numeros de um dia, semana
// ou mes, comparacoes, clientes, servicos, barbeiros, bar, estoque e a previsao de hoje. So dados
// reais do sistema; o que o sistema nao guarda (despesas, comissoes, metas, mensalidades,
// aniversarios, falta registrada) vai em `indisponivel`, nunca como zero.
import { prisma } from '../lib/prisma';
import { addDays, diffDays, dow, fDM, hoje } from '../lib/datas';
import { obterConfiguracao } from '../services/configuracao.service';
import * as agenda from '../services/agenda.service';
import { brl, DIAS } from './ferramentas';

const r$ = (c: number) => brl(c / 100);
const pct = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 100) : null);
const inicioSP = (d: string) => new Date(`${d}T03:00:00Z`);

export const INDISPONIVEL = [
  'lucro e despesas (o sistema não registra despesas)',
  'comissões dos barbeiros',
  'metas de faturamento (não há meta cadastrada)',
  'mensalidades e planos',
  'aniversariantes (o cadastro não tem data de nascimento)',
  'faltas (no-show): o sistema não marca falta; aparecem como horários que passaram sem concluir',
  'forma de pagamento na barbearia (Pix, cartão ou dinheiro): o sistema só sabe o que foi pago online',
];

async function periodo(de: string, ate: string) {
  const ags = await prisma.agendamento.findMany({
    where: { data: { gte: de, lte: ate } },
    select: {
      id: true, clienteId: true, data: true, hora: true, status: true, precoCentavos: true, descontoCentavos: true, pagamentoStatus: true, origem: true,
      profissional: { select: { nome: true } }, itens: { select: { nome: true, precoCentavos: true } },
    },
  });
  const feitos = ags.filter((a) => a.status === 'concluido');
  const valor = (a: (typeof ags)[number]) => a.precoCentavos - a.descontoCentavos;
  const fat = feitos.reduce((s, a) => s + valor(a), 0);
  const [i0, i1] = [inicioSP(de), inicioSP(addDays(ate, 1))];
  const bar = await prisma.pedidoBar.findMany({ where: { criadoEm: { gte: i0, lt: i1 }, status: { not: 'cancelado' } }, select: { totalCentavos: true, pagamentoStatus: true } });
  const vendas = await prisma.movimentoEstoque.findMany({ where: { tipo: 'venda', criadoEm: { gte: i0, lt: i1 } }, select: { quantidade: true, valorCentavos: true, produto: { select: { nome: true } } } });
  return { ags, feitos, fat, valor, bar, vendas };
}

/** Numeros consolidados de um intervalo (dia, semana ou mes). */
export async function consolidado(de: string, ate: string) {
  const cfg = await obterConfiguracao();
  const { ags, feitos, fat, valor, bar, vendas } = await periodo(de, ate);
  const passados = ags.filter((a) => (a.status === 'agendado' || a.status === 'confirmado') && a.data < hoje());

  // clientes unicos atendidos: novos (primeiro atendimento concluido no periodo), recorrentes e quem voltou depois de sumir
  const clientesIds = [...new Set(feitos.map((a) => a.clienteId))];
  const anteriores = clientesIds.length
    ? await prisma.agendamento.groupBy({ by: ['clienteId'], where: { clienteId: { in: clientesIds }, status: 'concluido', data: { lt: de } }, _max: { data: true } })
    : [];
  const ultimaAntes = new Map(anteriores.map((x) => [x.clienteId, x._max.data!]));
  const novos = clientesIds.filter((id) => !ultimaAntes.has(id)).length;
  const voltaram = clientesIds.filter((id) => {
    const u = ultimaAntes.get(id);
    return u && diffDays(de, u) >= cfg.lapseDays;
  }).length;
  const comProximo = clientesIds.length
    ? (await prisma.agendamento.findMany({ where: { clienteId: { in: clientesIds }, data: { gt: ate }, status: { in: ['agendado', 'confirmado'] } }, select: { clienteId: true }, distinct: ['clienteId'] })).length
    : 0;

  // servicos: quantidade e faturamento (desconto do Clube rateado so no total do atendimento)
  const serv = new Map<string, { qtd: number; total: number }>();
  for (const a of feitos) for (const i of a.itens) {
    const s = serv.get(i.nome) || { qtd: 0, total: 0 };
    s.qtd++; s.total += i.precoCentavos;
    serv.set(i.nome, s);
  }
  const ativos = await prisma.servico.findMany({ where: { ativo: true }, select: { nome: true } });
  const ranking = [...serv].sort((a, b) => b[1].qtd - a[1].qtd);

  const barb = new Map<string, { atendimentos: number; total: number }>();
  for (const a of feitos) {
    const b = barb.get(a.profissional.nome) || { atendimentos: 0, total: 0 };
    b.atendimentos++; b.total += valor(a);
    barb.set(a.profissional.nome, b);
  }
  const porHora = new Map<string, number>();
  for (const a of ags.filter((x) => x.status !== 'cancelado')) porHora.set(a.hora.slice(0, 2) + 'h', (porHora.get(a.hora.slice(0, 2) + 'h') || 0) + 1);
  const horas = [...porHora].sort((a, b) => b[1] - a[1]);
  const validos = ags.filter((a) => a.status !== 'cancelado');

  return {
    faturamentoServicos: r$(fat),
    faturamentoServicosCentavos: fat,
    descontosDoClube: r$(feitos.reduce((s, a) => s + a.descontoCentavos, 0)),
    pagoOnlineNosAtendimentos: r$(feitos.filter((a) => a.pagamentoStatus === 'pago').reduce((s, a) => s + valor(a), 0)),
    pagoNaBarbearia: r$(feitos.filter((a) => a.pagamentoStatus !== 'pago').reduce((s, a) => s + valor(a), 0)),
    ticketMedio: feitos.length ? r$(Math.round(fat / feitos.length)) : 'sem atendimentos',
    bar: { pedidos: bar.length, total: r$(bar.reduce((s, p) => s + p.totalCentavos, 0)), pagosOnline: bar.filter((p) => p.pagamentoStatus === 'pago').length },
    produtosVendidos: { itens: vendas.reduce((s, v) => s - v.quantidade, 0), total: r$(vendas.reduce((s, v) => s + (v.valorCentavos || 0), 0)), lista: [...vendas.reduce((m, v) => m.set(v.produto.nome, (m.get(v.produto.nome) || 0) - v.quantidade), new Map<string, number>())].map(([n, q]) => `${n} (${q})`) },
    agendamentos: {
      total: ags.length, concluidos: feitos.length, cancelados: ags.filter((a) => a.status === 'cancelado').length,
      passaramSemConcluir: passados.length,
      taxaComparecimento: validos.length ? `${Math.round((feitos.length / Math.max(1, validos.filter((a) => a.data < hoje() || a.status === 'concluido').length)) * 100)}%` : 'sem agendamentos',
      pelaIa: ags.filter((a) => a.origem === 'ia').length, peloSite: ags.filter((a) => a.origem === 'site').length, peloBalcao: ags.filter((a) => a.origem === 'balcao').length,
    },
    clientes: { atendidosUnicos: clientesIds.length, atendimentos: feitos.length, novos, recorrentes: clientesIds.length - novos, voltaramDepoisDeSumir: voltaram, criterioSumido: `${cfg.lapseDays} dias`, jaMarcaramOProximo: comProximo },
    servicos: {
      realizados: feitos.reduce((s, a) => s + a.itens.length, 0),
      maisVendido: ranking[0] ? `${ranking[0][0]} (${ranking[0][1].qtd})` : null,
      menosVendido: ranking.length > 1 ? `${ranking[ranking.length - 1][0]} (${ranking[ranking.length - 1][1].qtd})` : null,
      maisFaturou: ranking.length ? [...serv].sort((a, b) => b[1].total - a[1].total).map(([n, s]) => `${n}: ${r$(s.total)}`)[0] : null,
      porServico: ranking.map(([n, s]) => `${n}: ${s.qtd}x, ${r$(s.total)}`),
      semVenda: ativos.map((s) => s.nome).filter((n) => !serv.has(n)),
    },
    barbeiros: [...barb].sort((a, b) => b[1].total - a[1].total).map(([nome, b]) => ({ barbeiro: nome, atendimentos: b.atendimentos, faturamento: r$(b.total), ticketMedio: r$(Math.round(b.total / b.atendimentos)) })),
    horariosMaisMovimentados: horas.slice(0, 3).map(([h, n]) => `${h} (${n})`),
    horariosMenosMovimentados: horas.slice(-3).reverse().map(([h, n]) => `${h} (${n})`),
  };
}

/** Horarios vagos de um dia por barbeiro (servico padrao: corte) e a ocupacao da grade. */
async function vagasDoDia(data: string) {
  const corte = await prisma.servico.findFirst({ where: { ativo: true }, orderBy: { criadoEm: 'asc' }, select: { id: true } });
  if (!corte) return null;
  const d = await agenda.horariosDoDia([corte.id], 'any', data).catch(() => null);
  if (!d || d.closed) return { fechado: true };
  const nomes = new Map((await prisma.profissional.findMany({ select: { id: true, nome: true } })).map((x) => [x.id, x.nome]));
  const porBarbeiro = new Map<string, string[]>();
  for (const s of d.slots) porBarbeiro.set(nomes.get(s.proId) || '', [...(porBarbeiro.get(nomes.get(s.proId) || '') || []), s.time]);
  return { vagosPorBarbeiro: [...porBarbeiro].map(([b, hs]) => `${b}: ${hs.length} (${hs.slice(0, 6).join(', ')}${hs.length > 6 ? '...' : ''})`), totalVagos: d.slots.length };
}

/** Previsao do dia (agendados, previsto, pago antecipado, vagas e pendencias). */
export async function previsaoDoDia(data = hoje()) {
  const ags = await prisma.agendamento.findMany({ where: { data, status: { not: 'cancelado' } }, select: { status: true, precoCentavos: true, descontoCentavos: true, pagamentoStatus: true, hora: true } });
  const v = (a: (typeof ags)[number]) => a.precoCentavos - a.descontoCentavos;
  const [aguardandoPagamento, semConcluir, produtos] = await Promise.all([
    prisma.agendamento.count({ where: { pagamentoStatus: 'pendente', status: { not: 'cancelado' } } }),
    prisma.agendamento.count({ where: { status: { in: ['agendado', 'confirmado'] }, data: { lt: data } } }),
    prisma.produto.findMany({ where: { ativo: true }, select: { nome: true, quantidade: true, estoqueMinimo: true } }),
  ]);
  const porHora = new Map<string, number>();
  for (const a of ags) porHora.set(a.hora.slice(0, 2) + 'h', (porHora.get(a.hora.slice(0, 2) + 'h') || 0) + 1);
  return {
    dia: `${DIAS[dow(data)]}, ${fDM(data)}`,
    clientesAgendados: ags.length,
    faturamentoPrevisto: r$(ags.reduce((s, a) => s + v(a), 0)),
    jaPagoOnline: r$(ags.filter((a) => a.pagamentoStatus === 'pago').reduce((s, a) => s + v(a), 0)),
    aReceberNaBarbearia: r$(ags.filter((a) => a.pagamentoStatus !== 'pago').reduce((s, a) => s + v(a), 0)),
    horariosMaisCheios: [...porHora].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([h, n]) => `${h} (${n})`),
    vagas: await vagasDoDia(data),
    pendencias: {
      aguardandoPagamentoOnline: aguardandoPagamento,
      atendimentosDeDiasPassadosSemConcluir: semConcluir,
      estoqueBaixo: produtos.filter((p) => p.quantidade > 0 && p.quantidade <= p.estoqueMinimo).map((p) => `${p.nome} (${p.quantidade})`),
      esgotados: produtos.filter((p) => p.quantidade <= 0).map((p) => p.nome),
    },
  };
}

/** Faturamento do mes ate `ate`, media por dia de funcionamento e projecao (estimativa). */
async function mesAteAgora(ate: string) {
  const cfg = await obterConfiguracao();
  const ini = ate.slice(0, 8) + '01';
  const fimMes = addDays(addDays(ini, 32).slice(0, 8) + '01', -1);
  const aberto = (d: string) => !cfg.closedDays.includes(dow(d));
  let passados = 0, total = 0;
  for (let d = ini; d <= fimMes; d = addDays(d, 1)) if (aberto(d)) { total++; if (d <= ate) passados++; }
  const { fat } = await periodo(ini, ate);
  return {
    acumuladoNoMes: r$(fat),
    diasDeFuncionamento: { passados, restantes: total - passados, total },
    mediaPorDia: passados ? r$(Math.round(fat / passados)) : null,
    projecaoDoMes: passados ? `${r$(Math.round((fat / passados) * total))} (estimativa pela média dos dias que já passaram)` : null,
  };
}

export type TipoRelatorio = 'diario' | 'semanal' | 'mensal';

/** Dados do relatorio: diario = ontem (+ hoje previsto), semanal = semana passada (seg a dom), mensal = mes passado. */
export async function dadosRelatorio(tipo: TipoRelatorio) {
  const T = hoje();
  if (tipo === 'diario') {
    const D = addDays(T, -1);
    const [dia, antes, semanaPassada, mes, hojePrev] = await Promise.all([consolidado(D, D), consolidado(addDays(D, -1), addDays(D, -1)), consolidado(addDays(D, -7), addDays(D, -7)), mesAteAgora(D), previsaoDoDia(T)]);
    return {
      tipo, referente: `${DIAS[dow(D)]}, ${fDM(D)}`, dia,
      comparacao: {
        diaAnterior: { dia: fDM(addDays(D, -1)), faturamento: antes.faturamentoServicos, atendimentos: antes.agendamentos.concluidos, variacaoPct: pct(dia.faturamentoServicosCentavos, antes.faturamentoServicosCentavos) },
        mesmoDiaSemanaPassada: { dia: fDM(addDays(D, -7)), faturamento: semanaPassada.faturamentoServicos, atendimentos: semanaPassada.agendamentos.concluidos, variacaoPct: pct(dia.faturamentoServicosCentavos, semanaPassada.faturamentoServicosCentavos) },
      },
      mes, hoje: hojePrev, indisponivel: INDISPONIVEL,
    };
  }
  if (tipo === 'semanal') {
    const seg = addDays(T, -((dow(T) + 6) % 7) - 7);
    const dom = addDays(seg, 6);
    const [sem, antes] = await Promise.all([consolidado(seg, dom), consolidado(addDays(seg, -7), addDays(dom, -7))]);
    return { tipo, referente: `${fDM(seg)} a ${fDM(dom)}`, periodo: sem, semanaAnterior: { faturamento: antes.faturamentoServicos, atendimentos: antes.agendamentos.concluidos, clientes: antes.clientes.atendidosUnicos, variacaoPct: pct(sem.faturamentoServicosCentavos, antes.faturamentoServicosCentavos) }, indisponivel: INDISPONIVEL };
  }
  const fim = addDays(T.slice(0, 8) + '01', -1);
  const ini = fim.slice(0, 8) + '01';
  const fimAnt = addDays(ini, -1);
  const [mes, antes] = await Promise.all([consolidado(ini, fim), consolidado(fimAnt.slice(0, 8) + '01', fimAnt)]);
  return { tipo, referente: `${fDM(ini)} a ${fDM(fim)}`, periodo: mes, mesAnterior: { faturamento: antes.faturamentoServicos, atendimentos: antes.agendamentos.concluidos, clientes: antes.clientes.atendidosUnicos, variacaoPct: pct(mes.faturamentoServicosCentavos, antes.faturamentoServicosCentavos) }, indisponivel: INDISPONIVEL };
}
