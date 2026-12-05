import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Pencil, FileText, Paperclip, Download, Trash2, Search, FileDown, X, AlertTriangle, Ban, CalendarClock, CalendarX, CalendarPlus, TrendingUp, PenLine } from "lucide-react";
import { add, addDays, differenceInCalendarDays, intervalToDuration, startOfDay, subDays } from "date-fns";
import { buildContractSnapshot, generateContractPdf, type ContractPdfData } from "@/lib/contractPdf";
import { downloadSignedDocument, requestCompanySignature, saveBlob } from "@/lib/companyDocument";
import { SignatureRequestDialog } from "@/components/SignatureRequestDialog";
import { ContractAddendumDialog } from "@/components/ContractAddendumDialog";
import {
  formatDateOnlyBR,
  formatDateTimeBR,
  dateOnlyToLocalNoonISOString,
  getMonthIndexFromDateOnly,
  getYearFromDateOnly,
  parseDateOnlyLocal,
  toDateOnlyString,
} from "@/lib/dateOnly";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "sonner";
import { CONTRACT_STATUS_LABELS, labelOf } from "@/lib/labels";
import {
  planContractBookings, commitGenerationPlan, WEEKDAY_LABELS,
  convertContractPrebookings, syncContractPrebookings,
  type ScheduleRow, type GenerationPlan,
} from "@/lib/contractBookings";
import {
  loadBusySlots, computeRowConflicts, suggestAlternatives,
  TIMELINE_START_MIN, TIMELINE_END_MIN, tm, fromMin,
  type BusySlot,
} from "@/lib/scheduleConflicts";
import { cn } from "@/lib/utils";
import {
  DEFAULT_SHIFTS, SHIFT_LABELS, loadShiftDefaults, detectShift,
  type ShiftDefaults, type ShiftKey,
} from "@/lib/shifts";
import {
  loadContractTemplates, getDefaultContractTemplate,
  type ContractTemplate,
} from "@/lib/contractTemplates";
import { MONTHS_PT } from "@/lib/paymentsService";
import { buildReceiptAuthenticationCode } from "@/lib/receiptPdf";
import { createNotification } from "@/lib/notifications";
import { useConfirm } from "@/components/ConfirmDialog";
import { SortableTableHead } from "@/components/SortableTableHead";
import {
  CardActions, CardSort, FiltersToggle, TableRowActions, type RowAction,
} from "@/components/ResponsiveRecords";
import { useTableSort } from "@/hooks/useTableSort";



type LocalSchedule = ScheduleRow & { _mode?: "horario" | "turno"; _shift?: ShiftKey };


export const Route = createFileRoute("/_app/contratos")({
  component: ContratosPage,
});

interface Professional {
  id: string; full_name: string; cpf: string | null; registry: string | null;
  specialty: string | null; email: string | null; phone: string | null; address: string | null;
}
interface Room { id: string; name: string; active: boolean }
interface Contract {
  id: string; professional_id: string; room_id: string | null;
  start_date: string; end_date: string | null;
  monthly_value: number; due_day: number; status: string;
  notes: string | null; extra_clauses: string | null;
  signed_at: string | null; signed_by_name: string | null; signature_hash: string | null;
  locador_name: string | null; created_at: string;
  template_id: string | null;
  cancelled_at: string | null; cancel_reason: string | null;
  cancel_effective_month: string | null;
  termination_fee_amount: number | null; termination_fee_receivable_id: string | null;
  renewal_decision: string; non_renewal_reason: string | null;
  renewal_count: number; agenda_pending: boolean;
  professional?: Professional;
  schedules?: ScheduleRow[];
}


interface Attachment {
  id: string; professional_id: string; contract_id: string | null;
  file_name: string; file_path: string; mime_type: string | null;
  size_bytes: number | null; created_at: string;
  kind?: string;
}

const emptyForm = {
  professional_id: "",
  start_date: toDateOnlyString(new Date()),
  end_date: "",
  monthly_value: "",
  due_day: "5",
  status: "rascunho",
  extra_clauses: "",
  notes: "",
  locador_name: "",
  signed_by_name: "",
  signed_at: "",
  template_id: "",
};



// ordem da coluna Status: vigentes primeiro
const CONTRACT_STATUS_ORDER = ["ativo", "rascunho", "encerrado", "cancelado"];

const statusVariant: Record<string, "default" | "secondary" | "destructive" | "outline" | "success"> = {
  rascunho: "secondary", ativo: "success", encerrado: "outline", cancelado: "destructive",
};

interface ContractDeleteImpact {
  receivables: number;
  payments: number;
  receipts: number;
  bookings: number;
  attachments: number;
  blocked: boolean;
}

function plural(n: number, singular: string, pluralForm: string) {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

/** Filtro de status com que a lista abre (e para o qual "Limpar filtros" volta). */
const DEFAULT_STATUS_FILTER = "ativo";

/** Janela, em dias, em que o gestor é chamado a decidir sobre a renovação. */
const RENEWAL_WINDOW_DAYS = 30;

interface PendingAddendum { effective_month: string; new_value: number }

type RenewalInfo =
  | { kind: "pendente"; days: number }
  | { kind: "atrasado"; days: number }
  | { kind: "nao_renova"; days: number };

/** Situação de renovação de um contrato ativo; null quando não há nada a decidir. */
function getRenewalInfo(c: Contract): RenewalInfo | null {
  if (c.status !== "ativo" || !c.end_date) return null;
  const days = differenceInCalendarDays(parseDateOnlyLocal(c.end_date), startOfDay(new Date()));
  if (c.renewal_decision === "nao_renovar") return { kind: "nao_renova", days };
  if (days < 0) return { kind: "atrasado", days };
  if (days <= RENEWAL_WINDOW_DAYS) return { kind: "pendente", days };
  return null;
}

function renewalChipLabel(info: RenewalInfo): string {
  if (info.kind === "nao_renova") return "Não renova";
  if (info.kind === "atrasado") {
    return info.days === -1 ? "Vencido ontem" : `Vencido há ${Math.abs(info.days)} dias`;
  }
  if (info.days === 0) return "Vence hoje";
  if (info.days === 1) return "Vence amanhã";
  return `Renova em ${info.days} dias`;
}

/** Efeito de não renovar: pré-reservas do contrato que seriam liberadas. */
interface RenewalImpact { contractId: string; count: number; first: string | null; last: string | null }

/** Trecho "N pré-reservas (de dd/mm a dd/mm)"; null quando não há pré-reservas a liberar. */
function prebookingsReleaseText(impact: RenewalImpact | null): { count: number; range: string } | null {
  if (!impact || impact.count <= 0) return null;
  const first = impact.first ? formatDateTimeBR(impact.first) : "";
  const last = impact.last ? formatDateTimeBR(impact.last) : "";
  if (!first || !last) return { count: impact.count, range: "" };
  const sameYear = first.slice(6) === last.slice(6);
  const fmt = (d: string) => (sameYear ? d.slice(0, 5) : d);
  const range = first === last ? `em ${fmt(first)}` : `de ${fmt(first)} a ${fmt(last)}`;
  return { count: impact.count, range };
}

const chipBase =
  "inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-medium transition-colors max-md:min-h-11";

/** Selos de renovação e de agenda pendente, exibidos sob a vigência do contrato. */
function RenewalChips({
  contract, canEdit, agendaBusy, pendingAddendum, onDecide, onGenerateAgenda, onOpenAddendum,
}: {
  contract: Contract;
  canEdit: boolean;
  agendaBusy: boolean;
  pendingAddendum?: PendingAddendum;
  onDecide: () => void;
  onGenerateAgenda: () => void;
  onOpenAddendum: () => void;
}) {
  const info = getRenewalInfo(contract);
  const showAgenda = contract.status === "ativo" && contract.agenda_pending;
  const showAddendum = contract.status === "ativo" && !!pendingAddendum;
  if (!info && !showAgenda && !showAddendum) return null;

  // Vencido: texto em foreground (contraste mínimo de 4,5:1); o alerta fica no ícone e na borda.
  const tone =
    info?.kind === "nao_renova"
      ? "border-border bg-muted text-foreground"
      : info?.kind === "atrasado"
        ? "border-destructive/40 bg-destructive/10 text-foreground"
        : "border-warning/40 bg-warning/10 text-warning-ink";
  const Icon = info?.kind === "nao_renova" ? CalendarX : info?.kind === "atrasado" ? AlertTriangle : CalendarClock;
  const iconTone = info?.kind === "atrasado" ? "text-destructive" : "";
  const hint =
    info?.kind === "nao_renova"
      ? "Marcado para não renovar. Clique para ver ou desfazer."
      : info?.kind === "atrasado"
        ? "Já venceu e não renova sozinho. Clique para decidir."
        : "Sem decisão, renova automaticamente no vencimento. Clique para decidir.";

  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {showAddendum && pendingAddendum && (() => {
        const [y, m] = pendingAddendum.effective_month.split("-").map(Number);
        const label = `Reajuste em ${new Date(y, (m || 1) - 1, 1).toLocaleDateString("pt-BR", { month: "short", year: "numeric" }).replace(".", "")}`;
        const hint = `Reajuste programado para ${Number(pendingAddendum.new_value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}. Clique para ver o aditivo.`;
        return canEdit ? (
          <button
            type="button" onClick={onOpenAddendum} title={hint}
            className={cn(chipBase, "border-border bg-secondary text-foreground cursor-pointer hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring")}
          >
            <TrendingUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {label}
          </button>
        ) : (
          <span className={cn(chipBase, "border-border bg-secondary text-foreground")} title={hint}>
            <TrendingUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {label}
          </span>
        );
      })()}
      {info && (canEdit ? (
        <button
          type="button"
          onClick={onDecide}
          title={hint}
          className={cn(chipBase, tone, "cursor-pointer hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring")}
        >
          <Icon className={cn("h-3.5 w-3.5 shrink-0", iconTone)} aria-hidden="true" />
          {renewalChipLabel(info)}
        </button>
      ) : (
        <span className={cn(chipBase, tone)}>
          <Icon className={cn("h-3.5 w-3.5 shrink-0", iconTone)} aria-hidden="true" />
          {renewalChipLabel(info)}
        </span>
      ))}
      {showAgenda && (canEdit ? (
        <button
          type="button"
          onClick={onGenerateAgenda}
          disabled={agendaBusy}
          title="O contrato foi renovado e as reservas do novo período ainda não foram geradas. Clique para gerar."
          className={cn(chipBase, "border-border bg-secondary text-foreground cursor-pointer hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50")}
        >
          <CalendarPlus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {agendaBusy ? "Gerando agenda..." : "Gerar agenda"}
        </button>
      ) : (
        <span className={cn(chipBase, "border-border bg-secondary text-foreground")}>
          <CalendarPlus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Agenda pendente
        </span>
      ))}
    </div>
  );
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err && "message" in err) return String((err as { message: unknown }).message);
  return String(err);
}

function monthLabel(referenceMonth: string) {
  const idx = getMonthIndexFromDateOnly(referenceMonth);
  const year = getYearFromDateOnly(referenceMonth);
  return `${MONTHS_PT[idx] ?? "—"} de ${year}`;
}

function ScheduleTimeline({
  weekday, roomId, startMin, endMin, busy, otherRows, hasConflict,
}: {
  weekday: number; roomId: string;
  startMin: number; endMin: number;
  busy: BusySlot[];
  otherRows: ScheduleRow[];
  hasConflict: boolean;
}) {
  const range = TIMELINE_END_MIN - TIMELINE_START_MIN;
  const pct = (n: number) => `${((n - TIMELINE_START_MIN) / range) * 100}%`;
  const width = (a: number, b: number) => `${Math.max(0, ((b - a) / range) * 100)}%`;
  const blocks = busy
    .filter((b) => b.weekday === weekday && b.room_id === roomId)
    .map((b) => ({ start: b.start_min, end: b.end_min, label: b.label, kind: b.kind as string }));
  for (const o of otherRows) {
    if (o.weekday === weekday && o.room_id === roomId && o.start_time && o.end_time) {
      blocks.push({
        start: tm(o.start_time), end: tm(o.end_time),
        label: "Outra linha deste contrato", kind: "interno",
      });
    }
  }
  const ticks = [6, 9, 12, 15, 18, 21];
  return (
    <div className="mt-2 space-y-1">
      <div className="relative h-6 w-full overflow-hidden rounded bg-muted/40">
        {blocks.map((b, i) => (
          <div
            key={i}
            className="absolute top-0 h-full bg-muted-foreground/40"
            style={{ left: pct(Math.max(b.start, TIMELINE_START_MIN)), width: width(Math.max(b.start, TIMELINE_START_MIN), Math.min(b.end, TIMELINE_END_MIN)) }}
            title={`${b.label} (${fromMin(b.start)}–${fromMin(b.end)})`}
          />
        ))}
        <div
          className={cn(
            "absolute top-0 h-full border-2",
            hasConflict ? "border-destructive bg-destructive/40" : "border-primary bg-primary/40",
          )}
          style={{ left: pct(Math.max(startMin, TIMELINE_START_MIN)), width: width(Math.max(startMin, TIMELINE_START_MIN), Math.min(endMin, TIMELINE_END_MIN)) }}
        />
      </div>
      <div className="relative h-4 w-full text-[11px] leading-4 text-muted-foreground">
        {ticks.map((h) => (
          <span key={h} className="absolute -translate-x-1/2" style={{ left: pct(h * 60) }}>{h}h</span>
        ))}
      </div>
    </div>
  );
}

