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
    expect(ana.itens).toEqual([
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
