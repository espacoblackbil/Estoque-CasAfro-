import Link from "next/link";
import { getDb } from "@/server/db";
import { executarAcao, exigirSessao, exigirSessaoAdmin, mensagemDeErro } from "@/server/sessao";
import { listarVendas } from "@/server/services/vendas";
import { cancelarRetirada, corrigirRetirada, listarUsoSalao } from "@/server/services/estoque";
import { listarVendedores } from "@/server/services/usuarios";
import { listarCategorias, listarFornecedores, listarProdutosPublico } from "@/server/services/cadastros";
import { ehAdmin } from "@/server/services/permissoes";
import { arred, formatarBRL as R } from "@/domain/money";
import { formatarData, formatarDataHora, hoje, intervaloDoMes } from "@/domain/datas";
import { Mensagens, lerParams, type BuscaParams } from "@/components/Mensagens";

const SITUACAO: Record<string, [string, string]> = { ativa: ["Ativa", "verde"], cancelada: ["Cancelada", "rosa"], devolvida_parcial: ["Devolução parcial", "amarelo"], convertida_salao: ["Convertida em uso do salão", "amarelo"] };
function refRetirada(fd: FormData) {
  const r = Number(fd.get("retiradaId") || 0);
  const m = Number(fd.get("movId") || 0);
  return r ? { retiradaId: r } : { movId: m };
}
const voltarPara = (fd: FormData) => {
  const v = String(fd.get("voltar") ?? "");
  return v.startsWith("/vendas") ? v : "/vendas?tipo=salao";
};

async function acaoCancelarRetirada(fd: FormData) {
  "use server";
  const ator = await exigirSessaoAdmin();
  const db = await getDb();
  await executarAcao(() => cancelarRetirada(db, ator, refRetirada(fd), String(fd.get("justificativa") ?? "")), voltarPara(fd),
    (r) => `Retirada cancelada: ${r.unidadesDevolvidas} unidade(s) voltaram ao estoque.`);
}

async function acaoCorrigirRetirada(fd: FormData) {
  "use server";
  const ator = await exigirSessaoAdmin();
  const db = await getDb();
  const itens = [...fd.entries()]
    .filter(([k]) => k.startsWith("q_"))
    .map(([k, v]) => ({ movId: Number(k.slice(2)), quantidade: Number(String(v).trim() || "0") }));
  await executarAcao(() => corrigirRetirada(db, ator, refRetirada(fd), { itens, justificativa: String(fd.get("justificativa") ?? "") }), voltarPara(fd),
    "Retirada corrigida. O estoque foi ajustado.");
}

