import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CalendarDays, AlertTriangle, Clock } from "lucide-react";
import { addDays, format, startOfWeek } from "date-fns";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { entityColor, sortRooms, colorBlockStyle, preBookingStyle } from "@/lib/entityColors";
import { loadShiftDefaults, DEFAULT_SHIFTS, SHIFT_LABELS, type ShiftKey, type ShiftDefaults } from "@/lib/shifts";
import { WeekNavigator } from "@/components/period/WeekNavigator";

function startOfWeekMidnight(d: Date): Date {
  const s = startOfWeek(d, { weekStartsOn: 1 });
  s.setHours(0, 0, 0, 0);
  return s;
}

interface BookingRow {
  id: string;
  start_at: string;
  end_at: string;
  room_id: string;
  professional_id: string;
  status: string;
}
interface RoomRow {
  id: string;
  name: string;
  active: boolean;
  color_hex: string | null;
  sort_order: number | null;
}
interface ProfRow {
  id: string;
  full_name: string;
  color_hex: string | null;
}

const WEEKDAYS = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"];
const SHIFT_ORDER: ShiftKey[] = ["manha", "tarde", "noite"];
const GRID_COLUMNS = "5rem repeat(7, minmax(0, 1fr))";

/** Abaixo de `lg` a grade rola dentro da própria sala; ao abrir, hoje fica ao lado da coluna de turnos. */
function WeekGridScroller({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = ref.current;
    const corner = box?.querySelector<HTMLElement>("[data-corner]");
    const today = box?.querySelector<HTMLElement>("[data-today]");
    if (box && corner && today) box.scrollLeft = today.offsetLeft - corner.offsetWidth - 4;
  }, []);
  return (
    <div ref={ref} className="relative overflow-x-auto py-2">
      {/* 42.25rem = coluna de turnos + 7 dias de 5rem + espaços */}
      <div className="min-w-[42.25rem] pr-2 lg:min-w-0">{children}</div>
    </div>
  );
}

// minutos desde 00:00 a partir de "HH:MM"
function hmToMin(hm: string): number {
  const [h, m] = hm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}
function dateMinOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes();
}

// Retorna os turnos que esta reserva sobrepõe naquele dia.
// Se nenhum, retorna [] (fora dos turnos).
function shiftsForBooking(
  start: Date,
  end: Date,
  dayKey: string,
  defs: ShiftDefaults,
): ShiftKey[] {
  // Clampa o intervalo ao dia em questão
  const dayStart = new Date(`${dayKey}T00:00:00`);
  const dayEnd = new Date(`${dayKey}T23:59:59`);
  const s = start < dayStart ? dayStart : start;
  const e = end > dayEnd ? dayEnd : end;
  const sMin = dateMinOfDay(s);
  const eMin = dateMinOfDay(e);
  const result: ShiftKey[] = [];
  for (const k of SHIFT_ORDER) {
    const ss = hmToMin(defs[k].start);
    const se = hmToMin(defs[k].end);
    // sobreposição estrita: sMin < se && eMin > ss
    if (sMin < se && eMin > ss) result.push(k);
  }
  return result;
}

