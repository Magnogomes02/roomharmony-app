import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { format, parseISO, startOfDay } from "date-fns";
import { ptBR } from "date-fns/locale";
import { AlertTriangle, ArrowDown, ArrowUp, CalendarIcon, CheckCircle2, Ban, ArrowRightLeft, Clock } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { BOOKING_SOURCE_LABELS, BOOKING_STATUS_LABELS, CONFLICT_STATUS_LABELS, labelOf } from "@/lib/labels";
import { countPendingConflicts, findOverlappingBookings, registerBookingConflicts } from "@/lib/scheduleConflicts";
import { moveBooking } from "@/lib/bookingMove";
import { useConfirm } from "@/components/ConfirmDialog";
import { useTableSort } from "@/hooks/useTableSort";

export const Route = createFileRoute("/_app/conflitos")({
  component: ConflitosPage,
});

interface Conflict {
  id: string;
  booking_id_a: string;
  booking_id_b: string;
  room_id: string;
  status: string;
  created_at: string;
  resolution_notes: string | null;
}
interface Booking {
  id: string;
  professional_id: string;
  room_id: string;
  start_at: string;
  end_at: string;
  status: string;
  source: string;
  contract_id: string | null;
}
interface Room { id: string; name: string }
interface Professional { id: string; full_name: string }

interface EnrichedConflict extends Conflict {
  a?: Booking; b?: Booking;
}

