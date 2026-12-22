import { addDays, parseISO, startOfDay } from "date-fns";
import { supabase } from "@/integrations/supabase/client";
import { toDateOnlyString } from "@/lib/dateOnly";

export interface ScheduleRow {
  id?: string;
  weekday: number; // 0..6
  room_id: string;
  start_time: string; // HH:mm
  end_time: string;   // HH:mm
  /** Primeiro dia em que o horário vale (horários incluídos por aditivo). Vazio = desde o início do contrato. */
  valid_from?: string | null;
  /** Último dia em que o horário vale (encerrado por aditivo). Vazio = sem término. */
  valid_until?: string | null;
  /** Aditivo que incluiu o horário, quando houver. */
  addendum_id?: string | null;
}

/** O horário já não vale em `day` nem depois (YYYY-MM-DD; padrão: hoje). */
export function isScheduleOver(
  s: Pick<ScheduleRow, "valid_from" | "valid_until">,
  day: string = toDateOnlyString(new Date()),
): boolean {
  if (!s.valid_until) return false;
  return s.valid_until < day || (!!s.valid_from && s.valid_until < s.valid_from);
}

export interface ContractGenInput {
  contract_id: string;
  professional_id: string;
  start_date: string; // YYYY-MM-DD
  end_date: string | null;
  schedules: ScheduleRow[];
}

export interface ConflictPreview {
  schedule: ScheduleRow;
  date: Date;
  start: Date;
  end: Date;
  conflictingBookingIds: string[];
}

export interface GenerationPlan {
  toCreate: Array<{
    professional_id: string;
    room_id: string;
    contract_id: string;
    start_at: string;
    end_at: string;
    weekday: number;
  }>;
  conflicts: ConflictPreview[];
  alreadyExisting: number;
}

function fromTimeStr(date: Date, t: string) {
  const [h, m] = t.split(":").map(Number);
  const d = new Date(date);
  d.setHours(h, m, 0, 0);
  return d;
}

/**
 * Identifica uma reserva por sala e instante de início. Compara o instante, não o
 * texto: o banco devolve "…T11:00:00+00:00" e o app gera "…T11:00:00.000Z".
 */
export function slotKey(roomId: string, start: string | Date): string {
  return `${roomId}|${new Date(start).getTime()}`;
}

/** Lê a consulta até o fim: a API devolve no máximo 1000 linhas por pedido. */
async function readAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const all: T[] = [];
  for (;;) {
    const { data, error } = await page(all.length, all.length + 999);
    if (error) throw error;
    if (!data || data.length === 0) return all;
    all.push(...data);
  }
}

/**
 * Computes which bookings would be created for a contract over its full window,
 * separating clean inserts from conflicting ones.
 */
export async function planContractBookings(input: ContractGenInput): Promise<GenerationPlan> {
  const from = startOfDay(parseISO(input.start_date));
  const to = input.end_date
    ? startOfDay(parseISO(input.end_date))
    : addDays(startOfDay(new Date()), 365);

  const occurrences: Array<{ schedule: ScheduleRow; start: Date; end: Date }> = [];
  for (let d = new Date(from); d <= to; d = addDays(d, 1)) {
    const weekday = d.getDay();
    for (const s of input.schedules) {
      if (s.weekday !== weekday) continue;
      if (s.valid_from && d < startOfDay(parseISO(s.valid_from))) continue;
      if (s.valid_until && d > startOfDay(parseISO(s.valid_until))) continue;
      occurrences.push({
        schedule: s,
        start: fromTimeStr(d, s.start_time.slice(0, 5)),
        end: fromTimeStr(d, s.end_time.slice(0, 5)),
      });
    }
  }
  if (occurrences.length === 0) return { toCreate: [], conflicts: [], alreadyExisting: 0 };

  // already existing for this contract
  const existing = await readAll((a, b) => supabase
    .from("bookings")
    .select("room_id,start_at")
    .eq("contract_id", input.contract_id)
    .order("id")
    .range(a, b));
  const existSet = new Set(existing.map((b) => slotKey(b.room_id, b.start_at)));

  // load potential conflicts in the window for all involved rooms
  const roomIds = Array.from(new Set(occurrences.map((o) => o.schedule.room_id)));
  // a grade pode não estar em ordem de horário: a janela usa o menor início e o maior fim
  const winStart = new Date(Math.min(...occurrences.map((o) => o.start.getTime()))).toISOString();
  const winEnd = new Date(Math.max(...occurrences.map((o) => o.end.getTime()))).toISOString();
  const candidate = await readAll((a, b) => supabase
    .from("bookings")
    .select("id,room_id,start_at,end_at,status,contract_id")
    .in("room_id", roomIds)
    // pré-reservas de outros contratos também seguram a sala
    .in("status", ["ativa", "conflito", "pre_reserva"])
    .lt("start_at", winEnd)
    .gt("end_at", winStart)
    .order("id")
    .range(a, b));
  const others = candidate.filter((b) => b.contract_id !== input.contract_id);

  const toCreate: GenerationPlan["toCreate"] = [];
  const conflicts: ConflictPreview[] = [];
  let alreadyExisting = 0;

  for (const occ of occurrences) {
    if (existSet.has(slotKey(occ.schedule.room_id, occ.start))) { alreadyExisting++; continue; }
    const overlap = others.filter(
      (b) =>
        b.room_id === occ.schedule.room_id &&
        parseISO(b.start_at) < occ.end &&
        parseISO(b.end_at) > occ.start,
    );
    if (overlap.length > 0) {
      conflicts.push({
        schedule: occ.schedule,
        date: startOfDay(occ.start),
        start: occ.start,
        end: occ.end,
        conflictingBookingIds: overlap.map((b) => b.id),
      });
    }
    toCreate.push({
      professional_id: input.professional_id,
      room_id: occ.schedule.room_id,
      contract_id: input.contract_id,
      start_at: occ.start.toISOString(),
      end_at: occ.end.toISOString(),
      weekday: occ.schedule.weekday,
    });
  }

  return { toCreate, conflicts, alreadyExisting };
}

