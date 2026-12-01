/**
 * Relatórios em PDF, versões e retificações (spec §11, §12).
 *
 * Cada emissão grava: os dados numéricos usados (JSON), o hash desses dados, o PDF gerado,
 * quem emitiu e quando. Reemitir o mesmo relatório:
 *   - sem mudança nos dados → devolve a versão já existente (nenhuma versão nova);
 *   - com mudança (ex.: correção retroativa) → nova versão marcada como RETIFICADA,
 *     com a lista de alterações; as versões anteriores permanecem arquivadas e imutáveis.
 * A "posição atual do estoque" do relatório geral é um retrato do momento da emissão e,
 * por isso, não entra no hash (não gera retificação sozinha).
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, gte, lte, ne, sql } from "drizzle-orm";
import type { DB } from "../db";
import {
  auditoria, categorias, fornecedores, movimentacoes, produtos, relatorioEmissoes, usuarios,
  vendaDevolucoes, vendaItens, vendas,
} from "../db/schema";
import { ErroNegocio } from "../erros";
import { formatarBRL, formatarPercentual } from "@/domain/money";
import { formatarData, formatarDataHora, hoje } from "@/domain/datas";
import { rotuloMovimento } from "@/domain/rotulos";
import { renderizarPdf, type Bloco, type ModeloDocumento } from "../pdf/documento";
import { obterConfiguracoes } from "./configuracoes";
import { extratoComissoes, resumoComissoes } from "./comissoes";
import {
  apurarResultado, movimentacaoPorTipo, pagamentosPorForma, rankingColaboradores, rankingProdutos, repassesPorFornecedor,
  totaisComissoesPeriodo, validarPeriodo, valoresEstoque, type Periodo,
} from "./financeiro";
import { exigirAdmin, type Ator } from "./permissoes";
import { listarUsoSalao, type FiltroUsoSalao } from "./estoque";
import { listarVendas } from "./vendas";
import { arred } from "@/domain/money";

export type TipoRelatorio = "geral" | "fornecedor" | "colaborador" | "comissoes" | "uso_salao" | "vendas";
export type TipoEmissao = TipoRelatorio | "inventario";

const R = formatarBRL;
export { rotuloMovimento };
const ROTULO_FORMA: Record<string, string> = { pix: "Pix", dinheiro: "Dinheiro", debito: "Débito", credito: "Crédito" };


// ───────────────────────────── Dados ─────────────────────────────

export async function dadosGeral(db: DB, ator: Ator, p: Periodo) {
  const resultado = await apurarResultado(db, ator, p);
  const estoque = await valoresEstoque(db, ator);
  const movs = await movimentacaoPorTipo(db, ator, p);
  const entradas = movs.filter((m) => m.tipo === "entrada");
  return {
    totais: {
      faturamentoBrutoCents: resultado.faturamentoBrutoCents,
      descontosCents: resultado.descontosCents,
      devolucoesCents: resultado.devolucoesCents,
      receitaLiquidaCents: resultado.receitaLiquidaCents,
      usoSalaoCents: resultado.usoSalaoCents,
      faturamentoTotalCents: resultado.faturamentoTotalCents,
      cmvProprioCents: resultado.cmvProprioCents,
      repassesVendidosCents: resultado.repassesVendidosCents,
      comissoesCents: resultado.comissoesCents,
      consumoInternoCents: resultado.consumoInternoCents,
      perdasDanosCents: resultado.perdasDanosCents,
      resultadoEstimadoCents: resultado.resultadoEstimadoCents,
      repasseDevidoTotalCents: resultado.repasseDevidoTotalCents,
      quantidadeVendas: resultado.quantidadeVendas,
      unidadesVendidas: resultado.unidadesVendidas,
      entradasUnidades: entradas.reduce((a, m) => a + m.unidades, 0),
      entradasValorCents: entradas.reduce((a, m) => a + m.valorCustoCents, 0),
    },
    resultado,
    pagamentos: await pagamentosPorForma(db, ator, p),
    movimentacoes: movs,
    rankingProdutos: await rankingProdutos(db, ator, p, 15),
    rankingColaboradores: await rankingColaboradores(db, ator, p),
    comissoes: await totaisComissoesPeriodo(db, ator, p),
    fornecedores: await repassesPorFornecedor(db, ator, p),
    posicaoEstoque: {
      custoEstoqueProprioCents: estoque.custoEstoqueProprioCents,
      valorConsignadoEmPoderCents: estoque.valorConsignadoEmPoderCents,
      valorEstoqueAPrecoDeVendaCents: estoque.valorEstoqueAPrecoDeVendaCents,
      produtosComSaldoNegativo: estoque.unidadesNegativas,
    },
  };
}

export async function dadosFornecedor(db: DB, ator: Ator, fornecedorId: number, p: Periodo) {
  exigirAdmin(ator);
  const [f] = await db.select().from(fornecedores).where(eq(fornecedores.id, fornecedorId));
  if (!f) throw new ErroNegocio("Fornecedor não encontrado.");
  // Movimentações de consignado deste fornecedor que geraram (ou estornaram) repasse no período.
  const movs = await db
    .select({
      id: movimentacoes.id,
      data: movimentacoes.dataEfetiva,
      produtoId: movimentacoes.produtoId,
      produto: produtos.nome,
      tipo: movimentacoes.tipo,
      classificacao: movimentacoes.classificacao,
      quantidade: sql<number>`(-${movimentacoes.quantidade})::int`,
      totalCents: movimentacoes.repasseTotalCents,
      vendaItemId: movimentacoes.vendaItemId,
      dataVenda: vendas.dataEfetiva,
    })
    .from(movimentacoes)
    .innerJoin(produtos, eq(produtos.id, movimentacoes.produtoId))
    .leftJoin(vendaItens, eq(vendaItens.id, movimentacoes.vendaItemId))
    .leftJoin(vendas, eq(vendas.id, vendaItens.vendaId))
    .where(and(
      eq(movimentacoes.fornecedorId, fornecedorId),
      eq(movimentacoes.modalidade, "consignado"),
      eq(movimentacoes.anulada, false),
      ne(movimentacoes.repasseTotalCents, 0),
      gte(movimentacoes.dataEfetiva, p.de),
      lte(movimentacoes.dataEfetiva, p.ate),
    ))
    .orderBy(asc(movimentacoes.dataEfetiva), asc(movimentacoes.id));

  type Origem = "vendido" | "consumo" | "perdas";
  const origem = (t: string, c: string | null): Origem =>
    t === "venda" || t === "devolucao_venda" ? "vendido" : t === "consumo_interno" || c === "consumo_interno" ? "consumo" : "perdas";

  // Devoluções de venda são abatidas da própria venda (não aparecem como linhas separadas).
  const detalhe = new Map<string, { data: string; produtoId: number; produto: string; origem: Origem; quantidade: number; totalCents: number }>();
  for (const m of movs) {
    const o = origem(m.tipo, m.classificacao);
    const data = o === "vendido" ? (m.dataVenda ?? m.data) : m.data;
    const chave = `${data}|${m.produtoId}|${o}`;
    const atual = detalhe.get(chave) ?? { data, produtoId: m.produtoId, produto: m.produto, origem: o, quantidade: 0, totalCents: 0 };
    atual.quantidade += m.quantidade;
    atual.totalCents += m.totalCents;
    detalhe.set(chave, atual);
  }
  const linhas = [...detalhe.values()]
    .filter((l) => l.quantidade !== 0 || l.totalCents !== 0)
    .sort((x, y) => x.data.localeCompare(y.data) || x.produto.localeCompare(y.produto, "pt-BR"));

  const vazio = () => ({ vendidoQtd: 0, vendidoCents: 0, consumoQtd: 0, consumoCents: 0, perdasQtd: 0, perdasCents: 0, totalCents: 0 });
  const porProdutoMapa = new Map<number, { produtoId: number; produto: string } & ReturnType<typeof vazio>>();
  for (const l of linhas) {
    const x = porProdutoMapa.get(l.produtoId) ?? { produtoId: l.produtoId, produto: l.produto, ...vazio() };
    x[`${l.origem}Qtd`] += l.quantidade;
    x[`${l.origem}Cents`] += l.totalCents;
    x.totalCents += l.totalCents;
    porProdutoMapa.set(l.produtoId, x);
  }
  const porProduto = [...porProdutoMapa.values()].sort((a, b) => a.produto.localeCompare(b.produto, "pt-BR"));
  const soma = (k: keyof ReturnType<typeof vazio>) => porProduto.reduce((a, x) => a + x[k], 0);

  // Estoque consignado deste fornecedor hoje (não é devido; retrato do momento, fora do hash).
  const emEstoque = await db
    .select({ produtoId: produtos.id, produto: produtos.nome, quantidade: produtos.quantidade, repasseCents: produtos.repasseCents })
    .from(produtos)
    .where(and(eq(produtos.fornecedorId, fornecedorId), eq(produtos.modalidade, "consignado"), gt(produtos.quantidade, 0)))
    .orderBy(asc(produtos.nome));

  return {
    fornecedor: { id: f.id, nome: f.nome, documento: f.documento, telefone: f.telefone },
    totais: {
      totalCents: soma("totalCents"),
      vendasCents: soma("vendidoCents"),
      consumoCents: soma("consumoCents"),
      perdasDanosCents: soma("perdasCents"),
      vendidoQtd: soma("vendidoQtd"),
      consumoQtd: soma("consumoQtd"),
      perdasQtd: soma("perdasQtd"),
    },
    porProduto,
    linhas,
    posicaoEstoque: emEstoque,
  };
}

export async function dadosColaborador(db: DB, ator: Ator, colaboradorId: number, p: Periodo) {
  exigirAdmin(ator);
  const [u] = await db.select({ id: usuarios.id, nome: usuarios.nome, login: usuarios.login }).from(usuarios).where(eq(usuarios.id, colaboradorId));
  if (!u) throw new ErroNegocio("Colaborador não encontrado.");
  const vendido = await db
    .select({
      produtoId: vendaItens.produtoId,
      produto: produtos.nome,
      quantidade: sql<number>`sum(${vendaItens.quantidade})::int`,
      liquidoCents: sql<number>`sum(${vendaItens.liquidoCents})::int`,
      comissaoCents: sql<number>`sum(${vendaItens.comissaoCents})::int`,
    })
    .from(vendaItens)
    .innerJoin(vendas, eq(vendas.id, vendaItens.vendaId))
    .innerJoin(produtos, eq(produtos.id, vendaItens.produtoId))
    .where(and(eq(vendas.colaboradorId, colaboradorId), gte(vendas.dataEfetiva, p.de), lte(vendas.dataEfetiva, p.ate)))
    .groupBy(vendaItens.produtoId, produtos.nome);
  const devolvido = await db
    .select({
      produtoId: vendaItens.produtoId,
      quantidade: sql<number>`sum(${vendaDevolucoes.quantidade})::int`,
      liquidoCents: sql<number>`sum(${vendaDevolucoes.liquidoCents})::int`,
      comissaoCents: sql<number>`sum(${vendaDevolucoes.comissaoCents})::int`,
    })
    .from(vendaDevolucoes)
    .innerJoin(vendaItens, eq(vendaItens.id, vendaDevolucoes.vendaItemId))
    .innerJoin(vendas, eq(vendas.id, vendaDevolucoes.vendaId))
    .where(and(eq(vendas.colaboradorId, colaboradorId), gte(vendaDevolucoes.dataEfetiva, p.de), lte(vendaDevolucoes.dataEfetiva, p.ate)))
    .groupBy(vendaItens.produtoId);
  const ids = new Set([...vendido.map((v) => v.produtoId), ...devolvido.map((d) => d.produtoId)]);
  const nomes = new Map<number, string>(vendido.map((v) => [v.produtoId, v.produto]));
  for (const id of ids) {
    if (!nomes.has(id)) {
      const [pp] = await db.select({ nome: produtos.nome }).from(produtos).where(eq(produtos.id, id));
      nomes.set(id, pp.nome);
    }
  }
  const porProduto = [...ids]
    .map((id) => {
      const v = vendido.find((x) => x.produtoId === id);
      const d = devolvido.find((x) => x.produtoId === id);
      return {
        produto: nomes.get(id)!,
        quantidade: (v?.quantidade ?? 0) - (d?.quantidade ?? 0),
        liquidoCents: (v?.liquidoCents ?? 0) - (d?.liquidoCents ?? 0),
        comissaoCents: (v?.comissaoCents ?? 0) - (d?.comissaoCents ?? 0),
      };
    })
    .sort((a, b) => a.produto.localeCompare(b.produto, "pt-BR"));
  const [nv] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(vendas)
    .where(and(eq(vendas.colaboradorId, colaboradorId), gte(vendas.dataEfetiva, p.de), lte(vendas.dataEfetiva, p.ate)));
  const ext = await extratoComissoes(db, ator, colaboradorId, p);
  return {
    colaborador: u,
    totais: {
      vendas: nv.n,
      unidades: porProduto.reduce((a, x) => a + x.quantidade, 0),
      vendasLiquidasCents: porProduto.reduce((a, x) => a + x.liquidoCents, 0),
      comissaoGeradaCents: ext.geradoCents,
      estornosCents: ext.estornosCents,
      ajustesNegativosCents: ext.ajustesNegativosCents,
      pagoCents: ext.pagoCents,
      saldoPendenteCents: ext.saldoPendenteCents,
    },
    porProduto,
    pagamentos: ext.pagamentos.map((x) => ({ data: x.dataEfetiva, valorCents: x.valorCents, observacao: x.observacao })).reverse(),
    ajustes: ext.lancamentos
      .filter((l) => l.tipo !== "gerada")
      .map((l) => ({ data: l.dataEfetiva, tipo: l.tipo, valorCents: l.valorCents, descricao: l.descricao }))
      .reverse(),
  };
}

export async function dadosComissoes(db: DB, ator: Ator, p: Periodo) {
  const linhas = await resumoComissoes(db, ator, p);
  const ativos = linhas.filter((l) => l.geradoCents || l.estornosCents || l.ajustesNegativosCents || l.pagoCents || l.saldoPendenteCents);
  const soma = (k: keyof (typeof linhas)[number]) => ativos.reduce((a, l) => a + (l[k] as number), 0);
  return {
    totais: {
      geradoCents: soma("geradoCents"),
      estornosCents: soma("estornosCents"),
      ajustesNegativosCents: soma("ajustesNegativosCents"),
      pagoCents: soma("pagoCents"),
      saldoPendenteCents: soma("saldoPendenteCents"),
    },
    linhas: ativos,
  };
}

async function montarDados(db: DB, ator: Ator, tipo: TipoRelatorio, escopoId: number, p: Periodo, filtro: FiltroUsoSalao = {}, filtroVendas: FiltroRelatorioVendas = {}) {
  switch (tipo) {
    case "vendas": return dadosVendas(db, ator, p, filtroVendas);
    case "uso_salao": return dadosUsoSalao(db, ator, p, filtro);
    case "geral": return dadosGeral(db, ator, p);
    case "fornecedor": return dadosFornecedor(db, ator, escopoId, p);
    case "colaborador": return dadosColaborador(db, ator, escopoId, p);
    case "comissoes": return dadosComissoes(db, ator, p);
  }
}

type Dados = Awaited<ReturnType<typeof montarDados>>;

/** Hash estável dos dados (sem o retrato de estoque, que muda a cada dia). */
export function hashDados(dados: Dados): string {
  const { posicaoEstoque: _ignorado, ...resto } = dados as Record<string, unknown>;
  return createHash("sha256").update(JSON.stringify(resto)).digest("hex");
}

