import { supabase } from "@/integrations/supabase/client";
import {
  ADDENDUM_COMMON_VARIABLES,
  ADDENDUM_SCHEDULE_VARIABLES,
  CONTRACT_TEMPLATE_VARIABLE_GROUPS,
  stripHtmlToText,
  type ContractVariableGroup,
} from "@/lib/contractTemplates";

export type AddendumTemplateKind = "reajuste" | "turnos_salas";

export interface AddendumTemplate { title: string; body_html: string }

export type AddendumTemplates = Record<AddendumTemplateKind, AddendumTemplate>;

export const ADDENDUM_TEMPLATE_INFO: Record<AddendumTemplateKind, { name: string; description: string }> = {
  turnos_salas: {
    name: "Aditivo de horários",
    description: "Usado quando o aditivo muda horários ou salas, com ou sem valor novo.",
  },
  reajuste: {
    name: "Aditivo de reajuste",
    description: "Usado quando o aditivo muda só o valor mensal.",
  },
};

const SETTINGS_KEY = "addendum_templates";

const TITLE = "{{ADITIVO_NUMERO}}º TERMO ADITIVO AO CONTRATO DE SUBLOCAÇÃO DE IMÓVEL";

const PARTIES_HTML = `<p style="text-align:center"><strong>IDENTIFICAÇÃO DAS PARTES</strong></p>
<p><strong>SUBLOCATÁRIO:</strong> {{LOCATARIO_NOME}}, CPF nº {{LOCATARIO_CPF}}, residente e domiciliado em {{LOCATARIO_ENDERECO}}.</p>
<p><strong>SUBLOCADOR:</strong> {{LOCADOR_NOME}}, CNPJ nº {{LOCADOR_CNPJ}}, com endereço em {{LOCADOR_ENDERECO}}.</p>`;

const CLOSING_HTML = `<p>Permanecem inalteradas e em pleno vigor todas as demais cláusulas e condições do contrato original que não tenham sido expressamente modificadas por este aditivo.</p>
<p>E, por estarem de acordo, as partes assinam o presente aditivo em duas vias de igual teor.</p>
<p>{{BLOCO_ASSINATURAS}}</p>`;

/**
 * Texto original de cada aditivo, usado até o gestor salvar o seu em Preferências
 * e pelo botão de restaurar. É um ponto de partida: revise com o jurídico.
 */
export const DEFAULT_ADDENDUM_TEMPLATES: AddendumTemplates = {
  turnos_salas: {
    title: TITLE,
    body_html: `${PARTIES_HTML}
<p>As partes acima identificadas, de comum acordo, resolvem aditar o Contrato de Sublocação firmado com início em {{DATA_INICIO}} e vigência até {{DATA_TERMINO}}, mediante as cláusulas a seguir:</p>
<p><strong>CLÁUSULA 1ª – DOS HORÁRIOS</strong></p>
<p>A partir de {{ADITIVO_DATA_VIGENCIA}}, os horários e salas objeto do contrato passam a vigorar nos seguintes termos:</p>
<p>{{ADITIVO_HORARIOS_RESUMO}}</p>
<p><strong>CLÁUSULA 2ª – DO VALOR</strong></p>
<p>{{ADITIVO_TEXTO_VALOR}}</p>
<p><strong>CLÁUSULA 3ª – DAS DEMAIS CLÁUSULAS</strong></p>
${CLOSING_HTML}`,
  },
  reajuste: {
    title: TITLE,
    body_html: `${PARTIES_HTML}
<p>As partes acima identificadas, de comum acordo, resolvem aditar o Contrato de Sublocação firmado com início em {{DATA_INICIO}} e vigência até {{DATA_TERMINO}}, relativo a {{SALA_RESUMO}}, mediante as cláusulas a seguir:</p>
<p><strong>CLÁUSULA 1ª – DO REAJUSTE</strong></p>
<p>O valor mensal da sublocação, atualmente de {{ADITIVO_VALOR_ANTERIOR}}, passa a ser de {{ADITIVO_VALOR_NOVO}}{{ADITIVO_VARIACAO}}, a partir de {{ADITIVO_VIGENCIA}}, mantido o vencimento no dia {{DIA_VENCIMENTO}} de cada mês.</p>
<p><strong>CLÁUSULA 2ª – DAS DEMAIS CLÁUSULAS</strong></p>
${CLOSING_HTML}`,
  },
};

/** Frase de {{ADITIVO_TEXTO_VALOR}}, ainda com as variáveis. */
export function addendumValueText(valueChanged: boolean): string {
  return valueChanged
    ? "Em razão da alteração ora pactuada, o valor mensal da sublocação, atualmente de {{ADITIVO_VALOR_ANTERIOR}}, passa a ser de {{ADITIVO_VALOR_NOVO}}{{ADITIVO_VARIACAO}}, a partir de {{ADITIVO_VIGENCIA}}, mantido o vencimento no dia {{DIA_VENCIMENTO}} de cada mês."
    : "O valor mensal da sublocação permanece em {{ADITIVO_VALOR_NOVO}}, com vencimento no dia {{DIA_VENCIMENTO}} de cada mês.";
}

export interface AddendumScheduleLines {
  kept: string[];
  changed: string[];
  removed: string[];
  included: string[];
}

const SCHEDULE_GROUPS: Array<{ id: keyof AddendumScheduleLines; label: string; key: string }> = [
  { id: "kept", label: "Horários mantidos:", key: "ADITIVO_HORARIOS_MANTIDOS" },
  { id: "changed", label: "Horários alterados:", key: "ADITIVO_HORARIOS_ALTERADOS" },
  { id: "removed", label: "Horários excluídos do contrato:", key: "ADITIVO_HORARIOS_REMOVIDOS" },
  { id: "included", label: "Horários incluídos:", key: "ADITIVO_HORARIOS" },
];

