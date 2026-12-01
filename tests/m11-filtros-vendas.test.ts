import { describe, it, expect, beforeAll } from "vitest";
import { novoCenario, type Cenario } from "./helpers";
import { criarProduto, salvarCategoria, salvarFornecedor } from "@/server/services/cadastros";
import { registrarEntrada } from "@/server/services/estoque";
import { listarVendas, registrarVenda } from "@/server/services/vendas";

describe("M11 · histórico de vendas com produtos e filtros", () => {
  let c: Cenario;
  let oleo: number, mascara: number, refri: number, floresca: number, distrib: number, bebidas: number, cosmeticos: number;
  let vendaA: number, vendaB: number, vendaC: number;

  beforeAll(async () => {
    c = await novoCenario();
    cosmeticos = (await salvarCategoria(c.db, c.admin, { nome: "Cosméticos" })).id;
    bebidas = (await salvarCategoria(c.db, c.admin, { nome: "Bebidas" })).id;
    floresca = (await salvarFornecedor(c.db, c.admin, { nome: "Floresça" })).id;
    distrib = (await salvarFornecedor(c.db, c.admin, { nome: "Distribuidora" })).id;
    oleo = (await criarProduto(c.db, c.admin, { nome: "Óleo", modalidade: "consignado", categoriaId: cosmeticos, fornecedorId: floresca, precoVendaCents: 5000, repasseCents: 3000 })).id;
    mascara = (await criarProduto(c.db, c.admin, { nome: "Máscara", modalidade: "proprio", categoriaId: cosmeticos, fornecedorId: distrib, precoVendaCents: 6000, custoCents: 2000 })).id;
    refri = (await criarProduto(c.db, c.admin, { nome: "Refrigerante", modalidade: "proprio", categoriaId: bebidas, precoVendaCents: 600, custoCents: 280 })).id;
    for (const id of [oleo, mascara, refri]) await registrarEntrada(c.db, c.admin, { produtoId: id, quantidade: 20 });
    vendaA = (await registrarVenda(c.db, c.colab, { chaveIdempotencia: "filtro-venda-a", colaboradorId: c.colab.id, itens: [{ produtoId: oleo, quantidade: 2 }, { produtoId: refri, quantidade: 1 }], pagamentos: [{ forma: "pix", valorCents: 10600 }] })).venda.id;
    vendaB = (await registrarVenda(c.db, c.colab2, { chaveIdempotencia: "filtro-venda-b", colaboradorId: c.colab2.id, itens: [{ produtoId: mascara, quantidade: 1 }], pagamentos: [{ forma: "pix", valorCents: 6000 }] })).venda.id;
    vendaC = (await registrarVenda(c.db, c.admin, { chaveIdempotencia: "filtro-venda-c", colaboradorId: c.colab.id, dataEfetiva: "2026-10-05", itens: [{ produtoId: mascara, quantidade: 3 }], pagamentos: [{ forma: "pix", valorCents: 18000 }] })).venda.id;
  });

  it("cada venda traz os produtos vendidos", async () => {
    const [a] = (await listarVendas(c.db, c.admin)).filter((v) => v.id === vendaA);
    expect(a.itens.map((i) => [i.produto, i.quantidade, i.corresponde])).toEqual([["Óleo", 2, true], ["Refrigerante", 1, true]]);
  });

  it("filtra por produto, fornecedor, categoria e datas, marcando os itens que atendem", async () => {
    const porProduto = await listarVendas(c.db, c.admin, { produtoId: oleo });
    expect(porProduto.map((v) => v.id)).toEqual([vendaA]);
    expect(porProduto[0].itens.map((i) => [i.produto, i.corresponde])).toEqual([["Óleo", true], ["Refrigerante", false]]);
    expect((await listarVendas(c.db, c.admin, { fornecedorId: distrib })).map((v) => v.id).sort()).toEqual([vendaB, vendaC].sort());
    expect((await listarVendas(c.db, c.admin, { categoriaId: bebidas })).map((v) => v.id)).toEqual([vendaA]);
    expect((await listarVendas(c.db, c.admin, { categoriaId: cosmeticos })).length).toBe(3);
    expect((await listarVendas(c.db, c.admin, { produtoId: mascara, de: "2026-10-01", ate: "2026-10-31" })).map((v) => v.id)).toEqual([vendaC]);
    expect((await listarVendas(c.db, c.admin, { produtoId: refri, fornecedorId: distrib }))).toEqual([]);
  });

  it("colaboradora filtra só as próprias vendas e não filtra por fornecedor", async () => {
    const minhas = await listarVendas(c.db, c.colab, { categoriaId: cosmeticos });
    expect(minhas.map((v) => v.id).sort()).toEqual([vendaA, vendaC].sort());
    expect(JSON.stringify(minhas)).not.toMatch(/custo|repasse|fornecedor/i);
    await expect(listarVendas(c.db, c.colab, { fornecedorId: floresca })).rejects.toThrow("restrito");
  });
});

