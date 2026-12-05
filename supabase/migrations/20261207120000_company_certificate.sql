-- Certificado digital da empresa (A1) para assinar os documentos junto com o profissional.
--
-- O arquivo .pfx e a senha chegam aqui já cifrados pelo servidor do app
-- (AES-256-GCM, chave no segredo CERT_ENCRYPTION_KEY). Nenhum usuário lê nem
-- escreve nesta tabela: só a chave de serviço.
--
-- Tudo aditivo e reexecutável.

CREATE TABLE IF NOT EXISTS public.company_certificate (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1), -- um certificado por clínica
  pfx_encrypted text NOT NULL,
  password_encrypted text NOT NULL,
  holder_name text NOT NULL,
  holder_document text,
  issuer_name text NOT NULL,
  icp_brasil boolean NOT NULL DEFAULT false,
  serial_number text NOT NULL,
  valid_from timestamptz NOT NULL,
  valid_to timestamptz NOT NULL,
  fingerprint text NOT NULL,
  authorized_by uuid REFERENCES auth.users(id),
  authorized_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_certificate ENABLE ROW LEVEL SECURITY;
-- sem políticas, de propósito
REVOKE ALL ON public.company_certificate FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_certificate TO service_role;

-- Aviso no sino do gestor a partir de 30 dias do vencimento, e outro quando vencer.
CREATE OR REPLACE FUNCTION public.notify_certificate_expiry()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r record;
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
  v_end date;
  v_expired boolean;
BEGIN
  SELECT holder_name, valid_to INTO r FROM public.company_certificate WHERE id = 1;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  v_end := (r.valid_to AT TIME ZONE 'America/Sao_Paulo')::date;
  IF v_end - v_today > 30 THEN
    RETURN 0;
  END IF;
  v_expired := r.valid_to < now();
  RETURN public._notify_gestores(
    CASE WHEN v_expired THEN 'Certificado digital vencido' ELSE 'Certificado digital perto do vencimento' END,
    format(
      CASE WHEN v_expired
        THEN 'O certificado digital de %s venceu em %s. As assinaturas pelo celular ficam paradas até você enviar o novo em Preferências.'
        ELSE 'O certificado digital de %s vence em %s. Envie o novo em Preferências.'
      END,
      r.holder_name, to_char(v_end, 'DD/MM/YYYY')),
    jsonb_build_object('kind', 'certificado'),
    format('certificate:%s:%s', v_end, CASE WHEN v_expired THEN 'vencido' ELSE 'aviso' END)
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.notify_certificate_expiry() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notify_certificate_expiry() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('notify-certificate-expiry', '20 6 * * *', 'SELECT public.notify_certificate_expiry()');
  ELSE
    RAISE NOTICE 'pg_cron não instalado: o aviso de vencimento não foi agendado.';
  END IF;
END;
$$;
