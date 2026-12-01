# Matriz de rastreabilidade — especificação × código × testes

Testes em `tests/` (rodam em PostgreSQL real: PGlite por padrão ou servidor via `TEST_DATABASE_URL`).
O roteiro `scripts/e2e.cjs` repete os fluxos principais no navegador (celular), com asserções.

| Spec | Requisito | Implementação | Testes |
|---|---|---|---|
| §2 | Interface minimalista, cores pastel, mobile-first | `src/app/globals.css`, `src/components/Nav.tsx`, `src/app/(app)/**` | verificação visual (Playwright, celular 390px e computador) |
| §3 | Perfis principal/admin/colaborador; senhas com hash | `services/usuarios.ts`, `services/permissoes.ts` | `m1` — autenticação, perfis; `m4` — critério 9 |
| §3.3 | Colaborador sem custos/lucros/repasses/comissões alheias | `cadastros.listarProdutosPublico`, `vendas.obterVenda`, `comissoes.extratoComissoes` | `m2` — visão restrita; `m4` — critério 9; `m7` — dashboard bloqueado; `m8` — relatórios bloqueados |
| §4 | Cadastro de produto, modalidade única, comissão padrão 0 | `services/cadastros.ts`, `components/ProdutoForm.tsx` | `m2`; `scripts/e2e.cjs` |
| §4 | Correção de modalidade sem misturar mercadoria | `cadastros.impedimentoTrocaModalidade` | `m2` — troca de modalidade; `scripts/e2e.cjs` |
| §4 | Estoque mínimo global | `configuracoes.estoqueMinimo`, `financeiro.dashboard` | `m1`, `m7` |
| §5 | Fornecedor com CPF/CNPJ | `cadastros.salvarFornecedor`, `documentoValido` | `m2` |
| §5 | Custo médio ponderado (próprio) | `estoque.lancarEntrada`; entrada com custo do cadastro e prévia (`components/EntradaForm.tsx`) | `m3` — custo médio; custo do cadastro; `scripts/e2e.cjs` |
| §5 | Repasse em venda/consumo/perda/dano; não em devolução ao fornecedor | `estoque.lancarSaida`, `EFEITO_CLASSIFICACAO` | `m3` — consignado; `m7` — critério 3; `m8` — fornecedor |
| §6 | 8 tipos de movimentação com tipo, qtd, datas e usuário | `schema.movimentacoes`, `services/estoque.ts`, `vendas.devolverVenda` | `m3`, `m4` |
| §6 | Justificativa obrigatória em correções | `ajustarInventario`, `anularMovimentacao`, `corrigirMovimentacao` | `m3` |
| §6 | Estoque negativo permitido e destacado | `lancarSaida` (pendentes), `vendas.estoqueNegativo` | `m3`, `m4` — critério 5 |
| §6 | Divergência classificada antes do repasse | `ajustarInventario` | `m3` |
| §6 | Retroativo com valores da época | overrides em `registrarSaida`/`registrarVenda`; campos "da época" na tela de venda (admin, data passada) | `m3`, `m4` — critério 7; `scripts/e2e.cjs` |
| §6 | Saldo inicial e reconciliação sem duplicar | `definirSaldoInicial`, `afetaEstoque` | `m3` |
| §7 | Venda multi-item, pagamento dividido que fecha no total | `vendas.registrarVenda` | `m4` — critério 1 |
| §7 | Desconto só admin, rateio proporcional | `calcularItens`, `ratear` | `m1` — rateio; `m4` — critério 2 |
| §7 | Margem negativa exige autorização | `ErroMargemNegativa`, `autorizacaoAdmin` | `m4` |
| §8 | Comissão por produto sobre o líquido; estorno; ajuste negativo | `vendas`, `services/comissoes.ts` | `m4` — critérios 2 e 6 |
| §8 | Pagamentos parciais/integrais, extrato | `registrarPagamentoComissao`, `extratoComissoes` | `m4`, `m8` |
| §9 | Linhas do resultado sem duplicidade; não é lucro do salão | `financeiro.apurarResultado` | `m7` |
| §9 | Valores históricos não mudam com novos preços | colunas congeladas em `venda_itens`/`movimentacoes` | `m4` — critério 7 |
| §3.2, §9 | Consultar custos, resultados e repasses por período | `src/app/(app)/financeiro` (usa `services/financeiro.ts`) | `m7`; `scripts/e2e.cjs` |
| §10 | Dashboard | `financeiro.dashboard`, `src/app/(app)/page.tsx` | `m7` |
| §11.2 | Fornecedor: em estoque × consumo interno × vendido, quantidades e total a pagar; devoluções abatidas | `relatorios.dadosFornecedor`, `blocosFornecedor` (D25) | `m8` — relatório do fornecedor; mudança só de formato |
| §11.1–11.3 | PDFs geral, fornecedor, colaborador | `services/relatorios.ts`, `server/pdf/documento.ts` | `m8` — critério 10 |
| §11.4 | Retificação com versões preservadas | `emitirRelatorio`, `relatorio_emissoes` | `m8` — critério 8 |
| §12 | Central de Relatórios / fechamento | `relatorios.fechamento`, `src/app/(app)/relatorios` | `m8` |
| §13 | Auditoria imutável, nada apagado, sem duplicidade | `services/auditoria.ts`, gatilhos `0001`/`0002`, `chave_idempotencia` | `m1`, `m3`, `m4` (idempotência em paralelo), `m8` |
| §14 | Configurações e logotipo nos relatórios | `services/configuracoes.ts`, `src/app/(app)/configuracoes` | `m1` |
| §15 | Bloqueio após tentativas de senha erradas | `usuarios.entrar`, tabela `tentativas_login` | `m1` — tentativas repetidas; `scripts/e2e.cjs` |
| §15 | Banco persistente, auth segura, backup | `server/db`, `scripts/backup.ts`, `docs/ARQUITETURA.md` | suíte com `TEST_DATABASE_URL` |