describe("M11 · relatório PDF de vendas com filtros", () => {
  it("filtra por colaborador e por produto; totais batem com o histórico", async () => {
    const c = await novoCenario();
    const { emitirRelatorio, listarEmissoes, obterPdf } = await import("@/server/services/relatorios");
    const { devolverVenda } = await import("@/server/services/vendas");
    const { vendaItens } = await import("@/server/db/schema");
    const { eq } = await import("drizzle-orm");
    const gel = (await criarProduto(c.db, c.admin, { nome: "Gel", modalidade: "proprio", precoVendaCents: 3000, custoCents: 1000 })).id;
    const oleo = (await criarProduto(c.db, c.admin, { nome: "Óleo", modalidade: "proprio", precoVendaCents: 5000, custoCents: 2000 })).id;
    await registrarEntrada(c.db, c.admin, { produtoId: gel, quantidade: 20, dataEfetiva: "2026-09-01" });
    await registrarEntrada(c.db, c.admin, { produtoId: oleo, quantidade: 20, dataEfetiva: "2026-09-01" });
    const v1 = (await registrarVenda(c.db, c.admin, { chaveIdempotencia: "rel-vendas-0001", colaboradorId: c.colab.id, dataEfetiva: "2026-09-05", itens: [{ produtoId: gel, quantidade: 2 }, { produtoId: oleo, quantidade: 1 }], pagamentos: [{ forma: "pix", valorCents: 11000 }] })).venda;
    await registrarVenda(c.db, c.admin, { chaveIdempotencia: "rel-vendas-0002", colaboradorId: c.colab2.id, dataEfetiva: "2026-09-06", itens: [{ produtoId: gel, quantidade: 1 }], pagamentos: [{ forma: "pix", valorCents: 3000 }] });
    const [itGel] = await c.db.select().from(vendaItens).where(eq(vendaItens.vendaId, v1.id)).orderBy(vendaItens.id);
    await devolverVenda(c.db, c.admin, v1.id, { itens: [{ vendaItemId: itGel.id, quantidade: 1 }], dataEfetiva: "2026-09-07", justificativa: "Troca" });
    const SET = { de: "2026-09-01", ate: "2026-09-30" };

    const geral = await emitirRelatorio(c.db, c.admin, { tipo: "vendas", periodo: SET });
    expect((geral.emissao.dados as { totais: unknown }).totais).toEqual({ vendas: 2, unidades: 3, liquidoCents: 3000 + 5000 + 3000, usoSalaoUnidades: 0, usoSalaoCents: 0, totalCents: 3000 + 5000 + 3000 });
    const carla = await emitirRelatorio(c.db, c.admin, { tipo: "vendas", periodo: SET, filtroVendas: { colaboradorId: c.colab.id } });
    expect(carla.emissao.filtro).toBe(`colaborador:${c.colab.id}`);
    expect((carla.emissao.dados as { totais: unknown }).totais).toEqual({ vendas: 1, unidades: 2, liquidoCents: 8000, usoSalaoUnidades: 0, usoSalaoCents: 0, totalCents: 8000 });
    const gelBia = await emitirRelatorio(c.db, c.admin, { tipo: "vendas", periodo: SET, filtroVendas: { produtoId: gel, colaboradorId: c.colab2.id } });
    expect((gelBia.emissao.dados as { totais: unknown }).totais).toEqual({ vendas: 1, unidades: 1, liquidoCents: 3000, usoSalaoUnidades: 0, usoSalaoCents: 0, totalCents: 3000 });
    expect((await listarEmissoes(c.db, c.admin)).find((e) => e.id === gelBia.emissao.id)?.escopo).toBe("Produto: Gel · Colaborador: Bia Colab");
    await expect(emitirRelatorio(c.db, c.colab, { tipo: "vendas", periodo: SET })).rejects.toThrow("permissão");
    expect((await obterPdf(c.db, c.admin, carla.emissao.id)).nome).toBe(`casafro-vendas-colaborador-${c.colab.id}-2026-09-01_2026-09-30-v1.pdf`);
  });
});

