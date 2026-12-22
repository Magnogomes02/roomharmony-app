-- Aditivo com alteração e remoção de turnos (antes só incluía)
--
-- Pré-requisitos: 20261204120000/120100 (aditivo de turnos) e 20261206120000 (pré-reservas).
--
-- 1. contract_schedules ganha valid_until: o turno removido vale até a véspera do aditivo
--    e continua no histórico. Turnos existentes ficam com NULL (sem término), como hoje.
-- 2. bookings ganha cancelled_by_addendum_id: distingue a reserva cancelada pelo aditivo
--    da cancelada à mão. Só a primeira pode ser reaproveitada se o horário voltar.
-- 3. A renovação, as pré-reservas e os recebíveis passam a respeitar valid_until.
-- 4. preview_contract_schedule_change / apply_contract_schedule_change: a prévia executa
--    exatamente a mesma rotina e desfaz tudo no fim, então mostra o que vai acontecer.
--
-- Tudo aditivo e reexecutável: nenhum dado existente é alterado ao aplicar.

-- ============================================================
-- 1. Estruturas
-- ============================================================
ALTER TABLE public.contract_schedules
  -- último dia em que o horário vale (NULL = sem término)
  ADD COLUMN IF NOT EXISTS valid_until date,
  ADD COLUMN IF NOT EXISTS ended_by_addendum_id uuid REFERENCES public.contract_addenda(id) ON DELETE SET NULL;

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS cancelled_by_addendum_id uuid REFERENCES public.contract_addenda(id) ON DELETE SET NULL;

-- ============================================================
-- 2. Ocorrências do contrato respeitam o término do horário
-- ============================================================
CREATE OR REPLACE FUNCTION public._contract_occurrences(_contract_id uuid, _from date, _to date)
RETURNS TABLE (room_id uuid, start_at timestamptz, end_at timestamptz)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $function$
  SELECT cs.room_id,
         ((d::date + cs.start_time) AT TIME ZONE 'America/Recife'),
         ((d::date + cs.end_time) AT TIME ZONE 'America/Recife')
    FROM generate_series(_from::timestamp, _to::timestamp, interval '1 day') d
    JOIN public.contract_schedules cs
      ON cs.contract_id = _contract_id
     AND extract(dow FROM d)::integer = cs.weekday
     AND (cs.valid_from IS NULL OR cs.valid_from <= d::date)
     AND (cs.valid_until IS NULL OR cs.valid_until >= d::date)
   WHERE _from IS NOT NULL AND _to IS NOT NULL AND _from <= _to AND (_to - _from) <= 1100;
$function$;

REVOKE EXECUTE ON FUNCTION public._contract_occurrences(uuid, date, date) FROM PUBLIC, anon, authenticated;

-- Salas em vigor num mês. Se nenhum horário valer no mês, devolve as salas de todos os
-- horários do contrato (o recebível nunca pode ficar sem sala).
CREATE OR REPLACE FUNCTION public._contract_rooms_in_month(_contract_id uuid, _month date)
RETURNS TABLE (room_id uuid)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $function$
  WITH in_force AS (
    SELECT DISTINCT cs.room_id
      FROM public.contract_schedules cs
     WHERE cs.contract_id = _contract_id
       AND cs.room_id IS NOT NULL
       AND (cs.valid_until IS NULL OR cs.valid_until >= COALESCE(cs.valid_from, '-infinity'::date))
       AND (cs.valid_from IS NULL OR cs.valid_from < (_month + interval '1 month')::date)
       AND (cs.valid_until IS NULL OR cs.valid_until >= _month)
  )
  SELECT f.room_id FROM in_force f
  UNION
  SELECT cs.room_id
    FROM public.contract_schedules cs
   WHERE cs.contract_id = _contract_id
     AND cs.room_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM in_force);
$function$;

REVOKE EXECUTE ON FUNCTION public._contract_rooms_in_month(uuid, date) FROM PUBLIC, anon, authenticated;