/** Resumo dos horários em texto corrido, para quando a variável está no meio de uma frase. */
export function scheduleSummaryText(lines: AddendumScheduleLines): string {
  return SCHEDULE_GROUPS.filter((g) => lines[g.id].length)
    .map((g) => [g.label, ...lines[g.id]].join("\n"))
    .join("\n");
}

/**
 * Troca o parágrafo {{ADITIVO_HORARIOS_RESUMO}} por um subtítulo em negrito e a lista
 * de cada grupo que tiver horários, mantendo o alinhamento do parágrafo.
 */
export function expandScheduleSummary(html: string, lines: AddendumScheduleLines): string {
  const paragraph =
    /<p\b([^>]*)>\s*(?:<(?!\/?p\b)[^>]+>\s*)*\{\{\s*ADITIVO_HORARIOS_RESUMO\s*\}\}\s*(?:<(?!\/?p\b)[^>]+>\s*)*<\/p>/g;
  return html.replace(paragraph, (_match, attrs: string) =>
    SCHEDULE_GROUPS.filter((g) => lines[g.id].length)
      .map((g) => `<p${attrs}><strong>${g.label}</strong></p>\n<p${attrs}>{{${g.key}}}</p>`)
      .join("\n"),
  );
}

export function addendumVariableGroups(kind: AddendumTemplateKind): ContractVariableGroup[] {
  return [
    ...(kind === "turnos_salas" ? [ADDENDUM_SCHEDULE_VARIABLES] : []),
    ADDENDUM_COMMON_VARIABLES,
    ...CONTRACT_TEMPLATE_VARIABLE_GROUPS,
  ];
}

/** Problemas que deixariam o aditivo incompleto. Lista vazia = pode salvar. */
export function addendumTemplateProblems(kind: AddendumTemplateKind, t: AddendumTemplate): string[] {
  const problems: string[] = [];
  if (!t.title.trim()) problems.push("Informe o título.");
  const body = stripHtmlToText(t.body_html);
  const keysIn = (text: string) => [...text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1]);
  const used = new Set(keysIn(body));
  const known = new Set(addendumVariableGroups(kind).flatMap((g) => g.items.map((v) => v.key)));
  const unknown = [...new Set([...keysIn(t.title), ...used])].filter((k) => !known.has(k));
  if (unknown.length) problems.push(`Variáveis que não existem neste modelo: ${unknown.map((k) => `{{${k}}}`).join(", ")}.`);

  const need = (what: string, ...options: string[][]) => {
    if (!options.some((keys) => keys.every((k) => used.has(k)))) {
      problems.push(`Falta incluir ${what}: ${options[0].map((k) => `{{${k}}}`).join(" e ")}.`);
    }
  };
  if (kind === "turnos_salas") {
    need("a data de início", ["ADITIVO_DATA_VIGENCIA"]);
    need("os horários", ["ADITIVO_HORARIOS_RESUMO"], SCHEDULE_GROUPS.map((g) => g.key));
    need("o valor", ["ADITIVO_TEXTO_VALOR"], ["ADITIVO_VALOR_NOVO", "ADITIVO_VIGENCIA"]);
  } else {
    need("o valor novo", ["ADITIVO_VALOR_NOVO"]);
    need("o mês de vigência", ["ADITIVO_VIGENCIA"]);
  }
  need("o bloco de assinaturas", ["BLOCO_ASSINATURAS"], ["ASSINATURA_LOCADOR", "ASSINATURA_LOCATARIO"]);
  return problems;
}

function pick(raw: unknown, fallback: AddendumTemplate): AddendumTemplate {
  const t = (raw && typeof raw === "object" ? raw : {}) as Partial<AddendumTemplate>;
  return typeof t.title === "string" && typeof t.body_html === "string" && t.body_html.trim()
    ? { title: t.title, body_html: t.body_html }
    : fallback;
}

/** Só o que o gestor salvou, sem completar com o texto original. */
async function readSaved(): Promise<Partial<Record<AddendumTemplateKind, unknown>>> {
  const { data, error } = await supabase.from("settings").select("value").eq("key", SETTINGS_KEY).maybeSingle();
  // sem isto, uma falha de leitura geraria o documento com o texto padrão, sem ninguém notar
  if (error) throw new Error(`Não foi possível carregar os modelos de aditivo: ${error.message}`);
  return (data?.value as Partial<Record<AddendumTemplateKind, unknown>> | null) ?? {};
}

export async function loadAddendumTemplates(): Promise<AddendumTemplates> {
  const saved = await readSaved();
  return {
    turnos_salas: pick(saved.turnos_salas, DEFAULT_ADDENDUM_TEMPLATES.turnos_salas),
    reajuste: pick(saved.reajuste, DEFAULT_ADDENDUM_TEMPLATES.reajuste),
  };
}

export async function saveAddendumTemplate(kind: AddendumTemplateKind, template: AddendumTemplate): Promise<void> {
  const saved = await readSaved();
  const { data: { user } } = await supabase.auth.getUser();
  const { error } = await supabase.from("settings").upsert({
    key: SETTINGS_KEY,
    value: { ...saved, [kind]: { title: template.title.trim(), body_html: template.body_html } } as never,
    updated_by: user?.id ?? null,
    updated_at: new Date().toISOString(),
  }, { onConflict: "key" });
  if (error) throw error;
}