// ───────────────────────────── Documento ─────────────────────────────

const pct = (parte: number, todo: number) => (todo ? formatarPercentual(Math.round((parte / todo) * 10000)) : "—");

function blocosGeral(d: Awaited<ReturnType<typeof dadosGeral>>): Bloco[] {
  const r = d.resultado;
  const b: Bloco[] = [
    { tipo: "titulo", texto: "Visão geral" },
    {
      tipo: "kpis",
      itens: [
        { rotulo: "Faturamento bruto", valor: R(r.faturamentoBrutoCents) },
        { rotulo: "Faturamento total (vendas + salão)", valor: R(r.faturamentoTotalCents), destaque: true },
        { rotulo: "Resultado estimado", valor: R(r.resultadoEstimadoCents), destaque: true },
        { rotulo: "Vendas registradas", valor: String(r.quantidadeVendas) },
        { rotulo: "Unidades vendidas (líquidas)", valor: String(r.unidadesVendidas) },
        { rotulo: "Devido a fornecedores", valor: R(r.repasseDevidoTotalCents) },
      ],
    },
    {
      tipo: "tabela",
      titulo: "Demonstrativo do resultado estimado",
      colunas: [{ titulo: "Linha", largura: 6 }, { titulo: "Valor", largura: 2.5, alinhar: "right" }, { titulo: "% receita", largura: 1.5, alinhar: "right" }],
      linhas: [
        ["Faturamento bruto", R(r.faturamentoBrutoCents), ""],
        ["(−) Descontos concedidos", R(-r.descontosCents), ""],
        ["(−) Devoluções e cancelamentos (líquido)", R(-r.devolucoesCents), ""],
        ["= Receita líquida de vendas a clientes", R(r.receitaLiquidaCents), pct(r.receitaLiquidaCents, r.faturamentoTotalCents)],
        ["(+) Retirado para uso do salão (a preço de custo)", R(r.usoSalaoCents), pct(r.usoSalaoCents, r.faturamentoTotalCents)],
        ["= Faturamento total", R(r.faturamentoTotalCents), pct(r.faturamentoTotalCents, r.faturamentoTotalCents)],
        ["(−) Custo das mercadorias próprias vendidas", R(-r.cmvProprioCents), pct(r.cmvProprioCents, r.faturamentoTotalCents)],
        ["(−) Repasses de consignados vendidos", R(-r.repassesVendidosCents), pct(r.repassesVendidosCents, r.faturamentoTotalCents)],
        ["(−) Comissões geradas", R(-r.comissoesCents), pct(r.comissoesCents, r.faturamentoTotalCents)],
        ["(−) Custo do retirado para uso do salão", R(-r.consumoInternoCents), pct(r.consumoInternoCents, r.faturamentoTotalCents)],
        ["(−) Perdas e danos", R(-r.perdasDanosCents), pct(r.perdasDanosCents, r.faturamentoTotalCents)],
      ],
      total: ["= Resultado estimado da operação com produtos", R(r.resultadoEstimadoCents), pct(r.resultadoEstimadoCents, r.faturamentoTotalCents)],
    },
    {
      tipo: "paragrafo",
      suave: true,
      texto:
        "O resultado estimado considera apenas a operação com produtos e não representa o lucro líquido do salão, pois não inclui despesas gerais da empresa." +
        (r.ajusteCustoEstoqueNegativoCents ? ` O CMV inclui ${R(r.ajusteCustoEstoqueNegativoCents)} de ajuste de custo por regularização de estoque negativo.` : ""),
    },
    {
      tipo: "tabela",
      titulo: "Recebimentos por forma de pagamento",
      colunas: [{ titulo: "Forma", largura: 6 }, { titulo: "Valor", largura: 3, alinhar: "right" }],
      linhas: d.pagamentos.map((x) => [ROTULO_FORMA[x.forma], R(x.valorCents)]),
      total: ["Total recebido", R(d.pagamentos.reduce((a, x) => a + x.valorCents, 0))],
    },
    {
      tipo: "tabela",
      titulo: "Entradas e saídas do estoque",
      colunas: [{ titulo: "Movimentação", largura: 5 }, { titulo: "Unidades", largura: 1.5, alinhar: "right" }, { titulo: "Valor a custo", largura: 2, alinhar: "right" }, { titulo: "Repasse gerado", largura: 2, alinhar: "right" }],
      linhas: d.movimentacoes.map((m) => [rotuloMovimento(m.tipo, m.classificacao), String(m.unidades), R(m.valorCustoCents), R(m.repasseCents)]),
    },
    {
      tipo: "kpis",
      itens: [
        { rotulo: "Retirado para uso do salão", valor: `${r.consumoInternoUnidades} un · ${R(r.consumoInternoCents)}` },
        { rotulo: "Perdas e danos", valor: `${r.perdasDanosUnidades} un · ${R(r.perdasDanosCents)}` },
        { rotulo: "Entradas (a custo)", valor: `${d.totais.entradasUnidades} un · ${R(d.totais.entradasValorCents)}` },
      ],
    },
    {
      tipo: "tabela",
      titulo: "Produtos mais vendidos",
      colunas: [{ titulo: "#", largura: 0.6 }, { titulo: "Produto", largura: 6 }, { titulo: "Unidades", largura: 1.6, alinhar: "right" }, { titulo: "Vendas líquidas", largura: 2.2, alinhar: "right" }],
      linhas: d.rankingProdutos.map((x, i) => [String(i + 1), x.nome, String(x.quantidade), R(x.liquidoCents)]),
    },
    {
      tipo: "tabela",
      titulo: "Ranking de colaboradores",
      colunas: [{ titulo: "#", largura: 0.6 }, { titulo: "Colaborador", largura: 5 }, { titulo: "Vendas", largura: 1.4, alinhar: "right" }, { titulo: "Vendas líquidas", largura: 2.2, alinhar: "right" }, { titulo: "Comissão", largura: 2, alinhar: "right" }],
      linhas: d.rankingColaboradores.map((x, i) => [String(i + 1), x.nome, String(x.vendas), R(x.liquidoCents), R(x.comissaoCents)]),
    },
    {
      tipo: "kpis",
      itens: [
        { rotulo: "Comissões geradas", valor: R(d.comissoes.geradasCents) },
        { rotulo: "Comissões pagas no período", valor: R(d.comissoes.pagasCents) },
        { rotulo: "Pendente ao fim do período", valor: R(d.comissoes.pendenteFimPeriodoCents), destaque: true },
      ],
    },
    {
      tipo: "tabela",
      titulo: "Valores apurados para fornecedores consignados",
      colunas: [{ titulo: "Fornecedor", largura: 4 }, { titulo: "Vendas", largura: 1.8, alinhar: "right" }, { titulo: "Consumo", largura: 1.8, alinhar: "right" }, { titulo: "Perdas/danos", largura: 1.8, alinhar: "right" }, { titulo: "Total devido", largura: 2, alinhar: "right" }],
      linhas: d.fornecedores.map((f) => [f.nome, R(f.vendasCents), R(f.consumoCents), R(f.perdasCents), R(f.totalCents)]),
      total: ["Total", R(d.fornecedores.reduce((a, f) => a + f.vendasCents, 0)), R(d.fornecedores.reduce((a, f) => a + f.consumoCents, 0)), R(d.fornecedores.reduce((a, f) => a + f.perdasCents, 0)), R(d.fornecedores.reduce((a, f) => a + f.totalCents, 0))],
    },
    { tipo: "titulo", texto: "Custos e valores do estoque (posição na data de emissão)" },
    {
      tipo: "kpis",
      itens: [
        { rotulo: "Estoque próprio a custo médio", valor: R(d.posicaoEstoque.custoEstoqueProprioCents) },
        { rotulo: "Consignado em poder (a repasse)", valor: R(d.posicaoEstoque.valorConsignadoEmPoderCents) },
        { rotulo: "Estoque total a preço de venda", valor: R(d.posicaoEstoque.valorEstoqueAPrecoDeVendaCents) },
      ],
    },
  ];
  if (d.posicaoEstoque.produtosComSaldoNegativo) {
    b.push({ tipo: "aviso", texto: `${d.posicaoEstoque.produtosComSaldoNegativo} produto(s) com saldo negativo aguardando regularização.` });
  }
  return b;
}