/**
 * Commits the plan: inserts the bookings (conflicting ones marked 'conflito')
 * and records pairs in booking_conflicts for the Conflitos page.
 */
export async function commitGenerationPlan(plan: GenerationPlan): Promise<{
  created: number;
  conflictsRegistered: number;
}> {
  if (plan.toCreate.length === 0) return { created: 0, conflictsRegistered: 0 };

  const conflictStartSet = new Set(plan.conflicts.map((c) => slotKey(c.schedule.room_id, c.start)));

  const rows = plan.toCreate.map((b) => ({
    professional_id: b.professional_id,
    room_id: b.room_id,
    contract_id: b.contract_id,
    start_at: b.start_at,
    end_at: b.end_at,
    source: "recorrencia" as const,
    status: conflictStartSet.has(slotKey(b.room_id, b.start_at)) ? "conflito" : "ativa",
  }));

  // insert in chunks to avoid payload limits
  const CHUNK = 200;
  const insertedIds: Array<{ id: string; room_id: string; start_at: string }> = [];
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    const { data, error } = await supabase
      .from("bookings")
      .insert(slice)
      .select("id,room_id,start_at");
    if (error) throw error;
    insertedIds.push(...((data ?? []) as Array<{ id: string; room_id: string; start_at: string }>));
  }

  // register conflict pairs
  let conflictsRegistered = 0;
  for (const c of plan.conflicts) {
    const key = slotKey(c.schedule.room_id, c.start);
    const created = insertedIds.find((x) => slotKey(x.room_id, x.start_at) === key);
    if (!created) continue;
    for (const otherId of c.conflictingBookingIds) {
      const { error } = await supabase.from("booking_conflicts").insert({
        booking_id_a: created.id,
        booking_id_b: otherId,
        room_id: c.schedule.room_id,
        status: "pendente",
      });
      if (!error) conflictsRegistered++;
      // mark the other booking as conflito too
      await supabase.from("bookings").update({ status: "conflito" }).eq("id", otherId).eq("status", "ativa");
    }
  }

  return { created: insertedIds.length, conflictsRegistered };
}

export const WEEKDAY_LABELS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

/**
 * Converte em reservas reais as pré-reservas do contrato dentro do período (nunca cria reservas novas).
 * Use depois de gerar/estender o período de um contrato que já tinha pré-reservas.
 */
export async function convertContractPrebookings(contractId: string, from: string, to: string | null): Promise<void> {
  if (!to) return;
  const { error } = await supabase.rpc("convert_contract_prebookings", {
    _contract_id: contractId, _from: from, _to: to,
  });
  if (error) console.warn("[pre-reservas] conversão falhou", error.message);
}

/**
 * Atualiza as pré-reservas do contrato (próximo período): cria, ajusta ou remove conforme o contrato.
 * Não bloqueia o fluxo do usuário: erros só vão para o console (o job diário também corrige).
 */
export async function syncContractPrebookings(contractId: string): Promise<void> {
  const { error } = await supabase.rpc("sync_contract_prebookings", { _contract_id: contractId });
  if (error) console.warn("[pre-reservas] sincronização falhou", error.message);
}
