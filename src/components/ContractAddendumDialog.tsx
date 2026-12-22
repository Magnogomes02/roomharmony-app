import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, FileDown, PenLine, Plus, RefreshCw, TrendingUp, Undo2, X } from "lucide-react";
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
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { useConfirm } from "@/components/ConfirmDialog";
import { DocumentDateField, isDocumentDateValid, type DocumentDate } from "@/components/DocumentDateField";
import { ScheduleTimeline } from "@/components/ScheduleTimeline";
import { SignatureRequestDialog, type SignatureTarget } from "@/components/SignatureRequestDialog";
import {
  buildAddendumSnapshot, generateAddendumPdf, type AddendumPdfData, type ContractPdfData,
} from "@/lib/contractPdf";
import { downloadFromUrl, downloadSignedDocument, requestCompanySignature, saveBlob } from "@/lib/companyDocument";
import {
  commitGenerationPlan, planContractBookings, syncContractPrebookings, WEEKDAY_LABELS,
  type ScheduleRow,
} from "@/lib/contractBookings";
import {
  computeRowConflicts, fromMin, loadBusySlots, suggestAlternatives, tm, type BusySlot,
} from "@/lib/scheduleConflicts";
import { SHIFT_LABELS, detectShift, type ShiftDefaults, type ShiftKey } from "@/lib/shifts";
import { formatDateOnlyBR, parseDateOnlyLocal, toDateOnlyString } from "@/lib/dateOnly";
import { cn } from "@/lib/utils";

type Addendum = Tables<"contract_addenda">;
type DialogTab = "alterar" | "historico";

export interface AddendumContract {
  id: string;
  professional_id: string;
  professional_name: string;
  monthly_value: number;
  start_date: string;
  end_date: string | null;
}

interface RoomOption { id: string; name: string; active: boolean }

interface SlotData { room_id: string; weekday: number; start_time: string; end_time: string }

/** Item gravado no aditivo. Aditivos antigos, só de inclusão, não têm "op". */
interface ChangedRow extends SlotData {
  op?: "incluir" | "alterar" | "remover";
  previous?: SlotData;
}

/** Linha da grade em edição. */
interface EditRow extends SlotData {
  key: string;
  /** Horário atual do contrato; null quando a linha foi incluída agora. */
  original: (SlotData & { id: string }) | null;
  removed: boolean;
  shift: ShiftKey | "custom";
}

/** Resposta da prévia e da criação (mesma rotina no banco). */
interface ChangeResult {
  addendum_number: number;
  applied_now: boolean;
  value_changed: boolean;
  receivables_updated: number;
  receivables_kept: number;
  bookings_created: number;
  bookings_adjusted: number;
  bookings_cancelled: number;
  bookings_kept: Array<{ room_id: string; start_at: string; end_at: string }>;
  conflicts: Array<{ room_id: string; start_at: string; end_at: string; with: string }>;
}

interface Props {
  /** Contrato que recebe o aditivo; null mantém o diálogo fechado. */
  contract: AddendumContract | null;
  /** Telefone do profissional, para o botão de WhatsApp da assinatura. */
  professionalPhone?: string | null;
  /** Mês de vigência sugerido (YYYY-MM-01), por exemplo o primeiro mês da renovação. */
  initialMonth?: string | null;
  /** Grade atual do contrato, ponto de partida da edição. */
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

/** Último dia aceito para um reajuste: o fim do primeiro mês da renovação. */
function lastValueDate(endDate: string | null): string | null {
  if (!endDate) return null;
  const end = parseDateOnlyLocal(endDate);
  const renewal = new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1);
  return toDateOnlyString(new Date(renewal.getFullYear(), renewal.getMonth() + 1, 0));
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

function isRowChanged(r: EditRow): boolean {
  const o = r.original;
  return !!o && !r.removed && (
    o.weekday !== r.weekday || o.room_id !== r.room_id || o.start_time !== r.start_time || o.end_time !== r.end_time
  );
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err && "message" in err) return String((err as { message: unknown }).message);
  return String(err);
}

function asChangedRows(v: Json | null): ChangedRow[] {
  return Array.isArray(v) ? (v as unknown as ChangedRow[]) : [];
}

const hhmm = (t: string) => t.slice(0, 5);

/** Datas afetadas, com as primeiras à vista. */
function SlotList({ items, roomName }: {
  items: Array<{ room_id: string; start_at: string; end_at: string; with?: string }>;
  roomName: (id: string) => string;
}) {
  return (
    <ul className="mt-1 space-y-0.5 text-xs tabular-nums text-muted-foreground">
      {items.slice(0, 6).map((b, i) => {
        const start = new Date(b.start_at);
        return (
          <li key={i}>
            {formatDay(start)} ({WEEKDAY_LABELS[start.getDay()]}) · {roomName(b.room_id)} · {formatClock(start)}–{formatClock(new Date(b.end_at))}
            {b.with ? ` · ${b.with}` : ""}
          </li>
        );
      })}
      {items.length > 6 && <li>e mais {items.length - 6}</li>}
    </ul>
  );
}

