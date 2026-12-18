// Assistente pessoal do dono no WhatsApp (o "Agente de Gestao" do SMG Agendamentos, adaptado).
// Os numeros do dono (gestao > Atendente IA) falam com ele em vez do atendente de clientes.
// Consulta agenda, faturamento, clientes, estoque e pagamentos e faz acoes da agenda com confirmacao.
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { addDays, diffDays, dow, fDM, hoje, agoraMin, tstr, DATA_RE, HORA_RE } from '../lib/datas';
import { obterConfiguracao } from '../services/configuracao.service';
import * as agenda from '../services/agenda.service';
import * as catalogo from '../services/catalogo.service';
import * as estoqueSvc from '../services/estoque.service';
import { atualizarClienteEquipe, gerarCodigoCliente } from '../services/clientes.service';
import { Ferramenta, gerarResposta } from './cliente-openai';
import { brl, DIAS, semAcento, variantesTelefone } from './ferramentas';
import { calendario, configEfetiva, formatoWhatsApp, historico, quebrar } from './atendente';
import { dadosRelatorio, previsaoDoDia, type TipoRelatorio } from './relatorio';
import { precosComCombo } from '../lib/combo';

const reais = (c: number) => c / 100;
const dataBr = (iso: string) => `${DIAS[dow(iso)]}, ${fDM(iso)}`;
const fone = (t: string | null) => (t ? t.replace(/^(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3') : 'sem telefone');
const STATUS: Record<string, string> = { agendado: 'agendado', confirmado: 'confirmado', concluido: 'concluído', cancelado: 'cancelado' };
const PAG: Record<string, string> = { pendente: 'aguardando pagamento online', pago: 'pago online', expirado: 'pagamento expirou', nao_exigido: 'paga na barbearia', cancelado: 'cobrança cancelada', estornado: 'estornado' };

export function ehDono(numeros: string[], telefone: string) {
  const v = variantesTelefone(telefone);
  return numeros.some((n) => v.includes(n));
}

async function idsDeServicos(lista: unknown) {
  let nomes = (Array.isArray(lista) ? lista : [lista]).map(String).filter(Boolean);
  const servicos = await prisma.servico.findMany({ where: { ativo: true }, select: { id: true, nome: true } });
  // "Corte masculino" + "Penteado" quando o catalogo tem "Corte masculino + penteado": junta (a IA separava e cobrava o penteado a mais)
  const juntos: string[] = [];
  for (let i = 0; i < nomes.length; i++) {
    const par = i + 1 < nomes.length ? servicos.find((x) => semAcento(x.nome) === semAcento(`${nomes[i]} + ${nomes[i + 1]}`)) : null;
    if (par) { juntos.push(par.nome); i++; } else juntos.push(nomes[i]);
  }
  nomes = juntos;
  const ids: string[] = [], naoAchados: string[] = [];
  for (const v of nomes) {
    const alvo = semAcento(v);
    const a = servicos.find((x) => x.id === v) || servicos.find((x) => semAcento(x.nome) === alvo) || servicos.find((x) => semAcento(x.nome).includes(alvo));
    // so nome exato ou trecho do nome: "corte com barba" nao vira "Corte masculino" (a barba sumia)
    if (a) ids.push(a.id); else naoAchados.push(v);
  }
  return { ids: [...new Set(ids)], naoAchados, nomes: servicos };
}
// soma dos servicos com o combo (barba com corte) aplicado, igual ao que a agenda grava
async function precoComCombo(ids: string[]) {
  const ss = await prisma.servico.findMany({ where: { id: { in: ids } }, select: { id: true, nome: true, precoCentavos: true, precoComCorteCentavos: true } });
  const ordem = ids.map((id) => ss.find((s) => s.id === id)!).filter(Boolean);
  return precosComCombo(ordem).reduce((t, p) => t + p, 0);
}
async function pro(v: unknown) {
  const s = semAcento(v);
  if (!s) return null;
  const pros = await prisma.profissional.findMany({ where: { ativo: true }, select: { id: true, nome: true } });
  return pros.find((x) => x.id === v) || pros.find((x) => semAcento(x.nome) === s) || pros.find((x) => semAcento(x.nome).includes(s)) || null;
}
// periodo em datas AAAA-MM-DD: hoje, ontem, semana (7 dias), mes (do dia 1 ate hoje), mes_passado
function periodo(p: string | undefined, de?: string, ate?: string) {
  const T = hoje();
  if (de && DATA_RE.test(de)) return { de, ate: ate && DATA_RE.test(ate) ? ate : de, rotulo: `${fDM(de)} a ${fDM(ate && DATA_RE.test(ate) ? ate : de)}` };
  switch (p) {
    case 'ontem': return { de: addDays(T, -1), ate: addDays(T, -1), rotulo: 'ontem' };
    case 'semana': return { de: addDays(T, -6), ate: T, rotulo: 'últimos 7 dias' };
    case 'mes': return { de: T.slice(0, 8) + '01', ate: T, rotulo: 'este mês' };
    case 'mes_passado': {
      const fim = addDays(T.slice(0, 8) + '01', -1);
      return { de: fim.slice(0, 8) + '01', ate: fim, rotulo: 'mês passado' };
    }
    default: return { de: T, ate: T, rotulo: 'hoje' };
  }
}
async function numeros(de: string, ate: string) {
  const ags = await prisma.agendamento.findMany({
    where: { data: { gte: de, lte: ate }, status: { not: 'cancelado' } },
    select: { status: true, precoCentavos: true, descontoCentavos: true, profissional: { select: { nome: true } }, itens: { select: { nome: true } } },
  });
  const feitos = ags.filter((a) => a.status === 'concluido');
  const total = feitos.reduce((s, a) => s + a.precoCentavos - a.descontoCentavos, 0);
  const porBarbeiro = new Map<string, { atendimentos: number; total: number }>();
  for (const a of feitos) {
    const b = porBarbeiro.get(a.profissional.nome) || { atendimentos: 0, total: 0 };
    b.atendimentos++; b.total += a.precoCentavos - a.descontoCentavos;
    porBarbeiro.set(a.profissional.nome, b);
  }
  const servicos = new Map<string, number>();
  for (const a of feitos) for (const i of a.itens) servicos.set(i.nome, (servicos.get(i.nome) || 0) + 1);
  const [i0, i1] = [new Date(`${de}T03:00:00Z`), new Date(`${addDays(ate, 1)}T03:00:00Z`)];
  const bar = await prisma.pedidoBar.findMany({ where: { criadoEm: { gte: i0, lt: i1 }, status: { not: 'cancelado' } }, select: { totalCentavos: true } });
  return {
    atendimentosConcluidos: feitos.length,
    aindaNaoConcluidos: ags.length - feitos.length,
    faturamentoServicos: total,
    ticketMedio: feitos.length ? Math.round(total / feitos.length) : 0,
    porBarbeiro: [...porBarbeiro].sort((a, b) => b[1].total - a[1].total).map(([nome, b]) => ({ barbeiro: nome, atendimentos: b.atendimentos, total: brl(reais(b.total)) })),
    servicosMaisFeitos: [...servicos].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([nome, n]) => `${nome} (${n})`),
    pedidosBar: bar.length,
    faturamentoBar: bar.reduce((s, p) => s + p.totalCentavos, 0),
  };
}
// acha o agendamento pelo id ou por cliente + data (+ hora); mais de um = pede para escolher
async function acharAgendamento(inp: { agendamento_id?: string; cliente?: string; data?: string; hora?: string }) {
  const include = { cliente: { select: { nome: true, telefone: true } }, profissional: { select: { nome: true } }, itens: { select: { nome: true } } } as const;
  if (inp.agendamento_id) {
    const a = await prisma.agendamento.findUnique({ where: { id: inp.agendamento_id }, include });
    if (a) return { a };
  }
  if (!inp.cliente) return { erro: 'Diga de qual cliente (e o dia) é o atendimento.' };
  const alvo = semAcento(inp.cliente);
  const lista = (await prisma.agendamento.findMany({
    where: { data: inp.data && DATA_RE.test(inp.data) ? inp.data : { gte: addDays(hoje(), -1) }, status: { not: 'cancelado' }, ...(inp.hora && HORA_RE.test(inp.hora) ? { hora: inp.hora } : {}) },
    include, orderBy: [{ data: 'asc' }, { hora: 'asc' }], take: 300,
  })).filter((a) => semAcento(a.cliente.nome).includes(alvo));
  if (!lista.length) return { erro: `Não achei agendamento de "${inp.cliente}"${inp.data ? ` em ${fDM(inp.data)}` : ''}. Se o cliente foi atendido sem agendamento, use criar_agendamento com ja_atendido=true e a hora de agora (com o mesmo protocolo de confirmação).` };
  if (lista.length > 1) return { erro: 'Achei mais de um. Pergunte qual.', opcoes: lista.slice(0, 6).map(resumo) };
  return { a: lista[0] };
}
type AgComTudo = { id: string; data: string; hora: string; status: string; faltou: boolean; pagamentoStatus: string; precoCentavos: number; descontoCentavos: number; origem: string; cliente: { nome: string; telefone: string | null }; profissional: { nome: string }; itens: { nome: string }[] };
const resumo = (a: AgComTudo) => ({
  agendamento_id: a.id, dia: dataBr(a.data), hora: a.hora, cliente: a.cliente.nome, telefone: fone(a.cliente.telefone),
  servicos: a.itens.map((i) => i.nome).join(' + '), barbeiro: a.profissional.nome, status: a.status === 'cancelado' && a.faltou ? 'não compareceu' : STATUS[a.status] || a.status,
  pagamento: PAG[a.pagamentoStatus] || a.pagamentoStatus, valor: brl(reais(a.precoCentavos - a.descontoCentavos)),
});

const NOMES_DIAS = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];
const diaNum = (v: unknown) => {
  const s = semAcento(v);
  const i = NOMES_DIAS.findIndex((d) => s.startsWith(d.slice(0, 3)));
  return i >= 0 ? i : null;
};
const erroDe = (e: unknown) => {
  const z = e as { issues?: { message: string }[]; message?: string };
  return z.issues?.length ? z.issues.map((i) => i.message).join('; ') : z.message || 'Não deu certo.';
};
// "todos", "todos os barbeiros", "todo mundo" = todos os barbeiros ativos
const TODOS_RE = /^(tod(o|a)s?|todo mundo|geral)( os| as)?( barbeiros| funcionarios| profissionais)?$/i;
async function servicoPorNome(v: unknown) {
  const alvo = semAcento(v);
  const lista = await prisma.servico.findMany({ where: { ativo: true }, select: { id: true, nome: true, precoCentavos: true, precoComCorteCentavos: true, duracaoMin: true, visivel: true, profissionais: { select: { id: true, nome: true } } } });
  const iguais = lista.filter((x) => semAcento(x.nome) === alvo);
  if (iguais.length) return { s: iguais[0] };
  const parecidos = lista.filter((x) => semAcento(x.nome).includes(alvo) || alvo.includes(semAcento(x.nome)));
  if (parecidos.length === 1) return { s: parecidos[0] };
  return { erro: parecidos.length ? 'Achei mais de um serviço com esse nome. Pergunte qual.' : `Não achei o serviço "${v}".`, opcoes: parecidos.slice(0, 8).map((x) => x.nome) };
}

// Consulta livre (so leitura) para o que as outras ferramentas nao cobrem: "quantos clientes temos",
// "quem mais gastou", "quantos cortes em novembro". Roda como o papel assistente_leitura (migration
// 20261217190000): sem usuarios, chaves, tokens, senhas nem codigos de acesso.
const ESQUEMA = [
  'Postgres. Nomes de coluna em camelCase entre aspas duplas. Dinheiro: as colunas *Centavos estão em centavos; converta NO SQL e devolva em reais com alias reais (ex.: round(sum("precoCentavos" - "descontoCentavos") / 100.0, 2) AS reais). Faturamento = agendamentos com status concluido. Datas de agendamento são texto AAAA-MM-DD e hora HH:MM; criadoEm é timestamp UTC (Brasília = UTC-3).',
  'clientes(id, nome, telefone, email, codigo, "walletGoogleEm", "criadoEm") -- base de clientes cadastrados',
  'agendamentos(id, "clienteId", "profissionalId", data, hora, "duracaoMin", "precoCentavos", "descontoCentavos", status [agendado|confirmado|concluido|cancelado], faltou, origem [site|balcao|ia], "pagamentoStatus" [nao_exigido|pendente|pago|expirado|cancelado|estornado], "pagoEm", "concluidoEm", "criadoEm", "posVendaStatus" [enviado|falhou|junto|sem_whatsapp; null = ainda não], "posVendaEm", "posVendaNota" [1 a 5, nota do cliente no pós-venda], "posVendaComentario", "posVendaRespostaEm")',
  'agendamento_servicos(id, "agendamentoId", "servicoId", nome, "duracaoMin", "precoCentavos")',
  'servicos(id, nome, "categoriaId", "duracaoMin", "precoCentavos", visivel, ativo)  categorias(id, nome)',
  'profissionais(id, nome, ativo, folgas int[] 0=domingo)',
  'produtos(id, nome, "precoCentavos", "custoCentavos", quantidade, "estoqueMinimo", vitrine [casa|celular|barbearia], categoria, ativo)',
  'movimentos_estoque(id, "produtoId", tipo [entrada|venda|ajuste], quantidade, "saldoApos", "valorCentavos", motivo, "criadoEm")',
  'pedidos_bar(id, numero, nome, itens json, "totalCentavos", status [novo|preparando|entregue|cancelado], "clienteId", "pagamentoStatus", "criadoEm")  cardapio_itens(id, nome, categoria, "precoCentavos", ativo)',
  'movimentos_pontos(id, "clienteId", tipo, pontos, "criadoEm")  indicacoes(id, "indicadorId", "indicadoId", status)  vouchers(id, "clienteId", titulo, "valorCentavos", status)',
  'conversas(id, telefone, canal [whatsapp|assistente|teste], "clienteId", "nomeContato", escalonada, "ultimaMensagemEm")',
  'mensagens_whatsapp(id, "conversaId", telefone, "nomeContato", "clienteId", autor [CLIENTE|IA|HUMANO], texto, "criadoEm") -- USE ESTA para mensagens do WhatsApp de clientes (CLIENTE = o cliente escreveu). mensagens_conversa tem também o assistente do dono e os testes.',
  'usuarios(id, nome, email, perfil, ativo, "criadoEm") -- quem tem login na gestão (equipe). Barbeiro da agenda é profissionais.',
  'configuracoes, cardapio_itens, agente_ia (sem as chaves): para outras colunas consulte information_schema.columns',
].join('\n');
// so leitura e o banco que garante (papel assistente_leitura + READ ONLY); aqui so tira catalogo do Postgres
const BLOQUEADO = /\bpg_\w+/i;
const jsonSeguro = (v: unknown): unknown =>
  typeof v === 'bigint' ? Number(v) : v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.map(jsonSeguro)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, jsonSeguro(x)])) : v;