function toTimeStr(d: Date) {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function fromTimeStr(date: Date, t: string) {
  const [h, m] = t.split(":").map(Number);
  const d = new Date(date);
  d.setHours(h, m, 0, 0);
  return d;
}

function ConflitosPage() {
  const { confirm: ask } = useConfirm();
  const { role } = useAuth();
  const canEdit = role === "gestor";

  const [conflicts, setConflicts] = useState<EnrichedConflict[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [professionals, setProfessionals] = useState<Professional[]>([]);
  const [loading, setLoading] = useState(true);
  const [showResolved, setShowResolved] = useState(false);

  // adjust dialog
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustForm, setAdjustForm] = useState<{
    conflict: EnrichedConflict | null;
    target: Booking | null;
    room_id: string;
    date: Date;
    start: string;
    end: string;
  }>({ conflict: null, target: null, room_id: "", date: new Date(), start: "08:00", end: "09:00" });

  // resolve note dialog
  const [resolveOpen, setResolveOpen] = useState(false);
  const [resolveForm, setResolveForm] = useState<{ conflict: EnrichedConflict | null; notes: string }>({
    conflict: null, notes: "",
  });

  const load = useCallback(async () => {
    setLoading(true);
    const [cRes, rRes, pRes] = await Promise.all([
      supabase.from("booking_conflicts").select("*").order("created_at", { ascending: false }),
      supabase.from("rooms").select("id,name").order("name"),
      supabase.from("professionals").select("id,full_name").order("full_name"),
    ]);
    if (cRes.error) toast.error("Erro ao carregar conflitos", { description: cRes.error.message });
    const rawConflicts = (cRes.data as Conflict[]) ?? [];

    const bookingIds = Array.from(new Set(rawConflicts.flatMap((c) => [c.booking_id_a, c.booking_id_b])));
    let bookingsMap = new Map<string, Booking>();
    if (bookingIds.length > 0) {
      const { data: bks } = await supabase
        .from("bookings")
        .select("id,professional_id,room_id,start_at,end_at,status,source,contract_id")
        .in("id", bookingIds);
      bookingsMap = new Map(((bks as Booking[]) ?? []).map((b) => [b.id, b]));
    }
    const enriched = rawConflicts.map((c) => ({
      ...c,
      a: bookingsMap.get(c.booking_id_a),
      b: bookingsMap.get(c.booking_id_b),
    }));
    setConflicts(enriched);
    setRooms((rRes.data as Room[]) ?? []);
    setProfessionals((pRes.data as Professional[]) ?? []);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const profMap = useMemo(() => new Map(professionals.map((p) => [p.id, p])), [professionals]);
  const roomMap = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);

  const cardSort = useTableSort<EnrichedConflict>("conflitos", {
    data: (c) => [c.a?.start_at, c.b?.start_at].filter(Boolean).sort()[0],
    sala: (c) => roomMap.get(c.room_id)?.name,
    status: (c) => (c.status === "pendente" ? 0 : 1),
    registro: (c) => c.created_at,
  });
  const visible = cardSort.apply(
    conflicts.filter((c) => (showResolved ? true : c.status === "pendente")),
  );

  async function audit(action: string, entity_id: string | null, metadata: Record<string, unknown>) {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    await supabase.from("audit_logs").insert({
      actor_id: user.id, action, entity_type: "conflict", entity_id, metadata: metadata as never,
    });
  }

  function openAdjust(conflict: EnrichedConflict, target: Booking, mode: "reagendar" | "trocar_sala") {
    const s = parseISO(target.start_at), e = parseISO(target.end_at);
    setAdjustForm({
      conflict, target,
      room_id: target.room_id,
      date: startOfDay(s),
      start: toTimeStr(s), end: toTimeStr(e),
    });
    setAdjustOpen(true);
    // mode é apenas dica visual; o usuário pode mudar qualquer campo
    void mode;
  }

  // trava síncrona contra duplo clique nas ações dos diálogos
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  async function runGuarded(fn: () => Promise<void>) {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await fn();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function saveAdjust(force = false) {
    return runGuarded(() => saveAdjustInner(force));
  }

  function saveResolveNote() {
    return runGuarded(saveResolveNoteInner);
  }

  async function saveAdjustInner(force: boolean) {
    const { conflict, target, room_id, date, start, end } = adjustForm;
    if (!conflict || !target) return;
    const newStart = fromTimeStr(date, start);
    const newEnd = fromTimeStr(date, end);
    if (newEnd <= newStart) { toast.error("Horário final deve ser após o inicial"); return; }

    // verifica conflito novo (excluindo o próprio booking)
    if (!force) {
      const { data: candidates } = await supabase
        .from("bookings").select("id")
        .eq("room_id", room_id)
        .in("status", ["ativa", "conflito", "pre_reserva"])
        .neq("id", target.id)
        .lt("start_at", newEnd.toISOString())
        .gt("end_at", newStart.toISOString());
      if ((candidates ?? []).length > 0) {
        const ok = await ask({
          title: "O novo horário ainda tem conflito",
          description: `Ele se sobrepõe a ${candidates!.length} reserva(s) nesta sala. Se salvar, o conflito continua pendente.`,
          confirmLabel: "Salvar mesmo assim",
        });
        if (!ok) return;
      }
    }

    // em reserva de contrato, a data original fica registrada para a agenda não recriá-la
    const moved = await moveBooking(target, { room_id, start: newStart, end: newEnd });
    if (!moved.ok) { toast.error("Erro ao ajustar", { description: moved.message }); return; }
    if (moved.warning) toast.warning("Reserva movida com ressalva", { description: moved.warning });

    const other = conflict.a?.id === target.id ? conflict.b : conflict.a;
    let stillOverlapsOther = false;
    let newConflicts = 0;
    try {
      // o novo horário pode continuar sobreposto (o gestor confirmou): nesse
      // caso o conflito segue pendente, em vez de ser marcado como resolvido
      const overlapping = await findOverlappingBookings(room_id, newStart, newEnd, [target.id]);
      stillOverlapsOther = !!other && overlapping.some((o) => o.id === other.id);
      newConflicts = await registerBookingConflicts(target.id, room_id, overlapping);

      if (!stillOverlapsOther) {
        const { error: resErr } = await supabase.from("booking_conflicts").update({
          status: "resolvido",
          resolved_at: new Date().toISOString(),
          resolution_notes: "Reserva ajustada para outra sala ou horário.",
        }).eq("id", conflict.id);
        if (resErr) throw resErr;
        // o outro lado só volta a "ativa" se não tiver mais nenhum conflito pendente
        if (other && other.status === "conflito" && (await countPendingConflicts(other.id)) === 0) {
          await supabase.from("bookings").update({ status: "ativa" }).eq("id", other.id);
        }
      }
    } catch (e) {
      toast.error("Ajuste salvo, mas não foi possível atualizar os conflitos", {
        description: e instanceof Error ? e.message : String(e),
      });
      load();
      return;
    }

    await audit("conflict.adjust", conflict.id, {
      booking_id: target.id, room_id, start: newStart.toISOString(), end: newEnd.toISOString(),
      still_pending: stillOverlapsOther, new_conflicts: newConflicts,
    });
    if (stillOverlapsOther) {
      toast.warning("Ajuste salvo, mas as reservas ainda se sobrepõem", {
        description: "O conflito continua pendente.",
      });
    } else if (newConflicts > 0) {
      toast.warning("Conflito resolvido, mas o novo horário gerou outro conflito", {
        description: "Confira a lista de conflitos pendentes.",
      });
    } else {
      toast.success("Conflito resolvido");
    }
    setAdjustOpen(false);
    load();
  }

  async function cancelOccurrence(conflict: EnrichedConflict, b: Booking) {
    const isPre = b.status === "pre_reserva";
    const when = format(parseISO(b.start_at), "dd/MM 'às' HH:mm");
    const ok = await ask({
      title: isPre ? "Liberar esta data da pré-reserva?" : "Cancelar esta ocorrência?",
      description: isPre
        ? `Só ${when} deixa de ser pré-reservada; as demais datas continuam. Se o contrato renovar, esta data não entrará na agenda automática.`
        : `Reserva de ${when}. Só esta data é cancelada; a recorrência do contrato continua.`,
      confirmLabel: isPre ? "Liberar data" : "Cancelar ocorrência",
      cancelLabel: "Voltar",
      destructive: true,
    });
    if (!ok) return;
    const { error } = await supabase.from("bookings").update({ status: "cancelada" }).eq("id", b.id);
    if (error) { toast.error("Erro", { description: error.message }); return; }

    const other = conflict.a?.id === b.id ? conflict.b : conflict.a;
    try {
      const { error: resErr } = await supabase.from("booking_conflicts").update({
        status: "resolvido",
        resolved_at: new Date().toISOString(),
        resolution_notes: `Ocorrência ${b.id.slice(0, 8)} cancelada.`,
      }).eq("id", conflict.id);
      if (resErr) throw resErr;
      // o outro lado só volta a "ativa" se não tiver mais nenhum conflito pendente
      if (other && other.status === "conflito" && (await countPendingConflicts(other.id)) === 0) {
        const { error: actErr } = await supabase.from("bookings").update({ status: "ativa" }).eq("id", other.id);
        if (actErr) throw actErr;
      }
    } catch (e) {
      toast.error("Ocorrência cancelada, mas não foi possível atualizar o conflito", {
        description: e instanceof Error ? e.message : String((e as { message?: unknown }).message ?? e),
      });
      load();
      return;
    }

    await audit("conflict.cancel_occurrence", conflict.id, { booking_id: b.id });
    toast.success(isPre ? "Data liberada" : "Ocorrência cancelada");
    load();
  }

  function openResolveNote(conflict: EnrichedConflict) {
    setResolveForm({ conflict, notes: "" });
    setResolveOpen(true);
  }
  async function saveResolveNoteInner() {
    const { conflict, notes } = resolveForm;
    if (!conflict) return;
    const { error } = await supabase.from("booking_conflicts").update({
      status: "resolvido",
      resolved_at: new Date().toISOString(),
      resolution_notes: notes.trim() || "Resolvido manualmente.",
    }).eq("id", conflict.id);
    if (error) { toast.error("Erro", { description: error.message }); return; }
    await audit("conflict.manual_resolve", conflict.id, { notes });
    toast.success("Conflito marcado como resolvido");
    setResolveOpen(false);
    load();
  }

  function renderBookingCard(b: Booking | undefined, conflict: EnrichedConflict, label: string) {
    if (!b) return (
      <div className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
        Reserva não encontrada (possivelmente cancelada/removida).
      </div>
    );
    const prof = profMap.get(b.professional_id)?.full_name ?? "—";
    const room = roomMap.get(b.room_id)?.name ?? "—";
    const s = parseISO(b.start_at), e = parseISO(b.end_at);
    return (
      <div className="space-y-2 rounded-md border p-3 text-sm">
        <div className="flex items-center justify-between">
          <span className="text-xs uppercase tracking-wide text-muted-foreground">{label}</span>
          <Badge variant="outline">{labelOf(BOOKING_SOURCE_LABELS, b.source)}</Badge>
        </div>
        <div className="font-medium">{prof}</div>
        <div className="text-muted-foreground">Sala: {room}</div>
        <div className="text-muted-foreground">
          {format(s, "dd/MM/yyyy")} • {toTimeStr(s)} – {toTimeStr(e)}
        </div>
        <div><Badge variant={b.status === "conflito" ? "destructive" : "secondary"} >{labelOf(BOOKING_STATUS_LABELS, b.status)}</Badge></div>
        {canEdit && conflict.status === "pendente" && b.status === "pre_reserva" && (
          <p className="text-xs text-muted-foreground">
            Uma pré-reserva não muda de sala nem de horário: libere a data ou ajuste a outra reserva.
          </p>
        )}
        {canEdit && conflict.status === "pendente" && (
          <div className="flex flex-wrap gap-2 pt-1">
            {b.status !== "pre_reserva" && (
              <>
                <Button size="sm" variant="outline" onClick={() => openAdjust(conflict, b, "reagendar")}>
                  <Clock className="mr-1 h-3.5 w-3.5" /> Reagendar
                </Button>
                <Button size="sm" variant="outline" onClick={() => openAdjust(conflict, b, "trocar_sala")}>
                  <ArrowRightLeft className="mr-1 h-3.5 w-3.5" /> Trocar sala
                </Button>
              </>
            )}
            <Button size="sm" variant="destructive" onClick={() => cancelOccurrence(conflict, b)}>
              <Ban className="mr-1 h-3.5 w-3.5" /> {b.status === "pre_reserva" ? "Liberar data" : "Cancelar"}
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-serif text-3xl">Conflitos</h1>
          <p className="text-muted-foreground">
            Reservas com sobreposição de horário na mesma sala. Ajuste dia, horário ou sala para resolver.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* mesma ordenação padrão das tabelas, em forma de seletor para os cards */}
          <Select
            value={cardSort.state?.column ?? "padrao"}
            onValueChange={(v) =>
              cardSort.set(v === "padrao" ? null : { column: v, direction: cardSort.state?.direction ?? "asc" })
            }
          >
            <SelectTrigger className="w-[190px]" aria-label="Ordenar conflitos por">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="padrao">Ordem padrão</SelectItem>
              <SelectItem value="data">Ordenar por data da reserva</SelectItem>
              <SelectItem value="sala">Ordenar por sala</SelectItem>
              <SelectItem value="status">Ordenar por status</SelectItem>
              <SelectItem value="registro">Ordenar por data de registro</SelectItem>
            </SelectContent>
          </Select>
          {cardSort.state && (
            <Button
              variant="outline"
              size="icon"
              onClick={() =>
                cardSort.set({
                  column: cardSort.state!.column,
                  direction: cardSort.state!.direction === "asc" ? "desc" : "asc",
                })
              }
              aria-label={cardSort.state.direction === "asc" ? "Ordem crescente; inverter" : "Ordem decrescente; inverter"}
              title={cardSort.state.direction === "asc" ? "Crescente" : "Decrescente"}
            >
              {cardSort.state.direction === "asc" ? <ArrowUp className="h-4 w-4" /> : <ArrowDown className="h-4 w-4" />}
            </Button>
          )}
          <Button variant="outline" onClick={() => setShowResolved((v) => !v)}>
            {showResolved ? "Ocultar resolvidos" : "Mostrar resolvidos"}
          </Button>
        </div>
      </div>

      {loading ? (
        <Card><CardContent className="p-6 text-center text-muted-foreground">Carregando...</CardContent></Card>
      ) : visible.length === 0 ? (
        <Card><CardContent className="p-8 text-center text-muted-foreground">
          <CheckCircle2 className="mx-auto mb-2 h-8 w-8 text-success-ink" />
          Nenhum conflito {showResolved ? "registrado" : "pendente"}.
        </CardContent></Card>
      ) : (
        <div className="space-y-4">
          {visible.map((c) => (
            <Card key={c.id} className={cn(c.status === "pendente" ? "border-warning/60" : "opacity-70")}>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 font-serif text-lg">
                  <AlertTriangle className={cn("h-5 w-5", c.status === "pendente" ? "text-warning-ink" : "text-muted-foreground")} />
                  Conflito na sala {roomMap.get(c.room_id)?.name ?? "—"}
                  <Badge variant={c.status === "pendente" ? "destructive" : "secondary"} className="ml-2">
                    {labelOf(CONFLICT_STATUS_LABELS, c.status)}
                  </Badge>
                </CardTitle>
                <p className="text-xs text-muted-foreground">
                  Registrado em {format(parseISO(c.created_at), "dd/MM/yyyy HH:mm", { locale: ptBR })}
                </p>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid gap-3 md:grid-cols-2">
                  {renderBookingCard(c.a, c, "Reserva A")}
                  {renderBookingCard(c.b, c, "Reserva B")}
                </div>
                {c.resolution_notes && (
                  <p className="rounded-md bg-muted/40 p-2 text-xs text-muted-foreground">
                    <strong>Resolução:</strong> {c.resolution_notes}
                  </p>
                )}
                {canEdit && c.status === "pendente" && (
                  <div className="flex justify-end">
                    <Button variant="ghost" size="sm" onClick={() => openResolveNote(c)}>
                      <CheckCircle2 className="mr-1 h-4 w-4" /> Marcar como resolvido
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Adjust dialog */}
      <Dialog open={adjustOpen} onOpenChange={setAdjustOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-serif">Ajustar reserva</DialogTitle>
            <DialogDescription>
              Mude sala, dia e/ou horário. Se ainda houver sobreposição, será pedida confirmação.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="f-sala">Sala</Label>
              <Select value={adjustForm.room_id} onValueChange={(v) => setAdjustForm({ ...adjustForm, room_id: v })}>
                <SelectTrigger id="f-sala"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {rooms.map((r) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Data</Label>
              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline" className="w-full justify-start">
                    <CalendarIcon className="mr-2 h-4 w-4" />
                    {format(adjustForm.date, "dd/MM/yyyy")}
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0">
                  <Calendar mode="single" selected={adjustForm.date}
                    onSelect={(d) => d && setAdjustForm({ ...adjustForm, date: startOfDay(d) })}
                    locale={ptBR} className="p-3 pointer-events-auto" />
                </PopoverContent>
              </Popover>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-2">
                <Label htmlFor="f-inicio">Início</Label>
                <Input id="f-inicio" type="time" value={adjustForm.start}
                  onChange={(e) => setAdjustForm({ ...adjustForm, start: e.target.value })} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="f-fim">Fim</Label>
                <Input id="f-fim" type="time" value={adjustForm.end}
                  onChange={(e) => setAdjustForm({ ...adjustForm, end: e.target.value })} />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdjustOpen(false)}>Cancelar</Button>
            <Button onClick={() => saveAdjust(false)} disabled={saving}>
              {saving ? "Salvando…" : "Salvar ajuste"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manual resolve dialog */}
      <Dialog open={resolveOpen} onOpenChange={setResolveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-serif">Marcar conflito como resolvido</DialogTitle>
            <DialogDescription>
              Use quando a resolução foi acordada fora do sistema (ex.: troca entre profissionais).
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="f-observacao">Observação</Label>
            <Textarea id="f-observacao" rows={3} value={resolveForm.notes}
              onChange={(e) => setResolveForm({ ...resolveForm, notes: e.target.value })}
              placeholder="Ex.: Profissionais combinaram a troca diretamente." />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setResolveOpen(false)}>Cancelar</Button>
            <Button onClick={saveResolveNote} disabled={saving}>
              {saving ? "Salvando…" : "Marcar resolvido"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
