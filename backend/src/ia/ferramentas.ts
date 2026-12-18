// Ferramentas do atendente de IA: a unica fonte de informacao dele e o sistema da barbearia.
// Mesma logica do Agente de Atendimento do SMG Agendamentos, ligada na agenda da Cidade Nobre.
import { precosComCombo } from '../lib/combo';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { config } from '../config/env';
import { addDays, dow, fDM, hoje, tmin, DATA_RE, HORA_RE } from '../lib/datas';
import { reais } from '../lib/base';
import { Cfg } from '../services/configuracao.service';
import * as agenda from '../services/agenda.service';
import * as pagamentos from '../services/pagamentos.service';
import { Ferramenta } from './cliente-openai';

export const DIAS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
export const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: v % 1 ? 2 : 0 });
export const semAcento = (v: unknown) => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export interface Contexto {
  conversaId: string;
  telefone: string; // so digitos, com DDD (sem 55)
  clienteId: string | null;
  nomeContato: string | null;
  cfg: Cfg;
  escalonou: boolean;
  motivoEscalonamento: string | null;
  // mensagens que o sistema manda depois do texto da IA, sem passar pelo modelo (QR do Pix, copia e cola)
  anexos?: Anexo[];
}
export type Anexo = { tipo: 'imagem'; url: string; legenda?: string } | { tipo: 'texto'; texto: string };

// Celular chega com ou sem o 9 depois do DDD: procura o cadastro pelos dois jeitos.
export function variantesTelefone(tel: string) {
  const d = String(tel || '').replace(/\D/g, '');
  const v = new Set([d]);
  if (/^\d{2}9\d{8}$/.test(d)) v.add(d.slice(0, 2) + d.slice(3));
  if (/^\d{2}[6-9]\d{7}$/.test(d)) v.add(d.slice(0, 2) + '9' + d.slice(2));
  return [...v];
}

const dataBr = (iso: string) => `${DIAS[dow(iso)]}, ${fDM(iso)}`;