/** Mantém os filtros ao trocar de aba. */
function qsFiltros(f: { de: string; ate: string; colaboradorId?: number; produtoId?: number; fornecedorId?: number; categoriaId?: number }, tipo: string) {
  const q = new URLSearchParams({ de: f.de, ate: f.ate });
  if (tipo) q.set("tipo", tipo);
  if (f.produtoId) q.set("produto", String(f.produtoId));
  if (f.categoriaId) q.set("categoria", String(f.categoriaId));
  if (f.fornecedorId) q.set("fornecedor", String(f.fornecedorId));
  if (f.colaboradorId) q.set("colaborador", String(f.colaboradorId));
  return q.toString();
}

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
  const salao = s("tipo") === "salao";

  const [produtos, categorias, fornecedores, vendedores] = await Promise.all([
    listarProdutosPublico(db, ator, undefined, true),
    listarCategorias(db),
    admin ? listarFornecedores(db, ator) : Promise.resolve([]),
    admin ? listarVendedores(db, ator) : Promise.resolve([]),
  ]);
  let lista: Awaited<ReturnType<typeof listarVendas>> = [];
  let retiradas: Awaited<ReturnType<typeof listarUsoSalao>> = [];
  let erroFiltro: string | undefined;
  try {
    if (salao) retiradas = await listarUsoSalao(db, ator, { ...filtro, usuarioId: filtro.colaboradorId });
    else lista = await listarVendas(db, ator, filtro);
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
          <h1>{salao ? "Retirado para uso do salão" : admin ? "Vendas" : "Minhas vendas"}</h1>
          <p className="suave">
            {formatarData(filtro.de)} a {formatarData(filtro.ate)} ·{" "}
            {salao
              ? `${retiradas.length} retirada(s) · ${retiradas.reduce((a, r) => a + r.itens.reduce((b, i) => b + i.quantidade, 0), 0)} unidade(s)`
              : `${lista.length} venda(s) · ${R(validas.reduce((a, v) => a + v.liquidoCents, 0))}`}
          </p>
        </div>
        <Link className="btn amarelo" href="/vender">{salao ? "＋ Nova retirada" : "＋ Nova venda"}</Link>
      </div>

      <div className="modos" role="tablist" aria-label="Histórico" style={{ marginBottom: 16 }}>
        <Link role="tab" aria-selected={!salao} className={`modo-link ${!salao ? "ativo" : ""}`} href={`/vendas?${qsFiltros(filtro, "")}`}>🛒 Vendas a clientes</Link>
        <Link role="tab" aria-selected={salao} className={`modo-link ${salao ? "ativo" : ""}`} href={`/vendas?${qsFiltros(filtro, "salao")}`}>✂ Retirado p/ salão</Link>
      </div>

      <details className="cartao" open={filtraItens || !!s("de") || !!s("colaborador")}>
        <summary>{salao ? "Filtrar retiradas" : "Filtrar vendas"}{filtrosAtivos.length ? ` (${filtrosAtivos.length} filtro(s) ativo(s))` : ""}</summary>
        <form method="get">
          {salao && <input type="hidden" name="tipo" value="salao" />}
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
              <div className="campo"><label>{salao ? "Quem retirou" : "Colaborador"}</label>
                <select name="colaborador" defaultValue={filtro.colaboradorId ?? ""}><option value="">Todos</option>{vendedores.map((v) => <option key={v.id} value={v.id}>{v.nome}</option>)}</select>
              </div>
            )}
          </div>
          <div className="acoes">
            <button className="btn primario">Aplicar filtros</button>
            <Link className="btn" href={salao ? "/vendas?tipo=salao" : "/vendas"}>Limpar</Link>
          </div>
        </form>
      </details>

      {filtraItens && !salao && (
        <div className="aviso atencao">
          {filtrosAtivos.join(" · ")}: <strong>{unidadesFiltradas} unidade(s)</strong> vendida(s) · <strong>{R(valorFiltrado)}</strong> (líquido, já sem devoluções)
        </div>
      )}

      {salao && filtraItens && (
        <div className="aviso atencao">
          {filtrosAtivos.join(" · ")}: <strong>{retiradas.reduce((a, r) => a + r.itens.filter((i) => i.corresponde).reduce((b, i) => b + i.quantidade, 0), 0)} unidade(s)</strong> retirada(s) para o salão
          {admin && <> · <strong>{R(retiradas.reduce((a, r) => a + r.itens.filter((i) => i.corresponde).reduce((b, i) => b + (i.valorCents ?? 0), 0), 0))}</strong> a custo/repasse</>}
        </div>
      )}

      {salao && (
        <section className="cartao">
          <ul className="lista">
            {retiradas.map((r) => (
              <li key={r.chave} style={{ display: "block" }}>
                <div className="acoes" style={{ justifyContent: "space-between" }}>
                  <strong>{r.retiradaId ? `Retirada #${r.retiradaId}` : "Consumo lançado no Estoque"}</strong>
                  <span className="selo amarelo">uso do salão</span>
                </div>
                <div className="suave" style={{ fontSize: "0.85rem" }}>
                  {formatarData(r.dataEfetiva)} · {r.usuario} · registrado em {formatarDataHora(r.registradoEm)}
                  {r.observacao && <><br />{r.observacao}</>}
                </div>
                <ul style={{ listStyle: "none", padding: 0, margin: "6px 0 0" }}>
                  {r.itens.map((i, k) => (
                    <li key={k} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "2px 0", border: 0, fontWeight: filtraItens && i.corresponde ? 700 : 400, opacity: filtraItens && !i.corresponde ? 0.6 : 1 }}>
                      <span>{i.quantidade}× {i.produto}</span>
                      {admin && "valorCents" in i && <span className="num suave">{R(i.valorCents ?? 0)}</span>}
                    </li>
                  ))}
                </ul>
                {admin && (
                  <details style={{ marginTop: 8, marginBottom: 0 }}>
                    <summary>Corrigir ou cancelar</summary>
                    <form action={acaoCorrigirRetirada}>
                      <input type="hidden" name={r.retiradaId ? "retiradaId" : "movId"} value={r.retiradaId ?? r.itens[0].movId} />
                      <input type="hidden" name="voltar" value={`/vendas?${qsFiltros(filtro, "salao")}`} />
                      <p className="suave" style={{ fontSize: "0.82rem", marginTop: 0 }}>Ajuste a quantidade usada de cada produto. Use 0 para tirar o item. A diferença volta para o estoque.</p>
                      {r.itens.map((i) => (
                        <div className="acoes" key={i.movId} style={{ justifyContent: "space-between", flexWrap: "nowrap", marginBottom: 6 }}>
                          <label style={{ margin: 0, fontWeight: 500 }}>{i.produto}</label>
                          <input name={`q_${i.movId}`} type="number" min={0} inputMode="numeric" defaultValue={i.quantidade} style={{ width: 90 }} aria-label={`Quantidade de ${i.produto}`} />
                        </div>
                      ))}
                      <input name="justificativa" placeholder="Motivo da correção" required minLength={3} />
                      <button className="btn" style={{ marginTop: 8 }}>Salvar correção</button>
                    </form>
                    <form action={acaoCancelarRetirada} style={{ marginTop: 14, borderTop: "1px solid var(--linha)", paddingTop: 12 }}>
                      <input type="hidden" name={r.retiradaId ? "retiradaId" : "movId"} value={r.retiradaId ?? r.itens[0].movId} />
                      <input type="hidden" name="voltar" value={`/vendas?${qsFiltros(filtro, "salao")}`} />
                      <input name="justificativa" placeholder="Motivo do cancelamento (ex.: lançada em dobro)" required minLength={3} />
                      <button className="btn perigo" style={{ marginTop: 8 }}>Cancelar retirada inteira (tudo volta ao estoque)</button>
                    </form>
                  </details>
                )}
              </li>
            ))}
            {retiradas.length === 0 && <li className="suave">Nenhuma retirada para o salão com esses filtros.</li>}
          </ul>
        </section>
      )}

      {!salao && (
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
      )}
    </>
  );
}
