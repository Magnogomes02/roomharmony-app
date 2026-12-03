-- Renovação automática de contratos (Fase 1)
--
-- Regra: contrato ativo com data fim é renovado automaticamente no vencimento,
-- pelo mesmo prazo e valor, a menos que o gestor tenha sinalizado "não renovar".
-- O gestor é alertado aos 30, 15 e 7 dias antes do vencimento.
--
-- Tudo aqui é aditivo: nenhuma coluna ou regra existente é alterada, exceto a
-- função enforce_contract_professional_sign_scope (ver seção 3).
--
-- A função process_contract_renewals() é idempotente: pode rodar várias vezes
-- ao dia (agendador + abertura do app) sem duplicar renovações ou avisos.

-- ============================================================
-- 1. Colunas em contracts
-- ============================================================
ALTER TABLE public.contracts
  ADD COLUMN IF NOT EXISTS renewal_decision text NOT NULL DEFAULT 'pendente'
    CHECK (renewal_decision IN ('pendente', 'nao_renovar')),
  ADD COLUMN IF NOT EXISTS non_renewal_at timestamptz,
  ADD COLUMN IF NOT EXISTS non_renewal_by uuid REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS non_renewal_reason text,
  ADD COLUMN IF NOT EXISTS renewal_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_renewed_at timestamptz,
  -- true quando o contrato foi renovado e a agenda do novo período ainda não foi gerada
  ADD COLUMN IF NOT EXISTS agenda_pending boolean NOT NULL DEFAULT false;

-- ============================================================
-- 2. Histórico de renovações
-- ============================================================
CREATE TABLE IF NOT EXISTS public.contract_renewals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  previous_end_date date NOT NULL,
  new_start_date date NOT NULL,
  new_end_date date NOT NULL,
  monthly_value numeric(10,2) NOT NULL,
  source text NOT NULL DEFAULT 'automatica' CHECK (source IN ('automatica', 'manual')),
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_contract_renewals_contract
  ON public.contract_renewals (contract_id, created_at DESC);

ALTER TABLE public.contract_renewals ENABLE ROW LEVEL SECURITY;

-- DROP antes do CREATE: permite reexecutar a migration sem erro (ex.: colada no SQL editor).
DROP POLICY IF EXISTS "renewals gestor read" ON public.contract_renewals;
DROP POLICY IF EXISTS "renewals visualizador read" ON public.contract_renewals;

CREATE POLICY "renewals gestor read" ON public.contract_renewals
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'gestor'::app_role));

CREATE POLICY "renewals visualizador read" ON public.contract_renewals
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'visualizador'::app_role));

-- Data a partir da qual a renovação automática passa a valer. Contratos que já
-- venceram antes dela e continuam "ativos" só geram alerta de atraso: nunca são
-- renovados retroativamente (decisão do gestor).
INSERT INTO public.settings (key, value)
VALUES (
  'contract_renewal_live_from',
  to_jsonb(((now() AT TIME ZONE 'America/Sao_Paulo')::date)::text)
)
ON CONFLICT (key) DO NOTHING;

-- ============================================================
-- 3. Trava de escopo de contrato: permitir o job do sistema
-- ============================================================
-- O agendador (pg_cron) roda sem usuário (auth.uid() nulo). Sem este desvio a
-- trava abaixo rejeitaria a alteração de end_date/status. O desvio só vale
-- quando NÃO há usuário autenticado e a transação marcou o job do sistema;
-- requisições de profissionais sempre têm auth.uid() e continuam bloqueadas.
CREATE OR REPLACE FUNCTION public.enforce_contract_professional_sign_scope()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL AND current_setting('app.contract_job', true) = 'on' THEN
    RETURN NEW;
  END IF;

  -- Gestores may update anything
  IF public.has_role(auth.uid(), 'gestor'::app_role) THEN
    RETURN NEW;
  END IF;

  -- Non-gestores (e.g. professionals signing their own contract) may
  -- only modify signature-related columns. Any change to other columns
  -- is rejected to prevent privilege escalation.
  IF NEW.professional_id IS DISTINCT FROM OLD.professional_id
     OR NEW.room_id IS DISTINCT FROM OLD.room_id
     OR NEW.start_date IS DISTINCT FROM OLD.start_date
     OR NEW.end_date IS DISTINCT FROM OLD.end_date
     OR NEW.monthly_value IS DISTINCT FROM OLD.monthly_value
     OR NEW.due_day IS DISTINCT FROM OLD.due_day
     OR NEW.status IS DISTINCT FROM OLD.status
     OR NEW.template_id IS DISTINCT FROM OLD.template_id
     OR NEW.locador_name IS DISTINCT FROM OLD.locador_name
     OR NEW.extra_clauses IS DISTINCT FROM OLD.extra_clauses
     OR NEW.notes IS DISTINCT FROM OLD.notes
     OR NEW.renewal_decision IS DISTINCT FROM OLD.renewal_decision
     OR NEW.renewal_count IS DISTINCT FROM OLD.renewal_count
     OR NEW.agenda_pending IS DISTINCT FROM OLD.agenda_pending
  THEN
    RAISE EXCEPTION 'Apenas gestores podem alterar dados contratuais. Profissionais só podem assinar.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

-- ============================================================
-- 4. Aviso interno a todos os gestores (sem duplicar)
-- ============================================================
CREATE OR REPLACE FUNCTION public._notify_gestores(
  _subject text,
  _message text,
  _metadata jsonb,
  _dedupe_key text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  n integer;
BEGIN
  INSERT INTO public.notification_queue (channel, recipient, subject, message, metadata, status)
  SELECT 'sistema', pr.email, _subject, _message,
         _metadata || jsonb_build_object('dedupe_key', _dedupe_key), 'pendente'
    FROM public.user_roles ur
    JOIN public.profiles pr ON pr.id = ur.user_id
   WHERE ur.role = 'gestor'::app_role
     AND pr.email IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.notification_queue q
        WHERE q.channel = 'sistema'
          AND q.recipient = pr.email
          AND q.metadata->>'dedupe_key' = _dedupe_key
     );
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

REVOKE EXECUTE ON FUNCTION public._notify_gestores(text, text, jsonb, text) FROM PUBLIC, anon, authenticated;

-- ============================================================
-- 5. Processamento diário: alertas, renovação e encerramento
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
BEGIN
  -- Chamado pelo agendador (sem usuário) ou por um gestor logado (rede de segurança).
  IF auth.uid() IS NOT NULL AND NOT public.has_role(auth.uid(), 'gestor'::app_role) THEN
    RAISE EXCEPTION 'Apenas gestores podem processar renovações.' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.contract_job', 'on', true);

  SELECT (value #>> '{}')::date INTO v_live_from
    FROM public.settings WHERE key = 'contract_renewal_live_from';
  v_live_from := COALESCE(v_live_from, v_today);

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
    'skipped', v_skipped
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.process_contract_renewals() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_contract_renewals() TO authenticated;

-- ============================================================
-- 6. Sinalizar / desfazer "não renovar" (somente gestor)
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
-- 7. Agendamento diário (somente se pg_cron já estiver instalado)
-- ============================================================
-- 06:00 UTC = 03:00 em Brasília. Se pg_cron não existir, nada é agendado e o
-- app chama process_contract_renewals() quando um gestor o abre.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule(
      'process-contract-renewals',
      '0 6 * * *',
      'SELECT public.process_contract_renewals()'
    );
  ELSE
    RAISE NOTICE 'pg_cron não instalado: renovação automática depende da chamada ao abrir o app até o agendamento ser criado.';
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'Não foi possível agendar process_contract_renewals: %', SQLERRM;
END;
$$;
