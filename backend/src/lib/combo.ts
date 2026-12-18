// Combo da barbearia (pedido da equipe, 18/12/2026): servico que tem "preco com corte" (ex.: Barba,
// R$ 70 avulsa e R$ 50 com corte) sai pelo preco de combo quando o atendimento tem qualquer corte
// (Corte masculino, Corte masculino + penteado, Corte kids...). Antes o combo so existia como o
// servico "Corte + Barba"; quem lancava corte + barba separados pagava a barba avulsa (R$ 200 em vez de R$ 180).
const semAcento = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export const ehCorte = (nome: string) => semAcento(nome).startsWith('corte');

/** Preco de cada item (na ordem) com o combo aplicado. */
export function precosComCombo<T extends { nome: string; precoCentavos: number; precoComCorteCentavos?: number | null }>(itens: T[]): number[] {
  const temCorte = itens.some((i) => ehCorte(i.nome) && i.precoComCorteCentavos == null);
  return itens.map((i) => (temCorte && i.precoComCorteCentavos != null ? i.precoComCorteCentavos : i.precoCentavos));
}
