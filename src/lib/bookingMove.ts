import { supabase } from "@/integrations/supabase/client";
import { slotKey } from "@/lib/contractBookings";

export interface MovableBooking {
  id: string;
  professional_id: string;
  room_id: string;
  start_at: string;
  end_at: string;
  status: string;
  source: string;
  contract_id: string | null;
}

export type MoveResult = { ok: true; warning?: string } | { ok: false; message: string };

/**
 * Apaga o registro "realocada" que esteja no destino, se for só um marcador. Um
 * registro do qual outra reserva nasceu (realocação pelo Calendário ou pela tela
 * Realocação) é histórico e fica.
 */
async function releaseMarker(contractId: string, roomId: string, start: Date) {
  const { data, error } = await supabase
    .from("bookings")
    .select("*")
    .eq("contract_id", contractId)
    .eq("room_id", roomId)
    .eq("start_at", start.toISOString())
    .eq("status", "realocada");
  if (error) throw error;
  const marker = data?.[0];
  if (!marker) return null;

  const { data: born, error: bornErr } = await supabase
    .from("bookings")
    .select("id")
    .eq("reallocated_from", marker.id)
    .limit(1);
  if (bornErr) throw bornErr;
  if (born && born.length > 0) return null;

  const { error: delErr } = await supabase.from("bookings").delete().eq("id", marker.id);
  if (delErr) throw delErr;
  return marker;
}

/**
 * Muda sala, dia ou horário de uma reserva sem trocar a reserva. Em reserva de
 * contrato, deixa na sala e no início originais um registro "realocada": sem ele,
 * a geração da agenda daria a data como faltando e a criaria de novo.
 */
export async function moveBooking(
  target: MovableBooking,
  to: { room_id: string; start: Date; end: Date },
): Promise<MoveResult> {
  const contractId = target.contract_id;
  const leavesSlot = !!contractId && slotKey(target.room_id, target.start_at) !== slotKey(to.room_id, to.start);

  let released: Awaited<ReturnType<typeof releaseMarker>> = null;
  if (contractId && leavesSlot) {
    try {
      released = await releaseMarker(contractId, to.room_id, to.start);
    } catch (e) {
      return { ok: false, message: (e as { message?: string }).message ?? String(e) };
    }
  }
  const restoreReleased = async () => {
    if (released) await supabase.from("bookings").insert(released);
  };

  const { error } = await supabase
    .from("bookings")
    .update({
      room_id: to.room_id,
      start_at: to.start.toISOString(),
      end_at: to.end.toISOString(),
      status: "ativa",
    })
    .eq("id", target.id);
  if (error) {
    await restoreReleased();
    return {
      ok: false,
      message:
        error.code === "23505"
          ? "Este contrato já tem um registro nesta sala e horário (uma data cancelada ou realocada). Escolha outro horário."
          : error.message,
    };
  }
  if (!contractId || !leavesSlot) return { ok: true };

  const { error: markErr } = await supabase.from("bookings").insert({
    contract_id: contractId,
    professional_id: target.professional_id,
    room_id: target.room_id,
    start_at: target.start_at,
    end_at: target.end_at,
    status: "realocada",
    source: target.source,
    reallocated_to: target.id,
  });
  if (!markErr) return { ok: true };

  // sem o registro a data voltaria na próxima geração: desfaz a mudança
  const { error: undoErr } = await supabase
    .from("bookings")
    .update({
      room_id: target.room_id,
      start_at: target.start_at,
      end_at: target.end_at,
      status: target.status,
    })
    .eq("id", target.id);
  if (undoErr) {
    return {
      ok: true,
      warning: "A data original não foi registrada e pode voltar para a agenda ao salvar o contrato.",
    };
  }
  await restoreReleased();
  return { ok: false, message: `Não foi possível registrar a data original, então nada mudou. ${markErr.message}` };
}
