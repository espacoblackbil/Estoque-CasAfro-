import { describe, it, expect, beforeAll } from "vitest";
import { eq, sql } from "drizzle-orm";
import { novoCenario, type Cenario } from "./helpers";
import { criarProduto, editarProduto, salvarFornecedor } from "@/server/services/cadastros";
import { registrarEntrada, registrarUsoSalao, verificarConsistencia } from "@/server/services/estoque";
import { apurarResultado } from "@/server/services/financeiro";
import { extratoComissoes } from "@/server/services/comissoes";
import { movimentacoes, produtos, retiradasSalao } from "@/server/db/schema";
import { hoje } from "@/domain/datas";

describe("M10 · retirada de vários produtos para uso do salão", () => {
  let c: Cenario;
  let oleo: number, mascara: number;
  const prod = async (id: number) => (await c.db.select().from(produtos).where(eq(produtos.id, id)))[0];

  beforeAll(async () => {
    c = await novoCenario();
    const f = await salvarFornecedor(c.db, c.admin, { nome: "Floresça" });
    oleo = (await criarProduto(c.db, c.admin, { nome: "Óleo", modalidade: "consignado", fornecedorId: f.id, precoVendaCents: 5000, repasseCents: 3000, comissaoBps: 1000 })).id;
    mascara = (await criarProduto(c.db, c.admin, { nome: "Máscara", modalidade: "proprio", precoVendaCents: 6000, custoCents: 2000, comissaoBps: 500 })).id;
    await registrarEntrada(c.db, c.admin, { produtoId: oleo, quantidade: 10 });
    await registrarEntrada(c.db, c.admin, { produtoId: mascara, quantidade: 10 });
  });

  it("colaboradora retira vários produtos de uma vez: baixa estoque, gera repasse/custo, sem faturamento nem comissão", async () => {
    const r = await registrarUsoSalao(c.db, c.colab, {
      chaveIdempotencia: "retirada-teste-0001",
      itens: [{ produtoId: oleo, quantidade: 2 }, { produtoId: mascara, quantidade: 3 }],
      observacao: "Hidratação cliente Ana",
    });
    expect(r).toMatchObject({ duplicada: false, unidades: 5 });
    expect((await prod(oleo)).quantidade).toBe(8);
    expect((await prod(mascara)).quantidade).toBe(7);
    const movs = await c.db.select().from(movimentacoes).where(eq(movimentacoes.retiradaId, r.retirada.id)).orderBy(movimentacoes.id);
    expect(movs.map((m) => [m.tipo, m.quantidade, m.repasseTotalCents, m.custoTotalCents, m.usuarioId])).toEqual([
      ["consumo_interno", -2, 6000, 0, c.colab.id],
      ["consumo_interno", -3, 0, 6000, c.colab.id],
    ]);
    const res = await apurarResultado(c.db, c.admin, { de: hoje(), ate: hoje() });
    expect(res).toMatchObject({ receitaLiquidaCents: 0, comissoesCents: 0, consumoInternoCents: 12000, consumoInternoUnidades: 5, repasseDevidoTotalCents: 6000 });
    expect((await extratoComissoes(c.db, c.colab, c.colab.id)).geradoCents).toBe(0);
  });

  it("repetir o envio (inclusive em paralelo) não duplica a retirada", async () => {
    const dados = { chaveIdempotencia: "retirada-teste-0002", itens: [{ produtoId: mascara, quantidade: 1 }] };
    const [a, b] = await Promise.all([registrarUsoSalao(c.db, c.colab, dados), registrarUsoSalao(c.db, c.colab, dados)]);
    expect(a.retirada.id).toBe(b.retirada.id);
    expect((await registrarUsoSalao(c.db, c.colab, dados)).duplicada).toBe(true);
    const [{ n }] = await c.db.select({ n: sql<number>`count(*)::int` }).from(retiradasSalao).where(eq(retiradasSalao.chaveIdempotencia, dados.chaveIdempotencia));
    expect(n).toBe(1);
    expect((await prod(mascara)).quantidade).toBe(6);
  });

  it("regras: colaboradora não lança data passada; produto inativo, repetido ou fração são recusados; tudo ou nada", async () => {
    await expect(registrarUsoSalao(c.db, c.colab, { chaveIdempotencia: "retirada-teste-0003", dataEfetiva: "2026-09-10", itens: [{ produtoId: oleo, quantidade: 1 }] })).rejects.toThrow("administradores");
    await expect(registrarUsoSalao(c.db, c.colab, { chaveIdempotencia: "retirada-teste-0004", itens: [{ produtoId: oleo, quantidade: 1 }, { produtoId: oleo, quantidade: 1 }] })).rejects.toThrow("mais de uma vez");
    await expect(registrarUsoSalao(c.db, c.colab, { chaveIdempotencia: "retirada-teste-0005", itens: [{ produtoId: oleo, quantidade: 1.5 }] })).rejects.toThrow();
    await editarProduto(c.db, c.admin, mascara, { nome: "Máscara", modalidade: "proprio", precoVendaCents: 6000, custoCents: 2000, comissaoBps: 500, ativo: false });
    const antes = (await prod(oleo)).quantidade;
    await expect(registrarUsoSalao(c.db, c.colab, { chaveIdempotencia: "retirada-teste-0006", itens: [{ produtoId: oleo, quantidade: 1 }, { produtoId: mascara, quantidade: 1 }] })).rejects.toThrow("inativo");
    expect((await prod(oleo)).quantidade).toBe(antes); // nada foi baixado
    const adm = await registrarUsoSalao(c.db, c.admin, { chaveIdempotencia: "retirada-teste-0007", dataEfetiva: "2026-09-10", itens: [{ produtoId: oleo, quantidade: 1 }] });
    expect(adm.retirada.dataEfetiva).toBe("2026-09-10");
    expect(await verificarConsistencia(c.db)).toEqual([]);
    await expect(c.db.execute(sql`delete from retiradas_salao`)).rejects.toThrow();
  });
});

