-- Aditivos contratuais (Fase 2a: reajuste de mensalidade) — estruturas
--
-- Um aditivo é um documento ligado a um contrato ativo. Nesta fase ele só trata
-- de reajuste de mensalidade (por % ou valor). Inclusão de turnos/salas entra na
-- Fase 2b, quando a restrição de "kind" for ampliada.
--
-- As regras (atualizar recebíveis, trocar o valor do contrato, auditar) ficam nas
-- funções da migration seguinte; aqui só nascem a tabela, a RLS e a coluna de tipo
-- dos anexos. Tudo aditivo e reexecutável: nenhuma coluna existente é alterada.

-- ============================================================
-- 1. Tabela de aditivos
-- ============================================================
CREATE TABLE IF NOT EXISTS public.contract_addenda (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id uuid NOT NULL REFERENCES public.contracts(id) ON DELETE CASCADE,
  addendum_number integer NOT NULL,
  kind text NOT NULL DEFAULT 'reajuste' CHECK (kind IN ('reajuste')),
  -- sempre o dia 1 do mês em que o novo valor passa a valer
  effective_month date NOT NULL CHECK (effective_month = date_trunc('month', effective_month)::date),
  previous_value numeric(10,2) NOT NULL,
  new_value numeric(10,2) NOT NULL CHECK (new_value > 0),
  -- variação percentual calculada no servidor (new/previous - 1) * 100
  percent numeric(9,4),
  status text NOT NULL DEFAULT 'emitido' CHECK (status IN ('emitido', 'assinado', 'cancelado')),
  -- false enquanto o reajuste está programado para um mês futuro
  applied_to_contract boolean NOT NULL DEFAULT false,
  notes text,
  -- arquivo do aditivo (PDF) anexado ao contrato
  attachment_id uuid REFERENCES public.contract_attachments(id) ON DELETE SET NULL,
  -- assinatura (usada na Fase 3)
  signed_at timestamptz,
  signed_by_name text,
  signature_hash text,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES auth.users(id),
  cancel_reason text,
  UNIQUE (contract_id, addendum_number)
);

CREATE INDEX IF NOT EXISTS idx_contract_addenda_contract
  ON public.contract_addenda (contract_id, addendum_number DESC);

-- Apenas um reajuste programado (ainda não em vigor) por contrato.
CREATE UNIQUE INDEX IF NOT EXISTS uq_contract_addenda_one_pending
  ON public.contract_addenda (contract_id)
  WHERE status <> 'cancelado' AND NOT applied_to_contract;

-- ============================================================
-- 2. RLS: leitura por papel; escrita só pelas funções (e anexar o arquivo)
-- ============================================================
ALTER TABLE public.contract_addenda ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "addenda gestor read" ON public.contract_addenda;
DROP POLICY IF EXISTS "addenda visualizador read" ON public.contract_addenda;
DROP POLICY IF EXISTS "addenda professional read own" ON public.contract_addenda;
DROP POLICY IF EXISTS "addenda gestor update" ON public.contract_addenda;

CREATE POLICY "addenda gestor read" ON public.contract_addenda
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'gestor'::app_role));

CREATE POLICY "addenda visualizador read" ON public.contract_addenda
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'visualizador'::app_role));

CREATE POLICY "addenda professional read own" ON public.contract_addenda
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1
      FROM public.contracts c
      JOIN public.profiles p ON p.professional_id = c.professional_id
     WHERE c.id = contract_addenda.contract_id
       AND p.id = auth.uid()
  ));

-- O app só precisa gravar o vínculo com o PDF depois de enviá-lo ao storage.
CREATE POLICY "addenda gestor update" ON public.contract_addenda
  FOR UPDATE TO authenticated
  USING (public.has_role(auth.uid(), 'gestor'::app_role))
  WITH CHECK (public.has_role(auth.uid(), 'gestor'::app_role));

-- ============================================================
-- 3. Tipo do anexo (documento comum x aditivo)
-- ============================================================
ALTER TABLE public.contract_attachments
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'documento'
    CHECK (kind IN ('documento', 'aditivo'));