-- ============================================================
-- 3. Recebíveis novos usam só as salas em vigor no mês
--    (igual à versão de 20260617233256, mudando apenas a origem das salas)
-- ============================================================
CREATE OR REPLACE FUNCTION public.generate_contract_receivables(_contract_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c record;
  cursor_month date;
  last_month date;
  due date;
  inserted_count integer := 0;
  new_receivable_id uuid;
  v_rooms uuid[];
  resolved_room_id uuid;
BEGIN
  SELECT * INTO c FROM contracts WHERE id = _contract_id;
  IF NOT FOUND OR c.monthly_value IS NULL OR c.monthly_value <= 0 THEN
    RETURN 0;
  END IF;

  cursor_month := date_trunc('month', c.start_date)::date;
  IF c.end_date IS NOT NULL THEN
    last_month := date_trunc('month', c.end_date)::date;
  ELSE
    last_month := date_trunc('month', (CURRENT_DATE + INTERVAL '12 months'))::date;
  END IF;

  WHILE cursor_month <= last_month LOOP
    due := (cursor_month + (LEAST(c.due_day, 28) - 1) * INTERVAL '1 day')::date;

    IF NOT EXISTS (
      SELECT 1 FROM public.receivables r
       WHERE r.contract_id = c.id
         AND r.reference_month = cursor_month
    ) THEN
      v_rooms := ARRAY(SELECT m.room_id FROM public._contract_rooms_in_month(_contract_id, cursor_month) m);
      resolved_room_id := COALESCE(
        c.room_id,
        CASE WHEN cardinality(v_rooms) = 1 THEN v_rooms[1] END
      );

      INSERT INTO receivables (kind, contract_id, professional_id, room_id, reference_month, due_date, amount_due)
      VALUES ('contrato', c.id, c.professional_id, resolved_room_id, cursor_month, due, c.monthly_value)
      RETURNING id INTO new_receivable_id;

      INSERT INTO receivable_rooms (receivable_id, room_id)
      SELECT new_receivable_id, x FROM unnest(v_rooms) x
      ON CONFLICT (receivable_id, room_id) DO NOTHING;

      -- Also cover legacy contracts that use contracts.room_id directly
      IF resolved_room_id IS NOT NULL THEN
        INSERT INTO receivable_rooms (receivable_id, room_id)
        VALUES (new_receivable_id, resolved_room_id)
        ON CONFLICT (receivable_id, room_id) DO NOTHING;
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM public.receivable_rooms WHERE receivable_id = new_receivable_id
      ) THEN
        RAISE EXCEPTION 'Falha ao vincular salas ao recebível %. Operação revertida.', new_receivable_id;
      END IF;

      inserted_count := inserted_count + 1;
    END IF;

    cursor_month := (cursor_month + INTERVAL '1 month')::date;
  END LOOP;

  RETURN inserted_count;
END;
$function$;