describe("M10 · histórico de uso do salão", () => {
  it("agrupa por retirada, inclui consumo lançado no Estoque, filtra e protege valores", async () => {
    const c = await novoCenario();
    const { listarUsoSalao, registrarSaida } = await import("@/server/services/estoque");
    const { salvarCategoria } = await import("@/server/services/cadastros");
    const cat = (await salvarCategoria(c.db, c.admin, { nome: "Cosméticos" })).id;
    const f = await salvarFornecedor(c.db, c.admin, { nome: "Floresça" });
    const oleo = (await criarProduto(c.db, c.admin, { nome: "Óleo", modalidade: "consignado", categoriaId: cat, fornecedorId: f.id, precoVendaCents: 5000, repasseCents: 3000 })).id;
    const gel = (await criarProduto(c.db, c.admin, { nome: "Gel baby hair", modalidade: "proprio", precoVendaCents: 3500, custoCents: 1500 })).id;
    await registrarEntrada(c.db, c.admin, { produtoId: oleo, quantidade: 10 });
    await registrarEntrada(c.db, c.admin, { produtoId: gel, quantidade: 10 });
    await registrarUsoSalao(c.db, c.colab, { chaveIdempotencia: "historico-salao-1", itens: [{ produtoId: oleo, quantidade: 1 }, { produtoId: gel, quantidade: 2 }], observacao: "Cliente Ana" });
    await registrarUsoSalao(c.db, c.colab2, { chaveIdempotencia: "historico-salao-2", itens: [{ produtoId: gel, quantidade: 1 }] });
    await registrarSaida(c.db, c.admin, { produtoId: oleo, tipo: "consumo_interno", quantidade: 1, justificativa: "Lançado no estoque" });
    await registrarSaida(c.db, c.admin, { produtoId: gel, tipo: "perda", quantidade: 1 }); // perda não é uso do salão

    const tudo = await listarUsoSalao(c.db, c.admin);
    expect(tudo.length).toBe(3);
    const ana = tudo.find((g) => g.observacao === "Cliente Ana")!;
    expect(ana).toMatchObject({ origem: "venda", usuario: "Carla Colab" });
    expect(ana.itens).toMatchObject([
      { produtoId: oleo, produto: "Óleo", quantidade: 1, corresponde: true, valorCents: 3000 },
      { produtoId: gel, produto: "Gel baby hair", quantidade: 2, corresponde: true, valorCents: 3000 },
    ]);
    expect(tudo.find((g) => g.origem === "estoque")).toMatchObject({ observacao: "Lançado no estoque", usuario: "Ana Admin" });

    expect((await listarUsoSalao(c.db, c.admin, { produtoId: gel })).length).toBe(2);
    expect((await listarUsoSalao(c.db, c.admin, { fornecedorId: f.id })).length).toBe(2);
    expect((await listarUsoSalao(c.db, c.admin, { categoriaId: cat, usuarioId: c.colab.id })).map((g) => g.observacao)).toEqual(["Cliente Ana"]);

    const minhas = await listarUsoSalao(c.db, c.colab);
    expect(minhas.length).toBe(1);
    expect(JSON.stringify(minhas)).not.toMatch(/valorCents/);
    await expect(listarUsoSalao(c.db, c.colab, { fornecedorId: f.id })).rejects.toThrow("restrito");
  });
});