function blocosFornecedor(d: Awaited<ReturnType<typeof dadosFornecedor>>): Bloco[] {
  const t = d.totais;
  const estoque = new Map(d.posicaoEstoque.map((e) => [e.produtoId, e]));
  const nomes = new Map<number, string>([...d.porProduto.map((x) => [x.produtoId, x.produto] as const), ...d.posicaoEstoque.map((e) => [e.produtoId, e.produto] as const)]);
  const ids = [...nomes.keys()].sort((a, b) => nomes.get(a)!.localeCompare(nomes.get(b)!, "pt-BR"));
  const qtd = (n: number) => (n ? String(n) : "—");
  const temPerdas = t.perdasQtd !== 0 || t.perdasDanosCents !== 0;
  const colunas = [
    { titulo: "Produto", largura: 3.6 },
    { titulo: "Em estoque", largura: 1.3, alinhar: "right" as const },
    { titulo: "Consumo int.", largura: 1.4, alinhar: "right" as const },
    { titulo: "Vendido", largura: 1.2, alinhar: "right" as const },
    ...(temPerdas ? [{ titulo: "Perda/dano", largura: 1.3, alinhar: "right" as const }] : []),
    { titulo: "A pagar", largura: 1.8, alinhar: "right" as const },
  ];
  return [
    {
      tipo: "paragrafo",
      texto: `Fornecedor: ${d.fornecedor.nome}${d.fornecedor.documento ? ` — CPF/CNPJ ${d.fornecedor.documento}` : ""}${d.fornecedor.telefone ? ` — Tel. ${d.fornecedor.telefone}` : ""}`,
    },
    {
      tipo: "kpis",
      itens: [
        { rotulo: `Vendido (${t.vendidoQtd} un)`, valor: R(t.vendasCents) },
        { rotulo: `Consumo interno (${t.consumoQtd} un)`, valor: R(t.consumoCents) },
        ...(temPerdas ? [{ rotulo: `Perdas e danos (${t.perdasQtd} un)`, valor: R(t.perdasDanosCents) }] : []),
        { rotulo: "Total a pagar ao fornecedor", valor: R(t.totalCents), destaque: true },
      ],
    },
    {
      tipo: "tabela",
      titulo: "Resumo por produto (quantidades)",
      colunas,
      linhas: ids.map((id) => {
        const x = d.porProduto.find((p) => p.produtoId === id);
        return [
          nomes.get(id)!,
          qtd(estoque.get(id)?.quantidade ?? 0),
          qtd(x?.consumoQtd ?? 0),
          qtd(x?.vendidoQtd ?? 0),
          ...(temPerdas ? [qtd(x?.perdasQtd ?? 0)] : []),
          R(x?.totalCents ?? 0),
        ];
      }),
      total: [
        "Total",
        String(d.posicaoEstoque.reduce((a, e) => a + e.quantidade, 0)),
        String(t.consumoQtd),
        String(t.vendidoQtd),
        ...(temPerdas ? [String(t.perdasQtd)] : []),
        R(t.totalCents),
      ],
      vazio: "Nenhum produto deste fornecedor com movimento ou em estoque.",
    },
    {
      tipo: "tabela",
      titulo: "Valores por produto",
      colunas: [
        { titulo: "Produto", largura: 3.6 },
        { titulo: "Consumo interno", largura: 2, alinhar: "right" },
        { titulo: "Vendido", largura: 2, alinhar: "right" },
        ...(temPerdas ? [{ titulo: "Perda/dano", largura: 1.8, alinhar: "right" as const }] : []),
        { titulo: "Total a pagar", largura: 2, alinhar: "right" },
      ],
      linhas: d.porProduto.map((x) => [x.produto, R(x.consumoCents), R(x.vendidoCents), ...(temPerdas ? [R(x.perdasCents)] : []), R(x.totalCents)]),
      total: ["Total", R(t.consumoCents), R(t.vendasCents), ...(temPerdas ? [R(t.perdasDanosCents)] : []), R(t.totalCents)],
      vazio: "Nada a pagar neste período.",
    },
    {
      tipo: "tabela",
      titulo: "Detalhe por data",
      colunas: [
        { titulo: "Data", largura: 1.6 },
        { titulo: "Produto", largura: 4 },
        { titulo: "Origem", largura: 2.2 },
        { titulo: "Qtd.", largura: 1, alinhar: "right" },
        { titulo: "Total", largura: 1.8, alinhar: "right" },
      ],
      linhas: d.linhas.map((l) => [formatarData(l.data), l.produto, l.origem === "vendido" ? "Venda" : l.origem === "consumo" ? "Consumo interno" : "Perda/dano", String(l.quantidade), R(l.totalCents)]),
      vazio: "Nenhuma movimentação com valor a pagar neste período.",
    },
    {
      tipo: "paragrafo",
      suave: true,
      texto: "\"Em estoque\" é a mercadoria consignada que está na CasAfro na data de emissão e não é devida. A pagar: vendas (já descontadas as devoluções de clientes), consumo interno e perdas/danos, pelo valor de repasse. Devoluções de mercadoria ao fornecedor não geram pagamento.",
    },
  ];
}

