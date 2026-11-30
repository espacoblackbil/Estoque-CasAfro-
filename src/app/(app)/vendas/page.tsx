import Link from "next/link";
import { getDb } from "@/server/db";
import { exigirSessao, mensagemDeErro } from "@/server/sessao";
import { listarVendas } from "@/server/services/vendas";
import { listarVendedores } from "@/server/services/usuarios";
import { listarCategorias, listarFornecedores, listarProdutosPublico } from "@/server/services/cadastros";
import { ehAdmin } from "@/server/services/permissoes";
import { arred, formatarBRL as R } from "@/domain/money";
import { formatarData, hoje, intervaloDoMes } from "@/domain/datas";
import { Mensagens, lerParams, type BuscaParams } from "@/components/Mensagens";

const SITUACAO: Record<string, [string, string]> = { ativa: ["Ativa", "verde"], cancelada: ["Cancelada", "rosa"], devolvida_parcial: ["Devolução parcial", "amarelo"] };
const num = (v?: string) => (v && /^\d+$/.test(v) ? Number(v) : undefined);

export default async function Vendas({ searchParams }: { searchParams: BuscaParams }) {
  const ator = await exigirSessao();
  const db = await getDb();
  const { s, ok, erro } = await lerParams(searchParams);
  const admin = ehAdmin(ator);
  const [iniMes, fimMes] = intervaloDoMes(hoje().slice(0, 7));
  const filtro = {
    de: s("de") || iniMes,
    ate: s("ate") || fimMes,
    colaboradorId: admin ? num(s("colaborador")) : undefined,
    produtoId: num(s("produto")),
    fornecedorId: admin ? num(s("fornecedor")) : undefined,
    categoriaId: num(s("categoria")),
  };
  const filtraItens = !!(filtro.produtoId || filtro.fornecedorId || filtro.categoriaId);

  const [produtos, categorias, fornecedores, vendedores] = await Promise.all([
    listarProdutosPublico(db, ator, undefined, true),
    listarCategorias(db),
    admin ? listarFornecedores(db, ator) : Promise.resolve([]),
    admin ? listarVendedores(db, ator) : Promise.resolve([]),
  ]);
  let lista: Awaited<ReturnType<typeof listarVendas>> = [];
  let erroFiltro: string | undefined;
  try {
    lista = await listarVendas(db, ator, filtro);
  } catch (e) {
    erroFiltro = mensagemDeErro(e) ?? "Filtro inválido.";
  }

  const validas = lista.filter((v) => v.situacao !== "cancelada");
  // Somatório dos itens que atendem ao filtro, já sem as unidades devolvidas.
  const itensFiltrados = lista.flatMap((v) => v.itens.filter((i) => i.corresponde));
  const unidadesFiltradas = itensFiltrados.reduce((a, i) => a + i.quantidade - i.qtdDevolvida, 0);
  const valorFiltrado = itensFiltrados.reduce((a, i) => a + i.liquidoCents - arred(i.liquidoCents * i.qtdDevolvida, i.quantidade), 0);
  const filtrosAtivos = [
    filtro.produtoId && `produto: ${produtos.find((p) => p.id === filtro.produtoId)?.nome ?? ""}`,
    filtro.fornecedorId && `fornecedor: ${fornecedores.find((f) => f.id === filtro.fornecedorId)?.nome ?? ""}`,
    filtro.categoriaId && `categoria: ${categorias.find((c) => c.id === filtro.categoriaId)?.nome ?? ""}`,
    filtro.colaboradorId && `colaborador: ${vendedores.find((v) => v.id === filtro.colaboradorId)?.nome ?? ""}`,
  ].filter(Boolean);

  return (
    <>
      <Mensagens ok={ok} erro={erro ?? erroFiltro} />
      <div className="cabecalho-pagina">
        <div>
          <h1>{admin ? "Vendas" : "Minhas vendas"}</h1>
          <p className="suave">{formatarData(filtro.de)} a {formatarData(filtro.ate)} · {lista.length} venda(s) · {R(validas.reduce((a, v) => a + v.liquidoCents, 0))}</p>
        </div>
        <Link className="btn amarelo" href="/vender">＋ Nova venda</Link>
      </div>

      <details className="cartao" open={filtraItens || !!s("de") || !!s("colaborador")}>
        <summary>Filtrar vendas{filtrosAtivos.length ? ` (${filtrosAtivos.length} filtro(s) ativo(s))` : ""}</summary>
        <form method="get">
          <div className="linha-campos">
            <div className="campo"><label>De</label><input type="date" name="de" defaultValue={filtro.de} /></div>
            <div className="campo"><label>Até</label><input type="date" name="ate" defaultValue={filtro.ate} /></div>
          </div>
          <div className="linha-campos">
            <div className="campo"><label>Produto</label>
              <select name="produto" defaultValue={filtro.produtoId ?? ""}><option value="">Todos</option>{produtos.map((p) => <option key={p.id} value={p.id}>{p.nome}{p.ativo ? "" : " (inativo)"}</option>)}</select>
            </div>
            <div className="campo"><label>Categoria</label>
              <select name="categoria" defaultValue={filtro.categoriaId ?? ""}><option value="">Todas</option>{categorias.map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}</select>
            </div>
            {admin && (
              <div className="campo"><label>Fornecedor</label>
                <select name="fornecedor" defaultValue={filtro.fornecedorId ?? ""}><option value="">Todos</option>{fornecedores.map((f) => <option key={f.id} value={f.id}>{f.nome}</option>)}</select>
              </div>
            )}
            {admin && (
              <div className="campo"><label>Colaborador</label>
                <select name="colaborador" defaultValue={filtro.colaboradorId ?? ""}><option value="">Todos</option>{vendedores.map((v) => <option key={v.id} value={v.id}>{v.nome}</option>)}</select>
              </div>
            )}
          </div>
          <div className="acoes">
            <button className="btn primario">Aplicar filtros</button>
            <Link className="btn" href="/vendas">Limpar</Link>
          </div>
        </form>
      </details>

      {filtraItens && (
        <div className="aviso atencao">
          {filtrosAtivos.join(" · ")}: <strong>{unidadesFiltradas} unidade(s)</strong> vendida(s) · <strong>{R(valorFiltrado)}</strong> (líquido, já sem devoluções)
        </div>
      )}

      <section className="cartao">
        <ul className="lista">
          {lista.map((v) => (
            <li key={v.id} style={{ display: "block" }}>
              <div className="acoes" style={{ justifyContent: "space-between" }}>
                <Link href={`/vendas/${v.id}`}><strong>Venda #{v.id}</strong></Link>
                <strong className="num">{R(v.liquidoCents)}</strong>
              </div>
              <div className="suave" style={{ fontSize: "0.85rem" }}>
                {formatarData(v.dataEfetiva)} · {v.colaborador}{v.cliente ? ` · cliente: ${v.cliente}` : ""}
                {v.descontoCents > 0 && ` · desconto ${R(v.descontoCents)}`}
              </div>
              <ul style={{ listStyle: "none", padding: 0, margin: "6px 0" }}>
                {v.itens.map((i, k) => (
                  <li key={k} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "2px 0", border: 0, fontWeight: filtraItens && i.corresponde ? 700 : 400, opacity: filtraItens && !i.corresponde ? 0.6 : 1 }}>
                    <span>{i.quantidade}× {i.produto}{i.qtdDevolvida > 0 && <> <span className="selo rosa">{i.qtdDevolvida} devolvida(s)</span></>}</span>
                    <span className="num">{R(i.liquidoCents)}</span>
                  </li>
                ))}
              </ul>
              <div className="acoes">
                <span className={`selo ${SITUACAO[v.situacao]?.[1]}`}>{SITUACAO[v.situacao]?.[0] ?? v.situacao}</span>
                {v.estoqueNegativo && <span className="selo rosa">estoque negativo</span>}
              </div>
            </li>
          ))}
          {lista.length === 0 && <li className="suave">Nenhuma venda encontrada com esses filtros.</li>}
        </ul>
      </section>
    </>
  );
}