describe("M10 · relatório PDF de uso do salão", () => {
  it("emite com filtros, totais corretos, versões/retificação e entra no fechamento", async () => {
    const c = await novoCenario();
    const { registrarSaida, corrigirMovimentacao } = await import("@/server/services/estoque");
    const { emitirRelatorio, fechamento, listarEmissoes, obterPdf } = await import("@/server/services/relatorios");
    const f = await salvarFornecedor(c.db, c.admin, { nome: "Floresça" });
    const oleo = (await criarProduto(c.db, c.admin, { nome: "Óleo", modalidade: "consignado", fornecedorId: f.id, precoVendaCents: 5000, repasseCents: 3000 })).id;
    const gel = (await criarProduto(c.db, c.admin, { nome: "Gel baby hair", modalidade: "proprio", precoVendaCents: 3500, custoCents: 1500 })).id;
    await registrarEntrada(c.db, c.admin, { produtoId: oleo, quantidade: 10, dataEfetiva: "2026-09-01" });
    await registrarEntrada(c.db, c.admin, { produtoId: gel, quantidade: 10, dataEfetiva: "2026-09-01" });
    await registrarUsoSalao(c.db, c.admin, { chaveIdempotencia: "pdf-salao-0001", dataEfetiva: "2026-09-10", itens: [{ produtoId: oleo, quantidade: 1 }, { produtoId: gel, quantidade: 2 }], observacao: "Cliente Ana" });
    const avulso = await registrarSaida(c.db, c.admin, { produtoId: gel, tipo: "consumo_interno", quantidade: 1, dataEfetiva: "2026-09-20" });
    const SET = { de: "2026-09-01", ate: "2026-09-30" };

    const { emissao: v1 } = await emitirRelatorio(c.db, c.admin, { tipo: "uso_salao", periodo: SET });
    expect((v1.dados as { totais: unknown }).totais).toEqual({ retiradas: 2, unidades: 4, valorCents: 3000 + 3000 + 1500 });
    const { emissao: soGel } = await emitirRelatorio(c.db, c.admin, { tipo: "uso_salao", periodo: SET, filtroUsoSalao: { produtoId: gel } });
    expect(soGel.filtro).toBe(`produto:${gel}`);
    expect((soGel.dados as { totais: unknown }).totais).toEqual({ retiradas: 2, unidades: 3, valorCents: 4500 });
    expect((await listarEmissoes(c.db, c.admin)).find((e) => e.id === soGel.id)?.escopo).toBe("Produto: Gel baby hair");
    await expect(emitirRelatorio(c.db, c.colab, { tipo: "uso_salao", periodo: SET })).rejects.toThrow("permissão");

    // corrigir uma retirada do período gera versão retificada
    await corrigirMovimentacao(c.db, c.admin, avulso.id, { quantidade: 2, dataEfetiva: "2026-09-20", justificativa: "Foram 2 unidades" });
    const { emissao: v2, nova } = await emitirRelatorio(c.db, c.admin, { tipo: "uso_salao", periodo: SET });
    expect(nova).toBe(true);
    expect(v2).toMatchObject({ versao: 2, retificado: true });

    const pacote = await fechamento(c.db, c.admin, SET);
    expect(pacote.some((r) => r.emissao.tipo === "uso_salao")).toBe(true);
    const { pdf, nome } = await obterPdf(c.db, c.admin, soGel.id);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(nome).toBe(`casafro-uso_salao-produto-${gel}-2026-09-01_2026-09-30-v1.pdf`);
  });
});

