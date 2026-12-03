-- Aditivos contratuais (Fase 2a: reajuste de mensalidade) — funções
--
-- Pré-requisito: migration 20261203120000_contract_addenda.sql (tabela e RLS).
--
-- create_contract_addendum: grava o aditivo, atualiza os recebíveis ainda sem
--   pagamento a partir do mês de vigência e, se a vigência já chegou, troca o
--   valor do contrato. Tudo na mesma transação.
-- cancel_contract_addendum: desfaz um reajuste ainda programado.
-- process_contract_renewals: passa a aplicar os reajustes programados cuja
--   vigência chegou, antes de renovar contratos.

-- ============================================================
-- 1. Criar aditivo de reajuste
-- ============================================================
CREATE OR REPLACE FUNCTION public.create_contract_addendum(
  _contract_id uuid,
  _effective_month date,
  _new_value numeric,
  _notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  c record;
  r record;
  v_today date := public.clinic_today();
  v_month date;
  v_prev numeric;
  v_new numeric;
  v_pct numeric;
  v_number integer;
  v_id uuid;
  v_updated integer := 0;
  v_partial integer := 0;
  v_received integer := 0;
  v_applied boolean := false;
BEGIN
  PERFORM public.require_gestor();

  IF _new_value IS NULL OR _new_value <= 0 THEN
    RAISE EXCEPTION 'Informe um novo valor mensal maior que zero.';
  END IF;
  v_new := round(_new_value, 2);

  SELECT * INTO c FROM public.contracts WHERE id = _contract_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contrato não encontrado.';
  END IF;
  IF c.status <> 'ativo' THEN
    RAISE EXCEPTION 'Só contratos ativos podem receber aditivo.';
  END IF;

  v_month := date_trunc('month', _effective_month)::date;
  IF v_month < date_trunc('month', v_today)::date THEN
    RAISE EXCEPTION 'A vigência do reajuste não pode ser anterior ao mês atual.';
  END IF;
  -- Dentro do contrato, ou no primeiro mês da renovação (reajuste programado).
  IF c.end_date IS NOT NULL AND v_month > date_trunc('month', c.end_date + 1)::date THEN
    RAISE EXCEPTION 'A vigência deve estar dentro do contrato ou no primeiro mês da renovação.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.contract_addenda
     WHERE contract_id = _contract_id AND status <> 'cancelado' AND NOT applied_to_contract
  ) THEN
    RAISE EXCEPTION 'Já existe um reajuste programado para este contrato. Cancele-o antes de criar outro.';
  END IF;

  v_prev := c.monthly_value;
  IF v_new = round(v_prev, 2) THEN
    RAISE EXCEPTION 'O novo valor é igual ao valor atual do contrato.';
  END IF;
  v_pct := CASE WHEN v_prev > 0 THEN round((v_new / v_prev - 1) * 100, 4) ELSE NULL END;

  SELECT COALESCE(max(addendum_number), 0) + 1 INTO v_number
    FROM public.contract_addenda WHERE contract_id = _contract_id;

  INSERT INTO public.contract_addenda (
    contract_id, addendum_number, kind, effective_month,
    previous_value, new_value, percent, notes, created_by
  )
  VALUES (
    _contract_id, v_number, 'reajuste', v_month,
    v_prev, v_new, v_pct, NULLIF(btrim(COALESCE(_notes, '')), ''), auth.uid()
  )
  RETURNING id INTO v_id;

  -- Recebíveis do contrato a partir do mês de vigência: só os sem nenhum pagamento
  -- recebem o valor novo. Parciais e já recebidos não são alterados.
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

  -- Se a vigência já chegou, o valor do contrato troca agora; senão o job diário troca.
  IF v_month <= date_trunc('month', v_today)::date THEN
    UPDATE public.contracts SET monthly_value = v_new WHERE id = _contract_id;
    UPDATE public.contract_addenda SET applied_to_contract = true WHERE id = v_id;
    v_applied := true;
  END IF;

  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  VALUES (auth.uid(), 'contract.addendum_create', 'contract', _contract_id,
          jsonb_build_object(
            'addendum_id', v_id, 'addendum_number', v_number,
            'effective_month', v_month, 'previous_value', v_prev, 'new_value', v_new,
            'percent', v_pct, 'receivables_updated', v_updated,
            'receivables_partial_kept', v_partial, 'receivables_received_kept', v_received,
            'applied_now', v_applied
          ));

  RETURN jsonb_build_object(
    'addendum_id', v_id,
    'addendum_number', v_number,
    'effective_month', v_month,
    'previous_value', v_prev,
    'new_value', v_new,
    'percent', v_pct,
    'receivables_updated', v_updated,
    'receivables_partial_kept', v_partial,
    'receivables_received_kept', v_received,
    'applied_now', v_applied
  );
END;
$function$;

-- ============================================================
-- 2. Cancelar um reajuste ainda programado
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

REVOKE EXECUTE ON FUNCTION public.create_contract_addendum(uuid, date, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_contract_addendum(uuid, date, numeric, text) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.cancel_contract_addendum(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_contract_addendum(uuid, text) TO authenticated;

-- ============================================================
-- 3. Job diário: aplica reajustes programados antes de renovar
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
               agenda_pending = true,
               renewal_decision = 'pendente',
               non_renewal_at = NULL,
               non_renewal_by = NULL,
               non_renewal_reason = NULL
         WHERE id = c.id;

        -- Garante os recebíveis do novo período (idempotente: só cria os que faltam).
        PERFORM public.generate_contract_receivables(c.id);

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
          format('O contrato de %s foi renovado até %s. Gere a agenda do novo período em Contratos.',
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

  RETURN jsonb_build_object(
    'renewed', v_renewed,
    'closed', v_closed,
    'notifications', v_alerts,
    'skipped', v_skipped,
    'addenda_applied', v_adjusted
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.process_contract_renewals() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_contract_renewals() TO authenticated;
