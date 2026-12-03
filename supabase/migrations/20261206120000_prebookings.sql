-- Pré-reservas e agenda automática (Fase 4)
--
-- Pré-requisitos: migrations de renovação (20261202120000) e de aditivos de horários
-- (20261204120000/120100).
--
-- Status novo de reserva: 'pre_reserva' (o campo status é texto livre, sem regra de tabela).
-- Uma pré-reserva segura a sala e o horário do PRÓXIMO período de um contrato ativo
-- com data fim, até a renovação acontecer:
--   - na renovação, as pré-reservas do novo período viram reservas reais;
--   - se o gestor marcar "não renovar" (ou o contrato encerrar/cancelar), elas somem;
--   - horários do próximo período que já estão ocupados por outro contrato NÃO são
--     reservados: os gestores são avisados.
--
-- convert_contract_prebookings: converte as pré-reservas de um contrato em reservas reais (nunca cria).
-- generate_contract_bookings: cria as reservas reais de um contrato num intervalo (agora no
--   servidor), convertendo as pré-reservas do próprio contrato e registrando conflitos.
-- sync_contract_prebookings / sync_all_prebookings: mantêm as pré-reservas em dia (idempotentes).
-- process_contract_renewals: passa a gerar a agenda na renovação e a sincronizar tudo todo dia.
-- flag_non_renewal / undo_non_renewal: sincronizam as pré-reservas do contrato.
--
-- Tudo aditivo e reexecutável (CREATE OR REPLACE). Horários usam o fuso America/Recife,
-- o mesmo das reservas já existentes.

-- ============================================================
-- 1. Ocorrências de um contrato num intervalo (interna)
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
   WHERE _from IS NOT NULL AND _to IS NOT NULL AND _from <= _to AND (_to - _from) <= 1100;
$function$;

REVOKE EXECUTE ON FUNCTION public._contract_occurrences(uuid, date, date) FROM PUBLIC, anon, authenticated;

-- ============================================================
-- 2a. Converter as pré-reservas de um contrato em reservas reais (nunca cria novas)
-- ============================================================
CREATE OR REPLACE FUNCTION public.convert_contract_prebookings(_contract_id uuid, _from date, _to date)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  c record;
  r record;
  v_other uuid;
  v_conflicts uuid[];
  v_converted integer := 0;
  v_conflict_pairs integer := 0;
  v_from_ts timestamptz;
  v_to_ts timestamptz;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.has_role(auth.uid(), 'gestor'::app_role) THEN
    RAISE EXCEPTION 'Apenas gestores podem converter pré-reservas.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = _contract_id;
  IF NOT FOUND OR c.status <> 'ativo' OR _from IS NULL OR _to IS NULL THEN
    RETURN jsonb_build_object('converted', 0, 'conflicts', 0);
  END IF;

  v_from_ts := (_from::timestamp) AT TIME ZONE 'America/Recife';
  v_to_ts := ((_to + 1)::timestamp) AT TIME ZONE 'America/Recife';

  FOR r IN
    SELECT id, room_id, start_at, end_at
      FROM public.bookings
     WHERE contract_id = c.id AND status = 'pre_reserva'
       AND start_at >= v_from_ts AND start_at < v_to_ts
     FOR UPDATE
  LOOP
    UPDATE public.bookings SET status = 'ativa' WHERE id = r.id;
    v_converted := v_converted + 1;

    -- Quem já ocupa o horário (reserva ativa ou em conflito) vira conflito registrado.
    v_conflicts := ARRAY(
      SELECT b.id FROM public.bookings b
       WHERE b.room_id = r.room_id AND b.id <> r.id
         AND b.status IN ('ativa', 'conflito')
         AND b.start_at < r.end_at AND b.end_at > r.start_at
    );
    FOREACH v_other IN ARRAY v_conflicts LOOP
      INSERT INTO public.booking_conflicts (booking_id_a, booking_id_b, room_id, status)
      VALUES (r.id, v_other, r.room_id, 'pendente')
      ON CONFLICT DO NOTHING;
      IF FOUND THEN v_conflict_pairs := v_conflict_pairs + 1; END IF;
      UPDATE public.bookings SET status = 'conflito' WHERE id = v_other AND status = 'ativa';
    END LOOP;
    IF array_length(v_conflicts, 1) IS NOT NULL OR EXISTS (
      SELECT 1 FROM public.booking_conflicts bc
       WHERE bc.status = 'pendente' AND (bc.booking_id_a = r.id OR bc.booking_id_b = r.id)
    ) THEN
      UPDATE public.bookings SET status = 'conflito' WHERE id = r.id;
    END IF;
  END LOOP;


  RETURN jsonb_build_object('converted', v_converted, 'conflicts', v_conflict_pairs);