describe("M11 · relatório de vendas por vários fornecedores", () => {
  it("todos, um, vários (deixando um de fora) e sem fornecedor", async () => {
    const c = await novoCenario();
    const { emitirRelatorio, listarEmissoes } = await import("@/server/services/relatorios");
    const nomes = ["Café Bem Bom", "Floresça", "Garage"];
    const forn = [];
    for (const n of nomes) forn.push((await salvarFornecedor(c.db, c.admin, { nome: n })).id);
    const [cafe, floresca, garage] = forn;
    const prod = async (nome: string, fornecedorId: number | null, preco: number) => {
      const id = (await criarProduto(c.db, c.admin, fornecedorId
        ? { nome, modalidade: "consignado", fornecedorId, precoVendaCents: preco, repasseCents: preco / 2 }
        : { nome, modalidade: "proprio", precoVendaCents: preco, custoCents: preco / 2 })).id;
      await registrarEntrada(c.db, c.admin, { produtoId: id, quantidade: 10, dataEfetiva: "2026-09-01" });
      return id;
    };
    const pCafe = await prod("Café", cafe, 1000);
    const pFlor = await prod("Óleo Floresça", floresca, 2000);
    const pGar = await prod("Boné Garage", garage, 3000);
    const pProprio = await prod("Refrigerante", null, 500);
    await registrarVenda(c.db, c.admin, { chaveIdempotencia: "multi-forn-0001", colaboradorId: c.colab.id, dataEfetiva: "2026-09-05",
      itens: [{ produtoId: pCafe, quantidade: 1 }, { produtoId: pFlor, quantidade: 1 }, { produtoId: pGar, quantidade: 1 }, { produtoId: pProprio, quantidade: 1 }],
      pagamentos: [{ forma: "pix", valorCents: 6500 }] });
    await registrarVenda(c.db, c.admin, { chaveIdempotencia: "multi-forn-0002", colaboradorId: c.colab.id, dataEfetiva: "2026-09-06",
      itens: [{ produtoId: pFlor, quantidade: 2 }], pagamentos: [{ forma: "pix", valorCents: 4000 }] });
    const SET = { de: "2026-09-01", ate: "2026-09-30" };
    const totais = async (fornecedorIds: number[]) =>
      ((await emitirRelatorio(c.db, c.admin, { tipo: "vendas", periodo: SET, filtroVendas: { fornecedorIds } })).emissao.dados as { totais: unknown }).totais;

    expect(await totais([])).toEqual({ vendas: 2, unidades: 6, liquidoCents: 10500, usoSalaoUnidades: 0, usoSalaoCents: 0, totalCents: 10500 });
    expect(await totais([floresca])).toEqual({ vendas: 2, unidades: 3, liquidoCents: 6000, usoSalaoUnidades: 0, usoSalaoCents: 0, totalCents: 6000 });
    // todos menos a Floresça, incluindo os próprios sem fornecedor
    expect(await totais([cafe, garage, 0])).toEqual({ vendas: 1, unidades: 3, liquidoCents: 4500, usoSalaoUnidades: 0, usoSalaoCents: 0, totalCents: 4500 });
    expect(await totais([0])).toEqual({ vendas: 1, unidades: 1, liquidoCents: 500, usoSalaoUnidades: 0, usoSalaoCents: 0, totalCents: 500 });
    const r = await emitirRelatorio(c.db, c.admin, { tipo: "vendas", periodo: SET, filtroVendas: { fornecedorIds: [garage, cafe, 0, cafe] } });
    expect(r).toMatchObject({ nova: true, emissao: { versao: 2, filtro: `fornecedores:0,${cafe},${garage}` } }); // mesma seleção (em outra ordem) = mesmo relatório, nova versão
    expect((await listarEmissoes(c.db, c.admin)).find((e) => e.id === r.emissao.id)?.escopo).toBe("Fornecedores: sem fornecedor, Café Bem Bom, Garage");
  });
});