## Adendo v1.1

| Spec | Requisito | Implementação | Testes |
|---|---|---|---|
| A1 | Relatório de inventário (geral, por fornecedor, por produto) em PDF | `relatorios.dadosInventario`, `emitirInventario`; Central de Relatórios | `m9` — inventário; `scripts/e2e.cjs` |
| A2 | Reposição e lucro por fornecedor/categoria/produto, só principal | `services/reposicao.ts`, `src/app/(app)/reposicao`, resumo no Painel | `m9` — reposição (valores conferidos à mão, exclusividade do principal); `scripts/e2e.cjs` |
| A3 | Vários produtos por venda, quantidade no próprio cartão | `src/app/(app)/vender/Pdv.tsx` | `m4` (venda multi-itens); `scripts/e2e.cjs` |
| A4 | Retirada para uso do salão pela tela de venda (admins e colaboradores) | `estoque.registrarUsoSalao`, modo "Uso do salão" no PDV | `m10` — uso do salão (idempotência, permissões, tudo-ou-nada); `scripts/e2e.cjs` |
| — | Mudar venda registrada por engano para uso do salão | `vendas.converterVendaEmUsoSalao`; tela da venda | `m10` — venda vira uso do salão (inteira e parcial); `scripts/e2e.cjs` |
| — | Cancelar e corrigir retiradas do salão; aviso "já retirado hoje" | `estoque.cancelarRetirada`, `corrigirRetirada`; histórico em Vendas; PDV | `m10` — cancelar e corrigir; `scripts/e2e.cjs` |
| — | Relatório PDF de vendas com filtro por colaborador, produto, categoria e um, vários ou todos os fornecedores (inclui "sem fornecedor") | `relatorios.dadosVendas` | `m11` — relatório PDF de vendas; `scripts/e2e.cjs` |
| — | Relatório PDF de uso do salão (filtros; incluído no fechamento) | `relatorios.dadosUsoSalao`, `emitirRelatorio` tipo `uso_salao` | `m10` — relatório PDF; `m8` — fechamento; `scripts/e2e.cjs` |
| — | Histórico de uso do salão (aba em Vendas) com os mesmos filtros; colaborador vê só as suas, sem valores | `estoque.listarUsoSalao` | `m10` — histórico; `scripts/e2e.cjs` |
| — | Histórico de vendas com produtos e filtros por produto, fornecedor, categoria, colaborador e datas | `vendas.listarVendas` (`FiltroVendas`), `src/app/(app)/vendas` | `m11` — filtros (colaborador sem filtro de fornecedor); `scripts/e2e.cjs` |
| A5 | Retirado para uso do salão como venda a preço de custo (faturamento, relatório de vendas, sem comissão) | `financeiro.apurarResultado` (`usoSalaoCents`, `faturamentoTotalCents`), `relatorios.dadosVendas`, `reposicao` | `m7` — resultado e critério 3; `m9` — reposição; `m11` — relatório de vendas com uso do salão |

## Critérios mínimos de funcionamento (§17)

| # | Critério | Teste |
|---|---|---|
| 1 | Venda com múltiplos produtos e pagamento dividido | `m4-vendas-comissoes` › critério 1 |
| 2 | Descontos com comissões e repasses corretos | `m4-vendas-comissoes` › critério 2 |
| 3 | Consumo interno de consignado: repasse sem venda a cliente (no faturamento a preço de custo, adendo A5) | `m7-financeiro` › critério 3 |
| 4 | Perdas, danos e diferenças de inventário | `m3-estoque` › consumo/perda/dano; divergência de inventário |
| 5 | Venda com estoque negativo e regularização | `m3-estoque` › estoque negativo; `m4` › critério 5 |
| 6 | Cancelar venda com comissão já paga | `m4-vendas-comissoes` › critério 6 |
| 7 | Retroativo preservando valores históricos | `m3-estoque` › retroativo; `m4` › critério 7 |
| 8 | Corrigir movimentação e emitir relatório retificado | `m8-relatorios` › critério 8 |
| 9 | Colaborador sem acesso a dados restritos | `m4` › critério 9 (+ `m2`, `m7`, `m8`) |
| 10 | Totais dos PDFs = base de dados | `m8-relatorios` › critério 10 (texto extraído do PDF) |