describe("M10 · cancelar e corrigir retiradas do salão", () => {
  it("cancelar devolve ao estoque e tira custo/repasse; corrigir ajusta só o que mudou; nada é apagado", async () => {
    const c = await novoCenario();
    const { cancelarRetirada, corrigirRetirada, listarUsoSalao, registrarSaida } = await import("@/server/services/estoque");
    const { listarAuditoria } = await import("@/server/services/auditoria");
    const f = await salvarFornecedor(c.db, c.admin, { nome: "Floresça" });
    const oleo = (await criarProduto(c.db, c.admin, { nome: "Óleo", modalidade: "consignado", fornecedorId: f.id, precoVendaCents: 5000, repasseCents: 3000 })).id;
    const gel = (await criarProduto(c.db, c.admin, { nome: "Gel", modalidade: "proprio", precoVendaCents: 3500, custoCents: 1500 })).id;
    await registrarEntrada(c.db, c.admin, { produtoId: oleo, quantidade: 10 });
    await registrarEntrada(c.db, c.admin, { produtoId: gel, quantidade: 10 });
    const q = async (id: number) => (await c.db.select().from(produtos).where(eq(produtos.id, id)))[0].quantidade;

    const r1 = await registrarUsoSalao(c.db, c.colab, { chaveIdempotencia: "cancelar-ret-0001", itens: [{ produtoId: oleo, quantidade: 2 }, { produtoId: gel, quantidade: 3 }] });
    const dup = await registrarUsoSalao(c.db, c.colab, { chaveIdempotencia: "cancelar-ret-0002", itens: [{ produtoId: oleo, quantidade: 2 }, { produtoId: gel, quantidade: 3 }] });
    expect([await q(oleo), await q(gel)]).toEqual([6, 4]);

    // retirada duplicada: cancelar inteira
    await expect(cancelarRetirada(c.db, c.colab, { retiradaId: dup.retirada.id }, "duplicada")).rejects.toThrow("permissão");
    await expect(cancelarRetirada(c.db, c.admin, { retiradaId: dup.retirada.id }, "")).rejects.toThrow("Justificativa");
    const cancel = await cancelarRetirada(c.db, c.admin, { retiradaId: dup.retirada.id }, "Retirada lançada em dobro");
    expect(cancel.unidadesDevolvidas).toBe(5);
    expect([await q(oleo), await q(gel)]).toEqual([8, 7]);
    await expect(cancelarRetirada(c.db, c.admin, { retiradaId: dup.retirada.id }, "de novo")).rejects.toThrow("já cancelada");
    let res = await apurarResultado(c.db, c.admin, { de: hoje(), ate: hoje() });
    expect(res).toMatchObject({ consumoInternoUnidades: 5, consumoInternoCents: 6000 + 4500, repasseDevidoTotalCents: 6000 });
    expect((await listarUsoSalao(c.db, c.admin)).map((g) => g.retiradaId)).toEqual([r1.retirada.id]);

    // corrigir: óleo 2 → 1, gel 3 → 0 (tirar o item)
    const [g1] = await listarUsoSalao(c.db, c.admin);
    const movOleo = g1.itens.find((i) => i.produtoId === oleo)!.movId;
    const movGel = g1.itens.find((i) => i.produtoId === gel)!.movId;
    await expect(corrigirRetirada(c.db, c.admin, { retiradaId: r1.retirada.id }, { itens: [{ movId: movOleo, quantidade: 2 }], justificativa: "nada" })).rejects.toThrow("Nenhuma");
    await corrigirRetirada(c.db, c.admin, { retiradaId: r1.retirada.id }, { itens: [{ movId: movOleo, quantidade: 1 }, { movId: movGel, quantidade: 0 }], justificativa: "Usou só 1 óleo; gel não foi usado" });
    expect([await q(oleo), await q(gel)]).toEqual([9, 10]);
    const [corrigida] = await listarUsoSalao(c.db, c.admin);
    expect(corrigida.retiradaId).toBe(r1.retirada.id); // continua na mesma retirada
    expect(corrigida.itens.map((i) => [i.produto, i.quantidade])).toEqual([["Óleo", 1]]);
    res = await apurarResultado(c.db, c.admin, { de: hoje(), ate: hoje() });
    expect(res).toMatchObject({ consumoInternoUnidades: 1, consumoInternoCents: 3000, repasseDevidoTotalCents: 3000 });

    // consumo avulso lançado no Estoque também pode ser cancelado pelo histórico
    const avulso = await registrarSaida(c.db, c.admin, { produtoId: gel, tipo: "consumo_interno", quantidade: 2 });
    await cancelarRetirada(c.db, c.admin, { movId: avulso.id }, "Lançado por engano");
    expect(await q(gel)).toBe(10);

    const log = await listarAuditoria(c.db, c.admin, { entidade: "retirada" });
    expect(log.map((l) => l.acao)).toEqual(expect.arrayContaining(["cancelar_retirada", "corrigir_retirada"]));
    expect(await verificarConsistencia(c.db)).toEqual([]);
  });
});