export function criarFerramentas(ctx: Contexto): Ferramenta[] {
  // O historico guarda so o texto: da segunda mensagem em diante o modelo costuma mandar o NOME do
  // servico ou do barbeiro em vez do id. Aceita os dois (licao do SMG Agendamentos).
  async function idsDeServicos(lista: unknown) {
    const nomes = (Array.isArray(lista) ? lista : [lista]).map(String).filter(Boolean);
    const servicos = await prisma.servico.findMany({ where: { ativo: true, visivel: true }, select: { id: true, nome: true } });
    const ids: string[] = [];
    const naoAchados: string[] = [];
    for (const v of nomes) {
      if (servicos.some((x) => x.id === v)) { ids.push(v); continue; }
      const alvo = semAcento(v);
      // so aceita nome exato ou trecho do nome; "corte masculino com barba" NAO vira "Corte masculino" (a barba sumia sem aviso)
      const achado = servicos.find((x) => semAcento(x.nome) === alvo) || servicos.find((x) => semAcento(x.nome).includes(alvo));
      if (achado) ids.push(achado.id);
      else naoAchados.push(v);
    }
    return { ids: [...new Set(ids)], naoAchados };
  }
  async function idDeProfissional(v: unknown) {
    const s = String(v || '').trim();
    if (!s || /^(any|qualquer|sem prefer)/i.test(semAcento(s))) return 'any';
    const pros = await prisma.profissional.findMany({ where: { ativo: true }, select: { id: true, nome: true } });
    if (pros.some((x) => x.id === s)) return s;
    const alvo = semAcento(s);
    const achado = pros.find((x) => semAcento(x.nome) === alvo) || pros.find((x) => semAcento(x.nome).includes(alvo));
    return achado ? achado.id : null;
  }
  async function nomesDosPros() {
    const pros = await prisma.profissional.findMany({ select: { id: true, nome: true } });
    return new Map(pros.map((p) => [p.id, p.nome]));
  }
  async function clienteAtual() {
    if (ctx.clienteId) return prisma.cliente.findUnique({ where: { id: ctx.clienteId } });
    const c = await prisma.cliente.findFirst({ where: { telefone: { in: variantesTelefone(ctx.telefone) } } });
    if (c) {
      ctx.clienteId = c.id;
      await prisma.conversa.update({ where: { id: ctx.conversaId }, data: { clienteId: c.id } });
    }
    return c;
  }
  async function agendamentoDoCliente(id: unknown) {
    const c = await clienteAtual();
    if (!c) return null;
    const a = await prisma.agendamento.findFirst({ where: { id: String(id || ''), clienteId: c.id }, include: { itens: { orderBy: { ordem: 'asc' } } } });
    return a;
  }
  const filtrarHora = <T extends { time: string }>(slots: T[], aPartir?: string): T[] => (aPartir && HORA_RE.test(aPartir) ? slots.filter((x) => tmin(x.time) >= tmin(aPartir)) : slots);

  return [
    {
      name: 'listar_servicos',
      description: 'Serviços da barbearia com preço, duração e quais barbeiros fazem. Passe `busca` com o que o cliente quer (ex.: "barba", "corte", "sobrancelha") para receber só o que interessa.',
      schema: z.object({ busca: z.string().optional().describe('Palavra do serviço ou categoria que o cliente procura') }),
      handler: async ({ busca }) => {
        const todos = await prisma.servico.findMany({
          where: { ativo: true, visivel: true },
          include: { categoria: true, profissionais: { where: { ativo: true }, select: { nome: true } } },
          orderBy: [{ ordem: 'asc' }, { nome: 'asc' }],
        });
        const termos = semAcento(busca).split(/\s+/).filter((t) => t.length >= 3);
        const lista = termos.length
          ? todos.filter((s) => { const alvo = semAcento(`${s.nome} ${s.categoria.nome} ${s.descricao}`); return termos.some((t) => alvo.includes(t) || alvo.includes(t.replace(/s$/, ''))); })
          : todos;
        if (termos.length && !lista.length) return { ok: true, servicos: [], aviso: 'Nenhum serviço com esse termo. Não invente: diga o que a barbearia faz.', categorias: [...new Set(todos.map((s) => s.categoria.nome))] };
        return {
          ok: true,
          ...(termos.length ? {} : { aviso: 'Lista completa: não mande tudo para o cliente; mostre só o que interessa a ele.' }),
          servicos: lista.map((s) => ({ id: s.id, nome: s.nome, categoria: s.categoria.nome, descricao: s.descricao || undefined, preco: brl(reais(s.precoCentavos)), ...(s.precoComCorteCentavos != null ? { precoJuntoComCorte: brl(reais(s.precoComCorteCentavos)) } : {}), duracaoMin: s.duracaoMin, barbeiros: s.profissionais.map((p) => p.nome) })),
        };
      },
    },
    {
      name: 'listar_barbeiros',
      description: 'Barbeiros/profissionais da barbearia, com o dia de folga de cada um e os serviços que fazem.',
      schema: z.object({}),
      handler: async () => {
        const pros = await prisma.profissional.findMany({ where: { ativo: true }, orderBy: [{ ordem: 'asc' }, { nome: 'asc' }], include: { servicos: { where: { ativo: true, visivel: true }, select: { nome: true } } } });
        return { ok: true, barbeiros: pros.map((p) => ({ id: p.id, nome: p.nome, folga: p.folgas.map((d) => DIAS[d]), servicos: p.servicos.map((s) => s.nome) })) };
      },
    },
    {
      name: 'consultar_horarios',
      description:
        'Horários LIVRES de verdade na agenda. Passe os serviços escolhidos (nomes ou ids). Com `data` (AAAA-MM-DD) devolve os horários daquele dia; sem data, os próximos dias com vaga. ' +
        'Se o cliente pediu um horário, passe `hora_desejada` (HH:MM); se só pode depois de um horário, `a_partir_de`. Para remarcar, passe `agendamento_id` (os serviços dele são usados).',
      schema: z.object({
        servicos: z.array(z.string()).optional().describe('Nomes ou ids dos serviços'),
        barbeiro: z.string().optional().describe('Nome ou id do barbeiro; vazio = qualquer um'),
        data: z.string().optional().describe('AAAA-MM-DD'),
        hora_desejada: z.string().optional().describe('HH:MM'),
        a_partir_de: z.string().optional().describe('HH:MM'),
        agendamento_id: z.string().optional(),
      }),
      handler: async (inp) => {
        let ids: string[] = [];
        let ignorar: string | null = null;
        if (inp.agendamento_id) {
          const a = await agendamentoDoCliente(inp.agendamento_id);
          if (!a) return { ok: false, error: 'Agendamento não encontrado para este cliente. Use meus_agendamentos.' };
          ids = a.itens.map((i) => i.servicoId);
          ignorar = a.id;
        }
        if (Array.isArray(inp.servicos) && inp.servicos.length) {
          const r = await idsDeServicos(inp.servicos);
          if (r.naoAchados.length) return { ok: false, error: `Serviço não encontrado: ${r.naoAchados.join(', ')}. Use listar_servicos e mande um item por serviço, com o nome exato (ex.: ["Corte masculino", "Barba"]).` };
          ids = r.ids;
        }
        if (!ids.length) return { ok: false, error: 'Falta saber o serviço. Pergunte ao cliente o que ele quer fazer.' };
        const pro = await idDeProfissional(inp.barbeiro);
        if (!pro) return { ok: false, error: 'Barbeiro não encontrado. Use listar_barbeiros.' };
        const nomes = await nomesDosPros();
        const aPartir = String(inp.a_partir_de || '');
        const hd = String(inp.hora_desejada || '');
        const data = String(inp.data || '');
        if (data) {
          if (!DATA_RE.test(data)) return { ok: false, error: 'Data inválida: use AAAA-MM-DD do calendário.' };
          const d = await agenda.horariosDoDia(ids, pro, data, ignorar);
          const base = { ok: true, data: dataBr(data), duracaoMin: d.dur };
          if ('past' in d && d.past) return { ...base, livres: [], aviso: 'Essa data já passou.' };
          if ('tooFar' in d && d.tooFar) return { ...base, livres: [], aviso: 'A agenda abre com até 60 dias de antecedência.' };
          if (d.closed) return { ...base, fechado: true, livres: [], aviso: 'A barbearia não abre neste dia. Ofereça o próximo dia aberto.' };
          let livres = filtrarHora(d.slots, aPartir);
          let pedido: Record<string, unknown> | undefined;
          if (HORA_RE.test(hd)) {
            const naGrade = livres.find((x) => x.time === hd);
            if (naGrade) pedido = { hora: hd, livre: true, barbeiro: nomes.get(naGrade.proId) };
            else {
              // fora da grade (ex.: 15:00): confere se cabe, como o horario personalizado do site
              const c = await agenda.conferirHorario({ serviceIds: ids.join(','), proId: pro, date: data, time: hd }, ignorar);
              pedido = c.ok ? { hora: hd, livre: true, barbeiro: c.proId ? nomes.get(c.proId) : undefined } : { hora: hd, livre: false, motivo: c.reason, proximoLivreNoDia: c.next };
            }
            // os mais proximos do pedido primeiro
            livres = [...livres].sort((a, b) => Math.abs(tmin(a.time) - tmin(hd)) - Math.abs(tmin(b.time) - tmin(hd)));
          }
          return {
            ...base,
            ...(d.proOff ? { aviso: 'O barbeiro escolhido está de folga neste dia.' } : {}),
            ...(pedido ? { horarioPedido: pedido } : {}),
            livres: livres.slice(0, 6).map((x) => ({ hora: x.time, barbeiro: pro === 'any' ? nomes.get(x.proId) : undefined })).sort((a, b) => a.hora.localeCompare(b.hora)),
            ...(livres.length ? {} : { semVaga: 'Dia aberto, mas sem horário livre para isso. Ofereça outro dia (consulte sem data).' }),
          };
        }
        const disp = await agenda.disponibilidade({ serviceIds: ids.join(','), proId: pro }, ignorar);
        const dias = disp.days
          .map((d) => ({ data: dataBr(d.date), iso: d.date, livres: filtrarHora(d.slots.filter((s) => s.proId).map((s) => ({ time: s.time, proId: s.proId as string })), aPartir) }))
          .filter((d) => d.livres.length)
          .slice(0, 5)
          .map((d) => ({ data: d.data, dataIso: d.iso, livres: d.livres.slice(0, 6).map((x) => x.time) }));
        return { ok: true, proximosDias: dias, ...(dias.length ? {} : { aviso: 'Sem vaga nos próximos dias. Pergunte outra data ou chame a equipe.' }) };
      },
    },
    {
      name: 'registrar_nome_cliente',
      description: 'Guarda o nome do cliente deste WhatsApp (só o PRÓPRIO nome dele). Use quando ele disser o nome e ainda não tiver cadastro.',
      schema: z.object({ nome: z.string().min(2) }),
      handler: async ({ nome }) => {
        const c = await clienteAtual();
        if (c) return { ok: true, nome: c.nome, aviso: `Este WhatsApp já é do cadastro de ${c.nome}.` };
        ctx.nomeContato = String(nome).trim().slice(0, 80);
        await prisma.conversa.update({ where: { id: ctx.conversaId }, data: { nomeContato: ctx.nomeContato } });
        return { ok: true, nome: ctx.nomeContato };
      },
    },
    {
      name: 'criar_agendamento',
      description:
        'Registra o agendamento na agenda (mesmas regras do site). Dois passos: 1) chame SEM confirmado assim que o cliente escolher o horário: confere se está livre e devolve o resumo para você mostrar e perguntar se pode confirmar; ' +
        '2) com o sim do cliente, chame de novo com os mesmos campos e confirmado=true. Um agendamento por pessoa. Precisa do nome do cliente se ele ainda não tiver cadastro. Devolve o link de pagamento quando a barbearia cobra online.',
      schema: z.object({
        servicos: z.array(z.string()).min(1).describe('Nomes ou ids dos serviços'),
        barbeiro: z.string().optional().describe('Nome ou id; vazio = qualquer um'),
        data: z.string().describe('AAAA-MM-DD'),
        hora: z.string().describe('HH:MM'),
        nome: z.string().optional().describe('Nome do cliente, se ainda não tiver cadastro'),
        para_quem: z.string().optional().describe('Se o horário for de outra pessoa (filho, amigo), o nome dela'),
        confirmado: z.boolean().optional().describe('true só depois de o cliente confirmar o resumo'),
      }),
      handler: async (inp) => {
        const r = await idsDeServicos(inp.servicos);
        if (r.naoAchados.length || !r.ids.length) return { ok: false, error: `Serviço não encontrado: ${r.naoAchados.join(', ')}. Use listar_servicos e mande um item por serviço, com o nome exato (ex.: ["Corte masculino", "Barba"]).` };
        const pro = await idDeProfissional(inp.barbeiro);
        if (!pro) return { ok: false, error: 'Barbeiro não encontrado. Use listar_barbeiros.' };
        if (!/^\d{10,11}$/.test(ctx.telefone)) return { ok: false, error: 'Telefone do cliente inválido; chame a equipe.' };
        const c = await clienteAtual();
        const nome = c?.nome || String(inp.nome || ctx.nomeContato || '').trim();
        if (nome.length < 3) return { ok: false, error: 'Falta o nome do cliente. Pergunte o nome dele antes de agendar.' };
        // confere o horario antes (sem isso a IA dizia "outro cliente acabou de reservar" para horario que so tinha passado do prazo minimo)
        const dia = await agenda.horariosDoDia(r.ids, pro, String(inp.data)).catch(() => null);
        const livres = dia && !dia.closed ? [...new Set(dia.slots.map((s) => s.time))] : [];
        if (!livres.includes(String(inp.hora))) {
          return {
            ok: false,
            error: `${fDM(String(inp.data))} às ${inp.hora} não está livre para esse serviço${pro !== 'any' ? ' com esse barbeiro' : ''} (ocupado ou já dentro do prazo mínimo de antecedência).`,
            horariosLivres: livres.slice(0, 6),
            instrucao: 'Não diga que outro cliente reservou. Diga que esse horário não está disponível e ofereça os horários livres que vieram aqui (no máximo 6).',
          };
        }
        if (!inp.confirmado) {
          const servs0 = await prisma.servico.findMany({ where: { id: { in: r.ids } }, select: { id: true, nome: true, precoCentavos: true, precoComCorteCentavos: true } });
          const servs = r.ids.map((id) => servs0.find((x) => x.id === id)!).filter(Boolean);
          // combo: barba com corte sai pelo preco de combo (igual ao que a agenda grava)
          const precos = precosComCombo(servs);
          const nomesPro = await nomesDosPros();
          return {
            ok: true, precisaConfirmar: true,
            resumo: {
              cliente: inp.para_quem ? `${String(inp.para_quem)} (marcado no nome de ${nome})` : nome,
              servicos: servs.map((s) => s.nome).join(' + '),
              barbeiro: pro === 'any' ? 'sem preferência (o sistema escolhe um livre)' : nomesPro.get(pro),
              dia: dataBr(String(inp.data)), hora: String(inp.hora),
              valor: brl(precos.reduce((s, x) => s + x, 0) / 100),
            },
            instrucao: 'AINDA NÃO ESTÁ MARCADO: diga que o horário está livre (nunca "reservado", "marcado" ou "confirmado" antes do sim). Mostre o resumo numa mensagem só (nome, serviço, barbeiro, dia, hora e valor) e pergunte se pode confirmar. Se o cliente ainda não disse a preferência de barbeiro, pergunte junto ("tem preferência de barbeiro ou pode ser qualquer um?"). Só com o sim chame de novo com confirmado=true.',
          };
        }
        if (!c && inp.nome) {
          ctx.nomeContato = nome;
          await prisma.conversa.update({ where: { id: ctx.conversaId }, data: { nomeContato: nome } });
        }
        const res = await pagamentos.agendarComPagamento({ serviceIds: r.ids, proId: pro, date: inp.data, time: inp.hora, name: nome, phone: c?.telefone || ctx.telefone }, null, 'ia');
        ctx.clienteId = res.clienteId;
        await prisma.conversa.update({ where: { id: ctx.conversaId }, data: { clienteId: res.clienteId } });
        const nomes = await nomesDosPros();
        const a = res.appt;
        const pag = a.payment && a.payment.status === 'pendente' && a.payment.link;
        return {
          ok: true,
          servicos: a.items.map((i) => i.name),
          barbeiro: nomes.get(a.proId),
          data: dataBr(a.date),
          hora: a.time,
          valor: brl(a.price),
          ...(pag
            ? { agendamento_id: a.id, pagamento: 'pendente', prazoMinutos: config.mercadoPago.prazoPagamentoMin, instrucao: `O horário fica RESERVADO por ${config.mercadoPago.prazoPagamentoMin} minutos e só é confirmado depois do pagamento. Não mande link ainda: pergunte se ele prefere pagar no Pix ou no cartão de crédito e, com a resposta, use pagar_agendamento.` }
            : { pagamento: 'na barbearia', instrucao: 'Agendamento confirmado; o pagamento é feito na barbearia.' }),
        };
      },
    },
    {
      name: 'pagar_agendamento',
      description:
        'Gera o pagamento de um agendamento reservado (aguardando pagamento) na forma que o cliente escolheu. Pix: o sistema já manda o QR Code e o código copia e cola logo depois da sua mensagem. ' +
        'Cartão: devolve o link do Mercado Pago para você mandar.',
      schema: z.object({
        forma: z.enum(['pix', 'cartao']).describe('pix ou cartao (cartão de crédito ou débito)'),
        agendamento_id: z.string().optional().describe('Id do agendamento; vazio = o último reservado deste cliente'),
      }),
      handler: async (inp) => {
        const c = await clienteAtual();
        if (!c) return { ok: false, error: 'Este cliente não tem agendamento aguardando pagamento.' };
        const a = await prisma.agendamento.findFirst({
          where: { clienteId: c.id, pagamentoStatus: 'pendente', status: { not: 'cancelado' }, ...(inp.agendamento_id ? { id: inp.agendamento_id } : {}) },
          orderBy: { criadoEm: 'desc' },
        });
        if (!a) return { ok: false, error: 'Nenhum agendamento aguardando pagamento (pode já estar pago ou o prazo acabou).' };
        if (inp.forma === 'cartao') {
          if (!a.pagamentoLink) return { ok: false, error: 'Sem link de cartão para este agendamento; chame a equipe.' };
          return { ok: true, forma: 'cartão', link: a.pagamentoLink, instrucao: 'Mande o link (URL pura) e diga que é só pagar por ele; a confirmação chega sozinha.' };
        }
        try {
          const pix = await pagamentos.pixDoAgendamento(a.id);
          ctx.anexos = [
            ...(pix.imagem ? [{ tipo: 'imagem' as const, url: pix.imagem, legenda: `Pix de ${brl(pix.valor)}` }] : []),
            { tipo: 'texto', texto: pix.copiaECola },
          ];
          return { ok: true, forma: 'pix', valor: brl(pix.valor), instrucao: 'O QR Code e o código copia e cola vão logo depois da sua mensagem, NÃO escreva o código. Diga numa frase curta que está mandando o Pix (pode pagar pelo QR ou copiar o código) e que a confirmação chega sozinha quando o pagamento cair.' };
        } catch (e) {
          console.error('[ia] Pix do agendamento falhou', a.id, e);
          return { ok: false, error: 'Não consegui gerar o Pix agora. Ofereça o pagamento no cartão (pagar_agendamento com forma cartao).' };
        }
      },
    },
    {
      name: 'meus_agendamentos',
      description: 'Agendamentos futuros do cliente deste WhatsApp (diz se está aguardando pagamento) e os últimos atendimentos (com qual barbeiro). Use para confirmar, remarcar, cancelar ou "o mesmo barbeiro da última vez".',
      schema: z.object({}),
      handler: async () => {
        const c = await clienteAtual();
        if (!c) return { ok: true, cadastro: false, futuros: [], ultimos: [] };
        const T = hoje();
        const [fut, ult, nomes] = await Promise.all([
          prisma.agendamento.findMany({ where: { clienteId: c.id, data: { gte: T }, status: { in: ['agendado', 'confirmado'] } }, include: { itens: { orderBy: { ordem: 'asc' } } }, orderBy: [{ data: 'asc' }, { hora: 'asc' }], take: 5 }),
          prisma.agendamento.findMany({ where: { clienteId: c.id, status: 'concluido' }, include: { itens: { orderBy: { ordem: 'asc' } } }, orderBy: [{ data: 'desc' }, { hora: 'desc' }], take: 3 }),
          nomesDosPros(),
        ]);
        return {
          ok: true,
          cliente: c.nome,
          futuros: fut.map((a) => ({
            id: a.id, data: dataBr(a.data), dataIso: a.data, hora: a.hora, servicos: a.itens.map((i) => i.nome), barbeiro: nomes.get(a.profissionalId), valor: brl(reais(a.precoCentavos)),
            pagamento: a.pagamentoStatus === 'pendente' ? 'aguardando pagamento (use pagar_agendamento)' : a.pagamentoStatus === 'pago' ? 'pago' : 'na barbearia',
          })),
          ultimos: ult.map((a) => ({ data: fDM(a.data), servicos: a.itens.map((i) => i.nome), barbeiro: nomes.get(a.profissionalId) })),
        };
      },
    },
    {
      name: 'remarcar_agendamento',
      description: 'Troca dia/hora (e, se quiser, o barbeiro) de um agendamento do cliente. Antes confira o novo horário em consultar_horarios com agendamento_id e só execute depois de o cliente confirmar.',
      schema: z.object({ agendamento_id: z.string(), data: z.string().describe('AAAA-MM-DD'), hora: z.string().describe('HH:MM'), barbeiro: z.string().optional() }),
      handler: async (inp) => {
        const a = await agendamentoDoCliente(inp.agendamento_id);
        if (!a) return { ok: false, error: 'Agendamento não encontrado. Use meus_agendamentos.' };
        const pro = inp.barbeiro ? await idDeProfissional(inp.barbeiro) : a.profissionalEscolhidoId || 'any';
        if (!pro) return { ok: false, error: 'Barbeiro não encontrado.' };
        const v = await agenda.alterarDoCliente(a.id, a.clienteId, { serviceIds: a.itens.map((i) => i.servicoId), proId: pro, date: inp.data, time: inp.hora });
        const nomes = await nomesDosPros();
        return { ok: true, servicos: v.items.map((i) => i.name), barbeiro: nomes.get(v.proId), data: dataBr(v.date), hora: v.time };
      },
    },
    {
      name: 'cancelar_agendamento',
      description: 'Cancela um agendamento do cliente. Só execute depois de o cliente confirmar que quer cancelar aquele horário (diga serviço, dia e hora antes). Horário já pago não cancela por aqui: chame a equipe.',
      schema: z.object({ agendamento_id: z.string() }),
      handler: async (inp) => {
        const a = await agendamentoDoCliente(inp.agendamento_id);
        if (!a) return { ok: false, error: 'Agendamento não encontrado. Use meus_agendamentos.' };
        const v = await agenda.cancelarDoCliente(a.id, a.clienteId);
        return { ok: true, cancelado: { data: dataBr(v.date), hora: v.time, servicos: v.items.map((i) => i.name) } };
      },
    },
    {
      name: 'pontos_do_clube',
      description: 'Saldo de pontos do cliente no Clube Cidade Nobre (fidelidade) e quanto falta para o benefício.',
      schema: z.object({}),
      handler: async () => {
        const c = await clienteAtual();
        const regra = `A cada R$ 1 pago no atendimento o cliente ganha ${ctx.cfg.pointsPerReal} ponto(s); com ${ctx.cfg.redeemPoints} pontos troca por ${ctx.cfg.benefitTitle}. Indicando um amigo ganha ${ctx.cfg.referralBonus} pontos quando o amigo for atendido.`;
        if (!c) return { ok: true, cadastro: false, regra };
        const s = await prisma.movimentoPontos.aggregate({ where: { clienteId: c.id }, _sum: { pontos: true } });
        const saldo = s._sum.pontos || 0;
        return { ok: true, saldo, faltam: Math.max(0, ctx.cfg.redeemPoints - saldo), podeResgatar: saldo >= ctx.cfg.redeemPoints, regra, onde: `${config.siteUrl} (área Clube, entrando com o telefone)` };
      },
    },
    {
      name: 'listar_produtos',
      description: 'Produtos à venda (pomadas, óleos, shampoos, acessórios de celular) e bebidas do cardápio da barbearia, com preço. Passe `busca` com o que o cliente procura.',
      schema: z.object({ busca: z.string().optional() }),
      handler: async ({ busca }) => {
        const [prods, bebidas] = await Promise.all([
          prisma.produto.findMany({ where: { ativo: true, quantidade: { gt: 0 }, vitrine: { in: ['celular', 'barbearia'] } }, orderBy: { nome: 'asc' } }),
          prisma.itemCardapio.findMany({ where: { ativo: true, visivel: true }, orderBy: [{ categoria: 'asc' }, { ordem: 'asc' }] }),
        ]);
        const termos = semAcento(busca).split(/\s+/).filter((t) => t.length >= 3);
        const casa = (txt: string) => !termos.length || termos.some((t) => semAcento(txt).includes(t) || semAcento(txt).includes(t.replace(/s$/, '')));
        const produtos = prods.filter((p) => casa(`${p.nome} ${p.categoria} ${p.descricao}`)).slice(0, 12).map((p) => ({ nome: p.nome, categoria: p.categoria, preco: brl(reais(p.precoCentavos)) }));
        const cardapio = bebidas.filter((b) => casa(`${b.nome} ${b.categoria}`)).slice(0, 12).map((b) => ({ nome: b.nome, preco: b.precoCentavos ? brl(reais(b.precoCentavos)) : 'cortesia' }));
        return { ok: true, produtos, bebidas: cardapio, comprar: `Produtos: pelo site ${config.siteUrl} ou na barbearia. Bebidas: pedidas na barbearia pelo cardápio ${config.siteUrl}/cardapio.` };
      },
    },
    {
      name: 'chamar_equipe',
      description:
        'Passa o atendimento para uma pessoa da equipe. Use quando: o cliente pedir para falar com alguém; a informação não estiver no sistema nem nas Informações do negócio; reclamação; estorno ou horário já pago; qualquer coisa fora do que você consegue fazer. Depois disso você para de responder nesta conversa.',
      schema: z.object({ motivo: z.string().describe('Resumo curto do que o cliente precisa, para a equipe') }),
      handler: async ({ motivo }) => {
        ctx.escalonou = true;
        ctx.motivoEscalonamento = String(motivo || '').slice(0, 300);
        return { ok: true };
      },
    },
  ];
}