function blocosColaborador(d: Awaited<ReturnType<typeof dadosColaborador>>): Bloco[] {
  const t = d.totais;
  return [
    { tipo: "paragrafo", texto: `Colaborador(a): ${d.colaborador.nome} (login ${d.colaborador.login})` },
    {
      tipo: "kpis",
      itens: [
        { rotulo: "Vendas líquidas", valor: R(t.vendasLiquidasCents) },
        { rotulo: "Comissão gerada", valor: R(t.comissaoGeradaCents) },
        { rotulo: "Pagamentos no período", valor: R(t.pagoCents) },
        { rotulo: "Estornos", valor: R(t.estornosCents) },
        { rotulo: "Ajustes negativos", valor: R(t.ajustesNegativosCents) },
        { rotulo: "Saldo pendente", valor: R(t.saldoPendenteCents), destaque: true },
      ],
    },
    {
      tipo: "tabela",
      titulo: "Produtos vendidos e comissões",
      colunas: [{ titulo: "Produto", largura: 5 }, { titulo: "Qtd.", largura: 1.2, alinhar: "right" }, { titulo: "Vendas líquidas", largura: 2.2, alinhar: "right" }, { titulo: "Comissão", largura: 2, alinhar: "right" }],
      linhas: d.porProduto.map((x) => [x.produto, String(x.quantidade), R(x.liquidoCents), R(x.comissaoCents)]),
      total: ["Total", String(t.unidades), R(t.vendasLiquidasCents), R(d.porProduto.reduce((a, x) => a + x.comissaoCents, 0))],
    },
    {
      tipo: "tabela",
      titulo: "Pagamentos de comissão realizados",
      colunas: [{ titulo: "Data", largura: 2 }, { titulo: "Observação", largura: 6 }, { titulo: "Valor", largura: 2.2, alinhar: "right" }],
      linhas: d.pagamentos.map((x) => [formatarData(x.data), x.observacao ?? "", R(x.valorCents)]),
      total: ["Total pago", "", R(t.pagoCents)],
      vazio: "Nenhum pagamento no período.",
    },
    {
      tipo: "tabela",
      titulo: "Estornos e ajustes negativos",
      colunas: [{ titulo: "Data", largura: 2 }, { titulo: "Descrição", largura: 6 }, { titulo: "Valor", largura: 2.2, alinhar: "right" }],
      linhas: d.ajustes.map((x) => [formatarData(x.data), x.descricao ?? x.tipo, R(x.valorCents)]),
      vazio: "Nenhum estorno ou ajuste no período.",
    },
    {
      tipo: "paragrafo",
      suave: true,
      texto: "Saldo pendente = comissões geradas − estornos − ajustes negativos − pagamentos, acumulado até o fim do período. Saldo negativo indica ajuste a compensar em comissões futuras.",
    },
  ];
}

function blocosComissoes(d: Awaited<ReturnType<typeof dadosComissoes>>): Bloco[] {
  const t = d.totais;
  return [
    {
      tipo: "kpis",
      itens: [
        { rotulo: "Geradas", valor: R(t.geradoCents) },
        { rotulo: "Estornos + ajustes", valor: R(t.estornosCents + t.ajustesNegativosCents) },
        { rotulo: "Pagas no período", valor: R(t.pagoCents) },
      ],
    },
    {
      tipo: "tabela",
      titulo: "Resumo por colaborador",
      colunas: [
        { titulo: "Colaborador", largura: 4 },
        { titulo: "Gerada", largura: 1.8, alinhar: "right" },
        { titulo: "Estornos", largura: 1.8, alinhar: "right" },
        { titulo: "Ajustes", largura: 1.8, alinhar: "right" },
        { titulo: "Pago", largura: 1.8, alinhar: "right" },
        { titulo: "Pendente", largura: 1.8, alinhar: "right" },
      ],
      linhas: d.linhas.map((l) => [l.nome, R(l.geradoCents), R(l.estornosCents), R(l.ajustesNegativosCents), R(l.pagoCents), R(l.saldoPendenteCents)]),
      total: ["Total", R(t.geradoCents), R(t.estornosCents), R(t.ajustesNegativosCents), R(t.pagoCents), R(t.saldoPendenteCents)],
    },
  ];
}

const TITULOS: Record<TipoEmissao, string> = {
  vendas: "Relatório de vendas",
  uso_salao: "Relatório de uso do salão",
  inventario: "Relatório de inventário",
  geral: "Relatório geral",
  fornecedor: "Prestação de contas ao fornecedor",
  colaborador: "Relatório individual de colaborador",
  comissoes: "Resumo de comissões",
};

// ───────────────────────────── Emissão e versões ─────────────────────────────

export interface Alteracao { campo: string; antes: number; depois: number }

function diferencas(antes: Record<string, number>, depois: Record<string, number>): Alteracao[] {
  // compara só os indicadores existentes nas duas versões (um indicador novo não é retificação)
  return Object.keys(depois)
    .filter((k) => antes && k in antes && antes[k] !== depois[k])
    .map((k) => ({ campo: k, antes: antes?.[k] ?? 0, depois: depois[k] }));
}

const ROTULO_CAMPO: Record<string, string> = {
  faturamentoBrutoCents: "Faturamento bruto", descontosCents: "Descontos", devolucoesCents: "Devoluções",
  receitaLiquidaCents: "Receita líquida", cmvProprioCents: "CMV próprio", repassesVendidosCents: "Repasses vendidos",
  comissoesCents: "Comissões", consumoInternoCents: "Consumo interno", perdasDanosCents: "Perdas e danos",
  resultadoEstimadoCents: "Resultado estimado", repasseDevidoTotalCents: "Devido a fornecedores", totalCents: "Total devido",
  vendasCents: "Repasse de vendas", consumoCents: "Repasse de consumo", perdasCents: "Repasse de perdas/danos",
  vendasLiquidasCents: "Vendas líquidas", comissaoGeradaCents: "Comissão gerada",
  estornosCents: "Estornos", ajustesNegativosCents: "Ajustes negativos", pagoCents: "Pago", saldoPendenteCents: "Saldo pendente",
  geradoCents: "Comissões geradas",
  retiradas: "Retiradas", unidades: "Unidades", valorCents: "Valor a custo/repasse",
  faturamentoTotalCents: "Faturamento total",
  vendas: "Vendas", liquidoCents: "Valor líquido vendido", usoSalaoCents: "Retirado para uso do salão", usoSalaoUnidades: "Unidades retiradas para o salão",
};

function fmtCampo(campo: string, v: number) {
  return campo.endsWith("Cents") ? R(v) : String(v);
}

