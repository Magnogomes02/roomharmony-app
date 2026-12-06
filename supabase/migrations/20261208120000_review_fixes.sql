-- Correções da revisão das fases de aditivos e assinatura
--
-- Pré-requisitos: 20261204120100 (aditivos de horários) e 20261205120000 (assinatura).
--
-- 1. Cancelar um contrato ou um aditivo cancela os links de assinatura pendentes.
-- 2. signature_open recusa o link de documento cancelado (signature_complete passa
--    por ela, então um aditivo cancelado não volta a "assinado").
-- 3. Um aditivo de horários não muda o valor enquanto houver reajuste programado.
--
-- Reexecutável (CREATE OR REPLACE / DROP TRIGGER IF EXISTS).

-- ============================================================
-- 1. Cancelamento derruba os links pendentes
-- ============================================================
CREATE OR REPLACE FUNCTION public._cancel_pending_signature_requests()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'contracts' THEN
    UPDATE public.signature_requests
       SET status = 'cancelado', cancelled_at = now(), cancelled_by = auth.uid()
     WHERE contract_id = NEW.id AND status = 'pendente';
  ELSE
    UPDATE public.signature_requests
       SET status = 'cancelado', cancelled_at = now(), cancelled_by = auth.uid()
     WHERE addendum_id = NEW.id AND status = 'pendente';
  END IF;
  RETURN NULL;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public._cancel_pending_signature_requests() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_contract_cancel_signatures ON public.contracts;
CREATE TRIGGER trg_contract_cancel_signatures
  AFTER UPDATE OF status ON public.contracts
  FOR EACH ROW
  WHEN (NEW.status = 'cancelado' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public._cancel_pending_signature_requests();

DROP TRIGGER IF EXISTS trg_addendum_cancel_signatures ON public.contract_addenda;
CREATE TRIGGER trg_addendum_cancel_signatures
  AFTER UPDATE OF status ON public.contract_addenda
  FOR EACH ROW
  WHEN (NEW.status = 'cancelado' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public._cancel_pending_signature_requests();

-- ============================================================
-- 2. Abrir o link: recusa documento cancelado
-- ============================================================
CREATE OR REPLACE FUNCTION public.signature_open(
  _token text,
  _cpf text,
  _ip text DEFAULT NULL,
  _user_agent text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  r record;
  p record;
  v_hash text;
  v_cpf text;
  v_real text;
  v_left integer;
BEGIN
  IF _token IS NULL OR length(_token) < 32 OR length(_token) > 128 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  v_hash := encode(sha256(convert_to(_token, 'UTF8')), 'hex');

  SELECT * INTO r FROM public.signature_requests WHERE token_hash = v_hash FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  IF r.status = 'cancelado' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cancelled');
  END IF;
  IF r.status = 'assinado' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'already_signed', 'signed_at', r.signed_at);
  END IF;
  IF EXISTS (SELECT 1 FROM public.contracts WHERE id = r.contract_id AND status = 'cancelado')
     OR EXISTS (SELECT 1 FROM public.contract_addenda WHERE id = r.addendum_id AND status = 'cancelado') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'cancelled');
  END IF;
  IF r.expires_at < now() THEN
    RETURN jsonb_build_object('ok', false, 'code', 'expired');
  END IF;
  IF r.locked_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'locked');
  END IF;

  SELECT * INTO p FROM public.professionals WHERE id = r.professional_id;
  v_real := regexp_replace(COALESCE(p.cpf, ''), '\D', '', 'g');
  v_cpf := regexp_replace(COALESCE(_cpf, ''), '\D', '', 'g');
  IF length(v_real) <> 11 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'no_cpf');
  END IF;

  IF v_cpf <> v_real THEN
    UPDATE public.signature_requests
       SET cpf_attempts = cpf_attempts + 1,
           locked_at = CASE WHEN cpf_attempts + 1 >= 5 THEN now() ELSE NULL END
     WHERE id = r.id
    RETURNING 5 - cpf_attempts INTO v_left;
    RETURN jsonb_build_object('ok', false, 'code', CASE WHEN v_left <= 0 THEN 'locked' ELSE 'cpf_mismatch' END,
                              'attempts_left', GREATEST(v_left, 0));
  END IF;

  UPDATE public.signature_requests
     SET first_viewed_at = COALESCE(first_viewed_at, now())
   WHERE id = r.id;

  RETURN jsonb_build_object(
    'ok', true,
    'request_id', r.id,
    'document_type', r.document_type,
    'professional_id', r.professional_id,
    'contract_id', r.contract_id,
    'addendum_id', r.addendum_id,
    'signer_name', p.full_name,
    'expires_at', r.expires_at,
    'snapshot', r.snapshot
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.signature_open(text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.signature_open(text, text, text, text) TO service_role;

-- Links que já ficaram pendentes em documentos cancelados.
UPDATE public.signature_requests s
   SET status = 'cancelado', cancelled_at = now()
 WHERE s.status = 'pendente'
   AND (EXISTS (SELECT 1 FROM public.contracts c WHERE c.id = s.contract_id AND c.status = 'cancelado')
        OR EXISTS (SELECT 1 FROM public.contract_addenda a WHERE a.id = s.addendum_id AND a.status = 'cancelado'));

-- ============================================================
-- 3. Valor novo não passa por cima de um reajuste programado
-- ============================================================
CREATE OR REPLACE FUNCTION public._guard_addendum_value_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.contract_addenda
     WHERE contract_id = NEW.contract_id AND status <> 'cancelado' AND NOT applied_to_contract
  ) THEN
    RAISE EXCEPTION 'Há um reajuste programado para este contrato. Cancele-o antes de informar outro valor.';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public._guard_addendum_value_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_addendum_guard_value ON public.contract_addenda;
CREATE TRIGGER trg_addendum_guard_value
  BEFORE INSERT ON public.contract_addenda
  FOR EACH ROW
  WHEN (NEW.kind = 'turnos_salas' AND round(NEW.new_value, 2) <> round(NEW.previous_value, 2))
  EXECUTE FUNCTION public._guard_addendum_value_change();
