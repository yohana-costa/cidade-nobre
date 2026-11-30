// Cliente de IA no mesmo modelo do SMG Agendamentos e do Gestor SMG: OpenAI via LangChain,
// com tool calling em loop (a IA chama as ferramentas da agenda ate ter a resposta final).
import { ChatOpenAI } from '@langchain/openai';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { config } from '../config/env';
import { falha } from '../lib/erros';

const MAX_PASSOS = 8;

export interface Ferramenta {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (input: Record<string, unknown>) => Promise<unknown>;
}
export interface Uso { name: string; input: unknown; ok: boolean; error?: string }
export interface MsgHistorico { role: 'user' | 'assistant' | 'system'; content: string }

function textoDe(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : (p as { text?: string })?.text || '')).join('').trim();
  return String(content || '').trim();
}

export async function gerarResposta(o: {
  systemPrompt: string;
  historico: MsgHistorico[];
  ferramentas: Ferramenta[];
  parar?: () => boolean; // true depois de uma ferramenta encerra o loop (ex.: chamou a equipe)
  apiKey?: string | null;
  modelo?: string | null;
}): Promise<{ texto: string; usos: Uso[]; parou?: boolean }> {
  const chave = String(o.apiKey || '').trim() || config.openai.apiKey;
  if (!chave) throw falha(503, 'Atendente de IA sem chave da OpenAI. Cadastre a chave na gestão, em Atendente IA.');
  const nomeModelo = String(o.modelo || '').trim() || config.openai.model;
  // Familia GPT-5 e de raciocinio: a API recusa function tools com reasoning_effort diferente de
  // 'none' e recusa temperature fora do padrao (mesma correcao do Barracao).
  const raciocinio = /^(gpt-5|o\d)/i.test(nomeModelo);
  const campos = {
    apiKey: chave,
    model: nomeModelo,
    ...(raciocinio ? { reasoning: { effort: 'none' } } : { temperature: 0.4 }),
    configuration: { baseURL: config.openai.baseUrl },
    // padrao do LangChain e 6 tentativas com espera: com a OpenAI fora, a resposta travava minutos
    maxRetries: 2,
    timeout: 45000,
  };
  const modelo = new ChatOpenAI(campos as ConstructorParameters<typeof ChatOpenAI>[0]);

  const usos: Uso[] = [];
  // os tipos do LangChain com zod estouram o limite do TypeScript ("excessively deep"): cast local
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Ferr = DynamicStructuredTool as any;
  const lcTools: DynamicStructuredTool[] = o.ferramentas.map(
    (t) =>
      new Ferr({
        name: t.name,
        description: t.description,
        schema: t.schema,
        func: async (input: Record<string, unknown>) => {
          try {
            const r = await t.handler(input || {});
            usos.push({ name: t.name, input, ok: (r as { ok?: boolean })?.ok !== false });
            return typeof r === 'string' ? r : JSON.stringify(r);
          } catch (e) {
            const msg = e instanceof z.ZodError ? e.issues.map((i) => i.message).join(' ') : (e as Error).message;
            usos.push({ name: t.name, input, ok: false, error: msg });
            return JSON.stringify({ ok: false, error: msg });
          }
        },
      }),
  );
  const mapa = new Map(lcTools.map((t) => [t.name, t]));
  const executavel = lcTools.length ? modelo.bindTools(lcTools) : modelo;

  const msgs: BaseMessage[] = [
    new SystemMessage(o.systemPrompt),
    ...o.historico.map((m) => (m.role === 'assistant' ? new AIMessage(m.content) : m.role === 'system' ? new SystemMessage(m.content) : new HumanMessage(m.content))),
  ];

  for (let passo = 0; passo < MAX_PASSOS; passo++) {
    const ai = (await executavel.invoke(msgs)) as AIMessage;
    msgs.push(ai);
    const chamadas = ai.tool_calls || [];
    if (!chamadas.length) return { texto: textoDe(ai.content), usos };
    for (const c of chamadas) {
      const t = mapa.get(c.name);
      let saida: string;
      try {
        saida = t ? String(await t.invoke(c.args)) : JSON.stringify({ ok: false, error: `Ferramenta ${c.name} inexistente.` });
      } catch (e) {
        // parametro fora do schema: volta para o modelo corrigir em vez de derrubar a conversa
        usos.push({ name: c.name, input: c.args, ok: false, error: (e as Error).message });
        saida = JSON.stringify({ ok: false, error: `Parâmetros inválidos para ${c.name}. Confira os campos ou pergunte ao cliente o que falta.` });
      }
      msgs.push(new ToolMessage({ content: saida, tool_call_id: c.id || c.name }));
    }
    if (o.parar && o.parar()) return { texto: '', usos, parou: true };
  }
  throw falha(502, 'O atendente excedeu o limite de passos.');
}
