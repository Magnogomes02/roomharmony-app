import { useCallback, useEffect, useMemo, useState } from "react";
import { FileDown, PenLine, Plus, Trash2, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import type { Json, Tables } from "@/integrations/supabase/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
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
import {
  commitGenerationPlan, planContractBookings, syncContractPrebookings, WEEKDAY_LABELS,
  type GenerationPlan, type ScheduleRow,
} from "@/lib/contractBookings";
import { computeRowConflicts, loadBusySlots, type BusySlot } from "@/lib/scheduleConflicts";
import { SHIFT_LABELS, type ShiftDefaults, type ShiftKey } from "@/lib/shifts";
import { formatDateOnlyBR, parseDateOnlyLocal, toDateOnlyString } from "@/lib/dateOnly";

type Addendum = Tables<"contract_addenda">;
type AddendumKind = "reajuste" | "turnos_salas";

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

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err && "message" in err) return String((err as { message: unknown }).message);
  return String(err);
}

function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function asChangedRows(v: Json | null): ChangedRow[] {
  return Array.isArray(v) ? (v as unknown as ChangedRow[]) : [];
}

const hhmm = (t: string) => t.slice(0, 5);

export function ContractAddendumDialog({
  contract, professionalPhone, initialMonth, existingSchedules, rooms, shiftDefaults, buildPdfData, onOpenChange, onChanged,
}: Props) {
  const { confirm, prompt } = useConfirm();
  const [kind, setKind] = useState<AddendumKind>("reajuste");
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
    setKind("reajuste");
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

  // Ao escolher "turnos e salas": começa com uma linha e carrega as ocupações para detectar conflitos.
  useEffect(() => {
    if (!contract || kind !== "turnos_salas") return;
    setRows((r) => (r.length === 0 ? [newRow()] : r));
    let cancelled = false;
    loadBusySlots({ excludeContractId: contract.id })
      .then((b) => { if (!cancelled) setBusySlots(b); })
      .catch(() => { if (!cancelled) setBusySlots([]); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, contract?.id]);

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

  // Prévia das reservas (e dos conflitos) antes de criar o aditivo.
  useEffect(() => {
    if (!contract || kind !== "turnos_salas" || !scheduleReady) { setPlan(null); return; }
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
  }, [kind, contract?.id, effDate, scheduleReady, rowsKey]);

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

  /** Gera o PDF do aditivo, anexa ao contrato (se ainda não houver) e devolve o arquivo. */
  async function buildAndAttach(a: Addendum): Promise<{ blob: Blob; fileName: string }> {
    if (!contract) throw new Error("Contrato não carregado.");
    const { blob, fileName } = await generateAddendumPdf(addendumPdfInput(a));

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
    return { blob, fileName };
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
          const file = await buildAndAttach(row as Addendum);
          saveBlob(file.blob, file.fileName);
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
    if (!contract) return;
    if (!scheduleReady) { toast.error("Revise a data de vigência e os horários."); return; }
    if (value.trim() !== "" && !validValue) { toast.error("O novo valor mensal é inválido."); return; }

    const conflicting = plan?.conflicts.length ?? 0;
    if (conflicting > 0) {
      const ok = await confirm({
        title: "Criar o aditivo mesmo com conflitos?",
        description: `${conflicting} reserva(s) vão coincidir com outras reservas. Elas serão criadas como "em conflito" e registradas em Conflitos para você resolver.`,
        confirmLabel: "Criar mesmo assim",
        cancelLabel: "Voltar",
      });
      if (!ok) return;
    }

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
          const file = await buildAndAttach(row as Addendum);
          saveBlob(file.blob, file.fileName);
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
      setRows([newRow()]);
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
      if (a.attachment_id) {
        const att = await supabase
          .from("contract_attachments").select("file_path,file_name").eq("id", a.attachment_id).maybeSingle();
        if (att.data) {
          const signed = await supabase.storage
            .from("contract-attachments")
            .createSignedUrl(att.data.file_path, 60, { download: att.data.file_name });
          if (!signed.error && signed.data) {
            window.open(signed.data.signedUrl, "_blank");
            return;
          }
        }
      }
      const file = await buildAndAttach(a);
      saveBlob(file.blob, file.fileName);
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

  return (
    <>
    <Dialog open={open} onOpenChange={(o) => { if (!o && !saving) onOpenChange(false); }}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 font-serif">
            <TrendingUp className="h-5 w-5 text-primary-ink" aria-hidden="true" /> Aditivo contratual
          </DialogTitle>
          <DialogDescription>
            {contract?.professional_name} · valor atual {brl(current)} · contrato
            {contract?.end_date ? ` até ${formatDateOnlyBR(contract.end_date)}` : " sem data fim"}
          </DialogDescription>
        </DialogHeader>

        <Tabs value={kind} onValueChange={(v) => setKind(v as AddendumKind)}>
          <TabsList>
            <TabsTrigger value="reajuste">Reajuste de valor</TabsTrigger>
            <TabsTrigger value="turnos_salas">Incluir turnos ou salas</TabsTrigger>
          </TabsList>
        </Tabs>

        {kind === "reajuste" ? (
          pending ? (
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
            <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submitReajuste(); }}>
              <div className="grid gap-3 sm:grid-cols-3">
                {valueFields(false)}
                <div className="space-y-2">
                  <Label htmlFor="adt-month">Vale a partir de</Label>
                  <Select value={month} onValueChange={setMonth}>
                    <SelectTrigger id="adt-month"><SelectValue placeholder="Mês" /></SelectTrigger>
                    <SelectContent>
                      {months.map((m) => (
                        <SelectItem key={m} value={m}>{monthLabel(m)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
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

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
                  Fechar
                </Button>
                <Button type="submit" disabled={saving || !validValue || !valueChanged || !month}>
                  {saving ? "Criando aditivo..." : "Criar aditivo e gerar PDF"}
                </Button>
              </DialogFooter>
            </form>
          )
        ) : (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submitSchedules(); }}>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="adt-date">Vale a partir de</Label>
                <Input
                  id="adt-date" type="date" value={effDate}
                  min={todayStr} max={contract?.end_date ?? undefined}
                  onChange={(e) => setEffDate(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-3">
              <h3 className="font-serif text-lg">Horários a incluir</h3>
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
                        aria-label="Remover horário" title="Remover horário"
                        disabled={rows.length === 1}
                        onClick={() => setRows((list) => list.filter((x) => x.key !== r.key))}
                      >
                        <Trash2 className="h-4 w-4" />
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
              <Button type="button" variant="outline" size="sm" onClick={() => setRows((list) => [...list, newRow()])}>
                <Plus className="mr-2 h-4 w-4" /> Adicionar horário
              </Button>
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

            <div className="rounded-lg border bg-muted/40 p-3 text-sm" aria-live="polite">
              {!scheduleReady ? (
                <p className="text-muted-foreground">
                  Informe a data de vigência e ao menos um horário válido para ver a prévia das reservas.
                </p>
              ) : planLoading ? (
                <p className="text-muted-foreground">Calculando as reservas…</p>
              ) : plan ? (
                <div className="space-y-2">
                  <p>
                    <strong>{plan.toCreate.length}</strong> reserva(s) serão geradas
                    {contract?.end_date ? ` até ${formatDateOnlyBR(contract.end_date)}` : " (próximos 12 meses)"}.{" "}
                    {plan.conflicts.length > 0
                      ? <span className="font-medium text-destructive">{plan.conflicts.length} em conflito com outras reservas.</span>
                      : <span className="text-muted-foreground">Nenhum conflito.</span>}
                  </p>
                  {plan.conflicts.length > 0 && (
                    <ul className="max-h-32 space-y-0.5 overflow-auto text-xs text-muted-foreground">
                      {plan.conflicts.slice(0, 8).map((c, i) => (
                        <li key={i}>
                          {c.date.toLocaleDateString("pt-BR")} ({WEEKDAY_LABELS[c.schedule.weekday]}) · {roomMap.get(c.schedule.room_id)?.name ?? "Sala"} · {c.schedule.start_time}–{c.schedule.end_time}
                        </li>
                      ))}
                      {plan.conflicts.length > 8 && <li>e mais {plan.conflicts.length - 8}…</li>}
                    </ul>
                  )}
                </div>
              ) : (
                <p className="text-muted-foreground">Não foi possível calcular a prévia agora.</p>
              )}
            </div>

            <p className="text-xs text-muted-foreground">
              Os horários e as reservas passam a valer na data escolhida. As salas novas entram nos recebíveis
              do contrato a partir desse mês. O PDF do aditivo é baixado e anexado ao contrato para assinatura.
            </p>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
                Fechar
              </Button>
              <Button type="submit" disabled={saving || !scheduleReady || planLoading}>
                {saving ? "Criando aditivo..." : "Criar aditivo, gerar reservas e PDF"}
              </Button>
            </DialogFooter>
          </form>
        )}

        <div className="space-y-2">
          <h3 className="font-serif text-lg">Histórico de aditivos</h3>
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
