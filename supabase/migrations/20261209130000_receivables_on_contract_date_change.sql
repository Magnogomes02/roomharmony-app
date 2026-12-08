-- Gera os recebíveis que faltam quando as datas de um contrato JÁ ATIVO mudam.
--
-- Defeito corrigido: o gatilho trg_contract_activated dispara em UPDATE OF start_date/end_date,
-- mas on_contract_activated só agia quando o status passava a 'ativo'. Renovar um contrato
-- editando as datas (o que o alerta "Contrato vencido ainda ativo" orienta) atualizava a agenda
-- mas não criava os recebíveis do novo período.
--
-- generate_contract_receivables é idempotente: só cria os meses que ainda não têm recebível
-- (não altera, não cancela e não duplica os existentes).

CREATE OR REPLACE FUNCTION public.on_contract_activated()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status = 'ativo' AND (
       TG_OP = 'INSERT'
    OR OLD.status IS DISTINCT FROM 'ativo'
    OR OLD.start_date IS DISTINCT FROM NEW.start_date
    OR OLD.end_date IS DISTINCT FROM NEW.end_date
  ) THEN
    PERFORM public.generate_contract_receivables(NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

-- Mantém as permissões já aplicadas (a função só roda como gatilho).
REVOKE EXECUTE ON FUNCTION public.on_contract_activated() FROM PUBLIC, anon, authenticated;
