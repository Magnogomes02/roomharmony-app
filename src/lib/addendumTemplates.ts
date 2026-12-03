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