export function WeekScheduleByRoomCard() {
  const [weekStart, setWeekStart] = useState(() => startOfWeekMidnight(new Date()));

  const weekEnd = useMemo(() => addDays(weekStart, 7), [weekStart]);
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);

  const { data: shiftDefs = DEFAULT_SHIFTS } = useQuery({
    queryKey: ["shift-defaults"],
    queryFn: loadShiftDefaults,
    staleTime: 5 * 60 * 1000,
    placeholderData: DEFAULT_SHIFTS,
  });

  const { data, isLoading } = useQuery({
    queryKey: ["week-schedule-by-room", weekStart.toISOString()],
    queryFn: async () => {
      const [bk, rms, pros] = await Promise.all([
        supabase
          .from("bookings")
          .select("id,start_at,end_at,room_id,professional_id,status")
          .lt("start_at", weekEnd.toISOString())
          .gt("end_at", weekStart.toISOString())
          .in("status", ["ativa", "conflito", "pre_reserva"])
          .order("start_at"),
        supabase
          .from("rooms")
          .select("id,name,active,color_hex,sort_order")
          .eq("active", true),
        supabase.from("professionals").select("id,full_name,color_hex"),
      ]);
      return {
        bookings: (bk.data ?? []) as BookingRow[],
        rooms: ((rms.data ?? []) as RoomRow[]),
        pros: Object.fromEntries(((pros.data ?? []) as ProfRow[]).map((p) => [p.id, p])) as Record<string, ProfRow>,
      };
    },
  });

  const sortedRooms = useMemo(() => (data ? sortRooms(data.rooms) : []), [data]);

  return (
    <Card className="border-border/60">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 p-4 pb-2 sm:p-6 sm:pb-2">
        <CardTitle className="flex items-center gap-2 font-serif text-xl">
          <CalendarDays className="h-5 w-5 text-primary" /> Reservas da semana
        </CardTitle>
        <div className="flex flex-wrap items-center gap-1">
          <WeekNavigator value={weekStart} onChange={setWeekStart} buttonVariant="ghost" />
          <Link to="/calendario" className="ml-2 inline-flex min-h-11 items-center whitespace-nowrap text-xs font-medium text-primary-ink underline-offset-4 hover:underline md:min-h-0">
            Ver completo →
          </Link>
        </div>
      </CardHeader>
      <CardContent className="space-y-4 p-4 pt-0 sm:p-6 sm:pt-0">
        {isLoading && <p className="text-xs text-muted-foreground">Carregando…</p>}

        {!isLoading && sortedRooms.length === 0 && (
          <p className="text-sm text-muted-foreground">Nenhuma sala ativa cadastrada.</p>
        )}

        {shiftDefs && sortedRooms.map((room) => {
          const roomColor = entityColor(room.color_hex, room.id);
          const roomBookings = (data?.bookings ?? []).filter((b) => b.room_id === room.id);
          const conflictCount = roomBookings.filter((b) => b.status === "conflito").length;

          // Pré-classifica reservas por dia e turno, e detecta "fora dos turnos" no escopo da sala
          type Classified = {
            byShift: Record<ShiftKey, BookingRow[]>;
            outside: BookingRow[];
          };
          const perDay: Record<string, Classified> = {};
          let roomHasOutside = false;
          for (const d of days) {
            const dayKey = format(d, "yyyy-MM-dd");
            const classified: Classified = {
              byShift: { manha: [], tarde: [], noite: [] },
              outside: [],
            };
            const dayBookings = roomBookings
              .filter((b) => format(new Date(b.start_at), "yyyy-MM-dd") === dayKey)
              .sort((a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime());
            for (const b of dayBookings) {
              const shifts = shiftsForBooking(new Date(b.start_at), new Date(b.end_at), dayKey, shiftDefs);
              if (shifts.length === 0) {
                classified.outside.push(b);
                roomHasOutside = true;
              } else {
                // Add only to the first matching shift to avoid visual duplication
                classified.byShift[shifts[0]].push(b);
              }
            }
            perDay[dayKey] = classified;
          }

          const rowsToRender: Array<{ key: ShiftKey | "outside"; label: string }> = [
            { key: "manha", label: SHIFT_LABELS.manha },
            { key: "tarde", label: SHIFT_LABELS.tarde },
            { key: "noite", label: SHIFT_LABELS.noite },
          ];
          if (roomHasOutside) rowsToRender.push({ key: "outside", label: "Fora dos turnos" });

          const renderBookingCard = (b: BookingRow, spans?: ShiftKey[]) => {
            const prof = data?.pros[b.professional_id];
            const profColor = entityColor(prof?.color_hex, b.professional_id);
            const isConflict = b.status === "conflito";
            const isPre = b.status === "pre_reserva";
            const s = new Date(b.start_at);
            const e = new Date(b.end_at);
            const crosses = spans && spans.length > 1;
            return (
              <Link
                key={b.id}
                to="/calendario"
                className={`flex min-h-11 flex-col justify-center overflow-hidden rounded border-l-2 px-1.5 py-1 text-[11px] leading-tight transition hover:opacity-90 md:min-h-0 ${
                  isConflict ? "ring-1 ring-destructive/60" : ""
                }`}
                style={isPre ? preBookingStyle(profColor, 2) : colorBlockStyle(profColor)}
                title={isPre ? "Pré-reserva: contrato em período de renovação" : crosses ? "Atravessa turnos" : undefined}
              >
                <div className="truncate font-medium">
                  {format(s, "HH:mm")}–{format(e, "HH:mm")}
                  {crosses && <span className="ml-1 opacity-70">↕</span>}
                </div>
                <div className="truncate opacity-80">{prof?.full_name ?? "—"}</div>
                {isPre && (
                  <div className="mt-0.5 flex items-center gap-0.5 text-[11px] font-medium text-foreground">
                    <Clock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    Pré-reserva
                  </div>
                )}
                {isConflict && (
                  <div className="mt-0.5 flex items-center gap-0.5 text-[11px] font-medium text-destructive">
                    <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                    Conflito
                  </div>
                )}
              </Link>
            );
          };

          return (
            <div
              key={room.id}
              className="rounded-lg border-l-4 border bg-card/50"
              style={{ borderLeftColor: roomColor }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 px-3 py-2">
                <div className="flex items-center gap-2">
                  <span
                    className="inline-block h-3 w-3 rounded-full"
                    style={{ backgroundColor: roomColor }}
                    aria-hidden
                  />
                  <span className="font-medium">{room.name}</span>
                  <span className="text-xs text-muted-foreground">
                    · {roomBookings.length} {roomBookings.length === 1 ? "reserva" : "reservas"}
                  </span>
                </div>
                {conflictCount > 0 && (
                  <Badge variant="outline" className="gap-1 border-destructive/60 text-destructive">
                    <AlertTriangle className="h-3 w-3" />
                    {conflictCount} {conflictCount === 1 ? "conflito" : "conflitos"}
                  </Badge>
                )}
              </div>

              {roomBookings.length === 0 ? (
                <p className="px-3 py-3 text-xs text-muted-foreground">
                  Nenhuma reserva nesta semana.
                </p>
              ) : (
                <WeekGridScroller key={weekStart.toISOString()}>
                  {/* Cabeçalho de dias */}
                  <div className="grid gap-1" style={{ gridTemplateColumns: GRID_COLUMNS }}>
                    <div data-corner className="sticky left-0 z-[1] bg-card" />
                    {days.map((d, di) => {
                      const dayKey = format(d, "yyyy-MM-dd");
                      const isToday = dayKey === format(new Date(), "yyyy-MM-dd");
                      return (
                        <div
                          key={dayKey}
                          data-today={isToday || undefined}
                          className={`mb-1 text-center text-[11px] uppercase ${
                            isToday ? "font-semibold text-primary-ink" : "text-muted-foreground"
                          }`}
                        >
                          {WEEKDAYS[di]} {format(d, "dd/MM")}
                        </div>
                      );
                    })}
                  </div>

                  {/* Linhas por turno */}
                  {rowsToRender.map((row) => {
                    const isOutside = row.key === "outside";
                    const shiftRange = !isOutside
                      ? `${shiftDefs[row.key as ShiftKey].start}–${shiftDefs[row.key as ShiftKey].end}`
                      : "";
                    return (
                      <div
                        key={row.key}
                        className="grid gap-1 border-t border-border/30 py-1"
                        style={{ gridTemplateColumns: GRID_COLUMNS }}
                      >
                        <div className="sticky left-0 z-[1] flex flex-col justify-center bg-card pl-2 pr-1 text-[11px] leading-tight">
                          <span className="font-medium text-foreground/80">{row.label}</span>
                          {shiftRange && (
                            <span className="text-[11px] text-muted-foreground">{shiftRange}</span>
                          )}
                        </div>
                        {days.map((d) => {
                          const dayKey = format(d, "yyyy-MM-dd");
                          const cls = perDay[dayKey];
                          const items = isOutside
                            ? cls.outside
                            : cls.byShift[row.key as ShiftKey];
                          return (
                            <div key={dayKey} className="min-h-[44px] space-y-1">
                              {items.length === 0 ? (
                                <div className="flex h-full min-h-[44px] items-center justify-center rounded border border-dashed border-border/40 text-[11px] text-muted-foreground">
                                  —
                                </div>
                              ) : (
                                items.map((b) => {
                                  const spans = !isOutside
                                    ? shiftsForBooking(
                                        new Date(b.start_at),
                                        new Date(b.end_at),
                                        dayKey,
                                        shiftDefs,
                                      )
                                    : undefined;
                                  return renderBookingCard(b, spans);
                                })
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </WeekGridScroller>
              )}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
