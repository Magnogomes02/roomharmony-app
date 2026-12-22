import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { isScheduleOver } from "@/lib/contractBookings";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Users, DoorOpen, FileText, Calendar, AlertTriangle, DollarSign, ScrollText, ChevronDown,
} from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { WeekScheduleByRoomCard } from "@/components/WeekScheduleByRoomCard";
import { startOfMonth, endOfMonth, startOfWeek, addDays, differenceInCalendarDays, startOfDay } from "date-fns";
import { parseDateOnlyLocal, formatDateOnlyBR, toDateOnlyString } from "@/lib/dateOnly";
import { computeEffectiveStatus as computePayableEffectiveStatus, generateRecurringForYear } from "@/lib/payablesStatus";
import { createNotification } from "@/lib/notifications";
import { applyPendingCredits } from "@/lib/creditApplications";
import { summarizeReceivables, type ReceivableTotalsRow } from "@/lib/receivableTotals";
import { auditActionLabel, auditEntityLabel } from "@/lib/labels";

export const Route = createFileRoute("/_app/dashboard")({
  component: DashboardPage,
});

function brl(v: number) {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

/** Mesmo rótulo e mesma regra do selo de renovação em Contratos. */
function overdueLabel(daysLeft: number) {
  return daysLeft === -1 ? "Vencido ontem" : `Vencido há ${Math.abs(daysLeft)} dias`;
}

function DashboardPage() {
  const { user, role } = useAuth();
  const [showFinDetails, setShowFinDetails] = useState(false);

  const { data: stats, isLoading } = useQuery({
    queryKey: ["dashboard-stats"],
    queryFn: async () => {
      const now = new Date();
      const weekStart = startOfWeek(now, { weekStartsOn: 1 });
      weekStart.setHours(0, 0, 0, 0);
      const weekEnd = addDays(weekStart, 7);
      const monthStart = toDateOnlyString(startOfMonth(now));
      const monthEnd = toDateOnlyString(endOfMonth(now));

      await generateRecurringForYear(now.getFullYear());
      try {
        await Promise.all([applyPendingCredits("payable"), applyPendingCredits("receivable")]);
      } catch (err) {
        console.warn("applyPendingCredits falhou", err);
      }

      const [profs, rooms, contracts, weekBookings, conflicts, receivables, payables, audits, expiringContracts, allProfessionals, allSchedules, allRooms] = await Promise.all([
        supabase.from("professionals").select("id", { count: "exact", head: true }).eq("active", true),
        supabase.from("rooms").select("id", { count: "exact", head: true }).eq("active", true),
        supabase.from("contracts").select("id", { count: "exact", head: true }).eq("status", "ativo"),
        supabase.from("bookings").select("id,status")
          .lt("start_at", weekEnd.toISOString())
          .gt("end_at", weekStart.toISOString())
          .in("status", ["ativa", "conflito"]),
        supabase.from("booking_conflicts").select("id", { count: "exact", head: true }).eq("status", "pendente"),
        supabase.from("receivables").select("kind,status,cancel_type,due_date,amount_due,amount_paid,credit_applied_amount,remaining_due_date")
          .gte("due_date", monthStart).lte("due_date", monthEnd),
        supabase.from("payables").select("kind,status,due_date,amount_due,amount_paid,credit_applied_amount,remaining_due_date")
          .gte("reference_month", monthStart).lte("reference_month", monthEnd)
          .or("kind.eq.avulso,parent_payable_id.not.is.null"),
        supabase.from("audit_logs").select("id, action, entity_type, created_at, metadata").order("created_at", { ascending: false }).limit(5),
        supabase.from("contracts").select("id,professional_id,end_date,status,renewal_decision").eq("status", "ativo").not("end_date", "is", null),
        supabase.from("professionals").select("id,full_name"),
        supabase.from("contract_schedules").select("*"),
        supabase.from("rooms").select("id,name"),
      ]);

      const fin = {
        aReceberContrato: 0, aReceberAvulso: 0,
        recebidoContrato: 0, recebidoAvulso: 0,
        atrasadoContrato: 0, atrasadoAvulso: 0,
      };
      // regra única de totais (Dashboard, Financeiro e Análise): src/lib/receivableTotals.ts
      const recRows = (receivables.data ?? []) as (ReceivableTotalsRow & { kind: string })[];
      for (const [k, kind] of [["Contrato", "contrato"], ["Avulso", "avulso"]] as const) {
        const t = summarizeReceivables(recRows.filter((r) => r.kind === kind));
        fin[`aReceber${k}`] = t.toReceive;
        fin[`recebido${k}`] = t.received;
        fin[`atrasado${k}`] = t.overdue;
      }

      const pag = {
        aPagarRecorrente: 0, aPagarAvulso: 0,
        pagoRecorrente: 0, pagoAvulso: 0,
        atrasadoRecorrente: 0, atrasadoAvulso: 0,
      };
      for (const p of (payables.data ?? []) as { kind: string; status: string; due_date: string; amount_due: number; amount_paid: number | null; credit_applied_amount: number | null; remaining_due_date: string | null }[]) {
        const due = Number(p.amount_due);
        const paid = Number(p.amount_paid ?? 0);
        const credit = Number(p.credit_applied_amount ?? 0);
        const saldo = Math.max(due - paid - credit, 0);
        const k = p.kind === "avulso" ? "Avulso" : "Recorrente";
        const effectiveStatus = computePayableEffectiveStatus(p);
        if (effectiveStatus === "a_pagar" || effectiveStatus === "parcial") pag[`aPagar${k}` as keyof typeof pag] += saldo;
        else if (effectiveStatus === "atrasado") pag[`atrasado${k}` as keyof typeof pag] += saldo;
        else if (effectiveStatus === "pago") pag[`pago${k}` as keyof typeof pag] += paid;
      }

      const weekRows = (weekBookings.data ?? []) as { status: string }[];
      const weekActive = weekRows.filter((b) => b.status === "ativa").length;
      const weekConflict = weekRows.filter((b) => b.status === "conflito").length;

      // Contratos próximos do vencimento (próximos 30 dias) e vencidos que ainda estão ativos
      const today = startOfDay(new Date());
      const profMap = new Map<string, string>(
        ((allProfessionals.data ?? []) as { id: string; full_name: string }[]).map((p) => [p.id, p.full_name]),
      );
      const roomMap = new Map<string, string>(
        ((allRooms.data ?? []) as { id: string; name: string }[]).map((r) => [r.id, r.name]),
      );
      const schedulesByContract = new Map<string, Set<string>>();
      for (const s of (allSchedules.data ?? []) as { contract_id: string; room_id: string; valid_from: string | null; valid_until: string | null }[]) {
        if (isScheduleOver(s)) continue;
        const set = schedulesByContract.get(s.contract_id) ?? new Set<string>();
        set.add(s.room_id);
        schedulesByContract.set(s.contract_id, set);
      }
      const expiring = ((expiringContracts.data ?? []) as {
        id: string; professional_id: string; end_date: string | null; renewal_decision: string;
      }[])
        .filter((c) => !!c.end_date)
        .map((c) => {
          const end = parseDateOnlyLocal(c.end_date as string);
          // dias de calendário, como em Contratos (o arredondamento por milissegundos errava em 1 dia)
          const diff = differenceInCalendarDays(end, today);
          const roomIds = Array.from(schedulesByContract.get(c.id) ?? []);
          const roomsSummary = roomIds.map((id) => roomMap.get(id) ?? "Sala").join(", ");
          return {
            id: c.id,
            professional_name: profMap.get(c.professional_id) ?? "—",
            end_date: c.end_date as string,
            days_left: diff,
            rooms_summary: roomsSummary,
            will_not_renew: c.renewal_decision === "nao_renovar",
          };
        })
        // Janela de decisão: até 30 dias à frente; vencidos ainda ativos e sem decisão também aparecem.
        .filter((c) => c.days_left <= 30 && (c.days_left >= 0 || !c.will_not_renew))
        .sort((a, b) => a.days_left - b.days_left);

      return {
        professionals: profs.count ?? 0,
        rooms: rooms.count ?? 0,
        contracts: contracts.count ?? 0,
        weekBookings: weekRows.length,
        weekActive,
        weekConflict,
        conflicts: conflicts.count ?? 0,
        fin,
        pag,
        audits: audits.data ?? [],
        expiring,
        // o supabase devolve o erro em vez de lançar: sem isto, a falha viraria "nenhum contrato vencendo"
        expiringFailed: !!expiringContracts.error,
      };
    },
  });

  // Fire notifications once per day when overdue amounts are found
  useEffect(() => {
    if (!stats || !user?.email) return;
    const today = toDateOnlyString(new Date());
    const key = `notif_overdue_checked_${today}`;
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");

    const totalOverdue = (stats.fin.atrasadoContrato ?? 0) + (stats.fin.atrasadoAvulso ?? 0);
    if (totalOverdue > 0) {
      const brl = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
      createNotification(
        user.email,
        "Recebíveis em atraso",
        `Há ${brl(totalOverdue)} em recebíveis vencidos no mês atual. Acesse Financeiro para mais detalhes.`,
        { total_overdue: totalOverdue, date: today },
      );
    }

    if ((stats.conflicts ?? 0) > 0) {
      createNotification(
        user.email,
        "Conflitos de agenda pendentes",
        `${stats.conflicts} conflito(s) de reserva aguardam resolução.`,
        { conflict_count: stats.conflicts, date: today },
      );
    }

    // Avisos de vencimento de contrato (30/15/7 dias) são gerados no servidor por
    // process_contract_renewals(), sem depender deste navegador.
  }, [stats, user?.email]);

  const cards = [
    { label: "Profissionais ativos", value: stats?.professionals, icon: Users, color: "text-primary" },
    { label: "Salas ativas", value: stats?.rooms, icon: DoorOpen, color: "text-success" },
    { label: "Contratos ativos", value: stats?.contracts, icon: FileText, color: "text-primary" },
    {
      label: "Reservas da semana",
      value: stats?.weekBookings,
      icon: Calendar,
      color: "text-success",
      hint: stats
        ? `Ativas: ${stats.weekActive} · Conflitos: ${stats.weekConflict}`
        : undefined,
    },
    { label: "Conflitos pendentes", value: stats?.conflicts, icon: AlertTriangle, color: stats?.conflicts ? "text-destructive" : "text-muted-foreground" },
  ];

  const f = stats?.fin;
  const p = stats?.pag;
  const finState = { ready: !!stats, loading: isLoading, showDetails: showFinDetails };

  return (
    <div className="space-y-6 lg:space-y-8">
      <div>
        <p className="text-sm text-muted-foreground">Olá, {user?.email}</p>
        <h1 className="font-serif text-3xl">Dashboard</h1>
        <div className="text-muted-foreground">
          Visão geral da operação · perfil <Badge variant="secondary">{role ?? "—"}</Badge>
        </div>
      </div>

      {(() => {
        const expiring = stats?.expiring ?? [];
        const overdue = expiring.filter((c) => c.days_left < 0 && !c.will_not_renew).length;
        const upcoming = expiring.filter((c) => c.days_left >= 0 && !c.will_not_renew).length;
        const flagged = expiring.filter((c) => c.will_not_renew).length;
        const hasItems = expiring.length > 0;
        const failed = !isLoading && (!stats || stats.expiringFailed);
        // Sem nada pendente (ou sem dado), o aviso ocupa só uma linha.
        if (isLoading || failed || !hasItems) {
          return (
            <div className="flex items-center justify-between gap-3 border-y border-border py-1 text-xs md:text-sm">
              <p
                role={failed ? "alert" : undefined}
                className={`flex min-w-0 items-center gap-2 ${failed ? "text-foreground" : "text-muted-foreground"}`}
              >
                {failed
                  ? <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                  : <FileText className="h-4 w-4 shrink-0" aria-hidden="true" />}
                {isLoading
                  ? "Carregando vencimentos…"
                  : failed
                    ? "Não foi possível carregar os vencimentos. Recarregue a página."
                    : "Nenhum contrato vencido ou vencendo nos próximos 30 dias."}
              </p>
              <Link to="/contratos" className="inline-flex min-h-11 shrink-0 items-center text-xs font-medium text-primary-ink underline-offset-4 hover:underline md:min-h-8">Decidir em Contratos →</Link>
            </div>
          );
        }
        return (
          <Card className={overdue > 0 ? "border-destructive/40" : "border-warning/60"}>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-x-3 space-y-0 p-4 pb-2 sm:p-6 sm:pb-2">
              <CardTitle className="flex items-center gap-2 font-serif text-xl">
                <AlertTriangle className={`h-5 w-5 shrink-0 ${overdue > 0 ? "text-destructive" : "text-warning"}`} />
                Contratos próximos do vencimento
              </CardTitle>
              <Link to="/contratos" className="inline-flex min-h-11 items-center text-xs font-medium text-primary-ink underline-offset-4 hover:underline md:min-h-0">Decidir em Contratos →</Link>
            </CardHeader>
            <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
              <div className="mb-3 space-y-0.5 text-sm">
                {overdue > 0 && (
                  <p>
                    <span className="font-medium">
                      {overdue === 1 ? "1 vencido precisa de decisão." : `${overdue} vencidos precisam de decisão.`}
                    </span>{" "}
                    <span className="text-muted-foreground">
                      {overdue === 1 ? "Ele não renova sozinho." : "Eles não renovam sozinhos."}
                    </span>
                  </p>
                )}
                {upcoming > 0 && (
                  <p>
                    <span className="font-medium">
                      {upcoming === 1 ? "1 a vencer renova sozinho." : `${upcoming} a vencer renovam sozinhos.`}
                    </span>
                  </p>
                )}
                {flagged > 0 && (
                  <p className="text-muted-foreground">
                    {flagged} marcado{flagged === 1 ? "" : "s"} para não renovar.
                  </p>
                )}
              </div>
              <ul className="divide-y divide-border">
                {expiring.slice(0, 5).map((c) => (
                  <li key={c.id} className="flex items-center justify-between py-2 text-sm">
                    <div className="min-w-0">
                      <p className="truncate font-medium">{c.professional_name}</p>
                      {c.rooms_summary && (
                        <p className="truncate text-xs text-muted-foreground">{c.rooms_summary}</p>
                      )}
                    </div>
                    <div className="ml-3 flex shrink-0 flex-col items-end gap-1 text-right">
                      <p className="text-xs">{formatDateOnlyBR(c.end_date)}</p>
                      {c.will_not_renew ? (
                        <p className="text-xs font-medium text-muted-foreground">Não renova</p>
                      ) : c.days_left < 0 ? (
                        <p className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-xs font-medium text-foreground">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
                          {overdueLabel(c.days_left)}
                        </p>
                      ) : (
                        <p className="text-xs font-medium text-warning-ink">
                          {c.days_left === 0
                            ? "Vence hoje"
                            : c.days_left === 1
                              ? "Vence amanhã"
                              : `Renova em ${c.days_left} dias`}
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              {expiring.length > 5 && (
                <p className="mt-2 text-xs text-muted-foreground">
                  E mais {expiring.length - 5} em Contratos.
                </p>
              )}
            </CardContent>
          </Card>
        );
      })()}

      <Card className="border-border/60">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 p-4 pb-2 sm:p-6 sm:pb-3">
          <CardTitle className="flex items-center gap-2 font-serif text-xl">
            <DollarSign className="h-5 w-5 text-primary" /> Financeiro do mês
          </CardTitle>
          <Link to="/financeiro" className="inline-flex min-h-11 items-center text-xs font-medium text-primary-ink underline-offset-4 hover:underline md:min-h-0">Ver tudo →</Link>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {/* lista no celular, três colunas quando há largura; o detalhamento abre sob demanda na lista */}
          <div className="@container">
            <div id="dashboard-financeiro" className="divide-y divide-border">
              <dl className="grid pb-2 @lg:grid-cols-3 @lg:gap-x-6 @lg:pb-4">
                <FinItem label="A receber" total={(f?.aReceberContrato ?? 0) + (f?.aReceberAvulso ?? 0)}
                  item1={f?.aReceberContrato ?? 0} item2={f?.aReceberAvulso ?? 0} tone="warning" {...finState} />
                <FinItem label="Recebido" total={(f?.recebidoContrato ?? 0) + (f?.recebidoAvulso ?? 0)}
                  item1={f?.recebidoContrato ?? 0} item2={f?.recebidoAvulso ?? 0} tone="success" {...finState} />
                <FinItem label="Em atraso" total={(f?.atrasadoContrato ?? 0) + (f?.atrasadoAvulso ?? 0)}
                  item1={f?.atrasadoContrato ?? 0} item2={f?.atrasadoAvulso ?? 0} tone="destructive" {...finState} />
              </dl>
              <dl className="grid pt-2 @lg:grid-cols-3 @lg:gap-x-6 @lg:pt-4">
                <FinItem label="A pagar" total={(p?.aPagarRecorrente ?? 0) + (p?.aPagarAvulso ?? 0)}
                  item1={p?.aPagarRecorrente ?? 0} item2={p?.aPagarAvulso ?? 0} breakdownLabels={["Recorrente", "Avulso"]} tone="warning" {...finState} />
                <FinItem label="Pago" total={(p?.pagoRecorrente ?? 0) + (p?.pagoAvulso ?? 0)}
                  item1={p?.pagoRecorrente ?? 0} item2={p?.pagoAvulso ?? 0} breakdownLabels={["Recorrente", "Avulso"]} tone="success" {...finState} />
                <FinItem label="Contas em atraso" total={(p?.atrasadoRecorrente ?? 0) + (p?.atrasadoAvulso ?? 0)}
                  item1={p?.atrasadoRecorrente ?? 0} item2={p?.atrasadoAvulso ?? 0} breakdownLabels={["Recorrente", "Avulso"]} tone="destructive" {...finState} />
              </dl>
            </div>
            <Button
              type="button"
              variant="ghost"
              className="mt-1 h-11 w-full text-primary-ink @lg:hidden"
              aria-expanded={showFinDetails}
              aria-controls="dashboard-financeiro"
              onClick={() => setShowFinDetails((v) => !v)}
            >
              {showFinDetails ? "Ocultar detalhes" : "Ver detalhes"}
              <ChevronDown className={`h-4 w-4 ${showFinDetails ? "rotate-180" : ""}`} aria-hidden="true" />
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="@container">
        <Card className="overflow-hidden border-border/60">
          {/* faixa única: 3 + 2 colunas no celular, 5 quando há largura; as divisórias vêm do gap sobre o fundo */}
          <dl className="grid grid-cols-6 gap-px bg-border @2xl:grid-cols-5">
            {cards.map((c, i) => (
              <div key={c.label} className={`bg-card p-3 @2xl:col-span-1 @2xl:p-4 ${i < 3 ? "col-span-2" : "col-span-3"}`}>
                <dt className={`text-xs font-medium text-muted-foreground @2xl:min-h-0 ${i < 3 ? "min-h-8" : ""}`}>{c.label}</dt>
                <dd className="mt-1">
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-sans text-2xl font-semibold tabular-nums tracking-tight">
                      {c.value ?? <span className="text-muted-foreground">—</span>}
                    </span>
                    <c.icon className={`h-4 w-4 shrink-0 ${c.color}`} aria-hidden="true" />
                  </span>
                  {c.hint && <span className="block text-xs text-muted-foreground">{c.hint}</span>}
                </dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>

      <WeekScheduleByRoomCard />

      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <ScrollText className="h-5 w-5 text-primary" />
            <CardTitle className="font-serif text-xl">Últimas ações</CardTitle>
          </div>
        </CardHeader>
        <CardContent>
          {!stats?.audits?.length ? (
            <p className="text-sm text-muted-foreground">Nenhuma ação registrada ainda.</p>
          ) : (
            <ul className="divide-y divide-border">
              {stats.audits.map((a) => (
                <li key={a.id} className="flex items-center justify-between py-3 text-sm">
                  <div>
                    <span className="font-medium">{auditActionLabel(a.action)}</span>
                    <span className="ml-2 text-muted-foreground">· {auditEntityLabel(a.entity_type)}</span>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {new Date(a.created_at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function FinItem({ label, total, item1, item2, breakdownLabels = ["Contratos", "Avulsos"], tone, ready, loading, showDetails }: {
  label: string; total: number; item1: number; item2: number;
  breakdownLabels?: [string, string];
  tone: "warning" | "success" | "destructive"; ready: boolean; loading: boolean; showDetails: boolean;
}) {
  // zerado ou ainda sem dado fica neutro: cor só quando há valor para olhar
  const toneClass = !ready || Math.abs(total) < 0.005
    ? "text-muted-foreground"
    : tone === "warning" ? "text-warning-ink" : tone === "success" ? "text-success-ink" : "text-destructive";
  const [label1, label2] = breakdownLabels;
  const show = (v: number) => (ready ? brl(v) : "—");
  return (
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 py-1.5 @lg:block @lg:py-0">
      <dt className="text-sm text-muted-foreground @lg:text-xs @lg:font-medium @lg:uppercase @lg:tracking-wide">{label}</dt>
      <dd className={`font-sans text-lg font-semibold tabular-nums tracking-tight @lg:mt-1 @lg:text-xl @2xl:text-2xl ${toneClass}`}>
        {loading ? (
          <>
            <Skeleton className="inline-block h-5 w-24 align-middle" />
            <span className="sr-only">Carregando</span>
          </>
        ) : show(total)}
      </dd>
      <dd className={`w-full space-y-0.5 text-xs tabular-nums text-muted-foreground @lg:mt-2 @lg:block @lg:pl-0 ${showDetails ? "block pl-3 pt-1" : "hidden"}`}>
        <div className="flex justify-between gap-2"><span>{label1}</span><span>{show(item1)}</span></div>
        <div className="flex justify-between gap-2"><span>{label2}</span><span>{show(item2)}</span></div>
      </dd>
    </div>
  );
}
