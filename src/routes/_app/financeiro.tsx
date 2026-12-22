import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { format, parseISO, startOfMonth, endOfMonth } from "date-fns";
import { ptBR } from "date-fns/locale";
import {
  Check,
  Pencil,
  Trash2,
  RefreshCw,
  Undo2,
  Search,
  Paperclip,
  Download,
  FileText,
  Ban,
  Plus,
  XCircle,
  History,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { isScheduleOver } from "@/lib/contractBookings";
import { useAuth } from "@/hooks/useAuth";
import { MonthNavigator } from "@/components/period/MonthNavigator";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { toast } from "sonner";
import {
  CONTRACT_STATUS_LABELS,
  labelOf,
  PAYMENT_STATUS_LABELS,
  RECEIVABLE_KIND_LABELS,
  RECEIVABLE_STATUS_LABELS,
} from "@/lib/labels";
import { useConfirm } from "@/components/ConfirmDialog";
import { SortableTableHead } from "@/components/SortableTableHead";
import {
  CardActions,
  CardSort,
  FiltersToggle,
  TableRowActions,
  type RowAction,
} from "@/components/ResponsiveRecords";
import { useTableSort } from "@/hooks/useTableSort";
import { StatusToggleFilter, useVisibleStatuses, type StatusTone } from "@/components/finance/StatusToggleFilter";
import {
  createReceiptForReceivable,
  cancelReceiptForReceivable,
  cancelReceiptById,
  downloadReceipt,
  getReceiptsByReceivableIds,
  getReceiptsByPaymentIds,
  type ReceiptRow,
} from "@/lib/receiptService";
import { FinancialAnalysisPanel } from "@/components/finance/FinancialAnalysisPanel";
import { PayablesPanel } from "@/components/finance/PayablesPanel";
import {
  computeEffectiveStatus,
  registerPayment,
  reversePayment,
  cancelReceivable,
  recomputeReceivableSummary,
  getActivePaymentsForReceivables,
  getAllPaymentsForReceivable,
  findDuplicateReceivables,
  buildDueDate,
  MONTHS_PT,
  type ReceivablePayment,
  type EffectiveStatus,
} from "@/lib/paymentsService";
import { applyPendingCredits } from "@/lib/creditApplications";
import { cn } from "@/lib/utils";
import { toCents } from "@/lib/money";
import { summarizeReceivables } from "@/lib/receivableTotals";
import { formatDateOnlyBR, toDateOnlyString } from "@/lib/dateOnly";

export const Route = createFileRoute("/_app/financeiro")({
  component: FinanceiroPage,
});

interface Receivable {
  id: string;
  kind: "contrato" | "avulso";
  contract_id: string | null;
  booking_id: string | null;
  professional_id: string;
  room_id: string | null;
  reference_month: string;
  due_date: string;
  amount_due: number;
  amount_paid: number | null;
  paid_at: string | null;
  payment_method: string | null;
  notes: string | null;
  attachment_path: string | null;
  status: "a_receber" | "parcial" | "recebido" | "atrasado" | "cancelado";
  cancel_type: string | null;
  cancel_reason: string | null;
  credit_applied_amount: number | null;
  remaining_due_date: string | null;
}


interface ProfessionalLite {
  id: string;
  full_name: string;
}
interface RoomLite {
  id: string;
  name: string;
}
interface ContractLite {
  id: string;
  professional_id: string;
  status: string;
  start_date: string;
  end_date: string | null;
  monthly_value: number;
  due_day: number;
  room_id: string | null;
}

const PAYMENT_METHODS = ["PIX", "Dinheiro", "Transferência", "Cartão", "Boleto"];

const STATUS_LABEL: Record<EffectiveStatus, string> = {
  a_receber: "A receber",
  parcial: "Parcial",
  recebido: "Recebido",
  atrasado: "Atrasado",
  cancelado: "Cancelado",
};

const STATUS_VARIANT: Record<
  EffectiveStatus,
  "default" | "secondary" | "destructive" | "outline" | "success" | "warning"
> =
  {
    a_receber: "secondary",
    parcial: "warning",
    recebido: "success",
    atrasado: "destructive",
    cancelado: "outline",
  };

type ReceivableBucket = "a_receber" | "parcial" | "recebido" | "atrasado" | "perda" | "errada";

const RECEIVABLE_BUCKETS: readonly ReceivableBucket[] = [
  "a_receber",
  "parcial",
  "recebido",
  "atrasado",
  "perda",
  "errada",
];

const RECEIVABLE_BUCKET_META: Record<ReceivableBucket, { label: string; tone: StatusTone }> = {
  a_receber: { label: "A receber", tone: "warning" },
  parcial: { label: "Parciais", tone: "primary" },
  recebido: { label: "Recebidos", tone: "success" },
  atrasado: { label: "Em atraso", tone: "destructive" },
  perda: { label: "Perdas", tone: "muted" },
  errada: { label: "Erradas", tone: "muted" },
};

// ordem de urgência da coluna Status: o que precisa de ação primeiro
const STATUS_URGENCY: readonly ReceivableBucket[] = ["atrasado", "a_receber", "parcial", "recebido", "perda", "errada"];

function brl(v: number | null | undefined) {
  return (Number(v) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

const TAB_ON_MOBILE = "max-md:h-full max-md:min-h-11 max-md:whitespace-normal max-md:px-1.5 max-md:leading-tight";

function FinanceiroPage() {
  const { role } = useAuth();
  const { confirm: ask, prompt: askText, notice } = useConfirm();
  const canEdit = role === "gestor";

  const [rows, setRows] = useState<Receivable[]>([]);
  const [profs, setProfs] = useState<ProfessionalLite[]>([]);
  const [rooms, setRooms] = useState<RoomLite[]>([]);
  const [contracts, setContracts] = useState<ContractLite[]>([]);
  const [loading, setLoading] = useState(true);

  const [monthRef, setMonthRef] = useState<Date>(startOfMonth(new Date()));
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | "contrato" | "avulso">("all");
  // filtro de status: todos visíveis por padrão, seleção lembrada neste navegador
  const statusFilter = useVisibleStatuses<ReceivableBucket>("financeiro.recebiveis.status", RECEIVABLE_BUCKETS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [financeView, setFinanceView] = useState<"recebiveis" | "analise" | "contas_a_pagar">(
    "recebiveis",
  );

  // payments + receipts + rooms maps
  const [paymentsByRec, setPaymentsByRec] = useState<Map<string, ReceivablePayment[]>>(new Map());
  const [receiptsByRec, setReceiptsByRec] = useState<Map<string, ReceiptRow>>(new Map());
  const [receiptsByPayment, setReceiptsByPayment] = useState<Map<string, ReceiptRow>>(new Map());
  const [roomsByRec, setRoomsByRec] = useState<Map<string, string[]>>(new Map());
  const [contractRoomsMap, setContractRoomsMap] = useState<Map<string, string[]>>(new Map());


  // pay dialog
  const [payOpen, setPayOpen] = useState(false);
  const [payRow, setPayRow] = useState<Receivable | null>(null);
  const [payForm, setPayForm] = useState({
    amount_paid: "",
    paid_at: toDateOnlyString(new Date()),
    payment_method: "PIX",
    notes: "",
    remaining_due_date: "",
    remaining_due_reason: "",
  });
  const [payOverpaymentAction, setPayOverpaymentAction] = useState<"credit" | "fee" | "">("");
  const [payFile, setPayFile] = useState<File | null>(null);
  const [paying, setPaying] = useState(false);
  // trava síncrona: dois toques antes do re-render não podem gerar duas baixas
  const payingRef = useRef(false);
  const [generateReceiptAfterPay, setGenerateReceiptAfterPay] = useState(true);

  // edit dialog
  const [editOpen, setEditOpen] = useState(false);
  const [editRow, setEditRow] = useState<Receivable | null>(null);
  const [editForm, setEditForm] = useState({ amount_due: "", due_date: "", notes: "" });
  const [editSaving, setEditSaving] = useState(false);

  // estorno dialog
  const [revOpen, setRevOpen] = useState(false);
  const [revRow, setRevRow] = useState<Receivable | null>(null);
  const [revPayments, setRevPayments] = useState<ReceivablePayment[]>([]);
  const [revSelected, setRevSelected] = useState<string>("");
  const [revReason, setRevReason] = useState("");
  const [revSaving, setRevSaving] = useState(false);

  // cancel-typed dialog
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelRow, setCancelRow] = useState<Receivable | null>(null);
  const [cancelType, setCancelType] = useState<"perda_contrato" | "cobranca_errada">(
    "perda_contrato",
  );
  const [cancelReason, setCancelReason] = useState("");
  const [cancelSaving, setCancelSaving] = useState(false);

  // history dialog
  const [histOpen, setHistOpen] = useState(false);
  const [histRow, setHistRow] = useState<Receivable | null>(null);
  const [histPayments, setHistPayments] = useState<ReceivablePayment[]>([]);
  const [histReceipts, setHistReceipts] = useState<Map<string, ReceiptRow>>(new Map());


  // novo recebível dialog
  const [newOpen, setNewOpen] = useState(false);
  const [newForm, setNewForm] = useState({
    professional_id: "",
    contract_id: "",
    kind: "avulso" as "contrato" | "avulso",
    year: new Date().getFullYear(),
    month: new Date().getMonth(),
    due_date: "",
    amount_due: "",
    notes: "",
  });
  const [newRoomIds, setNewRoomIds] = useState<string[]>([]);
  const [yearReceivables, setYearReceivables] = useState<Receivable[]>([]);
  const [monthsChecked, setMonthsChecked] = useState<Record<number, boolean>>({});
  const [savingNew, setSavingNew] = useState(false);


  const load = useCallback(async () => {
    setLoading(true);
    // O status "atrasado" é gravado pelo job diário no banco; na tela ele é calculado na leitura.
    try {
      await applyPendingCredits("receivable");
    } catch (e) {
      console.warn("[financeiro] applyPendingCredits(receivable) falhou", e);
    }
    const monthStart = startOfMonth(monthRef);
    const monthEnd = endOfMonth(monthRef);
    const [{ data: rec, error }, p, r, c] = await Promise.all([
      supabase
        .from("receivables")
        .select("*")
        .gte("due_date", toDateOnlyString(monthStart))
        .lte("due_date", toDateOnlyString(monthEnd))
        .order("due_date"),
      supabase.from("professionals").select("id,full_name").order("full_name"),
      supabase.from("rooms").select("id,name"),
      supabase
        .from("contracts")
        .select("id,professional_id,status,start_date,end_date,monthly_value,due_day,room_id"),
    ]);
    if (error) toast.error("Erro ao carregar", { description: error.message });
    const list = (rec as Receivable[]) ?? [];
    setRows(list);
    setProfs((p.data ?? []) as ProfessionalLite[]);
    setRooms((r.data ?? []) as RoomLite[]);
    setContracts((c.data ?? []) as ContractLite[]);

    const ids = list.map((x) => x.id);
    const payments = await getActivePaymentsForReceivables(ids);
    setPaymentsByRec(payments);
    const allPaymentIds = Array.from(payments.values())
      .flat()
      .map((x) => x.id);
    const [recRecs, payRecs, rrRes] = await Promise.all([
      getReceiptsByReceivableIds(ids),
      getReceiptsByPaymentIds(allPaymentIds),
      ids.length > 0
        ? supabase.from("receivable_rooms").select("receivable_id, room_id").in("receivable_id", ids)
        : Promise.resolve({ data: [] as { receivable_id: string; room_id: string }[] }),
    ]);
    setReceiptsByRec(recRecs);
    setReceiptsByPayment(payRecs);
    const rrMap = new Map<string, string[]>();
    for (const row of (rrRes.data ?? []) as { receivable_id: string; room_id: string }[]) {
      const arr = rrMap.get(row.receivable_id) ?? [];
      arr.push(row.room_id);
      rrMap.set(row.receivable_id, arr);
    }
    setRoomsByRec(rrMap);

    // Salas vinculadas via contract_schedules (fallback de exibição)
    const contractIds = Array.from(
      new Set(list.map((x) => x.contract_id).filter((x): x is string => !!x)),
    );
    const crMap = new Map<string, string[]>();
    if (contractIds.length > 0) {
      const { data: schedData } = await supabase
        .from("contract_schedules")
        .select("contract_id, room_id")
        .in("contract_id", contractIds);
      for (const row of (schedData ?? []) as { contract_id: string; room_id: string | null }[]) {
        if (!row.room_id) continue;
        const arr = crMap.get(row.contract_id) ?? [];
        if (!arr.includes(row.room_id)) arr.push(row.room_id);
        crMap.set(row.contract_id, arr);
      }
    }
    setContractRoomsMap(crMap);

    setLoading(false);
  }, [monthRef]);


  useEffect(() => {
    load();
  }, [load]);

  const profMap = useMemo(() => new Map(profs.map((p) => [p.id, p.full_name])), [profs]);
  const roomMap = useMemo(() => new Map(rooms.map((r) => [r.id, r.name])), [rooms]);

  function effectiveOf(r: Receivable): EffectiveStatus {
    return computeEffectiveStatus({
      status: r.status,
      due_date: r.due_date,
      amount_due: r.amount_due,
      amount_paid: r.amount_paid,
      cancel_type: r.cancel_type,
      credit_applied_amount: r.credit_applied_amount,
      remaining_due_date: r.remaining_due_date,
    });
  }

  // em qual botão de status o recebível entra; cancelados sem tipo contam como perda
  function bucketOf(row: Receivable): ReceivableBucket {
    if (row.status === "cancelado") return row.cancel_type === "cobranca_errada" ? "errada" : "perda";
    const effective = effectiveOf(row);
    return effective === "cancelado" ? "perda" : effective;
  }

  // linhas que passam pela busca e pelo tipo (base das contagens de cada status)
  const searched = useMemo(() => {
    return rows.filter((row) => {
      if (kindFilter !== "all" && row.kind !== kindFilter) return false;
      if (search) {
        const q = search.toLowerCase();
        const profName = profMap.get(row.professional_id) ?? "";
        if (!profName.toLowerCase().includes(q)) return false;
      }
      return true;
    });
  }, [rows, kindFilter, search, profMap]);

  const bucketCounts = useMemo(() => {
    const c = Object.fromEntries(RECEIVABLE_BUCKETS.map((b) => [b, 0])) as Record<ReceivableBucket, number>;
    for (const row of searched) c[bucketOf(row)] += 1;
    return c;
  }, [searched]); // eslint-disable-line react-hooks/exhaustive-deps

  const filtered = useMemo(
    () => searched.filter((row) => statusFilter.selected.has(bucketOf(row))),
    [searched, statusFilter.selected], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // nomes das salas na mesma regra da coluna "Sala" (multi-sala, sala do
  // recebível ou salas do contrato), para ordenar pelo que aparece na tela
  function roomListOf(r: Receivable): string[] {
    let ids: string[] = (roomsByRec.get(r.id) ?? []).slice();
    if (ids.length === 0 && r.room_id) ids = [r.room_id];
    if (ids.length === 0 && r.contract_id) ids = contractRoomsMap.get(r.contract_id) ?? [];
    return Array.from(new Set(ids))
      .map((id) => roomMap.get(id))
      .filter(Boolean) as string[];
  }

  const roomNamesOf = (r: Receivable) => roomListOf(r).join(", ");

  const tableSort = useTableSort<Receivable>("financeiro.recebiveis", {
    profissional: (r) => profMap.get(r.professional_id),
    tipo: (r) => labelOf(RECEIVABLE_KIND_LABELS, r.kind),
    sala: (r) => roomNamesOf(r),
    vencimento: (r) => r.due_date,
    valor: (r) => Number(r.amount_due),
    status: (r) => STATUS_URGENCY.indexOf(bucketOf(r)),
  });
  const sortedRows = tableSort.apply(filtered);

  const totals = useMemo(() => {
    // regra única de totais (Dashboard, Financeiro e Análise): src/lib/receivableTotals.ts
    const t = summarizeReceivables(rows, (r) => effectiveOf(r as Receivable));
    return {
      a_receber: t.toReceive,
      recebido: t.received,
      atrasado: t.overdue,
      lost: t.lost,
      parcial: t.partialOpen,
    };
  }, [rows]);

  // Retorna true/false (em vez de lançar) para não alterar o comportamento dos
  // fluxos já existentes que chamam audit em modo "melhor esforço" (editar,
  // excluir, criar manual). Só os fluxos de pagamento excedente checam o
  // retorno e avisam o usuário explicitamente em caso de falha (Correção 4).
  async function audit(
    action: string,
    entity_id: string | null,
    metadata: Record<string, unknown>,
  ): Promise<boolean> {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return false;
    const { error } = await supabase.from("audit_logs").insert({
      actor_id: user.id,
      action,
      entity_type: "receivable",
      entity_id,
      metadata: metadata as never,
    });
    if (error) {
      console.error("[financeiro] falha ao registrar auditoria", action, error);
      return false;
    }
    return true;
  }

  function openPay(r: Receivable) {
    setGenerateReceiptAfterPay(true);
    setPayRow(r);
    const saldo = Math.max(
      Number(r.amount_due) - Number(r.amount_paid ?? 0) - Number(r.credit_applied_amount ?? 0),
      0,
    );
    setPayForm({
      amount_paid: String(saldo > 0 ? saldo : r.amount_due),
      paid_at: toDateOnlyString(new Date()),
      payment_method: "PIX",
      notes: "",
      remaining_due_date: "",
      remaining_due_reason: "",
    });
    setPayOverpaymentAction("");
    setPayFile(null);
    setPayOpen(true);
  }

  async function confirmPay() {
    if (!payRow || payingRef.current) return;
    const amount = Number(payForm.amount_paid);
    if (!(amount > 0)) {
      toast.error("Valor pago deve ser maior que zero.");
      return;
    }
    const due = Number(payRow.amount_due);
    const credit = Number(payRow.credit_applied_amount ?? 0);
    const alreadyPaid = Number(payRow.amount_paid ?? 0);
    const newPaid = alreadyPaid + amount;
    const newEffectivePaid = newPaid + credit;
    const isPartial = newEffectivePaid < due - 0.001;
    if (isPartial && !payForm.remaining_due_date) {
      toast.error("Informe a nova data de vencimento do saldo restante.");
      return;
    }
    const overpaidAmount = Math.max(newEffectivePaid - due, 0);
    const overpaymentAction: "credit" | "fee" | "" =
      overpaidAmount > 0.001 ? (payRow.kind === "avulso" ? "fee" : payOverpaymentAction) : "";
    if (overpaidAmount > 0.001 && !overpaymentAction) {
      toast.error("Selecione o destino do excedente.");
      return;
    }
    payingRef.current = true;
    setPaying(true);
    let attachment_path: string | null = null;
    if (payFile) {
      const path = `receivables/${payRow.id}/${Date.now()}-${payFile.name}`;
      const up = await supabase.storage.from("contract-attachments").upload(path, payFile);
      if (up.error) {
        payingRef.current = false;
        setPaying(false);
        toast.error("Erro no upload do comprovante", { description: up.error.message });
        return;
      }
      attachment_path = path;
    }
    let paymentId: string;
    try {
      ({ paymentId } = await registerPayment({
        receivableId: payRow.id,
        amount,
        paidAt: payForm.paid_at,
        paymentMethod: payForm.payment_method,
        attachmentPath: attachment_path,
        notes: payForm.notes || null,
        remainingDueDate: isPartial ? payForm.remaining_due_date : null,
        remainingDueReason: isPartial ? payForm.remaining_due_reason || null : null,
        overpaymentAction: overpaymentAction || null,
      }));
    } catch (e) {
      // nada foi gravado: a baixa roda em uma única transação no banco
      toast.error("Pagamento não registrado", {
        description: e instanceof Error ? e.message : String(e),
      });
      payingRef.current = false;
      setPaying(false);
      return;
    }
    try {
      if (generateReceiptAfterPay) {
        try {
          await createReceiptForReceivable(payRow.id, paymentId);
          toast.success("Pagamento registrado e recibo gerado");
        } catch (e) {
          toast.warning("Pagamento registrado, mas não foi possível gerar o recibo", {
            description: e instanceof Error ? e.message : String(e),
          });
        }
      } else {
        toast.success("Pagamento registrado");
      }
      setPayOpen(false);
      load();
    } finally {
      payingRef.current = false;
      setPaying(false);
    }
  }

  async function openRevert(r: Receivable) {
    const actives = paymentsByRec.get(r.id)?.filter((p) => p.status === "ativo") ?? [];
    if (actives.length === 0) {
      // legacy: paid via old flow (no payment row)
      const ok = await ask({
        title: "Estornar este pagamento?",
        description: "O recebível volta a ficar em aberto e o recibo emitido, se houver, será cancelado.",
        confirmLabel: "Estornar",
        destructive: true,
      });
      if (!ok) return;
      try {
        await cancelReceiptForReceivable(r.id, "Pagamento estornado");
      } catch (e) {
        console.warn("[revertPay] cancel receipt", e);
      }
      const { error } = await supabase
        .from("receivables")
        .update({ status: "a_receber", amount_paid: null, paid_at: null, payment_method: null })
        .eq("id", r.id);
      if (error) return toast.error("Erro", { description: error.message });
      await audit("receivable.payment_reverse", r.id, { legacy: true });
      toast.success("Pagamento estornado");
      load();
      return;
    }
    setRevRow(r);
    setRevPayments(actives);
    setRevSelected(actives.length === 1 ? actives[0].id : "");
    setRevReason("");
    setRevOpen(true);
  }

  async function confirmRevert() {
    if (revSaving) return;
    if (!revRow || !revSelected || !revReason.trim()) {
      toast.error("Selecione um pagamento e informe o motivo.");
      return;
    }
    setRevSaving(true);
    try {
      // estorno + cancelamento do recibo + auditoria em uma única transação
      await reversePayment(revSelected, revReason.trim());
      toast.success("Pagamento estornado");
      setRevOpen(false);
      load();
    } catch (e) {
      toast.error("Erro ao estornar", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setRevSaving(false);
    }
  }

  function openCancel(r: Receivable) {
    setCancelRow(r);
    setCancelType("perda_contrato");
    setCancelReason("");
    setCancelOpen(true);
  }

  async function confirmCancel() {
    if (cancelSaving) return;
    if (!cancelRow || !cancelReason.trim()) {
      toast.error("Informe o motivo do cancelamento.");
      return;
    }
    setCancelSaving(true);
    try {
      // estornos, recibos, cancelamento e auditoria em uma única transação
      await cancelReceivable(cancelRow.id, cancelType, cancelReason.trim());
      toast.success("Recebível cancelado");
      setCancelOpen(false);
      load();
    } catch (e) {
      toast.error("Erro ao cancelar", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setCancelSaving(false);
    }
  }

  async function openHistory(r: Receivable) {
    setHistRow(r);
    const all = await getAllPaymentsForReceivable(r.id);
    setHistPayments(all);
    const recs = await getReceiptsByPaymentIds(all.map((p) => p.id));
    setHistReceipts(recs);
    setHistOpen(true);
  }

  async function refreshHistoryReceipts(receivableId: string) {
    const all = await getAllPaymentsForReceivable(receivableId);
    setHistPayments(all);
    const recs = await getReceiptsByPaymentIds(all.map((p) => p.id));
    setHistReceipts(recs);
  }

  async function generateReceiptForPayment(r: Receivable, paymentId: string) {
    try {
      await createReceiptForReceivable(r.id, paymentId);
      toast.success("Recibo gerado");
      await refreshHistoryReceipts(r.id);
      load();
    } catch (e) {
      toast.error("Erro ao gerar recibo", {
        description: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function downloadReceiptForPayment(paymentId: string) {
    const rc = histReceipts.get(paymentId);
    if (!rc) return;
    try {
      await downloadReceipt(rc);
    } catch (e) {
      toast.error("Erro ao baixar recibo", {
        description: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function cancelReceiptForPayment(r: Receivable, paymentId: string) {
    const rc = histReceipts.get(paymentId);
    if (!rc) return;
    const reason = await askText({
      title: `Cancelar o recibo ${rc.receipt_number}?`,
      description: "O pagamento continua registrado; só o recibo deixa de valer.",
      inputLabel: "Motivo do cancelamento",
      confirmLabel: "Cancelar recibo",
      cancelLabel: "Voltar",
      destructive: true,
    });
    if (!reason) return;
    try {
      await cancelReceiptById(rc.id, reason.trim());
      toast.success("Recibo cancelado");
      await refreshHistoryReceipts(r.id);
      load();
    } catch (e) {
      toast.error("Erro ao cancelar recibo", {
        description: e instanceof Error ? e.message : String(e),
      });
    }
  }


  // Verifica recibos legados (por receivable_id) E recibos novos (por payment_id
  // de qualquer pagamento deste recebível) — excluir/editar não deve ignorar
  // recibos vinculados a pagamentos individuais.
  function hasAnyReceipt(r: Receivable): boolean {
    if (receiptsByRec.has(r.id)) return true;
    const payments = paymentsByRec.get(r.id) ?? [];
    return payments.some((p) => receiptsByPayment.has(p.id));
  }

  async function openEdit(r: Receivable) {
    if (hasAnyReceipt(r)) {
      await notice({
        title: "Este recebível já tem recibo emitido",
        description: "Alterar o valor ou o vencimento não muda o recibo que já foi emitido.",
        confirmLabel: "Continuar para a edição",
      });
    }
    setEditRow(r);
    setEditForm({
      amount_due: String(r.amount_due),
      due_date: r.due_date,
      notes: r.notes ?? "",
    });
    setEditOpen(true);
  }

  async function saveEdit() {
    if (!editRow || editSaving) return;
    setEditSaving(true);
    try {
      const { error } = await supabase
        .from("receivables")
        .update({
          amount_due: Number(editForm.amount_due),
          due_date: editForm.due_date,
          notes: editForm.notes || null,
        })
        .eq("id", editRow.id);
      if (error) throw error;
      await recomputeReceivableSummary(editRow.id);
      await audit("receivable.edit", editRow.id, {});
      toast.success("Parcela atualizada");
      setEditOpen(false);
      load();
    } catch (e) {
      toast.error("Erro ao salvar", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setEditSaving(false);
    }
  }

  async function removeRow(r: Receivable) {
    if (hasAnyReceipt(r)) {
      toast.error(
        "Este recebível possui recibo emitido (por pagamento ou legado). Cancele o recibo ou estorne o pagamento antes de excluir.",
      );
      return;
    }
    const ok = await ask({
      title: "Excluir esta parcela?",
      description: `${profMap.get(r.professional_id) ?? "Profissional"} · ${brl(Number(r.amount_due))} · vencimento ${formatDateOnlyBR(r.due_date)}. Esta ação não pode ser desfeita.`,
      confirmLabel: "Excluir",
      destructive: true,
    });
    if (!ok) return;
    const { error } = await supabase.from("receivables").delete().eq("id", r.id);
    if (error) return toast.error("Erro", { description: error.message });
    await audit("receivable.delete", r.id, {});
    toast.success("Parcela excluída");
    load();
  }

  async function handleGenerateReceipt(r: Receivable) {
    // novo modo: gera recibo para o primeiro pagamento ativo sem recibo
    const actives = paymentsByRec.get(r.id)?.filter((p) => p.status === "ativo") ?? [];
    const target = actives.find((p) => !receiptsByPayment.has(p.id));
    try {
      if (target) {
        await createReceiptForReceivable(r.id, target.id);
      } else {
        // legacy fallback (no payments table)
        await createReceiptForReceivable(r.id);
      }
      toast.success("Recibo gerado");
      load();
    } catch (e) {
      toast.error("Erro ao gerar recibo", {
        description: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function handleDownloadReceipt(r: Receivable) {
    const rc = receiptsByRec.get(r.id);
    if (!rc) {
      // try any payment receipt
      const actives = paymentsByRec.get(r.id) ?? [];
      const first = actives.map((p) => receiptsByPayment.get(p.id)).find(Boolean);
      if (!first) return;
      try {
        await downloadReceipt(first);
      } catch (e) {
        toast.error("Erro ao baixar recibo", {
          description: e instanceof Error ? e.message : String(e),
        });
      }
      return;
    }
    try {
      await downloadReceipt(rc);
    } catch (e) {
      toast.error("Erro ao baixar recibo", {
        description: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function handleCancelReceipt(r: Receivable) {
    const rc = receiptsByRec.get(r.id);
    if (!rc) return;
    const reason = await askText({
      title: `Cancelar o recibo ${rc.receipt_number}?`,
      description: "O pagamento continua registrado; só o recibo deixa de valer.",
      inputLabel: "Motivo do cancelamento",
      confirmLabel: "Cancelar recibo",
      cancelLabel: "Voltar",
      destructive: true,
    });
    if (!reason) return;
    try {
      await cancelReceiptById(rc.id, reason.trim());
      toast.success("Recibo cancelado");
      load();
    } catch (e) {
      toast.error("Erro ao cancelar recibo", {
        description: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function regenerateContract(contractId: string) {
    const { data, error } = await supabase.rpc("regenerate_contract_receivables", {
      _contract_id: contractId,
    });
    if (error) return toast.error("Erro ao regerar", { description: error.message });
    toast.success(`Regerado`, { description: `${data ?? 0} parcela(s) criadas.` });
    load();
  }

  async function downloadAttachment(path: string) {
    try {
      const { data, error } = await supabase.storage.from("contract-attachments").download(path);
      if (error || !data) {
        toast.error("Não foi possível baixar o arquivo. Verifique permissões ou tente novamente.");
        return;
      }
      const fileName = path.split("/").pop() || "comprovante";
      const url = URL.createObjectURL(data);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast.error("Não foi possível baixar o arquivo. Verifique permissões ou tente novamente.");
    }
  }

  // ============== Novo recebível ==============
  function openNewReceivable() {
    const now = new Date();
    setNewForm({
      professional_id: "",
      contract_id: "",
      kind: "avulso",
      year: now.getFullYear(),
      month: now.getMonth(),
      due_date: "",
      amount_due: "",
      notes: "",
    });
    setNewRoomIds([]);
    setYearReceivables([]);
    setMonthsChecked({});
    setNewOpen(true);
  }


  const contractsForProf = useMemo(
    () => contracts.filter((c) => c.professional_id === newForm.professional_id),
    [contracts, newForm.professional_id],
  );

  const selectedContract = useMemo(
    () => contracts.find((c) => c.id === newForm.contract_id) ?? null,
    [contracts, newForm.contract_id],
  );

  // when contract changes, autofill + load rooms from contract_schedules
  useEffect(() => {
    if (!selectedContract) return;
    const dueDay = selectedContract.due_day || 5;
    const due = buildDueDate(newForm.year, newForm.month, dueDay);
    setNewForm((f) => ({
      ...f,
      kind: "contrato",
      amount_due: String(selectedContract.monthly_value ?? ""),
      due_date: due,
    }));
    (async () => {
      const ids = new Set<string>();
      if (selectedContract.room_id) ids.add(selectedContract.room_id);
      const { data } = await supabase
        .from("contract_schedules")
        .select("*")
        .eq("contract_id", selectedContract.id);
      // só as salas que o contrato ainda usa no mês do recebível
      const firstDay = `${newForm.year}-${String(newForm.month + 1).padStart(2, "0")}-01`;
      for (const s of (data ?? []) as { room_id: string | null; valid_from: string | null; valid_until: string | null }[]) {
        if (s.room_id && !isScheduleOver(s, firstDay)) ids.add(s.room_id);
      }
      setNewRoomIds(Array.from(ids));
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newForm.contract_id, newForm.year, newForm.month]);


  // load year receivables for the contract/professional
  useEffect(() => {
    (async () => {
      if (!newForm.professional_id || !newOpen) return;
      const yStart = `${newForm.year}-01-01`;
      const yEnd = `${newForm.year}-12-31`;
      let q = supabase
        .from("receivables")
        .select("*")
        .eq("professional_id", newForm.professional_id)
        .gte("reference_month", yStart)
        .lte("reference_month", yEnd);
      if (newForm.contract_id) q = q.eq("contract_id", newForm.contract_id);
      const { data } = await q;
      setYearReceivables((data ?? []) as Receivable[]);
      setMonthsChecked({});
    })();
  }, [newForm.professional_id, newForm.contract_id, newForm.year, newOpen]);

  const monthAvailability = useMemo(() => {
    const yearExisting = new Set(
      yearReceivables.map((r) => Number(r.reference_month.slice(5, 7)) - 1),
    );
    let startIdx = 0;
    let endIdx = 11;
    if (selectedContract) {
      const sd = selectedContract.start_date;
      if (sd && Number(sd.slice(0, 4)) === newForm.year) startIdx = Number(sd.slice(5, 7)) - 1;
      else if (sd && Number(sd.slice(0, 4)) > newForm.year) startIdx = 12;
      const ed = selectedContract.end_date;
      if (ed && Number(ed.slice(0, 4)) === newForm.year) endIdx = Number(ed.slice(5, 7)) - 1;
      else if (ed && Number(ed.slice(0, 4)) < newForm.year) endIdx = -1;
    }
    return MONTHS_PT.map((label, i) => ({
      idx: i,
      label,
      inRange: i >= startIdx && i <= endIdx,
      exists: yearExisting.has(i),
    }));
  }, [yearReceivables, selectedContract, newForm.year]);

  async function insertOneReceivable(
    monthIdx: number,
    overrides?: { amount?: number; due?: string },
    allowDuplicate = false,
  ): Promise<{ ok: boolean; reason?: string }> {
    const referenceMonth = `${newForm.year}-${String(monthIdx + 1).padStart(2, "0")}-01`;
    const due =
      overrides?.due ??
      (selectedContract
        ? buildDueDate(newForm.year, monthIdx, selectedContract.due_day || 5)
        : newForm.due_date);
    const amount = overrides?.amount ?? Number(newForm.amount_due);
    if (!due) return { ok: false, reason: "Vencimento ausente" };
    if (!(amount > 0)) return { ok: false, reason: "Valor inválido" };

    if (!allowDuplicate) {
      const dups = await findDuplicateReceivables({
        professional_id: newForm.professional_id,
        contract_id: newForm.contract_id || null,
        reference_month: referenceMonth,
      });
      if (dups.length > 0) return { ok: false, reason: "duplicate" };
    }

    const firstRoom = newRoomIds[0] ?? null;
    const insertPayload = {
      kind: (newForm.contract_id ? "contrato" : "avulso") as "contrato" | "avulso",
      contract_id: newForm.contract_id || null,
      booking_id: null,
      professional_id: newForm.professional_id,
      room_id: firstRoom,
      reference_month: referenceMonth,
      due_date: due,
      amount_due: amount,
      notes: newForm.notes || null,
      status: "a_receber" as const,
    };
    const { data: ins, error } = await supabase
      .from("receivables")
      .insert(insertPayload)
      .select("id")
      .single();
    if (error) return { ok: false, reason: error.message };
    // insert receivable_rooms when we have multiple rooms (or even one — keeps source of truth)
    if (ins?.id && newRoomIds.length > 0) {
      const rows = newRoomIds.map((roomId) => ({ receivable_id: ins.id, room_id: roomId }));
      const { error: rrErr } = await supabase.from("receivable_rooms").insert(rows);
      if (rrErr) {
        // Rollback: não deixar recebível "incompleto" sem as salas selecionadas
        await supabase.from("receivables").delete().eq("id", ins.id);
        return { ok: false, reason: `Falha ao vincular salas: ${rrErr.message}` };
      }
    }
    await audit("receivable.manual_create", ins?.id ?? null, {
      ...insertPayload,
      room_ids: newRoomIds,
      duplicated: allowDuplicate,
      reason: newForm.notes || null,
    });
    return { ok: true };
  }


  async function saveNewReceivableSingle() {
    if (!newForm.professional_id) return toast.error("Selecione um profissional.");
    if (!newForm.notes.trim())
      return toast.error("Informe a observação/motivo para criar o recebível.");
    setSavingNew(true);
    try {
      const res = await insertOneReceivable(newForm.month);
      if (!res.ok && res.reason === "duplicate") {
        const dups = await findDuplicateReceivables({
          professional_id: newForm.professional_id,
          contract_id: newForm.contract_id || null,
          reference_month: `${newForm.year}-${String(newForm.month + 1).padStart(2, "0")}-01`,
        });
        const det = dups
          .map((d) => `${brl(d.amount_due)} · vencimento ${formatDateOnlyBR(d.due_date)} · ${labelOf(RECEIVABLE_STATUS_LABELS, d.status)}`)
          .join("\n");
        const ok = await ask({
          title: "Já existe recebível para este mês",
          description: `${det}\n\nGerar outro mesmo assim?`,
          confirmLabel: "Gerar mesmo assim",
        });
        if (!ok) {
          setSavingNew(false);
          return;
        }
        const res2 = await insertOneReceivable(newForm.month, undefined, true);
        if (!res2.ok) toast.error(res2.reason || "Falha ao criar");
        else toast.success("Recebível criado");
      } else if (!res.ok) {
        toast.error(res.reason || "Falha ao criar");
      } else {
        toast.success("Recebível criado");
      }
      setNewOpen(false);
      load();
    } finally {
      setSavingNew(false);
    }
  }

  async function saveNewReceivableBatch() {
    if (!newForm.professional_id) return toast.error("Selecione um profissional.");
    if (!newForm.notes.trim())
      return toast.error("Informe a observação/motivo para criar o recebível.");
    const months = Object.entries(monthsChecked)
      .filter(([, v]) => v)
      .map(([k]) => Number(k));
    if (months.length === 0) return toast.error("Marque pelo menos um mês.");
    setSavingNew(true);
    try {
      const dupMonths: number[] = [];
      const dupDetails: string[] = [];
      for (const m of months) {
        const dups = await findDuplicateReceivables({
          professional_id: newForm.professional_id,
          contract_id: newForm.contract_id || null,
          reference_month: `${newForm.year}-${String(m + 1).padStart(2, "0")}-01`,
        });
        if (dups.length > 0) {
          dupMonths.push(m);
          for (const d of dups) {
            dupDetails.push(
              `${MONTHS_PT[m]}: ${brl(d.amount_due)} · vencimento ${formatDateOnlyBR(d.due_date)} · ${labelOf(RECEIVABLE_STATUS_LABELS, d.status)}`,
            );
          }
        }
      }
      let allowDup = false;
      if (dupMonths.length > 0) {
        const ok = await ask({
          title: "Já existem recebíveis nos meses marcados",
          description: `${dupDetails.join("\n")}\n\nGerar mesmo assim para todos os meses marcados?`,
          confirmLabel: "Gerar mesmo assim",
        });
        if (!ok) {
          setSavingNew(false);
          return;
        }
        allowDup = true;
      }
      let created = 0;
      for (const m of months) {
        const res = await insertOneReceivable(m, undefined, allowDup);
        if (res.ok) created++;
      }
      toast.success(`${created} recebível(is) gerados`);
      setNewOpen(false);
      load();
    } finally {
      setSavingNew(false);
    }
  }

  /** O que a linha da tabela e o cartão do celular mostram sobre um recebível. */
  function receivableView(r: Receivable) {
    const eff = effectiveOf(r);
    const due = Number(r.amount_due);
    const paid = Number(r.amount_paid ?? 0);
    const credit = Number(r.credit_applied_amount ?? 0);
    const saldo = Math.max(due - paid - credit, 0);
    const showPartial = eff === "parcial" || (eff === "atrasado" && paid > 0);
    const isLoss = r.status === "cancelado" && r.cancel_type === "perda_contrato";
    const isWrong = r.status === "cancelado" && r.cancel_type === "cobranca_errada";
    const label = isLoss ? "Perdido" : isWrong ? "Cancelada (errada)" : STATUS_LABEL[eff];
    const roomList = roomListOf(r);
    const roomText = roomList.join(", ");
    const roomCount = roomList.length;
    return { eff, due, paid, saldo, showPartial, label, roomText, roomCount };
  }

  function receivableActions(r: Receivable): RowAction[] {
    const eff = effectiveOf(r);
    const paid = Number(r.amount_paid ?? 0);
    const hasReceiptForRec = receiptsByRec.has(r.id);
    const hasAnyPaymentWithoutReceipt = (paymentsByRec.get(r.id) ?? []).some(
      (p) => p.status === "ativo" && !receiptsByPayment.has(p.id),
    );
    const list: RowAction[] = [];
    if (r.attachment_path) {
      list.push({ key: "comprovante", label: "Baixar comprovante", icon: Download, onSelect: () => downloadAttachment(r.attachment_path!) });
    }
    list.push({ key: "historico", label: "Histórico de pagamentos", shortLabel: "Histórico", icon: History, onSelect: () => openHistory(r) });
    if (canEdit && eff !== "cancelado" && eff !== "recebido") {
      list.push({ key: "baixa", label: "Dar baixa", icon: Check, iconClassName: "text-success-ink", onSelect: () => openPay(r) });
    }
    if (canEdit && paid > 0 && r.status !== "cancelado") {
      list.push({ key: "estornar", label: "Estornar pagamento", icon: Undo2, onSelect: () => openRevert(r) });
    }
    if (canEdit && hasAnyPaymentWithoutReceipt) {
      list.push({ key: "gerar-recibo", label: "Gerar recibo", icon: FileText, iconClassName: "text-primary-ink", onSelect: () => handleGenerateReceipt(r) });
    }
    if (hasReceiptForRec) {
      list.push({ key: "baixar-recibo", label: "Baixar recibo", icon: FileText, iconClassName: "text-success-ink", onSelect: () => handleDownloadReceipt(r) });
    }
    if (canEdit && hasReceiptForRec) {
      list.push({ key: "cancelar-recibo", label: "Cancelar recibo", icon: Ban, destructive: true, onSelect: () => handleCancelReceipt(r) });
    }
    if (canEdit && r.status !== "cancelado") {
      list.push({ key: "cancelar", label: "Cancelar recebível (perda/errada)", icon: XCircle, destructive: true, onSelect: () => openCancel(r) });
    }
    if (canEdit) {
      list.push({ key: "editar", label: "Editar", icon: Pencil, onSelect: () => openEdit(r) });
    }
    if (canEdit && r.kind === "contrato" && r.contract_id) {
      list.push({ key: "regerar", label: "Regerar parcelas do contrato", icon: RefreshCw, onSelect: () => regenerateContract(r.contract_id!) });
    }
    if (canEdit) {
      list.push({ key: "excluir", label: "Excluir", icon: Trash2, destructive: true, onSelect: () => removeRow(r) });
    }
    return list;
  }

  const activeFilterCount =
    (kindFilter !== "all" ? 1 : 0) + (statusFilter.selected.size < RECEIVABLE_BUCKETS.length ? 1 : 0);
  const hiddenOnMobile = filtersOpen ? "" : "max-md:hidden";

  // totais do cabeçalho: cor só quando há valor; carregando mostra traço, nunca "R$ 0,00"
  const totalTone = (v: number, tone: string) => (loading || toCents(v) === 0 ? "text-muted-foreground" : tone);
  const totalText = (v: number) => (loading ? "—" : brl(v));

  const emptyContent = loading ? (
    "Carregando..."
  ) : statusFilter.selected.size === 0 ? (
    <span className="inline-flex flex-wrap items-center justify-center gap-2">
      Nenhum status selecionado.
      <Button variant="outline" size="sm" className="max-md:h-11" onClick={statusFilter.showAll}>
        Mostrar todos
      </Button>
    </span>
  ) : (
    "Nenhum recebível."
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-serif text-3xl">Financeiro</h1>
        <p className="text-muted-foreground">Recebíveis, contas a pagar e análise anual.</p>
      </div>

      <Tabs value={financeView} onValueChange={(v) => setFinanceView(v as typeof financeView)}>
        {/* No celular as três abas dividem a largura e o rótulo quebra em vez de cortar. */}
        <TabsList className="max-w-full justify-start max-md:grid max-md:h-auto max-md:w-full max-md:grid-cols-3">
          <TabsTrigger value="recebiveis" className={TAB_ON_MOBILE}>Recebíveis</TabsTrigger>
          <TabsTrigger value="contas_a_pagar" className={TAB_ON_MOBILE}>Contas a pagar</TabsTrigger>
          <TabsTrigger value="analise" className={TAB_ON_MOBILE}>Análise financeira</TabsTrigger>
        </TabsList>

        <TabsContent value="recebiveis" className="mt-4 space-y-6">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-muted-foreground">
                Recebíveis por vencimento · {format(monthRef, "MMMM 'de' yyyy", { locale: ptBR })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <MonthNavigator value={monthRef} onChange={setMonthRef} />
              {canEdit && (
                <Button onClick={openNewReceivable}>
                  <Plus className="mr-2 h-4 w-4" />
                  Novo recebível
                </Button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 md:gap-4 lg:grid-cols-4">
            <Card>
              <CardHeader className="pb-2 max-md:p-3 max-md:pb-1">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  A receber
                </CardTitle>
              </CardHeader>
              <CardContent className="max-md:p-3 max-md:pt-0">
                <div className={cn("font-sans font-semibold tabular-nums tracking-tight text-lg md:text-3xl", totalTone(totals.a_receber, "text-warning-ink"))}>{totalText(totals.a_receber)}</div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2 max-md:p-3 max-md:pb-1">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  Recebido
                </CardTitle>
              </CardHeader>
              <CardContent className="max-md:p-3 max-md:pt-0">
                <div className={cn("font-sans font-semibold tabular-nums tracking-tight text-lg md:text-3xl", totalTone(totals.recebido, "text-success-ink"))}>{totalText(totals.recebido)}</div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2 max-md:p-3 max-md:pb-1">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  Em atraso
                </CardTitle>
              </CardHeader>
              <CardContent className="max-md:p-3 max-md:pt-0">
                <div className={cn("font-sans font-semibold tabular-nums tracking-tight text-lg md:text-3xl", totalTone(totals.atrasado, "text-destructive"))}>{totalText(totals.atrasado)}</div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2 max-md:p-3 max-md:pb-1">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  Perda do mês
                </CardTitle>
              </CardHeader>
              <CardContent className="max-md:p-3 max-md:pt-0">
                <div className={cn("font-sans font-semibold tabular-nums tracking-tight text-lg md:text-3xl", totalTone(totals.lost, "text-destructive"))}>{totalText(totals.lost)}</div>
              </CardContent>
            </Card>
          </div>

          {/* No celular o cartão externo some, para os cartões da lista não ficarem aninhados. */}
          <Card className="max-md:border-0 max-md:bg-transparent max-md:shadow-none">
            <CardContent className="space-y-4 p-4 max-md:p-0">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex w-full gap-2 md:contents">
                  <div className="relative min-w-0 flex-1 md:max-w-sm">
                    <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      placeholder="Buscar profissional..."
                      aria-label="Buscar profissional"
                      className="pl-9"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                  <FiltersToggle
                    count={activeFilterCount}
                    open={filtersOpen}
                    onToggle={() => setFiltersOpen((v) => !v)}
                    controls="recebiveis-filtro-tipo recebiveis-filtro-status"
                  />
                </div>
                <Select
                  value={kindFilter}
                  onValueChange={(v) => setKindFilter(v as typeof kindFilter)}
                >
                  <SelectTrigger
                    id="recebiveis-filtro-tipo"
                    aria-label="Tipo de recebível"
                    className={cn("w-full md:w-[180px]", hiddenOnMobile)}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Todos os tipos</SelectItem>
                    <SelectItem value="contrato">Apenas contratos</SelectItem>
                    <SelectItem value="avulso">Apenas avulsos</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-4">
                <div id="recebiveis-filtro-status" className={hiddenOnMobile}>
                  <StatusToggleFilter
                    options={RECEIVABLE_BUCKETS.map((b) => ({ ...RECEIVABLE_BUCKET_META[b], value: b, count: bucketCounts[b] }))}
                    selected={statusFilter.selected}
                    onToggle={statusFilter.toggle}
                    label="Status exibidos"
                  />
                </div>

                {/* Celular: um cartão por recebível */}
                <div className="space-y-3 md:hidden">
                  <div className="flex items-center justify-between gap-2">
                    <p className="min-w-0 text-xs text-muted-foreground">
                      Exibindo {filtered.length} de {rows.length}
                    </p>
                    <CardSort
                      sort={tableSort}
                      label="Ordenar recebíveis por"
                      options={[
                        { value: "profissional", label: "Por profissional" },
                        { value: "tipo", label: "Por tipo" },
                        { value: "sala", label: "Por sala" },
                        { value: "vencimento", label: "Por vencimento" },
                        { value: "valor", label: "Por valor" },
                        { value: "status", label: "Por status" },
                      ]}
                    />
                  </div>
                  <ul className="space-y-3">
                    {loading || filtered.length === 0 ? (
                      <li className="rounded-xl border bg-card p-6 text-center text-sm text-muted-foreground">
                        {emptyContent}
                      </li>
                    ) : (
                      sortedRows.map((r) => {
                        const v = receivableView(r);
                        const name = profMap.get(r.professional_id) ?? "—";
                        return (
                          <li key={r.id} className="space-y-3 rounded-xl border bg-card p-3 text-card-foreground shadow">
                            <div>
                              <div className="flex items-start justify-between gap-2">
                                <h2 className="min-w-0 break-words font-sans text-base font-semibold">{name}</h2>
                                <Badge variant={STATUS_VARIANT[v.eff]} className="shrink-0 whitespace-nowrap">
                                  {v.label}
                                </Badge>
                              </div>
                              <p className="break-words text-sm text-muted-foreground">
                                Ref. {format(parseISO(r.reference_month), "MMM/yyyy", { locale: ptBR })}
                                {" · "}
                                {labelOf(RECEIVABLE_KIND_LABELS, r.kind)}
                                {v.roomText && <> · {v.roomCount > 2 ? `${v.roomCount} salas` : v.roomText}</>}
                              </p>
                            </div>
                            <dl className="flex flex-wrap justify-between gap-x-3 gap-y-2 text-sm tabular-nums">
                              <div>
                                <dt className="text-xs text-muted-foreground">Vencimento</dt>
                                <dd>{format(parseISO(r.due_date), "dd/MM/yyyy")}</dd>
                              </div>
                              <div className="ml-auto text-right">
                                <dt className="text-xs text-muted-foreground">Valor</dt>
                                <dd className="font-semibold">{brl(v.due)}</dd>
                                {v.showPartial && (
                                  <dd className="text-xs text-muted-foreground">
                                    Pago {brl(v.paid)} · Saldo {brl(v.saldo)}
                                  </dd>
                                )}
                              </div>
                            </dl>
                            <CardActions
                              actions={receivableActions(r)}
                              subject={name}
                              preferred={["baixa", "gerar-recibo", "baixar-recibo", "historico", "editar"]}
                            />
                          </li>
                        );
                      })
                    )}
                  </ul>
                </div>

                <div className="rounded-md border max-md:hidden">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <SortableTableHead sort={tableSort} column="profissional">Profissional</SortableTableHead>
                        <SortableTableHead sort={tableSort} column="tipo">Tipo</SortableTableHead>
                        <SortableTableHead sort={tableSort} column="sala">Sala</SortableTableHead>
                        <SortableTableHead sort={tableSort} column="vencimento">Vencimento</SortableTableHead>
                        <SortableTableHead sort={tableSort} column="valor">Valor</SortableTableHead>
                        <SortableTableHead sort={tableSort} column="status">Status</SortableTableHead>
                        <TableHead className="text-right">Ações</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {loading || filtered.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                            {emptyContent}
                          </TableCell>
                        </TableRow>
                      ) : (
                        sortedRows.map((r) => {
                          const v = receivableView(r);
                          const name = profMap.get(r.professional_id) ?? "—";
                          return (
                            <TableRow key={r.id}>
                              <TableCell className="font-medium">{name}</TableCell>
                              <TableCell>
                                <Badge variant="outline">{labelOf(RECEIVABLE_KIND_LABELS, r.kind)}</Badge>
                              </TableCell>
                              <TableCell className="text-sm">
                                {!v.roomText ? (
                                  "—"
                                ) : v.roomCount > 2 ? (
                                  <span title={v.roomText}>{v.roomCount} salas</span>
                                ) : (
                                  v.roomText
                                )}
                              </TableCell>
                              <TableCell className="text-sm">{format(parseISO(r.due_date), "dd/MM/yyyy")}</TableCell>
                              <TableCell className="text-sm">
                                <div>{brl(v.due)}</div>
                                {v.showPartial && (
                                  <div className="text-xs text-muted-foreground">
                                    Pago {brl(v.paid)} · Saldo {brl(v.saldo)}
                                  </div>
                                )}
                              </TableCell>
                              <TableCell>
                                <Badge variant={STATUS_VARIANT[v.eff]} className="whitespace-nowrap">{v.label}</Badge>
                              </TableCell>
                              <TableCell className="text-right">
                                <TableRowActions actions={receivableActions(r)} subject={name} />
                              </TableCell>
                            </TableRow>
                          );
                        })
                      )}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="contas_a_pagar" className="mt-4">
          <PayablesPanel />
        </TabsContent>

        <TabsContent value="analise" className="mt-4">
          <FinancialAnalysisPanel />
        </TabsContent>
      </Tabs>

      {/* Baixa (cria pagamento) */}
      <Dialog open={payOpen} onOpenChange={setPayOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-serif">Registrar pagamento</DialogTitle>
            <DialogDescription>
              {payRow && (
                <>
                  {profMap.get(payRow.professional_id)} · previsto {brl(payRow.amount_due)} · saldo{" "}
                  {brl(
                    Math.max(
                      Number(payRow.amount_due) -
                        Number(payRow.amount_paid ?? 0) -
                        Number(payRow.credit_applied_amount ?? 0),
                      0,
                    ),
                  )}{" "}
                  · venc. {format(parseISO(payRow.due_date), "dd/MM/yyyy")}
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="f-valor-pago-r">Valor pago (R$)</Label>
                <Input id="f-valor-pago-r"
                  type="number"
                  step="0.01"
                  value={payForm.amount_paid}
                  onChange={(e) => setPayForm({ ...payForm, amount_paid: e.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="f-data-do-pagamento">Data do pagamento</Label>
                <Input id="f-data-do-pagamento"
                  type="date"
                  value={payForm.paid_at}
                  onChange={(e) => setPayForm({ ...payForm, paid_at: e.target.value })}
                />
              </div>
            </div>
            {payRow &&
              Number(payForm.amount_paid || 0) + Number(payRow.amount_paid ?? 0) + Number(payRow.credit_applied_amount ?? 0) <
                Number(payRow.amount_due) - 0.001 && (
                <div className="space-y-3 rounded-md border bg-muted/30 p-3">
                  <p className="text-sm font-medium">
                    Pagamento parcial — informe a nova data de vencimento do saldo restante.
                  </p>
                  <div className="space-y-2">
                    <Label htmlFor="f-nova-data-de-vencimento-do-saldo">Nova data de vencimento do saldo *</Label>
                    <Input id="f-nova-data-de-vencimento-do-saldo"
                      type="date"
                      value={payForm.remaining_due_date}
                      onChange={(e) => setPayForm({ ...payForm, remaining_due_date: e.target.value })}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="f-motivo-opcional">Motivo (opcional)</Label>
                    <Input id="f-motivo-opcional"
                      value={payForm.remaining_due_reason}
                      onChange={(e) => setPayForm({ ...payForm, remaining_due_reason: e.target.value })}
                    />
                  </div>
                </div>
              )}
            {payRow &&
              Number(payForm.amount_paid || 0) + Number(payRow.amount_paid ?? 0) + Number(payRow.credit_applied_amount ?? 0) >
                Number(payRow.amount_due) + 0.001 && (
                <div className="space-y-3 rounded-md border bg-muted/30 p-3">
                  <p className="text-sm font-medium">Pagamento maior que o valor da cobrança</p>
                  <p className="text-sm text-muted-foreground">
                    Foi identificado um pagamento maior que o saldo da cobrança. Como deseja tratar o excedente?
                  </p>
                  {payRow.kind === "avulso" ? (
                    <p className="text-sm">
                      O excedente será adicionado como taxa adicional apenas para este recebível.
                    </p>
                  ) : (
                    <RadioGroup
                      value={payOverpaymentAction}
                      onValueChange={(v) => setPayOverpaymentAction(v as typeof payOverpaymentAction)}
                    >
                      <div className="flex items-center gap-2">
                        <RadioGroupItem value="credit" id="ro-credit" />
                        <Label htmlFor="ro-credit" className="font-normal cursor-pointer">
                          Crédito para abater na próxima cobrança
                        </Label>
                      </div>
                      <div className="flex items-center gap-2">
                        <RadioGroupItem value="fee" id="ro-fee" />
                        <Label htmlFor="ro-fee" className="font-normal cursor-pointer">
                          Taxa adicional apenas para esta cobrança
                        </Label>
                      </div>
                    </RadioGroup>
                  )}
                </div>
              )}
            <div className="space-y-2">
              <Label htmlFor="f-forma-de-pagamento">Forma de pagamento</Label>
              <Select
                value={payForm.payment_method}
                onValueChange={(v) => setPayForm({ ...payForm, payment_method: v })}
              >
                <SelectTrigger id="f-forma-de-pagamento">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAYMENT_METHODS.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="f-observacao">Observação</Label>
              <Textarea id="f-observacao"
                rows={3}
                value={payForm.notes}
                onChange={(e) => setPayForm({ ...payForm, notes: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="f-comprovante-opcional" className="flex items-center gap-2">
                <Paperclip className="h-4 w-4" /> Comprovante (opcional)
              </Label>
              <Input id="f-comprovante-opcional"
                type="file"
                accept=".pdf,.png,.jpg,.jpeg"
                onChange={(e) => setPayFile(e.target.files?.[0] ?? null)}
              />
            </div>
            <div className="flex items-center gap-2 rounded-md border bg-muted/30 p-3">
              <Checkbox
                id="gen-receipt"
                checked={generateReceiptAfterPay}
                onCheckedChange={(v) => setGenerateReceiptAfterPay(v === true)}
              />
              <Label htmlFor="gen-receipt" className="cursor-pointer text-sm font-normal">
                Gerar recibo automaticamente após o pagamento
              </Label>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPayOpen(false)}>
              Cancelar
            </Button>
            <Button onClick={confirmPay} disabled={paying}>
              {paying ? "Salvando..." : "Registrar pagamento"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Estornar pagamento */}
      <Dialog open={revOpen} onOpenChange={setRevOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-serif">Estornar pagamento</DialogTitle>
            <DialogDescription>
              Selecione qual pagamento deseja estornar. O recibo vinculado (se houver) será
              cancelado.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <RadioGroup value={revSelected} onValueChange={setRevSelected}>
              {revPayments.map((p) => {
                const hasRec = receiptsByPayment.has(p.id);
                return (
                  <Label
                    key={p.id}
                    className="flex items-center gap-3 rounded-md border p-3 cursor-pointer"
                  >
                    <RadioGroupItem value={p.id} />
                    <div className="flex-1 text-sm">
                      <div className="font-medium">
                        {brl(Number(p.amount))} · {p.payment_method ?? "—"}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        Pago em {format(parseISO(p.paid_at), "dd/MM/yyyy")}{" "}
                        {hasRec && "· Recibo emitido"}
                      </div>
                    </div>
                  </Label>
                );
              })}
            </RadioGroup>
            <div className="space-y-2">
              <Label htmlFor="f-motivo-do-estorno">Motivo do estorno</Label>
              <Textarea id="f-motivo-do-estorno"
                rows={3}
                value={revReason}
                onChange={(e) => setRevReason(e.target.value)}
                placeholder="Obrigatório"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRevOpen(false)}>
              Cancelar
            </Button>
            <Button variant="destructive" onClick={confirmRevert} disabled={revSaving}>
              {revSaving ? "Estornando…" : "Confirmar estorno"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Cancelar recebível (perda / cobrança errada) */}
      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-serif">Cancelar recebível</DialogTitle>
            <DialogDescription>
              Escolha o tipo de cancelamento. "Perda" entra na análise financeira como perda;
              "Cobrança errada" não entra no previsto/perda.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <RadioGroup
              value={cancelType}
              onValueChange={(v) => setCancelType(v as typeof cancelType)}
            >
              <Label className="flex items-start gap-3 rounded-md border p-3 cursor-pointer">
                <RadioGroupItem value="perda_contrato" className="mt-1" />
                <div>
                  <div className="font-medium">Perda — contrato cancelado</div>
                  <div className="text-xs text-muted-foreground">
                    O saldo não recebido entra como perda financeira do período.
                  </div>
                </div>
              </Label>
              <Label className="flex items-start gap-3 rounded-md border p-3 cursor-pointer">
                <RadioGroupItem value="cobranca_errada" className="mt-1" />
                <div>
                  <div className="font-medium">Cobrança gerada errada</div>
                  <div className="text-xs text-muted-foreground">
                    Cobrança duplicada/incorreta. Não entra como previsto nem como perda. Pagamentos
                    e recibos vinculados serão cancelados.
                  </div>
                </div>
              </Label>
            </RadioGroup>
            <div className="space-y-2">
              <Label htmlFor="f-motivo">Motivo</Label>
              <Textarea id="f-motivo"
                rows={3}
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Obrigatório"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelOpen(false)}>
              Voltar
            </Button>
            <Button variant="destructive" onClick={confirmCancel} disabled={cancelSaving}>
              {cancelSaving ? "Cancelando…" : "Confirmar cancelamento"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Histórico de pagamentos */}
      <Dialog open={histOpen} onOpenChange={setHistOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-serif">Histórico de pagamentos</DialogTitle>
            <DialogDescription>
              {histRow && (
                <>
                  {profMap.get(histRow.professional_id)} · {brl(histRow.amount_due)}
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {histPayments.length === 0 && (
              <p className="text-sm text-muted-foreground">Nenhum pagamento registrado.</p>
            )}
            {histPayments.map((p) => {
              const rc = histReceipts.get(p.id);
              return (
                <div
                  key={p.id}
                  className="flex items-center justify-between gap-3 rounded-md border p-3 text-sm"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">
                      {brl(Number(p.amount))} · {p.payment_method ?? "—"}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {format(parseISO(p.paid_at), "dd/MM/yyyy")}
                      {p.status !== "ativo" && ` · ${p.status}`}
                      {p.reverse_reason && ` — motivo: ${p.reverse_reason}`}
                      {rc && ` · Recibo ${rc.receipt_number}`}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <Badge variant={p.status === "ativo" ? "success" : "outline"}>{labelOf(PAYMENT_STATUS_LABELS, p.status)}</Badge>
                    {rc && (
                      <Button
                        size="icon"
                        variant="ghost"
                        title="Baixar recibo"
                        onClick={() => downloadReceiptForPayment(p.id)}
                      >
                        <Download className="h-4 w-4 text-success-ink" />
                      </Button>
                    )}
                    {canEdit && p.status === "ativo" && !rc && histRow && (
                      <Button
                        size="icon"
                        variant="ghost"
                        title="Gerar recibo deste pagamento"
                        onClick={() => generateReceiptForPayment(histRow, p.id)}
                      >
                        <FileText className="h-4 w-4 text-primary-ink" />
                      </Button>
                    )}
                    {canEdit && rc && histRow && (
                      <Button
                        size="icon"
                        variant="ghost"
                        title="Cancelar recibo deste pagamento"
                        onClick={() => cancelReceiptForPayment(histRow, p.id)}
                      >
                        <Ban className="h-4 w-4 text-destructive" />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}

          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setHistOpen(false)}>
              Fechar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Editar parcela */}
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-serif">Editar parcela</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="f-valor-previsto-r">Valor previsto (R$)</Label>
                <Input id="f-valor-previsto-r"
                  type="number"
                  step="0.01"
                  value={editForm.amount_due}
                  onChange={(e) => setEditForm({ ...editForm, amount_due: e.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="f-vencimento">Vencimento</Label>
                <Input id="f-vencimento"
                  type="date"
                  value={editForm.due_date}
                  onChange={(e) => setEditForm({ ...editForm, due_date: e.target.value })}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="f-observacao-2">Observação</Label>
              <Textarea id="f-observacao-2"
                rows={3}
                value={editForm.notes}
                onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditOpen(false)}>
              Cancelar
            </Button>
            <Button onClick={saveEdit} disabled={editSaving}>
              {editSaving ? "Salvando…" : "Salvar"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Novo recebível */}
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle className="font-serif">Novo recebível</DialogTitle>
            <DialogDescription>
              Crie um recebível manualmente. Permitido para recriar cobranças excluídas ou para
              registros avulsos.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="f-profissional">Profissional *</Label>
                <Select
                  value={newForm.professional_id}
                  onValueChange={(v) => {
                    setNewForm({ ...newForm, professional_id: v, contract_id: "" });
                    setNewRoomIds([]);
                  }}
                >
                  <SelectTrigger id="f-profissional">
                    <SelectValue placeholder="Selecione..." />
                  </SelectTrigger>
                  <SelectContent>
                    {profs.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.full_name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="f-contrato-opcional">Contrato (opcional)</Label>
                <Select
                  value={newForm.contract_id || "none"}
                  onValueChange={(v) => {
                    setNewForm({
                      ...newForm,
                      contract_id: v === "none" ? "" : v,
                      kind: v === "none" ? "avulso" : "contrato",
                    });
                    if (v === "none") setNewRoomIds([]);
                  }}
                  disabled={!newForm.professional_id}
                >
                  <SelectTrigger id="f-contrato-opcional">
                    <SelectValue placeholder="Sem contrato (avulso)" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Sem contrato (avulso)</SelectItem>
                    {contractsForProf.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {labelOf(CONTRACT_STATUS_LABELS, c.status)} · {formatDateOnlyBR(c.start_date)}
                        {c.end_date ? ` a ${formatDateOnlyBR(c.end_date)}` : ""} · {brl(c.monthly_value)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="f-ano">Ano</Label>
                <Input id="f-ano"
                  type="number"
                  value={newForm.year}
                  onChange={(e) => setNewForm({ ...newForm, year: Number(e.target.value) })}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="f-mes">Mês</Label>
                <Select
                  value={String(newForm.month)}
                  onValueChange={(v) => setNewForm({ ...newForm, month: Number(v) })}
                >
                  <SelectTrigger id="f-mes">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MONTHS_PT.map((m, i) => (
                      <SelectItem key={i} value={String(i)}>
                        {m}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="f-vencimento-2">Vencimento</Label>
                <Input id="f-vencimento-2"
                  type="date"
                  value={newForm.due_date}
                  onChange={(e) => setNewForm({ ...newForm, due_date: e.target.value })}
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="f-valor-r">Valor (R$)</Label>
              <Input id="f-valor-r"
                type="number"
                step="0.01"
                value={newForm.amount_due}
                onChange={(e) => setNewForm({ ...newForm, amount_due: e.target.value })}
              />
            </div>

            <div className="space-y-2">
              <Label>
                {newForm.contract_id
                  ? "Salas identificadas no contrato"
                  : "Salas vinculadas ao recebível"}
              </Label>
              <div className="grid grid-cols-2 gap-1 rounded-md border p-3 sm:grid-cols-3">
                {rooms.length === 0 && (
                  <p className="text-xs text-muted-foreground">Nenhuma sala cadastrada.</p>
                )}
                {rooms.map((r) => {
                  const checked = newRoomIds.includes(r.id);
                  return (
                    <Label
                      key={r.id}
                      className="flex items-center gap-2 rounded p-2 text-xs cursor-pointer hover:bg-muted/30"
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => {
                          setNewRoomIds((prev) =>
                            v === true
                              ? Array.from(new Set([...prev, r.id]))
                              : prev.filter((id) => id !== r.id),
                          );
                        }}
                      />
                      {r.name}
                    </Label>
                  );
                })}
              </div>
              {newRoomIds.length > 1 && (
                <p className="text-xs text-muted-foreground">
                  {newRoomIds.length} salas selecionadas — todas aparecerão no recibo.
                </p>
              )}
            </div>


            <div className="space-y-2">
              <Label htmlFor="f-observacao-motivo">Observação / motivo</Label>
              <Textarea id="f-observacao-motivo"
                rows={2}
                value={newForm.notes}
                onChange={(e) => setNewForm({ ...newForm, notes: e.target.value })}
                placeholder="Ex.: Recebível recriado por exclusão indevida."
              />
            </div>

            {newForm.professional_id && (
              <div className="rounded-md border p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-sm font-medium">
                    Meses sem recebível encontrado · {newForm.year}
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                  {monthAvailability.map((m) => {
                    if (!m.inRange)
                      return (
                        <div
                          key={m.idx}
                          className="rounded p-2 text-xs text-muted-foreground italic"
                        >
                          {m.label} — fora do contrato
                        </div>
                      );
                    if (m.exists)
                      return (
                        <div
                          key={m.idx}
                          className="rounded bg-muted/40 p-2 text-xs text-muted-foreground"
                        >
                          {m.label} — já existe
                        </div>
                      );
                    return (
                      <Label
                        key={m.idx}
                        className="flex items-center gap-2 rounded p-2 text-xs cursor-pointer hover:bg-muted/30"
                      >
                        <Checkbox
                          checked={!!monthsChecked[m.idx]}
                          onCheckedChange={(v) =>
                            setMonthsChecked((s) => ({ ...s, [m.idx]: v === true }))
                          }
                        />
                        {m.label} — gerar
                      </Label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
          <DialogFooter className="flex-wrap gap-2">
            <Button variant="outline" onClick={() => setNewOpen(false)}>
              Cancelar
            </Button>
            <Button variant="secondary" disabled={savingNew} onClick={saveNewReceivableBatch}>
              Gerar meses marcados
            </Button>
            <Button disabled={savingNew} onClick={saveNewReceivableSingle}>
              Gerar apenas mês selecionado
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
