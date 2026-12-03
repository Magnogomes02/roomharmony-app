-- Aditivos de turnos e salas (Fase 2b) — estruturas
--
-- Pré-requisito: 20261203120000_contract_addenda.sql (tabela contract_addenda).
--
-- 1. contract_schedules ganha valid_from: um horário incluído por aditivo só gera
--    reservas a partir da data de vigência. Horários antigos ficam com NULL e se
--    comportam exatamente como hoje (valem desde o início do contrato).
-- 2. contract_addenda aceita o tipo 'turnos_salas' e guarda a data de vigência dos
--    horários, o que foi incluído e se as reservas já foram geradas.
--
-- Tudo aditivo e reexecutável: nenhuma coluna existente é alterada.

-- ============================================================
-- 1. Horários com data de vigência
-- ============================================================
ALTER TABLE public.contract_schedules
  ADD COLUMN IF NOT EXISTS valid_from date,
  ADD COLUMN IF NOT EXISTS addendum_id uuid REFERENCES public.contract_addenda(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_contract_schedules_addendum
  ON public.contract_schedules (addendum_id)
  WHERE addendum_id IS NOT NULL;

-- ============================================================
-- 2. Aditivo de turnos e salas
-- ============================================================
ALTER TABLE public.contract_addenda DROP CONSTRAINT IF EXISTS contract_addenda_kind_check;
ALTER TABLE public.contract_addenda
  ADD CONSTRAINT contract_addenda_kind_check CHECK (kind IN ('reajuste', 'turnos_salas'));

ALTER TABLE public.contract_addenda
  -- primeiro dia em que os horários incluídos valem (NULL nos reajustes)
  ADD COLUMN IF NOT EXISTS effective_date date,
  -- horários incluídos: [{room_id, weekday, start_time, end_time}]
  ADD COLUMN IF NOT EXISTS schedule_changes jsonb,
  -- true até as reservas dos horários novos serem geradas no calendário
  ADD COLUMN IF NOT EXISTS bookings_pending boolean NOT NULL DEFAULT false;
