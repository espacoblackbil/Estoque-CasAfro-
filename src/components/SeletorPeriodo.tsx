"use client";
import { useState } from "react";

/** Período do relatório: mês completo OU intervalo — só os campos da opção escolhida aparecem e são enviados. */
export function SeletorPeriodo(props: { mes: string; de: string; ate: string }) {
  const [modo, setModo] = useState<"mes" | "intervalo">("mes");
  return (
    <div className="linha-campos">
      <div className="campo"><label>Período</label>
        {/* o valor enviado vem do estado (o React pode reiniciar o <select> após enviar outro formulário) */}
        <input type="hidden" name="modo" value={modo} />
        <select aria-label="Período" value={modo} onChange={(e) => setModo(e.target.value as "mes" | "intervalo")}>
          <option value="mes">Mês completo</option>
          <option value="intervalo">Intervalo de datas</option>
        </select>
      </div>
      {modo === "mes" ? (
        <div className="campo"><label>Mês</label><input type="month" name="mes" defaultValue={props.mes} required /></div>
      ) : (
        <>
          <div className="campo"><label>De</label><input type="date" name="de" defaultValue={props.de} required /></div>
          <div className="campo"><label>Até</label><input type="date" name="ate" defaultValue={props.ate} required /></div>
        </>
      )}
    </div>
  );
}