function ContratosPage() {
  const { confirm: ask } = useConfirm();
  const { role, user } = useAuth();
  const canEdit = role === "gestor";
  /** Contratos com download em preparo, para um segundo clique não baixar duas vezes. */
  const pdfBusy = useRef(new Set<string>());

  const [contracts, setContracts] = useState<Contract[]>([]);
  const [professionals, setProfessionals] = useState<Professional[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState(DEFAULT_STATUS_FILTER);
  const [roomFilter, setRoomFilter] = useState("todos");
  const [startMonthFilter, setStartMonthFilter] = useState("todos");
  const [startYearFilter, setStartYearFilter] = useState("todos");
  const [endMonthFilter, setEndMonthFilter] = useState("todos");
  const [endYearFilter, setEndYearFilter] = useState("todos");
  const [minValueFilter, setMinValueFilter] = useState("");
  const [maxValueFilter, setMaxValueFilter] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Contract | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [schedules, setSchedules] = useState<LocalSchedule[]>([]);
  const [shiftDefs, setShiftDefs] = useState<ShiftDefaults>(DEFAULT_SHIFTS);
  const [contractTemplates, setContractTemplates] = useState<ContractTemplate[]>([]);
  const [clinicName, setClinicName] = useState("");


  


  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<Contract | null>(null);
  const [deletePassword, setDeletePassword] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteImpact, setDeleteImpact] = useState<ContractDeleteImpact | null>(null);

  const [cancelTarget, setCancelTarget] = useState<Contract | null>(null);
  const [cancelMonths, setCancelMonths] = useState<string[]>([]);
  const [cancelEffectiveMonth, setCancelEffectiveMonth] = useState("");
  const [cancelHasFee, setCancelHasFee] = useState(false);
  const [cancelFeeAmount, setCancelFeeAmount] = useState("");
  const [cancelReason, setCancelReason] = useState("");
  const [cancelling, setCancelling] = useState(false);

  const [renewalFilter, setRenewalFilter] = useState<"todos" | "a_vencer" | "vencidos" | "agenda">("todos");
  const [renewTarget, setRenewTarget] = useState<Contract | null>(null);
  const [renewPreview, setRenewPreview] = useState<{ termLabel: string; newEnd: string } | null>(null);
  const [renewImpact, setRenewImpact] = useState<RenewalImpact | null>(null);
  const [renewReason, setRenewReason] = useState("");
  const [renewSaving, setRenewSaving] = useState(false);
  const [agendaBusyId, setAgendaBusyId] = useState<string | null>(null);
  const [addendumContract, setAddendumContract] = useState<Contract | null>(null);
  const [signatureContract, setSignatureContract] = useState<Contract | null>(null);
  const [addendumInitialMonth, setAddendumInitialMonth] = useState<string | null>(null);
  const [pendingAddenda, setPendingAddenda] = useState<Map<string, PendingAddendum>>(new Map());

  const [attachOpen, setAttachOpen] = useState(false);
  const [attachContract, setAttachContract] = useState<Contract | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);

  // Conflict preview dialog state for generation
  const [genPreview, setGenPreview] = useState<{
    open: boolean;
    plan: GenerationPlan | null;
    contractId: string | null;
  }>({ open: false, plan: null, contractId: null });

  // Realtime conflict detection state for the grid
  const [busySlots, setBusySlots] = useState<BusySlot[]>([]);
  const [loadingBusy, setLoadingBusy] = useState(false);

  async function load() {
    setLoading(true);
    const [c, p, r, sch, ad] = await Promise.all([
      supabase.from("contracts").select("*").order("created_at", { ascending: false }),
      supabase.from("professionals").select("id,full_name,cpf,registry,specialty,email,phone,address").eq("active", true).order("full_name"),
      supabase.from("rooms").select("id,name,active").order("name"),
      supabase.from("contract_schedules").select("*"),
      supabase.from("contract_addenda").select("contract_id,effective_month,new_value")
        .eq("applied_to_contract", false).neq("status", "cancelado"),
    ]);
    if (c.error) toast.error("Erro ao carregar contratos", { description: c.error.message });
    const profs = (p.data as Professional[]) ?? [];
    const rms = (r.data as Room[]) ?? [];
    const schedList = (sch.data as Array<ScheduleRow & { contract_id: string }>) ?? [];
    const enriched = ((c.data as Contract[]) ?? []).map((ct) => ({
      ...ct,
      professional: profs.find((pp) => pp.id === ct.professional_id),
      schedules: schedList.filter((s) => s.contract_id === ct.id),
    }));
    setContracts(enriched);
    // Se a tabela de aditivos ainda não existir, a lista segue sem os selos de reajuste.
    setPendingAddenda(new Map(
      ((ad.data ?? []) as Array<PendingAddendum & { contract_id: string }>).map((a) => [a.contract_id, a]),
    ));
    setProfessionals(profs);
    setRooms(rms);
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  useEffect(() => {
    supabase
      .from("settings")
      .select("value")
      .eq("key", "clinic_branding")
      .maybeSingle()
      .then(({ data }) => {
        const name = (data?.value as { clinic_name?: string } | null)?.clinic_name;
        if (name) setClinicName(name);
      });
  }, []);

  // Load contract templates whenever the dialog opens
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    loadContractTemplates()
      .then((t) => { if (!cancelled) setContractTemplates(t); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [open]);


  // Reload busy slots whenever the dialog opens or the edited contract id changes
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingBusy(true);
    loadBusySlots({ excludeContractId: editing?.id ?? null })
      .then((b) => { if (!cancelled) setBusySlots(b); })
      .catch(() => { /* silencioso: detecção é apenas um auxílio */ })
      .finally(() => { if (!cancelled) setLoadingBusy(false); });
    return () => { cancelled = true; };
  }, [open, editing?.id]);

  // Load shift defaults whenever the dialog opens
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    loadShiftDefaults().then((d) => {
      if (cancelled) return;
      setShiftDefs(d);
      // Refresh times of any rows already in "turno" mode using new defaults
      setSchedules((rows) => rows.map((row) => {
        if (row._mode !== "turno" || !row._shift) return row;
        const r = d[row._shift];
        return { ...row, start_time: r.start, end_time: r.end };
      }));
    }).catch(() => {});

    return () => { cancelled = true; };
  }, [open]);





  const conflictsByRow = useMemo(
    () => schedules.map((s, i) => computeRowConflicts(s, i, schedules, busySlots)),
    [schedules, busySlots],
  );
  const totalRowConflicts = conflictsByRow.reduce((acc, c) => acc + c.length, 0);
  const rowsWithConflict = conflictsByRow.filter((c) => c.length > 0).length;

  const selectedProfessional = useMemo(
    () => professionals.find((p) => p.id === form.professional_id),
    [professionals, form.professional_id],
  );
  const roomMap = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);

  function openNew() {
    setEditing(null);
    setForm({ ...emptyForm, locador_name: clinicName });
    setSchedules([]);
    setOpen(true);
  }

  // Auto-select default template for new contracts when templates are loaded
  useEffect(() => {
    if (!open || editing) return;
    if (form.template_id) return;
    const def = getDefaultContractTemplate(contractTemplates);
    if (def) setForm((f) => ({ ...f, template_id: def.id }));
  }, [open, editing, contractTemplates, form.template_id]);


  function openEdit(c: Contract) {
    setEditing(c);
    setForm({
      professional_id: c.professional_id,
      start_date: c.start_date,
      end_date: c.end_date ?? "",
      monthly_value: String(c.monthly_value ?? ""),
      due_day: String(c.due_day ?? 5),
      status: c.status,
      extra_clauses: c.extra_clauses ?? "",
      notes: c.notes ?? "",
      locador_name: c.locador_name ?? "",
      signed_by_name: c.signed_by_name ?? "",
      signed_at: c.signed_at ? c.signed_at.slice(0, 10) : "",
      template_id: c.template_id ?? "",
    });


    setSchedules((c.schedules ?? []).map((s) => {
      const start = s.start_time.slice(0, 5);
      const end = s.end_time.slice(0, 5);
      const shift = detectShift(start, end, shiftDefs);
      return {
        id: s.id, weekday: s.weekday, room_id: s.room_id,
        start_time: start, end_time: end,
        valid_from: s.valid_from ?? null, addendum_id: s.addendum_id ?? null,
        _mode: shift ? "turno" : "horario",
        _shift: shift ?? undefined,
      } as LocalSchedule;
    }));

    setOpen(true);
  }

  useEffect(() => {
    if (!editing && selectedProfessional && !form.signed_by_name) {
      setForm((f) => ({ ...f, signed_by_name: selectedProfessional.full_name }));
    }
  }, [selectedProfessional, editing]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!editing && clinicName && !form.locador_name) {
      setForm((f) => ({ ...f, locador_name: clinicName }));
    }
  }, [clinicName, editing]); // eslint-disable-line react-hooks/exhaustive-deps

  async function logAudit(action: string, entityId?: string, metadata?: Record<string, unknown>) {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    await supabase.from("audit_logs").insert({
      actor_id: user.id, action, entity_type: "contract",
      entity_id: entityId ?? null, metadata: (metadata ?? null) as never,
    });
  }

  async function openDeleteContract(c: Contract) {
    setDeleteTarget(c);
    setDeletePassword("");
    setDeleteImpact(null);
    const { data, error } = await supabase.rpc("contract_delete_impact", { _contract_id: c.id });
    if (error) {
      toast.error("Não foi possível verificar o contrato", { description: error.message });
      setDeleteTarget(null);
      return;
    }
    setDeleteImpact(data as unknown as ContractDeleteImpact);
  }

  function closeDeleteContract() {
    setDeleteTarget(null);
    setDeletePassword("");
    setDeleteImpact(null);
  }

  async function confirmDeleteContract() {
    if (!deleteTarget || !user?.email || deleting) return;
    if (!deleteImpact || deleteImpact.blocked) return;
    if (!deletePassword) { toast.error("Informe sua senha para confirmar."); return; }
    setDeleting(true);
    try {
      const { error: authErr } = await supabase.auth.signInWithPassword({
        email: user.email, password: deletePassword,
      });
      if (authErr) { toast.error("Senha incorreta."); return; }

      // exclusão em uma única transação no banco; recusada se houver
      // pagamento ou recibo emitido (nesse caso, o caminho é cancelar)
      const { error: delErr } = await supabase.rpc("delete_contract", { _contract_id: deleteTarget.id });
      if (delErr) { toast.error("Contrato não excluído", { description: delErr.message }); return; }

      toast.success("Contrato excluído permanentemente.");
      closeDeleteContract();
      await load();
    } finally {
      setDeleting(false);
    }
  }

  async function openCancelContract(c: Contract) {
    setCancelTarget(c);
    setCancelHasFee(false);
    setCancelFeeAmount("");
    setCancelReason("");
    const { data } = await supabase
      .from("receivables")
      .select("reference_month")
      .eq("contract_id", c.id)
      .not("status", "in", "(recebido,cancelado)")
      .order("reference_month");
    const months = Array.from(new Set((data ?? []).map((r) => r.reference_month as string)));
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
    setCancelMonths(months);
    setCancelEffectiveMonth(months[0] ?? currentMonth);
  }

  async function confirmCancelContract() {
    if (!cancelTarget) return;
    if (!cancelEffectiveMonth) { toast.error("Selecione o mês a partir do qual o contrato encerra."); return; }
    if (!cancelReason.trim()) { toast.error("Informe o motivo do cancelamento."); return; }
    const fee = cancelHasFee ? Number(cancelFeeAmount) : null;
    if (cancelHasFee && !(fee! > 0)) { toast.error("Informe um valor de multa válido."); return; }
    setCancelling(true);
    try {
      const { data, error } = await supabase.rpc("cancel_contract", {
        _contract_id: cancelTarget.id,
        _effective_month: cancelEffectiveMonth,
        _termination_fee: fee ?? undefined,
        _reason: cancelReason.trim(),
      });
      if (error) throw error;
      const result = (data ?? {}) as {
        receivables_cancelled?: number; bookings_cancelled?: number; conflicts_resolved?: number;
      };
      await logAudit("contract.cancel", cancelTarget.id, {
        effective_month: cancelEffectiveMonth,
        termination_fee: fee,
        reason: cancelReason.trim(),
        ...result,
      });
      await syncContractPrebookings(cancelTarget.id);
      toast.success("Contrato cancelado", {
        description: `${result.receivables_cancelled ?? 0} recebível(is) lançados como perda · ${result.bookings_cancelled ?? 0} reserva(s) cancelada(s).`,
      });
      setCancelTarget(null);
      await load();
    } catch (err) {
      toast.error("Erro ao cancelar contrato", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCancelling(false);
    }
  }

  /** Dados do contrato para os PDFs (mesmos do botão "Baixar PDF"). */
  function contractPdfData(c: Contract): ContractPdfData | null {
    if (!c.professional) return null;
    const firstRoomId = c.schedules?.[0]?.room_id;
    const roomName = firstRoomId ? (roomMap.get(firstRoomId)?.name ?? "—") : "—";
    const summary = summarizeSchedules(c.schedules);
    return {
      professional: c.professional,
      room: { name: summary !== "—" ? summary : roomName },
      start_date: c.start_date, end_date: c.end_date,
      monthly_value: Number(c.monthly_value),
      extra_clauses: c.extra_clauses, notes: c.notes,
      locador_name: c.locador_name, signed_by_name: c.signed_by_name,
      signed_at: c.signed_at,
      template_id: c.template_id,
      due_day: c.due_day,
      schedules_summary: summary,
      schedules_detail: detailSchedules(c.schedules),
    };
  }

  function openAddendum(c: Contract, month?: string) {
    setAddendumInitialMonth(month ?? null);
    setAddendumContract(c);
  }

  /** Primeiro mês da renovação (mês seguinte ao fim do contrato), como YYYY-MM-01. */
  function renewalStartMonth(c: Contract): string | undefined {
    if (!c.end_date) return undefined;
    const next = addDays(parseDateOnlyLocal(c.end_date), 1);
    return toDateOnlyString(new Date(next.getFullYear(), next.getMonth(), 1));
  }

  async function openRenewal(c: Contract) {
    setRenewTarget(c);
    setRenewReason("");
    setRenewPreview(null);
    setRenewImpact(null);
    if (!c.end_date) return;
    // Efeito de não renovar (somente leitura): pré-reservas do contrato que seriam liberadas.
    if (getRenewalInfo(c)?.kind === "pendente") {
      void loadRenewalImpact(c.id);
    }
    try {
      const { data } = await supabase
        .from("contract_renewals")
        .select("new_start_date")
        .eq("contract_id", c.id)
        .order("created_at", { ascending: false })
        .limit(1);
      const start = parseDateOnlyLocal(c.start_date);
      const lastStart = data?.[0]?.new_start_date as string | undefined;
      const termStart = lastStart && parseDateOnlyLocal(lastStart) > start ? parseDateOnlyLocal(lastStart) : start;
      const newStart = addDays(parseDateOnlyLocal(c.end_date), 1);
      const dur = intervalToDuration({ start: termStart, end: newStart });
      const newEnd = subDays(add(newStart, dur), 1);
      const months = (dur.years ?? 0) * 12 + (dur.months ?? 0);
      const days = dur.days ?? 0;
      const parts: string[] = [];
      if (months) parts.push(`${months} ${months === 1 ? "mês" : "meses"}`);
      if (days) parts.push(`${days} ${days === 1 ? "dia" : "dias"}`);
      setRenewPreview({ termLabel: parts.join(" e ") || "—", newEnd: toDateOnlyString(newEnd) });
    } catch {
      // sem pré-visualização: o diálogo continua funcional com o texto genérico
    }
  }

  async function loadRenewalImpact(contractId: string) {
    try {
      const base = () => supabase
        .from("bookings")
        .select("start_at", { count: "exact" })
        .eq("contract_id", contractId)
        .eq("status", "pre_reserva");
      const [first, last] = await Promise.all([
        base().order("start_at", { ascending: true }).limit(1),
        base().order("start_at", { ascending: false }).limit(1),
      ]);
      if (first.error || last.error) return;
      setRenewImpact({
        contractId,
        count: first.count ?? 0,
        first: (first.data?.[0]?.start_at as string | undefined) ?? null,
        last: (last.data?.[0]?.start_at as string | undefined) ?? null,
      });
    } catch {
      // sem a prévia do efeito: o diálogo segue com o texto geral
    }
  }

  async function confirmNonRenewal() {
    if (!renewTarget) return;
    setRenewSaving(true);
    try {
      const { error } = await supabase.rpc("flag_non_renewal", {
        _contract_id: renewTarget.id,
        _reason: renewReason.trim() || undefined,
      });
      if (error) throw error;
      toast.success("Contrato marcado para não renovar", {
        description: renewTarget.end_date
          ? `Ele encerra em ${formatDateOnlyBR(renewTarget.end_date)}. Você pode desfazer até essa data.`
          : undefined,
      });
      setRenewTarget(null);
      await load();
    } catch (err) {
      toast.error("Não foi possível marcar o contrato para não renovar", { description: errorMessage(err) });
    } finally {
      setRenewSaving(false);
    }
  }

  /** Contrato já vencido: marca a não renovação e roda o processamento para encerrá-lo na hora. */
  async function closeOverdueContract() {
    if (!renewTarget) return;
    const target = renewTarget;
    const endBR = target.end_date ? formatDateOnlyBR(target.end_date) : "—";
    const value = Number(target.monthly_value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
    // Encerra na hora: depois disso não há "desfazer" (undo_non_renewal só vale para contrato ativo).
    const ok = await ask({
      title: `Encerrar o contrato de ${target.professional?.full_name ?? "profissional não identificado"}?`,
      description: `Contrato de ${value} por mês, vencido em ${endBR}. O contrato passa a Encerrado agora, sem multa nem perda; não dá para desfazer por aqui.`,
      confirmLabel: "Encerrar contrato",
      destructive: true,
    });
    if (!ok) return;
    setRenewSaving(true);
    try {
      const { error } = await supabase.rpc("flag_non_renewal", {
        _contract_id: target.id,
        _reason: renewReason.trim() || undefined,
      });
      if (error) throw error;
    } catch (err) {
      toast.error("Não foi possível encerrar o contrato", { description: errorMessage(err) });
      setRenewSaving(false);
      return;
    }

    // Segunda etapa: o encerramento em si. Se falhar, a marcação já foi gravada e o
    // processamento diário conclui o encerramento.
    let closed = false;
    try {
      const { error } = await supabase.rpc("process_contract_renewals");
      if (error) throw error;
      const { data } = await supabase.from("contracts").select("status").eq("id", target.id).maybeSingle();
      closed = data?.status === "encerrado";
    } catch {
      closed = false;
    }

    setRenewTarget(null);
    await load();
    setRenewSaving(false);
    const who = target.professional?.full_name ?? "O contrato";
    if (closed) {
      toast.success("Contrato encerrado", {
        description: `${who}: o contrato não renova e saiu da lista de ativos.`,
      });
    } else {
      toast.warning("Contrato marcado para encerrar", {
        description: "Não conseguimos concluir o encerramento agora. Ele será concluído no próximo processamento diário.",
      });
    }
  }

  async function undoNonRenewal() {
    if (!renewTarget) return;
    setRenewSaving(true);
    try {
      const { error } = await supabase.rpc("undo_non_renewal", { _contract_id: renewTarget.id });
      if (error) throw error;
      toast.success("Renovação automática mantida", {
        description: "O contrato volta a renovar sozinho no vencimento.",
      });
      setRenewTarget(null);
      await load();
    } catch (err) {
      toast.error("Não foi possível desfazer", { description: errorMessage(err) });
    } finally {
      setRenewSaving(false);
    }
  }

  async function clearAgendaPending(contractId: string) {
    await supabase.from("contracts").update({ agenda_pending: false }).eq("id", contractId);
  }

  /** Gera as reservas do período renovado (só as que faltam), com a mesma prévia de conflitos. */
  async function generateAgenda(c: Contract) {
    if (!c.schedules || c.schedules.length === 0) {
      toast.error("Este contrato não tem grade de horários para gerar a agenda.");
      return;
    }
    setAgendaBusyId(c.id);
    try {
      const { data } = await supabase
        .from("contract_renewals")
        .select("new_start_date")
        .eq("contract_id", c.id)
        .order("created_at", { ascending: false })
        .limit(1);
      const from = (data?.[0]?.new_start_date as string | undefined) ?? c.start_date;
      await convertContractPrebookings(c.id, from, c.end_date);
      const plan = await planContractBookings({
        contract_id: c.id,
        professional_id: c.professional_id,
        start_date: from,
        end_date: c.end_date,
        schedules: c.schedules,
      });
      if (plan.toCreate.length === 0) {
        await clearAgendaPending(c.id);
        await syncContractPrebookings(c.id);
        toast.success("A agenda deste período já estava completa.");
        await load();
        return;
      }
      if (plan.conflicts.length > 0) {
        setGenPreview({ open: true, plan, contractId: c.id });
        return;
      }
      const res = await commitGenerationPlan(plan);
      await clearAgendaPending(c.id);
      await logAudit("contract.agenda_generated", c.id, { created: res.created, from });
      await syncContractPrebookings(c.id);
      toast.success("Agenda do novo período gerada", {
        description: `${res.created} reserva(s) criadas no calendário.`,
      });
      await load();
    } catch (err) {
      toast.error("Erro ao gerar a agenda", { description: errorMessage(err) });
    } finally {
      setAgendaBusyId(null);
    }
  }

  function addSchedule() {
    setSchedules((s) => [...s, {
      weekday: 1, room_id: rooms[0]?.id ?? "",
      start_time: "08:00", end_time: "09:00",
      _mode: "horario",
    }]);
  }
  function updateSchedule(idx: number, patch: Partial<LocalSchedule>) {
    setSchedules((s) => s.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  }
  function setRowMode(idx: number, mode: "horario" | "turno") {
    setSchedules((s) => s.map((row, i) => {
      if (i !== idx) return row;
      if (mode === "turno") {
        const k: ShiftKey = row._shift ?? "manha";
        const r = shiftDefs[k];
        return { ...row, _mode: "turno", _shift: k, start_time: r.start, end_time: r.end };
      }
      return { ...row, _mode: "horario" };
    }));
  }
  function setRowShift(idx: number, k: ShiftKey) {
    const r = shiftDefs[k];
    setSchedules((s) => s.map((row, i) =>
      i === idx ? { ...row, _mode: "turno", _shift: k, start_time: r.start, end_time: r.end } : row,
    ));
  }

  function removeSchedule(idx: number) {
    setSchedules((s) => s.filter((_, i) => i !== idx));
  }

  function validateSchedules(): string | null {
    for (const s of schedules) {
      if (!s.room_id) return "Selecione a sala em todas as linhas da grade.";
      if (!s.start_time || !s.end_time) return "Preencha início e fim em todas as linhas.";
      if (s.end_time <= s.start_time) return "Em cada linha, o horário final deve ser após o inicial.";
    }
    // overlap entre linhas no mesmo dia/sala
    for (let i = 0; i < schedules.length; i++) {
      for (let j = i + 1; j < schedules.length; j++) {
        const a = schedules[i], b = schedules[j];
        if (a.weekday === b.weekday && a.room_id === b.room_id) {
          if (!(a.end_time <= b.start_time || b.end_time <= a.start_time)) {
            return "Há sobreposição de horários no mesmo dia/sala dentro deste contrato.";
          }
        }
      }
    }
    return null;
  }

  async function persistSchedules(contractId: string) {
    await supabase.from("contract_schedules").delete().eq("contract_id", contractId);
    if (schedules.length === 0) return;
    const rows = schedules.map((s) => ({
      contract_id: contractId,
      room_id: s.room_id,
      weekday: s.weekday,
      start_time: s.start_time,
      end_time: s.end_time,
      // só envia a vigência quando existe, para não depender da coluna em contratos sem aditivo
      ...(s.valid_from ? { valid_from: s.valid_from } : {}),
      ...(s.addendum_id ? { addendum_id: s.addendum_id } : {}),
    }));
    const { error } = await supabase.from("contract_schedules").insert(rows);
    if (error) throw error;
  }

  function captureSignatureEvidence(contractId: string, signedAt: string, signerName: string): {
    signature_hash: string;
    signed_email: string | null;
    signed_user_agent: string;
  } {
    const signature_hash = buildReceiptAuthenticationCode(contractId, `${signedAt}|${signerName}`);
    const signed_email = user?.email ?? null;
    const signed_user_agent = navigator.userAgent.slice(0, 500);
    return { signature_hash, signed_email, signed_user_agent };
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form.professional_id || !form.start_date) {
      toast.error("Profissional e data de início são obrigatórios");
      return;
    }
    if (schedules.length === 0) {
      toast.error("Inclua ao menos um horário na grade (dia, sala, início, fim).");
      return;
    }
    const schedErr = validateSchedules();
    if (schedErr) { toast.error(schedErr); return; }

    setSaving(true);

    const signedAtIso = form.signed_at ? dateOnlyToLocalNoonISOString(form.signed_at) : null;
    const signerName = form.signed_by_name.trim();
    const isFirstSignature = signedAtIso && signerName && !editing?.signature_hash;

    // Capture evidence only on first signing
    let signatureEvidence: {
      signature_hash: string | null;
      signed_email: string | null;
      signed_user_agent: string | null;
    } = { signature_hash: null, signed_email: null, signed_user_agent: null };

    if (isFirstSignature) {
      const tmpId = editing?.id ?? crypto.randomUUID();
      signatureEvidence = captureSignatureEvidence(tmpId, signedAtIso, signerName);
    }

    const payload = {
      professional_id: form.professional_id,
      room_id: null,
      start_date: form.start_date,
      end_date: form.end_date || null,
      monthly_value: form.monthly_value ? Number(form.monthly_value) : 0,
      due_day: Math.min(28, Math.max(1, Number(form.due_day) || 5)),
      status: form.status,
      extra_clauses: form.extra_clauses.trim() || null,
      notes: form.notes.trim() || null,
      locador_name: form.locador_name.trim() || null,
      signed_by_name: signerName || null,
      signed_at: signedAtIso,
      template_id: form.template_id || null,
      ...(isFirstSignature ? signatureEvidence : {}),
    };



    try {
      let contractId: string;
      if (editing) {
        const { error } = await supabase.from("contracts").update(payload).eq("id", editing.id);
        if (error) throw error;
        contractId = editing.id;
      } else {
        // Contratos multi-sala não têm room_id direto: a vinculação de salas do
        // recebível depende de contract_schedules, que só é gravada a seguir
        // (persistSchedules). Por isso o INSERT sempre entra como "rascunho" —
        // se o status pedido for "ativo", a ativação real (e o trigger que gera
        // os recebíveis) só dispara depois que a grade já existe no banco.
        const { data, error } = await supabase
          .from("contracts")
          .insert({ ...payload, status: "rascunho" })
          .select("id")
          .single();
        if (error) throw error;
        contractId = data!.id;
      }
      await persistSchedules(contractId);

      if (!editing && form.status === "ativo") {
        const { error: activErr } = await supabase
          .from("contracts")
          .update({ status: "ativo" })
          .eq("id", contractId);
        if (activErr) throw activErr;
      }

      // Pré-reservas: as do período que passou a valer viram reservas; as do próximo período são atualizadas.
      if (form.status === "ativo") {
        await convertContractPrebookings(contractId, form.start_date, form.end_date || null);
      }
      await syncContractPrebookings(contractId);

      // Se ativo, prepara geração de bookings com prévia de conflitos
      if (form.status === "ativo") {
        const plan = await planContractBookings({
          contract_id: contractId,
          professional_id: form.professional_id,
          start_date: form.start_date,
          end_date: form.end_date || null,
          schedules,
        });

        if (plan.toCreate.length === 0) {
          toast.success(editing ? "Contrato atualizado" : "Contrato criado", {
            description: "Nenhuma reserva nova a gerar.",
          });
          await logAudit(editing ? "contract.update" : "contract.create", contractId);
          setOpen(false);
          load();
        } else if (plan.conflicts.length > 0) {
          // pedir confirmação
          setGenPreview({ open: true, plan, contractId });
          await logAudit(editing ? "contract.update" : "contract.create", contractId);
        } else {
          const res = await commitGenerationPlan(plan);
          toast.success(editing ? "Contrato atualizado" : "Contrato criado", {
            description: `${res.created} reserva(s) geradas no calendário.`,
          });
          await logAudit(editing ? "contract.update" : "contract.create", contractId, { generated: res.created });
          setOpen(false);
          load();
        }
      } else {
        toast.success(editing ? "Contrato atualizado" : "Contrato criado");
        await logAudit(editing ? "contract.update" : "contract.create", contractId);
        setOpen(false);
        load();
      }
    } catch (err) {
      const msg = err instanceof Error
        ? err.message
        : typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      toast.error("Erro ao salvar", { description: msg });
    } finally {
      setSaving(false);
    }
  }

  async function confirmGeneration(force: boolean) {
    if (!genPreview.plan) return;
    if (!force) {
      setGenPreview({ open: false, plan: null, contractId: null });
      setOpen(false);
      load();
      return;
    }
    try {
      const res = await commitGenerationPlan(genPreview.plan);
      if (genPreview.contractId) await clearAgendaPending(genPreview.contractId);
      toast.success("Reservas geradas", {
        description: `${res.created} criadas • ${res.conflictsRegistered} conflitos registrados para resolução em /conflitos.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error("Erro ao gerar reservas", { description: msg });
    } finally {
      setGenPreview({ open: false, plan: null, contractId: null });
      setOpen(false);
      load();
    }
  }

  async function openAttachments(c: Contract) {
    setAttachContract(c);
    setAttachOpen(true);
    const { data, error } = await supabase
      .from("contract_attachments").select("*")
      .eq("professional_id", c.professional_id)
      .order("created_at", { ascending: false });
    if (error) toast.error("Erro ao carregar anexos", { description: error.message });
    setAttachments((data as Attachment[]) ?? []);
  }
  async function refreshAttachments(professionalId: string) {
    const { data } = await supabase
      .from("contract_attachments").select("*")
      .eq("professional_id", professionalId)
      .order("created_at", { ascending: false });
    setAttachments((data as Attachment[]) ?? []);
  }
  async function uploadFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !attachContract) return;
    setUploading(true);
    const { data: { user } } = await supabase.auth.getUser();
    const path = `${attachContract.professional_id}/${Date.now()}-${file.name}`;
    const up = await supabase.storage.from("contract-attachments").upload(path, file);
    if (up.error) {
      setUploading(false);
      toast.error("Erro no upload", { description: up.error.message });
      return;
    }
    const ins = await supabase.from("contract_attachments").insert({
      professional_id: attachContract.professional_id,
      contract_id: attachContract.id,
      file_name: file.name, file_path: path,
      mime_type: file.type, size_bytes: file.size,
      uploaded_by: user?.id ?? null,
    });
    setUploading(false);
    e.target.value = "";
    if (ins.error) { toast.error("Erro ao registrar anexo", { description: ins.error.message }); return; }
    toast.success("Anexo enviado");
    await logAudit("contract.attachment_upload", attachContract.id, { file: file.name });
    refreshAttachments(attachContract.professional_id);
  }
  async function downloadAttachment(a: Attachment) {
    const { data, error } = await supabase.storage
      .from("contract-attachments").createSignedUrl(a.file_path, 60);
    if (error || !data) { toast.error("Erro ao gerar link", { description: error?.message }); return; }
    window.open(data.signedUrl, "_blank");
  }
  async function deleteAttachment(a: Attachment) {
    const ok = await ask({
      title: "Remover este anexo?",
      description: `O arquivo "${a.file_name}" será apagado do contrato.`,
      confirmLabel: "Remover",
      destructive: true,
    });
    if (!ok) return;
    const s = await supabase.storage.from("contract-attachments").remove([a.file_path]);
    if (s.error) return toast.error("Erro ao remover arquivo", { description: s.error.message });
    const d = await supabase.from("contract_attachments").delete().eq("id", a.id);
    if (d.error) return toast.error("Erro", { description: d.error.message });
    toast.success("Anexo removido");
    await logAudit("contract.attachment_delete", attachContract?.id, { file: a.file_name });
    if (attachContract) refreshAttachments(attachContract.professional_id);
  }


  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const minV = minValueFilter ? Number(minValueFilter) : null;
    const maxV = maxValueFilter ? Number(maxValueFilter) : null;
    return contracts.filter((c) => {
      if (statusFilter !== "todos" && c.status !== statusFilter) return false;
      if (renewalFilter === "a_vencer" && getRenewalInfo(c)?.kind !== "pendente") return false;
      if (renewalFilter === "vencidos" && getRenewalInfo(c)?.kind !== "atrasado") return false;
      if (renewalFilter === "agenda" && !c.agenda_pending) return false;
      if (roomFilter !== "todos") {
        if (!(c.schedules ?? []).some((s) => s.room_id === roomFilter)) return false;
      }
      if (startMonthFilter !== "todos") {
        if (getMonthIndexFromDateOnly(c.start_date) + 1 !== Number(startMonthFilter)) return false;
      }
      if (startYearFilter !== "todos") {
        if (getYearFromDateOnly(c.start_date) !== Number(startYearFilter)) return false;
      }
      if (endMonthFilter !== "todos") {
        if (!c.end_date) return false;
        if (getMonthIndexFromDateOnly(c.end_date) + 1 !== Number(endMonthFilter)) return false;
      }
      if (endYearFilter !== "todos") {
        if (!c.end_date) return false;
        if (getYearFromDateOnly(c.end_date) !== Number(endYearFilter)) return false;
      }
      const mv = Number(c.monthly_value ?? 0);
      if (minV !== null && !Number.isNaN(minV) && mv < minV) return false;
      if (maxV !== null && !Number.isNaN(maxV) && mv > maxV) return false;
      if (q) {
        const profMatch = (c.professional?.full_name ?? "").toLowerCase().includes(q);
        const statusMatch = c.status.toLowerCase().includes(q);
        const roomMatch = (c.schedules ?? []).some((s) =>
          (roomMap.get(s.room_id)?.name ?? "").toLowerCase().includes(q),
        );
        if (!profMatch && !statusMatch && !roomMatch) return false;
      }
      return true;
    });
  }, [contracts, search, statusFilter, renewalFilter, roomFilter, startMonthFilter, startYearFilter, endMonthFilter, endYearFilter, minValueFilter, maxValueFilter, roomMap]);

  // Pendências de renovação. Vencidos e a vencer são coisas diferentes: quem a vencer renova sozinho
  // se nada for feito; quem já venceu e continua ativo não renova e precisa de decisão.
  const overdueCount = useMemo(
    () => contracts.filter((c) => getRenewalInfo(c)?.kind === "atrasado").length,
    [contracts],
  );
  const upcomingCount = useMemo(
    () => contracts.filter((c) => getRenewalInfo(c)?.kind === "pendente").length,
    [contracts],
  );
  const agendaPendingCount = useMemo(
    () => contracts.filter((c) => c.status === "ativo" && c.agenda_pending).length,
    [contracts],
  );

  // Se o último contrato da pendência foi resolvido, o filtro some junto com a faixa: volta para "todos".
  useEffect(() => {
    if (loading) return;
    if (
      (renewalFilter === "vencidos" && overdueCount === 0) ||
      (renewalFilter === "a_vencer" && upcomingCount === 0) ||
      (renewalFilter === "agenda" && agendaPendingCount === 0)
    ) {
      setRenewalFilter("todos");
    }
  }, [loading, renewalFilter, overdueCount, upcomingCount, agendaPendingCount]);

  const tableSort = useTableSort<Contract>("contratos", {
    profissional: (c) => c.professional?.full_name,
    salas: (c) => summarizeSchedules(c.schedules),
    vigencia: (c) => c.start_date,
    valor: (c) => Number(c.monthly_value),
    status: (c) => CONTRACT_STATUS_ORDER.indexOf(c.status),
  });
  const sortedContracts = tableSort.apply(filtered);

  type GenConflict = NonNullable<typeof genPreview.plan>["conflicts"][number];
  const genConflictSort = useTableSort<GenConflict>("contratos.ocorrencias", {
    data: (c) => c.date,
    sala: (c) => roomMap.get(c.schedule.room_id)?.name,
    horario: (c) => c.schedule.start_time,
  });

  const attachmentSort = useTableSort<Attachment>("contratos.anexos", {
    arquivo: (a) => a.file_name,
    enviado: (a) => a.created_at,
  });

  const availableYears = useMemo(() => {
    const set = new Set<number>();
    for (const c of contracts) {
      if (c.start_date) set.add(getYearFromDateOnly(c.start_date));
      if (c.end_date) set.add(getYearFromDateOnly(c.end_date));
    }
    return Array.from(set).sort((a, b) => b - a);
  }, [contracts]);

  const MONTHS = [
    "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
    "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro",
  ];

  function clearFilters() {
    setSearch("");
    setStatusFilter(DEFAULT_STATUS_FILTER);
    setRenewalFilter("todos");
    setRoomFilter("todos");
    setStartMonthFilter("todos");
    setStartYearFilter("todos");
    setEndMonthFilter("todos");
    setEndYearFilter("todos");
    setMinValueFilter("");
    setMaxValueFilter("");
  }

  function summarizeSchedules(list: ScheduleRow[] | undefined) {
    if (!list || list.length === 0) return "—";
    const byRoom = new Map<string, ScheduleRow[]>();
    for (const s of list) {
      const arr = byRoom.get(s.room_id) ?? [];
      arr.push(s); byRoom.set(s.room_id, arr);
    }
    const parts: string[] = [];
    for (const [roomId, rows] of byRoom) {
      const room = roomMap.get(roomId)?.name ?? "Sala";
      const days = rows.map((r) => WEEKDAY_LABELS[r.weekday]).join("/");
      parts.push(`${room} (${days})`);
    }
    return parts.join(" • ");
  }

  function detailSchedules(list: ScheduleRow[] | undefined) {
    if (!list || list.length === 0) return "—";
    return list.map((s) => {
      const room = roomMap.get(s.room_id)?.name ?? "Sala";
      const day = WEEKDAY_LABELS[s.weekday];
      const from = s.valid_from ? ` (a partir de ${formatDateOnlyBR(s.valid_from)})` : "";
      return `${day} - ${s.start_time.slice(0, 5)} às ${s.end_time.slice(0, 5)} - ${room}${from}`;
    }).join("\n");
  }

  /** PDF sem assinatura digital, gerado no navegador (minuta). */
  async function downloadDraftPdf(c: Contract) {
    const data = contractPdfData(c);
    if (!data) { toast.error("Dados incompletos para gerar o PDF"); return; }
    try {
      await generateContractPdf(data);
      await logAudit("contract.pdf_download", c.id, { assinatura: "nenhuma" });
    } catch (err) {
      toast.error("Erro ao gerar PDF", { description: errorMessage(err) });
    }
  }

  /**
   * "Baixar PDF": entrega o arquivo já assinado pelo profissional; senão, para o
   * gestor e com o contrato ativo, o PDF assinado com o certificado da empresa.
   * Nos demais casos, o PDF de sempre.
   */
  async function downloadContractPdf(c: Contract) {
    const data = contractPdfData(c);
    if (!data) { toast.error("Dados incompletos para gerar o PDF"); return; }
    if (pdfBusy.current.has(c.id)) return;
    pdfBusy.current.add(c.id);
    const progress = toast.loading("Preparando o PDF…");
    try {
      let problem: string | null = null;
      try {
        const stored = await downloadSignedDocument(c.id, null);
        if (stored) {
          const when = stored.signedAt ? ` em ${new Date(stored.signedAt).toLocaleDateString("pt-BR")}` : "";
          toast.success("Baixando a versão assinada pelo profissional", {
            description: canEdit
              ? `Assinada${when}. Mudanças feitas depois não aparecem nela; para os dados atuais, use "Baixar sem assinatura (minuta)".`
              : `Assinada${when}.`,
          });
          await logAudit("contract.pdf_download", c.id, { assinatura: "profissional" });
          return;
        }
        if (canEdit && c.status === "ativo") {
          const result = await requestCompanySignature(c.id, null, await buildContractSnapshot(data));
          if (result.kind === "signed") {
            saveBlob(result.blob, result.fileName);
            toast.success("PDF assinado com o certificado da empresa");
            await logAudit("contract.pdf_download", c.id, { assinatura: "empresa" });
            return;
          }
          if (result.kind === "failed") problem = result.message;
        }
      } catch (err) {
        problem = errorMessage(err);
      }
      if (problem) {
        toast.dismiss(progress);
        const ok = await ask({
          title: "Não foi possível baixar o PDF assinado",
          description: `${problem} Deseja baixar sem assinatura?`,
          confirmLabel: "Baixar sem assinatura",
        });
        if (!ok) return;
      }
      await downloadDraftPdf(c);
    } finally {
      toast.dismiss(progress);
      pdfBusy.current.delete(c.id);
    }
  }

  /** Ações de um contrato, usadas pela linha da tabela e pelo cartão do celular. */
  function contractActions(c: Contract): RowAction[] {
    const list: RowAction[] = [
      { key: "pdf", label: "Baixar PDF", icon: FileDown, onSelect: () => void downloadContractPdf(c) },
      { key: "anexos", label: "Anexos", icon: Paperclip, onSelect: () => openAttachments(c) },
    ];
    if (canEdit) {
      list.push({
        key: "minuta", label: "Baixar sem assinatura (minuta)", shortLabel: "Minuta",
        icon: FileText, menuOnly: true, onSelect: () => void downloadDraftPdf(c),
      });
    }
    if (canEdit && (c.status === "ativo" || c.status === "rascunho")) {
      list.push({
        key: "assinatura", label: "Assinatura pelo celular", shortLabel: "Assinatura",
        icon: PenLine, onSelect: () => setSignatureContract(c),
      });
    }
    if (canEdit && c.status === "ativo") {
      list.push({
        key: "aditivo", label: "Aditivo contratual (reajuste, turnos e salas)", shortLabel: "Aditivo",
        icon: TrendingUp, onSelect: () => openAddendum(c),
      });
    }
    if (canEdit) {
      list.push({ key: "editar", label: "Editar", icon: Pencil, onSelect: () => openEdit(c) });
    }
    if (canEdit && c.status !== "cancelado") {
      list.push({
        key: "cancelar", label: "Cancelar contrato", icon: Ban, destructive: true,
        onSelect: () => openCancelContract(c),
      });
    }
    if (canEdit) {
      list.push({
        key: "excluir", label: "Excluir contrato", icon: Trash2, destructive: true,
        onSelect: () => openDeleteContract(c),
      });
    }
    return list;
  }

  function renewalChips(c: Contract) {
    return (
      <RenewalChips
        contract={c}
        canEdit={canEdit}
        agendaBusy={agendaBusyId === c.id}
        pendingAddendum={pendingAddenda.get(c.id)}
        onDecide={() => openRenewal(c)}
        onGenerateAgenda={() => generateAgenda(c)}
        onOpenAddendum={() => openAddendum(c)}
      />
    );
  }

  // conta só o que foi mudado em relação ao padrão com que a tela abre
  const activeFilterCount = [
    statusFilter !== DEFAULT_STATUS_FILTER,
    roomFilter !== "todos",
    startMonthFilter !== "todos",
    startYearFilter !== "todos",
    endMonthFilter !== "todos",
    endYearFilter !== "todos",
    minValueFilter !== "",
    maxValueFilter !== "",
  ].filter(Boolean).length;
  const hiddenOnMobile = filtersOpen ? "" : "max-md:hidden";


  const addendumLive = addendumContract
    ? (contracts.find((x) => x.id === addendumContract.id) ?? addendumContract)
    : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-serif text-3xl">Contratos</h1>
          <p className="text-muted-foreground">
            Contratos com grade multi-sala, geração automática de reservas e detecção de conflitos.
          </p>
        </div>
        {canEdit && (
          <Button onClick={openNew} disabled={professionals.length === 0 || rooms.length === 0}>
            <Plus className="mr-2 h-4 w-4" /> Novo contrato
          </Button>
        )}
      </div>

      {professionals.length === 0 && (
        <Card><CardContent className="p-4 text-sm text-muted-foreground">
          Cadastre ao menos um profissional ativo para emitir contratos.
        </CardContent></Card>
      )}

      {canEdit && (overdueCount > 0 || upcomingCount > 0 || agendaPendingCount > 0) && (
        <div className="space-y-3">
          {overdueCount > 0 && (
            <div
              role="status"
              className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-foreground"
            >
              <AlertTriangle className="h-5 w-5 shrink-0 text-destructive" aria-hidden="true" />
              <p className="min-w-[14rem] flex-1 text-sm">
                <span className="font-medium">
                  {overdueCount === 1
                    ? "1 contrato vencido e ainda ativo: precisa de decisão."
                    : `${overdueCount} contratos vencidos e ainda ativos: precisam de decisão.`}
                </span>{" "}
                Edite as datas para manter ou encerre o contrato.
              </p>
              <Button
                size="sm"
                className="max-md:min-h-11"
                variant={renewalFilter === "vencidos" ? "default" : "outline"}
                aria-pressed={renewalFilter === "vencidos"}
                onClick={() => setRenewalFilter(renewalFilter === "vencidos" ? "todos" : "vencidos")}
              >
                {renewalFilter === "vencidos" ? "Mostrar todos" : "Ver vencidos"}
              </Button>
            </div>
          )}
          {(upcomingCount > 0 || agendaPendingCount > 0) && (
            <div
              role="status"
              className="space-y-3 rounded-xl border border-warning/50 bg-warning/10 px-4 py-3"
            >
              {upcomingCount > 0 && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
                  <CalendarClock className="h-5 w-5 shrink-0 text-warning-ink" aria-hidden="true" />
                  <p className="min-w-[14rem] flex-1 text-sm">
                    <span className="font-medium">
                      {upcomingCount === 1
                        ? `1 contrato vence em até ${RENEWAL_WINDOW_DAYS} dias:`
                        : `${upcomingCount} contratos vencem em até ${RENEWAL_WINDOW_DAYS} dias:`}
                    </span>{" "}
                    <span className="text-muted-foreground">
                      {upcomingCount === 1 ? "renova sozinho" : "renovam sozinhos"} se nada for feito.
                    </span>
                  </p>
                  <Button
                    size="sm"
                    className="max-md:min-h-11"
                    variant={renewalFilter === "a_vencer" ? "default" : "outline"}
                    aria-pressed={renewalFilter === "a_vencer"}
                    onClick={() => setRenewalFilter(renewalFilter === "a_vencer" ? "todos" : "a_vencer")}
                  >
                    {renewalFilter === "a_vencer" ? "Mostrar todos" : "Ver contratos a vencer"}
                  </Button>
                </div>
              )}
              {agendaPendingCount > 0 && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
                  <CalendarPlus className="h-5 w-5 shrink-0 text-warning-ink" aria-hidden="true" />
                  <p className="min-w-[14rem] flex-1 text-sm">
                    <span className="font-medium">
                      {agendaPendingCount} {agendaPendingCount === 1 ? "contrato renovado aguarda" : "contratos renovados aguardam"} a geração da agenda.
                    </span>
                  </p>
                  <Button
                    size="sm"
                    className="max-md:min-h-11"
                    variant={renewalFilter === "agenda" ? "default" : "outline"}
                    aria-pressed={renewalFilter === "agenda"}
                    onClick={() => setRenewalFilter(renewalFilter === "agenda" ? "todos" : "agenda")}
                  >
                    {renewalFilter === "agenda" ? "Mostrar todos" : "Ver agendas pendentes"}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* No celular o cartão externo some, para os cartões da lista não ficarem aninhados. */}
      <Card className="max-md:border-0 max-md:bg-transparent max-md:shadow-none">
        <CardContent className="space-y-4 p-4 max-md:p-0">
          <div className="grid gap-3 md:grid-cols-3">
            <div className="flex gap-2 md:contents">
              <div className="relative min-w-0 flex-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  placeholder="Buscar contrato..."
                  aria-label="Buscar por profissional, sala ou status"
                  className="pl-9" value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <FiltersToggle
                count={activeFilterCount} open={filtersOpen}
                onToggle={() => setFiltersOpen((v) => !v)}
                controls="contratos-filtro-status contratos-filtro-sala contratos-filtro-datas contratos-filtro-valores"
              />
            </div>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger id="contratos-filtro-status" aria-label="Status" className={hiddenOnMobile}><SelectValue placeholder="Status" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Todos os status</SelectItem>
                <SelectItem value="rascunho">Rascunho</SelectItem>
                <SelectItem value="ativo">Ativo</SelectItem>
                <SelectItem value="encerrado">Encerrado</SelectItem>
                <SelectItem value="cancelado">Cancelado</SelectItem>
              </SelectContent>
            </Select>
            <Select value={roomFilter} onValueChange={setRoomFilter}>
              <SelectTrigger id="contratos-filtro-sala" aria-label="Sala" className={hiddenOnMobile}><SelectValue placeholder="Sala" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Todas as salas</SelectItem>
                {rooms.map((r) => (
                  <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div id="contratos-filtro-datas" className={cn("grid grid-cols-2 gap-2 md:grid-cols-4 md:gap-3", hiddenOnMobile)}>
            <Select value={startMonthFilter} onValueChange={setStartMonthFilter}>
              <SelectTrigger><SelectValue placeholder="Mês início" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Mês início (todos)</SelectItem>
                {MONTHS.map((m, i) => (
                  <SelectItem key={m} value={String(i + 1)}>{m}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={startYearFilter} onValueChange={setStartYearFilter}>
              <SelectTrigger><SelectValue placeholder="Ano início" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Ano início (todos)</SelectItem>
                {availableYears.map((y) => (
                  <SelectItem key={y} value={String(y)}>{y}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={endMonthFilter} onValueChange={setEndMonthFilter}>
              <SelectTrigger><SelectValue placeholder="Mês fim" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Mês fim (todos)</SelectItem>
                {MONTHS.map((m, i) => (
                  <SelectItem key={m} value={String(i + 1)}>{m}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={endYearFilter} onValueChange={setEndYearFilter}>
              <SelectTrigger><SelectValue placeholder="Ano fim" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="todos">Ano fim (todos)</SelectItem>
                {availableYears.map((y) => (
                  <SelectItem key={y} value={String(y)}>{y}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div id="contratos-filtro-valores" className={cn("grid grid-cols-2 gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end", hiddenOnMobile)}>
            <div>
              <Label htmlFor="f-valor-minimo-r" className="text-xs text-muted-foreground">Valor mínimo (R$)</Label>
              <Input id="f-valor-minimo-r"
                type="number" min="0" step="0.01" inputMode="decimal"
                placeholder="0,00"
                value={minValueFilter}
                onChange={(e) => setMinValueFilter(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="f-valor-maximo-r" className="text-xs text-muted-foreground">Valor máximo (R$)</Label>
              <Input id="f-valor-maximo-r"
                type="number" min="0" step="0.01" inputMode="decimal"
                placeholder="0,00"
                value={maxValueFilter}
                onChange={(e) => setMaxValueFilter(e.target.value)}
              />
            </div>
            <Button variant="outline" className="max-md:col-span-2" onClick={clearFilters}>
              <X className="mr-2 h-4 w-4" /> Limpar filtros
            </Button>
          </div>

          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              Exibindo {filtered.length} de {contracts.length} contratos
            </p>
            <div className="md:hidden">
              <CardSort
                sort={tableSort} label="Ordenar contratos por"
                options={[
                  { value: "profissional", label: "Por profissional" },
                  { value: "salas", label: "Por salas" },
                  { value: "vigencia", label: "Por vigência" },
                  { value: "valor", label: "Por valor" },
                  { value: "status", label: "Por status" },
                ]}
              />
            </div>
          </div>

          {/* Celular: um cartão por contrato */}
          <ul className="space-y-3 md:hidden">
            {loading ? (
              <li className="rounded-xl border bg-card p-6 text-center text-sm text-muted-foreground">Carregando...</li>
            ) : filtered.length === 0 ? (
              <li className="rounded-xl border bg-card p-6 text-center text-sm text-muted-foreground">Nenhum contrato encontrado.</li>
            ) : sortedContracts.map((c) => {
              const name = c.professional?.full_name ?? "—";
              return (
                <li key={c.id} className="space-y-3 rounded-xl border bg-card p-3 text-card-foreground shadow">
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <h2 className="min-w-0 break-words font-sans text-base font-semibold">{name}</h2>
                      <Badge variant={statusVariant[c.status] ?? "secondary"} className="shrink-0 whitespace-nowrap">
                        {labelOf(CONTRACT_STATUS_LABELS, c.status)}
                      </Badge>
                    </div>
                    <p className="break-words text-sm text-muted-foreground">{summarizeSchedules(c.schedules)}</p>
                  </div>
                  <div>
                    <dl className="flex flex-wrap justify-between gap-x-3 gap-y-2 text-sm tabular-nums">
                      <div>
                        <dt className="text-xs text-muted-foreground">Vigência</dt>
                        <dd>
                          {formatDateOnlyBR(c.start_date)}
                          {c.end_date && <> – {formatDateOnlyBR(c.end_date)}</>}
                        </dd>
                      </div>
                      <div className="ml-auto text-right">
                        <dt className="text-xs text-muted-foreground">Valor mensal</dt>
                        <dd className="font-semibold">
                          {Number(c.monthly_value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}
                        </dd>
                      </div>
                    </dl>
                    {renewalChips(c)}
                  </div>
                  <CardActions
                    actions={contractActions(c)} subject={name}
                    preferred={["assinatura", "aditivo", "editar", "pdf", "anexos"]}
                  />
                </li>
              );
            })}
          </ul>

          <div className="rounded-md border max-md:hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableTableHead sort={tableSort} column="profissional">Profissional</SortableTableHead>
                  <SortableTableHead sort={tableSort} column="salas">Salas / dias</SortableTableHead>
                  <SortableTableHead sort={tableSort} column="vigencia">Vigência</SortableTableHead>
                  <SortableTableHead sort={tableSort} column="valor">Valor mensal</SortableTableHead>
                  <SortableTableHead sort={tableSort} column="status">Status</SortableTableHead>
                  <TableHead className="text-right">Ações</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading ? (
                  <TableRow><TableCell colSpan={6} className="py-8 text-center text-muted-foreground">Carregando...</TableCell></TableRow>
                ) : filtered.length === 0 ? (
                  <TableRow><TableCell colSpan={6} className="py-8 text-center text-muted-foreground">Nenhum contrato encontrado.</TableCell></TableRow>
                ) : sortedContracts.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="font-medium">{c.professional?.full_name ?? "—"}</TableCell>
                    <TableCell className="text-sm">{summarizeSchedules(c.schedules)}</TableCell>
                    <TableCell className="text-sm">
                      <div>
                        {formatDateOnlyBR(c.start_date)}
                        {c.end_date && <> – {formatDateOnlyBR(c.end_date)}</>}
                      </div>
                      {renewalChips(c)}
                    </TableCell>
                    <TableCell>
                      {Number(c.monthly_value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}
                    </TableCell>
                    <TableCell>
                      <Badge variant={statusVariant[c.status] ?? "secondary"}>{labelOf(CONTRACT_STATUS_LABELS, c.status)}</Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <TableRowActions actions={contractActions(c)} subject={c.professional?.full_name ?? "contrato"} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {/* Form dialog */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-serif text-2xl">
              {editing ? "Editar contrato" : "Novo contrato"}
            </DialogTitle>
            <DialogDescription>
              Defina a grade de horários (cada linha = dia da semana + sala + faixa de horário).
              Ao salvar como "Ativo", as reservas até a data fim do contrato são geradas no calendário.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={save} className="space-y-6">
            {/* Partes */}
            <section className="space-y-4">
              <h3 className="font-serif text-lg">Profissional</h3>
              <div className="space-y-2">
                <Label htmlFor="f-profissional-locatario">Profissional (locatário) *</Label>
                <Select
                  value={form.professional_id}
                  onValueChange={(v) => setForm({ ...form, professional_id: v })}
                  disabled={!!editing}
                >
                  <SelectTrigger id="f-profissional-locatario"><SelectValue placeholder="Selecione..." /></SelectTrigger>
                  <SelectContent>
                    {professionals.map((p) => (
                      <SelectItem key={p.id} value={p.id}>{p.full_name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {selectedProfessional && (
                <div className="rounded-md border bg-muted/40 p-3 text-sm">
                  <div className="font-medium">{selectedProfessional.full_name}</div>
                  <div className="text-muted-foreground">
                    {selectedProfessional.specialty ?? "—"}
                    {selectedProfessional.registry && <> • {selectedProfessional.registry}</>}
                    {selectedProfessional.cpf && <> • CPF {selectedProfessional.cpf}</>}
                  </div>
                </div>
              )}
            </section>

            {editing?.status === "ativo" && (
              <div role="note" className="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
                <TrendingUp className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <p>
                  <strong>Contrato ativo.</strong> Para mudar o valor mensal ou incluir horários e salas, use o
                  <strong> aditivo</strong> (ícone de gráfico na lista de contratos): ele registra a alteração,
                  atualiza os recebíveis e gera o documento. Editar aqui muda o contrato sem deixar esse registro.
                </p>
              </div>
            )}

            {/* Grade de horários */}
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-serif text-lg">Grade de horários *</h3>
                <Button type="button" variant="outline" size="sm" onClick={addSchedule} disabled={rooms.length === 0}>
                  <Plus className="mr-2 h-4 w-4" /> Adicionar linha
                </Button>
              </div>

              {/* Resumo geral */}
              {schedules.length > 0 && (
                <div
                  className={cn(
                    "rounded-md border px-3 py-2 text-xs",
                    totalRowConflicts > 0
                      ? "border-destructive/40 bg-destructive/5 text-destructive"
                      : "border-success/40 bg-success/10 text-success-ink",
                  )}
                >
                  {loadingBusy
                    ? "Verificando conflitos com outros contratos e avulsos..."
                    : totalRowConflicts > 0
                      ? `${totalRowConflicts} conflito(s) detectado(s) em ${rowsWithConflict} linha(s). É possível salvar mesmo assim — as ocorrências ficarão marcadas como conflito para ajuste em /conflitos.`
                      : "Nenhum conflito detectado na grade (verificação nos próximos 90 dias)."}
                </div>
              )}

              {schedules.length === 0 ? (
                <div className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
                  Nenhum horário adicionado. Clique em "Adicionar linha" para definir dia, sala e faixa de horário.
                </div>
              ) : (
                <div className="space-y-2">
                  {schedules.map((s, i) => {
                    const rowConflicts = conflictsByRow[i] ?? [];
                    const hasConflict = rowConflicts.length > 0;
                    const suggestion = hasConflict
                      ? suggestAlternatives(s, i, schedules, busySlots, rooms)
                      : { alternativeRooms: [], alternativeStart: null };
                    return (
                      <div
                        key={i}
                        className={cn(
                          "rounded-md border p-3",
                          hasConflict ? "border-destructive bg-destructive/5" : "",
                        )}
                      >
                        <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-12">
                          <div className="col-span-1 space-y-1 sm:col-span-2">
                            <Label htmlFor={`f-dia-${i}`} className="text-xs">Dia</Label>
                            <Select
                              value={String(s.weekday)}
                              onValueChange={(v) => updateSchedule(i, { weekday: Number(v) })}
                            >
                              <SelectTrigger id={`f-dia-${i}`}><SelectValue /></SelectTrigger>
                              <SelectContent>
                                {WEEKDAY_LABELS.map((lbl, idx) => (
                                  <SelectItem key={idx} value={String(idx)}>{lbl}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="col-span-1 space-y-1 sm:col-span-3">
                            <Label htmlFor={`f-sala-${i}`} className="text-xs">Sala</Label>
                            <Select value={s.room_id} onValueChange={(v) => updateSchedule(i, { room_id: v })}>
                              <SelectTrigger id={`f-sala-${i}`}><SelectValue placeholder="Selecione" /></SelectTrigger>
                              <SelectContent>
                                {rooms.filter((r) => r.active).map((r) => (
                                  <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="col-span-1 space-y-1 sm:col-span-2">
                            <Label htmlFor={`f-tipo-${i}`} className="text-xs">Tipo</Label>
                            <Select
                              value={s._mode ?? "horario"}
                              onValueChange={(v) => setRowMode(i, v as "horario" | "turno")}
                            >
                              <SelectTrigger id={`f-tipo-${i}`}><SelectValue /></SelectTrigger>
                              <SelectContent>
                                <SelectItem value="horario">Horário</SelectItem>
                                <SelectItem value="turno">Turno</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          {s._mode === "turno" ? (
                            <div className="col-span-1 space-y-1 sm:col-span-4">
                              <Label htmlFor={`f-turno-${i}`} className="text-xs">Turno</Label>
                              <Select
                                value={s._shift ?? "manha"}
                                onValueChange={(v) => setRowShift(i, v as ShiftKey)}
                              >
                                <SelectTrigger id={`f-turno-${i}`}><SelectValue /></SelectTrigger>
                                <SelectContent>
                                  {(["manha", "tarde", "noite"] as ShiftKey[]).map((k) => (
                                    <SelectItem key={k} value={k}>
                                      {SHIFT_LABELS[k]} ({shiftDefs[k].start}–{shiftDefs[k].end})
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          ) : (
                            <>
                              <div className="col-span-1 space-y-1 sm:col-span-2">
                                <Label htmlFor={`f-inicio-${i}`} className="text-xs">Início</Label>
                                <Input id={`f-inicio-${i}`} type="time" value={s.start_time}
                                  onChange={(e) => updateSchedule(i, { start_time: e.target.value })} />
                              </div>
                              <div className="col-span-1 space-y-1 sm:col-span-2">
                                <Label htmlFor={`f-fim-${i}`} className="text-xs">Fim</Label>
                                <Input id={`f-fim-${i}`} type="time" value={s.end_time}
                                  onChange={(e) => updateSchedule(i, { end_time: e.target.value })} />
                              </div>
                            </>
                          )}
                          <div className="col-span-2 flex justify-end sm:col-span-1">
                            <Button type="button" variant="ghost" size="icon" onClick={() => removeSchedule(i)} title="Remover">
                              <X className="h-4 w-4" />
                            </Button>
                          </div>
                        </div>


                        {/* Mini timeline do dia/sala */}
                        {s.room_id && s.start_time && s.end_time && tm(s.end_time) > tm(s.start_time) && (
                          <ScheduleTimeline
                            weekday={s.weekday}
                            roomId={s.room_id}
                            startMin={tm(s.start_time)}
                            endMin={tm(s.end_time)}
                            busy={busySlots}
                            otherRows={schedules.filter((_, idx) => idx !== i)}
                            hasConflict={hasConflict}
                          />
                        )}

                        {/* Badges com quem conflita + sugestões */}
                        {hasConflict && (
                          <div className="mt-2 space-y-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <AlertTriangle className="h-4 w-4 text-destructive" />
                              <span className="text-xs font-medium text-destructive">Conflita com:</span>
                              <TooltipProvider delayDuration={150}>
                                {rowConflicts.map((c, idx) => (
                                  <Tooltip key={idx}>
                                    <TooltipTrigger asChild>
                                      <Badge variant="destructive" className="cursor-help capitalize">
                                        {c.label}
                                      </Badge>
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      {c.start_min !== undefined && c.end_min !== undefined
                                        ? `${fromMin(c.start_min)}–${fromMin(c.end_min)} • ${c.kind}`
                                        : c.kind}
                                    </TooltipContent>
                                  </Tooltip>
                                ))}
                              </TooltipProvider>
                            </div>
                            {(suggestion.alternativeRooms.length > 0 || suggestion.alternativeStart) && (
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="text-muted-foreground">Sugestões:</span>
                                {suggestion.alternativeRooms.map((r) => (
                                  <Button
                                    key={r.id} type="button" size="sm" variant="outline"
                                    className="h-7 px-2 text-xs"
                                    onClick={() => updateSchedule(i, { room_id: r.id })}
                                  >
                                    Trocar para {r.name}
                                  </Button>
                                ))}
                                {suggestion.alternativeStart && (
                                  <Button
                                    type="button" size="sm" variant="outline" className="h-7 px-2 text-xs"
                                    onClick={() => {
                                      const dur = tm(s.end_time) - tm(s.start_time);
                                      const newStart = suggestion.alternativeStart!;
                                      const newEnd = fromMin(tm(newStart) + dur);
                                      updateSchedule(i, { start_time: newStart, end_time: newEnd });
                                    }}
                                  >
                                    Mover para {suggestion.alternativeStart}
                                  </Button>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>


            {/* Vigência */}
            <section className="space-y-4">
              <h3 className="font-serif text-lg">Vigência e valor</h3>
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-2">
                  <Label htmlFor="f-inicio-2">Início *</Label>
                  <Input id="f-inicio-2" type="date" required value={form.start_date}
                    onChange={(e) => setForm({ ...form, start_date: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="f-termino">Término</Label>
                  <Input id="f-termino" type="date" value={form.end_date}
                    onChange={(e) => setForm({ ...form, end_date: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="f-valor-mensal-r">Valor mensal (R$)</Label>
                  <Input id="f-valor-mensal-r" type="number" step="0.01" min="0" value={form.monthly_value}
                    onChange={(e) => setForm({ ...form, monthly_value: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="f-dia-de-vencimento-1-28">Dia de vencimento (1-28)</Label>
                  <Input id="f-dia-de-vencimento-1-28" type="number" min="1" max="28" value={form.due_day}
                    onChange={(e) => setForm({ ...form, due_day: e.target.value })} />
                </div>
                <div className="space-y-2 sm:col-span-3">
                  <Label>Status</Label>
                  {editing?.status === "cancelado" ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="destructive">Cancelado</Badge>
                      <span className="text-xs text-muted-foreground">
                        {editing.cancelled_at && `em ${formatDateOnlyBR(editing.cancelled_at.slice(0, 10))}`}
                        {editing.cancel_reason && ` · ${editing.cancel_reason}`}
                      </span>
                    </div>
                  ) : (
                    <Select value={form.status} onValueChange={(v) => setForm({ ...form, status: v })}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="rascunho">Rascunho</SelectItem>
                        <SelectItem value="ativo">Ativo</SelectItem>
                        <SelectItem value="encerrado">Encerrado</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                  <p className="text-xs text-muted-foreground">
                    Ao salvar como "Ativo": gera recebíveis mensais no Financeiro e materializa as reservas
                    da grade no Calendário até a data de término (ou 12 meses se em aberto). Conflitos serão
                    notificados antes de prosseguir. Para cancelar um contrato, use o botão "Cancelar contrato"
                    na listagem.
                  </p>
                </div>
              </div>
            </section>

            {/* Cláusulas */}
            <section className="space-y-4">
              <h3 className="font-serif text-lg">Cláusulas e observações</h3>

              <div className="space-y-2">
                <Label>Modelo de contrato</Label>
                {(() => {
                  const activeTpls = contractTemplates.filter((t) => t.active);
                  const currentTpl = contractTemplates.find((t) => t.id === form.template_id);
                  const showInactive = currentTpl && !currentTpl.active;
                  if (contractTemplates.length === 0) {
                    return (
                      <p className="text-xs text-destructive">
                        Nenhum modelo cadastrado. Cadastre um modelo em Preferências para gerar o PDF.
                      </p>
                    );
                  }
                  return (
                    <>
                      <Select
                        value={form.template_id || ""}
                        onValueChange={(v) => setForm({ ...form, template_id: v })}
                      >
                        <SelectTrigger><SelectValue placeholder="Selecione um modelo" /></SelectTrigger>
                        <SelectContent>
                          {activeTpls.map((t) => (
                            <SelectItem key={t.id} value={t.id}>
                              {t.name}{t.is_default ? " (padrão)" : ""}
                            </SelectItem>
                          ))}
                          {showInactive && currentTpl && (
                            <SelectItem key={currentTpl.id} value={currentTpl.id}>
                              {currentTpl.name} (inativo)
                            </SelectItem>
                          )}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        Define o título e o corpo do contrato gerado em PDF. Gerencie modelos em Preferências.
                      </p>
                    </>
                  );
                })()}
              </div>

              <div className="space-y-2">
                <Label htmlFor="f-clausulas-adicionais">Cláusulas adicionais</Label>
                <Textarea id="f-clausulas-adicionais" rows={6} maxLength={5000}
                  value={form.extra_clauses}
                  onChange={(e) => setForm({ ...form, extra_clauses: e.target.value })} />
              </div>

              <div className="space-y-2">
                <Label htmlFor="f-observacoes-internas">Observações internas</Label>
                <Textarea id="f-observacoes-internas" rows={3} maxLength={2000}
                  value={form.notes}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })} />
              </div>
            </section>

            {/* Assinatura */}
            <section className="space-y-4">
              <h3 className="font-serif text-lg">Assinatura</h3>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="f-locador-assinante">Locador (assinante)</Label>
                  <Input id="f-locador-assinante" maxLength={150} value={form.locador_name}
                    onChange={(e) => setForm({ ...form, locador_name: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="f-locatario-editavel">Locatário (editável)</Label>
                  <Input id="f-locatario-editavel" maxLength={150} value={form.signed_by_name}
                    onChange={(e) => setForm({ ...form, signed_by_name: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="f-data-de-assinatura">Data de assinatura</Label>
                  <Input id="f-data-de-assinatura" type="date" value={form.signed_at}
                    onChange={(e) => setForm({ ...form, signed_at: e.target.value })} />
                </div>
              </div>
            </section>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
              <Button type="submit" disabled={saving}>{saving ? "Salvando..." : "Salvar"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Conflict preview dialog */}
      <AlertDialog open={genPreview.open} onOpenChange={(o) => !o && setGenPreview({ open: false, plan: null, contractId: null })}>
        <AlertDialogContent className="max-w-2xl">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-serif">Conflitos detectados na geração</AlertDialogTitle>
            <AlertDialogDescription>
              Foram encontrados {genPreview.plan?.conflicts.length ?? 0} conflito(s) ao tentar materializar{" "}
              {genPreview.plan?.toCreate.length ?? 0} reserva(s).
              Você pode gerar mesmo assim — as reservas conflitantes ficarão marcadas como{" "}
              <strong>conflito</strong> e listadas em <strong>/conflitos</strong> para ajuste.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="max-h-64 overflow-auto rounded-md border text-sm">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableTableHead sort={genConflictSort} column="data">Data</SortableTableHead>
                  <SortableTableHead sort={genConflictSort} column="sala">Sala</SortableTableHead>
                  <SortableTableHead sort={genConflictSort} column="horario">Horário</SortableTableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {genConflictSort.apply(genPreview.plan?.conflicts ?? []).slice(0, 50).map((c, i) => (
                  <TableRow key={i}>
                    <TableCell>{c.date.toLocaleDateString("pt-BR")} ({WEEKDAY_LABELS[c.schedule.weekday]})</TableCell>
                    <TableCell>{roomMap.get(c.schedule.room_id)?.name ?? "—"}</TableCell>
                    <TableCell>{c.schedule.start_time}–{c.schedule.end_time}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {(genPreview.plan?.conflicts.length ?? 0) > 50 && (
              <div className="p-2 text-center text-xs text-muted-foreground">
                Mostrando os primeiros 50 conflitos.
              </div>
            )}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => confirmGeneration(false)}>Cancelar geração</AlertDialogCancel>
            <AlertDialogAction onClick={() => confirmGeneration(true)}>Gerar mesmo assim</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete contract confirmation */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(o) => { if (!o && !deleting) closeDeleteContract(); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="font-serif flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-destructive" />
              {deleteImpact?.blocked ? "Este contrato não pode ser excluído" : "Excluir contrato permanentemente"}
            </AlertDialogTitle>
            {!deleteImpact ? (
              <AlertDialogDescription>Verificando o que está vinculado a este contrato…</AlertDialogDescription>
            ) : deleteImpact.blocked ? (
              <AlertDialogDescription>
                Ele tem{" "}
                <strong>
                  {plural(deleteImpact.payments, "pagamento registrado", "pagamentos registrados")}
                </strong>
                {deleteImpact.receipts > 0 && (
                  <>
                    {" "}e <strong>{plural(deleteImpact.receipts, "recibo emitido", "recibos emitidos")}</strong>
                  </>
                )}
                . Excluir apagaria esse histórico financeiro. Para encerrar o contrato mantendo o
                histórico, use <strong>Cancelar contrato</strong>.
              </AlertDialogDescription>
            ) : (
              <AlertDialogDescription asChild>
                <div className="space-y-2">
                  <p>
                    Esta ação é <strong>irreversível</strong>. Serão apagados o contrato, a grade de
                    horários e:
                  </p>
                  <ul className="list-disc space-y-0.5 pl-5">
                    <li>{plural(deleteImpact.bookings, "reserva", "reservas")}</li>
                    <li>{plural(deleteImpact.receivables, "recebível sem pagamento", "recebíveis sem pagamento")}</li>
                    <li>{plural(deleteImpact.attachments, "anexo", "anexos")}</li>
                  </ul>
                  <p>Para confirmar, digite a senha de login do gestor.</p>
                </div>
              </AlertDialogDescription>
            )}
          </AlertDialogHeader>
          {deleteImpact && !deleteImpact.blocked && (
            <div className="space-y-2">
              <Label htmlFor="delete-pwd">Senha do gestor ({user?.email})</Label>
              <Input
                id="delete-pwd"
                type="password"
                autoComplete="current-password"
                value={deletePassword}
                onChange={(e) => setDeletePassword(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !deleting) confirmDeleteContract(); }}
              />
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>
              {deleteImpact?.blocked ? "Fechar" : "Cancelar"}
            </AlertDialogCancel>
            {deleteImpact?.blocked ? (
              deleteTarget && deleteTarget.status !== "cancelado" && (
                <AlertDialogAction
                  onClick={(e) => {
                    e.preventDefault();
                    const target = deleteTarget;
                    closeDeleteContract();
                    openCancelContract(target);
                  }}
                >
                  Cancelar contrato
                </AlertDialogAction>
              )
            ) : (
              <AlertDialogAction
                disabled={deleting || !deletePassword || !deleteImpact}
                onClick={(e) => { e.preventDefault(); confirmDeleteContract(); }}
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              >
                {deleting ? "Excluindo…" : "Excluir definitivamente"}
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Cancelar contrato */}
      <Dialog open={!!cancelTarget} onOpenChange={(o) => { if (!o) setCancelTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-serif flex items-center gap-2">
              <Ban className="h-5 w-5 text-destructive" /> Cancelar contrato
            </DialogTitle>
            <DialogDescription>
              {cancelTarget?.professional?.full_name}. O saldo aberto a partir do mês escolhido
              vira perda financeira; pagamentos já recebidos continuam como recebidos. Reservas
              futuras vinculadas ao contrato serão canceladas e conflitos pendentes resolvidos.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="f-a-partir-de-qual-mes-o-contrato-">A partir de qual mês o contrato encerra? *</Label>
              <Select value={cancelEffectiveMonth} onValueChange={setCancelEffectiveMonth}>
                <SelectTrigger id="f-a-partir-de-qual-mes-o-contrato-"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {cancelMonths.length === 0 ? (
                    <SelectItem value={cancelEffectiveMonth || "atual"}>
                      {cancelEffectiveMonth ? monthLabel(cancelEffectiveMonth) : "Mês atual"}
                    </SelectItem>
                  ) : (
                    cancelMonths.map((m) => (
                      <SelectItem key={m} value={m}>{monthLabel(m)}</SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Recebíveis deste contrato a partir deste mês (ainda não recebidos) serão lançados
                como perda. Meses anteriores não são afetados.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <Checkbox
                id="cancel-has-fee"
                checked={cancelHasFee}
                onCheckedChange={(v) => setCancelHasFee(v === true)}
              />
              <Label htmlFor="cancel-has-fee" className="cursor-pointer font-normal">
                Há multa rescisória?
              </Label>
            </div>
            {cancelHasFee && (
              <div className="space-y-2">
                <Label htmlFor="f-valor-da-multa-r">Valor da multa (R$) *</Label>
                <Input id="f-valor-da-multa-r"
                  type="number" step="0.01" min="0.01"
                  value={cancelFeeAmount}
                  onChange={(e) => setCancelFeeAmount(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  Será criado um recebível avulso com este valor, vinculado ao contrato e ao profissional.
                </p>
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="f-motivo-do-cancelamento">Motivo do cancelamento *</Label>
              <Textarea id="f-motivo-do-cancelamento"
                rows={3}
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Obrigatório"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelTarget(null)} disabled={cancelling}>
              Voltar
            </Button>
            <Button variant="destructive" onClick={confirmCancelContract} disabled={cancelling}>
              {cancelling ? "Cancelando..." : "Confirmar cancelamento"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Decisão de renovação */}
      <Dialog open={!!renewTarget} onOpenChange={(o) => { if (!o && !renewSaving) setRenewTarget(null); }}>
        <DialogContent>
          {renewTarget && (() => {
            const info = getRenewalInfo(renewTarget);
            const flagged = renewTarget.renewal_decision === "nao_renovar";
            const overdue = info?.kind === "atrasado";
            const flaggedPastDue = flagged && info?.kind === "nao_renova" && info.days < 0;
            const value = Number(renewTarget.monthly_value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
            const endBR = renewTarget.end_date ? formatDateOnlyBR(renewTarget.end_date) : "—";
            const release = prebookingsReleaseText(renewImpact?.contractId === renewTarget.id ? renewImpact : null);
            const ago = info && info.days === -1 ? "ontem" : info ? `há ${Math.abs(info.days)} dias` : "";
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="font-serif">{overdue ? "Contrato vencido" : "Renovação do contrato"}</DialogTitle>
                  <DialogDescription>
                    {renewTarget.professional?.full_name ?? "—"} ·{" "}
                    {overdue
                      ? `venceu ${ago}, em ${endBR}`
                      : <>vigência até {endBR}{info ? ` (${renewalChipLabel(info).toLowerCase()})` : ""}</>}
                  </DialogDescription>
                </DialogHeader>

                {flagged ? (
                  <div className="space-y-3 text-sm">
                    <p>
                      {flaggedPastDue
                        ? <>Este contrato está marcado para <strong>não renovar</strong> e o vencimento já passou. Ele será encerrado no próximo processamento diário, sem multa e sem lançar perda financeira.</>
                        : <>Este contrato está marcado para <strong>não renovar</strong>. Ele será encerrado
                          após o vencimento, sem multa e sem lançar perda financeira.</>}
                    </p>
                    {renewTarget.non_renewal_reason && (
                      <p className="text-muted-foreground">Motivo informado: {renewTarget.non_renewal_reason}</p>
                    )}
                    {!flaggedPastDue && (
                      <p className="text-muted-foreground">
                        Você pode desfazer até o dia do vencimento; depois disso o contrato encerra.
                      </p>
                    )}
                  </div>
                ) : overdue ? (
                  <div className="space-y-4 text-sm">
                    <p>
                      Este contrato venceu e continua ativo. <strong>Ele não renova sozinho</strong>: é preciso decidir.
                    </p>
                    <div className="space-y-2">
                      <p><strong>Para manter:</strong> edite as datas de vigência do contrato.</p>
                      <p>
                        <strong>Para encerrar:</strong> o contrato passa para encerrado, sem multa e sem lançar perda financeira.
                      </p>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="renew-reason">Motivo do encerramento (opcional)</Label>
                      <Textarea
                        id="renew-reason"
                        rows={3}
                        value={renewReason}
                        onChange={(e) => setRenewReason(e.target.value)}
                        placeholder="Ex.: profissional avisou que vai se mudar"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4 text-sm">
                    <p>
                      {renewPreview
                        ? <>Sem decisão até o vencimento, o contrato renova sozinho por <strong>{renewPreview.termLabel}</strong>, até <strong>{formatDateOnlyBR(renewPreview.newEnd)}</strong>, com o mesmo valor ({value}) e a mesma grade de horários.</>
                        : <>Sem decisão até o vencimento, o contrato renova sozinho pelo mesmo prazo, com o mesmo valor ({value}) e a mesma grade de horários.</>}
                    </p>
                    <div className="rounded-lg border bg-muted/40 p-3">
                      {pendingAddenda.get(renewTarget.id) ? (
                        <p>
                          <strong>Reajuste programado:</strong>{" "}
                          {Number(pendingAddenda.get(renewTarget.id)!.new_value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}{" "}
                          a partir de {formatDateOnlyBR(pendingAddenda.get(renewTarget.id)!.effective_month)}.
                        </p>
                      ) : (
                        <p className="text-muted-foreground">Sem reajuste programado: a renovação mantém o valor atual.</p>
                      )}
                      <Button
                        type="button" size="sm" variant="outline" className="mt-2 max-md:min-h-11"
                        onClick={() => {
                          const target = renewTarget;
                          setRenewTarget(null);
                          openAddendum(target, renewalStartMonth(target));
                        }}
                      >
                        <TrendingUp className="mr-2 h-4 w-4" />
                        {pendingAddenda.get(renewTarget.id) ? "Ver aditivo de reajuste" : "Programar reajuste para a renovação"}
                      </Button>
                    </div>
                    <div className="space-y-2 border-t pt-4">
                      <p>
                        <strong>Ao não renovar:</strong> o contrato encerra em <strong>{endBR}</strong>
                        {release && (
                          <>
                            {" "}e <strong>{release.count} {release.count === 1 ? "pré-reserva" : "pré-reservas"}</strong>
                            {release.range ? ` (${release.range})` : ""}{" "}
                            {release.count === 1 ? "é liberada" : "são liberadas"}
                          </>
                        )}
                        .
                      </p>
                      <Label htmlFor="renew-reason">Motivo da não renovação (opcional)</Label>
                      <Textarea
                        id="renew-reason"
                        rows={3}
                        value={renewReason}
                        onChange={(e) => setRenewReason(e.target.value)}
                        placeholder="Ex.: profissional avisou que vai se mudar"
                      />
                      <p className="text-xs text-muted-foreground">
                        Não gera multa nem perda financeira. Você pode desfazer até o vencimento.
                      </p>
                    </div>
                  </div>
                )}

                <DialogFooter className="max-sm:gap-2">
                  {flagged ? (
                    <>
                      <Button variant="outline" className="max-md:min-h-11" onClick={() => setRenewTarget(null)} disabled={renewSaving}>
                        Fechar
                      </Button>
                      <Button className="max-md:min-h-11" onClick={undoNonRenewal} disabled={renewSaving}>
                        {renewSaving ? "Desfazendo..." : "Desfazer e manter renovação"}
                      </Button>
                    </>
                  ) : overdue ? (
                    <>
                      <Button variant="outline" className="max-md:min-h-11" onClick={closeOverdueContract} disabled={renewSaving}>
                        {renewSaving ? "Encerrando..." : "Encerrar contrato"}
                      </Button>
                      <Button
                        className="max-md:min-h-11"
                        disabled={renewSaving}
                        onClick={() => {
                          const target = contracts.find((x) => x.id === renewTarget.id) ?? renewTarget;
                          setRenewTarget(null);
                          openEdit(target);
                        }}
                      >
                        <Pencil className="mr-2 h-4 w-4" /> Editar datas
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button variant="outline" className="max-md:min-h-11" onClick={confirmNonRenewal} disabled={renewSaving}>
                        {renewSaving ? "Salvando..." : "Não renovar este contrato"}
                      </Button>
                      <Button className="max-md:min-h-11" onClick={() => setRenewTarget(null)} disabled={renewSaving}>
                        Manter renovação automática
                      </Button>
                    </>
                  )}
                </DialogFooter>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Assinatura pelo celular (contrato) */}
      <SignatureRequestDialog
        target={signatureContract ? {
          contractId: signatureContract.id,
          addendumId: null,
          label: "o contrato",
          professionalName: signatureContract.professional?.full_name ?? "O profissional",
          professionalPhone: signatureContract.professional?.phone ?? null,
        } : null}
        buildSnapshot={async () => {
          const data = signatureContract ? contractPdfData(signatureContract) : null;
          if (!data) throw new Error("Dados incompletos do contrato para gerar o documento.");
          return buildContractSnapshot(data);
        }}
        onOpenChange={(o) => { if (!o) setSignatureContract(null); }}
        onChanged={() => { void load(); }}
      />

      {/* Aditivo de reajuste */}
      <ContractAddendumDialog
        contract={addendumLive && addendumLive.professional ? {
          id: addendumLive.id,
          professional_id: addendumLive.professional_id,
          professional_name: addendumLive.professional.full_name,
          monthly_value: Number(addendumLive.monthly_value),
          start_date: addendumLive.start_date,
          end_date: addendumLive.end_date,
        } : null}
        professionalPhone={addendumLive?.professional?.phone ?? null}
        initialMonth={addendumInitialMonth}
        existingSchedules={addendumLive?.schedules ?? []}
        rooms={rooms}
        shiftDefaults={shiftDefs}
        buildPdfData={() => (addendumLive ? contractPdfData(addendumLive) : null)}
        onOpenChange={(o) => { if (!o) setAddendumContract(null); }}
        onChanged={() => { void load(); }}
      />

      {/* Attachments dialog */}
      <Dialog open={attachOpen} onOpenChange={setAttachOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="font-serif text-2xl flex items-center gap-2">
              <FileText className="h-5 w-5" /> Anexos do contrato
            </DialogTitle>
            <DialogDescription>
              Vinculados ao profissional{" "}
              <span className="font-medium">{attachContract?.professional?.full_name}</span>.
            </DialogDescription>
          </DialogHeader>

          {canEdit && (
            <div className="flex items-center gap-3 rounded-md border border-dashed p-4">
              <Paperclip className="h-4 w-4 text-muted-foreground" />
              <Input type="file" accept=".pdf,.png,.jpg,.jpeg,.doc,.docx"
                disabled={uploading} onChange={uploadFile} />
              {uploading && <span className="text-sm text-muted-foreground">Enviando...</span>}
            </div>
          )}

          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableTableHead sort={attachmentSort} column="arquivo">Arquivo</SortableTableHead>
                  <SortableTableHead sort={attachmentSort} column="enviado">Enviado em</SortableTableHead>
                  <TableHead className="text-right">Ações</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {attachments.length === 0 ? (
                  <TableRow><TableCell colSpan={3} className="py-6 text-center text-muted-foreground">Nenhum anexo.</TableCell></TableRow>
                ) : attachmentSort.apply(attachments).map((a) => (
                  <TableRow key={a.id}>
                    <TableCell className="font-medium">
                      {a.file_name}
                      {a.kind === "aditivo" && <Badge variant="secondary" className="ml-2">Aditivo</Badge>}
                      {a.kind === "assinado" && <Badge variant="success" className="ml-2">Assinado</Badge>}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {new Date(a.created_at).toLocaleString("pt-BR")}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button size="icon" variant="ghost" onClick={() => downloadAttachment(a)} title="Baixar">
                          <Download className="h-4 w-4" />
                        </Button>
                        {canEdit && (
                          <Button size="icon" variant="ghost" onClick={() => deleteAttachment(a)} title="Remover">
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