describe("M11 · gerar de novo depois de novas vendas", () => {
  it("o relatório gerado de novo traz as vendas registradas depois", async () => {
    const c = await novoCenario();
    const { emitirRelatorio } = await import("@/server/services/relatorios");
    const { hoje, intervaloDoMes } = await import("@/domain/datas");
    const [de, ate] = intervaloDoMes(hoje().slice(0, 7));
    const gel = (await criarProduto(c.db, c.admin, { nome: "Gel", modalidade: "proprio", precoVendaCents: 3000, custoCents: 1000 })).id;
    await registrarEntrada(c.db, c.admin, { produtoId: gel, quantidade: 10 });
    await registrarVenda(c.db, c.colab, { chaveIdempotencia: "de-novo-venda-1", colaboradorId: c.colab.id, itens: [{ produtoId: gel, quantidade: 1 }], pagamentos: [{ forma: "pix", valorCents: 3000 }] });
    const v1 = await emitirRelatorio(c.db, c.admin, { tipo: "vendas", periodo: { de, ate } });
    await registrarVenda(c.db, c.colab, { chaveIdempotencia: "de-novo-venda-2", colaboradorId: c.colab.id, itens: [{ produtoId: gel, quantidade: 2 }], pagamentos: [{ forma: "pix", valorCents: 6000 }] });
    const v2 = await emitirRelatorio(c.db, c.admin, { tipo: "vendas", periodo: { de, ate } });
    expect((v1.emissao.dados as { totais: unknown }).totais).toEqual({ vendas: 1, unidades: 1, liquidoCents: 3000, usoSalaoUnidades: 0, usoSalaoCents: 0, totalCents: 3000 });
    expect(v2.emissao).toMatchObject({ versao: 2, retificado: false });
    expect((v2.emissao.dados as { totais: unknown }).totais).toEqual({ vendas: 2, unidades: 3, liquidoCents: 9000, usoSalaoUnidades: 0, usoSalaoCents: 0, totalCents: 9000 });
  });
});

describe("M11 · relatório de vendas inclui o retirado para uso do salão", () => {
  it("a preço de custo, sem comissão, com os mesmos filtros, somado ao total", async () => {
    const c = await novoCenario();
    const { emitirRelatorio } = await import("@/server/services/relatorios");
    const { registrarUsoSalao } = await import("@/server/services/estoque");
    const { extratoComissoes } = await import("@/server/services/comissoes");
    const flor = (await salvarFornecedor(c.db, c.admin, { nome: "Floresça" })).id;
    const cafe = (await salvarFornecedor(c.db, c.admin, { nome: "Café Bem Bom" })).id;
    const oleo = (await criarProduto(c.db, c.admin, { nome: "Óleo", modalidade: "consignado", fornecedorId: flor, precoVendaCents: 5000, repasseCents: 3000, comissaoBps: 1000 })).id;
    const cafePo = (await criarProduto(c.db, c.admin, { nome: "Café", modalidade: "consignado", fornecedorId: cafe, precoVendaCents: 1000, repasseCents: 600, comissaoBps: 1000 })).id;
    const gel = (await criarProduto(c.db, c.admin, { nome: "Gel", modalidade: "proprio", precoVendaCents: 3500, custoCents: 1500, comissaoBps: 1000 })).id;
    for (const id of [oleo, cafePo, gel]) await registrarEntrada(c.db, c.admin, { produtoId: id, quantidade: 10, dataEfetiva: "2026-09-01" });
    await registrarVenda(c.db, c.admin, { chaveIdempotencia: "rel-salao-venda-1", colaboradorId: c.colab.id, dataEfetiva: "2026-09-05", itens: [{ produtoId: oleo, quantidade: 1 }], pagamentos: [{ forma: "pix", valorCents: 5000 }] });
    await registrarUsoSalao(c.db, c.admin, { chaveIdempotencia: "rel-salao-uso-1", dataEfetiva: "2026-09-06", itens: [{ produtoId: oleo, quantidade: 2 }, { produtoId: cafePo, quantidade: 3 }, { produtoId: gel, quantidade: 1 }] });
    const SET = { de: "2026-09-01", ate: "2026-09-30" };

    const geral = (await emitirRelatorio(c.db, c.admin, { tipo: "vendas", periodo: SET })).emissao.dados as { totais: unknown; usoSalaoPorProduto: unknown };
    expect(geral.totais).toEqual({ vendas: 1, unidades: 1, liquidoCents: 5000, usoSalaoUnidades: 6, usoSalaoCents: 2 * 3000 + 3 * 600 + 1500, totalCents: 5000 + 9300 });
    expect(geral.usoSalaoPorProduto).toEqual([
      { nome: "Café", unidades: 3, valorCents: 1800 },
      { nome: "Óleo", unidades: 2, valorCents: 6000 },
      { nome: "Gel", unidades: 1, valorCents: 1500 },
    ]);
    // todos menos a Floresça
    const semFlor = (await emitirRelatorio(c.db, c.admin, { tipo: "vendas", periodo: SET, filtroVendas: { fornecedorIds: [cafe, 0] } })).emissao.dados as { totais: unknown };
    expect(semFlor.totais).toEqual({ vendas: 0, unidades: 0, liquidoCents: 0, usoSalaoUnidades: 4, usoSalaoCents: 1800 + 1500, totalCents: 3300 });
    // sem comissão no uso do salão
    expect((await extratoComissoes(c.db, c.admin, c.colab.id)).geradoCents).toBe(500);
    expect((await extratoComissoes(c.db, c.admin, c.admin.id)).geradoCents).toBe(0);
  });
});
