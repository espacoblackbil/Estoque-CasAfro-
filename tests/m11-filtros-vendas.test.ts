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