export async function emitirRelatorio(
  db: DB,
  ator: Ator,
  args: { tipo: TipoRelatorio; escopoId?: number; periodo: Periodo; filtroUsoSalao?: FiltroUsoSalao; filtroVendas?: FiltroRelatorioVendas },
) {
  exigirAdmin(ator);
  const p = validarPeriodo(args.periodo);
  const escopoId = args.tipo === "fornecedor" || args.tipo === "colaborador" ? (args.escopoId ?? 0) : 0;
  if ((args.tipo === "fornecedor" || args.tipo === "colaborador") && !escopoId) throw new ErroNegocio("Selecione o fornecedor/colaborador.");

  const fUso = args.tipo === "uso_salao" ? (args.filtroUsoSalao ?? {}) : {};
  const fVendas = args.tipo === "vendas" ? (args.filtroVendas ?? {}) : {};
  const filtro = args.tipo === "uso_salao" ? filtroUsoSalaoTexto(fUso) : args.tipo === "vendas" ? filtroVendasTexto(fVendas) : "";
  const dados = await montarDados(db, ator, args.tipo, escopoId, p, fUso, fVendas);
  const hash = hashDados(dados);

  return db.transaction(async (tx) => {
    // serializa emissões do mesmo relatório
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${args.tipo}:${escopoId}:${filtro}:${p.de}:${p.ate}`}))`);
    const [ultima] = await tx
      .select()
      .from(relatorioEmissoes)
      .where(and(eq(relatorioEmissoes.tipo, args.tipo), eq(relatorioEmissoes.escopoId, escopoId), eq(relatorioEmissoes.filtro, filtro), eq(relatorioEmissoes.inicio, p.de), eq(relatorioEmissoes.fim, p.ate)))
      .orderBy(desc(relatorioEmissoes.versao))
      .limit(1);
    // sempre gera uma nova versão a pedido; as anteriores ficam guardadas

    const versao = (ultima?.versao ?? 0) + 1;
    // Retificação = o período já tinha terminado quando a versão anterior foi emitida e algum total mudou.
    // Período em andamento, ou mudança só de apresentação/detalhe, gera apenas uma versão atualizada.
    const totaisMudados = ultima ? diferencas((ultima.dados as { totais: Record<string, number> }).totais, dados.totais as Record<string, number>) : [];
    const retificado = !!ultima && hoje(ultima.emitidoEm) > p.ate && totaisMudados.length > 0;
    let alteracoes: { totais: Alteracao[]; registros: unknown[] } | null = null;
    if (ultima && retificado) {
      const registros = await tx
        .select({ acao: auditoria.acao, entidade: auditoria.entidade, entidadeId: auditoria.entidadeId, justificativa: auditoria.justificativa, dataEfetiva: auditoria.dataEfetiva, criadoEm: auditoria.criadoEm, usuario: usuarios.nome })
        .from(auditoria)
        .leftJoin(usuarios, eq(usuarios.id, auditoria.usuarioId))
        .where(and(gt(auditoria.criadoEm, ultima.emitidoEm), gte(auditoria.dataEfetiva, p.de), lte(auditoria.dataEfetiva, p.ate)))
        .orderBy(asc(auditoria.id));
      alteracoes = {
        totais: totaisMudados,
        registros: registros.map((r) => ({ ...r, criadoEm: r.criadoEm.toISOString() })),
      };
    }

    const cfg = await obterConfiguracoes(tx);
    const agora = new Date();
    const subtitulo =
      args.tipo === "fornecedor" ? (dados as Awaited<ReturnType<typeof dadosFornecedor>>).fornecedor.nome
      : args.tipo === "colaborador" ? (dados as Awaited<ReturnType<typeof dadosColaborador>>).colaborador.nome
      : args.tipo === "uso_salao" ? (dados as Awaited<ReturnType<typeof dadosUsoSalao>>).escopo
      : args.tipo === "vendas" ? (dados as Awaited<ReturnType<typeof dadosVendas>>).escopo
      : undefined;
    const blocos: Bloco[] =
      args.tipo === "geral" ? blocosGeral(dados as Awaited<ReturnType<typeof dadosGeral>>)
      : args.tipo === "fornecedor" ? blocosFornecedor(dados as Awaited<ReturnType<typeof dadosFornecedor>>)
      : args.tipo === "colaborador" ? blocosColaborador(dados as Awaited<ReturnType<typeof dadosColaborador>>)
      : args.tipo === "uso_salao" ? blocosUsoSalao(dados as Awaited<ReturnType<typeof dadosUsoSalao>>)
      : args.tipo === "vendas" ? blocosVendas(dados as Awaited<ReturnType<typeof dadosVendas>>)
      : blocosComissoes(dados as Awaited<ReturnType<typeof dadosComissoes>>);
    if (alteracoes) {
      blocos.push({
        tipo: "tabela",
        titulo: `Retificação — alterações em relação à versão ${versao - 1}`,
        colunas: [{ titulo: "Indicador", largura: 5 }, { titulo: "Versão anterior", largura: 2.5, alinhar: "right" }, { titulo: "Esta versão", largura: 2.5, alinhar: "right" }],
        linhas: alteracoes.totais.map((a) => [ROTULO_CAMPO[a.campo] || a.campo, fmtCampo(a.campo, a.antes), fmtCampo(a.campo, a.depois)]),
        vazio: "Os totais não mudaram; houve alteração em detalhes do relatório.",
      });
      const regs = alteracoes.registros as { acao: string; justificativa: string | null; dataEfetiva: string; usuario: string | null; criadoEm: string }[];
      if (regs.length) {
        blocos.push({
          tipo: "tabela",
          titulo: "Registros de auditoria que originaram a retificação",
          colunas: [{ titulo: "Registrado em", largura: 2.4 }, { titulo: "Data efetiva", largura: 1.8 }, { titulo: "Ação", largura: 2.6 }, { titulo: "Usuário", largura: 2 }, { titulo: "Justificativa", largura: 4 }],
          linhas: regs.map((r) => [formatarDataHora(new Date(r.criadoEm)), formatarData(r.dataEfetiva), r.acao.replace(/_/g, " "), r.usuario ?? "", r.justificativa ?? ""]),
        });
      }
    }

    const modelo: ModeloDocumento = {
      titulo: TITULOS[args.tipo],
      subtitulo,
      periodo: `${formatarData(p.de)} a ${formatarData(p.ate)}`,
      emitidoEm: formatarDataHora(agora),
      emitidoPor: ator.nome,
      versao,
      retificado,
      empresa: { nomeFantasia: cfg.nomeFantasia, razaoSocial: cfg.razaoSocial, cnpj: cfg.cnpj, endereco: cfg.endereco, telefone: cfg.telefone, logotipo: cfg.logotipo },
      blocos,
    };
    const pdf = await renderizarPdf(modelo);
    const [emissao] = await tx
      .insert(relatorioEmissoes)
      .values({
        tipo: args.tipo,
        escopoId,
        filtro,
        inicio: p.de,
        fim: p.ate,
        versao,
        retificado,
        hashDados: hash,
        dados: JSON.parse(JSON.stringify(dados)),
        alteracoes,
        pdfBase64: pdf.toString("base64"),
        emitidoPor: ator.id,
        emitidoEm: agora,
      })
      .returning();
    return { emissao, nova: true };
  });
}

/** Central de Relatórios: emite o pacote de fechamento do período (spec §12). */
export async function fechamento(db: DB, ator: Ator, periodo: Periodo) {
  exigirAdmin(ator);
  const p = validarPeriodo(periodo);
  const resultados = [];
  resultados.push(await emitirRelatorio(db, ator, { tipo: "geral", periodo: p }));
  resultados.push(await emitirRelatorio(db, ator, { tipo: "comissoes", periodo: p }));
  const [usoNoPeriodo] = await db
    .select({ id: movimentacoes.id })
    .from(movimentacoes)
    .where(and(eq(movimentacoes.tipo, "consumo_interno"), eq(movimentacoes.anulada, false), gte(movimentacoes.dataEfetiva, p.de), lte(movimentacoes.dataEfetiva, p.ate)))
    .limit(1);
  if (usoNoPeriodo) resultados.push(await emitirRelatorio(db, ator, { tipo: "uso_salao", periodo: p }));
  const fornecedoresComRepasse = await db
    .selectDistinct({ id: movimentacoes.fornecedorId })
    .from(movimentacoes)
    .where(and(eq(movimentacoes.modalidade, "consignado"), eq(movimentacoes.anulada, false), ne(movimentacoes.repasseTotalCents, 0), gte(movimentacoes.dataEfetiva, p.de), lte(movimentacoes.dataEfetiva, p.ate)));
  for (const f of fornecedoresComRepasse) {
    if (f.id) resultados.push(await emitirRelatorio(db, ator, { tipo: "fornecedor", escopoId: f.id, periodo: p }));
  }
  const colaboradoresAtivos = await db.execute<{ id: number }>(sql`
    select distinct colaborador_id as id from vendas where data_efetiva between ${p.de} and ${p.ate}
    union select distinct colaborador_id from comissao_lancamentos where data_efetiva between ${p.de} and ${p.ate}
    union select distinct colaborador_id from comissao_pagamentos where data_efetiva between ${p.de} and ${p.ate}`);
  const linhasColab = (colaboradoresAtivos as unknown as { rows: { id: number }[] }).rows;
  for (const c of linhasColab) resultados.push(await emitirRelatorio(db, ator, { tipo: "colaborador", escopoId: Number(c.id), periodo: p }));
  return resultados;
}

export async function listarEmissoes(db: DB, ator: Ator, filtro: { de?: string; ate?: string; limite?: number } = {}) {
  exigirAdmin(ator);
  const conds = [];
  if (filtro.de) conds.push(gte(relatorioEmissoes.inicio, filtro.de));
  if (filtro.ate) conds.push(lte(relatorioEmissoes.fim, filtro.ate));
  const linhas = await db
    .select({
      id: relatorioEmissoes.id,
      tipo: relatorioEmissoes.tipo,
      escopoId: relatorioEmissoes.escopoId,
      filtro: relatorioEmissoes.filtro,
      inicio: relatorioEmissoes.inicio,
      fim: relatorioEmissoes.fim,
      versao: relatorioEmissoes.versao,
      retificado: relatorioEmissoes.retificado,
      emitidoEm: relatorioEmissoes.emitidoEm,
      emitidoPor: usuarios.nome,
    })
    .from(relatorioEmissoes)
    .innerJoin(usuarios, eq(usuarios.id, relatorioEmissoes.emitidoPor))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(relatorioEmissoes.emitidoEm), desc(relatorioEmissoes.id))
    .limit(filtro.limite ?? 200);
  // nome do escopo (fornecedor/colaborador)
  const forn = await db.select({ id: fornecedores.id, nome: fornecedores.nome }).from(fornecedores);
  const pess = await db.select({ id: usuarios.id, nome: usuarios.nome }).from(usuarios);
  const prods = await db.select({ id: produtos.id, nome: produtos.nome }).from(produtos);
  const cats = await db.select({ id: categorias.id, nome: categorias.nome }).from(categorias);
  const escopoInventario = (filtro: string) => {
    const [tipo, id] = filtro.split(":");
    if (tipo === "fornecedor") return `Fornecedor: ${forn.find((f) => f.id === Number(id))?.nome ?? id}`;
    if (tipo === "produto") return `Produto: ${prods.find((x) => x.id === Number(id))?.nome ?? id}`;
    return "Geral (todos os produtos)";
  };
  return linhas.map((l) => ({
    ...l,
    titulo: TITULOS[l.tipo],
    escopo: l.tipo === "fornecedor" ? forn.find((f) => f.id === l.escopoId)?.nome
      : l.tipo === "colaborador" ? pess.find((u) => u.id === l.escopoId)?.nome
      : l.tipo === "inventario" ? escopoInventario(l.filtro)
      : l.tipo === "uso_salao" ? descreverFiltroUsoSalao(l.filtro, { fornecedores: forn, pessoas: pess, produtos: prods, categorias: cats })
      : l.tipo === "vendas" ? descreverFiltroVendas(l.filtro, { fornecedores: forn, pessoas: pess, produtos: prods, categorias: cats })
      : null,
  }));
}