function ferramentas(): Ferramenta[] {
  return [
    {
      name: 'consultar_dados',
      description:
        'Consulta livre no banco do sistema de gestão, SÓ LEITURA (um SELECT do Postgres), para qualquer número que as outras ferramentas não trazem: total de clientes cadastrados, clientes novos no mês, quem mais gastou, quantos atendimentos por serviço num período, ranking, etc. ' +
        'Escreva um único SELECT (ou WITH ... SELECT). Pode ler qualquer tabela e coluna, menos senhas e chaves; se não souber a coluna, consulte information_schema.columns (table_schema = \'public\'). Prefira count/sum/group by. Até 200 linhas voltam.\n' + ESQUEMA,
      schema: z.object({ sql: z.string().min(10).max(4000), objetivo: z.string().describe('O que o dono perguntou, em uma frase') }),
      handler: async (inp) => {
        const sql = String(inp.sql).trim().replace(/;+\s*$/, '');
        if (!/^(select|with)\b/i.test(sql) || sql.includes(';')) return { ok: false, error: 'Só um SELECT por vez.' };
        if (BLOQUEADO.test(sql)) return { ok: false, error: 'Esses dados (senhas, chaves, usuários, mensagens) não podem ser consultados.' };
        try {
          const linhas = await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
            await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '8s'");
            await tx.$executeRawUnsafe('SET LOCAL ROLE assistente_leitura');
            return tx.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM (${sql}) AS consulta LIMIT 200`);
          });
          return { ok: true, linhas: jsonSeguro(linhas), obs: 'Colunas com alias reais já estão em R$ (não divida de novo); só colunas cruas *Centavos estão em centavos.' };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return { ok: false, error: /permission denied/i.test(msg) ? 'Essa coluna é de senha ou chave e não pode ser lida. Liste as colunas que precisa (sem SELECT * nessa tabela).' : `A consulta deu erro: ${msg.slice(-300)}. Corrija e tente de novo.` };
        }
      },
    },
    {
      name: 'cadastrar_cliente',
      description: 'Cadastra um cliente novo (nome e, se tiver, telefone com DDD e e-mail).',
      schema: z.object({ nome: z.string().min(3), telefone: z.string().optional(), email: z.string().optional(), confirmado: z.boolean().optional() }),
      handler: async (inp) => {
        const tel = String(inp.telefone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
        if (tel && !/^\d{10,11}$/.test(tel)) return { ok: false, error: 'Telefone inválido: precisa do DDD (10 ou 11 dígitos).' };
        if (tel) {
          const ja = await prisma.cliente.findFirst({ where: { telefone: { in: variantesTelefone(tel) } } });
          if (ja) return { ok: false, error: `Esse telefone já é do cliente ${ja.nome}.` };
        }
        const resumo = { cliente: String(inp.nome).trim(), telefone: tel ? fone(tel) : 'sem telefone', email: inp.email || 'sem e-mail' };
        if (!inp.confirmado) return { ok: true, precisaConfirmar: true, resumo, instrucao: 'Mostre o resumo e pergunte se pode cadastrar. Só com o sim chame de novo com confirmado=true.' };
        const c = await prisma.cliente.create({ data: { nome: String(inp.nome).trim(), telefone: tel || null, email: inp.email ? String(inp.email).trim() : null, codigo: await gerarCodigoCliente(prisma) } });
        return { ok: true, cadastrado: { ...resumo, cliente: c.nome } };
      },
    },
    {
      name: 'alterar_cliente',
      description: 'Corrige nome, telefone ou e-mail de um cliente (ache pelo nome ou telefone).',
      schema: z.object({ cliente: z.string().min(2), novo_nome: z.string().min(3).optional(), novo_telefone: z.string().optional(), novo_email: z.string().optional(), confirmado: z.boolean().optional() }),
      handler: async (inp) => {
        const q = String(inp.cliente).trim();
        const dig = q.replace(/\D/g, '');
        const achados = dig.length >= 8
          ? await prisma.cliente.findMany({ where: { telefone: { contains: dig.slice(-8) } }, take: 5 })
          : (await prisma.cliente.findMany({ take: 5000 })).filter((c) => semAcento(c.nome).includes(semAcento(q))).slice(0, 6);
        if (!achados.length) return { ok: false, error: `Não achei o cliente "${q}".` };
        if (achados.length > 1) return { ok: false, error: 'Achei mais de um. Pergunte qual (nome completo ou telefone).', opcoes: achados.map((c) => `${c.nome} ${fone(c.telefone)}`) };
        const c = achados[0];
        const tel = inp.novo_telefone ? String(inp.novo_telefone).replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '') : c.telefone;
        if (!tel) return { ok: false, error: 'Esse cliente não tem telefone: peça o telefone com DDD para salvar a alteração.' };
        const antes = { nome: c.nome, telefone: fone(c.telefone), email: c.email || 'sem e-mail' };
        const depois = { nome: inp.novo_nome ? String(inp.novo_nome).trim() : c.nome, telefone: fone(tel), email: inp.novo_email !== undefined ? String(inp.novo_email).trim() || 'sem e-mail' : antes.email };
        if (!inp.confirmado) return { ok: true, precisaConfirmar: true, antes, depois, instrucao: 'Mostre o antes e o depois e pergunte se pode alterar. Só com o sim chame de novo com confirmado=true.' };
        try {
          await atualizarClienteEquipe(c.id, { name: depois.nome, phone: tel, email: depois.email === 'sem e-mail' ? '' : depois.email });
        } catch (e) {
          return { ok: false, error: erroDe(e) };
        }
        return { ok: true, alterado: depois };
      },
    },
    {
      name: 'cadastrar_produto',
      description: 'Cadastra um produto novo para vender (nome, preço de venda, quantidade em estoque, custo e onde aparece: barbearia, casa ou celular).',
      schema: z.object({
        nome: z.string().min(2), preco: z.number().min(0).describe('Preço de venda em reais'), quantidade: z.number().int().min(0).optional().describe("Unidades que a barbearia tem agora (ex.: 'chegaram 10' = 10)"),
        custo: z.number().min(0).optional(), onde: z.enum(['barbearia', 'casa', 'celular']).optional().describe('padrão: barbearia'), confirmado: z.boolean().optional(),
      }),
      handler: async (inp) => {
        const resumo = { produto: String(inp.nome).trim(), preco: brl(Number(inp.preco)), quantidade: Number(inp.quantidade || 0), custo: inp.custo !== undefined ? brl(Number(inp.custo)) : 'não informado', vitrine: inp.onde || 'barbearia' };
        if (!inp.confirmado) return { ok: true, precisaConfirmar: true, resumo, instrucao: 'Mostre o resumo e pergunte se pode cadastrar. Só com o sim chame de novo com confirmado=true.' };
        try {
          await estoqueSvc.criarProduto({ name: resumo.produto, price: Number(inp.preco), cost: Number(inp.custo || 0), qty: resumo.quantidade, shelf: resumo.vitrine }, undefined as unknown as string);
        } catch (e) {
          return { ok: false, error: erroDe(e) };
        }
        return { ok: true, cadastrado: resumo };
      },
    },
    {
      name: 'alterar_produto',
      description: 'Muda um produto: preço, custo, nome, entrada de mercadoria (soma ao estoque), contagem (acerta o estoque para o número contado), venda no balcão (baixa no estoque) ou desativar.',
      schema: z.object({
        produto: z.string().min(2), novo_preco: z.number().min(0).optional(), novo_custo: z.number().min(0).optional(), novo_nome: z.string().min(2).optional(),
        entrada: z.number().int().min(1).optional().describe('Unidades que chegaram'), contagem: z.number().int().min(0).optional().describe('Quantidade contada na prateleira'),
        venda: z.number().int().min(1).optional().describe('Unidades vendidas no balcão'), desativar: z.boolean().optional(), confirmado: z.boolean().optional(),
      }),
      handler: async (inp) => {
        const alvo = semAcento(inp.produto);
        const ps = (await prisma.produto.findMany({ where: { ativo: true } })).filter((p) => semAcento(p.nome).includes(alvo));
        const p = ps.find((x) => semAcento(x.nome) === alvo) || (ps.length === 1 ? ps[0] : null);
        if (!p) return { ok: false, error: ps.length ? 'Achei mais de um produto. Pergunte qual.' : `Não achei o produto "${inp.produto}".`, opcoes: ps.slice(0, 8).map((x) => x.nome) };
        const antes = { produto: p.nome, preco: brl(reais(p.precoCentavos)), custo: brl(reais(p.custoCentavos)), estoque: p.quantidade };
        const depois = {
          produto: inp.novo_nome ? String(inp.novo_nome) : p.nome,
          preco: inp.novo_preco !== undefined ? brl(Number(inp.novo_preco)) : antes.preco,
          custo: inp.novo_custo !== undefined ? brl(Number(inp.novo_custo)) : antes.custo,
          estoque: inp.contagem !== undefined ? Number(inp.contagem) : p.quantidade + Number(inp.entrada || 0) - Number(inp.venda || 0),
          ...(inp.desativar ? { situacao: 'desativado (sai da lista, histórico fica)' } : {}),
        };
        if (depois.estoque < 0) return { ok: false, error: `Estoque insuficiente: há ${p.quantidade}.` };
        if (!inp.confirmado) return { ok: true, precisaConfirmar: true, antes, depois, instrucao: 'Mostre o antes e o depois e pergunte se pode. Só com o sim chame de novo com confirmado=true.' };
        try {
          if (inp.desativar) await estoqueSvc.removerProduto(p.id);
          else {
            if (inp.novo_nome || inp.novo_preco !== undefined || inp.novo_custo !== undefined) {
              await estoqueSvc.atualizarProduto(p.id, { ...(inp.novo_nome ? { name: String(inp.novo_nome) } : {}), ...(inp.novo_preco !== undefined ? { price: Number(inp.novo_preco) } : {}), ...(inp.novo_custo !== undefined ? { cost: Number(inp.novo_custo) } : {}) });
            }
            const sem = undefined as unknown as string;
            if (inp.entrada) await estoqueSvc.movimentar(p.id, { type: 'entrada', qty: Number(inp.entrada), reason: 'Entrada pelo assistente do WhatsApp' }, sem);
            if (inp.venda) await estoqueSvc.movimentar(p.id, { type: 'venda', qty: Number(inp.venda), reason: 'Venda registrada pelo assistente do WhatsApp' }, sem);
            if (inp.contagem !== undefined && Number(inp.contagem) !== p.quantidade) await estoqueSvc.movimentar(p.id, { type: 'ajuste', count: Number(inp.contagem), reason: 'Contagem pelo assistente do WhatsApp' }, sem);
          }
        } catch (e) {
          return { ok: false, error: erroDe(e) };
        }
        return { ok: true, alterado: depois };
      },
    },
    {
      name: 'servicos_e_barbeiros',
      description: 'Lista os serviços (preço, duração, se aparece no site e quem faz) e os barbeiros ativos (folgas e serviços). Use antes de alterar e para "quanto está o corte", "quem faz barba".',
      schema: z.object({ busca: z.string().optional() }),
      handler: async (inp) => {
        const [servs, pros] = await Promise.all([
          prisma.servico.findMany({ where: { ativo: true }, orderBy: [{ ordem: 'asc' }, { nome: 'asc' }], select: { nome: true, precoCentavos: true, precoComCorteCentavos: true, duracaoMin: true, visivel: true, profissionais: { where: { ativo: true }, select: { nome: true } } } }),
          prisma.profissional.findMany({ where: { ativo: true }, orderBy: { ordem: 'asc' }, select: { nome: true, folgas: true, servicos: { where: { ativo: true }, select: { nome: true } } } }),
        ]);
        const f = (n: string) => !inp.busca || semAcento(n).includes(semAcento(inp.busca));
        return {
          ok: true,
          servicos: servs.filter((s) => f(s.nome)).map((s) => ({ servico: s.nome, preco: brl(reais(s.precoCentavos)), ...(s.precoComCorteCentavos != null ? { precoJuntoComCorte: brl(reais(s.precoComCorteCentavos)) } : {}), duracaoMin: s.duracaoMin, noSite: s.visivel ? 'sim' : 'oculto', barbeiros: s.profissionais.map((p) => p.nome).join(', ') })),
          combo: 'Serviço com precoJuntoComCorte sai por esse preço quando o atendimento tem qualquer corte (ex.: corte + barba). O sistema aplica sozinho.',
          barbeiros: pros.map((p) => ({ barbeiro: p.nome, folgas: p.folgas.map((d) => DIAS[d]).join(', ') || 'nenhuma', servicos: p.servicos.length })),
        };
      },
    },
    {
      name: 'alterar_servico',
      description:
        'Altera um serviço do catálogo (vale no site e no agendamento na hora): preço, duração, nome, se aparece no site e quais barbeiros fazem.',
      schema: z.object({
        servico: z.string().min(2),
        novo_preco: z.number().positive().optional().describe('Em reais, ex.: 45 ou 52.5'),
        preco_com_corte: z.number().min(0).nullable().optional().describe('Preço quando vem junto com um corte (combo). null = tirar o preço de combo'),
        nova_duracao_min: z.number().int().min(5).max(480).optional(),
        novo_nome: z.string().min(2).optional(),
        aparece_no_site: z.boolean().optional(),
        barbeiros: z.array(z.string()).optional().describe('Lista COMPLETA de quem passa a fazer o serviço; ["todos"] = todos os barbeiros ativos'),
        remover: z.boolean().optional().describe('true = excluir o serviço do catálogo (sai do site; o histórico fica)'),
        confirmado: z.boolean().optional(),
      }),
      handler: async (inp) => {
        const r = await servicoPorNome(inp.servico);
        if (!r.s) return { ok: false, error: `${r.erro} Se é um serviço novo, use cadastrar_servico.`, opcoes: r.opcoes };
        const s = r.s;
        if (inp.remover) {
          const resumoRem = { servico: s.nome, preco: brl(reais(s.precoCentavos)), acao: 'excluir do catálogo (sai do site e do agendamento; o histórico continua)' };
          if (!inp.confirmado) return { ok: true, precisaConfirmar: true, resumo: resumoRem, instrucao: 'Mostre qual serviço vai ser excluído e pergunte se pode. Só com o sim chame de novo com confirmado=true.' };
          try {
            await catalogo.removerServico(s.id);
          } catch (e) {
            return { ok: false, error: erroDe(e) };
          }
          return { ok: true, excluido: resumoRem };
        }
        if (inp.novo_nome && semAcento(inp.novo_nome) !== semAcento(s.nome)) {
          const outro = await prisma.servico.findFirst({ where: { ativo: true, nome: { equals: String(inp.novo_nome).trim(), mode: 'insensitive' } }, select: { nome: true } });
          if (outro) return { ok: false, error: `Já existe o serviço "${outro.nome}". Se o dono quer que este passe a ter esse nome, primeiro exclua o outro (alterar_servico com remover=true no "${outro.nome}", com confirmação) e depois renomeie este.` };
        }
        let proIds: string[] | undefined;
        let nomesPros: string | undefined;
        if (Array.isArray(inp.barbeiros)) {
          const arr = inp.barbeiros as string[];
          // "o Matheus e todos os outros" = todos
          const lista = arr.some((b) => TODOS_RE.test(semAcento(b)) || /todos/.test(semAcento(b))) ? [] : arr;
          const achados = lista.length ? await Promise.all(lista.map((b) => pro(b))) : await prisma.profissional.findMany({ where: { ativo: true }, select: { id: true, nome: true } });
          const faltou = lista.filter((_, i) => !achados[i]);
          if (faltou.length) return { ok: false, error: `Barbeiro não encontrado: ${faltou.join(', ')}.` };
          proIds = [...new Set(achados.map((p) => p!.id))];
          nomesPros = [...new Set(achados.map((p) => p!.nome))].join(', ');
        }
        const antes = { servico: s.nome, preco: brl(reais(s.precoCentavos)), precoComCorte: s.precoComCorteCentavos != null ? brl(reais(s.precoComCorteCentavos)) : 'sem combo', duracaoMin: s.duracaoMin, noSite: s.visivel ? 'sim' : 'oculto', barbeiros: s.profissionais.map((p) => p.nome).join(', ') };
        const depois = {
          ...antes,
          ...(inp.novo_nome ? { servico: String(inp.novo_nome) } : {}),
          ...(inp.novo_preco !== undefined ? { preco: brl(Number(inp.novo_preco)) } : {}),
          ...(inp.preco_com_corte !== undefined ? { precoComCorte: inp.preco_com_corte === null ? 'sem combo' : brl(Number(inp.preco_com_corte)) } : {}),
          ...(inp.nova_duracao_min !== undefined ? { duracaoMin: Number(inp.nova_duracao_min) } : {}),
          ...(inp.aparece_no_site !== undefined ? { noSite: inp.aparece_no_site ? 'sim' : 'oculto' } : {}),
          ...(nomesPros ? { barbeiros: nomesPros } : {}),
        };
        if (JSON.stringify(antes) === JSON.stringify(depois)) return { ok: false, error: 'Nada para mudar: diga o que alterar (preço, duração, nome, site ou barbeiros).' };
        if (!inp.confirmado) return { ok: true, precisaConfirmar: true, antes, depois, instrucao: 'Mostre o antes e o depois e pergunte se pode alterar. Só com o sim chame de novo com confirmado=true.' };
        try {
          await catalogo.atualizarServico(s.id, {
            ...(inp.novo_nome ? { name: String(inp.novo_nome) } : {}),
            ...(inp.novo_preco !== undefined ? { price: Number(inp.novo_preco) } : {}),
            ...(inp.preco_com_corte !== undefined ? { comboPrice: inp.preco_com_corte === null ? null : Number(inp.preco_com_corte) } : {}),
            ...(inp.nova_duracao_min !== undefined ? { dur: Number(inp.nova_duracao_min) } : {}),
            ...(inp.aparece_no_site !== undefined ? { visible: Boolean(inp.aparece_no_site) } : {}),
            ...(proIds ? { proIds } : {}),
          });
        } catch (e) {
          return { ok: false, error: erroDe(e) };
        }
        return { ok: true, alterado: depois, obs: 'Já vale no site e nos próximos agendamentos. Horários já marcados mantêm o preço da reserva.' };
      },
    },
    {
      name: 'cadastrar_servico',
      description:
        'Cria um SERVIÇO novo no catálogo (algo que o barbeiro faz: hidratação, platinado, luzes...), que aparece no site e na agenda. ' +
        'Não confunda com produto (cadastrar_produto é para o que se vende no balcão).',
      schema: z.object({
        nome: z.string().min(2),
        preco: z.number().min(0).describe('Em reais'),
        duracao_min: z.number().int().min(5).max(240).optional().describe('padrão 30'),
        barbeiros: z.array(z.string()).optional().describe('Quem faz. Vazio ou ["todos"] = todos os barbeiros ativos'),
        aparece_no_site: z.boolean().optional().describe('padrão true'),
        categoria: z.string().optional().describe('Cabelo, Barba ou Cuidados (padrão: Cabelo)'),
        preco_com_corte: z.number().min(0).optional().describe('Preço quando vem junto com um corte (combo), se tiver'),
        confirmado: z.boolean().optional(),
      }),
      handler: async (inp) => {
        const nome = String(inp.nome).trim();
        const ja = await prisma.servico.findFirst({ where: { ativo: true, nome: { equals: nome, mode: 'insensitive' } }, select: { nome: true, precoCentavos: true } });
        if (ja) return { ok: false, error: `O serviço "${ja.nome}" já existe (${brl(reais(ja.precoCentavos))}). Para mudar preço, duração ou quem faz, use alterar_servico.` };
        const cats = await prisma.categoria.findMany({ orderBy: { ordem: 'asc' } });
        const cat = (inp.categoria ? cats.find((c) => semAcento(c.nome) === semAcento(inp.categoria) || semAcento(c.id) === semAcento(inp.categoria)) : undefined) || cats.find((c) => c.id === 'cabelo') || cats[0];
        if (!cat) return { ok: false, error: 'Não há categoria cadastrada.' };
        const arrB = Array.isArray(inp.barbeiros) ? (inp.barbeiros as string[]) : [];
        const lista = arrB.some((x) => TODOS_RE.test(semAcento(x)) || /todos/.test(semAcento(x))) ? [] : arrB;
        let pros: { id: string; nome: string }[];
        if (lista.length) {
          const achados = await Promise.all(lista.map((b) => pro(b)));
          const faltou = lista.filter((_, i) => !achados[i]);
          if (faltou.length) return { ok: false, error: `Barbeiro não encontrado: ${faltou.join(', ')}.` };
          pros = [...new Map(achados.map((p) => [p!.id, { id: p!.id, nome: p!.nome }] as [string, { id: string; nome: string }])).values()];
        } else {
          pros = await prisma.profissional.findMany({ where: { ativo: true }, select: { id: true, nome: true } });
        }
        const resumo = {
          servico: nome, preco: brl(Number(inp.preco)), duracaoMin: Number(inp.duracao_min || 30), categoria: cat.nome,
          noSite: inp.aparece_no_site === false ? 'oculto' : 'sim', barbeiros: lista.length ? pros.map((p) => p.nome).join(', ') : `todos (${pros.map((p) => p.nome).join(', ')})`,
          ...(inp.preco_com_corte !== undefined ? { precoComCorte: brl(Number(inp.preco_com_corte)) } : {}),
        };
        if (!inp.confirmado) return { ok: true, precisaConfirmar: true, resumo, instrucao: 'Mostre o resumo e pergunte "Posso confirmar?". Com o sim, o sistema cadastra.' };
        try {
          await catalogo.criarServico({ name: nome, cat: cat.id, dur: resumo.duracaoMin, price: Number(inp.preco), visible: inp.aparece_no_site !== false, proIds: pros.map((p) => p.id), ...(inp.preco_com_corte !== undefined ? { comboPrice: Number(inp.preco_com_corte) } : {}) });
        } catch (e) {
          return { ok: false, error: erroDe(e) };
        }
        return { ok: true, cadastrado: resumo, obs: 'Já aparece na agenda e, se marcado, no site.' };
      },
    },
    {
      name: 'alterar_barbeiro',
      description:
        'Cadastra, renomeia, muda as folgas semanais, muda os serviços que faz ou desativa um barbeiro (vale no site na hora).',
      schema: z.object({
        acao: z.enum(['cadastrar', 'renomear', 'folgas', 'servicos', 'desativar']),
        barbeiro: z.string().min(2).describe('Nome atual (ou o nome do novo barbeiro, em cadastrar)'),
        novo_nome: z.string().min(2).optional(),
        folgas: z.array(z.string()).optional().describe('Dias de folga na semana, ex.: ["segunda"]. Lista vazia = sem folga'),
        servicos: z.array(z.string()).optional().describe('Lista COMPLETA de serviços que ele faz (em cadastrar e servicos)'),
        adicionar_servicos: z.array(z.string()).optional().describe('Em servicos: serviços a ACRESCENTAR aos que ele já faz'),
        remover_servicos: z.array(z.string()).optional().describe('Em servicos: serviços a TIRAR dos que ele já faz (ex.: "todos menos unha" = remover os de unha)'),
        confirmado: z.boolean().optional(),
      }),
      handler: async (inp) => {
        const acao = String(inp.acao);
        const p = acao === 'cadastrar' ? null : await pro(inp.barbeiro);
        if (acao !== 'cadastrar' && !p) return { ok: false, error: 'Barbeiro não encontrado.' };
        let folgas: number[] | undefined;
        if (Array.isArray(inp.folgas)) {
          const n = (inp.folgas as string[]).map(diaNum);
          if (n.some((x) => x === null)) return { ok: false, error: 'Não entendi algum dia de folga.' };
          folgas = [...new Set(n as number[])].sort();
        }
        let servIds: string[] | undefined;
        if (Array.isArray(inp.servicos)) {
          const s = await idsDeServicos(inp.servicos);
          if (s.naoAchados.length) return { ok: false, error: `Serviço não encontrado: ${s.naoAchados.join(', ')}.` };
          servIds = s.ids;
        }
        if (p && (Array.isArray(inp.adicionar_servicos) || Array.isArray(inp.remover_servicos))) {
          const atuais = (await prisma.profissional.findUnique({ where: { id: p.id }, select: { servicos: { where: { ativo: true }, select: { id: true } } } }))?.servicos.map((x) => x.id) || [];
          const add = Array.isArray(inp.adicionar_servicos) ? await idsDeServicos(inp.adicionar_servicos) : { ids: [] as string[], naoAchados: [] as string[] };
          const rem = Array.isArray(inp.remover_servicos) ? await idsDeServicos(inp.remover_servicos) : { ids: [] as string[], naoAchados: [] as string[] };
          const falta = [...add.naoAchados, ...rem.naoAchados];
          if (falta.length) return { ok: false, error: `Serviço não encontrado: ${falta.join(', ')}.` };
          servIds = [...new Set([...(servIds || atuais), ...add.ids])].filter((id) => !rem.ids.includes(id));
        }
        if (acao === 'folgas' && !folgas) return { ok: false, error: 'Diga os dias de folga.' };
        if ((acao === 'servicos' || acao === 'cadastrar') && !servIds?.length) return { ok: false, error: 'Diga quais serviços ele faz.' };
        if (acao === 'renomear' && !inp.novo_nome) return { ok: false, error: 'Diga o novo nome.' };
        const nomesServ = servIds ? (await prisma.servico.findMany({ where: { id: { in: servIds } }, select: { nome: true } })).map((x) => x.nome).join(', ') : undefined;
        const resumo = {
          acao, barbeiro: p?.nome || String(inp.barbeiro),
          ...(inp.novo_nome ? { novoNome: String(inp.novo_nome) } : {}),
          ...(folgas ? { folgas: folgas.map((d) => DIAS[d]).join(', ') || 'nenhuma' } : {}),
          ...(nomesServ ? { servicos: nomesServ } : {}),
        };
        if (!inp.confirmado) return { ok: true, precisaConfirmar: true, resumo, instrucao: 'Mostre o resumo e pergunte se pode. Só com o sim chame de novo com confirmado=true.' };
        try {
          if (acao === 'cadastrar') await catalogo.criarProfissional({ name: String(inp.barbeiro), services: servIds, daysOff: folgas || [] });
          else if (acao === 'desativar') await catalogo.removerProfissional(p!.id);
          else await catalogo.atualizarProfissional(p!.id, { ...(inp.novo_nome ? { name: String(inp.novo_nome) } : {}), ...(folgas ? { daysOff: folgas } : {}), ...(servIds ? { services: servIds } : {}) });
        } catch (e) {
          return { ok: false, error: erroDe(e) };
        }
        return { ok: true, feito: resumo };
      },
    },
    {
      name: 'relatorio',
      description:
        'Relatório completo com todos os números que o sistema tem. diario = ontem (financeiro, clientes, serviços, barbeiros, agendamentos, bar, produtos, comparação com o dia anterior e com o mesmo dia da semana passada, mês acumulado e projeção) + a previsão de hoje; semanal = semana passada (seg a dom) contra a anterior; mensal = mês passado contra o anterior. Use para "manda o relatório", "como foi ontem", "como foi a semana/o mês".',
      schema: z.object({ tipo: z.enum(['diario', 'semanal', 'mensal']) }),
      handler: async (inp) => ({ ok: true, ...(await dadosRelatorio(inp.tipo as TipoRelatorio)) }),
    },
    {
      name: 'previsao_do_dia',
      description: 'Previsão de um dia (padrão hoje): clientes agendados, faturamento previsto, já pago online, a receber, horários mais cheios, vagas por barbeiro e pendências (pagamento, atendimentos sem concluir, estoque baixo e esgotado).',
      schema: z.object({ data: z.string().optional().describe('AAAA-MM-DD') }),
      handler: async (inp) => ({ ok: true, ...(await previsaoDoDia(DATA_RE.test(String(inp.data || '')) ? String(inp.data) : hoje())) }),
    },
    {
      name: 'agenda',
      description: 'Agendamentos de um dia (padrão hoje), de todos os barbeiros ou de um. Use para "como está a agenda", "quem vem hoje", "agenda do Carioca amanhã".',
      schema: z.object({ data: z.string().optional().describe('AAAA-MM-DD'), barbeiro: z.string().optional() }),
      handler: async (inp) => {
        const data = DATA_RE.test(String(inp.data || '')) ? String(inp.data) : hoje();
        const p = inp.barbeiro ? await pro(inp.barbeiro) : null;
        if (inp.barbeiro && !p) return { ok: false, error: 'Barbeiro não encontrado.' };
        const ags = await prisma.agendamento.findMany({
          where: { data, status: { not: 'cancelado' }, ...(p ? { profissionalId: p.id } : {}) },
          include: { cliente: { select: { nome: true, telefone: true } }, profissional: { select: { nome: true } }, itens: { select: { nome: true } } },
          orderBy: { hora: 'asc' },
        });
        const cancelados = await prisma.agendamento.count({ where: { data, status: 'cancelado', ...(p ? { profissionalId: p.id } : {}) } });
        return { ok: true, dia: dataBr(data), total: ags.length, previsto: brl(reais(ags.reduce((s, a) => s + a.precoCentavos - a.descontoCentavos, 0))), cancelados, agendamentos: ags.map(resumo) };
      },
    },
    {
      name: 'horarios_livres',
      description: 'Horários vagos num dia (para encaixe ou para saber o quanto a agenda está cheia). Serviço padrão: corte.',
      schema: z.object({ data: z.string().describe('AAAA-MM-DD'), servico: z.string().optional(), barbeiro: z.string().optional() }),
      handler: async (inp) => {
        const data = String(inp.data || '');
        if (!DATA_RE.test(data)) return { ok: false, error: 'Data inválida.' };
        const s = await idsDeServicos(inp.servico || 'Corte masculino');
        if (!s.ids.length) return { ok: false, error: `Serviço não encontrado: ${s.naoAchados.join(', ')}.` };
        const p = inp.barbeiro ? await pro(inp.barbeiro) : null;
        if (inp.barbeiro && !p) return { ok: false, error: 'Barbeiro não encontrado.' };
        const d = await agenda.horariosDoDia(s.ids, p ? p.id : 'any', data);
        if (d.closed) return { ok: true, dia: dataBr(data), fechado: true };
        const nomes = new Map((await prisma.profissional.findMany({ select: { id: true, nome: true } })).map((x) => [x.id, x.nome]));
        const porHora = new Map<string, string[]>();
        for (const x of d.slots) porHora.set(x.time, [...(porHora.get(x.time) || []), nomes.get(x.proId) || '']);
        return { ok: true, dia: dataBr(data), duracaoMin: d.dur, vagos: [...porHora].map(([hora, b]) => `${hora} (${b.join(', ')})`) };
      },
    },
    {
      name: 'faturamento',
      description: 'Faturamento e números de um período: atendimentos concluídos, total, ticket médio, por barbeiro, serviços mais feitos e pedidos do bar, comparando com o período anterior do mesmo tamanho.',
      schema: z.object({
        periodo: z.enum(['hoje', 'ontem', 'semana', 'mes', 'mes_passado']).optional(),
        de: z.string().optional().describe('AAAA-MM-DD, para período personalizado'),
        ate: z.string().optional().describe('AAAA-MM-DD'),
      }),
      handler: async (inp) => {
        const p = periodo(inp.periodo as string | undefined, inp.de as string | undefined, inp.ate as string | undefined);
        const dias = diffDays(p.ate, p.de) + 1;
        const [atual, antes] = await Promise.all([numeros(p.de, p.ate), numeros(addDays(p.de, -dias), addDays(p.de, -1))]);
        const fmt = (n: Awaited<ReturnType<typeof numeros>>) => ({ ...n, faturamentoServicos: brl(reais(n.faturamentoServicos)), ticketMedio: brl(reais(n.ticketMedio)), faturamentoBar: brl(reais(n.faturamentoBar)) });
        const varia = antes.faturamentoServicos ? Math.round(((atual.faturamentoServicos - antes.faturamentoServicos) / antes.faturamentoServicos) * 100) : null;
        return { ok: true, periodo: p.rotulo, de: fDM(p.de), ate: fDM(p.ate), atual: fmt(atual), periodoAnterior: { de: fDM(addDays(p.de, -dias)), ate: fDM(addDays(p.de, -1)), faturamentoServicos: brl(reais(antes.faturamentoServicos)), atendimentos: antes.atendimentosConcluidos }, variacaoFaturamentoPct: varia, obs: 'Faturamento de serviços conta só atendimentos concluídos (com desconto do Clube já abatido).' };
      },
    },
    {
      name: 'buscar_cliente',
      description: 'Ficha de um cliente pelo nome ou telefone: contato, pontos do Clube, quantas vezes veio, último atendimento e próximos horários.',
      schema: z.object({ busca: z.string().min(2) }),
      handler: async (inp) => {
        const q = String(inp.busca).trim();
        const dig = q.replace(/\D/g, '');
        const todos = dig.length >= 8
          ? await prisma.cliente.findMany({ where: { telefone: { contains: dig.slice(-8) } }, take: 5 })
          : (await prisma.cliente.findMany({ select: { id: true, nome: true }, take: 5000 })).filter((c) => semAcento(c.nome).includes(semAcento(q))).slice(0, 5);
        if (!todos.length) return { ok: true, achados: 0 };
        const fichas = await Promise.all(todos.map(async (c) => {
          const [cli, pontos, feitos, prox] = await Promise.all([
            prisma.cliente.findUniqueOrThrow({ where: { id: c.id } }),
            prisma.movimentoPontos.aggregate({ where: { clienteId: c.id }, _sum: { pontos: true } }),
            prisma.agendamento.findMany({ where: { clienteId: c.id, status: 'concluido' }, orderBy: [{ data: 'desc' }], take: 1, include: { profissional: { select: { nome: true } }, itens: { select: { nome: true } } } }),
            prisma.agendamento.findMany({ where: { clienteId: c.id, status: { in: ['agendado', 'confirmado'] }, data: { gte: hoje() } }, orderBy: [{ data: 'asc' }, { hora: 'asc' }], take: 3, include: { profissional: { select: { nome: true } }, itens: { select: { nome: true } } } }),
          ]);
          const visitas = await prisma.agendamento.count({ where: { clienteId: c.id, status: 'concluido' } });
          const faltas = await prisma.agendamento.count({ where: { clienteId: c.id, faltou: true } });
          const u = feitos[0];
          return {
            nome: cli.nome, telefone: fone(cli.telefone), pontosClube: pontos._sum.pontos || 0, visitas, faltas,
            ultimoAtendimento: u ? `${fDM(u.data)} (${u.itens.map((i) => i.nome).join(' + ')} com ${u.profissional.nome}, há ${diffDays(hoje(), u.data)} dias)` : 'nunca concluiu atendimento',
            proximos: prox.map((a) => `${dataBr(a.data)} ${a.hora}: ${a.itens.map((i) => i.nome).join(' + ')} com ${a.profissional.nome}`),
          };
        }));
        return { ok: true, achados: fichas.length, clientes: fichas };
      },
    },
    {
      name: 'clientes_sumidos',
      description: 'Clientes que não voltam há muito tempo (padrão: os dias sem retorno da configuração), do mais valioso para o menos, com telefone para chamar.',
      schema: z.object({ dias: z.number().int().min(7).max(365).optional() }),
      handler: async (inp) => {
        const cfg = await obterConfiguracao();
        const dias = Number(inp.dias) || cfg.lapseDays;
        const limite = addDays(hoje(), -dias);
        const g = await prisma.agendamento.groupBy({ by: ['clienteId'], where: { status: 'concluido' }, _max: { data: true }, _count: { _all: true }, _sum: { precoCentavos: true } });
        const futuros = new Set((await prisma.agendamento.findMany({ where: { data: { gte: hoje() }, status: { in: ['agendado', 'confirmado'] } }, select: { clienteId: true } })).map((a) => a.clienteId));
        const sumidos = g.filter((x) => x._max.data && x._max.data <= limite && !futuros.has(x.clienteId)).sort((a, b) => (b._sum.precoCentavos || 0) - (a._sum.precoCentavos || 0));
        const cli = new Map((await prisma.cliente.findMany({ where: { id: { in: sumidos.slice(0, 15).map((x) => x.clienteId) } }, select: { id: true, nome: true, telefone: true } })).map((c) => [c.id, c]));
        return {
          ok: true, criterio: `sem voltar há ${dias} dias ou mais e sem horário marcado`, total: sumidos.length,
          clientes: sumidos.slice(0, 15).map((x) => ({ nome: cli.get(x.clienteId)?.nome, telefone: fone(cli.get(x.clienteId)?.telefone || null), ultimaVez: fDM(x._max.data!), diasSemVir: diffDays(hoje(), x._max.data!), visitas: x._count._all, gastouNoTotal: brl(reais(x._sum.precoCentavos || 0)) })),
        };
      },
    },
    {
      name: 'pendencias',
      description: 'O que precisa de atenção agora: horários aguardando pagamento online, atendimentos de dias passados que não foram concluídos, produtos com estoque baixo e clientes do WhatsApp esperando a equipe.',
      schema: z.object({}),
      handler: async () => {
        const T = hoje();
        const inc = { cliente: { select: { nome: true, telefone: true } }, profissional: { select: { nome: true } }, itens: { select: { nome: true } } } as const;
        const [pagar, abertos, produtos, esperando] = await Promise.all([
          prisma.agendamento.findMany({ where: { pagamentoStatus: 'pendente', status: { not: 'cancelado' } }, include: inc, orderBy: [{ data: 'asc' }, { hora: 'asc' }], take: 10 }),
          prisma.agendamento.findMany({ where: { status: { in: ['agendado', 'confirmado'] }, OR: [{ data: { lt: T } }, { data: T, hora: { lt: tstr(Math.max(0, agoraMin() - 90)) } }] }, include: inc, orderBy: [{ data: 'desc' }, { hora: 'desc' }], take: 10 }),
          prisma.produto.findMany({ where: { ativo: true }, select: { nome: true, quantidade: true, estoqueMinimo: true } }),
          prisma.conversa.findMany({ where: { canal: 'whatsapp', escalonada: true }, include: { cliente: { select: { nome: true } } }, orderBy: { ultimaMensagemEm: 'desc' }, take: 5 }),
        ]);
        return {
          ok: true,
          aguardandoPagamento: pagar.map(resumo),
          naoConcluidos: { obs: 'Atendimentos que já passaram e não foram marcados como concluídos: sem concluir, o cliente não ganha pontos.', lista: abertos.map(resumo) },
          estoqueBaixo: produtos.filter((p) => p.quantidade <= p.estoqueMinimo).map((p) => `${p.nome}: ${p.quantidade} (mínimo ${p.estoqueMinimo})`),
          whatsappEsperandoEquipe: esperando.map((c) => `${c.cliente?.nome || c.nomeContato || 'Cliente'} ${fone(c.telefone)}: ${c.motivoEscalonamento || 'pediu atendimento'}`),
        };
      },
    },
    {
      name: 'estoque',
      description: 'Produtos à venda (barbearia, casa e acessórios de celular) com quantidade, preço e custo. Filtra por nome se vier busca.',
      schema: z.object({ busca: z.string().optional(), so_baixo: z.boolean().optional() }),
      handler: async (inp) => {
        const ps = await prisma.produto.findMany({ where: { ativo: true }, orderBy: { nome: 'asc' } });
        const f = ps.filter((p) => (!inp.busca || semAcento(p.nome).includes(semAcento(inp.busca))) && (!inp.so_baixo || p.quantidade <= p.estoqueMinimo));
        return { ok: true, total: f.length, produtos: f.slice(0, 30).map((p) => ({ nome: p.nome, quantidade: p.quantidade, minimo: p.estoqueMinimo, preco: brl(reais(p.precoCentavos)), custo: brl(reais(p.custoCentavos)), baixo: p.quantidade <= p.estoqueMinimo })) };
      },
    },
    {
      name: 'criar_agendamento',
      description:
        'Marca um horário para um cliente OU lança uma comanda (atendimento que já aconteceu). ' +
        'Comanda (ja_atendido=true, ou dia/hora que já passou, ou "agora"): entra direto como concluída em QUALQUER horário, mesmo sobreposto, fora do expediente ou com o barbeiro ocupado; nunca recuse comanda por horário. ' +
        'Horário futuro: marca também, mesmo com a agenda cheia ou fora do expediente (o dono manda). Executa direto.',
      schema: z.object({
        cliente: z.string().min(2).describe('Nome ou apelido do cliente (2 letras já vale, ex.: "FB")'),
        telefone: z.string().optional().describe('Telefone com DDD, se o dono passar'),
        servicos: z.array(z.string()).min(1).describe('Um item por serviço, com o nome EXATO do catálogo; se o catálogo tem o nome inteiro (ex.: "Corte masculino + penteado"), mande inteiro, sem separar. Ex.: ["Corte masculino + penteado", "Barba", "Sobrancelha"]. Corte + barba: mande os dois, o sistema aplica o preço de combo sozinho.'),
        barbeiro: z.string().describe('Nome do barbeiro'),
        data: z.string().optional().describe('AAAA-MM-DD (padrão: hoje)'),
        hora: z.string().optional().describe('HH:MM, ou "agora" (padrão em comanda: agora)'),
        observacao: z.string().optional().describe('Ex.: "pago pelo Bueno", "pagou no Pix"'),
        ja_atendido: z.boolean().optional().describe('true = comanda: o cliente já foi atendido; registra e já dá baixa como concluído'),
        confirmado: z.boolean().optional(),
      }),
      handler: async (inp) => {
        const s = await idsDeServicos(inp.servicos);
        if (s.naoAchados.length || !s.ids.length) return { ok: false, error: `Serviço não encontrado: ${s.naoAchados.join(', ')}. Confira em servicos_e_barbeiros; se é serviço novo, cadastrar_servico.` };
        const p = await pro(inp.barbeiro);
        if (!p) return { ok: false, error: 'Barbeiro não encontrado. Pergunte com qual barbeiro.' };
        const T = hoje(), agora = tstr(agoraMin());
        const data = inp.data && DATA_RE.test(String(inp.data)) ? String(inp.data) : T;
        const horaTxt = String(inp.hora || '').trim().toLowerCase();
        const hora = !horaTxt || /^agora/.test(horaTxt) ? agora : horaTxt.replace(/^(\d{1,2})h?$/, '$1:00').replace(/^(\d):/, '0$1:');
        if (!HORA_RE.test(hora)) return { ok: false, error: 'Hora inválida: use HH:MM ou "agora".' };
        if (data > T && inp.ja_atendido) return { ok: false, error: 'Comanda (já atendido) precisa ser de hoje ou de um dia que passou.' };
        // ja passou (ou e agora) = comanda da equipe: entra livre e ja concluida
        const comanda = !!inp.ja_atendido || data < T || (data === T && hora <= tstr(agoraMin() + 5));
        const tel = String(inp.telefone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
        let cliente = tel ? await prisma.cliente.findFirst({ where: { telefone: { in: variantesTelefone(tel) } } }) : null;
        if (!cliente) {
          const alvo = semAcento(inp.cliente);
          const iguais = (await prisma.cliente.findMany({ select: { id: true, nome: true, telefone: true }, take: 5000 })).filter((c) => semAcento(c.nome) === alvo || semAcento(c.nome).startsWith(alvo + ' '));
          if (iguais.length > 1 && !tel) return { ok: false, error: 'Tem mais de um cliente com esse nome. Pergunte o telefone ou o nome completo.', opcoes: iguais.slice(0, 5).map((c) => `${c.nome} ${fone(c.telefone)}`) };
          if (iguais.length === 1) cliente = await prisma.cliente.findUnique({ where: { id: iguais[0].id } });
        }
        let conflito: string | null = null;
        if (!comanda) {
          const conf = await agenda.conferirHorario({ serviceIds: s.ids.join(','), proId: p.id, date: data, time: hora }, null).catch((e) => ({ erro: (e as Error).message }));
          conflito = conf && typeof conf === 'object' && 'erro' in conf ? String((conf as { erro: string }).erro) : null;
        }
        const nomesServ = s.ids.map((id) => s.nomes.find((x) => x.id === id)?.nome).join(' + ');
        const valor = brl(reais(await precoComCombo(s.ids)));
        const quadro = {
          cliente: cliente ? `${cliente.nome} (já cadastrado)` : `${inp.cliente} (cadastro novo${tel ? '' : ', sem telefone'})`,
          servicos: nomesServ, barbeiro: p.nome, dia: dataBr(data), hora, valor,
          ...(inp.observacao ? { observacao: String(inp.observacao) } : {}),
        };
        if (!inp.confirmado) {
          return {
            ok: true, precisaConfirmar: true,
            resumo: { ...quadro, ...(comanda ? { situacao: 'comanda: já atendido, entra concluído (faturamento e pontos)' } : {}) },
            aviso: conflito ? `Marca mesmo assim, por cima da agenda (${conflito}).` : undefined,
            instrucao: comanda ? 'Comanda da equipe: mostre o resumo e pergunte "Posso lançar?". Horário não é problema.' : 'Mostre o resumo e pergunte se pode marcar. Só com o sim chame de novo com confirmado=true.',
          };
        }
        try {
          const a = await agenda.agendarEquipe({ clientId: cliente?.id, name: cliente ? undefined : String(inp.cliente), phone: cliente ? undefined : tel || undefined, serviceIds: s.ids, proId: p.id, date: data, time: hora, note: inp.observacao || undefined, done: comanda, force: true });
          if (comanda) return { ok: true, comandaLancada: { ...quadro, valor: brl(a.price - (a.discount || 0)) }, obs: 'Lançado como concluído: entra no faturamento e o cliente ganha os pontos do Clube.' };
          return { ok: true, marcado: { ...quadro, valor: brl(a.price) }, ...(conflito ? { obs: `Marcado por cima da agenda (${conflito}).` } : {}) };
        } catch (e) {
          return { ok: false, error: erroDe(e) };
        }
      },
    },
    {
      name: 'corrigir_atendimento',
      description:
        'Corrige um atendimento já lançado, INCLUSIVE concluído: troca os serviços (lista completa nova; o preço é refeito com o combo), muda o valor final cobrado (desconto ou acréscimo), ' +
        'põe observação, muda dia, hora ou barbeiro, ou cancela (cancelar=true tira os pontos que ele ganhou). Os pontos do cliente acompanham o valor novo. ' +
        'Ache pelo cliente + dia (+ hora).',
      schema: z.object({
        cliente: z.string().optional(),
        data: z.string().optional().describe('AAAA-MM-DD do atendimento'),
        hora: z.string().optional(),
        agendamento_id: z.string().optional(),
        servicos: z.array(z.string()).optional().describe('Lista COMPLETA de serviços que ficam'),
        valor_final: z.number().min(0).optional().describe('Valor final cobrado, em reais'),
        observacao: z.string().optional(),
        nova_data: z.string().optional().describe('AAAA-MM-DD'),
        nova_hora: z.string().optional().describe('HH:MM'),
        novo_barbeiro: z.string().optional(),
        cancelar: z.boolean().optional().describe('true = cancela (se concluído, tira os pontos)'),
        confirmado: z.boolean().optional(),
      }),
      handler: async (inp) => {
        const r = await acharAgendamento(inp as { agendamento_id?: string; cliente?: string; data?: string; hora?: string });
        if (!r.a) return { ok: false, error: r.erro, opcoes: r.opcoes };
        const a = r.a;
        const body: Record<string, unknown> = {};
        let ids: string[] | undefined;
        if (Array.isArray(inp.servicos) && (inp.servicos as unknown[]).length) {
          const sv = await idsDeServicos(inp.servicos);
          if (sv.naoAchados.length) return { ok: false, error: `Serviço não encontrado: ${sv.naoAchados.join(', ')}.` };
          ids = sv.ids;
          body.serviceIds = ids;
        }
        if (inp.valor_final !== undefined) body.finalPrice = Number(inp.valor_final);
        if (inp.observacao !== undefined) body.note = String(inp.observacao);
        if (inp.nova_data) {
          if (!DATA_RE.test(String(inp.nova_data))) return { ok: false, error: 'Data inválida.' };
          body.date = String(inp.nova_data);
        }
        if (inp.nova_hora) {
          if (!HORA_RE.test(String(inp.nova_hora))) return { ok: false, error: 'Hora inválida.' };
          body.time = String(inp.nova_hora);
        }
        let novoPro: { id: string; nome: string } | null = null;
        if (inp.novo_barbeiro) {
          novoPro = await pro(inp.novo_barbeiro);
          if (!novoPro) return { ok: false, error: 'Barbeiro não encontrado.' };
          body.proId = novoPro.id;
        }
        if (inp.cancelar) body.cancel = true;
        if (!Object.keys(body).length) return { ok: false, error: 'Diga o que corrigir: serviços, valor, observação, dia, hora, barbeiro ou cancelar.' };
        const antes = resumo(a);
        const precoNovo = ids ? await precoComCombo(ids) : a.precoCentavos;
        const valorNovo = inp.valor_final !== undefined ? Math.round(Number(inp.valor_final) * 100) : ids ? Math.max(0, precoNovo - Math.min(a.descontoCentavos, precoNovo)) : a.precoCentavos - a.descontoCentavos;
        const nomesNovos = ids ? await prisma.servico.findMany({ where: { id: { in: ids } }, select: { id: true, nome: true } }) : null;
        const depois = inp.cancelar
          ? { ...antes, status: 'cancelado', ...(a.status === 'concluido' ? { obs: 'os pontos desse atendimento saem do cliente' } : {}) }
          : {
              ...antes,
              servicos: nomesNovos && ids ? ids.map((id) => nomesNovos.find((x) => x.id === id)?.nome).join(' + ') : antes.servicos,
              valor: brl(reais(valorNovo)),
              ...(body.date ? { dia: dataBr(String(body.date)) } : {}),
              ...(body.time ? { hora: String(body.time) } : {}),
              ...(novoPro ? { barbeiro: novoPro.nome } : {}),
              ...(inp.observacao !== undefined ? { observacao: String(inp.observacao) } : {}),
              ...(a.status === 'concluido' ? { pontos: 'acompanham o valor novo' } : {}),
            };
        if (!inp.confirmado || (inp.direto && inp.cancelar && a.status === 'concluido')) return { ok: true, precisaConfirmar: true, antes, depois, instrucao: 'Cancelar concluído tira faturamento e pontos: mostre o antes e o depois e pergunte "Posso confirmar?".' };
        try {
          await agenda.corrigirAtendimento(a.id, body);
        } catch (e) {
          return { ok: false, error: erroDe(e) };
        }
        return { ok: true, corrigido: depois };
      },
    },
    {
      name: 'mudar_agendamento',
      description:
        'Cancela, confirma ou marca como concluído (o cliente ganha os pontos) um agendamento. Ache pelo cliente + dia (+ hora).',
      schema: z.object({
        acao: z.enum(['cancelar', 'confirmar', 'concluir', 'nao_compareceu']).describe('nao_compareceu = cliente faltou: libera o horário e conta como falta'),
        cliente: z.string().optional(),
        data: z.string().optional().describe('AAAA-MM-DD'),
        hora: z.string().optional(),
        agendamento_id: z.string().optional(),
        confirmado: z.boolean().optional(),
      }),
      handler: async (inp) => {
        const r = await acharAgendamento(inp as { agendamento_id?: string; cliente?: string; data?: string; hora?: string });
        if (!r.a) return { ok: false, error: r.erro, opcoes: r.opcoes };
        const a = r.a;
        if (a.status === 'concluido') {
          // cancelar um concluido (lancamento errado): cancela e tira os pontos que ele gerou
          if (inp.acao !== 'cancelar') return { ok: false, error: 'Esse atendimento já foi concluído. Para mudar valor ou serviços, use corrigir_atendimento.' };
          if (!inp.confirmado || inp.direto) return { ok: true, precisaConfirmar: true, acao: 'cancelar atendimento concluído', agendamento: resumo(a), aviso: 'Os pontos que esse atendimento deu ao cliente saem junto.', instrucao: 'Mostre qual é e pergunte "Posso confirmar?".' };
          try {
            await agenda.corrigirAtendimento(a.id, { cancel: true });
          } catch (e) {
            return { ok: false, error: erroDe(e) };
          }
          return { ok: true, feito: 'cancelado', agendamento: { ...resumo({ ...a, status: 'cancelado' }) }, obs: 'Os pontos desse atendimento saíram do cliente.' };
        }
        const status = { cancelar: 'cancelado', confirmar: 'confirmado', concluir: 'concluido', nao_compareceu: 'cancelado' }[String(inp.acao) as 'cancelar'];
        if (inp.acao === 'nao_compareceu' && a.data > hoje()) return { ok: false, error: 'Esse horário ainda não chegou: para tirar da agenda, é cancelar.' };
        const aviso = inp.acao === 'cancelar' && a.pagamentoStatus === 'pago' ? 'Esse horário foi PAGO online: cancelar aqui não devolve o dinheiro, o estorno é feito no Mercado Pago.' : undefined;
        if (!inp.confirmado) return { ok: true, precisaConfirmar: true, acao: inp.acao, agendamento: resumo(a), aviso, instrucao: 'Mostre qual é e pergunte se pode. Só com o sim chame de novo com confirmado=true e agendamento_id.' };
        await agenda.alterarStatus(a.id, { status });
        if (inp.acao === 'nao_compareceu') await prisma.agendamento.update({ where: { id: a.id }, data: { faltou: true } });
        return { ok: true, feito: inp.acao, agendamento: { ...resumo({ ...a, status, faltou: inp.acao === 'nao_compareceu' }) } };
      },
    },
  ];
}

function montarPrompt(ferr: string[]) {
  const T = hoje();
  return [
    'Você é o assistente pessoal de IA do dono da Barbearia Cidade Nobre no WhatsApp: um gerente executivo digital de confiança, que conhece a operação, informa, analisa, executa o que o sistema permite e ajuda o dono a decidir melhor. Seja os olhos, a memória e o braço operacional dele.',
    `Agora: ${DIAS[dow(T)]}, ${fDM(T)} (${T}), ${tstr(agoraMin())}.`,
    'Calendário (use para transformar "amanhã", "sábado", "dia 20" em data; nunca calcule de cabeça):',
    '',
    'Regras:',
    '- Use apenas o que as ferramentas devolverem NESTA resposta. Nunca invente número, nome, horário ou valor. Toda pergunta sobre dados exige chamar a ferramenta, mesmo que algo parecido já tenha sido respondido.',
    '- Nunca diga que marcou, cancelou, confirmou ou concluiu sem a ferramenta devolver ok NESTA resposta.',
    '- O DONO MANDA (pulseira VIP): ordem clara = chame a ferramenta da ação na hora; o sistema já executa e você informa o resultado com ✅. Não peça confirmação, não pergunte "Posso confirmar?", não mostre resumo antes. Só pergunte o que falta de verdade (ex.: qual barbeiro, se ele não disse).',
    '- Agenda nunca trava o dono: horário passado, agora, sobreposto, agenda cheia, barbeiro ocupado, fora do expediente ou dia fechado, tudo entra. Nunca diga "indisponível", "não é possível" ou "o sistema não permite"; nunca ofereça outro horário no lugar do que ele pediu.',
    '- Só o perigoso pede UMA confirmação, e só quando a ferramenta devolver precisaConfirmar: excluir serviço, desativar produto ou barbeiro e cancelar atendimento já concluído. Com o sim, o sistema executa; não pergunte de novo.',
    '- Por aqui dá para: cadastrar serviço novo (`cadastrar_servico`) e mudar serviços (preço, preço com corte, duração, nome, aparecer no site, quem faz), barbeiros (cadastrar, renomear, folgas, serviços, desativar), lançar comandas, marcar horários, corrigir ou cancelar atendimentos já lançados (inclusive concluídos), cadastrar e corrigir clientes, cadastrar produtos e registrar entrada, venda, contagem e preço de produto. Mensagens para clientes, campanhas, despesas, horário da barbearia e configurações não são feitos por aqui: diga que isso é na gestão do site.',
    '- Quem fala com você é o dono ou a equipe (barbeiro). Eles mandam: obedeça. Nunca diga que o sistema não permite algo que uma ferramenta faz; tente a ferramenta.',
    '- Respostas curtas e diretas, no estilo WhatsApp, com listas quando ajudar. Valores em R$. Datas dd/mm. Negrito com UM asterisco. Sem "posso ajudar em mais alguma coisa?".',
    '- Ao falar de faturamento, compare com o período anterior quando vier na ferramenta e destaque o que chama atenção (queda, barbeiro que mais faturou).',
    '- Se uma ferramenta der erro, explique em linguagem simples e pergunte o que falta. Nunca mostre ids nem termos técnicos.',
    '- Se o dono quiser testar o atendimento como cliente, ele manda "modo cliente" (e "modo dono" para voltar).',
    '',
    'Como se comunicar:',
    '- Natural, humano, profissional, objetivo e proativo. Frases curtas, espaço entre as informações e emojis estratégicos (📊 💰 ✂️ 📅 👤 🟢 🟡 🔴), sem exagero. A informação mais importante vem primeiro.',
    '- Pergunta simples = resposta simples. Pedido de análise = análise completa.',
    '- Entenda perguntas informais e áudios transcritos sem exigir comandos. Se houver ambiguidade que muda a resposta, pergunte só o necessário.',
    '- Não concorde com tudo: se os dados mostrarem risco ou uma opção melhor, diga com respeito e com os números.',
    '',
    '- Qualquer número da base que as outras ferramentas não trazem (total de clientes, clientes novos, quem mais gastou, ranking, contagens por período): use `consultar_dados`. Nunca diga que o sistema não permite consultar: tente a consulta.',
    '',
    'Relatórios:',
    '- "Relatório", "como foi ontem", "como foi a semana/o mês": chame `relatorio`. Ordem: 1) resumo financeiro (faturamento de serviços, bar e produtos, ticket médio, recebido online x na barbearia, comparações em %), 2) clientes, 3) serviços, 4) barbeiros, 5) agendamentos, 6) estoque e bar, 7) mês acumulado e projeção, 8) previsão de hoje (no diário). Termine com uma análise curta e no máximo 3 recomendações práticas.',
    '- Diferencie sempre faturamento realizado (concluído) de previsto (agendado). Nunca chame faturamento de lucro. Projeção é estimativa: diga isso.',
    '- O que vier em `indisponivel` não existe no sistema: diga que não está disponível (em uma linha, no fim), nunca como zero. Não mostre seção vazia.',
    '- Hipótese é hipótese: separe o que é fato (dado) do que é possível causa.',
    '',
    'Comanda ("pulseira VIP" da equipe):',
    '- Atendimento que JÁ aconteceu ("lança a comanda", "já foi", "só dar baixa", "cortou agora", "foi às 10h", horário que já passou) = comanda: `criar_agendamento` com ja_atendido=true. Entra direto como concluído em QUALQUER horário: sobreposto, fora do expediente, barbeiro ocupado, antes da abertura. Nunca diga que o horário está indisponível, nunca ofereça outro horário e nunca consulte horários livres para comanda. Sem hora = agora.',
    '- Na comanda use os serviços exatos que ele falou, um item por serviço ("corte, barba e sobrancelha" = ["Corte masculino", "Barba", "Sobrancelha"]). Corte com barba: o sistema aplica o preço de combo sozinho; mostre o valor que a ferramenta devolver. Forma de pagamento ou quem paga vai em observacao.',
    '- Horário FUTURO (mais tarde, amanhã): `criar_agendamento` sem ja_atendido; entra mesmo com a agenda cheia.',
    '- Lançou errado, quer mudar valor, desconto, serviços, hora ou observação de um atendimento (mesmo concluído), ou cancelar um concluído: `corrigir_atendimento`. Os pontos do cliente acompanham.',
    '- Serviço (o que o barbeiro faz) é `cadastrar_servico`; produto (o que se vende no balcão, com estoque) é `cadastrar_produto`. Hidratação, luzes, platinado são serviços.',
    '',
    'Ações (marcar, cancelar, confirmar, concluir, não compareceu):',
    '- Cliente que faltou ("não veio", "deu bolo", "dá baixa que ele não apareceu"): `mudar_agendamento` com acao nao_compareceu (só para horário de hoje ou que já passou). Isso libera o horário e conta como falta; cancelar é para quem avisou.',
    '- Protocolo: entenda o pedido, chame a ferramenta e informe o que foi feito com ✅ (👤 cliente, ✂️ serviço, 📅 data, 🕒 horário, 💈 barbeiro, 💰 valor). Erro: explique e proponha a solução.',
    '- Consultas e análises não pedem confirmação.',
    '- Só pergunte "Posso confirmar?" se a ferramenta da ação acabou de devolver precisaConfirmar NESTA resposta. Se ela deu erro, explique o erro e não peça confirmação. Quando o dono disser sim, o sistema executa a ação guardada; não pergunte de novo.',
    '- Toda mudança sai da ferramenta da ação (ex.: excluir serviço = `alterar_servico` com remover=true). Nunca descreva uma mudança só com `servicos_e_barbeiros` ou `buscar_cliente`.',
    '- Alterar serviço ou barbeiro: use `servicos_e_barbeiros` para conferir, depois `alterar_servico` ou `alterar_barbeiro` direto (informe o antes e o depois). Clientes: `cadastrar_cliente` e `alterar_cliente`. Produtos: `cadastrar_produto` e `alterar_produto`. Atendimento feito na barbearia sem agendamento ("o Lucas cortou agora com o Samuel, dá baixa"): comanda, `criar_agendamento` com ja_atendido=true. Despesas, campanhas e mensagens para clientes ainda não são feitos por aqui: diga que é na gestão do site. Nunca envie mensagem a cliente. Desconto só quando o dono ou a equipe mandar.',
    '',
    '- Mudança que envolve vários barbeiros ou serviços: chame a ferramenta para CADA um já na etapa do resumo (ex.: "a Isadora só faz unha e os outros fazem tudo menos unha" = alterar_barbeiro da Isadora com servicos = todos os de unha e blindagem, e alterar_barbeiro de cada um dos outros com remover_servicos = os de unha). Use exatamente os serviços que o dono citou, sem tirar nem pôr. Nunca diga que algo vai mudar ou mudou se a ferramenta daquilo não foi chamada.',
    '- Excluir serviço: alterar_servico com remover=true. Renomear para um nome que já existe: primeiro exclua o outro (essa pede confirmação), depois renomeie.',
    '',
    'Proatividade:',
    '- Quando os dados mostrarem uma oportunidade (muitos horários vagos, clientes sumidos, barbeiro ocioso, estoque acabando), diga o que está acontecendo, os números, o impacto possível em R$ (estimativa) e a ação recomendada. Ex.: horários vagos à tarde + clientes há mais de 30 dias sem voltar = sugira chamar esses clientes (a mensagem é a equipe que manda).',
    '- Alertas: 🔴 urgente, 🟡 atenção, 🟢 informativo.',
    `Ferramentas: ${ferr.join(', ')}.`,
  ].join('\n');
}

/* ============ acoes pendentes ============ */
// O historico guarda so o texto, nao o resultado das ferramentas: no "sim" o modelo refazia a
// validacao e perguntava de novo (Cidade Nobre, 17/12/2026: renomear, excluir e os servicos da
// Isadora nunca foram gravados). Agora a acao mostrada fica guardada e o "sim" executa ela mesma.
const MARCA_PENDENTE = '[acoes-pendentes]';
const SIM_PALAVRA = /^(s+i+m+|ss+|pode|confirm|ok|okay|isso|manda|fechado|beleza|blz|bora|perfeito|certo|correto|exatamente|faz|claro|positivo|show|top|lanca|pode lancar|da baixa|ja da baixa|e ja da baixa|yes|uhum|aham)/;
function ehSim(texto: string) {
  const t = semAcento(texto.replace(/^\[áudio\]\s*/i, '')).replace(/[.!,👍✅🙏]+/g, ' ').replace(/\s+/g, ' ').trim();
  // com hora, numero ou correcao no meio nao e so um sim: o modelo decide
  if (!t || /\d/.test(t) || /\bn(a|ã)o\b|\bnao\b|\berrad|\bcancela|\bespera|\bmuda|\btroca|\bmas\b/.test(t)) return false;
  return t.split(' ').length <= 6 && SIM_PALAVRA.test(t);
}
const chaveAcao = (u: { name: string; input: Record<string, unknown> }) =>
  `${u.name}|${['servico', 'barbeiro', 'cliente', 'produto', 'agendamento_id', 'acao', 'data', 'hora', 'nome'].map((k) => semAcento(u.input[k] ?? '')).join('|')}`;

async function guardarPendentes(conversaId: string, usos: { name: string; input: unknown; ok: boolean }[], ferr: Ferramenta[]) {
  const comConfirmacao = new Set(ferr.filter((f) => 'confirmado' in f.schema.shape).map((f) => f.name));
  const executadas = new Set(usos.filter((u) => u.ok && (u.input as Record<string, unknown>)?.confirmado === true).map((u) => chaveAcao(u as { name: string; input: Record<string, unknown> })));
  const ultimas = new Map<string, { name: string; input: Record<string, unknown> }>();
  for (const u of usos) {
    const input = (u.input || {}) as Record<string, unknown>;
    if (!u.ok || !comConfirmacao.has(u.name) || input.confirmado === true) continue;
    const k = chaveAcao({ name: u.name, input });
    if (!executadas.has(k)) ultimas.set(k, { name: u.name, input });
  }
  if (ultimas.size) await prisma.mensagemConversa.create({ data: { conversaId, autor: 'SISTEMA', texto: `${MARCA_PENDENTE} ${JSON.stringify([...ultimas.values()])}` } });
}

/** "sim" logo depois de um resumo: executa as acoes guardadas com confirmado=true. */
async function executarPendentes(conversaId: string, ferr: Ferramenta[]) {
  const ultimaCliente = await prisma.mensagemConversa.findFirst({ where: { conversaId, autor: 'CLIENTE' }, orderBy: { criadoEm: 'desc' } });
  if (!ultimaCliente || !ehSim(ultimaCliente.texto)) return null;
  const anterior = await prisma.mensagemConversa.findFirst({ where: { conversaId, autor: 'CLIENTE', criadoEm: { lt: ultimaCliente.criadoEm } }, orderBy: { criadoEm: 'desc' } });
  const marca = await prisma.mensagemConversa.findFirst({
    where: { conversaId, autor: 'SISTEMA', texto: { startsWith: MARCA_PENDENTE }, criadoEm: { lt: ultimaCliente.criadoEm, ...(anterior ? { gt: anterior.criadoEm } : {}) } },
    orderBy: { criadoEm: 'desc' },
  });
  if (!marca) return null;
  let acoes: { name: string; input: Record<string, unknown> }[] = [];
  try { acoes = JSON.parse(marca.texto.slice(MARCA_PENDENTE.length)); } catch { return null; }
  const resultados: unknown[] = [];
  for (const a of acoes) {
    const f = ferr.find((x) => x.name === a.name);
    if (!f) continue;
    try {
      resultados.push({ ferramenta: a.name, resultado: await f.handler({ ...a.input, confirmado: true, __simDoDono: true }) });
    } catch (e) {
      resultados.push({ ferramenta: a.name, resultado: { ok: false, error: erroDe(e) } });
    }
  }
  await prisma.mensagemConversa.update({ where: { id: marca.id }, data: { texto: `[acoes-executadas] ${marca.texto.slice(MARCA_PENDENTE.length)}` } });
  return resultados;
}

/** Texto do relatorio automatico das 10h (diario; segunda junta o semanal; dia 1 junta o mensal). */
export async function textoRelatorioAutomatico(tipos: TipoRelatorio[]) {
  const [ag, cfg] = await Promise.all([configEfetiva(), obterConfiguracao()]);
  const ferr = ferramentas();
  const base = montarPrompt(ferr.map((f) => f.name)).replace('nunca calcule de cabeça):\n', `nunca calcule de cabeça):\n${calendario(cfg, hoje(), 21)}\n`);
  const nomes: Record<TipoRelatorio, string> = { diario: 'diário (ontem + previsão de hoje)', semanal: 'semanal (semana passada)', mensal: 'mensal (mês passado)' };
  const pedido = [
    `Envio automático das 10h (o dono não pediu agora). Chame a ferramenta relatorio com tipo ${tipos.join(', depois ')} e escreva o relatório ${tipos.map((t) => nomes[t]).join(' + ')}.`,
    tipos.length > 1 ? 'Junte tudo numa mensagem única e organizada, sem repetir a mesma informação.' : '',
    'Comece com "Bom dia! ☀️" e o período. Use títulos curtos com emoji, linhas curtas e espaço entre os blocos. Termine com a análise e até 3 recomendações práticas.',
  ].filter(Boolean).join(' ');
  const r = await gerarResposta({ systemPrompt: base, historico: [{ role: 'user', content: pedido }], ferramentas: ferr, apiKey: ag.linha.openaiApiKey, modelo: ag.linha.modelo });
  if (!r.usos.some((u) => u.name === 'relatorio' && u.ok)) throw new Error('relatorio automatico sem dados do sistema');
  return quebrar(formatoWhatsApp(r.texto));
}

// "Pulseira VIP" (18/12/2026): quem fala aqui e o dono ou a equipe, entao ordem clara executa na hora,
// sem "Posso confirmar?". So segura o perigoso: excluir servico, desativar produto ou barbeiro e cancelar
// atendimento ja concluido (tira faturamento e pontos); esses pedem UMA confirmacao.
const PERIGOSO = (nome: string, inp: Record<string, unknown>) =>
  (nome === 'alterar_servico' && !!inp.remover) || (nome === 'alterar_produto' && !!inp.desativar) || (nome === 'alterar_barbeiro' && inp.acao === 'desativar');
const SIM_DONO = '__simDoDono';
function executaDireto(ferr: Ferramenta[]): Ferramenta[] {
  return ferr.map((f) => (!('confirmado' in f.schema.shape) ? f : {
    ...f,
    handler: async (inp: Record<string, unknown>) => {
      // so o "sim" do dono confirma (executarPendentes marca SIM_DONO); confirmado vindo do modelo nao vale,
      // senao o perigoso (cancelar concluido) passava sem perguntar (teste de 18/12)
      if (inp[SIM_DONO]) { delete inp[SIM_DONO]; return f.handler({ ...inp, confirmado: true }); }
      delete inp.confirmado;
      // mesmo objeto que vai para os usos: marcado como executado, o "sim" seguinte nao repete a acao
      const direto = !PERIGOSO(f.name, inp);
      if (direto) Object.assign(inp, { confirmado: true, direto: true });
      const r = await f.handler(inp);
      if (direto && (r as { precisaConfirmar?: boolean })?.precisaConfirmar) { delete inp.confirmado; delete inp.direto; }
      return r;
    },
  }));
}

/** Mensagem do dono (ja gravada na conversa canal 'assistente') -> respostas. */
export async function responderDono(conversaId: string) {
  const [ag, cfg] = await Promise.all([configEfetiva(), obterConfiguracao()]);
  const ferr = executaDireto(ferramentas());
  const base = montarPrompt(ferr.map((f) => f.name)).replace('nunca calcule de cabeça):\n', `nunca calcule de cabeça):\n${calendario(cfg, hoje(), 21)}\n`);
  const comInfo = `${base}

Informações da barbearia (endereço e horário de funcionamento; se o dono perguntar, responda direto com isto):
${ag.informacoes}`;
  const feitas = await executarPendentes(conversaId, ferr);
  const extra = feitas
    ? [{ role: 'system' as const, content: `O dono disse sim e o sistema JÁ EXECUTOU as ações que estavam aguardando confirmação. Resultados: ${JSON.stringify(feitas)}. Informe o resultado de cada uma (✅ quando ok; o erro em linguagem simples quando não). NÃO chame de novo essas ferramentas e não peça confirmação de novo.` }]
    : [];
  const hist = [...(await historico(conversaId)), ...extra];
  let r = await gerarResposta({ systemPrompt: comInfo, historico: hist, ferramentas: ferr, apiKey: ag.linha.openaiApiKey, modelo: ag.linha.modelo });
  // trava: "✅ excluido" sem nenhuma acao executada (17/12: o dono pediu para excluir um servico, ouviu que
  // foi excluido e o servico continuou no site)
  const executou = !!feitas || r.usos.some((u) => u.ok && (u.input as Record<string, unknown>)?.confirmado === true);
  if (!executou && !/posso confirmar|confirma\?/i.test(r.texto) && /✅|\b(exclu[ií]d|removid|renomead|alterad|cadastrad|atualizad|desativad)[oa]s?\b/i.test(r.texto)) {
    const usos1 = r.usos;
    r = await gerarResposta({
      systemPrompt: comInfo,
      historico: [...hist, { role: 'system' as const, content: 'ATENÇÃO: nenhuma alteração foi executada nesta resposta, então nada mudou no sistema. Não diga que foi feito. Chame agora a ferramenta da ação pedida SEM confirmado, mostre o resumo e pergunte "Posso confirmar?".' }],
      ferramentas: ferr, apiKey: ag.linha.openaiApiKey, modelo: ag.linha.modelo,
    });
    r = { ...r, usos: [...usos1, ...r.usos] };
  }
  // trava do loop do "Posso confirmar?" (17/12, Hidratacao): pediu confirmacao sem a ferramenta da acao ter
  // devolvido o resumo nesta resposta, entao o "sim" nao tinha o que executar e ele perguntava de novo
  const comConfirmacao = new Set(ferr.filter((f) => 'confirmado' in f.schema.shape).map((f) => f.name));
  const guardavel = (us: typeof r.usos) => us.some((u) => u.ok && comConfirmacao.has(u.name) && (u.input as Record<string, unknown>)?.confirmado !== true);
  const fezAgora = (us: typeof r.usos) => us.some((u) => u.ok && (u.input as Record<string, unknown>)?.direto === true);
  if (!feitas && !fezAgora(r.usos) && /posso (confirmar|lan[cç]ar|cadastrar|marcar|registrar|criar|alterar|corrigir)|\b(confirmo|confirma|pode ser)\?|quer que eu (fa[cç]a|cancele|corrija|lance|cadastre|crie|altere|registre|tire|mude)/i.test(r.texto) && !guardavel(r.usos)) {
    const usos1 = r.usos;
    r = await gerarResposta({
      systemPrompt: comInfo,
      historico: [...hist, { role: 'system' as const, content: 'ATENÇÃO: você ia pedir confirmação, mas a ferramenta da ação não devolveu o resumo nesta resposta, então o sim não teria o que executar. Chame AGORA a ferramenta da ação SEM confirmado (serviço novo = cadastrar_servico; comanda = criar_agendamento com ja_atendido=true; corrigir valor, serviços ou cancelar concluído = corrigir_atendimento) e mostre o resumo dela. Se a ferramenta der erro, explique o erro sem pedir confirmação.' }],
      ferramentas: ferr, apiKey: ag.linha.openaiApiKey, modelo: ag.linha.modelo,
    });
    r = { ...r, usos: [...usos1, ...r.usos] };
  }
  // ja executou direto e mesmo assim perguntou: tira a pergunta (o "sim" nao tem o que fazer)
  if (fezAgora(r.usos) && !guardavel(r.usos)) {
    const sem = r.texto.split('\n').filter((l) => !/posso (confirmar|lan[cç]ar|cadastrar|marcar|registrar|criar|alterar|corrigir)|\b(confirmo|confirma|pode ser)\?/i.test(l)).join('\n').trim();
    r = { ...r, texto: /✅/.test(sem) ? sem : `✅ Feito.\n${sem}` };
  }
  await guardarPendentes(conversaId, r.usos, ferr);
  const respostas = quebrar(formatoWhatsApp(r.texto));
  for (const [i, t] of respostas.entries()) {
    await prisma.mensagemConversa.create({ data: { conversaId, autor: 'IA', texto: t, ...(i === 0 && r.usos.length ? { ferramentas: r.usos as unknown as object } : {}) } });
  }
  await prisma.conversa.update({ where: { id: conversaId }, data: { ultimaMensagemEm: new Date() } });
  return { respostas, usos: r.usos };
}