-- ============================================================
-- 4. Alterar a grade por aditivo (rotina interna)
-- ============================================================
-- _add: [{room_id, weekday, start_time, end_time, replaces}] — "replaces" é o id do horário
--       que está sendo alterado, ou ausente quando é inclusão.
-- _end: ids dos horários removidos, sem substituto.
CREATE OR REPLACE FUNCTION public._change_contract_schedule(
  _contract_id uuid,
  _effective_date date,
  _add jsonb,
  _end uuid[],
  _new_value numeric,
  _notes text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  tz constant text := 'America/Recife';
  c record;
  n record;
  r record;
  o record;
  v_today date := public.clinic_today();
  v_add jsonb := COALESCE(_add, '[]'::jsonb);
  v_ended uuid[];
  v_month date;
  v_from_ts timestamptz;
  v_until date;
  v_prev numeric;
  v_new numeric;
  v_pct numeric;
  v_value_change boolean := false;
  v_applied boolean := true;
  v_number integer;
  v_id uuid;
  v_changes jsonb := '[]'::jsonb;
  v_blocked date;
  v_cancelled_ids uuid[];
  v_kept_ids uuid[];
  v_existing record;
  v_booking uuid;
  v_status text;
  v_conflicts uuid[];
  v_other uuid;
  v_touched uuid[] := '{}';
  v_created integer := 0;
  v_reused integer := 0;
  v_pairs integer := 0;
  v_updated integer := 0;
  v_partial integer := 0;
  v_received integer := 0;
  v_rooms uuid[];
BEGIN
  PERFORM public.require_gestor();

  IF _effective_date IS NULL THEN
    RAISE EXCEPTION 'Informe a data em que a mudança passa a valer.';
  END IF;
  IF jsonb_typeof(v_add) <> 'array' THEN
    RAISE EXCEPTION 'Lista de horários inválida.';
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = _contract_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contrato não encontrado.';
  END IF;
  IF c.status <> 'ativo' THEN
    RAISE EXCEPTION 'Só contratos ativos podem receber aditivo.';
  END IF;
  IF _effective_date < v_today THEN
    RAISE EXCEPTION 'A data de vigência não pode ser anterior a hoje.';
  END IF;
  IF _effective_date < c.start_date THEN
    RAISE EXCEPTION 'A data de vigência não pode ser anterior ao início do contrato (%).', to_char(c.start_date, 'DD/MM/YYYY');
  END IF;
  IF c.end_date IS NOT NULL AND _effective_date > c.end_date THEN
    RAISE EXCEPTION 'A data de vigência deve estar dentro do contrato (até %).', to_char(c.end_date, 'DD/MM/YYYY');
  END IF;

  -- Horários que deixam de valer: os removidos e os que têm substituto.
  v_ended := ARRAY(
    SELECT x FROM unnest(COALESCE(_end, '{}'::uuid[])) x
    UNION
    SELECT (e->>'replaces')::uuid FROM jsonb_array_elements(v_add) e WHERE NULLIF(e->>'replaces', '') IS NOT NULL
  );
  IF cardinality(v_ended) = 0 AND jsonb_array_length(v_add) = 0 THEN
    RAISE EXCEPTION 'Nenhum horário foi alterado.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(v_ended) x
     WHERE NOT EXISTS (SELECT 1 FROM public.contract_schedules s
                        WHERE s.id = x AND s.contract_id = _contract_id AND s.valid_until IS NULL)
  ) THEN
    RAISE EXCEPTION 'A grade do contrato mudou desde que esta tela foi aberta. Feche o aditivo e abra de novo.';
  END IF;
  IF (SELECT count(*) <> count(DISTINCT e->>'replaces') FROM jsonb_array_elements(v_add) e
       WHERE NULLIF(e->>'replaces', '') IS NOT NULL) THEN
    RAISE EXCEPTION 'Um horário não pode ter dois substitutos.';
  END IF;

  -- Mudança já programada para depois: aplicar outra antes dela embaralharia a grade.
  SELECT max(valid_until) + 1 INTO v_blocked
    FROM public.contract_schedules
   WHERE contract_id = _contract_id
     AND valid_until >= _effective_date
     AND valid_until >= COALESCE(valid_from, '-infinity'::date);
  IF v_blocked IS NOT NULL THEN
    RAISE EXCEPTION 'Já há uma mudança de horários programada para %. Escolha essa data ou uma posterior.', to_char(v_blocked, 'DD/MM/YYYY');
  END IF;

  FOR n IN
    SELECT (e->>'room_id')::uuid AS room_id, (e->>'weekday')::integer AS weekday,
           (e->>'start_time')::time AS start_time, (e->>'end_time')::time AS end_time,
           s.room_id AS old_room
      FROM jsonb_array_elements(v_add) e
      LEFT JOIN public.contract_schedules s ON s.id = NULLIF(e->>'replaces', '')::uuid
  LOOP
    IF n.start_time IS NULL OR n.end_time IS NULL OR n.end_time <= n.start_time THEN
      RAISE EXCEPTION 'Em cada horário, o fim deve ser depois do início.';
    END IF;
    IF n.weekday IS NULL OR n.weekday NOT BETWEEN 0 AND 6 THEN
      RAISE EXCEPTION 'Dia da semana inválido.';
    END IF;
    -- a sala que o horário já usa é aceita mesmo inativa (ex.: só reduzir o turno)
    IF NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = n.room_id AND (active OR id = n.old_room)) THEN
      RAISE EXCEPTION 'Sala inexistente ou inativa na lista de horários.';
    END IF;
  END LOOP;

  v_month := date_trunc('month', _effective_date)::date;
  v_until := _effective_date - 1;
  -- o que já começou hoje não é desfeito
  v_from_ts := GREATEST((_effective_date::timestamp) AT TIME ZONE tz, now());
  v_prev := c.monthly_value;
  v_new := v_prev;

  -- Valor novo (opcional): mesma regra do aditivo de reajuste.
  IF _new_value IS NOT NULL AND round(_new_value, 2) <> round(v_prev, 2) THEN
    IF _new_value <= 0 THEN
      RAISE EXCEPTION 'Informe um novo valor mensal maior que zero.';
    END IF;
    v_value_change := true;
    v_new := round(_new_value, 2);
    v_pct := CASE WHEN v_prev > 0 THEN round((v_new / v_prev - 1) * 100, 4) ELSE NULL END;
    v_applied := v_month <= date_trunc('month', v_today)::date;
    IF EXISTS (
      SELECT 1 FROM public.contract_addenda
       WHERE contract_id = _contract_id AND status <> 'cancelado' AND NOT applied_to_contract
    ) THEN
      RAISE EXCEPTION 'Já existe um reajuste programado para este contrato. Cancele-o antes de informar outro valor.';
    END IF;
  END IF;

  -- O que mudou, para o PDF e o histórico.
  SELECT COALESCE(jsonb_agg(x.item ORDER BY x.ord), '[]'::jsonb) INTO v_changes
    FROM (
      SELECT CASE WHEN s.id IS NULL THEN 2 ELSE 1 END AS ord,
             jsonb_build_object(
               'op', CASE WHEN s.id IS NULL THEN 'incluir' ELSE 'alterar' END,
               'room_id', e->>'room_id', 'weekday', (e->>'weekday')::integer,
               'start_time', e->>'start_time', 'end_time', e->>'end_time')
             || CASE WHEN s.id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('previous', jsonb_build_object(
                  'room_id', s.room_id, 'weekday', s.weekday,
                  'start_time', s.start_time, 'end_time', s.end_time)) END AS item
        FROM jsonb_array_elements(v_add) e
        LEFT JOIN public.contract_schedules s ON s.id = NULLIF(e->>'replaces', '')::uuid
      UNION ALL
      SELECT 3, jsonb_build_object('op', 'remover', 'room_id', s.room_id, 'weekday', s.weekday,
                                   'start_time', s.start_time, 'end_time', s.end_time)
        FROM public.contract_schedules s
       WHERE s.id = ANY (v_ended)
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_add) e WHERE NULLIF(e->>'replaces', '')::uuid = s.id)
    ) x;

  SELECT COALESCE(max(addendum_number), 0) + 1 INTO v_number
    FROM public.contract_addenda WHERE contract_id = _contract_id;

  INSERT INTO public.contract_addenda (
    contract_id, addendum_number, kind, effective_month, effective_date,
    previous_value, new_value, percent, applied_to_contract,
    schedule_changes, bookings_pending, notes, created_by
  )
  VALUES (
    _contract_id, v_number, 'turnos_salas', v_month, _effective_date,
    v_prev, v_new, v_pct, v_applied,
    v_changes, false, NULLIF(btrim(COALESCE(_notes, '')), ''), auth.uid()
  )
  RETURNING id INTO v_id;

  -- ---------- grade ----------
  UPDATE public.contract_schedules
     SET valid_until = v_until, ended_by_addendum_id = v_id
   WHERE id = ANY (v_ended);

  INSERT INTO public.contract_schedules (contract_id, room_id, weekday, start_time, end_time, valid_from, addendum_id)
  SELECT _contract_id, (e->>'room_id')::uuid, (e->>'weekday')::integer,
         (e->>'start_time')::time, (e->>'end_time')::time, _effective_date, v_id
    FROM jsonb_array_elements(v_add) e;

  IF NOT EXISTS (
    SELECT 1 FROM public.contract_schedules WHERE contract_id = _contract_id AND valid_until IS NULL
  ) THEN
    RAISE EXCEPTION 'O contrato precisa ficar com ao menos um horário. Para encerrar tudo, cancele o contrato.';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.contract_schedules a
      JOIN public.contract_schedules b
        ON b.contract_id = a.contract_id AND b.id <> a.id
       AND a.room_id = b.room_id AND a.weekday = b.weekday
       AND a.start_time < b.end_time AND a.end_time > b.start_time
     WHERE a.contract_id = _contract_id AND a.addendum_id = v_id
       AND a.valid_until IS NULL AND b.valid_until IS NULL
  ) THEN
    RAISE EXCEPTION 'Há horários sobrepostos na mesma sala e dia dentro deste contrato.';
  END IF;

  -- ---------- agenda: sai o que era dos horários antigos ----------
  -- Reservas exatamente no dia, sala e horário do turno antigo.
  WITH gone AS (
    UPDATE public.bookings b
       SET status = 'cancelada', cancelled_by_addendum_id = v_id
      FROM public.contract_schedules s
     WHERE s.id = ANY (v_ended)
       AND b.contract_id = _contract_id
       AND b.status IN ('ativa', 'conflito')
       AND b.start_at >= v_from_ts
       AND b.room_id = s.room_id
       AND extract(dow FROM b.start_at AT TIME ZONE tz)::integer = s.weekday
       AND (b.start_at AT TIME ZONE tz)::time = s.start_time
       AND (b.end_at AT TIME ZONE tz)::time = s.end_time
    RETURNING b.id
  )
  SELECT COALESCE(array_agg(id), '{}') INTO v_cancelled_ids FROM gone;

  -- Reservas desses turnos que alguém moveu ou ajustou à mão: ficam, e são informadas.
  v_kept_ids := ARRAY(
    SELECT DISTINCT k.id
      FROM public.contract_schedules s
      JOIN public.bookings b
        ON b.contract_id = _contract_id AND b.room_id = s.room_id
       AND extract(dow FROM b.start_at AT TIME ZONE tz)::integer = s.weekday
       AND (b.start_at AT TIME ZONE tz)::time = s.start_time
       AND b.start_at >= (_effective_date::timestamp) AT TIME ZONE tz
      JOIN public.bookings k
        ON k.id = CASE WHEN b.status = 'realocada' THEN b.reallocated_to ELSE b.id END
     WHERE s.id = ANY (v_ended)
       AND k.status IN ('ativa', 'conflito')
       AND k.start_at >= v_from_ts
  );

  -- Conflitos das reservas canceladas deixam de existir.
  WITH solved AS (
    UPDATE public.booking_conflicts bc
       SET status = 'resolvido', resolved_at = now(), resolved_by = auth.uid(),
           resolution_notes = format('Resolvido automaticamente: %sº aditivo do contrato', v_number)
     WHERE bc.status = 'pendente'
       AND (bc.booking_id_a = ANY (v_cancelled_ids) OR bc.booking_id_b = ANY (v_cancelled_ids))
    RETURNING CASE WHEN bc.booking_id_a = ANY (v_cancelled_ids) THEN bc.booking_id_b ELSE bc.booking_id_a END AS other_id
  )
  SELECT COALESCE(array_agg(DISTINCT other_id), '{}') INTO v_touched FROM solved;

  -- ---------- agenda: entram os horários novos ----------
  FOR o IN
    SELECT s.room_id,
           ((d::date + s.start_time) AT TIME ZONE tz) AS start_at,
           ((d::date + s.end_time) AT TIME ZONE tz) AS end_at
      FROM jsonb_array_elements(v_add) e
      JOIN public.contract_schedules s
        ON s.addendum_id = v_id AND s.valid_until IS NULL
       AND s.room_id = (e->>'room_id')::uuid AND s.weekday = (e->>'weekday')::integer
       AND s.start_time = (e->>'start_time')::time
      LEFT JOIN public.contract_schedules old ON old.id = NULLIF(e->>'replaces', '')::uuid
      JOIN generate_series(_effective_date::timestamp, COALESCE(c.end_date, v_today + 365)::timestamp, interval '1 day') d
        ON extract(dow FROM d)::integer = s.weekday
     WHERE ((d::date + s.start_time) AT TIME ZONE tz) >= v_from_ts
       -- Mesmo dia do turno antigo: se aquela data foi cancelada, movida ou ajustada à mão
       -- (ou já começou), a decisão do gestor vale e a data não é recriada.
       AND NOT (old.id IS NOT NULL AND old.weekday = s.weekday AND EXISTS (
             SELECT 1 FROM public.bookings b
              WHERE b.contract_id = _contract_id AND b.room_id = old.room_id
                AND b.start_at = ((d::date + old.start_time) AT TIME ZONE tz)
                AND b.cancelled_by_addendum_id IS DISTINCT FROM v_id
                AND NOT (b.status = 'cancelada' AND b.cancelled_by_addendum_id IS NOT NULL)))
     ORDER BY 2
  LOOP
    SELECT id, status, cancelled_by_addendum_id INTO v_existing
      FROM public.bookings
     WHERE contract_id = _contract_id AND room_id = o.room_id AND start_at = o.start_at;
    -- já há registro nessa data: só reaproveita o que um aditivo cancelou
    IF FOUND AND NOT (v_existing.status = 'cancelada' AND v_existing.cancelled_by_addendum_id IS NOT NULL) THEN
      CONTINUE;
    END IF;

    v_conflicts := ARRAY(
      SELECT b.id FROM public.bookings b
       WHERE b.room_id = o.room_id
         AND b.contract_id IS DISTINCT FROM _contract_id
         AND b.status IN ('ativa', 'conflito', 'pre_reserva')
         AND b.start_at < o.end_at AND b.end_at > o.start_at
    );
    v_status := CASE WHEN cardinality(v_conflicts) = 0 THEN 'ativa' ELSE 'conflito' END;

    IF v_existing.id IS NOT NULL THEN
      v_booking := v_existing.id;
      UPDATE public.bookings
         SET end_at = o.end_at, status = v_status, cancelled_by_addendum_id = NULL
       WHERE id = v_booking;
      IF v_booking = ANY (v_cancelled_ids) THEN
        v_reused := v_reused + 1;
      ELSE
        v_created := v_created + 1;
      END IF;
    ELSE
      INSERT INTO public.bookings (contract_id, professional_id, room_id, start_at, end_at, status, source)
      VALUES (_contract_id, c.professional_id, o.room_id, o.start_at, o.end_at, v_status, 'recorrencia')
      RETURNING id INTO v_booking;
      v_created := v_created + 1;
    END IF;

    FOREACH v_other IN ARRAY v_conflicts LOOP
      -- o par pode já ter existido e sido resolvido: volta a ficar pendente
      UPDATE public.booking_conflicts
         SET status = 'pendente', resolved_at = NULL, resolved_by = NULL, resolution_notes = NULL
       WHERE LEAST(booking_id_a, booking_id_b) = LEAST(v_booking, v_other)
         AND GREATEST(booking_id_a, booking_id_b) = GREATEST(v_booking, v_other);
      IF NOT FOUND THEN
        INSERT INTO public.booking_conflicts (booking_id_a, booking_id_b, room_id, status)
        VALUES (v_booking, v_other, o.room_id, 'pendente');
      END IF;
      v_pairs := v_pairs + 1;
      UPDATE public.bookings SET status = 'conflito' WHERE id = v_other AND status = 'ativa';
    END LOOP;
  END LOOP;

  -- Quem só conflitava com as reservas canceladas volta a ficar ativa.
  UPDATE public.bookings b
     SET status = 'ativa'
   WHERE b.id = ANY (v_touched) AND b.status = 'conflito'
     AND NOT EXISTS (
       SELECT 1 FROM public.booking_conflicts bc
        WHERE bc.status = 'pendente' AND (bc.booking_id_a = b.id OR bc.booking_id_b = b.id)
     );

  -- ---------- financeiro ----------
  -- Salas novas entram nos recebíveis a partir do mês da vigência.
  INSERT INTO public.receivable_rooms (receivable_id, room_id)
  SELECT rc.id, s.room_id
    FROM public.receivables rc
    CROSS JOIN (SELECT DISTINCT room_id FROM public.contract_schedules WHERE addendum_id = v_id) s
   WHERE rc.contract_id = _contract_id AND rc.kind = 'contrato'
     AND rc.reference_month >= v_month AND rc.status <> 'cancelado'
  ON CONFLICT (receivable_id, room_id) DO NOTHING;

  FOR r IN
    SELECT id, status, amount_paid, credit_applied_amount, reference_month
      FROM public.receivables
     WHERE contract_id = _contract_id AND kind = 'contrato'
       AND reference_month >= v_month AND status <> 'cancelado'
     ORDER BY reference_month
       FOR UPDATE
  LOOP
    IF r.status = 'recebido' THEN
      v_received := v_received + 1;
      CONTINUE;
    ELSIF COALESCE(r.amount_paid, 0) > 0 OR COALESCE(r.credit_applied_amount, 0) > 0 THEN
      v_partial := v_partial + 1;
      CONTINUE;
    END IF;

    -- Sem pagamento: sai a sala removida, nos meses em que ela não vale nenhum dia.
    v_rooms := ARRAY(SELECT m.room_id FROM public._contract_rooms_in_month(_contract_id, r.reference_month) m);
    DELETE FROM public.receivable_rooms rr
     WHERE rr.receivable_id = r.id
       AND rr.room_id IN (SELECT s.room_id FROM public.contract_schedules s WHERE s.id = ANY (v_ended))
       AND rr.room_id <> ALL (v_rooms)
       AND rr.room_id IS DISTINCT FROM c.room_id;
    UPDATE public.receivables
       SET room_id = COALESCE(c.room_id, CASE WHEN cardinality(v_rooms) = 1 THEN v_rooms[1] END)
     WHERE id = r.id
       AND room_id IS DISTINCT FROM COALESCE(c.room_id, CASE WHEN cardinality(v_rooms) = 1 THEN v_rooms[1] END);

    IF v_value_change THEN
      UPDATE public.receivables SET amount_due = v_new WHERE id = r.id;
      PERFORM public.recompute_receivable_summary(r.id);
      v_updated := v_updated + 1;
    END IF;
  END LOOP;

  IF v_value_change AND v_applied THEN
    UPDATE public.contracts SET monthly_value = v_new WHERE id = _contract_id;
  END IF;

  -- Pré-reservas do próximo período seguem a grade nova.
  PERFORM public.sync_contract_prebookings(_contract_id);

  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  VALUES (auth.uid(), 'contract.addendum_schedule_change', 'contract', _contract_id,
          jsonb_build_object(
            'addendum_id', v_id, 'addendum_number', v_number, 'effective_date', _effective_date,
            'changes', v_changes, 'previous_value', v_prev, 'new_value', v_new,
            'bookings_created', v_created, 'bookings_adjusted', v_reused,
            'bookings_cancelled', cardinality(v_cancelled_ids) - v_reused,
            'bookings_kept', cardinality(v_kept_ids), 'conflicts', v_pairs));

  RETURN jsonb_build_object(
    'addendum_id', v_id,
    'addendum_number', v_number,
    'applied_now', v_applied,
    'value_changed', v_value_change,
    'receivables_updated', v_updated,
    'receivables_kept', CASE WHEN v_value_change THEN v_partial + v_received ELSE 0 END,
    'bookings_created', v_created,
    -- mesma reserva, com o horário final novo
    'bookings_adjusted', v_reused,
    'bookings_cancelled', cardinality(v_cancelled_ids) - v_reused,
    'bookings_kept', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('room_id', k.room_id, 'start_at', k.start_at, 'end_at', k.end_at)
                                ORDER BY k.start_at), '[]'::jsonb)
        FROM public.bookings k WHERE k.id = ANY (v_kept_ids)),
    'conflicts', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'room_id', mine.room_id, 'start_at', mine.start_at, 'end_at', mine.end_at,
               'with', COALESCE(p.full_name, 'Outra reserva')) ORDER BY mine.start_at), '[]'::jsonb)
        FROM public.booking_conflicts bc
        JOIN public.bookings mine ON mine.id IN (bc.booking_id_a, bc.booking_id_b) AND mine.contract_id = _contract_id
        JOIN public.bookings other ON other.id IN (bc.booking_id_a, bc.booking_id_b) AND other.id <> mine.id
        LEFT JOIN public.professionals p ON p.id = other.professional_id
       WHERE bc.status = 'pendente' AND mine.start_at >= v_from_ts
         AND EXISTS (SELECT 1 FROM public.contract_schedules s
                      WHERE s.addendum_id = v_id AND s.room_id = mine.room_id
                        AND s.weekday = extract(dow FROM mine.start_at AT TIME ZONE tz)::integer
                        AND s.start_time = (mine.start_at AT TIME ZONE tz)::time))
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public._change_contract_schedule(uuid, date, jsonb, uuid[], numeric, text) FROM PUBLIC, anon, authenticated;

