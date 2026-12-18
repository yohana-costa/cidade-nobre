import { testar, recomecarTeste } from '../services/atendente-ia.service';
import { prisma } from '../lib/prisma';
(async () => {
  const tel = '00000000000';
  await recomecarTeste(tel, true);
  for (const t of process.argv.slice(2)) {
    const r = await testar({ telefone: tel, texto: t, dono: true });
    console.log('\nDONO:', t);
    r.respostas.forEach((x: string) => console.log('  IA:', x.replace(/\n/g, ' / ')));
    console.log('  [ferr]', JSON.stringify(r.ferramentas));
  }
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