describe("M10 · venda lançada por engano vira uso do salão", () => {
  it("converte a venda inteira: sem faturamento/comissão, vira consumo com o mesmo custo/repasse, estoque igual", async () => {
    const c = await novoCenario();
    const { converterVendaEmUsoSalao, registrarVenda, obterVenda, devolverVenda } = await import("@/server/services/vendas");
    const { listarUsoSalao } = await import("@/server/services/estoque");
    const { extratoComissoes, registrarPagamentoComissao } = await import("@/server/services/comissoes");
    const { pagamentosPorForma } = await import("@/server/services/financeiro");
    const f = await salvarFornecedor(c.db, c.admin, { nome: "Floresça" });
    const oleo = (await criarProduto(c.db, c.admin, { nome: "Óleo", modalidade: "consignado", fornecedorId: f.id, precoVendaCents: 5000, repasseCents: 3000, comissaoBps: 1000 })).id;
    const gel = (await criarProduto(c.db, c.admin, { nome: "Gel", modalidade: "proprio", precoVendaCents: 3500, custoCents: 1500, comissaoBps: 1000 })).id;
    await registrarEntrada(c.db, c.admin, { produtoId: oleo, quantidade: 10, dataEfetiva: "2026-09-01" });
    await registrarEntrada(c.db, c.admin, { produtoId: gel, quantidade: 10, dataEfetiva: "2026-09-01" });
    const q = async (id: number) => (await c.db.select().from(produtos).where(eq(produtos.id, id)))[0].quantidade;
    const { venda } = await registrarVenda(c.db, c.admin, { chaveIdempotencia: "conversao-teste-01", colaboradorId: c.colab.id, dataEfetiva: "2026-09-10", itens: [{ produtoId: oleo, quantidade: 1 }, { produtoId: gel, quantidade: 2 }], pagamentos: [{ forma: "pix", valorCents: 12000 }] });
    await registrarPagamentoComissao(c.db, c.admin, { colaboradorId: c.colab.id, valorCents: 500, dataEfetiva: "2026-09-30" }); // parte da comissão já paga
    const estoqueAntes = [await q(oleo), await q(gel)];
    const SET = { de: "2026-09-01", ate: "2026-09-30" };

    await expect(converterVendaEmUsoSalao(c.db, c.colab, venda.id, { justificativa: "era uso do salão" })).rejects.toThrow("permissão");
    const r = await converterVendaEmUsoSalao(c.db, c.admin, venda.id, { justificativa: "Era uso do salão, lançado como venda" });
    expect(r).toMatchObject({ situacao: "convertida_salao", unidades: 3 });

    expect([await q(oleo), await q(gel)]).toEqual(estoqueAntes); // estoque igual
    const res = await apurarResultado(c.db, c.admin, SET);
    expect(res).toMatchObject({ receitaLiquidaCents: 0, comissoesCents: 0, repassesVendidosCents: 0, consumoInternoUnidades: 3, consumoInternoCents: 3000 + 2 * 1500, repasseDevidoTotalCents: 3000 });
    expect(await pagamentosPorForma(c.db, c.admin, SET)).toEqual([]);
    const ext = await extratoComissoes(c.db, c.admin, c.colab.id);
    expect(ext.geradoCents + ext.estornosCents + ext.ajustesNegativosCents).toBe(0); // comissão totalmente revertida
    expect(ext.ajustesNegativosCents).toBe(-500); // a parte já paga vira ajuste negativo

    const [ret] = await listarUsoSalao(c.db, c.admin, SET);
    expect(ret).toMatchObject({ retiradaId: r.retiradaId, dataEfetiva: "2026-09-10", usuario: "Carla Colab" });
    expect(ret.observacao).toContain(`venda #${venda.id}`);
    expect(ret.itens.map((i) => [i.produto, i.quantidade])).toEqual([["Óleo", 1], ["Gel", 2]]);
    expect((await obterVenda(c.db, c.admin, venda.id)).situacao).toBe("convertida_salao");
    await expect(converterVendaEmUsoSalao(c.db, c.admin, venda.id, { justificativa: "de novo" })).rejects.toThrow("convertida");
    await expect(devolverVenda(c.db, c.admin, venda.id, { justificativa: "devolver" })).rejects.toThrow("convertida");
    expect(await verificarConsistencia(c.db)).toEqual([]);
  });

  it("converte só parte da venda", async () => {
    const c = await novoCenario();
    const { converterVendaEmUsoSalao, registrarVenda } = await import("@/server/services/vendas");
    const { vendaItens } = await import("@/server/db/schema");
    const gel = (await criarProduto(c.db, c.admin, { nome: "Gel", modalidade: "proprio", precoVendaCents: 3500, custoCents: 1500 })).id;
    await registrarEntrada(c.db, c.admin, { produtoId: gel, quantidade: 10 });
    const { venda } = await registrarVenda(c.db, c.admin, { chaveIdempotencia: "conversao-teste-02", colaboradorId: c.colab.id, itens: [{ produtoId: gel, quantidade: 3 }], pagamentos: [{ forma: "pix", valorCents: 10500 }] });
    const [it] = await c.db.select().from(vendaItens).where(eq(vendaItens.vendaId, venda.id));
    const r = await converterVendaEmUsoSalao(c.db, c.admin, venda.id, { itens: [{ vendaItemId: it.id, quantidade: 1 }], justificativa: "1 foi usado no salão" });
    expect(r).toMatchObject({ situacao: "devolvida_parcial", unidades: 1 });
    const res = await apurarResultado(c.db, c.admin, { de: hoje(), ate: hoje() });
    expect(res).toMatchObject({ receitaLiquidaCents: 7000, consumoInternoUnidades: 1, consumoInternoCents: 1500 });
  });
});