END;
$function$;

-- ============================================================
-- 2. Gerar reservas reais de um contrato (e converter as pré-reservas dele)
-- ============================================================
CREATE OR REPLACE FUNCTION public.generate_contract_bookings(_contract_id uuid, _from date, _to date)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  c record;
  o record;
  r record;
  v_new uuid;
  v_status text;
  v_other uuid;
  v_conflicts uuid[];
  v_created integer := 0;
  v_converted integer := 0;
  v_conflict_pairs integer := 0;
  v jsonb;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.has_role(auth.uid(), 'gestor'::app_role) THEN
    RAISE EXCEPTION 'Apenas gestores podem gerar reservas.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = _contract_id;
  IF NOT FOUND OR c.status <> 'ativo' THEN
    RETURN jsonb_build_object('created', 0, 'converted', 0, 'conflicts', 0);
  END IF;

  -- 1) Pré-reservas do próprio contrato dentro do intervalo viram reservas reais.
  v := public.convert_contract_prebookings(c.id, _from, _to);
  v_converted := COALESCE((v->>'converted')::integer, 0);
  v_conflict_pairs := COALESCE((v->>'conflicts')::integer, 0);

  -- 2) Ocorrências que ainda não têm reserva: cria (como conflito, se o horário estiver ocupado).
  FOR o IN
    SELECT oc.room_id, oc.start_at, oc.end_at
      FROM public._contract_occurrences(c.id, _from, _to) oc
     WHERE NOT EXISTS (
       SELECT 1 FROM public.bookings b
        WHERE b.contract_id = c.id AND b.room_id = oc.room_id AND b.start_at = oc.start_at
     )
     ORDER BY oc.start_at
  LOOP
    v_conflicts := ARRAY(
      SELECT b.id FROM public.bookings b
       WHERE b.room_id = o.room_id
         AND b.contract_id IS DISTINCT FROM c.id
         AND b.status IN ('ativa', 'conflito', 'pre_reserva')
         AND b.start_at < o.end_at AND b.end_at > o.start_at
    );
    v_status := CASE WHEN array_length(v_conflicts, 1) IS NULL THEN 'ativa' ELSE 'conflito' END;

    v_new := NULL;
    INSERT INTO public.bookings (contract_id, professional_id, room_id, start_at, end_at, status, source)
    VALUES (c.id, c.professional_id, o.room_id, o.start_at, o.end_at, v_status, 'recorrencia')
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_new;
    IF v_new IS NULL THEN CONTINUE; END IF;
    v_created := v_created + 1;

    FOREACH v_other IN ARRAY v_conflicts LOOP
      INSERT INTO public.booking_conflicts (booking_id_a, booking_id_b, room_id, status)
      VALUES (v_new, v_other, o.room_id, 'pendente')
      ON CONFLICT DO NOTHING;
      IF FOUND THEN v_conflict_pairs := v_conflict_pairs + 1; END IF;
      UPDATE public.bookings SET status = 'conflito' WHERE id = v_other AND status = 'ativa';
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('created', v_created, 'converted', v_converted, 'conflicts', v_conflict_pairs);
END;
$function$;

