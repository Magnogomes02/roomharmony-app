-- Assinatura pelo celular (Fase 3a) — pedidos de assinatura
--
-- Fluxo: o gestor cria um pedido (link único) para um contrato ou aditivo. O
-- profissional abre o link no celular, confirma o CPF, lê o documento e assina
-- com o dedo. Quem fala com o banco na página pública é SEMPRE uma função de
-- servidor com a chave de serviço; o público nunca recebe acesso às tabelas.
--
-- Segurança:
--  - o token tem 64 caracteres aleatórios e só o HASH (sha256) fica no banco;
--  - o link vale por alguns dias e só pode ser usado uma vez;
--  - o CPF é conferido no servidor, com no máximo 5 tentativas (depois, bloqueio);
--  - as funções públicas só podem ser executadas pela chave de serviço.
--
-- Tudo aditivo e reexecutável.

-- ============================================================
-- 1. Tabela
-- ============================================================
CREATE TABLE IF NOT EXISTS public.signature_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_type text NOT NULL CHECK (document_type IN ('contrato', 'aditivo')),
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  addendum_id uuid REFERENCES public.contract_addenda(id) ON DELETE CASCADE,
  professional_id uuid NOT NULL REFERENCES public.professionals(id) ON DELETE RESTRICT,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente', 'assinado', 'cancelado')),
  cpf_attempts integer NOT NULL DEFAULT 0,
  locked_at timestamptz,
  -- o documento exatamente como será mostrado e assinado (montado no navegador do gestor)
  snapshot jsonb NOT NULL,
  snapshot_hash text NOT NULL,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  first_viewed_at timestamptz,
  signed_at timestamptz,
  signer_name text,
  signer_cpf_masked text,
  signer_ip text,
  signer_user_agent text,
  -- sha256 do PDF final assinado
  signature_hash text,
  signed_attachment_id uuid REFERENCES public.contract_attachments(id) ON DELETE SET NULL,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES auth.users(id),
  CHECK (document_type <> 'aditivo' OR addendum_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_signature_requests_contract
  ON public.signature_requests (contract_id, created_at DESC);

-- No máximo um pedido pendente por documento.
CREATE UNIQUE INDEX IF NOT EXISTS uq_signature_requests_one_pending
  ON public.signature_requests (contract_id, COALESCE(addendum_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE status = 'pendente';

ALTER TABLE public.signature_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "signature gestor read" ON public.signature_requests;
CREATE POLICY "signature gestor read" ON public.signature_requests
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'gestor'::app_role));

-- Sem políticas de escrita: tudo passa pelas funções abaixo.

-- O PDF assinado entra como anexo do tipo "assinado".
ALTER TABLE public.contract_attachments DROP CONSTRAINT IF EXISTS contract_attachments_kind_check;
ALTER TABLE public.contract_attachments
  ADD CONSTRAINT contract_attachments_kind_check CHECK (kind IN ('documento', 'aditivo', 'assinado'));

-- ============================================================
-- 2. Gestor: criar e cancelar pedido
-- ============================================================
CREATE OR REPLACE FUNCTION public.create_signature_request(
  _contract_id uuid,
  _addendum_id uuid,
  _snapshot jsonb,
  _days integer DEFAULT 7
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  c record;
  p record;
  ad record;
  v_type text;
  v_token text;
  v_id uuid;
  v_expires timestamptz;
  v_digits text;
BEGIN
  PERFORM public.require_gestor();

  IF _snapshot IS NULL OR jsonb_typeof(_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'Documento inválido para assinatura.';
  END IF;
  IF _days IS NULL OR _days < 1 OR _days > 30 THEN
    RAISE EXCEPTION 'A validade do link deve ficar entre 1 e 30 dias.';
  END IF;

  SELECT * INTO c FROM public.contracts WHERE id = _contract_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contrato não encontrado.';
  END IF;
  IF c.status NOT IN ('ativo', 'rascunho') THEN
    RAISE EXCEPTION 'Só contratos ativos ou em rascunho podem ser enviados para assinatura.';
  END IF;

  IF _addendum_id IS NOT NULL THEN
    SELECT * INTO ad FROM public.contract_addenda WHERE id = _addendum_id;
    IF NOT FOUND OR ad.contract_id <> _contract_id THEN
      RAISE EXCEPTION 'Aditivo não encontrado neste contrato.';
    END IF;
    IF ad.status = 'cancelado' THEN
      RAISE EXCEPTION 'Este aditivo está cancelado.';
    END IF;
    IF ad.status = 'assinado' THEN
      RAISE EXCEPTION 'Este aditivo já foi assinado.';
    END IF;
    v_type := 'aditivo';
  ELSE
    v_type := 'contrato';
  END IF;

  -- Um documento já assinado pelo link não gera novo pedido.
  IF EXISTS (
    SELECT 1 FROM public.signature_requests
     WHERE contract_id = _contract_id
       AND COALESCE(addendum_id, '00000000-0000-0000-0000-000000000000'::uuid)
           = COALESCE(_addendum_id, '00000000-0000-0000-0000-000000000000'::uuid)
       AND status = 'assinado'
  ) THEN
    RAISE EXCEPTION 'Este documento já foi assinado pelo link.';
  END IF;

  SELECT * INTO p FROM public.professionals WHERE id = c.professional_id;
  v_digits := regexp_replace(COALESCE(p.cpf, ''), '\D', '', 'g');
  IF length(v_digits) <> 11 THEN
    RAISE EXCEPTION 'O CPF do profissional não está cadastrado (ou está incompleto). Corrija em Profissionais antes de enviar.';
  END IF;

  -- Cancela o link anterior ainda pendente do mesmo documento.
  UPDATE public.signature_requests
     SET status = 'cancelado', cancelled_at = now(), cancelled_by = auth.uid()
   WHERE contract_id = _contract_id
     AND COALESCE(addendum_id, '00000000-0000-0000-0000-000000000000'::uuid)
         = COALESCE(_addendum_id, '00000000-0000-0000-0000-000000000000'::uuid)
     AND status = 'pendente';

  -- 64 caracteres hexadecimais aleatórios (2 UUID v4 sem hífen).
  v_token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  v_expires := now() + make_interval(days => _days);

  INSERT INTO public.signature_requests (
    document_type, contract_id, addendum_id, professional_id,
    token_hash, expires_at, snapshot, snapshot_hash, created_by
  )
  VALUES (
    v_type, _contract_id, _addendum_id, c.professional_id,
    encode(sha256(convert_to(v_token, 'UTF8')), 'hex'),
    v_expires, _snapshot,
    encode(sha256(convert_to(_snapshot::text, 'UTF8')), 'hex'),
    auth.uid()
  )
  RETURNING id INTO v_id;

  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  VALUES (auth.uid(), 'contract.signature_request_create', 'contract', _contract_id,
          jsonb_build_object('request_id', v_id, 'document_type', v_type,
                             'addendum_id', _addendum_id, 'expires_at', v_expires));

  -- O token em texto só existe nesta resposta: não dá para recuperá-lo depois.
  RETURN jsonb_build_object('request_id', v_id, 'token', v_token, 'expires_at', v_expires);
END;
$function$;

CREATE OR REPLACE FUNCTION public.cancel_signature_request(_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  r record;
BEGIN
  PERFORM public.require_gestor();

  SELECT * INTO r FROM public.signature_requests WHERE id = _request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido de assinatura não encontrado.';
  END IF;
  IF r.status <> 'pendente' THEN
    RAISE EXCEPTION 'Só pedidos pendentes podem ser cancelados.';
  END IF;

  UPDATE public.signature_requests
     SET status = 'cancelado', cancelled_at = now(), cancelled_by = auth.uid()
   WHERE id = _request_id;

  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  VALUES (auth.uid(), 'contract.signature_request_cancel', 'contract', r.contract_id,
          jsonb_build_object('request_id', r.id, 'document_type', r.document_type));

  RETURN jsonb_build_object('ok', true);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.create_signature_request(uuid, uuid, jsonb, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_signature_request(uuid, uuid, jsonb, integer) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.cancel_signature_request(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_signature_request(uuid) TO authenticated;

-- ============================================================
-- 3. Público (somente chave de serviço): abrir e concluir
-- ============================================================

-- Confere token e CPF. Devolve códigos (sem exceção) para não vazar detalhes.
--   ok:true  -> request_id, document_type, professional_id, contract_id, snapshot, signer_name
--   ok:false -> code: not_found | cancelled | already_signed | expired | locked | no_cpf | cpf_mismatch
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

-- Registra a assinatura. O PDF assinado já foi enviado ao storage pela função de servidor.
CREATE OR REPLACE FUNCTION public.signature_complete(
  _token text,
  _cpf text,
  _file_path text,
  _file_name text,
  _file_size integer,
  _pdf_hash text,
  _ip text DEFAULT NULL,
  _user_agent text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v jsonb;
  r record;
  p record;
  v_attachment uuid;
  v_masked text;
  v_digits text;
BEGIN
  -- Reconfere token e CPF (mesmas regras e mesmo limite de tentativas).
  v := public.signature_open(_token, _cpf, _ip, _user_agent);
  IF NOT (v->>'ok')::boolean THEN
    RETURN v;
  END IF;

  SELECT * INTO r FROM public.signature_requests WHERE id = (v->>'request_id')::uuid FOR UPDATE;
  SELECT * INTO p FROM public.professionals WHERE id = r.professional_id;
  v_digits := regexp_replace(COALESCE(p.cpf, ''), '\D', '', 'g');
  v_masked := '***.' || substr(v_digits, 4, 3) || '.' || substr(v_digits, 7, 3) || '-**';

  INSERT INTO public.contract_attachments (
    professional_id, contract_id, file_name, file_path, mime_type, size_bytes, kind
  )
  VALUES (r.professional_id, r.contract_id, _file_name, _file_path, 'application/pdf', _file_size, 'assinado')
  RETURNING id INTO v_attachment;

  UPDATE public.signature_requests
     SET status = 'assinado',
         signed_at = now(),
         signer_name = p.full_name,
         signer_cpf_masked = v_masked,
         signer_ip = left(_ip, 100),
         signer_user_agent = left(_user_agent, 500),
         signature_hash = _pdf_hash,
         signed_attachment_id = v_attachment
   WHERE id = r.id;

  IF r.document_type = 'contrato' THEN
    -- Só preenche a evidência se o contrato ainda não tem uma (não apaga assinatura anterior).
    UPDATE public.contracts
       SET signed_at = COALESCE(signed_at, now()),
           signed_by_name = COALESCE(signed_by_name, p.full_name),
           signature_hash = COALESCE(signature_hash, _pdf_hash),
           signed_user_agent = COALESCE(signed_user_agent, left(_user_agent, 500))
     WHERE id = r.contract_id;
  ELSE
    UPDATE public.contract_addenda
       SET status = 'assinado',
           signed_at = now(),
           signed_by_name = p.full_name,
           signature_hash = _pdf_hash
     WHERE id = r.addendum_id;
  END IF;

  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, metadata)
  VALUES (NULL,
          CASE WHEN r.document_type = 'contrato' THEN 'contract.signed_remote' ELSE 'contract.addendum_signed_remote' END,
          'contract', r.contract_id,
          jsonb_build_object('request_id', r.id, 'addendum_id', r.addendum_id,
                             'signer_cpf', v_masked, 'ip', left(_ip, 100),
                             'pdf_hash', _pdf_hash, 'snapshot_hash', r.snapshot_hash));

  PERFORM public._notify_gestores(
    'Documento assinado pelo link',
    format('%s assinou %s pelo celular.', p.full_name,
           CASE WHEN r.document_type = 'contrato' THEN 'o contrato' ELSE 'um aditivo' END),
    jsonb_build_object('kind', 'assinatura', 'contract_id', r.contract_id, 'request_id', r.id),
    format('signature-signed:%s', r.id)
  );

  RETURN jsonb_build_object('ok', true, 'request_id', r.id, 'attachment_id', v_attachment);
END;
$function$;

-- Só a chave de serviço (funções de servidor) executa as funções públicas.
REVOKE EXECUTE ON FUNCTION public.signature_open(text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.signature_open(text, text, text, text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.signature_complete(text, text, text, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.signature_complete(text, text, text, text, integer, text, text, text) TO service_role;
