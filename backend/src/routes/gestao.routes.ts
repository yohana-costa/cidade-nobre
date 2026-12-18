import { Router } from 'express';
import * as c from '../controllers/gestao.controller';
import { authMiddleware, requireAdmin, requireGerente } from '../middleware/auth';
import { upload } from '../middleware/upload';

// Gestao da barbearia: toda rota exige login da equipe.
// OPERADOR: agenda, clientes, listas e movimentar o estoque. GERENTE: + servicos, equipe e cadastro de produtos. ADMIN: + regras e usuarios.
const router = Router();
router.use(authMiddleware);

router.get('/painel', c.painel);
router.get('/contadores', c.contadores);
router.get('/agenda', c.agendaDoDia);
router.post('/agendamentos', c.criarAgendamento);
router.get('/agendamentos/:id', c.detalheAgendamento);
router.patch('/agendamentos/:id/status', c.alterarStatus);
router.put('/agendamentos/:id/corrigir', requireGerente, c.corrigirAtendimento);

router.get('/clientes', c.listaClientes);
router.get('/clientes/busca', c.buscarClientes);
router.get('/clientes/:id', c.detalheCliente);
router.put('/clientes/:id', c.atualizarCliente);
router.post('/clientes/:id/codigo-acesso', c.codigoAcesso);

router.get('/fidelidade', c.fidelidade);
router.get('/oportunidades', c.oportunidades);

router.get('/catalogo', c.catalogoGestao);
router.post('/servicos', requireGerente, c.criarServico);
router.put('/servicos/:id', requireGerente, c.atualizarServico);
router.delete('/servicos/:id', requireGerente, c.removerServico);
router.post('/servicos/:id/imagem', requireGerente, upload.single('imagem'), c.enviarImagemServico);
router.delete('/servicos/:id/imagem', requireGerente, c.removerImagemServico);
router.post('/profissionais', requireGerente, c.criarProfissional);
router.put('/profissionais/:id', requireGerente, c.atualizarProfissional);
router.delete('/profissionais/:id', requireGerente, c.removerProfissional);
router.post('/profissionais/:id/foto', requireGerente, upload.single('imagem'), c.enviarFotoProfissional);
router.delete('/profissionais/:id/foto', requireGerente, c.removerFotoProfissional);
router.post('/categorias/:id/foto', requireGerente, upload.single('imagem'), c.enviarFotoCategoria);
router.delete('/categorias/:id/foto', requireGerente, c.removerFotoCategoria);

router.get('/estoque', c.painelEstoque);
router.post('/produtos', requireGerente, c.criarProduto);
router.put('/produtos/:id', requireGerente, c.atualizarProduto);
router.delete('/produtos/:id', requireGerente, c.removerProduto);
router.post('/produtos/:id/foto', requireGerente, upload.single('imagem'), c.enviarFotoProduto);
router.delete('/produtos/:id/foto', requireGerente, c.removerFotoProduto);
router.post('/produtos/:id/movimentos', c.movimentarEstoque);
// cardapio de bebidas do site
router.get('/cardapio', c.cardapio);
router.post('/cardapio', requireGerente, c.criarItemCardapio);
router.put('/cardapio/:id', requireGerente, c.atualizarItemCardapio);
router.delete('/cardapio/:id', requireGerente, c.removerItemCardapio);
router.post('/cardapio/:id/mover', requireGerente, c.moverItemCardapio);
router.post('/cardapio/:id/foto', requireGerente, upload.single('imagem'), c.enviarFotoCardapio);
router.delete('/cardapio/:id/foto', requireGerente, c.removerFotoCardapio);
// pedidos de bebida feitos no site (qualquer pessoa da equipe atende)
router.get('/pedidos-bar', c.pedidosBar);
router.post('/pedidos-bar', c.novoPedidoBar);
router.put('/pedidos-bar/:id', c.statusPedidoBar);

router.get('/configuracoes', c.obterConfiguracao);
router.put('/configuracoes', requireAdmin, c.atualizarConfiguracao);

router.get('/mercado-pago', c.statusMercadoPago);
router.get('/mercado-pago/conectar', requireAdmin, c.conectarMercadoPago);
router.post('/mercado-pago/desconectar', requireAdmin, c.desconectarMercadoPago);
router.put('/mercado-pago', requireAdmin, c.cobrancaMercadoPago);
// atendente de IA
router.get('/atendente-ia', c.atendenteObter);
router.put('/atendente-ia', requireAdmin, c.atendenteSalvar);
router.post('/atendente-ia/whatsapp/conectar', requireAdmin, c.atendenteConectarWhatsapp);
router.post('/atendente-ia/teste', c.atendenteTestar);
router.get('/atendente-ia/teste/:telefone', c.atendenteConversaTeste);
router.delete('/atendente-ia/teste/:telefone', c.atendenteRecomecar);
router.get('/atendente-ia/conversas', c.atendenteConversas);
router.get('/atendente-ia/conversas/:id', c.atendenteConversa);
router.post('/atendente-ia/conversas/:id/assumir', c.atendenteAssumir);
router.post('/atendente-ia/conversas/:id/devolver', c.atendenteDevolver);
export default router;