-- ============================================================
-- 3. Pré-reservas de um contrato
-- ============================================================
CREATE OR REPLACE FUNCTION public.sync_contract_prebookings(_contract_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  c record;
  v_today date := public.clinic_today();
  v_term_start date;
  v_new_start date;
  v_new_end date;
  v_removed integer := 0;
  v_created integer := 0;
  v_free integer := 0;
  v_skipped integer := 0;
  v_name text;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.has_role(auth.uid(), 'gestor'::app_role) THEN
    RAISE EXCEPTION 'Apenas gestores podem sincronizar pré-reservas.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = _contract_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('removed', 0, 'created', 0, 'skipped', 0, 'reason', 'contrato_inexistente');
  END IF;

  -- Só contratos ativos, com data fim ainda por vir e sem "não renovar" seguram o próximo período.
  IF c.status <> 'ativo' OR c.end_date IS NULL OR c.renewal_decision = 'nao_renovar' OR c.end_date < v_today THEN
    DELETE FROM public.bookings WHERE contract_id = c.id AND status = 'pre_reserva';
    GET DIAGNOSTICS v_removed = ROW_COUNT;
    RETURN jsonb_build_object('removed', v_removed, 'created', 0, 'skipped', 0, 'reason', 'sem_renovacao');
  END IF;

  -- Próximo período: mesmo prazo do período atual, começando no dia seguinte ao fim.
  v_term_start := GREATEST(
    c.start_date,
    COALESCE((SELECT max(r.new_start_date) FROM public.contract_renewals r WHERE r.contract_id = c.id), c.start_date)
  );
  v_new_start := c.end_date + 1;
  v_new_end := ((v_new_start + age(v_new_start::timestamp, v_term_start::timestamp))::date) - 1;

  IF v_new_end <= c.end_date THEN
    DELETE FROM public.bookings WHERE contract_id = c.id AND status = 'pre_reserva';
    GET DIAGNOSTICS v_removed = ROW_COUNT;
    RETURN jsonb_build_object('removed', v_removed, 'created', 0, 'skipped', 0, 'reason', 'datas_inconsistentes');
  END IF;

  -- Remove o que não faz mais parte do período esperado (datas ou grade mudaram).
  DELETE FROM public.bookings b
   WHERE b.contract_id = c.id AND b.status = 'pre_reserva'
     AND NOT EXISTS (
       SELECT 1 FROM public._contract_occurrences(c.id, v_new_start, v_new_end) o
        WHERE o.room_id = b.room_id AND o.start_at = b.start_at AND o.end_at = b.end_at
     );
  GET DIAGNOSTICS v_removed = ROW_COUNT;

  -- Ocorrências ainda sem nenhuma reserva (em qualquer status: uma pré-reserva cancelada não volta).
  SELECT count(*) INTO v_free
    FROM public._contract_occurrences(c.id, v_new_start, v_new_end) o
   WHERE NOT EXISTS (
     SELECT 1 FROM public.bookings b
      WHERE b.contract_id = c.id AND b.room_id = o.room_id AND b.start_at = o.start_at
   );

  -- Só reserva o que está livre.
  INSERT INTO public.bookings (contract_id, professional_id, room_id, start_at, end_at, status, source)
  SELECT c.id, c.professional_id, o.room_id, o.start_at, o.end_at, 'pre_reserva', 'recorrencia'
    FROM public._contract_occurrences(c.id, v_new_start, v_new_end) o
   WHERE NOT EXISTS (
           SELECT 1 FROM public.bookings b
            WHERE b.contract_id = c.id AND b.room_id = o.room_id AND b.start_at = o.start_at
         )
     AND NOT EXISTS (
           SELECT 1 FROM public.bookings b
            WHERE b.room_id = o.room_id
              AND b.contract_id IS DISTINCT FROM c.id
              AND b.status IN ('ativa', 'conflito', 'pre_reserva')
              AND b.start_at < o.end_at AND b.end_at > o.start_at
         )
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_created = ROW_COUNT;
  v_skipped := GREATEST(v_free - v_created, 0);

  IF v_skipped > 0 THEN
    SELECT COALESCE(full_name, 'Profissional') INTO v_name FROM public.professionals WHERE id = c.professional_id;
    PERFORM public._notify_gestores(
      'Renovação com horários ocupados',
      format('Na renovação do contrato de %s (a partir de %s), %s horário(s) já estão ocupados por outras reservas e não puderam ser pré-reservados. Confira a agenda antes do vencimento.',
             v_name, to_char(v_new_start, 'DD/MM/YYYY'), v_skipped),
      jsonb_build_object('kind', 'pre_reserva', 'contract_id', c.id, 'skipped', v_skipped),
      format('prebook-skipped:%s:%s', c.id, c.end_date)
    );
  END IF;

  RETURN jsonb_build_object('removed', v_removed, 'created', v_created, 'skipped', v_skipped,
                            'window_start', v_new_start, 'window_end', v_new_end);
END;
$function$;

-- Todos os contratos: autocorreção diária e carga inicial.
CREATE OR REPLACE FUNCTION public.sync_all_prebookings()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  c record;
  v jsonb;
  v_contracts integer := 0;
  v_created integer := 0;
  v_removed integer := 0;
  v_skipped integer := 0;
  v_orphans integer := 0;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.has_role(auth.uid(), 'gestor'::app_role) THEN
    RAISE EXCEPTION 'Apenas gestores podem sincronizar pré-reservas.' USING ERRCODE = '42501';
  END IF;

  -- Pré-reservas sem contrato, ou de contrato que não está mais ativo.
  DELETE FROM public.bookings b
   WHERE b.status = 'pre_reserva'
     AND (b.contract_id IS NULL
          OR NOT EXISTS (SELECT 1 FROM public.contracts ct WHERE ct.id = b.contract_id AND ct.status = 'ativo'));
  GET DIAGNOSTICS v_orphans = ROW_COUNT;

  FOR c IN SELECT id FROM public.contracts WHERE status = 'ativo' ORDER BY end_date NULLS LAST LOOP
    v := public.sync_contract_prebookings(c.id);
    v_contracts := v_contracts + 1;
    v_created := v_created + COALESCE((v->>'created')::integer, 0);
    v_removed := v_removed + COALESCE((v->>'removed')::integer, 0);
    v_skipped := v_skipped + COALESCE((v->>'skipped')::integer, 0);
  END LOOP;

  RETURN jsonb_build_object('contracts', v_contracts, 'created', v_created,
                            'removed', v_removed + v_orphans, 'skipped', v_skipped);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.convert_contract_prebookings(uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.convert_contract_prebookings(uuid, date, date) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.generate_contract_bookings(uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.generate_contract_bookings(uuid, date, date) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.sync_contract_prebookings(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_contract_prebookings(uuid) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.sync_all_prebookings() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_all_prebookings() TO authenticated;

-- ============================================================
-- 4. "Não renovar" / "Desfazer": sincronizam as pré-reservas do contrato
-- ============================================================
CREATE OR REPLACE FUNCTION public.flag_non_renewal(_contract_id uuid, _reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  c record;
BEGIN
  IF NOT public.has_role(auth.uid(), 'gestor'::app_role) THEN
    RAISE EXCEPTION 'Apenas gestores podem sinalizar não renovação.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = _contract_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contrato não encontrado.';
  END IF;
  IF c.status <> 'ativo' THEN
    RAISE EXCEPTION 'Só contratos ativos podem ser marcados para não renovar.';
  END IF;
  IF c.end_date IS NULL THEN
    RAISE EXCEPTION 'Contrato sem data fim não tem renovação.';
  END IF;

  UPDATE public.contracts
     SET renewal_decision = 'nao_renovar',
         non_renewal_at = now(),
         non_renewal_by = auth.uid(),
         non_renewal_reason = NULLIF(btrim(COALESCE(_reason, '')), '')
   WHERE id = _contract_id;

  -- sem renovação, as pré-reservas do período seguinte deixam de valer
  PERFORM public.sync_contract_prebookings(_contract_id);

  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  VALUES (auth.uid(), 'contract.non_renewal_flag', 'contract', _contract_id,
          jsonb_build_object('end_date', c.end_date, 'reason', NULLIF(btrim(COALESCE(_reason, '')), '')));

  RETURN jsonb_build_object('end_date', c.end_date);
END;
$function$;

CREATE OR REPLACE FUNCTION public.undo_non_renewal(_contract_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  c record;
BEGIN
  IF NOT public.has_role(auth.uid(), 'gestor'::app_role) THEN
    RAISE EXCEPTION 'Apenas gestores podem desfazer a não renovação.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = _contract_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contrato não encontrado.';
  END IF;
  IF c.status <> 'ativo' OR c.renewal_decision <> 'nao_renovar' THEN
    RAISE EXCEPTION 'Este contrato não está marcado para não renovar.';
  END IF;

  UPDATE public.contracts
     SET renewal_decision = 'pendente',
         non_renewal_at = NULL,
         non_renewal_by = NULL,
         non_renewal_reason = NULL
   WHERE id = _contract_id;

  -- volta a renovar: as pré-reservas do período seguinte voltam
  PERFORM public.sync_contract_prebookings(_contract_id);

  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  VALUES (auth.uid(), 'contract.non_renewal_undo', 'contract', _contract_id,
          jsonb_build_object('end_date', c.end_date));

  RETURN jsonb_build_object('end_date', c.end_date);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.flag_non_renewal(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.flag_non_renewal(uuid, text) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.undo_non_renewal(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.undo_non_renewal(uuid) TO authenticated;

-- ============================================================
-- 5. Job diário: renova, gera a agenda e sincroniza as pré-reservas
-- ============================================================
CREATE OR REPLACE FUNCTION public.process_contract_renewals()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_live_from date;
  c record;
  v_term_start date;
  v_new_start date;
  v_new_end date;
  v_days integer;
  v_bucket integer;
  v_renewed integer := 0;
  v_closed integer := 0;
  v_alerts integer := 0;
  v_skipped integer := 0;
  v_adjusted integer := 0;
  v_prebook jsonb;
  ad record;
BEGIN
  -- Chamado pelo agendador (sem usuário) ou por um gestor logado (rede de segurança).
  IF auth.uid() IS NOT NULL AND NOT public.has_role(auth.uid(), 'gestor'::app_role) THEN
    RAISE EXCEPTION 'Apenas gestores podem processar renovações.' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.contract_job', 'on', true);

  SELECT (value #>> '{}')::date INTO v_live_from
    FROM public.settings WHERE key = 'contract_renewal_live_from';
  v_live_from := COALESCE(v_live_from, v_today);

  -- Reajustes programados cuja vigência chegou: o valor do contrato troca ANTES da
  -- renovação, para que os recebíveis do novo período já saiam com o valor novo.
  FOR ad IN
    SELECT a.id, a.contract_id, a.new_value, a.addendum_number, a.effective_month
      FROM public.contract_addenda a
      JOIN public.contracts ct ON ct.id = a.contract_id
     WHERE a.status <> 'cancelado'
       AND NOT a.applied_to_contract
       AND ct.status = 'ativo'
       AND a.effective_month <= date_trunc('month', v_today)::date
     ORDER BY a.effective_month, a.addendum_number
       FOR UPDATE OF a
  LOOP
    UPDATE public.contracts SET monthly_value = ad.new_value WHERE id = ad.contract_id;
    UPDATE public.contract_addenda SET applied_to_contract = true WHERE id = ad.id;

    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
    VALUES (NULL, 'contract.addendum_applied', 'contract', ad.contract_id,
            jsonb_build_object('addendum_id', ad.id, 'addendum_number', ad.addendum_number,
                               'new_value', ad.new_value, 'effective_month', ad.effective_month));
    v_adjusted := v_adjusted + 1;
  END LOOP;

  FOR c IN
    SELECT ct.*, COALESCE(p.full_name, 'Profissional') AS prof_name
      FROM public.contracts ct
      LEFT JOIN public.professionals p ON p.id = ct.professional_id
     WHERE ct.status = 'ativo'
       AND ct.end_date IS NOT NULL
     ORDER BY ct.end_date
       FOR UPDATE OF ct
  LOOP
    IF c.end_date < v_today THEN
      IF c.renewal_decision = 'nao_renovar' THEN
        -- Vencido e marcado para não renovar: encerra.
        UPDATE public.contracts SET status = 'encerrado' WHERE id = c.id;
        PERFORM public.sync_contract_prebookings(c.id);

        INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
        VALUES (NULL, 'contract.closed_on_expiry', 'contract', c.id,
                jsonb_build_object('end_date', c.end_date, 'reason', c.non_renewal_reason));

        v_alerts := v_alerts + public._notify_gestores(
          'Contrato encerrado no vencimento',
          format('O contrato de %s terminou em %s e foi encerrado, conforme sua decisão de não renovar.',
                 c.prof_name, to_char(c.end_date, 'DD/MM/YYYY')),
          jsonb_build_object('kind', 'renovacao', 'contract_id', c.id),
          format('contract-closed:%s:%s', c.id, c.end_date)
        );
        v_closed := v_closed + 1;

      ELSIF c.end_date >= v_live_from THEN
        -- Vencido sem decisão: renova pelo mesmo prazo e valor.
        v_term_start := GREATEST(
          c.start_date,
          COALESCE((SELECT max(r.new_start_date) FROM public.contract_renewals r
                     WHERE r.contract_id = c.id), c.start_date)
        );
        v_new_start := c.end_date + 1;
        v_new_end := ((v_new_start + age(v_new_start::timestamp, v_term_start::timestamp))::date) - 1;

        IF v_new_end <= c.end_date THEN
          -- Datas inconsistentes: não renova, só avisa.
          v_skipped := v_skipped + 1;
          v_alerts := v_alerts + public._notify_gestores(
            'Renovação automática não realizada',
            format('Não foi possível renovar o contrato de %s (vencido em %s): confira as datas do contrato.',
                   c.prof_name, to_char(c.end_date, 'DD/MM/YYYY')),
            jsonb_build_object('kind', 'renovacao', 'contract_id', c.id),
            format('contract-renew-skipped:%s:%s', c.id, c.end_date)
          );
          CONTINUE;
        END IF;

        INSERT INTO public.contract_renewals
          (contract_id, previous_end_date, new_start_date, new_end_date, monthly_value, source)
        VALUES (c.id, c.end_date, v_new_start, v_new_end, c.monthly_value, 'automatica');

        UPDATE public.contracts
           SET end_date = v_new_end,
               renewal_count = renewal_count + 1,
               last_renewed_at = now(),
               agenda_pending = false,
               renewal_decision = 'pendente',
               non_renewal_at = NULL,
               non_renewal_by = NULL,
               non_renewal_reason = NULL
         WHERE id = c.id;

        -- Garante os recebíveis do novo período (idempotente: só cria os que faltam).
        PERFORM public.generate_contract_receivables(c.id);

        -- Agenda do novo período: as pré-reservas viram reservas e os horários que
        -- faltarem são gerados (choques entram em Conflitos).
        PERFORM public.generate_contract_bookings(c.id, v_new_start, v_new_end);
        -- Pré-reservas do período seguinte.
        PERFORM public.sync_contract_prebookings(c.id);

        INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
        VALUES (NULL, 'contract.renewal_auto', 'contract', c.id,
                jsonb_build_object(
                  'previous_end_date', c.end_date,
                  'new_start_date', v_new_start,
                  'new_end_date', v_new_end,
                  'monthly_value', c.monthly_value
                ));

        v_alerts := v_alerts + public._notify_gestores(
          'Contrato renovado automaticamente',
          format('O contrato de %s foi renovado até %s. A agenda do novo período foi gerada; confira Conflitos, se houver choque de horário.',
                 c.prof_name, to_char(v_new_end, 'DD/MM/YYYY')),
          jsonb_build_object('kind', 'renovacao', 'contract_id', c.id),
          format('contract-renewed:%s:%s', c.id, v_new_end)
        );
        v_renewed := v_renewed + 1;

      ELSE
        -- Venceu antes da vigência da regra e continua ativo: só alerta de atraso.
        v_alerts := v_alerts + public._notify_gestores(
          'Contrato vencido ainda ativo',
          format('O contrato de %s venceu em %s e continua ativo. Decida se encerra ou renova (edite as datas do contrato).',
                 c.prof_name, to_char(c.end_date, 'DD/MM/YYYY')),
          jsonb_build_object('kind', 'renovacao', 'contract_id', c.id),
          format('contract-overdue:%s:%s', c.id, c.end_date)
        );
      END IF;

    ELSIF c.renewal_decision = 'pendente' THEN
      v_days := c.end_date - v_today;
      IF v_days <= 30 THEN
        v_bucket := CASE WHEN v_days <= 7 THEN 7 WHEN v_days <= 15 THEN 15 ELSE 30 END;
        v_alerts := v_alerts + public._notify_gestores(
          'Contrato próximo do vencimento',
          format('O contrato de %s vence em %s (%s). Sem decisão, será renovado automaticamente. Para encerrar, use "Não renovar" em Contratos.',
                 c.prof_name, to_char(c.end_date, 'DD/MM/YYYY'),
                 CASE WHEN v_days = 0 THEN 'hoje'
                      WHEN v_days = 1 THEN 'amanhã'
                      ELSE v_days || ' dias' END),
          jsonb_build_object('kind', 'renovacao', 'contract_id', c.id, 'days_left', v_days),
          format('contract-expiring:%s:%s:%s', c.id, c.end_date, v_bucket)
        );
      END IF;
    END IF;
  END LOOP;

  -- Mantém as pré-reservas de todos os contratos em dia (autocorreção diária).
  v_prebook := public.sync_all_prebookings();

  RETURN jsonb_build_object(
    'renewed', v_renewed,
    'closed', v_closed,
    'notifications', v_alerts,
    'skipped', v_skipped,
    'addenda_applied', v_adjusted,
    'prebookings', v_prebook
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.process_contract_renewals() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_contract_renewals() TO authenticated;