export async function obterPdf(db: DB, ator: Ator, id: number) {
  exigirAdmin(ator);
  const [e] = await db.select().from(relatorioEmissoes).where(eq(relatorioEmissoes.id, id));
  if (!e) throw new ErroNegocio("Relatório não encontrado.");
  const sufixo = e.tipo === "uso_salao" || e.tipo === "vendas" ? `${e.filtro ? `-${e.filtro.replace(/[:;]/g, "-")}` : ""}-${e.inicio}_${e.fim}` : e.tipo === "inventario" ? `${e.filtro ? `-${e.filtro.replace(":", "-")}` : ""}-${e.inicio}` : `${e.escopoId ? `-${e.escopoId}` : ""}-${e.inicio}_${e.fim}`;
  const nome = `casafro-${e.tipo}${sufixo}-v${e.versao}${e.retificado ? "-retificado" : ""}.pdf`;
  return { nome, pdf: Buffer.from(e.pdfBase64, "base64") };
}


// ───────────────────────────── Inventário ─────────────────────────────

export interface FiltroInventario { fornecedorId?: number; produtoId?: number }

/** Posição atual de tudo que tem estoque disponível (quantidade > 0), com valores. */
export async function dadosInventario(db: DB, ator: Ator, f: FiltroInventario = {}) {
  exigirAdmin(ator);
  if (f.fornecedorId && f.produtoId) throw new ErroNegocio("Filtre por fornecedor OU por produto.");
  const conds = [];
  if (f.fornecedorId) conds.push(eq(produtos.fornecedorId, f.fornecedorId));
  if (f.produtoId) conds.push(eq(produtos.id, f.produtoId));
  const todos = await db
    .select({
      id: produtos.id,
      nome: produtos.nome,
      ativo: produtos.ativo,
      modalidade: produtos.modalidade,
      quantidade: produtos.quantidade,
      custoMedioCents: produtos.custoMedioCents,
      repasseCents: produtos.repasseCents,
      precoVendaCents: produtos.precoVendaCents,
      categoria: categorias.nome,
      fornecedor: fornecedores.nome,
    })
    .from(produtos)
    .leftJoin(categorias, eq(categorias.id, produtos.categoriaId))
    .leftJoin(fornecedores, eq(fornecedores.id, produtos.fornecedorId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(fornecedores.nome), asc(produtos.nome));
  if (f.produtoId && !todos.length) throw new ErroNegocio("Produto não encontrado.");
  if (f.fornecedorId) {
    const [forn] = await db.select({ id: fornecedores.id }).from(fornecedores).where(eq(fornecedores.id, f.fornecedorId));
    if (!forn) throw new ErroNegocio("Fornecedor não encontrado.");
  }
  const linhas = todos
    .filter((p) => p.quantidade > 0)
    .map((p) => {
      const unit = p.modalidade === "proprio" ? p.custoMedioCents : p.repasseCents;
      return { ...p, valorUnitarioCents: unit, valorCustoCents: unit * p.quantidade, valorVendaCents: p.precoVendaCents * p.quantidade };
    });
  const soma = (fn: (l: (typeof linhas)[number]) => number) => linhas.reduce((a, l) => a + fn(l), 0);
  return {
    filtro: f.fornecedorId ? `fornecedor:${f.fornecedorId}` : f.produtoId ? `produto:${f.produtoId}` : "",
    escopo: f.fornecedorId ? `Fornecedor: ${todos[0]?.fornecedor ?? ""}` : f.produtoId ? `Produto: ${todos[0]?.nome ?? ""}` : "Geral (todos os produtos)",
    totais: {
      produtos: linhas.length,
      unidades: soma((l) => l.quantidade),
      proprioACustoCents: soma((l) => (l.modalidade === "proprio" ? l.valorCustoCents : 0)),
      consignadoARepasseCents: soma((l) => (l.modalidade === "consignado" ? l.valorCustoCents : 0)),
      aPrecoDeVendaCents: soma((l) => l.valorVendaCents),
    },
    linhas,
    semSaldo: todos.filter((p) => p.quantidade <= 0 && p.ativo).map((p) => ({ nome: p.nome, quantidade: p.quantidade })),
  };
}

function blocosInventario(d: Awaited<ReturnType<typeof dadosInventario>>): Bloco[] {
  const t = d.totais;
  const b: Bloco[] = [
    { tipo: "paragrafo", texto: `Escopo: ${d.escopo}. Posição do estoque no momento da emissão.` },
    {
      tipo: "kpis",
      itens: [
        { rotulo: "Produtos com estoque", valor: String(t.produtos) },
        { rotulo: "Unidades disponíveis", valor: String(t.unidades) },
        { rotulo: "Total a preço de venda", valor: R(t.aPrecoDeVendaCents), destaque: true },
        { rotulo: "Próprio, a custo médio", valor: R(t.proprioACustoCents) },
        { rotulo: "Consignado, a repasse", valor: R(t.consignadoARepasseCents) },
      ],
    },
    {
      tipo: "tabela",
      titulo: "Estoque disponível",
      colunas: [
        { titulo: "Produto", largura: 3.6 },
        { titulo: "Fornecedor", largura: 2.4 },
        { titulo: "Mod.", largura: 1.2 },
        { titulo: "Qtd.", largura: 0.9, alinhar: "right" },
        { titulo: "Custo/repasse un.", largura: 1.8, alinhar: "right" },
        { titulo: "Valor a custo", largura: 1.8, alinhar: "right" },
        { titulo: "Preço un.", largura: 1.6, alinhar: "right" },
        { titulo: "Valor a venda", largura: 1.8, alinhar: "right" },
      ],
      linhas: d.linhas.map((l) => [
        `${l.nome}${l.categoria ? ` (${l.categoria})` : ""}${l.ativo ? "" : " [inativo]"}`,
        l.fornecedor ?? "—",
        l.modalidade === "proprio" ? "Próprio" : "Consig.",
        String(l.quantidade),
        R(l.valorUnitarioCents),
        R(l.valorCustoCents),
        R(l.precoVendaCents),
        R(l.valorVendaCents),
      ]),
      total: ["Total", "", "", String(t.unidades), "", R(t.proprioACustoCents + t.consignadoARepasseCents), "", R(t.aPrecoDeVendaCents)],
      vazio: "Nenhum produto com estoque disponível.",
    },
    {
      tipo: "paragrafo",
      suave: true,
      texto: "Próprios valorizados pelo custo médio ponderado; consignados pelo valor de repasse (mercadoria do fornecedor em poder da CasAfro, não é patrimônio da CasAfro).",
    },
  ];
  if (d.semSaldo.length) {
    b.push({
      tipo: "tabela",
      titulo: "Produtos ativos sem estoque",
      colunas: [{ titulo: "Produto", largura: 8 }, { titulo: "Saldo", largura: 2, alinhar: "right" }],
      linhas: d.semSaldo.map((x) => [x.nome, String(x.quantidade)]),
    });
  }
  return b;
}

/** Emite o PDF de inventário (posição de hoje). Reemitir sem mudança no estoque devolve a mesma versão. */
export async function emitirInventario(db: DB, ator: Ator, f: FiltroInventario = {}) {
  const dados = await dadosInventario(db, ator, f);
  const dia = hoje();
  const hash = createHash("sha256").update(JSON.stringify(dados)).digest("hex");
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inventario:${dados.filtro}:${dia}`}))`);
    const [ultima] = await tx
      .select()
      .from(relatorioEmissoes)
      .where(and(eq(relatorioEmissoes.tipo, "inventario"), eq(relatorioEmissoes.filtro, dados.filtro), eq(relatorioEmissoes.inicio, dia), eq(relatorioEmissoes.fim, dia)))
      .orderBy(desc(relatorioEmissoes.versao))
      .limit(1);
    // sempre gera uma nova versão a pedido; as anteriores ficam guardadas
    const versao = (ultima?.versao ?? 0) + 1;
    const cfg = await obterConfiguracoes(tx);
    const agora = new Date();
    const pdf = await renderizarPdf({
      titulo: TITULOS.inventario,
      subtitulo: dados.escopo,
      periodo: `Posição em ${formatarDataHora(agora)}`,
      emitidoEm: formatarDataHora(agora),
      emitidoPor: ator.nome,
      versao,
      retificado: false,
      empresa: { nomeFantasia: cfg.nomeFantasia, razaoSocial: cfg.razaoSocial, cnpj: cfg.cnpj, endereco: cfg.endereco, telefone: cfg.telefone, logotipo: cfg.logotipo },
      blocos: blocosInventario(dados),
    });
    const [emissao] = await tx
      .insert(relatorioEmissoes)
      .values({
        tipo: "inventario",
        escopoId: f.fornecedorId ?? f.produtoId ?? 0,
        filtro: dados.filtro,
        inicio: dia,
        fim: dia,
        versao,
        retificado: false,
        hashDados: hash,
        dados: JSON.parse(JSON.stringify(dados)),
        pdfBase64: pdf.toString("base64"),
        emitidoPor: ator.id,
        emitidoEm: agora,
      })
      .returning();
    return { emissao, nova: true };
  });
}

