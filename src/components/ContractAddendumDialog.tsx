import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, FileDown, PenLine, Plus, RefreshCw, Trash2, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import type { Json, Tables } from "@/integrations/supabase/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { useConfirm } from "@/components/ConfirmDialog";
import { SignatureRequestDialog, type SignatureTarget } from "@/components/SignatureRequestDialog";
import {
  buildAddendumSnapshot, generateAddendumPdf, type AddendumPdfData, type ContractPdfData,
} from "@/lib/contractPdf";
import { downloadFromUrl, downloadSignedDocument, requestCompanySignature, saveBlob } from "@/lib/companyDocument";
import {
  commitGenerationPlan, planContractBookings, syncContractPrebookings, WEEKDAY_LABELS,
  type GenerationPlan, type ScheduleRow,
} from "@/lib/contractBookings";
import { computeRowConflicts, loadBusySlots, type BusySlot } from "@/lib/scheduleConflicts";
import { SHIFT_LABELS, type ShiftDefaults, type ShiftKey } from "@/lib/shifts";
import { formatDateOnlyBR, parseDateOnlyLocal, toDateOnlyString } from "@/lib/dateOnly";

type Addendum = Tables<"contract_addenda">;
type AddendumKind = "reajuste" | "turnos_salas";
type DialogTab = AddendumKind | "historico";

export interface AddendumContract {
  id: string;
  professional_id: string;
  professional_name: string;
  monthly_value: number;
  start_date: string;
  end_date: string | null;
}

interface RoomOption { id: string; name: string; active: boolean }

interface ChangedRow { room_id: string; weekday: number; start_time: string; end_time: string }

interface NewRow {
  key: string;
  weekday: number;
  room_id: string;
  start_time: string;
  end_time: string;
  shift: ShiftKey | "custom";
}

interface Props {
  /** Contrato que recebe o aditivo; null mantém o diálogo fechado. */
  contract: AddendumContract | null;
  /** Telefone do profissional, para o botão de WhatsApp da assinatura. */
  professionalPhone?: string | null;
  /** Mês de vigência sugerido para o reajuste (YYYY-MM-01), por exemplo o primeiro mês da renovação. */
  initialMonth?: string | null;
  /** Horários que o contrato já tem (para detectar sobreposição com os novos). */
  existingSchedules: ScheduleRow[];
  rooms: RoomOption[];
  shiftDefaults: ShiftDefaults;
  /** Dados do contrato para montar o PDF do aditivo. */
  buildPdfData: () => ContractPdfData | null;
  onOpenChange: (open: boolean) => void;
  /** Chamado depois de criar ou cancelar um aditivo, para a lista recarregar. */
  onChanged: () => void;
}

