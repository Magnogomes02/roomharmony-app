-- Aditivos de turnos e salas (Fase 2b) — funções
--
-- Pré-requisito: 20261204120000_contract_schedule_addenda.sql.
--
-- create_contract_schedule_addendum: inclui horários/salas num contrato ativo, com
--   data de vigência, e opcionalmente muda o valor mensal. Na mesma transação:
--   grava o aditivo e os horários, liga as salas novas aos recebíveis futuros e
--   aplica o valor novo aos recebíveis sem pagamento (mesma regra do reajuste).
--   As reservas do calendário são geradas depois, pelo app, com prévia de conflitos.
-- cancel_contract_addendum: passa a recusar aditivos de horários (só reajuste
--   programado pode ser cancelado por ela).

-- ============================================================
-- 1. Criar aditivo de turnos/salas
-- ============================================================
CREATE OR REPLACE FUNCTION public.create_contract_schedule_addendum(
  _contract_id uuid,
  _effective_date date,
  _rows jsonb,
  _new_value numeric DEFAULT NULL,
  _notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  c record;
  n record;
  r record;
  v_today date := public.clinic_today();
  v_month date;
  v_prev numeric;
  v_new numeric;
  v_pct numeric;
  v_value_change boolean := false;
  v_number integer;
  v_id uuid;
  v_applied boolean := true;
  v_rows_added integer := 0;
  v_rooms_linked integer := 0;
  v_updated integer := 0;
  v_partial integer := 0;
  v_received integer := 0;
BEGIN
  PERFORM public.require_gestor();

  IF _effective_date IS NULL THEN
    RAISE EXCEPTION 'Informe a data em que os novos horários passam a valer.';
  END IF;
  IF _rows IS NULL OR jsonb_typeof(_rows) <> 'array' OR jsonb_array_length(_rows) = 0 THEN
    RAISE EXCEPTION 'Informe ao menos um horário a incluir.';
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
  IF c.end_date IS NOT NULL AND _effective_date > c.end_date THEN
    RAISE EXCEPTION 'A data de vigência deve estar dentro do contrato (até %).', to_char(c.end_date, 'DD/MM/YYYY');
  END IF;

  v_month := date_trunc('month', _effective_date)::date;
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
    -- o valor só fica "programado" se a vigência cair em mês futuro
    v_applied := v_month <= date_trunc('month', v_today)::date;
    IF NOT v_applied AND EXISTS (
      SELECT 1 FROM public.contract_addenda
       WHERE contract_id = _contract_id AND status <> 'cancelado' AND NOT applied_to_contract
    ) THEN
      RAISE EXCEPTION 'Já existe um reajuste programado para este contrato. Cancele-o antes de programar outro valor.';
    END IF;
  END IF;

  -- Valida as salas informadas.
  FOR n IN
    SELECT (e->>'room_id')::uuid AS room_id
      FROM jsonb_array_elements(_rows) e
  LOOP
    IF NOT EXISTS (SELECT 1 FROM public.rooms WHERE id = n.room_id AND active) THEN
      RAISE EXCEPTION 'Sala inexistente ou inativa na lista de horários.';
    END IF;
  END LOOP;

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
    _rows, true, NULLIF(btrim(COALESCE(_notes, '')), ''), auth.uid()
  )
  RETURNING id INTO v_id;

  -- Horários novos, com vigência.
  INSERT INTO public.contract_schedules (contract_id, room_id, weekday, start_time, end_time, valid_from, addendum_id)
  SELECT _contract_id,
         (e->>'room_id')::uuid,
         (e->>'weekday')::integer,
         (e->>'start_time')::time,
         (e->>'end_time')::time,
         _effective_date,
         v_id
    FROM jsonb_array_elements(_rows) e;
  GET DIAGNOSTICS v_rows_added = ROW_COUNT;

  IF EXISTS (
    SELECT 1 FROM public.contract_schedules
     WHERE addendum_id = v_id AND end_time <= start_time
  ) THEN
    RAISE EXCEPTION 'Em cada horário, o fim deve ser depois do início.';
  END IF;

  -- Sobreposição de horário (mesma sala e dia) entre os novos e os já existentes
  -- do contrato, ou entre os próprios novos.
  IF EXISTS (
    SELECT 1
      FROM public.contract_schedules a
      JOIN public.contract_schedules b
        ON a.contract_id = b.contract_id
       AND a.room_id = b.room_id
       AND a.weekday = b.weekday
       AND a.id < b.id
       AND a.start_time < b.end_time
       AND a.end_time > b.start_time
     WHERE a.contract_id = _contract_id
       AND (a.addendum_id = v_id OR b.addendum_id = v_id)
  ) THEN
    RAISE EXCEPTION 'Algum horário novo se sobrepõe a um horário que o contrato já tem na mesma sala e dia.';
  END IF;

  -- Salas novas passam a constar nos recebíveis do contrato a partir da vigência.
  INSERT INTO public.receivable_rooms (receivable_id, room_id)
  SELECT rc.id, s.room_id
    FROM public.receivables rc
    CROSS JOIN (SELECT DISTINCT room_id FROM public.contract_schedules WHERE addendum_id = v_id) s
   WHERE rc.contract_id = _contract_id
     AND rc.kind = 'contrato'
     AND rc.reference_month >= v_month
     AND rc.status <> 'cancelado'
  ON CONFLICT (receivable_id, room_id) DO NOTHING;
  GET DIAGNOSTICS v_rooms_linked = ROW_COUNT;

  IF v_value_change THEN
    FOR r IN
      SELECT id, status, amount_paid, credit_applied_amount
        FROM public.receivables
       WHERE contract_id = _contract_id
         AND kind = 'contrato'
         AND reference_month >= v_month
         AND status <> 'cancelado'
       ORDER BY reference_month
         FOR UPDATE
    LOOP
      IF r.status = 'recebido' THEN
        v_received := v_received + 1;
      ELSIF COALESCE(r.amount_paid, 0) > 0 OR COALESCE(r.credit_applied_amount, 0) > 0 THEN
        v_partial := v_partial + 1;
      ELSE
        UPDATE public.receivables SET amount_due = v_new WHERE id = r.id;
        PERFORM public.recompute_receivable_summary(r.id);
        v_updated := v_updated + 1;
      END IF;
    END LOOP;

    IF v_applied THEN
      UPDATE public.contracts SET monthly_value = v_new WHERE id = _contract_id;
    END IF;
  END IF;

  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  VALUES (auth.uid(), 'contract.addendum_schedule_create', 'contract', _contract_id,
          jsonb_build_object(
            'addendum_id', v_id, 'addendum_number', v_number,
            'effective_date', _effective_date, 'schedules_added', v_rows_added,
            'value_changed', v_value_change, 'previous_value', v_prev, 'new_value', v_new,
            'receivable_rooms_linked', v_rooms_linked, 'receivables_updated', v_updated,
            'receivables_partial_kept', v_partial, 'receivables_received_kept', v_received
          ));

  RETURN jsonb_build_object(
    'addendum_id', v_id,
    'addendum_number', v_number,
    'effective_date', _effective_date,
    'contract_end_date', c.end_date,
    'schedules_added', v_rows_added,
    'value_changed', v_value_change,
    'previous_value', v_prev,
    'new_value', v_new,
    'percent', v_pct,
    'applied_now', v_applied,
    'receivable_rooms_linked', v_rooms_linked,
    'receivables_updated', v_updated,
    'receivables_partial_kept', v_partial,
    'receivables_received_kept', v_received
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.create_contract_schedule_addendum(uuid, date, jsonb, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_contract_schedule_addendum(uuid, date, jsonb, numeric, text) TO authenticated;

-- ============================================================
-- 2. Cancelamento: só reajuste programado
-- ============================================================
CREATE OR REPLACE FUNCTION public.cancel_contract_addendum(
  _addendum_id uuid,
  _reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  ad record;
  r record;
  v_restored integer := 0;
BEGIN
  PERFORM public.require_gestor();

  SELECT * INTO ad FROM public.contract_addenda WHERE id = _addendum_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Aditivo não encontrado.';
  END IF;
  IF ad.kind <> 'reajuste' THEN
    RAISE EXCEPTION 'Aditivos de horários e salas não podem ser cancelados por aqui: eles já alteraram a grade e a agenda do contrato.';
  END IF;
  IF ad.status = 'cancelado' THEN
    RAISE EXCEPTION 'Este aditivo já está cancelado.';
  END IF;
  IF ad.applied_to_contract THEN
    RAISE EXCEPTION 'Este reajuste já está em vigor. Para voltar ao valor anterior, crie um novo aditivo.';
  END IF;

  -- Devolve o valor anterior aos recebíveis que receberam o valor do aditivo e
  -- continuam sem nenhum pagamento.
  FOR r IN
    SELECT id FROM public.receivables
     WHERE contract_id = ad.contract_id
       AND kind = 'contrato'
       AND reference_month >= ad.effective_month
       AND status <> 'cancelado'
       AND amount_due = ad.new_value
       AND COALESCE(amount_paid, 0) = 0
       AND COALESCE(credit_applied_amount, 0) = 0
     FOR UPDATE
  LOOP
    UPDATE public.receivables SET amount_due = ad.previous_value WHERE id = r.id;
    PERFORM public.recompute_receivable_summary(r.id);
    v_restored := v_restored + 1;
  END LOOP;

  UPDATE public.contract_addenda
     SET status = 'cancelado',
         cancelled_at = now(),
         cancelled_by = auth.uid(),
         cancel_reason = NULLIF(btrim(COALESCE(_reason, '')), '')
   WHERE id = _addendum_id;

  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  VALUES (auth.uid(), 'contract.addendum_cancel', 'contract', ad.contract_id,
          jsonb_build_object('addendum_id', ad.id, 'addendum_number', ad.addendum_number,
                             'receivables_restored', v_restored,
                             'reason', NULLIF(btrim(COALESCE(_reason, '')), '')));

  RETURN jsonb_build_object('receivables_restored', v_restored);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.cancel_contract_addendum(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_contract_addendum(uuid, text) TO authenticated;