// ───────────────────────────── Uso do salão ─────────────────────────────

const CHAVES_FILTRO_USO = ["produto", "categoria", "fornecedor", "usuario"] as const;
const CAMPO_FILTRO_USO = { produto: "produtoId", categoria: "categoriaId", fornecedor: "fornecedorId", usuario: "usuarioId" } as const;

/** "produto:3;usuario:5" — forma estável de gravar o filtro do relatório. */
export function filtroUsoSalaoTexto(f: FiltroUsoSalao): string {
  return CHAVES_FILTRO_USO.filter((k) => f[CAMPO_FILTRO_USO[k]]).map((k) => `${k}:${f[CAMPO_FILTRO_USO[k]]}`).join(";");
}

function descreverFiltroUsoSalao(
  texto: string,
  nomes: { fornecedores: { id: number; nome: string }[]; pessoas: { id: number; nome: string }[]; produtos: { id: number; nome: string }[]; categorias?: { id: number; nome: string }[] },
) {
  if (!texto) return "Geral (todas as retiradas)";
  return texto.split(";").map((parte) => {
    const [k, id] = parte.split(":");
    const n = Number(id);
    if (k === "produto") return `Produto: ${nomes.produtos.find((x) => x.id === n)?.nome ?? id}`;
    if (k === "fornecedor") return `Fornecedor: ${nomes.fornecedores.find((x) => x.id === n)?.nome ?? id}`;
    if (k === "usuario") return `Retirado por: ${nomes.pessoas.find((x) => x.id === n)?.nome ?? id}`;
    return `Categoria: ${nomes.categorias?.find((x) => x.id === n)?.nome ?? id}`;
  }).join(" · ");
}

/** Retiradas para uso do salão no período (tela de venda e consumo lançado no Estoque). */
export async function dadosUsoSalao(db: DB, ator: Ator, p: Periodo, f: FiltroUsoSalao = {}) {
  exigirAdmin(ator);
  const grupos = await listarUsoSalao(db, ator, { ...f, de: p.de, ate: p.ate });
  const filtraItens = !!(f.produtoId || f.fornecedorId || f.categoriaId);
  const linhas = grupos
    .flatMap((g) => g.itens.filter((i) => !filtraItens || i.corresponde).map((i) => ({
      data: g.dataEfetiva,
      retirada: g.retiradaId ? `#${g.retiradaId}` : "Estoque",
      usuario: g.usuario,
      produto: i.produto,
      quantidade: i.quantidade,
      valorCents: i.valorCents ?? 0,
      observacao: g.observacao ?? "",
    })))
    .sort((a, b) => a.data.localeCompare(b.data) || a.retirada.localeCompare(b.retirada) || a.produto.localeCompare(b.produto, "pt-BR"));
  const somar = (chave: (l: (typeof linhas)[number]) => string) => {
    const m = new Map<string, { nome: string; unidades: number; valorCents: number }>();
    for (const l of linhas) {
      const k = chave(l);
      const atual = m.get(k) ?? { nome: k, unidades: 0, valorCents: 0 };
      atual.unidades += l.quantidade;
      atual.valorCents += l.valorCents;
      m.set(k, atual);
    }
    return [...m.values()].sort((a, b) => b.unidades - a.unidades || a.nome.localeCompare(b.nome, "pt-BR"));
  };
  const [cats, forn, pess, prods] = await Promise.all([
    db.select({ id: categorias.id, nome: categorias.nome }).from(categorias),
    db.select({ id: fornecedores.id, nome: fornecedores.nome }).from(fornecedores),
    db.select({ id: usuarios.id, nome: usuarios.nome }).from(usuarios),
    db.select({ id: produtos.id, nome: produtos.nome }).from(produtos),
  ]);
  return {
    escopo: descreverFiltroUsoSalao(filtroUsoSalaoTexto(f), { categorias: cats, fornecedores: forn, pessoas: pess, produtos: prods }),
    totais: {
      retiradas: new Set(linhas.map((l) => `${l.data}|${l.retirada}|${l.usuario}`)).size,
      unidades: linhas.reduce((a, l) => a + l.quantidade, 0),
      valorCents: linhas.reduce((a, l) => a + l.valorCents, 0),
    },
    porProduto: somar((l) => l.produto),
    porPessoa: somar((l) => l.usuario),
    linhas,
  };
}

function blocosUsoSalao(d: Awaited<ReturnType<typeof dadosUsoSalao>>): Bloco[] {
  const t = d.totais;
  return [
    { tipo: "paragrafo", texto: `Escopo: ${d.escopo}. Produtos retirados para uso no salão (consumo interno): saem do estoque sem faturamento nem comissão.` },
    {
      tipo: "kpis",
      itens: [
        { rotulo: "Retiradas", valor: String(t.retiradas) },
        { rotulo: "Unidades usadas", valor: String(t.unidades) },
        { rotulo: "Valor a custo/repasse", valor: R(t.valorCents), destaque: true },
      ],
    },
    {
      tipo: "tabela",
      titulo: "Por produto",
      colunas: [{ titulo: "Produto", largura: 6 }, { titulo: "Unidades", largura: 1.6, alinhar: "right" }, { titulo: "Valor", largura: 2.2, alinhar: "right" }],
      linhas: d.porProduto.map((x) => [x.nome, String(x.unidades), R(x.valorCents)]),
      total: ["Total", String(t.unidades), R(t.valorCents)],
      vazio: "Nenhuma retirada no período.",
    },
    {
      tipo: "tabela",
      titulo: "Por quem retirou",
      colunas: [{ titulo: "Pessoa", largura: 6 }, { titulo: "Unidades", largura: 1.6, alinhar: "right" }, { titulo: "Valor", largura: 2.2, alinhar: "right" }],
      linhas: d.porPessoa.map((x) => [x.nome, String(x.unidades), R(x.valorCents)]),
      vazio: "Nenhuma retirada no período.",
    },
    {
      tipo: "tabela",
      titulo: "Retiradas detalhadas",
      colunas: [
        { titulo: "Data", largura: 1.5 },
        { titulo: "Retirada", largura: 1.3 },
        { titulo: "Quem", largura: 2 },
        { titulo: "Produto", largura: 3 },
        { titulo: "Qtd.", largura: 0.8, alinhar: "right" },
        { titulo: "Valor", largura: 1.6, alinhar: "right" },
        { titulo: "Observação", largura: 2.8 },
      ],
      linhas: d.linhas.map((l) => [formatarData(l.data), l.retirada, l.usuario, l.produto, String(l.quantidade), R(l.valorCents), l.observacao]),
      vazio: "Nenhuma retirada no período.",
    },
    {
      tipo: "paragrafo",
      suave: true,
      texto: "Valor: próprios pelo custo médio na data da retirada; consignados pelo repasse devido ao fornecedor. \"Estoque\" indica consumo lançado diretamente na tela Estoque.",
    },
  ];
}

// ───────────────────────────── Vendas (lista filtrável) ─────────────────────────────

export interface FiltroRelatorioVendas {
  produtoId?: number;
  categoriaId?: number;
  colaboradorId?: number;
  /** Um ou vários fornecedores; 0 = produtos sem fornecedor. Vazio = todos. */
  fornecedorIds?: number[];
}

/** Normaliza a lista de fornecedores (ordenada, sem repetição). */
const listaFornecedores = (f: FiltroRelatorioVendas) => [...new Set(f.fornecedorIds ?? [])].sort((a, b) => a - b);

export function filtroVendasTexto(f: FiltroRelatorioVendas): string {
  const partes: string[] = [];
  if (f.produtoId) partes.push(`produto:${f.produtoId}`);
  if (f.categoriaId) partes.push(`categoria:${f.categoriaId}`);
  const forn = listaFornecedores(f);
  if (forn.length === 1) partes.push(`fornecedor:${forn[0]}`);
  if (forn.length > 1) partes.push(`fornecedores:${forn.join(",")}`);
  if (f.colaboradorId) partes.push(`colaborador:${f.colaboradorId}`);
  return partes.join(";");
}

function descreverFiltroVendas(
  texto: string,
  nomes: { fornecedores: { id: number; nome: string }[]; pessoas: { id: number; nome: string }[]; produtos: { id: number; nome: string }[]; categorias: { id: number; nome: string }[] },
) {
  if (!texto) return "Geral (todas as vendas)";
  return texto.split(";").map((parte) => {
    const [k, id] = parte.split(":");
    const n = Number(id);
    if (k === "produto") return `Produto: ${nomes.produtos.find((x) => x.id === n)?.nome ?? id}`;
    const nomeForn = (x: number) => (x === 0 ? "sem fornecedor" : nomes.fornecedores.find((y) => y.id === x)?.nome ?? String(x));
    if (k === "fornecedor") return `Fornecedor: ${nomeForn(n)}`;
    if (k === "fornecedores") return `Fornecedores: ${id.split(",").map((x) => nomeForn(Number(x))).join(", ")}`;
    if (k === "colaborador") return `Colaborador: ${nomes.pessoas.find((x) => x.id === n)?.nome ?? id}`;
    return `Categoria: ${nomes.categorias.find((x) => x.id === n)?.nome ?? id}`;
  }).join(" · ");
}

