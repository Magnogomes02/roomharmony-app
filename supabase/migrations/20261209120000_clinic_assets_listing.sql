-- Arquivos da clínica (logomarca e imagem da assinatura): fecha a listagem pública
--
-- A regra "clinic-assets public read" valia para qualquer pessoa, inclusive sem
-- login, e permitia listar o bucket e baixar tudo, inclusive a assinatura.
--
-- O bucket continua público: o app e os PDFs carregam as imagens pelo link direto,
-- que não depende desta regra. O gestor mantém a leitura pela API, necessária para
-- enviar (upsert) e apagar arquivos em Preferências.
--
-- Reexecutável (DROP POLICY IF EXISTS).

DROP POLICY IF EXISTS "clinic-assets public read" ON storage.objects;
DROP POLICY IF EXISTS "clinic-assets gestor read" ON storage.objects;

CREATE POLICY "clinic-assets gestor read"
  ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'clinic-assets' AND public.has_role(auth.uid(), 'gestor'::app_role));