function brl(v: number) {
  return Number(v || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function parseNum(v: string): number {
  return Number(v.trim().replace(",", "."));
}

function monthLabel(firstOfMonth: string): string {
  const [y, m] = firstOfMonth.split("-").map(Number);
  const s = new Date(y, (m || 1) - 1, 1).toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function firstOfMonthString(date: Date): string {
  return toDateOnlyString(new Date(date.getFullYear(), date.getMonth(), 1));
}

/** Do mês atual até o primeiro mês da renovação (ou 12 meses, sem data fim). */
function monthOptions(endDate: string | null): string[] {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth(), 1);
  let last: Date;
  if (endDate) {
    const end = parseDateOnlyLocal(endDate);
    last = new Date(end.getFullYear(), end.getMonth() + 1, 1);
  } else {
    last = new Date(first.getFullYear(), first.getMonth() + 12, 1);
  }
  const out: string[] = [];
  for (let d = first; d <= last && out.length < 36; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
    out.push(firstOfMonthString(d));
  }
  return out;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function formatDay(d: Date): string {
  return d.toLocaleDateString("pt-BR");
}

function formatClock(d: Date): string {
  return d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

/** Semana começando na segunda-feira (0 = domingo vai para o fim). */
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err && "message" in err) return String((err as { message: unknown }).message);
  return String(err);
}

function asChangedRows(v: Json | null): ChangedRow[] {
  return Array.isArray(v) ? (v as unknown as ChangedRow[]) : [];
}

const hhmm = (t: string) => t.slice(0, 5);

export function ContractAddendumDialog({
  contract, professionalPhone, initialMonth, existingSchedules, rooms, shiftDefaults, buildPdfData, onOpenChange, onChanged,
}: Props) {
  const { confirm, prompt } = useConfirm();
  const [tab, setTab] = useState<DialogTab>("reajuste");
  const [addenda, setAddenda] = useState<Addendum[]>([]);
  const [loading, setLoading] = useState(false);
  const [month, setMonth] = useState("");
  const [percent, setPercent] = useState("");
  const [value, setValue] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sigAddendum, setSigAddendum] = useState<Addendum | null>(null);

  // inclusão de horários
  const [effDate, setEffDate] = useState("");
  const [rows, setRows] = useState<NewRow[]>([]);
  const [busySlots, setBusySlots] = useState<BusySlot[]>([]);
  const [plan, setPlan] = useState<GenerationPlan | null>(null);
  const [planLoading, setPlanLoading] = useState(false);

  const open = !!contract;
  const current = contract ? Number(contract.monthly_value) : 0;
  const months = useMemo(() => monthOptions(contract?.end_date ?? null), [contract?.end_date]);
  const roomMap = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);
  const activeRooms = useMemo(() => rooms.filter((r) => r.active), [rooms]);
  const todayStr = toDateOnlyString(new Date());
  const pending = addenda.find((a) => a.kind === "reajuste" && a.status !== "cancelado" && !a.applied_to_contract) ?? null;
  const anyPendingValue = addenda.some((a) => a.status !== "cancelado" && !a.applied_to_contract);

  const loadAddenda = useCallback(async (contractId: string) => {
    setLoading(true);
    const { data, error } = await supabase
      .from("contract_addenda")
      .select("*")
      .eq("contract_id", contractId)
      .order("addendum_number", { ascending: false });
    if (error) toast.error("Erro ao carregar aditivos", { description: error.message });
    setAddenda((data as Addendum[]) ?? []);
    setLoading(false);
  }, []);

  function newRow(): NewRow {
    const range = shiftDefaults.manha;
    return {
      key: crypto.randomUUID(),
      weekday: 1,
      room_id: activeRooms[0]?.id ?? "",
      start_time: range.start,
      end_time: range.end,
      shift: "manha",
    };
  }

  useEffect(() => {
    if (!contract) return;
    setTab("reajuste");
    setPercent("");
    setValue("");
    setNotes("");
    setAddenda([]);
    setPlan(null);
    setRows([]);
    setEffDate(todayStr);
    const options = monthOptions(contract.end_date);
    const wanted = initialMonth && options.includes(initialMonth) ? initialMonth : options[0] ?? "";
    setMonth(wanted);
    void loadAddenda(contract.id);
    // reinicia somente quando o contrato (ou o mês sugerido) muda
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contract?.id, initialMonth]);

  // Ao abrir "turnos e salas": a lista começa vazia (o gestor adiciona de propósito) e as ocupações são carregadas para detectar conflitos.
  useEffect(() => {
    if (!contract || tab !== "turnos_salas") return;
    let cancelled = false;
    loadBusySlots({ excludeContractId: contract.id })
      .then((b) => { if (!cancelled) setBusySlots(b); })
      .catch(() => { if (!cancelled) setBusySlots([]); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, contract?.id]);

  function onPercentChange(v: string) {
    setPercent(v);
    const n = parseNum(v);
    if (v.trim() === "" || Number.isNaN(n)) { setValue(""); return; }
    setValue((current * (1 + n / 100)).toFixed(2));
  }

  function onValueChange(v: string) {
    setValue(v);
    const n = parseNum(v);
    if (v.trim() === "" || Number.isNaN(n) || current <= 0) { setPercent(""); return; }
    setPercent(((n / current - 1) * 100).toFixed(2));
  }

  const newValue = parseNum(value);
  const validValue = value.trim() !== "" && Number.isFinite(newValue) && newValue > 0;
  const diff = validValue ? newValue - current : 0;
  const valueChanged = validValue && Math.abs(diff) >= 0.005;
  const pctShown = validValue && current > 0 ? (newValue / current - 1) * 100 : null;

  // ---------- inclusão de horários: validação e conflitos ----------
  const existing = useMemo<ScheduleRow[]>(
    () => existingSchedules.map((s) => ({ ...s, start_time: hhmm(s.start_time), end_time: hhmm(s.end_time) })),
    [existingSchedules],
  );
  const asScheduleRows = useMemo<ScheduleRow[]>(
    () => rows.map((r) => ({ weekday: r.weekday, room_id: r.room_id, start_time: r.start_time, end_time: r.end_time, valid_from: effDate })),
    [rows, effDate],
  );
  const rowConflicts = useMemo(() => {
    const all = [...existing, ...asScheduleRows];
    return asScheduleRows.map((row, i) => computeRowConflicts(row, existing.length + i, all, busySlots));
  }, [existing, asScheduleRows, busySlots]);
  const hasInternalConflict = rowConflicts.some((list) => list.some((c) => c.kind === "interno"));
  const rowsComplete = rows.length > 0 && rows.every((r) => r.room_id && r.start_time && r.end_time && r.end_time > r.start_time);
  const dateValid = !!effDate && effDate >= todayStr && (!contract?.end_date || effDate <= contract.end_date);
  const scheduleReady = rowsComplete && dateValid && !hasInternalConflict;
  const rowsKey = JSON.stringify(asScheduleRows);
  const valueInvalid = value.trim() !== "" && !validValue;

  // Resumo da prévia: período, ritmo semanal e primeiras datas (tudo derivado de plan.toCreate).
  const planSummary = useMemo(() => {
    if (!plan || plan.toCreate.length === 0) return null;
    const items = plan.toCreate
      .map((b) => ({ ...b, start: new Date(b.start_at), end: new Date(b.end_at) }))
      .sort((a, b) => a.start.getTime() - b.start.getTime());
    const conflictKeys = new Set(plan.conflicts.map((c) => `${c.schedule.room_id}|${c.start.toISOString()}`));
    const slots = new Set(items.map((b) => `${b.weekday}|${b.room_id}|${formatClock(b.start)}`));
    const weekdays = WEEKDAY_ORDER.filter((w) => items.some((b) => b.weekday === w));
    return {
      items,
      conflictKeys,
      first: items[0].start,
      last: items[items.length - 1].start,
      perWeek: slots.size,
      weekdays,
    };
  }, [plan]);

  /** Impacto no valor mensal, em uma frase, para a prévia e para a confirmação. */
  const effectiveMonthText = dateValid ? monthLabel(`${effDate.slice(0, 7)}-01`).toLowerCase() : "";
  const valueChangeText = valueChanged
    ? `${brl(current)} → ${brl(newValue)} (${diff > 0 ? "+" : "−"}${brl(Math.abs(diff))} por mês${
      pctShown != null ? `, ${diff > 0 ? "+" : "−"}${Math.abs(pctShown).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%` : ""
    }), a partir de ${effectiveMonthText}`
    : "";

  const dateError: string | null = !effDate
    ? "Escolha a data de vigência."
    : dateValid
      ? null
      : contract?.end_date
        ? `A data de vigência deve estar entre hoje e ${formatDateOnlyBR(contract.end_date)}.`
        : "A data de vigência não pode ser anterior a hoje.";

  // Motivo pelo qual o botão de criar está desabilitado (mostrado ao lado dele).
  const disabledReason: string | null =
    rows.length === 0 ? "Adicione ao menos um horário."
    : !rowsComplete ? "Complete sala, turno e horário (o fim depois do início) em todas as linhas."
    : dateError ? dateError
    : hasInternalConflict ? "Há horários sobrepostos neste contrato. Ajuste-os para continuar."
    : valueInvalid ? "Corrija o novo valor mensal."
    : planLoading ? "Calculando as reservas…"
    : null;

  // Prévia das reservas (e dos conflitos) antes de criar o aditivo.
  useEffect(() => {
    if (!contract || tab !== "turnos_salas" || !scheduleReady) { setPlan(null); return; }
    let cancelled = false;
    setPlanLoading(true);
    const t = setTimeout(async () => {
      try {
        const p = await planContractBookings({
          contract_id: contract.id,
          professional_id: contract.professional_id,
          start_date: effDate,
          end_date: contract.end_date,
          schedules: asScheduleRows,
        });
        if (!cancelled) setPlan(p);
      } catch {
        if (!cancelled) setPlan(null);
      } finally {
        if (!cancelled) setPlanLoading(false);
      }
    }, 400);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, contract?.id, effDate, scheduleReady, rowsKey]);

  function updateRow(key: string, patch: Partial<NewRow>) {
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  function changeShift(key: string, shift: ShiftKey | "custom") {
    if (shift === "custom") { updateRow(key, { shift }); return; }
    const range = shiftDefaults[shift];
    updateRow(key, { shift, start_time: range.start, end_time: range.end });
  }

  function lineOf(r: ChangedRow) {
    const room = roomMap.get(r.room_id)?.name ?? "Sala";
    return `${WEEKDAY_LABELS[r.weekday]} - ${hhmm(r.start_time)} às ${hhmm(r.end_time)} - ${room}`;
  }

  /** Dados do aditivo para o PDF e para o documento enviado à assinatura. */
  function addendumPdfInput(a: Addendum): AddendumPdfData {
    const pdfData = buildPdfData();
    if (!pdfData) throw new Error("Dados incompletos do contrato para gerar o PDF.");
    const isSchedule = a.kind === "turnos_salas";
    return {
      contract: pdfData,
      addendum: {
        number: a.addendum_number,
        effective_month: a.effective_month,
        previous_value: Number(a.previous_value),
        new_value: Number(a.new_value),
        percent: a.percent == null ? null : Number(a.percent),
        kind: isSchedule ? "turnos_salas" : "reajuste",
        effective_date: a.effective_date,
        schedule_lines: isSchedule ? asChangedRows(a.schedule_changes).map(lineOf) : undefined,
      },
    };
  }

  /**
   * PDF do aditivo, assinado com o certificado da empresa quando há um. Se a
   * assinatura falhar, "ask" pergunta antes de gerar sem ela (devolve `null` se o
   * gestor desistir) e "warn" gera sem ela e avisa.
   */
  async function produceAddendumPdf(
    a: Addendum, onFailure: "ask" | "warn",
  ): Promise<{ blob: Blob; fileName: string; signed: boolean } | null> {
    if (!contract) throw new Error("Contrato não carregado.");
    const input = addendumPdfInput(a);
    const result = await requestCompanySignature(contract.id, a.id, await buildAddendumSnapshot(input));
    if (result.kind === "signed") return { blob: result.blob, fileName: result.fileName, signed: true };
    if (result.kind === "failed") {
      if (onFailure === "ask") {
        const ok = await confirm({
          title: "Não foi possível assinar o aditivo",
          description: `${result.message} Deseja gerar o PDF sem assinatura?`,
          confirmLabel: "Gerar sem assinatura",
        });
        if (!ok) return null;
      } else {
        toast.warning("PDF do aditivo sem a assinatura digital", {
          description: `${result.message} Depois de corrigir, use "Gerar o PDF novamente" no histórico.`,
          duration: 15_000,
        });
      }
    }
    return { ...(await generateAddendumPdf(input)), signed: false };
  }

  /** Gera o PDF do aditivo, anexa ao contrato (se ainda não houver) e devolve o arquivo. */
  async function buildAndAttach(a: Addendum, onFailure: "ask" | "warn") {
    if (!contract) throw new Error("Contrato não carregado.");
    const file = await produceAddendumPdf(a, onFailure);
    if (!file) return null;
    const { blob, fileName } = file;

    if (!a.attachment_id) {
      const { data: { user } } = await supabase.auth.getUser();
      const path = `${contract.professional_id}/${Date.now()}-${fileName}`;
      const up = await supabase.storage
        .from("contract-attachments")
        .upload(path, blob, { contentType: "application/pdf" });
      if (up.error) throw up.error;
      const ins = await supabase
        .from("contract_attachments")
        .insert({
          professional_id: contract.professional_id,
          contract_id: contract.id,
          file_name: fileName,
          file_path: path,
          mime_type: "application/pdf",
          size_bytes: blob.size,
          uploaded_by: user?.id ?? null,
          kind: "aditivo",
        })
        .select("id")
        .single();
      if (ins.error) throw ins.error;
      const link = await supabase
        .from("contract_addenda")
        .update({ attachment_id: ins.data.id })
        .eq("id", a.id);
      if (link.error) throw link.error;
    }
    return file;
  }

  async function submitReajuste() {
    if (!contract) return;
    if (!month) { toast.error("Escolha o mês em que o novo valor passa a valer."); return; }
    if (!validValue) { toast.error("Informe o percentual ou o novo valor mensal."); return; }
    if (!valueChanged) { toast.error("O novo valor é igual ao valor atual."); return; }
    setSaving(true);
    try {
      const { data, error } = await supabase.rpc("create_contract_addendum", {
        _contract_id: contract.id,
        _effective_month: month,
        _new_value: Number(newValue.toFixed(2)),
        _notes: notes.trim() || undefined,
      });
      if (error) throw error;
      const res = data as {
        addendum_id: string; addendum_number: number; applied_now: boolean;
        receivables_updated: number; receivables_partial_kept: number; receivables_received_kept: number;
      };

      const { data: row } = await supabase
        .from("contract_addenda").select("*").eq("id", res.addendum_id).single();

      let pdfOk = true;
      if (row) {
        try {
          const file = await buildAndAttach(row as Addendum, "warn");
          if (file) saveBlob(file.blob, file.fileName);
        } catch (err) {
          pdfOk = false;
          toast.warning("Aditivo criado, mas o PDF não foi gerado", {
            description: `${errorMessage(err)} Use o botão de PDF no histórico para tentar de novo.`,
          });
        }
      }

      const kept = res.receivables_partial_kept + res.receivables_received_kept;
      toast.success(`${res.addendum_number}º aditivo criado`, {
        description: [
          `${res.receivables_updated} recebível(is) com o valor novo.`,
          kept > 0 ? `${kept} já com pagamento permanecem no valor anterior.` : null,
          res.applied_now
            ? "O valor do contrato já foi atualizado."
            : `O valor do contrato muda em ${monthLabel(month).toLowerCase()}.`,
          pdfOk ? "O PDF foi baixado e anexado ao contrato." : null,
        ].filter(Boolean).join(" "),
      });
      setPercent("");
      setValue("");
      setNotes("");
      await loadAddenda(contract.id);
      onChanged();
    } catch (err) {
      toast.error("Não foi possível criar o aditivo", { description: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  }

  /** Gera as reservas dos horários de um aditivo, com os conflitos registrados em Conflitos. */
  async function generateBookingsFor(a: Addendum): Promise<{ created: number; conflicts: number }> {
    if (!contract) throw new Error("Contrato não carregado.");
    const changed = asChangedRows(a.schedule_changes);
    const p = await planContractBookings({
      contract_id: contract.id,
      professional_id: contract.professional_id,
      start_date: a.effective_date ?? a.effective_month,
      end_date: contract.end_date,
      schedules: changed.map((r) => ({
        weekday: r.weekday, room_id: r.room_id,
        start_time: hhmm(r.start_time), end_time: hhmm(r.end_time),
        valid_from: a.effective_date,
      })),
    });
    const res = await commitGenerationPlan(p);
    const done = await supabase.from("contract_addenda").update({ bookings_pending: false }).eq("id", a.id);
    if (done.error) throw done.error;
    // a grade mudou: atualiza as pré-reservas do próximo período
    await syncContractPrebookings(contract.id);
    return { created: res.created, conflicts: res.conflictsRegistered };
  }

  async function submitSchedules() {
    if (!contract || saving) return;
    if (!scheduleReady) { toast.error("Revise a data de vigência e os horários."); return; }
    if (value.trim() !== "" && !validValue) { toast.error("O novo valor mensal é inválido."); return; }

    // Confirmação única e sempre exibida: o aditivo de horários não pode ser desfeito depois.
    const conflicting = plan?.conflicts.length ?? 0;
    const created = planSummary?.items.length ?? 0;
    const bookingsText = planSummary
      ? `${created === 1 ? "Será criada" : "Serão criadas"} ${plural(created, "reserva", "reservas")} entre ${formatDay(planSummary.first)} e ${formatDay(planSummary.last)}`
      : plan
        ? "Nenhuma reserva nova será criada"
        : `As reservas dos novos horários serão criadas a partir de ${formatDateOnlyBR(effDate)}`;
    const valueClause = valueChanged
      ? `o valor mensal passa de ${brl(current)} para ${brl(newValue)} a partir de ${effectiveMonthText}`
      : "o valor mensal não muda";
    const ok = await confirm({
      title: "Criar o aditivo?",
      description: (
        <>
          {bookingsText}, {valueClause} e o PDF será baixado e anexado ao contrato.{" "}
          <strong>Este aditivo não pode ser desfeito pelo sistema.</strong>
          {conflicting > 0 && (
            <>
              {" "}{plural(conflicting, "reserva vai coincidir", "reservas vão coincidir")} com outras reservas. Elas serão
              criadas como &quot;em conflito&quot; e registradas em Conflitos para você resolver.
            </>
          )}
        </>
      ),
      confirmLabel: "Criar aditivo",
      cancelLabel: "Voltar",
    });
    if (!ok) return;

    setSaving(true);
    try {
      const payload = rows.map((r) => ({
        room_id: r.room_id, weekday: r.weekday, start_time: r.start_time, end_time: r.end_time,
      })) as unknown as Json;
      const { data, error } = await supabase.rpc("create_contract_schedule_addendum", {
        _contract_id: contract.id,
        _effective_date: effDate,
        _rows: payload,
        _new_value: valueChanged ? Number(newValue.toFixed(2)) : undefined,
        _notes: notes.trim() || undefined,
      });
      if (error) throw error;
      const res = data as {
        addendum_id: string; addendum_number: number; schedules_added: number; applied_now: boolean;
        value_changed: boolean; receivables_updated: number;
        receivables_partial_kept: number; receivables_received_kept: number;
      };

      const { data: row } = await supabase
        .from("contract_addenda").select("*").eq("id", res.addendum_id).single();

      let bookingsText = "";
      let pendingBookings = false;
      if (row) {
        try {
          const g = await generateBookingsFor(row as Addendum);
          bookingsText = `${g.created} reserva(s) criadas no calendário${g.conflicts > 0 ? `, ${g.conflicts} conflito(s) registrados` : ""}.`;
        } catch (err) {
          pendingBookings = true;
          toast.warning("Aditivo criado, mas as reservas não foram geradas", {
            description: `${errorMessage(err)} Use "Gerar reservas" no histórico para tentar de novo.`,
          });
        }
        try {
          const file = await buildAndAttach(row as Addendum, "warn");
          if (file) saveBlob(file.blob, file.fileName);
        } catch (err) {
          toast.warning("Aditivo criado, mas o PDF não foi gerado", {
            description: `${errorMessage(err)} Use o botão de PDF no histórico para tentar de novo.`,
          });
        }
      }

      const kept = res.receivables_partial_kept + res.receivables_received_kept;
      toast.success(`${res.addendum_number}º aditivo criado`, {
        description: [
          `${res.schedules_added} horário(s) incluído(s) a partir de ${formatDateOnlyBR(effDate)}.`,
          bookingsText || (pendingBookings ? "Reservas pendentes." : null),
          res.value_changed ? `${res.receivables_updated} recebível(is) com o valor novo${kept > 0 ? `; ${kept} com pagamento ficaram no valor anterior` : ""}.` : null,
        ].filter(Boolean).join(" "),
      });
      setRows([]);
      setPercent("");
      setValue("");
      setNotes("");
      await loadAddenda(contract.id);
      onChanged();
      // leva o gestor ao histórico, onde o aditivo novo aparece com o PDF e a assinatura
      setTab("historico");
    } catch (err) {
      toast.error("Não foi possível criar o aditivo", { description: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  }

  async function retryBookings(a: Addendum) {
    setBusyId(a.id);
    try {
      const g = await generateBookingsFor(a);
      toast.success("Reservas geradas", {
        description: `${g.created} criadas${g.conflicts > 0 ? `, ${g.conflicts} conflito(s) registrados em Conflitos` : ""}.`,
      });
      if (contract) await loadAddenda(contract.id);
      onChanged();
    } catch (err) {
      toast.error("Erro ao gerar as reservas", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  }

  async function downloadAddendum(a: Addendum) {
    if (!contract) return;
    setBusyId(a.id);
    try {
      // assinado pelo link: vale o arquivo guardado, com as assinaturas
      if (a.status === "assinado" && (await downloadSignedDocument(contract.id, a.id))) return;
      if (a.attachment_id) {
        const att = await supabase
          .from("contract_attachments").select("file_path,file_name").eq("id", a.attachment_id).maybeSingle();
        if (att.data) {
          const signed = await supabase.storage
            .from("contract-attachments")
            .createSignedUrl(att.data.file_path, 60, { download: att.data.file_name });
          if (!signed.error && signed.data) {
            downloadFromUrl(signed.data.signedUrl, att.data.file_name);
            return;
          }
        }
      }
      const file = await buildAndAttach(a, "ask");
      if (!file) return;
      saveBlob(file.blob, file.fileName);
      await loadAddenda(contract.id);
    } catch (err) {
      toast.error("Erro ao gerar o PDF do aditivo", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  }

  /** Refaz o PDF anexado de um aditivo ainda não assinado (o anexo guardado não muda sozinho). */
  async function regenerateAddendum(a: Addendum) {
    if (!contract) return;
    setBusyId(a.id);
    try {
      let signed: boolean;
      if (!a.attachment_id) {
        const file = await buildAndAttach(a, "ask");
        if (!file) return;
        signed = file.signed;
        saveBlob(file.blob, file.fileName);
      } else {
        const old = await supabase
          .from("contract_attachments").select("file_path").eq("id", a.attachment_id).single();
        if (old.error) throw old.error;
        const file = await produceAddendumPdf(a, "ask");
        if (!file) return;
        signed = file.signed;
        const { blob, fileName } = file;
        const path = `${contract.professional_id}/${Date.now()}-${fileName}`;
        const up = await supabase.storage
          .from("contract-attachments")
          .upload(path, blob, { contentType: "application/pdf" });
        if (up.error) throw up.error;
        const upd = await supabase
          .from("contract_attachments")
          .update({ file_path: path, file_name: fileName, size_bytes: blob.size })
          .eq("id", a.attachment_id)
          .select("id")
          .single();
        if (upd.error) {
          await supabase.storage.from("contract-attachments").remove([path]);
          throw upd.error;
        }
        await supabase.storage.from("contract-attachments").remove([old.data.file_path]);
        saveBlob(blob, fileName);
      }
      toast.success(signed ? "PDF gerado novamente, assinado pela empresa" : "PDF gerado novamente", {
        description: "Se havia um link de assinatura pendente, gere um novo.",
      });
      await loadAddenda(contract.id);
    } catch (err) {
      toast.error("Erro ao gerar o PDF do aditivo", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  }

  async function cancelPending(a: Addendum) {
    if (!contract) return;
    const reason = await prompt({
      title: `Cancelar o ${a.addendum_number}º aditivo?`,
      description: `Os recebíveis que receberam ${brl(Number(a.new_value))} e ainda não têm pagamento voltam para ${brl(Number(a.previous_value))}.`,
      inputLabel: "Motivo (opcional)",
      required: false,
      confirmLabel: "Cancelar aditivo",
      cancelLabel: "Voltar",
      destructive: true,
    });
    if (reason === null) return;
    setBusyId(a.id);
    try {
      const { data, error } = await supabase.rpc("cancel_contract_addendum", {
        _addendum_id: a.id,
        _reason: reason.trim() || undefined,
      });
      if (error) throw error;
      const res = data as { receivables_restored: number };
      toast.success("Aditivo cancelado", {
        description: `${res.receivables_restored} recebível(is) voltaram ao valor anterior.`,
      });
      await loadAddenda(contract.id);
      onChanged();
    } catch (err) {
      toast.error("Não foi possível cancelar o aditivo", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  }

  const valueFields = (optional: boolean) => (
    <>
      <div className="space-y-2">
        <Label htmlFor="adt-percent">Percentual (%){optional ? " · opcional" : ""}</Label>
        <Input
          id="adt-percent" type="number" step="0.01" inputMode="decimal"
          value={percent} onChange={(e) => onPercentChange(e.target.value)}
          placeholder="0,00"
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="adt-value">Novo valor mensal (R$){optional ? " · opcional" : ""}</Label>
        <Input
          id="adt-value" type="number" step="0.01" min="0" inputMode="decimal"
          value={value} onChange={(e) => onValueChange(e.target.value)}
          placeholder="0,00"
        />
      </div>
    </>
  );

  const valueSummary = (
    <p className="text-xs text-muted-foreground" aria-live="polite">
      {valueChanged ? (
        <>
          {brl(current)} → <strong className="text-foreground">{brl(newValue)}</strong> ({diff > 0 ? "+" : "−"}
          {brl(Math.abs(diff))} por mês{pctShown != null ? `, ${diff > 0 ? "+" : "−"}${Math.abs(pctShown).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%` : ""}).
          Preencher um dos campos calcula o outro; o valor em reais é o que vale.
        </>
      ) : (
        "Preencha o percentual ou o novo valor: um calcula o outro."
      )}
    </p>
  );

  const sigTarget: SignatureTarget | null = sigAddendum && contract ? {
    contractId: contract.id,
    addendumId: sigAddendum.id,
    label: `o ${sigAddendum.addendum_number}º aditivo`,
    professionalName: contract.professional_name,
    professionalPhone: professionalPhone ?? null,
  } : null;

  const hasPendingBookings = addenda.some((a) => a.bookings_pending && a.status !== "cancelado");

  const addRowButton = (
    <Button
      type="button" size="sm"
      variant={rows.length === 0 ? "default" : "outline"}
      disabled={activeRooms.length === 0}
      onClick={() => setRows((list) => [...list, newRow()])}
    >
      <Plus className="mr-2 h-4 w-4" aria-hidden="true" /> Adicionar horário
    </Button>
  );

  return (
    <>
    <Dialog open={open} onOpenChange={(o) => { if (!o && !saving) onOpenChange(false); }}>
      <DialogContent className="flex h-[min(90dvh,46rem)] max-w-3xl flex-col gap-4 overflow-hidden">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 font-serif">
            <TrendingUp className="h-5 w-5 text-primary-ink" aria-hidden="true" /> Aditivo contratual
          </DialogTitle>
          <DialogDescription>
            {contract?.professional_name} · valor atual {brl(current)} · contrato
            {contract?.end_date ? ` até ${formatDateOnlyBR(contract.end_date)}` : " sem data fim"}
          </DialogDescription>
        </DialogHeader>

        <Tabs value={tab} onValueChange={(v) => setTab(v as DialogTab)} className="flex min-h-0 flex-1 flex-col gap-4">
          <TabsList className="grid h-auto w-full grid-cols-3 md:h-auto">
            <TabsTrigger value="reajuste" className="whitespace-normal text-center leading-tight">Reajuste de valor</TabsTrigger>
            <TabsTrigger value="turnos_salas" className="whitespace-normal text-center leading-tight">Incluir turnos ou salas</TabsTrigger>
            <TabsTrigger value="historico" className="gap-1.5 whitespace-normal text-center leading-tight">
              Histórico{!loading && addenda.length > 0 ? ` (${addenda.length})` : ""}
              {hasPendingBookings && (
                <>
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning-ink" aria-hidden="true" />
                  <span className="sr-only">Há reservas pendentes</span>
                </>
              )}
            </TabsTrigger>
          </TabsList>

          {/* o corpo rola por dentro: o cabeçalho, as abas e os botões ficam parados e o diálogo não muda de altura */}
          <div className="-mx-2 min-h-0 flex-1 overflow-y-auto px-2 pb-1">
            <TabsContent value="reajuste" className="mt-0">
              {pending ? (
                <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm">
                  <p className="font-medium">
                    Reajuste programado: {brl(Number(pending.new_value))} a partir de {monthLabel(pending.effective_month).toLowerCase()}.
                  </p>
                  <p className="text-muted-foreground">
                    Só pode haver um reajuste programado por vez. O valor do contrato troca sozinho no mês de vigência.
                    Para criar outro, cancele este antes.
                  </p>
                </div>
              ) : (
                <form id="adt-form-reajuste" className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submitReajuste(); }}>
                  <div className="grid gap-3 sm:grid-cols-3">
                    {valueFields(false)}
                    <div className="space-y-2">
                      <Label htmlFor="adt-month">Vale a partir de</Label>
                      <Select value={month} onValueChange={setMonth}>
                        <SelectTrigger id="adt-month" aria-describedby="adt-month-help"><SelectValue placeholder="Mês" /></SelectTrigger>
                        <SelectContent>
                          {months.map((m) => (
                            <SelectItem key={m} value={m}>{monthLabel(m)}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p id="adt-month-help" className="text-xs text-muted-foreground">Mês em que o novo valor passa a valer</p>
                    </div>
                  </div>

                  {valueSummary}

                  <div className="space-y-2">
                    <Label htmlFor="adt-notes">Observações internas (não vão no PDF)</Label>
                    <Textarea
                      id="adt-notes" rows={2} value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      placeholder="Ex.: reajuste anual combinado por WhatsApp"
                    />
                  </div>

                  <p className="text-xs text-muted-foreground">
                    Recebíveis do contrato sem nenhum pagamento, a partir do mês escolhido, passam ao valor novo.
                    Os que já têm pagamento parcial ou total ficam como estão. O PDF do aditivo é baixado
                    e anexado ao contrato para assinatura.
                  </p>
                </form>
              )}
            </TabsContent>

            <TabsContent value="turnos_salas" className="mt-0">
              <form id="adt-form-turnos" className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submitSchedules(); }}>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="adt-date">Vale a partir de</Label>
                    <Input
                      id="adt-date" type="date" value={effDate}
                      min={todayStr} max={contract?.end_date ?? undefined}
                      aria-invalid={!!effDate && !dateValid}
                      aria-describedby="adt-date-help"
                      onChange={(e) => setEffDate(e.target.value)}
                    />
                    <p id="adt-date-help" className="text-xs text-muted-foreground">Primeiro dia em que os novos horários valem</p>
                    {effDate && dateError && <p className="text-xs text-destructive">{dateError}</p>}
                  </div>
                </div>

                <div className="space-y-3">
                  <h3 className="font-serif text-lg">Horários a incluir</h3>
                  {rows.length === 0 && (
                    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed p-5 text-center">
                      <p className="text-sm text-muted-foreground">
                        {activeRooms.length === 0
                          ? "Não há salas ativas. Cadastre ou ative uma sala para incluir horários."
                          : "Adicione os dias, salas e turnos que serão incluídos."}
                      </p>
                      {addRowButton}
                    </div>
                  )}
                  {rows.map((r, i) => (
                    <div key={r.key} className="space-y-2 rounded-lg border p-3">
                      <div className="grid gap-3 sm:grid-cols-[1fr_1.2fr_1fr_auto]">
                        <div className="space-y-1">
                          <Label htmlFor={`adt-wd-${r.key}`} className="text-xs">Dia</Label>
                          <Select value={String(r.weekday)} onValueChange={(v) => updateRow(r.key, { weekday: Number(v) })}>
                            <SelectTrigger id={`adt-wd-${r.key}`}><SelectValue /></SelectTrigger>
                            <SelectContent>
                              {WEEKDAY_LABELS.map((label, w) => (
                                <SelectItem key={w} value={String(w)}>{label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`adt-room-${r.key}`} className="text-xs">Sala</Label>
                          <Select value={r.room_id} onValueChange={(v) => updateRow(r.key, { room_id: v })}>
                            <SelectTrigger id={`adt-room-${r.key}`}><SelectValue placeholder="Sala" /></SelectTrigger>
                            <SelectContent>
                              {activeRooms.map((room) => (
                                <SelectItem key={room.id} value={room.id}>{room.name}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`adt-shift-${r.key}`} className="text-xs">Turno</Label>
                          <Select value={r.shift} onValueChange={(v) => changeShift(r.key, v as ShiftKey | "custom")}>
                            <SelectTrigger id={`adt-shift-${r.key}`}><SelectValue /></SelectTrigger>
                            <SelectContent>
                              {(Object.keys(SHIFT_LABELS) as ShiftKey[]).map((k) => (
                                <SelectItem key={k} value={k}>{SHIFT_LABELS[k]}</SelectItem>
                              ))}
                              <SelectItem value="custom">Horário livre</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="flex items-end">
                          <Button
                            type="button" size="icon" variant="ghost"
                            aria-label={`Remover o horário ${i + 1}`} title="Remover horário"
                            onClick={() => setRows((list) => list.filter((x) => x.key !== r.key))}
                          >
                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                          </Button>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-3 sm:max-w-sm">
                        <div className="space-y-1">
                          <Label htmlFor={`adt-start-${r.key}`} className="text-xs">Início</Label>
                          <Input
                            id={`adt-start-${r.key}`} type="time" value={r.start_time}
                            onChange={(e) => updateRow(r.key, { start_time: e.target.value, shift: "custom" })}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`adt-end-${r.key}`} className="text-xs">Fim</Label>
                          <Input
                            id={`adt-end-${r.key}`} type="time" value={r.end_time}
                            onChange={(e) => updateRow(r.key, { end_time: e.target.value, shift: "custom" })}
                          />
                        </div>
                      </div>
                      {r.end_time <= r.start_time && (
                        <p className="text-xs text-destructive">O horário final deve ser depois do inicial.</p>
                      )}
                      {(rowConflicts[i] ?? []).map((c, j) => (
                        <p key={j} className="text-xs text-destructive">
                          {c.kind === "interno"
                            ? `${c.label}: sobreposição no próprio contrato, ajuste este horário.`
                            : `Conflita com: ${c.label}`}
                        </p>
                      ))}
                    </div>
                  ))}
                  {rows.length > 0 && addRowButton}
                </div>

                <div className="space-y-3">
                  <h3 className="font-serif text-lg">Novo valor mensal (opcional)</h3>
                  {anyPendingValue ? (
                    <p className="text-xs text-muted-foreground">
                      Há um reajuste programado neste contrato. Cancele-o no histórico antes de informar outro valor.
                    </p>
                  ) : (
                    <>
                      <div className="grid gap-3 sm:grid-cols-3">{valueFields(true)}</div>
                      {valueSummary}
                    </>
                  )}
                </div>

                <div className="space-y-2">
                  <Label htmlFor="adt-notes2">Observações internas (não vão no PDF)</Label>
                  <Textarea
                    id="adt-notes2" rows={2} value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </div>

                <div className="space-y-2">
                  <h3 className="font-serif text-lg">Prévia antes de criar</h3>
                  <div className="space-y-3 rounded-lg border bg-muted/40 p-3 text-sm" aria-live="polite">
                    {!scheduleReady ? (
                      <p className="text-muted-foreground">
                        Informe a data de vigência e ao menos um horário válido para ver as reservas e o impacto no valor.
                      </p>
                    ) : planLoading ? (
                      <p className="text-muted-foreground">Calculando as reservas…</p>
                    ) : plan ? (
                      <div className="space-y-2">
                        {planSummary ? (
                          <>
                            <p>
                              <strong>{plural(planSummary.items.length, "reserva", "reservas")}</strong>{" "}
                              {planSummary.items.length === 1 ? "será gerada" : "serão geradas"} entre{" "}
                              <strong>{formatDay(planSummary.first)}</strong> e <strong>{formatDay(planSummary.last)}</strong>,{" "}
                              {planSummary.perWeek} por semana ({planSummary.weekdays.map((w) => WEEKDAY_LABELS[w]).join(", ")}).
                            </p>
                            {!contract?.end_date && (
                              <p className="text-xs text-muted-foreground">
                                O contrato não tem data fim: o sistema gera os próximos 12 meses.
                              </p>
                            )}
                            <ul className="space-y-0.5 text-xs tabular-nums text-muted-foreground">
                              {planSummary.items.slice(0, 6).map((b, i) => (
                                <li key={i}>
                                  {formatDay(b.start)} ({WEEKDAY_LABELS[b.weekday]}) · {roomMap.get(b.room_id)?.name ?? "Sala"} · {formatClock(b.start)}–{formatClock(b.end)}
                                  {planSummary.conflictKeys.has(`${b.room_id}|${b.start_at}`) && (
                                    <span className="font-medium text-destructive"> · em conflito</span>
                                  )}
                                </li>
                              ))}
                              {planSummary.items.length > 6 && <li>e mais {planSummary.items.length - 6}</li>}
                            </ul>
                          </>
                        ) : (
                          <p>
                            Nenhuma reserva nova será gerada neste período.
                            {plan.alreadyExisting > 0 && ` ${plural(plan.alreadyExisting, "reserva já existe", "reservas já existem")} no calendário.`}
                          </p>
                        )}
                        {plan.conflicts.length > 0 ? (
                          <>
                            <p className="font-medium text-destructive">
                              {plural(plan.conflicts.length, "reserva", "reservas")} em conflito com outras reservas.
                            </p>
                            <ul className="max-h-32 space-y-0.5 overflow-auto text-xs tabular-nums text-muted-foreground">
                              {plan.conflicts.slice(0, 8).map((c, i) => (
                                <li key={i}>
                                  {c.date.toLocaleDateString("pt-BR")} ({WEEKDAY_LABELS[c.schedule.weekday]}) · {roomMap.get(c.schedule.room_id)?.name ?? "Sala"} · {c.schedule.start_time}–{c.schedule.end_time}
                                </li>
                              ))}
                              {plan.conflicts.length > 8 && <li>e mais {plan.conflicts.length - 8}…</li>}
                            </ul>
                          </>
                        ) : (
                          <p className="text-muted-foreground">Nenhum conflito com outras reservas.</p>
                        )}
                      </div>
                    ) : (
                      <p className="text-muted-foreground">Não foi possível calcular a prévia agora.</p>
                    )}

                    {scheduleReady && !planLoading && (
                      <p>{valueChanged ? `Valor mensal: ${valueChangeText}.` : "O valor mensal não muda."}</p>
                    )}

                    <p className="text-xs text-muted-foreground">
                      Os horários e as reservas passam a valer na data escolhida. As salas novas entram nos recebíveis
                      do contrato a partir desse mês. O PDF do aditivo é baixado e anexado ao contrato para assinatura.
                    </p>
                  </div>

                  <div role="note" className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning-ink" aria-hidden="true" />
                    <p>
                      Depois de criado, este aditivo não pode ser cancelado aqui. Para corrigir, será preciso ajustar
                      horários e reservas manualmente.
                    </p>
                  </div>
                </div>
              </form>
            </TabsContent>

            <TabsContent value="historico" className="mt-0">
              {loading ? (
                <p className="text-sm text-muted-foreground">Carregando…</p>
              ) : addenda.length === 0 ? (
                <p className="text-sm text-muted-foreground">Este contrato ainda não tem aditivos.</p>
              ) : (
                <div className="overflow-x-auto rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Nº</TableHead>
                        <TableHead>Vigência</TableHead>
                        <TableHead>Alteração</TableHead>
                        <TableHead>Situação</TableHead>
                        <TableHead className="text-right">Ações</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {addenda.map((a) => {
                        const cancelled = a.status === "cancelado";
                        const isSchedule = a.kind === "turnos_salas";
                        const changedRows = asChangedRows(a.schedule_changes);
                        const valueDiffers = Math.abs(Number(a.new_value) - Number(a.previous_value)) >= 0.005;
                        return (
                          <TableRow key={a.id} className={cancelled ? "text-muted-foreground" : undefined}>
                            <TableCell>{a.addendum_number}º</TableCell>
                            <TableCell>
                              {isSchedule && a.effective_date ? formatDateOnlyBR(a.effective_date) : monthLabel(a.effective_month)}
                            </TableCell>
                            <TableCell>
                              {isSchedule && (
                                <div>
                                  Inclusão de {changedRows.length} horário(s)
                                  <ul className="text-xs text-muted-foreground">
                                    {changedRows.map((r, i) => <li key={i}>{lineOf(r)}</li>)}
                                  </ul>
                                </div>
                              )}
                              {(!isSchedule || valueDiffers) && (
                                <div>
                                  {brl(Number(a.previous_value))} → {brl(Number(a.new_value))}
                                  {a.percent != null && (
                                    <span className="text-xs text-muted-foreground">
                                      {" "}({Number(a.percent) > 0 ? "+" : "−"}{Math.abs(Number(a.percent)).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%)
                                    </span>
                                  )}
                                </div>
                              )}
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-wrap gap-1">
                                {cancelled ? (
                                  <Badge variant="outline">Cancelado</Badge>
                                ) : a.applied_to_contract ? (
                                  <Badge variant="success">Em vigor</Badge>
                                ) : (
                                  <Badge variant="warning">Programado</Badge>
                                )}
                                {a.status === "assinado" && <Badge variant="success">Assinado</Badge>}
                                {a.bookings_pending && !cancelled && <Badge variant="warning">Reservas pendentes</Badge>}
                              </div>
                            </TableCell>
                            <TableCell className="text-right">
                              <div className="flex flex-wrap justify-end gap-1">
                                {a.bookings_pending && !cancelled && (
                                  <Button
                                    type="button" size="sm" variant="outline"
                                    disabled={busyId === a.id}
                                    onClick={() => void retryBookings(a)}
                                  >
                                    Gerar reservas
                                  </Button>
                                )}
                                {!cancelled && (
                                  <Button
                                    type="button" size="icon" variant="ghost"
                                    title="Assinatura pelo celular" aria-label={`Enviar o ${a.addendum_number}º aditivo para assinatura pelo celular`}
                                    onClick={() => setSigAddendum(a)}
                                  >
                                    <PenLine className="h-4 w-4" />
                                  </Button>
                                )}
                                <Button
                                  type="button" size="icon" variant="ghost"
                                  title="Baixar PDF do aditivo" aria-label={`Baixar PDF do ${a.addendum_number}º aditivo`}
                                  disabled={busyId === a.id}
                                  onClick={() => void downloadAddendum(a)}
                                >
                                  <FileDown className="h-4 w-4" />
                                </Button>
                                {!cancelled && a.status !== "assinado" && a.attachment_id && (
                                  <Button
                                    type="button" size="icon" variant="ghost"
                                    title="Gerar o PDF novamente" aria-label={`Gerar novamente o PDF do ${a.addendum_number}º aditivo`}
                                    disabled={busyId === a.id}
                                    onClick={() => void regenerateAddendum(a)}
                                  >
                                    <RefreshCw className="h-4 w-4" />
                                  </Button>
                                )}
                                {!cancelled && !isSchedule && !a.applied_to_contract && (
                                  <Button
                                    type="button" size="sm" variant="ghost"
                                    className="text-destructive hover:text-destructive"
                                    disabled={busyId === a.id}
                                    onClick={() => void cancelPending(a)}
                                  >
                                    Cancelar
                                  </Button>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </TabsContent>
          </div>
        </Tabs>

        {/* botões fixos fora da rolagem: o motivo de estar desabilitado fica sempre à vista */}
        <div className="flex flex-col gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
          {tab === "turnos_salas" && (
            <p
              id="adt-turnos-reason" aria-live="polite"
              className="text-xs text-muted-foreground sm:max-w-[55%]"
            >
              {disabledReason}
            </p>
          )}
          <div className="flex gap-2 sm:ml-auto sm:justify-end">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
              Fechar
            </Button>
            {tab === "reajuste" && !pending && (
              <Button
                type="submit" form="adt-form-reajuste" className="flex-1 sm:flex-none"
                disabled={saving || !validValue || !valueChanged || !month}
              >
                {saving ? "Criando aditivo..." : "Criar aditivo e gerar PDF"}
              </Button>
            )}
            {tab === "turnos_salas" && (
              <Button
                type="submit" form="adt-form-turnos" className="flex-1 sm:flex-none"
                disabled={saving || !!disabledReason}
                aria-describedby={disabledReason ? "adt-turnos-reason" : undefined}
              >
                {saving ? "Criando aditivo..." : (
                  <>
                    <span className="sm:hidden">Criar aditivo</span>
                    <span className="hidden sm:inline">Criar aditivo, gerar reservas e PDF</span>
                  </>
                )}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>

    <SignatureRequestDialog
      target={sigTarget}
      buildSnapshot={() => (sigAddendum ? buildAddendumSnapshot(addendumPdfInput(sigAddendum)) : Promise.reject(new Error("Aditivo não selecionado.")))}
      onOpenChange={(o) => { if (!o) setSigAddendum(null); }}
      onChanged={() => { if (contract) void loadAddenda(contract.id); onChanged(); }}
    />
    </>
  );
}