-- ============================================================
-- 5. Aplicar e prever
-- ============================================================
CREATE OR REPLACE FUNCTION public.apply_contract_schedule_change(
  _contract_id uuid,
  _effective_date date,
  _add jsonb DEFAULT '[]'::jsonb,
  _end uuid[] DEFAULT '{}'::uuid[],
  _new_value numeric DEFAULT NULL,
  _notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT public._change_contract_schedule(_contract_id, _effective_date, _add, _end, _new_value, _notes);
$function$;

-- Executa a mesma rotina e desfaz tudo: o erro interno reverte o bloco e leva o resultado.
CREATE OR REPLACE FUNCTION public.preview_contract_schedule_change(
  _contract_id uuid,
  _effective_date date,
  _add jsonb DEFAULT '[]'::jsonb,
  _end uuid[] DEFAULT '{}'::uuid[],
  _new_value numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_detail text;
BEGIN
  BEGIN
    v_detail := public._change_contract_schedule(_contract_id, _effective_date, _add, _end, _new_value, NULL)::text;
    RAISE EXCEPTION 'previa' USING ERRCODE = 'RH001', DETAIL = v_detail;
  EXCEPTION WHEN SQLSTATE 'RH001' THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
  END;
  RETURN v_detail::jsonb - 'addendum_id';
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.apply_contract_schedule_change(uuid, date, jsonb, uuid[], numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_contract_schedule_change(uuid, date, jsonb, uuid[], numeric, text) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.preview_contract_schedule_change(uuid, date, jsonb, uuid[], numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.preview_contract_schedule_change(uuid, date, jsonb, uuid[], numeric) TO authenticated;

NOTIFY pgrst, 'reload schema';