/** Vendas do período com os mesmos filtros do histórico (valores já sem devoluções). */
export async function dadosVendas(db: DB, ator: Ator, p: Periodo, f: FiltroRelatorioVendas = {}) {
  exigirAdmin(ator);
  const fornecedorIds = listaFornecedores(f);
  const lista = await listarVendas(db, ator, { produtoId: f.produtoId, categoriaId: f.categoriaId, colaboradorId: f.colaboradorId, fornecedorIds, de: p.de, ate: p.ate, limite: 100000 });
  const filtraItens = !!(f.produtoId || f.categoriaId || fornecedorIds.length);
  const liquidoAtual = (i: { liquidoCents: number; quantidade: number; qtdDevolvida: number }) => i.liquidoCents - arred(i.liquidoCents * i.qtdDevolvida, i.quantidade);
  const linhas = [...lista].reverse().map((v) => {
    const itens = v.itens.filter((i) => !filtraItens || i.corresponde);
    return {
      venda: v.id,
      data: v.dataEfetiva,
      colaborador: v.colaborador,
      cliente: v.cliente ?? "",
      situacao: v.situacao,
      produtos: itens.map((i) => `${i.quantidade - i.qtdDevolvida}× ${i.produto}`).join(", "),
      unidades: itens.reduce((a, i) => a + i.quantidade - i.qtdDevolvida, 0),
      liquidoCents: itens.reduce((a, i) => a + liquidoAtual(i), 0),
    };
  });
  const porProduto = new Map<string, { nome: string; unidades: number; liquidoCents: number }>();
  for (const v of lista) for (const i of v.itens) {
    if (filtraItens && !i.corresponde) continue;
    const x = porProduto.get(i.produto) ?? { nome: i.produto, unidades: 0, liquidoCents: 0 };
    x.unidades += i.quantidade - i.qtdDevolvida;
    x.liquidoCents += liquidoAtual(i);
    porProduto.set(i.produto, x);
  }
  const porColaborador = new Map<string, { nome: string; vendas: number; unidades: number; liquidoCents: number }>();
  for (const l of linhas) {
    const x = porColaborador.get(l.colaborador) ?? { nome: l.colaborador, vendas: 0, unidades: 0, liquidoCents: 0 };
    if (l.unidades > 0) x.vendas += 1;
    x.unidades += l.unidades;
    x.liquidoCents += l.liquidoCents;
    porColaborador.set(l.colaborador, x);
  }
  const [cats, forn, pess, prods] = await Promise.all([
    db.select({ id: categorias.id, nome: categorias.nome }).from(categorias),
    db.select({ id: fornecedores.id, nome: fornecedores.nome }).from(fornecedores),
    db.select({ id: usuarios.id, nome: usuarios.nome }).from(usuarios),
    db.select({ id: produtos.id, nome: produtos.nome }).from(produtos),
  ]);
  // Retirado para uso do salão (a preço de custo), com os mesmos filtros; "colaborador" = quem retirou.
  const retiradas = await listarUsoSalao(db, ator, { de: p.de, ate: p.ate, produtoId: f.produtoId, categoriaId: f.categoriaId, fornecedorIds, usuarioId: f.colaboradorId });
  const usoSalao = retiradas
    .flatMap((r) => r.itens.filter((i) => i.corresponde).map((i) => ({ data: r.dataEfetiva, usuario: r.usuario, produto: i.produto, quantidade: i.quantidade, valorCents: i.valorCents ?? 0 })))
    .sort((x, y) => x.data.localeCompare(y.data) || x.produto.localeCompare(y.produto, "pt-BR"));
  const usoPorProduto = new Map<string, { nome: string; unidades: number; valorCents: number }>();
  for (const u of usoSalao) {
    const x = usoPorProduto.get(u.produto) ?? { nome: u.produto, unidades: 0, valorCents: 0 };
    x.unidades += u.quantidade;
    x.valorCents += u.valorCents;
    usoPorProduto.set(u.produto, x);
  }
  const vendasLiquido = linhas.reduce((a, l) => a + l.liquidoCents, 0);
  const usoSalaoCents = usoSalao.reduce((a, u) => a + u.valorCents, 0);

  return {
    escopo: descreverFiltroVendas(filtroVendasTexto(f), { categorias: cats, fornecedores: forn, pessoas: pess, produtos: prods }),
    totais: {
      vendas: linhas.filter((l) => l.unidades > 0).length,
      unidades: linhas.reduce((a, l) => a + l.unidades, 0),
      liquidoCents: vendasLiquido,
      usoSalaoUnidades: usoSalao.reduce((a, u) => a + u.quantidade, 0),
      usoSalaoCents,
      totalCents: vendasLiquido + usoSalaoCents,
    },
    usoSalao,
    usoSalaoPorProduto: [...usoPorProduto.values()].sort((a, b) => b.unidades - a.unidades || a.nome.localeCompare(b.nome, "pt-BR")),
    porColaborador: [...porColaborador.values()].sort((a, b) => b.liquidoCents - a.liquidoCents),
    porProduto: [...porProduto.values()].sort((a, b) => b.unidades - a.unidades || a.nome.localeCompare(b.nome, "pt-BR")),
    linhas,
  };
}

const SITUACAO_VENDA: Record<string, string> = { ativa: "", cancelada: " (cancelada)", devolvida_parcial: " (devol. parcial)", convertida_salao: " (uso do salão)" };

function blocosVendas(d: Awaited<ReturnType<typeof dadosVendas>>): Bloco[] {
  const t = d.totais;
  const blocos: Bloco[] = [
    { tipo: "paragrafo", texto: `Escopo: ${d.escopo}. Vendas a clientes com valores líquidos (com descontos), já descontadas as devoluções. "Retirado para uso do salão" a preço de custo, sem comissão.` },
    {
      tipo: "kpis",
      itens: [
        { rotulo: `Vendas a clientes (${t.unidades} un)`, valor: R(t.liquidoCents) },
        { rotulo: `Retirado para uso do salão (${t.usoSalaoUnidades} un)`, valor: R(t.usoSalaoCents) },
        { rotulo: "Total", valor: R(t.totalCents), destaque: true },
      ],
    },
    {
      tipo: "tabela",
      titulo: "Vendas a clientes por colaborador",
      colunas: [{ titulo: "Colaborador", largura: 5 }, { titulo: "Vendas", largura: 1.4, alinhar: "right" }, { titulo: "Unidades", largura: 1.6, alinhar: "right" }, { titulo: "Valor", largura: 2.2, alinhar: "right" }],
      linhas: d.porColaborador.filter((x) => x.unidades > 0).map((x) => [x.nome, String(x.vendas), String(x.unidades), R(x.liquidoCents)]),
      total: ["Total", String(t.vendas), String(t.unidades), R(t.liquidoCents)],
      vazio: "Nenhuma venda a clientes no período.",
    },
    {
      tipo: "tabela",
      titulo: "Vendas a clientes por produto",
      colunas: [{ titulo: "Produto", largura: 6 }, { titulo: "Unidades", largura: 1.6, alinhar: "right" }, { titulo: "Valor", largura: 2.2, alinhar: "right" }],
      linhas: d.porProduto.map((x) => [x.nome, String(x.unidades), R(x.liquidoCents)]),
      total: ["Total", String(t.unidades), R(t.liquidoCents)],
      vazio: "Nenhuma venda a clientes no período.",
    },
    {
      tipo: "tabela",
      titulo: "Retirado para uso do salão (a preço de custo)",
      colunas: [{ titulo: "Produto", largura: 6 }, { titulo: "Unidades", largura: 1.6, alinhar: "right" }, { titulo: "Valor", largura: 2.2, alinhar: "right" }],
      linhas: d.usoSalaoPorProduto.map((x) => [x.nome, String(x.unidades), R(x.valorCents)]),
      total: ["Total", String(t.usoSalaoUnidades), R(t.usoSalaoCents)],
      vazio: "Nada retirado para uso do salão no período.",
    },
    {
      tipo: "tabela",
      titulo: "Vendas a clientes detalhadas",
      colunas: [
        { titulo: "Data", largura: 1.5 },
        { titulo: "Venda", largura: 1 },
        { titulo: "Colaborador", largura: 2 },
        { titulo: "Cliente", largura: 1.8 },
        { titulo: "Produtos", largura: 4.2 },
        { titulo: "Valor", largura: 1.6, alinhar: "right" },
      ],
      // vendas totalmente canceladas/devolvidas ou convertidas em uso do salão não entram na lista
      linhas: d.linhas.filter((l) => l.unidades > 0).map((l) => [formatarData(l.data), `#${l.venda}${SITUACAO_VENDA[l.situacao] ?? ""}`, l.colaborador, l.cliente, l.produtos, R(l.liquidoCents)]),
      vazio: "Nenhuma venda a clientes no período.",
    },
  ];
  if (d.usoSalao.length) {
    blocos.push({
      tipo: "tabela",
      titulo: "Retirado para uso do salão — detalhado",
      colunas: [{ titulo: "Data", largura: 1.5 }, { titulo: "Quem retirou", largura: 2.4 }, { titulo: "Produto", largura: 4 }, { titulo: "Qtd.", largura: 1, alinhar: "right" }, { titulo: "Valor", largura: 1.6, alinhar: "right" }],
      linhas: d.usoSalao.map((u) => [formatarData(u.data), u.usuario, u.produto, String(u.quantidade), R(u.valorCents)]),
    });
  }
  return blocos;
}