export function ContractAddendumDialog({
  contract, professionalPhone, initialMonth, existingSchedules, rooms, shiftDefaults, buildPdfData, onOpenChange, onChanged,
}: Props) {
  const { confirm, prompt } = useConfirm();
  const [tab, setTab] = useState<DialogTab>("alterar");
  const [addenda, setAddenda] = useState<Addendum[]>([]);
  const [loading, setLoading] = useState(false);
  const [percent, setPercent] = useState("");
  const [value, setValue] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sigAddendum, setSigAddendum] = useState<Addendum | null>(null);
  // data do documento: perguntada a cada PDF e a cada link, não fica guardada
  const [docDate, setDocDate] = useState<DocumentDate>(null);
  const [sigDate, setSigDate] = useState<DocumentDate>(null);
  const [pdfRequest, setPdfRequest] = useState<{ addendum: Addendum; date: DocumentDate } | null>(null);

  // grade e prévia
  const [effDate, setEffDate] = useState("");
  const [rows, setRows] = useState<EditRow[]>([]);
  const [busySlots, setBusySlots] = useState<BusySlot[]>([]);
  const [busyState, setBusyState] = useState<"loading" | "ok" | "error">("loading");
  const [plan, setPlan] = useState<ChangeResult | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planLoading, setPlanLoading] = useState(false);

  const open = !!contract;
  const current = contract ? Number(contract.monthly_value) : 0;
  const roomMap = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);
  const activeRooms = useMemo(() => rooms.filter((r) => r.active), [rooms]);
  const todayStr = toDateOnlyString(new Date());
  const pendingValue = addenda.find((a) => a.status !== "cancelado" && !a.applied_to_contract) ?? null;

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

  /** Grade atual (sem o que outro aditivo já encerrou), pronta para editar. */
  function currentRows(): EditRow[] {
    return existingSchedules
      .filter((x): x is ScheduleRow & { id: string } => !!x.id && !x.valid_until)
      .map((x) => {
        const slot = { room_id: x.room_id, weekday: x.weekday, start_time: hhmm(x.start_time), end_time: hhmm(x.end_time) };
        return {
          ...slot,
          key: x.id,
          original: { ...slot, id: x.id },
          removed: false,
          shift: detectShift(slot.start_time, slot.end_time, shiftDefaults) ?? ("custom" as const),
        };
      })
      .sort((a, b) => ((a.weekday + 6) % 7) - ((b.weekday + 6) % 7) || a.start_time.localeCompare(b.start_time));
  }

  function newRow(): EditRow {
    const range = shiftDefaults.manha;
    return {
      key: crypto.randomUUID(),
      original: null,
      removed: false,
      weekday: 1,
      room_id: activeRooms[0]?.id ?? "",
      start_time: range.start,
      end_time: range.end,
      shift: "manha",
    };
  }

  useEffect(() => {
    if (!contract) return;
    setTab("alterar");
    setPercent("");
    setValue("");
    setNotes("");
    setDocDate(null);
    setPdfRequest(null);
    setAddenda([]);
    const floor = contract.start_date > todayStr ? contract.start_date : todayStr;
    setEffDate(initialMonth && initialMonth > floor ? initialMonth : floor);
    void loadAddenda(contract.id);
    // reinicia somente quando o contrato (ou o mês sugerido) muda
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contract?.id, initialMonth]);

  // A grade recomeça do contrato ao abrir e depois que um aditivo a altera.
  const gridKey = existingSchedules.map((x) => `${x.id}:${x.valid_until ?? ""}`).sort().join("|");
  useEffect(() => {
    setRows(contract ? currentRows() : []);
    setPlan(null);
    setPlanError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contract?.id, initialMonth, gridKey]);

  // Ocupação das salas na data escolhida: um horário que outro contrato libera antes dela aparece livre.
  useEffect(() => {
    if (!contract || !effDate) return;
    let cancelled = false;
    setBusyState("loading");
    loadBusySlots({ excludeContractId: contract.id, from: effDate })
      .then((b) => { if (!cancelled) { setBusySlots(b); setBusyState("ok"); } })
      .catch(() => { if (!cancelled) { setBusySlots([]); setBusyState("error"); } });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contract?.id, effDate]);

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

  // ---------- grade: o que mudou, validação e conflitos ----------
  const keptRows = useMemo(() => rows.filter((r) => !r.removed), [rows]);
  const changedRows = rows.filter(isRowChanged);
  const addedRows = rows.filter((r) => !r.original);
  const removedRows = rows.filter((r) => r.removed);
  const scheduleChanged = changedRows.length + addedRows.length + removedRows.length > 0;

  const conflictsByKey = useMemo(
    () => new Map(keptRows.map((r, i) => [r.key, computeRowConflicts(r, i, keptRows, busySlots)])),
    [keptRows, busySlots],
  );
  const hasInternalConflict = keptRows.some((r) => conflictsByKey.get(r.key)?.some((c) => c.kind === "interno"));
  const rowsComplete = keptRows.every((r) => r.room_id && r.start_time && r.end_time && r.end_time > r.start_time);

  const minDate = contract && contract.start_date > todayStr ? contract.start_date : todayStr;
  // o reajuste pode começar no primeiro mês da renovação; a grade só muda dentro do contrato
  const maxDate = scheduleChanged ? contract?.end_date ?? null : lastValueDate(contract?.end_date ?? null);
  const dateValid = !!effDate && effDate >= minDate && (!maxDate || effDate <= maxDate);
  const valueInvalid = value.trim() !== "" && !validValue;
  const scheduleReady = scheduleChanged && keptRows.length > 0 && rowsComplete && dateValid && !hasInternalConflict;

  const effectiveMonth = effDate ? `${effDate.slice(0, 7)}-01` : "";
  const effectiveMonthText = dateValid ? monthLabel(effectiveMonth).toLowerCase() : "";

  const dateError: string | null = !effDate
    ? "Escolha a data de vigência."
    : dateValid
      ? null
      : maxDate
        ? `A data deve estar entre ${formatDateOnlyBR(minDate)} e ${formatDateOnlyBR(maxDate)}.`
        : `A data não pode ser anterior a ${formatDateOnlyBR(minDate)}.`;

  // Motivo pelo qual o botão de criar está desabilitado (mostrado ao lado dele).
  const disabledReason: string | null =
    keptRows.length === 0 && rows.length > 0 ? "O contrato precisa de ao menos um horário. Para encerrar tudo, cancele o contrato."
    : !rowsComplete ? "Complete sala e horário (o fim depois do início) em todas as linhas."
    : scheduleChanged && hasInternalConflict ? "Há horários sobrepostos neste contrato. Ajuste-os para continuar."
    : valueInvalid ? "Corrija o novo valor mensal."
    : !scheduleChanged && !valueChanged ? "Altere um horário ou o valor mensal para criar o aditivo."
    : dateError ? dateError
    : !isDocumentDateValid(docDate) ? "Informe uma data do documento válida ou volte à data padrão."
    : scheduleChanged && planLoading ? "Calculando o efeito na agenda…"
    : scheduleChanged && planError ? planError
    : null;

  const changeArgs = scheduleReady && contract ? {
    _contract_id: contract.id,
    _effective_date: effDate,
    _add: [...changedRows, ...addedRows].map((r) => ({
      room_id: r.room_id, weekday: r.weekday, start_time: r.start_time, end_time: r.end_time,
      ...(r.original ? { replaces: r.original.id } : {}),
    })) as unknown as Json,
    _end: removedRows.flatMap((r) => (r.original ? [r.original.id] : [])),
    _new_value: valueChanged ? Number(newValue.toFixed(2)) : undefined,
  } : null;
  const changeKey = changeArgs ? JSON.stringify(changeArgs) : "";

  // Prévia: o banco executa a mesma rotina da criação e desfaz tudo no fim.
  useEffect(() => {
    setPlan(null);
    setPlanError(null);
    if (!changeArgs || tab !== "alterar") { setPlanLoading(false); return; }
    let cancelled = false;
    setPlanLoading(true);
    const t = setTimeout(async () => {
      const { data, error } = await supabase.rpc("preview_contract_schedule_change", changeArgs);
      if (cancelled) return;
      if (error) setPlanError(error.message);
      else setPlan(data as unknown as ChangeResult);
      setPlanLoading(false);
    }, 500);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changeKey, tab]);

  function updateRow(key: string, patch: Partial<EditRow>) {
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  function changeShift(key: string, shift: ShiftKey | "custom") {
    if (shift === "custom") { updateRow(key, { shift }); return; }
    const range = shiftDefaults[shift];
    updateRow(key, { shift, start_time: range.start, end_time: range.end });
  }

  function removeRow(row: EditRow) {
    if (row.original) updateRow(row.key, { removed: true });
    else setRows((list) => list.filter((x) => x.key !== row.key));
  }

  function undoRow(row: EditRow) {
    if (!row.original) return;
    const { room_id, weekday, start_time, end_time } = row.original;
    updateRow(row.key, {
      room_id, weekday, start_time, end_time, removed: false,
      shift: detectShift(start_time, end_time, shiftDefaults) ?? "custom",
    });
  }

  function lineOf(r: SlotData) {
    const room = roomMap.get(r.room_id)?.name ?? "Sala";
    return `${WEEKDAY_LABELS[r.weekday]} - ${hhmm(r.start_time)} às ${hhmm(r.end_time)} - ${room}`;
  }

  function changesOf(a: Addendum) {
    const list = asChangedRows(a.schedule_changes);
    return {
      included: list.filter((r) => !r.op || r.op === "incluir").map(lineOf),
      changed: list.filter((r) => r.op === "alterar")
        .map((r) => (r.previous ? `De ${lineOf(r.previous)} para ${lineOf(r)}` : lineOf(r))),
      removed: list.filter((r) => r.op === "remover").map(lineOf),
    };
  }

  /**
   * Horários que o aditivo não mexeu, na data em que ele começa a valer. Lê do banco
   * porque a grade do diálogo pode ser de antes da criação ou já ter mudado depois.
   */
  async function keptLinesOf(a: Addendum): Promise<string[]> {
    const { data, error } = await supabase
      .from("contract_schedules")
      .select("room_id,weekday,start_time,end_time,valid_from,valid_until,addendum_id,ended_by_addendum_id")
      .eq("contract_id", a.contract_id);
    if (error) throw error;
    const day = a.effective_date ?? a.effective_month;
    const numberOf = (id: string | null) => addenda.find((x) => x.id === id)?.addendum_number ?? 0;
    return (data ?? [])
      .filter((s) => {
        if (s.addendum_id === a.id || s.ended_by_addendum_id === a.id) return false;
        if (numberOf(s.addendum_id) > a.addendum_number) return false;
        if (s.valid_from && s.valid_from > day) return false;
        // encerrado por um aditivo posterior: neste ainda estava mantido
        return !s.valid_until || s.valid_until >= day || numberOf(s.ended_by_addendum_id) > a.addendum_number;
      })
      .sort((x, y) => x.weekday - y.weekday || x.start_time.localeCompare(y.start_time))
      .map(lineOf);
  }

  /** Dados do aditivo para o PDF e para o documento enviado à assinatura. */
  async function addendumPdfInput(a: Addendum, documentDate: DocumentDate): Promise<AddendumPdfData> {
    const pdfData = buildPdfData();
    if (!pdfData) throw new Error("Dados incompletos do contrato para gerar o PDF.");
    const isSchedule = a.kind === "turnos_salas";
    const changes = changesOf(a);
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
        signed_at: a.signed_at,
        document_date: documentDate,
        kept_lines: isSchedule ? await keptLinesOf(a) : undefined,
        schedule_lines: isSchedule ? changes.included : undefined,
        changed_lines: isSchedule ? changes.changed : undefined,
        removed_lines: isSchedule ? changes.removed : undefined,
      },
    };
  }

  /**
   * PDF do aditivo, assinado com o certificado da empresa quando há um. Se a
   * assinatura falhar, "ask" pergunta antes de gerar sem ela (devolve `null` se o
   * gestor desistir) e "warn" gera sem ela e avisa.
   */
  async function produceAddendumPdf(
    a: Addendum, onFailure: "ask" | "warn", documentDate: DocumentDate,
  ): Promise<{ blob: Blob; fileName: string; signed: boolean } | null> {
    if (!contract) throw new Error("Contrato não carregado.");
    const input = await addendumPdfInput(a, documentDate);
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
  async function buildAndAttach(a: Addendum, onFailure: "ask" | "warn", documentDate: DocumentDate) {
    if (!contract) throw new Error("Contrato não carregado.");
    const file = await produceAddendumPdf(a, onFailure, documentDate);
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
    setSaving(true);
    try {
      const { data, error } = await supabase.rpc("create_contract_addendum", {
        _contract_id: contract.id,
        _effective_month: effectiveMonth,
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
          const file = await buildAndAttach(row as Addendum, "warn", docDate);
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
            : `O valor do contrato muda em ${effectiveMonthText}.`,
          pdfOk ? "O PDF foi baixado e anexado ao contrato." : null,
        ].filter(Boolean).join(" "),
      });
      setPercent("");
      setValue("");
      setNotes("");
      setDocDate(null);
      await loadAddenda(contract.id);
      onChanged();
      setTab("historico");
    } catch (err) {
      toast.error("Não foi possível criar o aditivo", { description: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  }

  /** Aditivos antigos com reservas pendentes: gera as reservas e registra os conflitos. */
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

  /** Efeito na agenda em frases curtas, para a prévia, a confirmação e o aviso final. */
  function agendaText(p: ChangeResult): string {
    const parts = [
      p.bookings_adjusted > 0 ? `${plural(p.bookings_adjusted, "reserva ajustada", "reservas ajustadas")}` : null,
      p.bookings_cancelled > 0 ? `${plural(p.bookings_cancelled, "cancelada", "canceladas")}` : null,
      p.bookings_created > 0 ? `${plural(p.bookings_created, "criada", "criadas")}` : null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(", ") : "nenhuma reserva muda";
  }

  async function submitSchedules() {
    if (!contract || saving || !changeArgs || !plan) return;

    // Confirmação sempre exibida: a mudança de horários não pode ser desfeita depois.
    const conflicting = plan.conflicts.length;
    const ok = await confirm({
      title: "Criar o aditivo?",
      description: (
        <>
          A partir de {formatDateOnlyBR(effDate)}, na agenda: {agendaText(plan)}.{" "}
          {valueChanged
            ? `O valor mensal passa de ${brl(current)} para ${brl(newValue)} a partir de ${effectiveMonthText}.`
            : "O valor mensal não muda."}{" "}
          O PDF será baixado e anexado ao contrato.{" "}
          <strong>Este aditivo não pode ser desfeito pelo sistema.</strong>
          {conflicting > 0 && (
            <>
              {" "}{plural(conflicting, "reserva vai coincidir", "reservas vão coincidir")} com outras e
              {conflicting === 1 ? " ficará registrada" : " ficarão registradas"} em Conflitos para você resolver.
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
      const { data, error } = await supabase.rpc("apply_contract_schedule_change", {
        ...changeArgs,
        _notes: notes.trim() || undefined,
      });
      if (error) throw error;
      const res = data as unknown as ChangeResult & { addendum_id: string };

      try {
        const { data: row, error: rowError } = await supabase
          .from("contract_addenda").select("*").eq("id", res.addendum_id).single();
        if (rowError) throw rowError;
        const file = await buildAndAttach(row as Addendum, "warn", docDate);
        if (file) saveBlob(file.blob, file.fileName);
      } catch (err) {
        toast.warning("Aditivo criado, mas o PDF não foi gerado", {
          description: `${errorMessage(err)} Use o botão de PDF no histórico para tentar de novo.`,
        });
      }

      toast.success(`${res.addendum_number}º aditivo criado`, {
        description: [
          `Agenda: ${agendaText(res)}.`,
          res.conflicts.length > 0 ? `${plural(res.conflicts.length, "conflito registrado", "conflitos registrados")} em Conflitos.` : null,
          res.value_changed
            ? `${res.receivables_updated} recebível(is) com o valor novo${res.receivables_kept > 0 ? `; ${res.receivables_kept} com pagamento ficaram no valor anterior` : ""}.`
            : null,
        ].filter(Boolean).join(" "),
      });
      setPercent("");
      setValue("");
      setNotes("");
      setDocDate(null);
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
      // ainda sem arquivo: pergunta a data antes de gerar (assinado ou cancelado mantém a sua)
      if (a.status === "emitido") {
        setPdfRequest({ addendum: a, date: null });
        return;
      }
      const file = await buildAndAttach(a, "ask", null);
      if (!file) return;
      saveBlob(file.blob, file.fileName);
      await loadAddenda(contract.id);
    } catch (err) {
      toast.error("Erro ao gerar o PDF do aditivo", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  }

  /** Gera ou refaz o PDF anexado de um aditivo ainda não assinado (o anexo guardado não muda sozinho). */
  async function regenerateAddendum(a: Addendum, documentDate: DocumentDate) {
    if (!contract) return;
    setBusyId(a.id);
    try {
      let signed: boolean;
      if (!a.attachment_id) {
        const file = await buildAndAttach(a, "ask", documentDate);
        if (!file) return;
        signed = file.signed;
        saveBlob(file.blob, file.fileName);
      } else {
        const old = await supabase
          .from("contract_attachments").select("file_path").eq("id", a.attachment_id).single();
        if (old.error) throw old.error;
        const file = await produceAddendumPdf(a, "ask", documentDate);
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
      const done = a.attachment_id ? "PDF gerado novamente" : "PDF gerado";
      toast.success(signed ? `${done}, assinado pela empresa` : done, {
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

  function renderRow(r: EditRow) {
    if (r.removed) {
      return (
        <div key={r.key} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed p-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
            <Badge variant="destructive">Removido</Badge>
            <span className="text-muted-foreground line-through">{lineOf(r)}</span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => undoRow(r)}>
            <Undo2 className="mr-2 h-4 w-4" aria-hidden="true" /> Manter horário
          </Button>
        </div>
      );
    }
    const changed = isRowChanged(r);
    const touched = changed || !r.original;
    // choque que já existia numa linha intocada não é assunto deste aditivo
    const conflicts = (conflictsByKey.get(r.key) ?? []).filter((c) => touched || c.kind === "interno");
    const labels = [...new Set(conflicts.map((c) =>
      c.start_min !== undefined && c.end_min !== undefined
        ? `${c.label}, ${fromMin(c.start_min)}–${fromMin(c.end_min)}` : c.label))];
    const suggestion = conflicts.length > 0
      ? suggestAlternatives(r, keptRows.indexOf(r), keptRows, busySlots, rooms)
      : { alternativeRooms: [], alternativeStart: null };
    const timesOk = !!r.start_time && !!r.end_time && r.end_time > r.start_time;
    const roomOptions = rooms.filter((room) => room.active || room.id === r.original?.room_id);
    return (
      <div
        key={r.key}
        className={cn(
          "space-y-2 rounded-lg border p-3",
          conflicts.length > 0 ? "border-destructive bg-destructive/5" : touched && "border-primary",
        )}
      >
        {touched && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge variant={r.original ? "warning" : "success"}>{r.original ? "Alterado" : "Novo"}</Badge>
              {r.original && <span className="text-muted-foreground">Hoje: {lineOf(r.original)}</span>}
            </div>
            {r.original && (
              <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => undoRow(r)}>
                <Undo2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Desfazer
              </Button>
            )}
          </div>
        )}
        <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[4.75rem_1.1fr_1.3fr_1fr_1fr_auto]">
          <div className="space-y-1">
            <Label htmlFor={`adt-wd-${r.key}`} className="text-xs">Dia</Label>
            <Select value={String(r.weekday)} onValueChange={(v) => updateRow(r.key, { weekday: Number(v) })}>
              <SelectTrigger id={`adt-wd-${r.key}`}><SelectValue /></SelectTrigger>
              <SelectContent>
                {WEEKDAY_LABELS.map((label, w) => <SelectItem key={w} value={String(w)}>{label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`adt-room-${r.key}`} className="text-xs">Sala</Label>
            <Select value={r.room_id} onValueChange={(v) => updateRow(r.key, { room_id: v })}>
              <SelectTrigger id={`adt-room-${r.key}`}><SelectValue placeholder="Sala" /></SelectTrigger>
              <SelectContent>
                {roomOptions.map((room) => <SelectItem key={room.id} value={room.id}>{room.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="col-span-2 space-y-1 sm:col-span-1">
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
          <div className="col-span-2 flex justify-end sm:col-span-1">
            <Button
              type="button" size="icon" variant="ghost"
              aria-label={`Remover o horário ${lineOf(r)}`} title="Remover horário"
              onClick={() => removeRow(r)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
        {timesOk && r.room_id ? (
          <ScheduleTimeline
            weekday={r.weekday} roomId={r.room_id}
            startMin={tm(r.start_time)} endMin={tm(r.end_time)}
            busy={busySlots} otherRows={keptRows.filter((x) => x.key !== r.key)}
            hasConflict={conflicts.length > 0}
          />
        ) : (
          <p className="text-xs text-destructive">O horário final deve ser depois do inicial.</p>
        )}
        {labels.length > 0 && (
          <p className="text-xs text-destructive">Conflita com: {labels.join("; ")}</p>
        )}
        {(suggestion.alternativeRooms.length > 0 || suggestion.alternativeStart) && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">Sugestões:</span>
            {suggestion.alternativeRooms.map((room) => (
              <Button
                key={room.id} type="button" size="sm" variant="outline" className="h-7 px-2 text-xs"
                onClick={() => updateRow(r.key, { room_id: room.id })}
              >
                Trocar para {room.name}
              </Button>
            ))}
            {suggestion.alternativeStart && (
              <Button
                type="button" size="sm" variant="outline" className="h-7 px-2 text-xs"
                onClick={() => {
                  const start = suggestion.alternativeStart!;
                  updateRow(r.key, {
                    start_time: start,
                    end_time: fromMin(tm(start) + tm(r.end_time) - tm(r.start_time)),
                    shift: "custom",
                  });
                }}
              >
                Mover para {suggestion.alternativeStart}
              </Button>
            )}
          </div>
        )}
      </div>
    );
  }

  const sigTarget: SignatureTarget | null = sigAddendum && contract ? {
    contractId: contract.id,
    addendumId: sigAddendum.id,
    label: `o ${sigAddendum.addendum_number}º aditivo`,
    professionalName: contract.professional_name,
    professionalPhone: professionalPhone ?? null,
  } : null;

  const hasPendingBookings = addenda.some((a) => a.bookings_pending && a.status !== "cancelado");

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
          <TabsList className="grid h-auto w-full grid-cols-2 md:h-auto">
            <TabsTrigger value="alterar" className="whitespace-normal text-center leading-tight">Horários e valor</TabsTrigger>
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
            <TabsContent value="alterar" className="mt-0">
              <form
                id="adt-form" className="space-y-6"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (disabledReason) return;
                  void (scheduleChanged ? submitSchedules() : submitReajuste());
                }}
              >
                <div className="space-y-2">
                  <Label htmlFor="adt-date">Vale a partir de</Label>
                  <Input
                    id="adt-date" type="date" className="sm:max-w-56" value={effDate}
                    min={minDate} max={maxDate ?? undefined}
                    aria-invalid={!dateValid} aria-describedby="adt-date-help"
                    onChange={(e) => setEffDate(e.target.value)}
                  />
                  <p id="adt-date-help" className={cn("text-xs", dateError ? "text-destructive" : "text-muted-foreground")}>
                    {dateError ?? `Os horários mudam nesse dia. O valor novo vale para todo o mês de ${effectiveMonthText}.`}
                  </p>
                </div>

                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="font-serif text-lg">Horários do contrato</h3>
                    <Button
                      type="button" size="sm" variant="outline" disabled={activeRooms.length === 0}
                      onClick={() => setRows((list) => [...list, newRow()])}
                    >
                      <Plus className="mr-2 h-4 w-4" aria-hidden="true" /> Adicionar horário
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground" aria-live="polite">
                    {busyState === "loading"
                      ? "Verificando os horários ocupados…"
                      : busyState === "error"
                        ? "Não foi possível carregar os horários ocupados. Confira o calendário antes de criar."
                        : "Em cinza, o que já está ocupado na sala nesse dia da semana."}
                  </p>
                  {rows.length === 0 && (
                    <p className="rounded-lg border border-dashed p-5 text-center text-sm text-muted-foreground">
                      Este contrato não tem horários na grade.
                    </p>
                  )}
                  {rows.map(renderRow)}
                </section>

                <section className="space-y-3">
                  <h3 className="font-serif text-lg">Valor mensal</h3>
                  {pendingValue ? (
                    <div className="space-y-1 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
                      <p className="font-medium">
                        Reajuste programado: {brl(Number(pendingValue.new_value))} a partir de {monthLabel(pendingValue.effective_month).toLowerCase()}.
                      </p>
                      <p className="text-muted-foreground">
                        {pendingValue.kind === "reajuste"
                          ? "Só pode haver um por vez. Para informar outro valor, cancele este no histórico."
                          : "Só pode haver um por vez. Um valor novo poderá ser informado depois que este entrar em vigor."}
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="grid gap-3 sm:grid-cols-3">
                        <div className="space-y-2">
                          <Label htmlFor="adt-current">Valor atual</Label>
                          <Input id="adt-current" value={brl(current)} readOnly disabled />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="adt-percent">Percentual (%)</Label>
                          <Input
                            id="adt-percent" type="number" step="0.01" inputMode="decimal"
                            value={percent} onChange={(e) => onPercentChange(e.target.value)} placeholder="0,00"
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="adt-value">Novo valor mensal (R$)</Label>
                          <Input
                            id="adt-value" type="number" step="0.01" min="0" inputMode="decimal"
                            value={value} onChange={(e) => onValueChange(e.target.value)} placeholder="0,00"
                          />
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground" aria-live="polite">
                        {valueChanged ? (
                          <>
                            {brl(current)} → <strong className="text-foreground">{brl(newValue)}</strong> ({diff > 0 ? "+" : "−"}
                            {brl(Math.abs(diff))} por mês{pctShown != null ? `, ${diff > 0 ? "+" : "−"}${Math.abs(pctShown).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%` : ""}).
                            Recebíveis com algum pagamento ficam como estão.
                          </>
                        ) : scheduleChanged ? (
                          "Mudar horários não altera o valor sozinho. Se o preço muda, informe o percentual ou o novo valor."
                        ) : (
                          "Preencha o percentual ou o novo valor: um calcula o outro. Deixe vazio para manter o valor."
                        )}
                      </p>
                    </>
                  )}
                </section>

                <div className="space-y-2">
                  <Label htmlFor="adt-notes">Observações internas (não vão no PDF)</Label>
                  <Textarea
                    id="adt-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)}
                    placeholder="Ex.: redução de turno combinada por WhatsApp"
                  />
                </div>

                <DocumentDateField
                  value={docDate} onChange={setDocDate} disabled={saving}
                  defaultDate={todayStr} defaultHint="padrão: dia em que o PDF é gerado" scope="este PDF"
                />

                {scheduleChanged && (
                  <section className="space-y-2">
                    <h3 className="font-serif text-lg">Prévia antes de criar</h3>
                    <div className="space-y-3 rounded-lg border bg-muted/40 p-3 text-sm" aria-live="polite">
                      {planLoading ? (
                        <p className="text-muted-foreground">Calculando o efeito na agenda…</p>
                      ) : planError ? (
                        <p className="text-destructive">{planError}</p>
                      ) : !plan ? (
                        <p className="text-muted-foreground">Complete a data e os horários para ver o efeito na agenda.</p>
                      ) : (
                        <>
                          <p>
                            A partir de <strong>{formatDateOnlyBR(effDate)}</strong>: {agendaText(plan)}. As reservas anteriores não mudam.
                          </p>
                          {plan.bookings_kept.length > 0 && (
                            <div>
                              <p className="font-medium">
                                {plural(plan.bookings_kept.length, "reserva foi movida ou ajustada à mão e não será alterada", "reservas foram movidas ou ajustadas à mão e não serão alteradas")}.
                                Cancele no calendário se não forem mais necessárias:
                              </p>
                              <SlotList items={plan.bookings_kept} roomName={(id) => roomMap.get(id)?.name ?? "Sala"} />
                            </div>
                          )}
                          {plan.conflicts.length > 0 ? (
                            <div>
                              <p className="font-medium text-destructive">
                                {plural(plan.conflicts.length, "conflito", "conflitos")} com outras reservas:
                              </p>
                              <SlotList items={plan.conflicts} roomName={(id) => roomMap.get(id)?.name ?? "Sala"} />
                            </div>
                          ) : (
                            <p className="text-muted-foreground">Nenhum conflito com outras reservas.</p>
                          )}
                        </>
                      )}
                    </div>
                    <div role="note" className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning-ink" aria-hidden="true" />
                      <p>Mudança de horários não pode ser cancelada depois. Para corrigir, crie outro aditivo.</p>
                    </div>
                  </section>
                )}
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
                        const changes = changesOf(a);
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
                                  {([["Incluídos", changes.included], ["Alterados", changes.changed], ["Removidos", changes.removed]] as const)
                                    .filter(([, lines]) => lines.length > 0)
                                    .map(([title, lines]) => (
                                      <div key={title}>
                                        {title}
                                        <ul className="text-xs text-muted-foreground">
                                          {lines.map((line, i) => <li key={i}>{line}</li>)}
                                        </ul>
                                      </div>
                                    ))}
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
                                    onClick={() => { setSigDate(null); setSigAddendum(a); }}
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
                                    onClick={() => setPdfRequest({ addendum: a, date: null })}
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
          {tab === "alterar" && (
            <p id="adt-reason" aria-live="polite" className="text-xs text-muted-foreground sm:max-w-[55%]">
              {disabledReason}
            </p>
          )}
          <div className="flex gap-2 sm:ml-auto sm:justify-end">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
              Fechar
            </Button>
            {tab === "alterar" && (
              <Button
                type="submit" form="adt-form" className="flex-1 sm:flex-none"
                disabled={saving || !!disabledReason}
                aria-describedby={disabledReason ? "adt-reason" : undefined}
              >
                {saving ? "Criando aditivo..." : "Criar aditivo e gerar PDF"}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>

    <Dialog open={!!pdfRequest} onOpenChange={(o) => { if (!o) setPdfRequest(null); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="font-serif">Gerar o PDF do {pdfRequest?.addendum.addendum_number}º aditivo</DialogTitle>
          <DialogDescription>
            {pdfRequest?.addendum.attachment_id
              ? "O PDF anexado ao contrato será trocado pelo novo."
              : "O PDF será baixado e anexado ao contrato."}
          </DialogDescription>
        </DialogHeader>
        {pdfRequest && (
          <DocumentDateField
            value={pdfRequest.date} onChange={(date) => setPdfRequest({ ...pdfRequest, date })}
            defaultDate={todayStr} defaultHint="padrão: dia em que o PDF é gerado" scope="este PDF"
          />
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setPdfRequest(null)}>Voltar</Button>
          <Button
            type="button" disabled={!pdfRequest || !isDocumentDateValid(pdfRequest.date)}
            onClick={() => {
              if (!pdfRequest) return;
              setPdfRequest(null);
              void regenerateAddendum(pdfRequest.addendum, pdfRequest.date);
            }}
          >
            Gerar PDF
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <SignatureRequestDialog
      target={sigTarget}
      buildSnapshot={async () => {
        if (!sigAddendum) throw new Error("Aditivo não selecionado.");
        return buildAddendumSnapshot(await addendumPdfInput(sigAddendum, sigDate));
      }}
      options={(
        <DocumentDateField
          value={sigDate} onChange={setSigDate}
          defaultHint="dia em que o profissional assinar" scope="este link"
        />
      )}
      optionsInvalid={!isDocumentDateValid(sigDate)}
      onOpenChange={(o) => { if (!o) setSigAddendum(null); }}
      onChanged={() => { if (contract) void loadAddenda(contract.id); onChanged(); }}
    />
    </>
  );
}
