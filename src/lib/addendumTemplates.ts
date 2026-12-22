export type AddendumTemplateKind = "reajuste" | "turnos_salas";

const PARTIES_HTML = `<p style="text-align:center"><strong>IDENTIFICAÇÃO DAS PARTES</strong></p>
<p><strong>SUBLOCATÁRIO:</strong> {{LOCATARIO_NOME}}, CPF nº {{LOCATARIO_CPF}}, residente e domiciliado em {{LOCATARIO_ENDERECO}}.</p>
<p><strong>SUBLOCADOR:</strong> {{LOCADOR_NOME}}, CNPJ nº {{LOCADOR_CNPJ}}, com endereço em {{LOCADOR_ENDERECO}}.</p>`;

const AMENDMENT_TITLE = "{{ADITIVO_NUMERO}}º TERMO ADITIVO AO CONTRATO DE SUBLOCAÇÃO DE IMÓVEL";

/**
 * Aditivo de horários/salas: inclusão, alteração e remoção. Com `withValue`, acrescenta
 * a cláusula do novo valor mensal. Mesmo aviso do modelo de reajuste: revise com o jurídico.
 */
export function getScheduleAddendumTemplate(
  withValue: boolean,
  has: { included: boolean; changed: boolean; removed: boolean } = { included: true, changed: false, removed: false },
): { title: string; body_html: string } {
  const onlyInclusion = has.included && !has.changed && !has.removed;
  const scheduleClause = onlyInclusion
    ? `<p><strong>CLÁUSULA 1ª – DA INCLUSÃO DE HORÁRIOS</strong></p>
<p>Ficam incluídos no objeto do contrato, a partir de {{ADITIVO_DATA_VIGENCIA}}, os seguintes horários e salas:</p>
<p>{{ADITIVO_HORARIOS}}</p>`
    : [
      `<p><strong>CLÁUSULA 1ª – DA ALTERAÇÃO DE HORÁRIOS</strong></p>
<p>A partir de {{ADITIVO_DATA_VIGENCIA}}, os horários e salas objeto do contrato ficam modificados nos seguintes termos:</p>`,
      has.changed ? `<p><strong>Horários alterados:</strong></p>\n<p>{{ADITIVO_HORARIOS_ALTERADOS}}</p>` : "",
      has.removed ? `<p><strong>Horários excluídos do contrato:</strong></p>\n<p>{{ADITIVO_HORARIOS_REMOVIDOS}}</p>` : "",
      has.included ? `<p><strong>Horários incluídos:</strong></p>\n<p>{{ADITIVO_HORARIOS}}</p>` : "",
    ].filter(Boolean).join("\n");
  const valueClause = withValue
    ? `<p><strong>CLÁUSULA 2ª – DO VALOR</strong></p>
<p>Em razão da ${onlyInclusion ? "inclusão" : "alteração"} ora pactuada, o valor mensal da sublocação, atualmente de {{ADITIVO_VALOR_ANTERIOR}}, passa a ser de {{ADITIVO_VALOR_NOVO}}{{ADITIVO_VARIACAO}}, a partir de {{ADITIVO_VIGENCIA}}, mantido o vencimento no dia {{DIA_VENCIMENTO}} de cada mês.</p>
`
    : "";
  const restNumber = withValue ? "3ª" : "2ª";
  const body_html = `${PARTIES_HTML}
<p>As partes acima identificadas, de comum acordo, resolvem aditar o Contrato de Sublocação firmado com início em {{DATA_INICIO}} e vigência até {{DATA_TERMINO}}, mediante as cláusulas a seguir:</p>
${scheduleClause}
${valueClause}<p><strong>CLÁUSULA ${restNumber} – DAS DEMAIS CLÁUSULAS</strong></p>
<p>Permanecem inalteradas e em pleno vigor todas as demais cláusulas e condições do contrato original que não tenham sido expressamente modificadas por este aditivo.</p>
<p>E, por estarem de acordo, as partes assinam o presente aditivo em duas vias de igual teor.</p>
<p>{{BLOCO_ASSINATURAS}}</p>`;
  return { title: AMENDMENT_TITLE, body_html };
}

/**
 * Modelo padrão do aditivo de reajuste de mensalidade.
 *
 * Variáveis do contrato (LOCATARIO_*, LOCADOR_*, DATA_*, SALA_RESUMO,
 * DIA_VENCIMENTO, BLOCO_ASSINATURAS) são as mesmas do contrato. As variáveis
 * ADITIVO_* são preenchidas por `generateAddendumPdf`.
 *
 * Este texto é um ponto de partida: revise as cláusulas com o seu jurídico antes
 * de usar com profissionais. Ainda não há editor próprio do modelo de aditivo.
 */
export function getInitialAddendumTemplate(): { title: string; body_html: string } {
  const body_html = `<p style="text-align:center"><strong>IDENTIFICAÇÃO DAS PARTES</strong></p>
<p><strong>SUBLOCATÁRIO:</strong> {{LOCATARIO_NOME}}, CPF nº {{LOCATARIO_CPF}}, residente e domiciliado em {{LOCATARIO_ENDERECO}}.</p>
<p><strong>SUBLOCADOR:</strong> {{LOCADOR_NOME}}, CNPJ nº {{LOCADOR_CNPJ}}, com endereço em {{LOCADOR_ENDERECO}}.</p>
<p>As partes acima identificadas, de comum acordo, resolvem aditar o Contrato de Sublocação firmado com início em {{DATA_INICIO}} e vigência até {{DATA_TERMINO}}, relativo a {{SALA_RESUMO}}, mediante as cláusulas a seguir:</p>
<p><strong>CLÁUSULA 1ª – DO REAJUSTE</strong></p>
<p>O valor mensal da sublocação, atualmente de {{ADITIVO_VALOR_ANTERIOR}}, passa a ser de {{ADITIVO_VALOR_NOVO}}{{ADITIVO_VARIACAO}}, a partir de {{ADITIVO_VIGENCIA}}, mantido o vencimento no dia {{DIA_VENCIMENTO}} de cada mês.</p>
<p><strong>CLÁUSULA 2ª – DAS DEMAIS CLÁUSULAS</strong></p>
<p>Permanecem inalteradas e em pleno vigor todas as demais cláusulas e condições do contrato original que não tenham sido expressamente modificadas por este aditivo.</p>
<p>E, por estarem de acordo, as partes assinam o presente aditivo em duas vias de igual teor.</p>
<p>{{BLOCO_ASSINATURAS}}</p>`;
  return { title: "{{ADITIVO_NUMERO}}º TERMO ADITIVO AO CONTRATO DE SUBLOCAÇÃO DE IMÓVEL", body_html };
}
