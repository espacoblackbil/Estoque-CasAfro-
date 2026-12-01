import { redirect } from "next/navigation";
import { getDb } from "@/server/db";
import { mensagemDeErro } from "@/server/sessao";
import { recuperarAcessoPrincipal } from "@/server/services/usuarios";
import { Mensagens, lerParams, type BuscaParams } from "@/components/Mensagens";

export const dynamic = "force-dynamic";

async function acaoRecuperar(fd: FormData) {
  "use server";
  let destino: string;
  try {
    if (fd.get("senha") !== fd.get("senha2")) throw new Error("senhas");
    const r = await recuperarAcessoPrincipal(await getDb(), {
      tokenInformado: String(fd.get("token") ?? ""),
      tokenEsperado: process.env.SETUP_TOKEN,
      novaSenha: String(fd.get("senha") ?? ""),
    });
    destino = "/login?ok=" + encodeURIComponent(`Senha redefinida. Seu usuário é "${r.login}". Entre com ele e a nova senha.`);
  } catch (e) {
    const msg = e instanceof Error && e.message === "senhas" ? "As senhas não conferem." : mensagemDeErro(e) ?? "Não foi possível recuperar o acesso.";
    destino = "/recuperar?erro=" + encodeURIComponent(msg);
  }
  redirect(destino);
}

export default async function Recuperar({ searchParams }: { searchParams: BuscaParams }) {
  const { erro } = await lerParams(searchParams);
  return (
    <main className="login">
      <div className="cartao">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="marca" src="/logo-casafro-header.jpg" alt="CasAfro" />
        <div className="faixas" />
        <h1>Recuperar acesso</h1>
        <p className="suave">Somente para o <strong>administrador principal</strong>. Colaboradores e administradores: peçam ao administrador principal para redefinir a senha em Usuários.</p>
        <Mensagens erro={erro} />
        <form action={acaoRecuperar}>
          <div className="campo">
            <label>Token de configuração (SETUP_TOKEN)</label>
            <input name="token" type="password" autoComplete="off" required />
            <div className="ajuda">É o mesmo usado no primeiro acesso. Se não lembrar, troque o valor do SETUP_TOKEN na Vercel (Settings → Environment Variables) e faça Redeploy.</div>
          </div>
          <div className="campo"><label>Nova senha</label><input name="senha" type="password" minLength={6} required autoComplete="new-password" /></div>
          <div className="campo"><label>Repita a nova senha</label><input name="senha2" type="password" minLength={6} required autoComplete="new-password" /></div>
          <button className="btn primario bloco">Redefinir senha e ver meu usuário</button>
        </form>
        <p style={{ textAlign: "center", marginTop: 12 }}><a href="/login">Voltar ao login</a></p>
      </div>
    </main>
  );
}
